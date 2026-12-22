import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted, Schema } from "effect"
import { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { loadRunbook } from "@runbooks/core/document/load"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineClient, SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import {
  type BashDoes,
  type BashSpawn,
  testBash,
  writtenScript,
} from "@runbooks/core/test-utils/TestBash"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { check } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, Check: check }
const blockId = Schema.decodeSync(BlockId)

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly spawns: ReadonlyArray<BashSpawn>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly start: (block: string) => Effect.Effect<unknown, unknown>
  readonly stop: (block: string) => Effect.Effect<unknown, unknown>
  readonly status: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
}

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  does: (spawn: BashSpawn) => BashDoes = () => ({}),
): Promise<A> => {
  const fs = testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])
  const bash = testBash(fs, does)
  return Effect.runPromise(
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
          spawns: bash.spawns,
          run: (block) => Effect.andThen(start(block), wait(block)),
          start,
          stop: (block) => Effect.andThen(client.CancelBlock(target(block)), wait(block)),
          status: (block) => Effect.map(client.GetBlock(target(block)), (view) => statusOf(view)),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(
          Layer.merge(Layer.succeed(FileSystem, fs), Layer.succeed(ProcessSpawner, bash.spawner)),
        ),
      ),
    ),
  )
}

const spawned = (s: Session, count: number) =>
  Effect.gen(function* () {
    while (s.spawns.length < count) yield* Effect.sleep(5)
  })

describe("a check", () => {
  it("ends by its exit code: 0 passes, 2 is a warning, any other fails", async () => {
    const ends = await withSession(
      ["zero", "two", "three"].map((id) => `<Check id="${id}" command="${id}" />`).join("\n\n"),
      (s) => Effect.all([s.run("zero"), s.run("two"), s.run("three")]),
      ({ script }) => ({ exit: script.endsWith("zero") ? 0 : script.endsWith("two") ? 2 : 3 }),
    )
    expect(ends).toEqual([
      { _tag: "Done", outcome: "success" },
      { _tag: "Done", outcome: "warning", exitCode: 2 },
      expect.objectContaining({ _tag: "Failed" }),
    ])
    expect(ends[2]).toMatchObject({
      error: { _tag: "TaskFailed", message: "The script exited with code 3.", exitCode: 3 },
    })
  })

  it("gives the outputs it declares when it ends in a warning, and a block that reads one runs with it", async () => {
    const [outputs, env] = await withSession(
      [
        '<Check id="disk" command="disk" outputs={["free"]} />',
        '<Check id="uses" command="uses" env={{ FREE: "{{ .outputs.disk.free }}" }} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          expect(yield* s.status("uses")).toMatchObject({ _tag: "Blocked" })
          expect(yield* s.run("disk")).toEqual({ _tag: "Done", outcome: "warning", exitCode: 2 })
          const gave = yield* s.client.GetOutputs({ session: s.session })
          expect(yield* s.run("uses")).toEqual({ _tag: "Done", outcome: "success" })
          return [gave, s.spawns[1]?.env] as const
        }),
      ({ script }) =>
        script.endsWith("disk") ? { outputs: ["free=4GB", "undeclared=no"], exit: 2 } : {},
    )
    expect(outputs).toEqual({ disk: { free: { _tag: "Shown", value: "4GB" } } })
    expect(env).toMatchObject({ FREE: "4GB" })
  })

  it("gives the variables its script writes to the blocks that name it in envFrom", async () => {
    const env = await withSession(
      [
        '<Check id="tools" command="tools" />',
        '<Check id="uses" command="uses" envFrom={["tools"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("tools")
          expect(yield* s.run("uses")).toEqual({ _tag: "Done", outcome: "success" })
          return s.spawns[1]?.env
        }),
      ({ script }) => (script.endsWith("tools") ? { exports: ["TOOLS=found"] } : {}),
    )
    expect(env).toMatchObject({ TOOLS: "found" })
  })

  it("runs its script as written: a {{ }} in it is text, which makes no error and no wait", async () => {
    const runbook = `<Check id="c" command='echo "{{ .outputs.nobody.key }}"' />`
    const parsed = parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })
    expect(configErrors(parsed)).toEqual([])
    const [ready, script] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const before = yield* s.status("c")
        yield* s.run("c")
        return [before, writtenScript(s.spawns[0])] as const
      }),
    )
    expect(ready).toEqual({ _tag: "Idle" })
    expect(script).toBe('echo "{{ .outputs.nobody.key }}"')
  })

  it("calls its run Check, and says Checking while it runs", async () => {
    const [block, running] = await withSession(
      '<Check id="c" command="c" />',
      (s) =>
        Effect.gen(function* () {
          const view = yield* s.client.GetBlock({ session: s.session, block: blockId("c") })
          yield* s.start("c")
          yield* spawned(s, 1)
          const whileRunning = yield* s.status("c")
          yield* s.stop("c")
          return [view, whileRunning] as const
        }),
      () => ({ exit: "never" }),
    )
    expect(asTask(block).labels).toEqual({ run: "Check", running: "Checking", reset: "Reset" })
    expect(running).toEqual({ _tag: "Running" })
  })
})

