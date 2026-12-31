import { describe, expect, it } from "bun:test"
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask, type Instruction, TaskFailed } from "@runbooks/blocks-core/contract"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { blockMarkdownTree } from "@runbooks/core/document/markdown"
import { parseRunbook } from "@runbooks/core/document/parse"
import type { TreeNode } from "@runbooks/core/document/tree"
import { SpawnError } from "@runbooks/core/errors"
import { type LiveEnvironment, serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type BlockView, type EngineClient, LIMITS, type SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  type OutputLine,
  ProcessSpawner,
  type ProcessSpawnerShape,
  scopedSpawner,
} from "@runbooks/core/services/ProcessSpawner"
import {
  cloudFoundOnce,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { runOnQuickClock } from "@runbooks/core/test-utils/quickClock"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import {
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "@runbooks/core/test-utils/TestSessionDatabase"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { prerequisites } from "./block.ts"
import { CheckFindings } from "./results.ts"
import { PrerequisitesView } from "./View.tsx"
import {
  LOOKUP_SCRIPT,
  LOOKUP_TIMEOUT_MS,
  PROBE_LINES_KEPT,
  PROBE_SCRIPT,
  PROBE_TIMEOUT_MS,
  runBash,
  runCheck,
} from "./check.ts"
import { ToolListYaml } from "./toolList.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const solo = defineTask({
  name: "Solo",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.never,
  instruction: () => [],
})

const installer = defineTask({
  name: "Installer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  provides: ["env"],
  effects: ["process"],
  outputs: () => ({}),
  run: (_p, input) =>
    Stream.fromEffectDrain(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const file = input.env["RUNBOOK_ENV"]
        if (file === undefined) return yield* new TaskFailed({ message: "no RUNBOOK_ENV" })
        yield* fs
          .writeFile(Redacted.value(file), "PATH=/opt/tools/bin:/usr/bin:/bin\n")
          .pipe(Effect.mapError(() => new TaskFailed({ message: "could not write" })))
      }),
    ),
  instruction: () => [],
})

const REGISTRY = {
  ...TOY_REGISTRY,
  Prerequisites: prerequisites,
  Solo: solo,
  Installer: installer,
}

interface Installed {
  readonly path: string
  readonly prints?: string
  readonly exit?: number
  readonly hangs?: true
}

interface Spawned {
  readonly argv: ReadonlyArray<string>
  readonly cwd: string | undefined
  readonly env: Readonly<Record<string, string | undefined>>
}

interface Computer {
  readonly spawner: ProcessSpawnerShape
  readonly spawns: ReadonlyArray<Spawned>
  readonly most: () => number
  readonly kills: () => number
}

const failingToStart = (
  usual: Computer,
  script: string,
  start: Pick<SpawnError, "cause" | "failure" | "reason">,
): Computer => ({
  ...usual,
  spawner: {
    spawn: (command, args, options) =>
      args[1] === script
        ? Effect.fail(new SpawnError({ command, ...start }))
        : usual.spawner.spawn(command, args, options),
  },
})

function computer(
  installed: Readonly<Record<string, Installed>>,
  {
    delayMs = 0,
    bash = true,
    reason,
  }: { readonly delayMs?: number; readonly bash?: boolean; readonly reason?: string } = {},
): Computer {
  const spawns: Spawned[] = []
  let running = 0
  let most = 0
  let kills = 0
  const spawner: ProcessSpawnerShape = scopedSpawner((command, args, options) =>
    Effect.suspend(() => {
      spawns.push({ argv: [command, ...args], cwd: options?.cwd, env: options?.env ?? {} })
      if (!bash)
        return Effect.fail(
          new SpawnError({
            command,
            cause: Object.assign(new Error("spawn bash ENOENT in /home/someone/secret"), {
              code: "ENOENT",
            }),
            failure: { why: reason === undefined ? "programMissing" : "other" },
            ...(reason === undefined ? {} : { reason }),
          }),
        )
      const [, script, , ...rest] = args
      const folders = (options?.env?.["PATH"] ?? "").split(":")
      const found = (name: string) => {
        const tool = installed[name]
        return tool !== undefined &&
          folders.includes(tool.path.slice(0, tool.path.lastIndexOf("/")))
          ? tool.path
          : ""
      }
      const tool =
        script === PROBE_SCRIPT
          ? Object.values(installed).find(({ path }) => path === rest[0])
          : undefined
      const lines: OutputLine[] =
        script === LOOKUP_SCRIPT
          ? [
              {
                line: "bash: warning: setlocale: LC_ALL: cannot change locale (en_US.UTF-8)",
                source: "stderr",
              },
              ...rest.map((name): OutputLine => ({
                line: `${name}\t${found(name)}`,
                source: "stdout",
              })),
              { line: `${rest[0] ?? ""}\t/tmp/not-a-path`, source: "stderr" },
            ]
          : (tool?.prints ?? "").split("\n").map((line) => ({ line, source: "stdout" }))
      running++
      most = Math.max(most, running)
      const hangs = tool?.hangs === true
      return Effect.succeed({
        output: hangs ? Stream.never : Stream.fromIterable(lines),
        exitCode: hangs
          ? Effect.never
          : Effect.as(
              Effect.andThen(
                Effect.sleep(delayMs),
                Effect.sync(() => running--),
              ),
              tool?.exit ?? 0,
            ),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.sync(() => {
          kills++
        }),
      })
    }),
  )
  return { spawner, spawns, most: () => most, kills: () => kills }
}

