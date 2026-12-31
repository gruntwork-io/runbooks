import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { Client } from "@modelcontextprotocol/client"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import {
  Console,
  Data,
  Deferred,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Predicate,
  Result,
  Schema,
  type Scope,
} from "effect"
import * as registry from "@runbooks/blocks"
import { folderOf, isAlias } from "@runbooks/blocks-core/registry"
import { TestReport } from "@runbooks/cli/contract"
import { cliCredentialProviders, vendoredPlugins } from "@runbooks/cli/credentialProviders"
import { mcp as runbooksMcp } from "@runbooks/cli/mcp"
import { boundTestFile, parseTestFile, readTestFile, targetsOf } from "@runbooks/cli/testFile"
import { type CaseClient, type CaseSession, type Loaded, runCase } from "@runbooks/cli/testRun"
import { vendoredBoilerplate, vendoredWasm } from "@runbooks/cli/vendoredBoilerplate"
import { loadRunbook } from "@runbooks/core/document/load"
import { gitCliClient } from "@runbooks/core/domain/git/gitCliClient"
import { eventually } from "@runbooks/core/test-utils/eventually"
import {
  ActOnCredential,
  CancelBlock,
  ConfirmValues,
  GetBlock,
  GetDocument,
  GetOutputs,
  LIMITS,
  ListSessions,
  RunBlock,
  SetValues,
  WaitForBlock,
} from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitHubHttpClientLive } from "@runbooks/platform-node/layers/GitHubHttpClient"
import { GitLabHttpClientLive } from "@runbooks/platform-node/layers/GitLabHttpClient"
import { TOOLS } from "@runbooks/platform-node/mcp/contract"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { nodeWasmRuntime } from "@runbooks/platform-node/layers/NodeWasmRuntime"
import {
  handChildren,
  ProcessEnvironmentLive,
  scriptEnvironment,
} from "@runbooks/platform-node/layers/ProcessEnvironment"
import { wasmBoilerplate } from "@runbooks/platform-node/layers/WasmBoilerplate"
import { unwrittenSkipMessage, unwrittenSkips } from "../scripts/test-files/skips.ts"
import { appVersion } from "@runbooks/cli/appVersion"
import { notDrivenOpenProblems, repoTestFiles, type TestFiles } from "./gate/coverage.ts"
import {
  AGENT_REFUSED,
  BLOCK_TESTDATA,
  LEFT_OUT,
  type NotDriven,
  notDrivenProblems,
  STEP_3_FIXTURES,
} from "./step3.ts"

const ROOT = path.resolve(import.meta.dir, "..")
const MAIN = path.join(ROOT, "packages", "cli", "src", "main.ts")
const RUNBOOKS = STEP_3_FIXTURES.map((fixture) => path.dirname(fixture))
const repoFiles = await repoTestFiles()

const freshFolder = () =>
  nodeFs.realpathSync(nodeFs.mkdtempSync(path.join(nodeFs.realpathSync(os.tmpdir()), "step-3-")))

const isolated = (home: string) => ({
  PATH: process.env["PATH"] ?? "",
  HOME: home,
  TMPDIR: home,
  GIT_CONFIG_NOSYSTEM: "1",
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  RUNBOOKS_FAKE_CREDENTIALS: "1",
  // The scripts of command/close and command/trap run this long, for tests that stop them: none here does.
  CLOSE_RUNS_FOR: "0",
  CLEANUP_RUNS_FOR: "0",
})

// A question is asked with the environment of the process, not with the test case's own.
const miseIn = (folder: string) => ({
  MISE_TRUSTED_CONFIG_PATHS: "/",
  MISE_DATA_DIR: path.join(folder, "mise-data"),
  MISE_STATE_DIR: path.join(folder, "mise-state"),
  MISE_CACHE_DIR: path.join(folder, "mise-cache"),
})