describe("running alone", () => {
  const held = (block: string, runsAlone: "running" | "waiting") =>
    ({ _tag: "Blocked", by: [{ _tag: "Exclusive", block: blockId(block), runsAlone }] }) as const

  it("with `exclusive`, holds every other check while it runs, and waits for one that is running", async () => {
    const seen = await withSession(
      [
        '<Check id="alone" exclusive command="alone" />',
        '<Check id="probe" command="probe" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.start("alone")
          yield* spawned(s, 1)
          const whileAlone = yield* s.status("probe")
          yield* s.stop("alone")
          yield* s.start("probe")
          yield* spawned(s, 2)
          const whileProbing = yield* s.client.RunBlock({
            session: s.session,
            block: blockId("alone"),
          })
          yield* s.stop("probe")
          return { whileAlone, whileProbing }
        }),
      () => ({ exit: "never" }),
    )
    expect(seen.whileAlone).toEqual(held("alone", "running"))
    expect(seen.whileProbing).toEqual({ _tag: "Refused", reason: held("probe", "waiting") })
  })
})

describe("its messages", () => {
  it("are its four message props, which the document names, filled and holding nothing: an output not given yet doesn't wait", async () => {
    const runbook = [
      '<Check id="disk" command="disk" outputs={["free"]} />',
      [
        '<Check id="report" command="report"',
        '  successMessage="Free: **{{ .outputs.disk.free }}**"',
        '  warnMessage="Low: {{ .outputs.disk.free }}"',
        '  failMessage="None free"',
        '  runningMessage="Looking at {{ .outputs.disk.free }}" />',
      ].join("\n"),
    ].join("\n\n")
    const [block, before, shown] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const { blocks } = yield* s.client.GetDocument({ session: s.session })
          const idle = yield* s.status("report")
          yield* s.run("disk")
          const session = yield* s.client.GetSession({ session: s.session })
          return [blocks[1], idle, session.shown.find((one) => one.index === 1)] as const
        }),
      ({ script }) => (script.endsWith("disk") ? { outputs: ["free=4GB"] } : {}),
    )
    expect(block).toMatchObject({
      messages: {
        success: "successMessage",
        warning: "warnMessage",
        failure: "failMessage",
        running: "runningMessage",
      },
    })
    expect(before).toEqual({ _tag: "Idle" })
    expect(shown?.props).toMatchObject({
      successMessage: "Free: **4GB**",
      warnMessage: "Low: 4GB",
      failMessage: "None free",
      runningMessage: "Looking at 4GB",
    })
  })
})

describe("a check that cannot run", () => {
  it("says a script file it names that doesn't exist is not found, in words a test's error_contains may hold", async () => {
    const loaded = await Effect.runPromise(
      Effect.provideService(
        loadRunbook(RUNBOOK, REGISTRY, { appVersion: "0.31.0" }),
        FileSystem,
        testFileSystem({ [RUNBOOK]: '<Check id="gone" path="gone.sh" />' }, ["/rb"]),
      ),
    )
    expect(configErrors(loaded).map((error) => [error.code, error.message])).toEqual([
      [
        "badFile",
        '`path` on <Check id="gone"> names gone.sh: script file not found. The path is relative to the runbook\'s folder.',
      ],
    ])
  })

  it("is a configuration error, saying what to change, and takes the messages it shows", () => {
    const runbook = [
      '<Check id="both" command="x" path="a.sh" />',
      '<Check id="neither" />',
      '<Check id="slow" command="x" timeoutMs={0} />',
      '<Check id="warned" command="x" warnMessage={2} />',
      '<Check id="said" command="x" successMessage="Fine" warnMessage="Low" failMessage="Bad" runningMessage="Looking" />',
    ].join("\n\n")
    const errors = configErrors(
      parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" }),
    )
    expect(errors.map((e) => [e.code, e.location.span.start.line])).toEqual([
      ["badProp", 1],
      ["badProp", 3],
      ["badProp", 5],
      ["badProp", 7],
    ])
    expect(errors.map((e) => e.message)).toEqual([
      expect.stringContaining("set `command` or `path`, not both"),
      expect.stringContaining("set `command`, the script itself, or `path`"),
      expect.stringContaining("the `timeoutMs` prop of <Check>"),
      expect.stringContaining("the `warnMessage` prop of <Check>"),
    ])
  })
})