const USUAL: Readonly<Record<string, Installed>> = {
  git: { path: "/usr/bin/git", prints: "git version 2.43.0" },
  tofu: { path: "/usr/bin/tofu", prints: "OpenTofu v1.8.2\non darwin_arm64" },
  kubectl: { path: "/usr/bin/kubectl", prints: "Client Version: v1.29.1" },
}

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly computer: Computer
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly start: (block: string) => Effect.Effect<unknown, unknown>
  readonly wait: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly stop: (block: string) => Effect.Effect<unknown, unknown>
  readonly block: (block: string) => Effect.Effect<BlockView, unknown>
  readonly outputs: Effect.Effect<unknown, unknown>
}

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  on: Computer = computer(USUAL),
  live?: LiveEnvironment,
  providers: Parameters<typeof testCredentialProviders>[0] = {},
  database: MemorySessionDatabase = memorySessionDatabase(),
): Promise<A> => {
  const fs = testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])
  return runOnQuickClock(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const opened = yield* client.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        yield* client.TrustSession({ session, hash: trust.hash })
        const target = (block: string) => ({ session, block: blockId(block) })
        const wait = (block: string) =>
          Effect.map(client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }), (ended) =>
            statusOf(ended.block),
          )
        const start = (block: string) =>
          Effect.flatMap(client.RunBlock(target(block)), (result) =>
            result._tag === "Refused" ? Effect.fail(result) : Effect.void,
          )
        return yield* use({
          client,
          session,
          computer: on,
          run: (block) => Effect.andThen(start(block), wait(block)),
          start,
          wait,
          stop: (block) => Effect.andThen(client.CancelBlock(target(block)), wait(block)),
          block: (block) => client.GetBlock(target(block)),
          outputs: client.GetOutputs({ session }),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
            ...(live === undefined ? {} : { liveEnvironment: live }),
          }),
        ),
        Effect.provide(testCredentialProviders(providers, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore({ database })),
        Effect.provide(
          Layer.merge(Layer.succeed(FileSystem, fs), Layer.succeed(ProcessSpawner, on.spawner)),
        ),
      ),
    ),
  )
}

const block = (attributes: string, yaml: string) =>
  [`<Prerequisites ${attributes}>`, "```yaml", yaml.trim(), "```", "</Prerequisites>"].join("\n")

const logOf = (view: BlockView) =>
  (asTask(view).log?.lines ?? []).map(({ stream, text }) => [
    stream,
    text.replace(/^\[[^\]]*\] /, ""),
  ])

const TOOLS = `
tools:
  - git
  - name: tofu
    version: ">= 1.6"
  - name: gh
    optional: true
`

describe("a check", () => {
  it("warns when it doesn't find an optional tool, and logs each tool, where it is and at what version, then the warning", async () => {
    const [status, view] = await withSession(block('id="tools" title="Tools"', TOOLS), (s) =>
      Effect.all([s.run("tools"), s.block("tools")]),
    )
    expect(status).toEqual({ _tag: "Done", outcome: "warning", optional: true })
    expect(logOf(view)).toEqual([
      ["stdout", "[INFO]  git: found at /usr/bin/git"],
      ["stdout", "[INFO]  tofu 1.8.2 (needs >= 1.6): found at /usr/bin/tofu"],
      ["stderr", "[WARN]  gh: not found on PATH. This tool is optional."],
      ["stderr", "The required tools are installed. Optional tools to install or update: gh."],
    ])
    expect(asTask(view).findings).toEqual({
      tools: {
        git: { status: "found", path: "/usr/bin/git" },
        tofu: { status: "found", path: "/usr/bin/tofu", version: "1.8.2" },
        gh: { status: "missing" },
      },
    })
  })

  it("looks the tools up with bash, then runs each version command with the tool's path and arguments, in the run's folder and environment", async () => {
    const spawns = await withSession(
      block(
        'id="tools" title="Tools"',
        `
tools:
  - git
  - name: tofu
    version: ">= 1.6"
  - name: kubectl
    versionArgs: [version, --client]
`,
      ),
      (s) => Effect.as(s.run("tools"), s.computer.spawns),
    )
    expect(spawns.map(({ argv }) => argv)).toEqual([
      ["bash", "-c", LOOKUP_SCRIPT, "runbooks", "git", "tofu", "kubectl"],
      ["bash", "-c", PROBE_SCRIPT, "runbooks", "/usr/bin/tofu", "--version"],
      ["bash", "-c", PROBE_SCRIPT, "runbooks", "/usr/bin/kubectl", "version", "--client"],
    ])
    expect(new Set(spawns.map(({ cwd }) => cwd)).size).toBe(1)
    expect(spawns[0]?.cwd).toStartWith("/work/")
    for (const { env } of spawns)
      expect(env).toMatchObject({ PATH: "/usr/bin:/bin", HOME: "/home/someone" })
    expect(JSON.stringify([spawns[0]?.argv, spawns.map(({ env }) => env)])).not.toMatch(
      /MISE_OFFLINE|TFENV_AUTO_INSTALL|RUSTUP_AUTO_INSTALL/,
    )
  })

  it("fails when a required tool is missing or the wrong version, with the summary as its error, and gives no outputs", async () => {
    const [status, outputs, view] = await withSession(
      block(
        'id="tools" title="Tools"',
        `
tools:
  - git
  - name: tofu
    version: ">= 1.9"
  - terraform
`,
      ),
      (s) => Effect.all([s.run("tools"), s.outputs, s.block("tools")]),
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: { _tag: "TaskFailed", message: "Tools to install or update: tofu, terraform." },
    })
    expect(outputs).toEqual({})
    expect(asTask(view).findings).toEqual({
      tools: {
        git: { status: "found", path: "/usr/bin/git" },
        tofu: { status: "wrongVersion", path: "/usr/bin/tofu", version: "1.8.2" },
        terraform: { status: "missing" },
      },
    })
    expect(logOf(view).slice(1)).toEqual([
      [
        "stderr",
        "[ERROR] tofu 1.8.2 at /usr/bin/tofu doesn't meet the version requirement >= 1.9.",
      ],
      ["stderr", "[ERROR] terraform: not found on PATH."],
      ["stderr", "[ERROR] Tools to install or update: tofu, terraform."],
    ])
  })

  it("is met by any one tool of an anyOf list", async () => {
    const statuses = await withSession(
      [
        block('id="either" title="Either"', "tools:\n  - anyOf: [glab, git]"),
        block('id="neither" title="Neither"', "tools:\n  - anyOf: [glab, gh]"),
      ].join("\n\n"),
      (s) => Effect.all([s.run("either"), s.run("neither")]),
    )
    expect(statuses).toEqual([
      { _tag: "Done", outcome: "success" },
      expect.objectContaining({
        _tag: "Failed",
        error: expect.objectContaining({ message: "Tools to install or update: glab or gh." }),
      }),
    ])
  })

  it("finds a tool broken whose version command fails, and says what it printed", async () => {
    const [status, view] = await withSession(
      block('id="tools" title="Tools"', 'tools:\n  - name: tofu\n    version: ">= 1.6"'),
      (s) => Effect.all([s.run("tools"), s.block("tools")]),
      computer({
        tofu: {
          path: "/usr/bin/tofu",
          prints: "mise ERROR No version is set for shim: tofu\nmise use -g tofu@1.8.2",
          exit: 1,
        },
      }),
    )
    expect(status).toMatchObject({ _tag: "Failed" })
    expect(logOf(view)).toEqual([
      [
        "stderr",
        '[ERROR] tofu at /usr/bin/tofu doesn\'t run: "tofu --version" exited with code 1. It printed:',
      ],
      ["stderr", "[ERROR]   mise ERROR No version is set for shim: tofu"],
      ["stderr", "[ERROR]   mise use -g tofu@1.8.2"],
      ["stderr", "[ERROR] Tools to install or update: tofu."],
    ])
  })

  it("runs at most four version commands at once", async () => {
    const names = ["a1", "a2", "a3", "a4", "a5", "a6"]
    const installed = Object.fromEntries(
      names.map((name) => [name, { path: `/usr/bin/${name}`, prints: `${name} 1.0.0` }]),
    )
    const on = computer(installed, { delayMs: 20 })
    const status = await withSession(
      block(
        'id="tools" title="Tools"',
        `tools:\n${names.map((name) => `  - name: ${name}\n    version: ">= 1"`).join("\n")}`,
      ),
      (s) => s.run("tools"),
      on,
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    expect(on.most()).toBe(4)
  })

  it("fails when bash can't run, naming the error's code, never its message", async () => {
    const status = await withSession(
      block('id="tools" title="Tools"', "tools:\n  - git"),
      (s) => s.run("tools"),
      computer(USUAL, { bash: false }),
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message:
          "Runbooks couldn't check the tools, because it couldn't start bash (ENOENT). No tool was checked.",
      },
    })
    expect(JSON.stringify(status)).not.toContain("secret")
  })

  it("fails when Runbooks won't start bash, with the reason", async () => {
    const status = await withSession(
      block('id="tools" title="Tools"', "tools:\n  - git"),
      (s) => s.run("tools"),
      computer(USUAL, { bash: false, reason: "the bash on PATH is WSL's" }),
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        message:
          "Runbooks couldn't check the tools, because it couldn't start bash: the bash on PATH is WSL's. No tool was checked.",
      },
    })
  })
})