describe("step 3's fixtures", () => {
  it("are each folder of every block's testdata, each with a test file, and the demo", () => {
    const blocks = nodeFs
      .readdirSync(path.join(ROOT, "blocks"))
      .filter((name) => nodeFs.existsSync(path.join(ROOT, "blocks", name, "block.ts")))
    const folders = blocks.flatMap((block) =>
      nodeFs
        .readdirSync(path.join(ROOT, "blocks", block, "testdata"))
        .map((name) => `blocks/${block}/testdata/${name}`),
    )
    expect(blocks.length).toBeGreaterThan(4)
    expect(BLOCK_TESTDATA).toEqual(folders.sort())
    expect(RUNBOOKS).toEqual([
      "testdata/feature-demos/admonition",
      ...folders.filter((folder) => !Object.hasOwn(LEFT_OUT, folder)),
    ])
    for (const runbook of RUNBOOKS)
      expect({
        runbook,
        test: nodeFs.existsSync(path.join(ROOT, runbook, "runbook_test.yml")),
      }).toEqual({ runbook, test: true })
  })

  it("take the blocks of the registry: a folder for each, and none for an alias", () => {
    const registered = Object.values(registry).flatMap((entry) =>
      isAlias(entry) ? [] : [folderOf(entry.name)],
    )
    const taken = new Set(BLOCK_TESTDATA.flatMap((folder) => folder.split("/").slice(1, 2)))
    expect([...taken].sort((a, b) => a.localeCompare(b))).toEqual(
      registered.sort((a, b) => a.localeCompare(b)),
    )
  })

  it("leave out only folders that are there, each with why", () => {
    for (const [folder, why] of Object.entries(LEFT_OUT))
      expect({ folder, there: BLOCK_TESTDATA.includes(folder), why: why.length > 0 }).toEqual({
        folder,
        there: true,
        why: true,
      })
  })

  it("name each fixture of a block in NOT_DRIVEN: opened by a spec, or with why none opens it", () => {
    expect(notDrivenProblems()).toEqual([])
  })

  it("say what is wrong with a list that breaks a rule of opens, openedBy or unopened", () => {
    const fixtures = ["a", "b", "c"].map(
      (name) => `blocks/chapter/testdata/${name}/runbook_test.yml`,
    )
    expect(
      notDrivenProblems(
        {
          chapter: {
            spec: "chapter.spec.ts",
            opens: ["a", "b"],
            how: "",
            unopened: { b: "why", gone: "why", c: " " },
          },
          ghost: { spec: "chapter.spec.ts", opens: [], how: "" },
        },
        fixtures,
      ),
    ).toEqual([
      "blocks/chapter/testdata/b is in both opens and unopened",
      "blocks/chapter/testdata/gone is named, and is no fixture step 3 runs",
      "blocks/chapter/testdata/c is unopened with no why",
      "blocks/ghost has no fixture step 3 runs",
    ])
    expect(
      notDrivenProblems({ chapter: { spec: "chapter.spec.ts", opens: ["chapters"], how: "" } }, [
        ...fixtures,
        "blocks/chapter/testdata/chapters/runbook_test.yml",
      ]),
    ).toEqual(
      ["a", "b", "c"].map(
        (name) => `blocks/chapter/testdata/${name} is in none of opens, openedBy and unopened`,
      ),
    )
    expect(
      notDrivenProblems(
        {
          chapter: {
            spec: "chapter.spec.ts",
            opens: ["chapters"],
            openedBy: { a: "chapter.spec.ts", b: "chapter.spec.ts" },
            how: "",
            unopened: { b: "why", c: "why" },
          },
        },
        [...fixtures, "blocks/chapter/testdata/chapters/runbook_test.yml"],
      ),
    ).toEqual(["blocks/chapter/testdata/b is in openedBy and in opens or unopened"])
    expect(
      notDrivenProblems({ chapter: { opens: ["a"], unopened: { b: "why", c: "why" } } }, fixtures),
    ).toEqual(["blocks/chapter/testdata/a is in opens, and its entry names no spec"])
  })

  it("name, for each fixture a spec opens, a spec that holds the fixture's name", () => {
    expect(notDrivenOpenProblems(repoFiles)).toEqual([])
    expect(
      notDrivenOpenProblems(repoFiles, {
        chapter: {
          spec: "chapter.spec.ts",
          opens: ["a", "chapters"],
          openedBy: { b: "chapter.spec.ts" },
          how: "",
        },
      }),
    ).toEqual([
      expect.stringContaining("e2e/chapter.spec.ts does not open blocks/chapter/testdata/a"),
      expect.stringContaining("e2e/chapter.spec.ts does not open blocks/chapter/testdata/b"),
    ])
  })

  it("expect an agent refused only in test cases they run", () => {
    for (const [folder, refused] of Object.entries(AGENT_REFUSED)) {
      const file = path.join(ROOT, folder, "runbook_test.yml")
      const names = RUNBOOKS.includes(folder)
        ? [...nodeFs.readFileSync(file, "utf8").matchAll(/^ {2}- name: (.+)$/gmu)].map(
            ([, name]) => name,
          )
        : []
      expect({
        folder,
        cases: Object.keys(refused).filter((name) => !names.includes(name)),
      }).toEqual({ folder, cases: [] })
    }
  })
})