describe("in instruction mode", () => {
  it("says to run the check, or the check script, as the runbook was trusted with it, and shows no value it reads", () => {
    const path = Schema.decodeSync(RunbookPath)("checks/disk.sh")
    const reads = {
      values: new Map([["token", Redacted.make<FieldValue>("fake-secret-4c9b")]]),
      outputs: new Map(),
      files: new Map([["checks/disk.sh", "#!/usr/bin/env bash\ndf -h"]]),
      sensitive: { values: new Set<string>(), outputs: new Map() },
      fileBytes: new Map(),
    }
    expect(check.instruction({ path }, reads)).toEqual([
      { kind: "text", markdown: "Run this check script:" },
      { kind: "code", language: "bash", code: "#!/usr/bin/env bash\ndf -h" },
    ])
    expect(check.instruction({ command: "git --version" }, reads)).toEqual([
      { kind: "text", markdown: "Run this check:" },
      { kind: "code", language: "bash", code: "git --version" },
    ])
  })

  it("gives its env as export lines in a code step of their own before the check, <key> for an input not filled in", async () => {
    const steps = await withSession(
      [
        [
          '<Form id="config">',
          "```yaml",
          "- name: host",
          "  type: string",
          "  default: db.internal",
          "- name: port",
          "  type: string",
          "```",
          "</Form>",
        ].join("\n"),
        `<Check id="c" inputsId="config" env={{ HOST: "{{ .inputs.host }}", PORT: "{{ .inputs.port }}", NOTE: "it's" }} command={'nc -z "$HOST" "$PORT"'} />`,
      ].join("\n\n"),
      (s) =>
        Effect.map(s.client.GetBlock({ session: s.session, block: blockId("c") }), (view) =>
          asTask(view).instruction?.map((step) =>
            step.kind === "text" ? { kind: step.kind, markdown: step.markdown } : step,
          ),
        ),
    )
    expect(steps).toEqual([
      { kind: "text", markdown: "Run this check:" },
      {
        kind: "code",
        language: "bash",
        code: "export HOST='db.internal'\nexport PORT='<port>'\nexport NOTE='it'\\''s'",
      },
      { kind: "code", language: "bash", code: 'nc -z "$HOST" "$PORT"' },
    ])
  })
})

describe("its script file", () => {
  // It names its file in `scripts` alone, so only the parser puts the file under the hash; a change must move it.
  const hashOf = async (script: string) => {
    const loaded = await Effect.runPromise(
      loadRunbook(RUNBOOK, REGISTRY, { appVersion: "0.31.0" }).pipe(
        Effect.provide(
          Layer.succeed(
            FileSystem,
            testFileSystem({ [RUNBOOK]: '<Check id="x" path="a.sh" />', "/rb/a.sh": script }, [
              "/rb",
            ]),
          ),
        ),
      ),
    )
    if (loaded._tag !== "Parsed") throw new Error("the runbook did not parse")
    return loaded.document.hash.combined
  }

  it("moves the document's hash when it changes", async () => {
    expect(await hashOf("echo one\n")).not.toEqual(await hashOf("echo two\n"))
    expect(await hashOf("echo one\n")).toEqual(await hashOf("echo one\n"))
  })
})

describe("the Azure tenants it needs", () => {
  const decoded = (p: object) => Schema.decodeUnknownSync(check.props)({ command: "true", ...p })

  it("names the roles it acts in, as one name or a list", () => {
    const prop: string | undefined = check.reaches?.prop
    expect(prop).toBe("azureTenants")
    expect(check.reaches?.roles(decoded({ azureTenants: "billing" }))).toEqual(["billing"])
    expect(check.reaches?.roles(decoded({ azureTenants: ["landing zone", "billing"] }))).toEqual([
      "landing zone",
      "billing",
    ])
    expect(check.reaches?.roles(decoded({}))).toEqual([])
  })

  it("refuses names that are not text, at the prop", () => {
    const errors = configErrors(
      parseRunbook(
        [
          '<Check id="a" command="x" azureTenants={[1]} />',
          '<Check id="b" command="x" azureTenants={["billing"]} />',
        ].join("\n\n"),
        REGISTRY,
        { file: RUNBOOK, appVersion: "0.31.0" },
      ),
    ).filter((error) => error.code === "badProp")
    expect(errors.map((error) => [error.location.span.start.line, error.location.prop])).toEqual([
      [1, "azureTenants"],
    ])
  })
})

describe("an output another block reads that it doesn't declare", () => {
  it("says to add its outputs prop with the name, and to write the longer list when it declares some", () => {
    const messageOf = (producer: string) =>
      configErrors(
        parseRunbook(
          [producer, '<Run id="r" command="use" env={{ A: "{{ .outputs.step.tag }}" }} />'].join(
            "\n\n",
          ),
          REGISTRY,
          { file: RUNBOOK, appVersion: "0.31.0" },
        ),
      )
        .filter((error) => error.code === "undeclaredOutput")
        .map((error) => error.message)
    expect(messageOf('<Check id="step" command="x" />')).toEqual([
      '<Check id="step"> doesn\'t declare `tag`, which other blocks read. It declares no outputs. To declare it, add `outputs={["tag"]}` to <Check id="step">.',
    ])
    expect(messageOf('<Check id="step" command="x" outputs={["path"]} />')).toEqual([
      '<Check id="step"> doesn\'t declare `tag`, which other blocks read. It declares: `path`. To declare it, write `outputs={["path", "tag"]}` on <Check id="step">.',
    ])
  })
})