const drawnOf = (view: BlockView) => {
  const { status, findings } = asTask(view)
  const html = renderToStaticMarkup(
    createElement(PrerequisitesView, {
      props: { yaml: Schema.decodeUnknownSync(ToolListYaml)({ tools: ["tofu"] }) },
      markdown: {},
      status,
      resultLine: (words) => createElement("p", { "data-testid": "result-line" }, words),
      ...(findings === undefined
        ? {}
        : { findings: Schema.decodeUnknownSync(CheckFindings)(findings) }),
    }),
  )
  return {
    status: Schema.encodeSync(BlockStatus)(status),
    line: /<p data-testid="result-line">(.*?)<\/p>/s
      .exec(html)?.[1]
      ?.replace(/<[^>]+>/g, "")
      .replaceAll("&#x27;", "'"),
    tool: /data-status="([a-zA-Z]+)"/.exec(html)?.[1],
  }
}

describe("a resumed session", () => {
  const stopped = (s: Session) =>
    Effect.andThen(s.start("tools"), Effect.andThen(s.stop("tools"), s.block("tools")))
  const ran = (s: Session) => Effect.andThen(s.run("tools"), s.block("tools"))

  it.each([
    [
      "a stopped check",
      computer({ tofu: { path: "/usr/bin/tofu", hangs: true } }),
      stopped,
      {
        status: { _tag: "Failed", error: { _tag: "TaskCancelled" } },
        line: "The check was stopped, so there are no results.",
        tool: "unchecked",
      },
    ],
    [
      "a check that couldn't look",
      computer(USUAL, { bash: false }),
      ran,
      {
        status: {
          _tag: "Failed",
          error: {
            _tag: "TaskFailed",
            message:
              "Runbooks couldn't check the tools, because it couldn't start bash (ENOENT). No tool was checked.",
            neverStarted: { why: "programMissing", program: "bash" },
          },
        },
        line: "Runbooks couldn't check the tools, because it couldn't start bash (ENOENT). No tool was checked.",
        tool: "unchecked",
      },
    ],
    [
      "a missing tool",
      computer({}),
      ran,
      {
        status: {
          _tag: "Failed",
          error: {
            _tag: "TaskFailed",
            message: "Tools to install or update: tofu.",
            verdict: true,
          },
        },
        line: "Fix these, then check again: tofu (not found).",
        tool: "missing",
      },
    ],
  ] as const)("shows what it showed before it closed: %s", async (_name, on, check, shown) => {
    const database = memorySessionDatabase()
    const runbook = block(
      'id="tools" title="Tools"',
      'tools:\n  - name: tofu\n    version: ">= 1.6"',
    )
    const inSession = <A>(use: (s: Session) => Effect.Effect<A, unknown>) =>
      withSession(runbook, use, on, undefined, {}, database)

    const before = await inSession(check)
    const after = await inSession((s) =>
      Effect.andThen(s.client.ResumeSession({ session: s.session }), s.block("tools")),
    )

    expect(drawnOf(before)).toStrictEqual(shown)
    expect(drawnOf(after)).toStrictEqual(shown)
  })
})

describe("its words", () => {
  it("calls its run Check the tools, and says Checking the tools while it runs", async () => {
    const [view, running] = await withSession(
      block('id="tools" title="Tools"', "tools:\n  - git"),
      (s) =>
        Effect.gen(function* () {
          const before = yield* s.block("tools")
          yield* s.start("tools")
          const whileRunning = statusOf(yield* s.block("tools"))
          yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("tools"),
            timeoutMillis: 10_000,
          })
          return [before, whileRunning] as const
        }),
      computer(USUAL, { delayMs: 300 }),
    )
    expect(asTask(view).labels).toEqual({
      run: "Check the tools",
      running: "Checking the tools",
      again: "Check again",
    })
    expect(running).toEqual({ _tag: "Running" })
  })
})