describe("the specs NOT_DRIVEN says open each fixture, read as the ledger reads a test", () => {
  const FIXTURE = "chapters"
  const OPENED = `blocks/chapter/testdata/${FIXTURE}`
  const OWN: Readonly<Record<string, NotDriven>> = {
    chapter: { spec: "chapter.spec.ts", opens: [FIXTURE], how: "" },
  }
  const ELSEWHERE: Readonly<Record<string, NotDriven>> = {
    chapter: {
      spec: "chapter.spec.ts",
      opens: [],
      how: "",
      openedBy: { [FIXTURE]: "command.spec.ts" },
    },
  }

  const filesOf = (texts: Readonly<Record<string, string>>): TestFiles => ({
    text: (file) => texts[file],
    runs: repoFiles.runs,
  })
  const spec = (lines: ReadonlyArray<string>, top: ReadonlyArray<string> = []) =>
    [
      'import { expect, test } from "./fixtures.ts"',
      "",
      ...top,
      'test.describe("Chapters in the window", () => {',
      ...lines,
      "})",
      "",
    ].join("\n")
  const opening = (open: string) =>
    `  test("opens it", async ({ page }) => {\n    ${open}\n    await expect(page).toHaveTitle("x")\n  })`
  const OPENS = opening(`await launch({ args: [testdata("${FIXTURE}")] })`)
  const ELSE = opening('await launch({ args: [testdata("other")] })')
  const CONSTANT = [`const CHAPTERS = path.join(import.meta.dirname, "..", "blocks", "${FIXTURE}")`]

  const problemsOf = (source: string, notDriven = OWN, file = "e2e/chapter.spec.ts") =>
    notDrivenOpenProblems(filesOf({ [file]: source }), notDriven)

  it("finds none where a test that runs and asserts names the fixture, as a string or through a top-level constant", () => {
    expect(problemsOf(spec([OPENS]))).toEqual([])
    expect(problemsOf(spec([opening("await launch({ args: [CHAPTERS] })")], CONSTANT))).toEqual([])
    expect(
      problemsOf(spec([OPENS.replace("    await expect(page)", "    await page"), OPENS])),
    ).toEqual([])
    expect(
      notDrivenOpenProblems(filesOf({ "e2e/command.spec.ts": spec([OPENS]) }), ELSEWHERE),
    ).toEqual([])
  })

  const FORMS: ReadonlyArray<readonly [string, string]> = [
    ["a skipped test", spec([OPENS.replace("test(", "test.skip(")])],
    ["a test.fixme", spec([OPENS.replace("test(", "test.fixme(")])],
    ["another test focused with only", spec([OPENS, '  test.only("other", async () => {})'])],
    [
      "a test that skips itself",
      spec([OPENS.replace("{ page }) => {", "{ page }) => {\n    test.skip(true, 'later')")]),
    ],
    [
      "a test in a skipped describe",
      spec([OPENS]).replace("test.describe(", "test.describe.skip("),
    ],
    [
      "a test that asserts nothing",
      spec([OPENS.replace("    await expect(page)", "    await page")]),
    ],
    ["the name in a comment", spec([`  // testdata("${FIXTURE}")`, ELSE])],
    [
      "the name in a string of a test's own",
      spec([
        ELSE.replace("await launch", `const note = 'testdata("${FIXTURE}")'\n    await launch`),
      ]),
    ],
    ["the name outside any test", spec([ELSE], [`launch(testdata("${FIXTURE}"))`])],
    ["a top-level constant no test uses", spec([ELSE], CONSTANT)],
    [
      "a top-level constant only a skipped test uses",
      spec(
        [opening("await launch({ args: [CHAPTERS] })").replace("test(", "test.skip(")],
        CONSTANT,
      ),
    ],
    ["no test at all", spec([])],
  ]

  it.each(FORMS)("finds the fixture unopened for %s", (_form, source) => {
    expect(problemsOf(source)).toEqual([
      expect.stringContaining(`e2e/chapter.spec.ts does not open ${OPENED}`),
    ])
  })

  it("finds the fixture unopened by a spec that is no code", () => {
    expect(problemsOf(spec([OPENS]).replace("test(", 'test("unclosed('))).toEqual([
      expect.stringContaining(`e2e/chapter.spec.ts does not open ${OPENED}`),
    ])
  })

  it("says a spec isn't there, naming the entry and the fixtures it was to open, once for the spec", () => {
    const named: Readonly<Record<string, NotDriven>> = {
      chapter: { spec: "gone.spec.ts", opens: [FIXTURE, "other"], how: "" },
    }
    expect(problemsOf(spec([OPENS]), named)).toEqual([
      expect.stringMatching(
        /^e2e\/gone\.spec\.ts is not there, which NOT_DRIVEN's chapter entry names to open blocks\/chapter\/testdata\/chapters, blocks\/chapter\/testdata\/other$/u,
      ),
    ])
    expect(notDrivenOpenProblems(filesOf({}), ELSEWHERE)).toEqual([
      expect.stringMatching(
        /^e2e\/command\.spec\.ts is not there, which NOT_DRIVEN's chapter entry names to open blocks\/chapter\/testdata\/chapters$/u,
      ),
    ])
  })

  it("says a file in e2e/ that Playwright doesn't run opens nothing, whatever its text holds", () => {
    const text = spec([OPENS])
    const notes: Readonly<Record<string, NotDriven>> = {
      chapter: { spec: "chapter.txt", opens: [FIXTURE], how: "" },
    }
    expect(problemsOf(text, notes, "e2e/chapter.txt")).toEqual([
      expect.stringContaining("e2e/chapter.txt is not a spec Playwright runs"),
    ])
    expect(
      notDrivenOpenProblems(filesOf({ "e2e/command.txt": text }), {
        chapter: { ...ELSEWHERE["chapter"]!, openedBy: { [FIXTURE]: "command.txt" } },
      }),
    ).toEqual([expect.stringContaining("e2e/command.txt is not a spec Playwright runs")])
  })

  it("holds the spec an openedBy names to the same rules", () => {
    expect(
      notDrivenOpenProblems(
        filesOf({ "e2e/command.spec.ts": spec([OPENS.replace("test(", "test.skip(")]) }),
        ELSEWHERE,
      ),
    ).toEqual([expect.stringContaining(`e2e/command.spec.ts does not open ${OPENED}`)])
    expect(
      notDrivenOpenProblems(
        filesOf({ "e2e/chapter.spec.ts": spec([OPENS]), "e2e/command.spec.ts": spec([ELSE]) }),
        ELSEWHERE,
      ),
    ).toEqual([expect.stringContaining(`e2e/command.spec.ts does not open ${OPENED}`)])
  })
})