describe("its words", () => {
  it("name no Reset: Check again is how it runs again", async () => {
    const view = await withSession(block('id="tools" title="Tools"', "tools:\n  - git"), (s) =>
      s.block("tools"),
    )
    expect(asTask(view).labels).not.toHaveProperty("reset")
  })
})

describe("what a check gives", () => {
  it("gives every output it declares when it passes or warns, empty where it doesn't apply, and a block that reads one runs with it", async () => {
    const runbook = [
      block('id="tools" title="Tools"', TOOLS),
      '<Run id="uses" command="uses" env={{ TOFU: "{{ .outputs.tools.tofu_path }}", GH: "{{ .outputs.tools.gh_path }}" }} />',
    ].join("\n\n")
    const [before, outputs, after] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const waiting = statusOf(yield* s.block("uses"))
        yield* s.run("tools")
        return [waiting, yield* s.outputs, statusOf(yield* s.block("uses"))] as const
      }),
    )
    expect(before).toMatchObject({ _tag: "Blocked" })
    const shown = (value: string) => ({ _tag: "Shown", value })
    expect(outputs).toEqual({
      tools: {
        git_path: shown("/usr/bin/git"),
        tofu_path: shown("/usr/bin/tofu"),
        tofu_version: shown("1.8.2"),
        tofu_error: shown(""),
        gh_path: shown(""),
      },
    })
    expect(after).toEqual({ _tag: "Idle" })
  })

  it("declares a version and an error only for a tool whose version it reads", () => {
    const list = Schema.decodeUnknownSync(ToolListYaml)({
      tools: ["git", { name: "tofu", version: ">= 1" }],
    })
    expect(Object.keys(prerequisites.outputs({ title: "Tools", yaml: list }))).toEqual([
      "git_path",
      "tofu_path",
      "tofu_version",
      "tofu_error",
    ])
  })
})

describe("where it looks", () => {
  it("looks on the PATH its envFrom and env give, so a tool an earlier block installed is found", async () => {
    const installed = {
      ...USUAL,
      "runbooks-demo-tool": { path: "/opt/tools/bin/runbooks-demo-tool", prints: "1.2.3" },
    }
    const yaml = 'tools:\n  - name: runbooks-demo-tool\n    version: ">= 1.0"'
    const runbook = [
      '<Installer id="install" />',
      block('id="before" title="Before"', yaml),
      block('id="after" title="After" envFrom={["install"]}', yaml),
      block('id="own" title="Own" env={{ PATH: "/opt/tools/bin" }}', yaml),
    ].join("\n\n")
    const statuses = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const before = yield* s.run("before")
          const waiting = statusOf(yield* s.block("after"))
          yield* s.run("install")
          return [before, waiting, yield* s.run("after"), yield* s.run("own")] as const
        }),
      computer(installed),
    )
    expect(statuses).toEqual([
      expect.objectContaining({ _tag: "Failed" }),
      expect.objectContaining({ _tag: "Blocked" }),
      { _tag: "Done", outcome: "success" },
      { _tag: "Done", outcome: "success" },
    ])
  })
})

describe("what its checks run with", () => {
  const ELSEWHERE = {
    ...USUAL,
    "runbooks-demo-tool": { path: "/opt/tools/bin/runbooks-demo-tool", prints: "1.2.3" },
  }
  const YAML = 'tools:\n  - name: runbooks-demo-tool\n    version: ">= 1.0"'

  it("runs them with the login of a credential block it names in envFrom, waiting for its sign-in", async () => {
    const found = Effect.runSync(Deferred.make<void>())
    const on = computer(USUAL)
    const [waiting, ended] = await withSession(
      [
        '<CloudLogin id="cloud" account="111" role="Admin" />',
        block('id="tools" title="Tools" envFrom={["cloud"]}', "tools:\n  - git\n  - tofu"),
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const before = statusOf(yield* s.block("tools"))
          yield* Deferred.succeed(found, undefined)
          while (statusOf(yield* s.block("tools"))?._tag === "Blocked") yield* Effect.sleep(5)
          return [before, yield* s.run("tools")] as const
        }),
      on,
      undefined,
      { cloud: cloudFoundOnce(found) },
    )
    expect(waiting).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("cloud"), capability: "env" }],
    })
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(on.spawns.length).toBeGreaterThan(0)
    for (const { env } of on.spawns) expect(env).toMatchObject({ CLOUD_TOKEN: "tok-SECRET" })
  })

  it("looks on a PATH its env takes from a form it names in inputsId, waiting for it to have one", async () => {
    const [waiting, ended] = await withSession(
      [
        ['<Form id="where">', "```yaml", "- name: dir", "  type: string", "```", "</Form>"].join(
          "\n",
        ),
        block(
          'id="tools" title="Tools" inputsId="where" env={{ PATH: "{{ .inputs.dir }}" }}',
          YAML,
        ),
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const before = statusOf(yield* s.block("tools"))
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("where"),
            values: { dir: "/opt/tools/bin" },
          })
          yield* s.start("where")
          return [before, yield* s.run("tools")] as const
        }),
      computer(ELSEWHERE),
    )
    expect(waiting).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "EmptyInput", block: blockId("where"), input: "dir" }],
    })
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
  })
})