describe("step 3's fixtures, through runbooks test", () => {
  it("passes every test case of each", () => {
    const home = freshFolder()
    const tmp = freshFolder()
    try {
      const ran = spawnSync(process.execPath, [MAIN, "test", "--output", "json", ...RUNBOOKS], {
        cwd: ROOT,
        env: { ...isolated(home), ...miseIn(tmp), TMPDIR: tmp },
        encoding: "utf8",
        timeout: 120_000,
      })
      const report = Schema.decodeUnknownSync(Schema.fromJsonString(TestReport))(ran.stdout)
      expect(report.runbooks.map((runbook) => runbook.path)).toEqual(
        RUNBOOKS.map((runbook) => path.join(ROOT, runbook, "runbook.mdx")).sort(),
      )
      for (const runbook of report.runbooks) {
        const testFile = path.join(path.dirname(runbook.path), "runbook_test.yml")
        const skipped = unwrittenSkips(
          Effect.runSync(parseTestFile(testFile, nodeFs.readFileSync(testFile, "utf8"))),
          runbook.tests,
        )
        expect({
          runbook: runbook.path,
          tests: runbook.tests.map(outcomeOf),
          skipped: skipped.map(unwrittenSkipMessage),
        }).toEqual({
          runbook: runbook.path,
          tests: runbook.tests.map(({ name }) => ({ name, outcome: "passed" })),
          skipped: [],
        })
      }
      expect(ran.status).toBe(0)
      expect(nodeFs.readdirSync(home)).toEqual([])
      expect(ran.stdout + ran.stderr).not.toContain("fake-gitlab-token-0001")
    } finally {
      nodeFs.rmSync(home, { recursive: true, force: true })
      nodeFs.rmSync(tmp, { recursive: true, force: true })
    }
  }, 120_000)
})