describe("PATH read again before each check", () => {
  const WORDS =
    "Runbooks couldn't read PATH again from your login shell: /bin/zsh didn't finish within 10 seconds."
  const later = () =>
    computer({
      ...USUAL,
      gh: { path: "/opt/homebrew/bin/gh", prints: "gh version 2.40.0" },
    })

  it("waits for a read that started, then looks on the PATH it read, so it finds a tool installed since; and reads again for Check again", async () => {
    let path = "/usr/bin:/bin"
    let asks = 0
    const asked = Deferred.makeUnsafe<void>()
    const released = Deferred.makeUnsafe<void>()
    const live: LiveEnvironment = {
      now: Effect.sync(() => ({ PATH: path })),
      freshPath: Effect.gen(function* () {
        asks++
        yield* Deferred.succeed(asked, undefined)
        yield* Deferred.await(released)
        path = "/usr/bin:/bin:/opt/homebrew/bin"
        return Option.none()
      }),
    }
    const seen = await withSession(
      block('id="tools" title="Tools"', TOOLS),
      (s) =>
        Effect.gen(function* () {
          yield* s.start("tools")
          yield* Deferred.await(asked)
          const lookedWhileReading = s.computer.spawns.length
          yield* Deferred.succeed(released, undefined)
          const first = yield* s.wait("tools")
          const view = yield* s.block("tools")
          const again = yield* s.run("tools")
          return { lookedWhileReading, first, view, again }
        }),
      later(),
      live,
    )
    expect(seen.lookedWhileReading).toBe(0)
    expect(seen.first).toEqual({ _tag: "Done", outcome: "success" })
    expect(asTask(seen.view).findings).toEqual({
      tools: {
        git: { status: "found", path: "/usr/bin/git" },
        tofu: { status: "found", path: "/usr/bin/tofu", version: "1.8.2" },
        gh: { status: "found", path: "/opt/homebrew/bin/gh" },
      },
    })
    expect(seen.again).toEqual({ _tag: "Done", outcome: "success" })
    expect(asks).toBe(2)
  })

  it("looks on the PATH from before when PATH couldn't be read again, which the engine says under the block and in its log; the tools decide how it ends", async () => {
    const live: LiveEnvironment = {
      now: Effect.succeed({}),
      freshPath: Effect.succeed(Option.some({ message: WORDS })),
    }
    const said = `${WORDS} The run used the PATH from before.`
    const [passed, passedView] = await withSession(
      block('id="tools" title="Tools"', "tools:\n  - git"),
      (s) => Effect.all([s.run("tools"), s.block("tools")]),
      later(),
      live,
    )
    expect(passed).toEqual({ _tag: "Done", outcome: "success" })
    expect(logOf(passedView)).toEqual([
      ["stderr", said],
      ["stdout", "[INFO]  git: found at /usr/bin/git"],
      ["stdout", "[INFO]  git is installed."],
    ])
    expect(asTask(passedView).notices).toEqual([
      { heading: "The run used the PATH from before", message: WORDS },
    ])
    expect(asTask(passedView).findings).toEqual({
      tools: { git: { status: "found", path: "/usr/bin/git" } },
    })
    const [warned, warnedView] = await withSession(
      block('id="tools" title="Tools"', TOOLS),
      (s) => Effect.all([s.run("tools"), s.block("tools")]),
      later(),
      live,
    )
    expect(warned).toEqual({ _tag: "Done", outcome: "warning", optional: true })
    expect(asTask(warnedView).findings).toMatchObject({ tools: { gh: { status: "missing" } } })
    expect(asTask(warnedView).notices).toEqual(asTask(passedView).notices)
  })

  it("looks on the PATH it has, with nothing to say, where the entry point reads none, as the CLI's", async () => {
    const [status, view] = await withSession(
      block('id="tools" title="Tools"', "tools:\n  - git"),
      (s) => Effect.all([s.run("tools"), s.block("tools")]),
      later(),
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    expect(asTask(view).findings).toEqual({
      tools: { git: { status: "found", path: "/usr/bin/git" } },
    })
    expect(logOf(view)[0]).toEqual(["stdout", "[INFO]  git: found at /usr/bin/git"])
    expect(asTask(view).notices).toBeUndefined()
  })
})

describe("beside an exclusive task", () => {
  it("waits while one runs, and holds one back while it runs, as a task that runs processes does", async () => {
    // The stand-in's processes take 300ms to end, so the check is still running when `seed` is asked.
    const runbook = [
      '<Solo exclusive id="migrate" />',
      '<Solo exclusive id="seed" />',
      block('id="tools" title="Tools"', "tools:\n  - git"),
    ].join("\n\n")
    const slow = computer(USUAL, { delayMs: 300 })
    const [whileSolo, refusedWhileSolo, seedWhileChecking] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.start("migrate")
          const held = statusOf(yield* s.block("tools"))
          const refused = yield* Effect.flip(s.start("tools"))
          yield* s.stop("migrate")
          yield* s.start("tools")
          const holding = statusOf(yield* s.block("seed"))
          yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("tools"),
            timeoutMillis: 10_000,
          })
          return [held, refused, holding] as const
        }),
      slow,
    )
    expect(whileSolo).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("migrate"), runsAlone: "running" }],
    })
    expect(refusedWhileSolo).toMatchObject({ _tag: "Refused", reason: whileSolo })
    expect(seedWhileChecking).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("tools"), runsAlone: "waiting" }],
    })
  })

  it("with `exclusive` itself, holds back a task that runs processes while it runs, and waits for one that is running", async () => {
    const runbook = [
      '<Solo id="migrate" />',
      '<Solo id="seed" />',
      block('id="tools" title="Tools" exclusive', "tools:\n  - git"),
    ].join("\n\n")
    const [seed, tools] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.start("migrate")
          const whileSeeding = statusOf(yield* s.block("tools"))
          yield* s.stop("migrate")
          yield* s.start("tools")
          const whileChecking = statusOf(yield* s.block("seed"))
          yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("tools"),
            timeoutMillis: 10_000,
          })
          return [whileChecking, whileSeeding] as const
        }),
      computer(USUAL, { delayMs: 300 }),
    )
    expect(seed).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("tools"), runsAlone: "running" }],
    })
    expect(tools).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("migrate"), runsAlone: "waiting" }],
    })
  })
})

describe("the tool list it shows", () => {
  it("fills a value an install hint reads in what it shows, which holds nothing back, and keeps a tool's own template as written", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: Mirror",
      "  type: string",
      "  default: mirror.example.com",
      "```",
      "</Form>",
      "",
      block(
        'id="tools" title="Tools" inputsId="config"',
        `
tools:
  - name: docker
    versionArgs: [version, --format, "{{ .Client.Version }}"]
    install: "Download it from {{ .inputs.Mirror }}."
`,
      ),
    ].join("\n")
    const parsed = parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })
    expect(configErrors(parsed)).toEqual([])
    const [status, toolsShow, written] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const { shown } = yield* s.client.GetSession({ session: s.session })
          const { blocks } = yield* s.client.GetDocument({ session: s.session })
          return [
            statusOf(yield* s.block("tools")),
            shown.find(({ index }) => index === 1),
            blocks[1],
          ] as const
        }),
      computer({ docker: { path: "/usr/bin/docker", prints: "27.1.1" } }),
    )
    const hint = (value: string) => ({
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value }] }],
    })
    expect(written?._tag === "Configured" && written.markdown).toEqual({
      "yaml.0.install": hint("Download it from {{ .inputs.Mirror }}."),
    })
    expect(toolsShow?.markdown).toEqual({
      "yaml.0.install": hint("Download it from mirror.example.com."),
    })
    expect(status).toEqual({ _tag: "Idle" })
    expect(toolsShow?.props).toMatchObject({
      yaml: {
        tools: [
          {
            name: "docker",
            versionArgs: ["version", "--format", "{{ .Client.Version }}"],
            install: "Download it from mirror.example.com.",
          },
        ],
      },
    })
  })
})