describe("step 3's fixtures, driven through runbooks mcp by an agent", () => {
  afterAll(async () => {
    await services.dispose()
    handChildren(undefined)
  })

  for (const runbook of RUNBOOKS)
    it(`passes every test case of ${runbook}, but one an agent is refused, which fails as refused`, async () => {
      const { loaded, reports } = await Effect.runPromise(
        runOverMcp(path.join(ROOT, runbook)).pipe(
          Effect.timeoutOrElse({
            duration: FIXTURE_LIMIT,
            orElse: () => Effect.die(new Error(`${runbook} did not end in ${FIXTURE_LIMIT}`)),
          }),
          Effect.provide(NodeFileSystemLive),
        ),
      )
      const refused = AGENT_REFUSED[runbook] ?? {}
      expect(reports.map(outcomeOf)).toEqual(
        loaded.testFile.tests.map(({ name }) => {
          const message = refused[name]
          return message === undefined
            ? { name, outcome: "passed" }
            : { name, outcome: "failed", message }
        }),
      )
    }, 120_000)
})

// With the 30 seconds a release may take, under bun's 120: a fixture past its limit still releases what it holds.
const FIXTURE_LIMIT = "80 seconds"

const outcomeOf = (report: {
  readonly name: string
  readonly outcome: string
  readonly message?: string
}) => ({
  name: report.name,
  outcome: report.outcome,
  ...(report.message === undefined ? {} : { message: report.message }),
})

const runOverMcp = (folder: string) =>
  Effect.gen(function* () {
    const file = path.join(folder, "runbook.mdx")
    const parsed = yield* loadRunbook(file, registry, { appVersion: appVersion() })
    if (parsed._tag !== "Parsed") return yield* Effect.die(`${file} does not open.`)
    const targets = targetsOf(parsed.document)
    const testFile = yield* readTestFile(
      path.join(folder, "runbook_test.yml"),
      boundTestFile(targets),
    )
    const loaded: Loaded = { file, label: file, targets, testFile }
    const stop = yield* Deferred.make<void>()
    const options = { registry, verbose: false, stop, fuzzSeed: "step-3", log: () => Effect.void }
    const reports = yield* Effect.forEach(testFile.tests, (test) =>
      runCase(options, loaded, test, openOverMcp(folder)),
    )
    return { loaded, reports }
  })

class ToolCallFailed extends Data.TaggedError("ToolCallFailed")<{
  readonly tool: string
  readonly message: string
}> {}

const CALL_TIMEOUT_MILLIS = LIMITS.maxWaitMillis + 10_000

interface CommandSchemas<P extends Schema.Top, S extends Schema.Top, E extends Schema.Top> {
  readonly _tag: keyof typeof TOOLS
  readonly payloadSchema: P
  readonly successSchema: S
  readonly errorSchema: E
}