describe("the parts of its frame it folds", () => {
  it("folds its log and its outputs: the window keeps both closed until they are opened", async () => {
    const document = await withSession(block('id="tools" title="Tools"', TOOLS), (s) =>
      s.client.GetDocument({ session: s.session }),
    )
    expect(document.blocks.map((one) => ("folds" in one ? one.folds : undefined))).toEqual([
      ["log", "outputs"],
    ])
  })
})

describe("a Prerequisites that cannot run", () => {
  const errorsOf = (runbook: string) =>
    configErrors(parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" }))

  it("is a configuration error without a title with text in it, or without its YAML", () => {
    const errors = errorsOf(
      [
        block('id="untitled"', "tools:\n  - git"),
        block('title="  " id="blank"', "tools:\n  - git"),
        '<Prerequisites id="empty" title="Tools" />',
        block(
          'id="said" title="Tools" successMessage="Fine" warnMessage="Low" failMessage="Bad" runningMessage="Looking"',
          "tools:\n  - git",
        ),
      ].join("\n\n"),
    )
    expect(errors.map((e) => [e.code, e.location.span.start.line, e.message])).toEqual([
      ["badProp", 1, "<Prerequisites> needs the `title` prop."],
      [
        "badProp",
        8,
        'the `title` prop of <Prerequisites>: it holds no text: name it, such as title="Tools this runbook needs"',
      ],
      ["badChildren", 15, "<Prerequisites> needs its YAML, in a ```yaml code fence inside it."],
    ])
  })

  it("refuses a tool whose output would have a name of more than 100 characters", () => {
    const messages = (tool: string) =>
      errorsOf(block('id="t" title="Tools"', `tools:\n  - ${tool}`)).map((e) => [
        e.code,
        e.location.span.start.line,
        e.message,
      ])
    expect(messages("x".repeat(95))).toEqual([])
    expect(messages("x".repeat(96))).toEqual([
      [
        "nameTooLong",
        1,
        `the name of the output "${"x".repeat(60)}…" of <Prerequisites> is 101 characters long, and can have at most 100.`,
      ],
    ])
  })

  it("says what is wrong with its tool list, each problem at its own YAML line", () => {
    const errors = errorsOf(
      block(
        'id="tools" title="Tools"',
        `
tools:
  - git
  - name: tofu
    verison: ">= 1.6"
  - name: kubectl
    versionArgs: [--context, "{{ .inputs.context }}"]
  - anyOf: [gh]
`,
      ),
    )
    expect(errors.map((e) => [e.code, e.location.span.start.line, e.message])).toEqual([
      [
        "badChildren",
        6,
        expect.stringMatching(
          /^The YAML in <Prerequisites> isn't valid: "tofu" has an unknown key "verison"\..* \(at tools\.1\.verison\)\.$/,
        ),
      ],
      [
        "badChildren",
        8,
        expect.stringContaining("a value they read would reach the tool as `{{ }}` text"),
      ],
      ["badChildren", 9, expect.stringContaining("must be a list of two or more tools")],
    ])
  })
})

describe("in instruction mode", () => {
  const written = (tools: ReadonlyArray<unknown>) =>
    prerequisites.instruction(
      { title: "Tools", yaml: Schema.decodeUnknownSync(ToolListYaml)({ tools }) },
      {
        values: new Map(),
        outputs: new Map(),
        sensitive: { values: new Set(), outputs: new Map() },
        files: new Map(),
        fileBytes: new Map(),
      },
    )
  const text = (...lines: ReadonlyArray<string>): Instruction[number] => ({
    kind: "text",
    markdown: lines.join("\n"),
  })
  const bash = (...lines: ReadonlyArray<string>): Instruction[number] => ({
    kind: "code",
    language: "bash",
    code: lines.join("\n"),
  })
  const mixed = [
    {
      name: "k9s",
      version: "~> 0.30",
      description: "Handy for watching the pods.\n",
      install: "Run `brew install k9s`.",
      optional: true,
    },
    "git",
    {
      anyOf: [{ name: "gh", install: "Run `brew install gh`." }, "glab"],
      optional: true,
      description: "Opens the pull request.",
    },
    { anyOf: ["terraform", "tofu"] },
  ]

  it("lists each requirement apart, saying only what applies to it, then how to check them", () => {
    expect(written(mixed)).toEqual([
      text(
        "- **k9s** (needs >= 0.30, < 1.0, optional): Handy for watching the pods.  ",
        "  How to install: Run `brew install k9s`.",
      ),
      text("- **git**"),
      text(
        "- Any one of these (optional)  ",
        "  Opens the pull request.",
        "  - **gh**  ",
        "    How to install: Run `brew install gh`.",
        "  - **glab**",
      ),
      text("- Any one of these", "  - **terraform**", "  - **tofu**"),
      text("To check them, run these, and compare each version with the one above:"),
      bash(
        "k9s --version",
        "command -v git",
        "command -v gh || command -v glab",
        "command -v terraform || command -v tofu",
      ),
      text("A line with || needs only one of its tools. An error for another is fine."),
    ])
  })

  it("asks to compare no version, and says nothing of ||, where the list has neither", () => {
    expect(written(["git", "jq"])).toEqual([
      text("- **git**"),
      text("- **jq**"),
      text("To check them, run:"),
      bash("command -v git", "command -v jq"),
    ])
  })

  it("draws each install hint and a list's description on a line of its own", () => {
    const afterBreaks = (node: TreeNode): ReadonlyArray<unknown> =>
      (node.children ?? []).flatMap((child, at, all) => [
        ...(child.type === "break" ? [all[at + 1]?.value] : []),
        ...afterBreaks(child),
      ])
    const drawn = written(mixed).flatMap((step) => {
      const tree = step.kind === "text" ? blockMarkdownTree(step.markdown) : undefined
      return tree === undefined ? [] : afterBreaks(tree)
    })
    expect(drawn).toEqual([
      "How to install: Run ",
      "Opens the pull request.",
      "How to install: Run ",
    ])
  })
})

describe("what it keeps of what a tool printed", () => {
  const versioned = (names: ReadonlyArray<string>, extra = "") =>
    block(
      'id="tools" title="Tools"',
      `tools:\n${names.map((name) => `  - name: ${name}\n    version: ">= 1"${extra}`).join("\n")}`,
    )

  it("hides a password and a token in the findings, the outputs and the log, across a cut line too", async () => {
    const secrets = `\u001b[31mfatal:\u001b[0m https://me:hunter2-pw@example.com/x ghp_\u001b[1m${"a1".repeat(18)}`
    const across = `${"x ".repeat(8_182)}https://me:hunter2-pw@example.com/x`
    expect(across.slice(0, 16_384)).toEndWith("https://me:hunter2-p")
    const prints = `${secrets}\n${across}`
    const [status, view, outputs] = await withSession(
      versioned(["gh", "glab"], "\n    optional: true"),
      (s) => Effect.all([s.run("tools"), s.block("tools"), s.outputs]),
      computer({
        gh: { path: "/usr/bin/gh", prints, exit: 1 },
        glab: { path: "/usr/bin/glab", prints },
      }),
    )
    expect(status).toMatchObject({ outcome: "warning" })
    for (const place of [logOf(view), asTask(view).findings, outputs]) {
      const text = JSON.stringify(place)
      expect(text).toContain("fatal: https://[REDACTED]@example.com/x [REDACTED]")
      expect(text).not.toContain("hunter2")
      expect(text).not.toContain("a1a1")
    }
    expect(JSON.stringify(logOf(view))).toContain("x x …")
  })

  it("gives findings for all of 30 tools that each print 100,000 characters", async () => {
    const names = Array.from({ length: 30 }, (_, n) => `tool${n}`)
    const prints = Array<string>(50)
      .fill(`\u001b[31m${"noise ".repeat(332)}\u001b[0m`)
      .join("\n")
    expect(prints.length).toBeGreaterThan(100_000)
    const view = await withSession(
      versioned(names),
      (s) => Effect.andThen(s.run("tools"), s.block("tools")),
      computer(
        Object.fromEntries(
          names.map((name, n) => [name, { path: `/usr/bin/${name}`, prints, exit: n % 2 }]),
        ),
      ),
    )
    const findings = Schema.decodeUnknownSync(CheckFindings)(asTask(view).findings)
    expect(Object.keys(findings.tools)).toEqual(names)
    for (const finding of Object.values(findings.tools)) {
      expect(finding).toMatchObject({ more: true })
      expect(JSON.stringify(finding)).toContain("noise noise")
    }
    expect(JSON.stringify(findings).length).toBeLessThanOrEqual(LIMITS.maxFindingsChars)
  })

  it("reads a version from a command's first 100 lines and no further", async () => {
    const after = (lines: number) =>
      withSession(
        versioned(["tofu"]),
        (s) => s.run("tools"),
        computer({
          tofu: { path: "/usr/bin/tofu", prints: `${"noise\n".repeat(lines)}v1.8.2` },
        }),
      )
    expect(await after(99)).toMatchObject({ _tag: "Done" })
    expect(await after(100)).toMatchObject({ _tag: "Failed" })
  })

  it("logs 1,000 of the lines a broken tool printed, then says there was more", async () => {
    const prints = Array.from({ length: 1_001 }, (_, n) => `line ${n + 1}.`).join("\n")
    const view = await withSession(
      versioned(["tofu"]),
      (s) =>
        Effect.andThen(
          s.run("tools"),
          s.client.GetBlock({ session: s.session, block: blockId("tools"), logLimit: 2_000 }),
        ),
      computer({ tofu: { path: "/usr/bin/tofu", prints, exit: 1 } }),
    )
    const log = JSON.stringify(logOf(view))
    expect(log).toContain("line 1000.")
    expect(log).not.toContain("line 1001.")
    expect(log).toContain("  …")
  })

  it.each([
    { reason: "the bash on PATH is WSL's", why: ": the bash on PATH is WSL's." },
    { reason: undefined, why: " (EACCES)." },
  ])("says Runbooks couldn't start a tool, as$why", async ({ reason, why }) => {
    const on = failingToStart(computer(USUAL), PROBE_SCRIPT, {
      cause: Object.assign(new Error("spawn bash"), { code: "EACCES" }),
      failure: { why: "notPermitted" },
      ...(reason === undefined ? {} : { reason }),
    })
    const [view, outputs] = await withSession(
      versioned(["tofu"], "\n    optional: true"),
      (s) => Effect.andThen(s.run("tools"), Effect.all([s.block("tools"), s.outputs])),
      on,
    )
    const error = `Runbooks couldn't start "tofu --version"${why}`
    expect(asTask(view).findings).toMatchObject({
      tools: { tofu: { error, how: "notStarted" } },
    })
    expect(JSON.stringify(outputs)).toContain(JSON.stringify(error))
  })
})

describe("a check that names a repository", () => {
  it("waits for the block that gives it, runs in its folder, and says the folder in its findings", async () => {
    const [waiting, ended, view, spawns] = await withSession(
      [
        '<Clone id="clone" url="https://example.com/infra.git" />',
        block('id="tools" title="Tools" repository="clone"', "tools:\n  - git"),
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const before = statusOf(yield* s.block("tools"))
          yield* s.run("clone")
          const after = yield* s.run("tools")
          return [before, after, yield* s.block("tools"), s.computer.spawns] as const
        }),
    )
    expect(waiting).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("clone"), capability: "repository" }],
    })
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    const folder = spawns[0]?.cwd
    expect(folder).toEndWith("/infra")
    expect(asTask(view).findings).toMatchObject({ folder })
  })
})