const toolOf =
  <
    P extends Schema.Codec<unknown, unknown, never, never>,
    S extends Schema.Codec<unknown, unknown, never, never>,
    E extends Schema.Codec<unknown, unknown, never, never>,
  >(
    mcp: Client,
    rpc: CommandSchemas<P, S, E>,
  ) =>
  (payload: P["~type.make.in"]): Effect.Effect<S["Type"], E["Type"] | ToolCallFailed> =>
    Effect.gen(function* () {
      const tool = TOOLS[rpc._tag].name
      const args = yield* Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema))(
        rpc.payloadSchema.make(payload),
      ).pipe(Effect.orDie)
      const answer = yield* Effect.tryPromise({
        try: (signal) =>
          mcp.callTool(
            { name: tool, arguments: Predicate.isObject(args) ? args : {} },
            { signal, timeout: CALL_TIMEOUT_MILLIS },
          ),
        catch: (cause) => new ToolCallFailed({ tool, message: String(cause) }),
      })
      const structured: unknown = answer.structuredContent
      if (answer.isError !== true && Predicate.hasProperty(structured, "result"))
        return yield* Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.successSchema))(
          structured.result,
        ).pipe(Effect.orDie)
      const error = Predicate.hasProperty(structured, "error") ? structured.error : undefined
      const typed = Schema.decodeUnknownExit(Schema.toCodecJson(rpc.errorSchema))(error)
      if (typed._tag === "Success") return yield* Effect.fail(typed.value)
      return yield* new ToolCallFailed({ tool, message: JSON.stringify(answer.content) })
    })

const WORKING_FOLDERS = /^Working folders: (.+)$/mu

// At least 10 seconds: each ask is at least a millisecond after the one before it.
const MOST_ASKS_WHILE_READING = 10_000

const isReading = (block: (typeof GetBlock.successSchema)["Type"]) =>
  "viewData" in block && block.viewData?._tag === "Reading"

const mcpClientOf = (mcp: Client): CaseClient => {
  const run = toolOf(mcp, RunBlock)
  const confirm = toolOf(mcp, ConfirmValues)
  const get = toolOf(mcp, GetBlock)
  const wait = toolOf(mcp, WaitForBlock)
  // An agent in this process can ask before a view's data is read, and would see nothing of it.
  const getBlock: CaseClient["GetBlock"] = (payload) =>
    eventually(get(payload), (block) => !isReading(block), MOST_ASKS_WHILE_READING)
  return {
    GetDocument: toolOf(mcp, GetDocument),
    SetValues: toolOf(mcp, SetValues),
    RunBlock: (payload) =>
      Effect.gen(function* () {
        const confirmed = new Set<string>()
        for (;;) {
          const result = yield* run(payload)
          if (result._tag !== "Refused" || result.reason._tag !== "NeedsReview") return result
          if (confirmed.has(result.reason.form)) return result
          confirmed.add(result.reason.form)
          yield* confirm({ session: payload.session, block: result.reason.form })
        }
      }),
    WaitForBlock: (payload) =>
      Effect.gen(function* () {
        const waited = yield* wait(payload)
        if (!isReading(waited.block)) return waited
        const { session, block } = payload
        return { ...waited, block: yield* getBlock({ session, block }) }
      }),
    CancelBlock: toolOf(mcp, CancelBlock),
    GetBlock: getBlock,
    GetOutputs: toolOf(mcp, GetOutputs),
    ActOnCredential: toolOf(mcp, ActOnCredential),
  }
}

const RUNBOOKS_BINARY = { execPath: process.execPath, main: MAIN }

const HOST_CLIENTS = Layer.mergeAll(GitHubHttpClientLive, GitLabHttpClientLive)

const services = ManagedRuntime.make(
  Layer.mergeAll(
    NodeFileSystemLive,
    ChildProcessSpawnerLive,
    HOST_CLIENTS,
    gitCliClient.pipe(
      Layer.provide(
        Layer.mergeAll(NodeFileSystemLive, ProcessEnvironmentLive, ChildProcessSpawnerLive),
      ),
    ),
    wasmBoilerplate(vendoredBoilerplate(RUNBOOKS_BINARY, process.platform, ROOT)).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeFileSystemLive,
          ChildProcessSpawnerLive,
          nodeWasmRuntime(vendoredWasm(RUNBOOKS_BINARY, ROOT)),
        ),
      ),
    ),
  ),
)

// What Runbooks would start between two cases must not get the variables of whoever runs the tests.
const BETWEEN_CASES = isolated(path.join(os.tmpdir(), "step-3-no-home"))

const openOverMcp =
  (folder: string) =>
  (
    env: Readonly<Record<string, string>>,
  ): Effect.Effect<Result.Result<CaseSession, string>, never, Scope.Scope> =>
    Effect.gen(function* () {
      const home = yield* Effect.acquireRelease(Effect.sync(freshFolder), (made) =>
        Effect.sync(() => nodeFs.rmSync(made, { recursive: true, force: true })),
      )
      // A child started with no cwd of its own must not run in this repository, whose git settings it would read.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const before = process.cwd()
          process.chdir(home)
          return before
        }),
        (before) => Effect.sync(() => process.chdir(before)),
      )
      const environment = { ...isolated(home), ...miseIn(home), ...env }
      yield* Effect.acquireRelease(
        Effect.sync(() => handChildren(environment)),
        () => Effect.sync(() => handChildren(BETWEEN_CASES)),
      )
      const input = new PassThrough()
      const output = new PassThrough()
      const printed: Array<string> = []
      const print = (...values: ReadonlyArray<unknown>) => {
        printed.push(values.map(String).join(" "))
      }
      const atOnce = { command: undefined, folders: new Set<string>(), mcpFolder: undefined }
      const files = yield* Effect.map(FileSystem, (real) =>
        FileSystem.of({
          ...real,
          mkdtemp: (prefix) => Effect.sync(() => nodeFs.mkdtempSync(path.join(home, prefix))),
        }),
      ).pipe(Effect.provide(NodeFileSystemLive))
      const served = yield* runbooksMcp(
        { runbooks: [folder], app: false, userDataDir: Option.none() },
        {
          registry,
          appVersion: appVersion(),
          cwd: home,
          env: scriptEnvironment(process.platform, environment),
          interrupted: Effect.never,
          atOnce,
          credentialProviders: cliCredentialProviders({
            runbooks: RUNBOOKS_BINARY,
            environment,
            plugins: vendoredPlugins(RUNBOOKS_BINARY, ROOT),
            runDir: home,
            runFolders: atOnce.folders,
            caller: `runbooks/${appVersion()}`,
            host: { platform: process.platform, arch: process.arch },
          }).mcp.pipe(
            Layer.provide(
              Layer.mergeAll(HOST_CLIENTS, ChildProcessSpawnerLive, ProcessEnvironmentLive),
            ),
          ),
          stdio: { input, output },
        },
      ).pipe(
        Effect.provideService(FileSystem, files),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: print,
          info: print,
          warn: print,
          error: print,
          debug: print,
        }),
        Effect.provide(yield* services.contextEffect),
        Effect.forkScoped,
      )
      const client = new Client({ name: "step-3-fixtures", version: "0.0.0" })
      const started = yield* Effect.acquireRelease(
        Effect.raceFirst(
          Effect.as(
            Effect.promise(() => client.connect(new StdioServerTransport(output, input))),
            true,
          ),
          Effect.as(Fiber.join(served), false),
        ),
        () =>
          Effect.gen(function* () {
            yield* Effect.promise(() => client.close())
            // Closing the client leaves the stream open, and only its end stops runbooks mcp.
            input.end()
            yield* Effect.interruptible(Fiber.join(served)).pipe(
              Effect.timeoutOrElse({
                duration: "30 seconds",
                orElse: () =>
                  Effect.die(new Error(`runbooks mcp did not end:\n${printed.join("\n")}`)),
              }),
            )
          }),
        { interruptible: true },
      )
      const working = WORKING_FOLDERS.exec(printed.join("\n"))?.[1]
      if (!started || working === undefined)
        return Result.fail(`runbooks mcp did not serve:\n${printed.join("\n")}`)
      const sessions = yield* toolOf(client, ListSessions)(undefined).pipe(Effect.orDie)
      const opened = sessions.find((summary) => summary.path === path.join(folder, "runbook.mdx"))
      if (opened === undefined)
        return Result.fail(`runbooks mcp lists no session of the runbook:\n${printed.join("\n")}`)
      return Result.succeed({
        client: mcpClientOf(client),
        session: opened.session,
        generated: path.join(working, opened.session, "generated"),
      })
    })