describe("a check that can't start bash", () => {
  const folder = "/work/s/infra"
  const repository = {
    block: blockId("clone"),
    path: folder,
    remoteUrl: Option.none(),
    branch: Option.none(),
  }
  const ends = (
    script: string,
    start: Parameters<typeof failingToStart>[2],
    at: { readonly repository?: typeof repository } = {},
  ) =>
    Effect.runPromise(
      Stream.runCollect(
        runCheck(
          Schema.decodeUnknownSync(ToolListYaml)({ tools: [{ name: "tofu", version: ">= 1" }] }),
          { cwd: folder, env: { PATH: Redacted.make("/usr/bin") }, ...at },
        ),
      ).pipe(
        Effect.provideService(
          ProcessSpawner,
          failingToStart(computer(USUAL), script, start).spawner,
        ),
        Effect.exit,
      ),
    )

  describe.each([
    ["the lookup", LOOKUP_SCRIPT],
    ["a tool's version command", PROBE_SCRIPT],
  ])("at %s", (_at, script) => {
    it.each([
      ["The repository's folder is no longer there.", "ENOENT", false, { repository }],
      ["A file is in the place of the repository's folder.", "ENOTDIR", true, { repository }],
      ["The session's folder is no longer there.", "ENOENT", false, {}],
      ["A file is in the place of the session's folder.", "ENOTDIR", true, {}],
    ] as const)("says of its folder: %s", async (message, code, fileInItsPlace, at) => {
      const start = {
        cause: Object.assign(new Error("spawn bash"), { code }),
        failure: { why: "folderMissing", folder, fileInItsPlace },
      } as const
      expect(await ends(script, start, at)).toEqual(
        Exit.fail(
          new TaskFailed({
            message,
            neverStarted: { why: "folderMissing", program: "bash", folder },
          }),
        ),
      )
    })
  })

  it.each([
    [" (ENOENT).", { failure: { why: "programMissing" }, cause: { code: "ENOENT" } }],
    [" (EACCES).", { failure: { why: "notPermitted", folder }, cause: { code: "EACCES" } }],
    [
      ": the bash on PATH is WSL's.",
      { failure: { why: "other" }, cause: new Error("WSL"), reason: "the bash on PATH is WSL's" },
    ],
  ] as const)("says why, in a folder that is there%s", async (why, start) => {
    expect(await ends(LOOKUP_SCRIPT, start, { repository })).toEqual(
      Exit.fail(
        new TaskFailed({
          message: `Runbooks couldn't check the tools, because it couldn't start bash${why} No tool was checked.`,
          neverStarted: { ...start.failure, program: "bash" },
        }),
      ),
    )
  })
})

describe("its time limits", () => {
  const input = {
    cwd: "/work/s",
    env: { PATH: Redacted.make("/usr/bin") },
    envSources: new Map(),
  }
  const timed = <A, E>(
    run: Effect.Effect<A, E, FileSystem | ProcessSpawner>,
    on: Computer,
    after: number,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(run)
        yield* TestClock.adjust(after)
        return yield* Fiber.await(fiber)
      }).pipe(
        Effect.provide(Layer.succeed(ProcessSpawner, on.spawner)),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem())),
        Effect.provide(TestClock.layer()),
      ),
    )

  it("finds a tool broken whose version command doesn't finish, and stops it", async () => {
    const on = computer({ tofu: { path: "/usr/bin/tofu", hangs: true } })
    const list = Schema.decodeUnknownSync(ToolListYaml)({
      tools: [{ name: "tofu", version: ">= 1" }],
    })
    const exit = await timed(
      Stream.runCollect(Stream.result(runCheck(list, input))),
      on,
      PROBE_TIMEOUT_MS,
    )
    const events = Exit.isSuccess(exit) ? exit.value : []
    expect(
      events.map((event) => (Result.isSuccess(event) ? event.success : event.failure)),
    ).toEqual([
      {
        _tag: "Log",
        stream: "stderr",
        line: expect.stringContaining(
          "[ERROR] tofu at /usr/bin/tofu doesn't run: \"tofu --version\" didn't finish within 15 seconds.",
        ),
      },
      {
        _tag: "Log",
        stream: "stderr",
        line: expect.stringContaining("[ERROR] Tools to install or update: tofu."),
      },
      {
        _tag: "Findings",
        findings: {
          tools: {
            tofu: {
              status: "broken",
              path: "/usr/bin/tofu",
              error: '"tofu --version" didn\'t finish within 15 seconds.',
              how: "tooSlow",
            },
          },
        },
      },
      new TaskFailed({ message: "Tools to install or update: tofu.", verdict: true }),
    ])
    expect(on.kills()).toBe(2)
  })

  it("fails the check when the lookup doesn't finish", async () => {
    const hanging: Computer = {
      ...computer({}),
      spawner: {
        spawn: () =>
          Effect.succeed({
            output: Stream.never,
            exitCode: Effect.never,
            overMemoryLimit: Effect.succeed(false),
            kill: Effect.void,
          }),
      },
    }
    const list = Schema.decodeUnknownSync(ToolListYaml)({ tools: ["git"] })
    const exit = await timed(Stream.runCollect(runCheck(list, input)), hanging, LOOKUP_TIMEOUT_MS)
    expect(exit).toEqual(
      Exit.fail(
        new TaskFailed({
          message:
            "Runbooks couldn't check the tools: bash took more than 10 seconds to look for them. No tool was checked. Check again.",
        }),
      ),
    )
  })

  it("keeps the first lines a command prints, and reads the rest so it can finish", async () => {
    const prints = Array.from({ length: PROBE_LINES_KEPT + 50 }, (_, n) => `line ${n}`).join("\n")
    const on = computer({ chatty: { path: "/usr/bin/chatty", prints, exit: 3 } })
    const exit = await timed(
      runBash(["-c", PROBE_SCRIPT, "runbooks", "/usr/bin/chatty"], input, PROBE_TIMEOUT_MS, {
        lines: PROBE_LINES_KEPT,
      }),
      on,
      0,
    )
    expect(Exit.isSuccess(exit) ? exit.value : exit).toMatchObject({
      _tag: "Ran",
      exitCode: 3,
      lines: Array.from({ length: PROBE_LINES_KEPT }, (_, n) => ({
        line: `line ${n}`,
        source: "stdout",
        cut: 0,
      })),
    })
    expect(on.kills()).toBe(1)
  })
})
