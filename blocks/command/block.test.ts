import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { RUNBOOK_FILE_LIMITS } from "@runbooks/core/document/files"
import { loadRunbook } from "@runbooks/core/document/load"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BlockView, EngineClient, SessionId, WatchMode } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import {
  recordFileSystem,
  recordProcessSpawner,
  type ServiceCall,
} from "@runbooks/core/test-utils/ServiceCalls"
import {
  type ProviderCall,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import {
  type BashDoes,
  type BashSpawn,
  testBash,
  writtenScript,
} from "@runbooks/core/test-utils/TestBash"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { saveRunbook } from "@runbooks/core/test-utils/saveRunbook"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { command } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, Command: command }
const blockId = Schema.decodeSync(BlockId)

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly files: Record<string, string>
  readonly spawns: ReadonlyArray<BashSpawn>
  readonly calls: ReadonlyArray<ServiceCall>
  readonly providerCalls: ReadonlyArray<ProviderCall>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly start: (block: string) => Effect.Effect<unknown, unknown>
  readonly status: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  readonly save: (runbook: string) => Effect.Effect<void, unknown>
}

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  options: {
    readonly files?: Record<string, string>
    readonly does?: (spawn: BashSpawn) => BashDoes
    readonly trusted?: boolean
    readonly watch?: WatchMode
  } = {},
): Promise<A> => {
  const files: Record<string, string> = { [RUNBOOK]: runbook, ...options.files }
  const fs = testFileSystem(files, ["/rb"])
  const bash = testBash(fs, options.does ?? (() => ({})))
  const calls: ServiceCall[] = []
  const providerCalls: ProviderCall[] = []
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const opened = yield* client.OpenSession({
          path: RUNBOOK,
          ...(options.watch === undefined ? {} : { watch: options.watch }),
        })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        if (options.trusted !== false) yield* client.TrustSession({ session, hash: trust.hash })
        const target = (block: string) => ({ session, block: blockId(block) })
        const status = (block: string) => Effect.map(client.GetBlock(target(block)), statusOf)
        const start = (block: string) =>
          Effect.flatMap(client.RunBlock(target(block)), (result) =>
            result._tag === "Refused" ? Effect.fail(result) : Effect.void,
          )
        const run = (block: string) =>
          Effect.andThen(
            start(block),
            Effect.map(client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }), (ended) =>
              statusOf(ended.block),
            ),
          )
        return yield* use({
          client,
          session,
          files,
          spawns: bash.spawns,
          calls,
          providerCalls,
          run,
          start,
          status,
          view: (block) => client.GetBlock(target(block)),
          save: (text) => saveRunbook(client, session, fs, RUNBOOK, text),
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
        Effect.provide(testCredentialProviders({}, providerCalls)),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(
          Layer.merge(
            Layer.succeed(FileSystem, recordFileSystem(fs, calls)),
            Layer.succeed(ProcessSpawner, recordProcessSpawner(bash.spawner, calls)),
          ),
        ),
      ),
    ),
  )
}

const success: BlockStatus = { _tag: "Done", outcome: "success" }

const scriptFolders = (files: Record<string, string>) =>
  Object.keys(files).filter((file) => file.startsWith("runbooks-command-"))

describe("a command", () => {
  it("runs its script with bash and the log helpers, in the run's folder, with the run's environment", async () => {
    const spawn = await withSession('<Command id="c" command="echo hi" />', (s) =>
      Effect.gen(function* () {
        expect(yield* s.run("c")).toEqual(success)
        expect(scriptFolders(s.files)).toEqual([])
        return s.spawns[0]!
      }),
    )
    expect(spawn.command).toBe("bash")
    expect(spawn.args).toHaveLength(1)
    expect(spawn.script).toMatch(/^\. '[^']*helpers\.sh'; echo hi$/)
    expect(spawn.cwd).toStartWith("/work/")
    expect(Object.keys(spawn.env).sort()).toEqual([
      "GENERATED_FILES",
      "HOME",
      "PATH",
      "RUNBOOK_DEBUG_LOG",
      "RUNBOOK_ENV",
      "RUNBOOK_ERROR_LOG",
      "RUNBOOK_INFO_LOG",
      "RUNBOOK_LOG",
      "RUNBOOK_OUTPUT",
      "RUNBOOK_PLAN_DIR",
      "RUNBOOK_SOURCE_FILES",
      "RUNBOOK_WARN_LOG",
    ])
    expect(spawn.env["RUNBOOK_SOURCE_FILES"]).toBe(
      `${spawn.args[0]!.replace(/\/script$/, "")}/source`,
    )
  })

  it("starts in the repository it names, which $REPO_FILES names too", async () => {
    const spawn = await withSession(
      [
        '<Clone id="clone" url="https://example.com/infra.git" />',
        '<Command id="c" command="ls" repository="clone" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          expect(yield* s.run("clone")).toEqual(success)
          expect(yield* s.run("c")).toEqual(success)
          return s.spawns[0]!
        }),
    )
    expect(spawn.cwd).toMatch(/^\/work\/[^/]+\/infra$/)
    expect(spawn.env["REPO_FILES"]).toBe(spawn.cwd)
  })

  it("runs the file its path names as it was when the runbook was trusted", async () => {
    const script = await withSession(
      '<Command id="c" path="scripts/a.sh" />',
      (s) =>
        Effect.gen(function* () {
          s.files["/rb/scripts/a.sh"] = "echo changed after trust"
          expect(yield* s.run("c")).toEqual(success)
          return s.spawns[0]!.script
        }),
      { files: { "/rb/scripts/a.sh": "#!/bin/sh\necho trusted" } },
    )
    expect(script).toMatch(/^\. '[^']*'; #!\/bin\/sh\necho trusted$/)
  })

  it("runs a script for another interpreter with it, and without the log helpers", async () => {
    const spawn = await withSession(
      '<Command id="c" command={"#!/usr/bin/env python3\\nprint(1)"} />',
      (s) => Effect.map(s.run("c"), () => s.spawns[0]!),
    )
    expect(spawn.command).toBe("python3")
    expect(spawn.script).toBe("#!/usr/bin/env python3\nprint(1)")
  })

  it("ends by its exit code: 0 a success, 2 a warning, any other a failure", async () => {
    const ends = await withSession(
      ["zero", "two", "three"].map((id) => `<Command id="${id}" command="${id}" />`).join("\n\n"),
      (s) => Effect.all([s.run("zero"), s.run("two"), s.run("three")]),
      {
        does: ({ script }) => ({
          exit: script.endsWith("zero") ? 0 : script.endsWith("two") ? 2 : 3,
        }),
      },
    )
    expect(ends).toEqual([
      success,
      { _tag: "Done", outcome: "warning", exitCode: 2 },
      expect.objectContaining({
        _tag: "Failed",
        error: expect.objectContaining({
          _tag: "TaskFailed",
          message: "The script exited with code 3.",
          exitCode: 3,
        }),
      }),
    ])
  })

  it("shows what the script printed, on the stream it printed it to", async () => {
    const log = await withSession(
      '<Command id="c" command="echo" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          const view = asTask(yield* s.client.GetBlock({ session: s.session, block: blockId("c") }))
          return view.log?.lines.map(({ stream, text }) => [stream, text])
        }),
      {
        does: () => ({
          prints: [
            { line: "out", source: "stdout" },
            { line: "err", source: "stderr" },
            { line: "[INFO]  logged", source: "file" },
          ],
        }),
      },
    )
    expect(log).toEqual([
      ["stdout", "out"],
      ["stderr", "err"],
      ["stderr", "[INFO]  logged"],
    ])
  })

  it("shows a line the spawner gave in pieces as one line, its start kept and its length past the limit cut", async () => {
    const piece = 64 * 1024
    const log = await withSession(
      '<Command id="c" command="print a long line" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          const view = asTask(yield* s.client.GetBlock({ session: s.session, block: blockId("c") }))
          return view.log?.lines ?? []
        }),
      {
        does: () => ({
          prints: [
            { line: "a".repeat(piece), source: "stdout", continues: true },
            { line: "between", source: "stderr" },
            { line: "b".repeat(piece), source: "stdout", continues: true },
            { line: "end", source: "stdout" },
            { line: "after", source: "stdout" },
          ],
        }),
      },
    )
    expect(log.map(({ stream }) => stream)).toEqual(["stderr", "stdout", "stdout"])
    expect(log[0]?.text).toBe("between")
    expect(log[2]?.text).toBe("after")
    const long = log[1]?.text ?? ""
    expect(long.length).toBeLessThanOrEqual(16_384)
    const kept = long.length - long.replace(/^a*/, "").length
    expect(kept).toBeGreaterThan(16_000)
    expect(long.slice(kept)).toContain(
      `cut the rest of this line: ${2 * piece + 3 - kept} characters`,
    )
  })
})

describe("its words for its run", () => {
  it("are Run and Running, and Reset for the button the window draws once a run has ended", async () => {
    const labels = await withSession('<Command id="c" command="echo hi" />', (s) =>
      Effect.map(s.view("c"), (view) => asTask(view).labels),
    )
    expect(labels).toEqual({ run: "Run", running: "Running", reset: "Reset" })
  })
})

describe("its outputs", () => {
  it("are the ones its outputs prop declares, of those it writes", async () => {
    const outputs = await withSession(
      '<Command id="c" command="x" outputs={["kept", "secret"]} />',
      (s) => Effect.andThen(s.run("c"), s.client.GetOutputs({ session: s.session })),
      { does: () => ({ outputs: ["kept=yes", "sensitive:secret=hidden", "undeclared=no"] }) },
    )
    expect(outputs).toEqual({
      c: { kept: { _tag: "Shown", value: "yes" }, secret: { _tag: "Hidden" } },
    })
  })

  it("fail the run when a line cannot be read, and none is published", async () => {
    const [status, outputs] = await withSession(
      '<Command id="c" command="x" outputs={["kept"]} />',
      (s) => Effect.all([s.run("c"), s.client.GetOutputs({ session: s.session })]),
      { does: () => ({ outputs: ["kept=yes", "not a name=value line"] }) },
    )
    expect(status?._tag).toBe("Failed")
    expect(outputs).toEqual({})
  })
})

describe("its environment", () => {
  it("is what its envFrom sources gave, then its own env", async () => {
    const env = await withSession(
      [
        '<Command id="source" command="source" />',
        '<Command id="c" command="c" envFrom={["source"]} env={{ MINE: "own", SHARED: "own" }} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("source")
          expect(yield* s.run("c")).toEqual(success)
          return s.spawns[1]!.env
        }),
      {
        does: ({ script }) =>
          script.endsWith("source") ? { exports: ["FROM_SOURCE=1", "SHARED=source"] } : {},
      },
    )
    expect(env).toMatchObject({ FROM_SOURCE: "1", MINE: "own", SHARED: "own" })
  })

  it("fills in its env values' {{ }} from its form and the outputs it names, and the script is as written", async () => {
    const spawn = await withSession(
      [
        [
          '<Form id="config">',
          "```yaml",
          "- name: region",
          "  type: string",
          '  default: "us-east-1; $(touch pwned)"',
          "```",
          "</Form>",
        ].join("\n"),
        '<Command id="source" command="source" outputs={["k"]} />',
        `<Command id="c" inputsId={["config"]} env={{ REGION: "{{ .inputs.region }}", K: "{{ .outputs.source.k }}", PORT: 8080 }} command={'echo "$REGION" "$K"'} />`,
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("source")
          expect(yield* s.run("c")).toEqual(success)
          return s.spawns[1]!
        }),
      { does: ({ script }) => (script.endsWith("source") ? { outputs: ["k=it's"] } : {}) },
    )
    expect(spawn.script).toEndWith('; echo "$REGION" "$K"')
    expect(spawn.env).toMatchObject({
      REGION: "us-east-1; $(touch pwned)",
      K: "it's",
      PORT: "8080",
    })
  })

  it("waits for each input its env reads to have a value, and runs with an empty one that has a default", async () => {
    const env = await withSession(
      [
        [
          '<Form id="config">',
          "```yaml",
          "- name: id",
          "  type: string",
          "- name: suffix",
          "  type: string",
          '  default: ""',
          "```",
          "</Form>",
        ].join("\n"),
        '<Command id="c" inputsId="config" env={{ ID: "{{ .inputs.id }}", SUFFIX: "{{ .inputs.suffix }}" }} command="tag" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          expect(yield* s.status("c")).toEqual({
            _tag: "Blocked",
            by: [{ _tag: "EmptyInput", block: blockId("config"), input: "id" }],
          })
          expect(s.spawns).toEqual([])
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("config"),
            values: { id: "i-1" },
          })
          yield* s.start("config")
          expect(yield* s.run("c")).toEqual(success)
          return s.spawns[0]!.env
        }),
    )
    expect(env).toMatchObject({ ID: "i-1", SUFFIX: "" })
  })
})

describe("its env, choosing with a condition", () => {
  const FORM = [
    '<Form id="config">',
    "```yaml",
    "- name: mode",
    "  type: string",
    "  default: prod",
    "- name: useOutput",
    "  type: bool",
    "  default: false",
    "- name: token",
    "  type: string",
    "  sensitive: true",
    "  default: tok-FAKE-1",
    "```",
    "</Form>",
  ].join("\n")
  const env = {
    SIZE: '{{ if eq .inputs.mode "prod" }}large{{ else if ne .inputs.mode "" }}small{{ else }}none{{ end }}',
    FROM: "{{ if .inputs.useOutput }}{{ .outputs.source.k }}{{ else }}typed{{ end }}",
    SAME: '{{ if eq .inputs.token "tok-FAKE-1" }}same{{ else }}different{{ end }}',
  }
  const runbook = [
    FORM,
    '<Command id="source" command="source" outputs={["k"]} />',
    `<Command id="c" inputsId="config" title={${JSON.stringify(env.SAME)}} env={{ ${Object.entries(
      env,
    )
      .map(([name, value]) => `${name}: ${JSON.stringify(value)}`)
      .join(", ")} }} command="use" />`,
  ].join("\n\n")

  it("takes the arm its value picks, and compares a sensitive value as it is for the run, where the title shows it <redacted>", async () => {
    const { ran, title } = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        expect(yield* s.run("c")).toEqual(success)
        const shown = yield* s.client.GetSession({ session: s.session })
        return {
          ran: s.spawns[0]!.env,
          title: shown.blocks.find((block) => block.block === blockId("c"))?.title,
        }
      }),
    )
    expect(ran).toMatchObject({ SIZE: "large", FROM: "typed", SAME: "same" })
    expect(title).toBe("different")
  })

  it("takes another arm once the form is submitted with another value", async () => {
    const ran = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        yield* s.client.SetValues({
          session: s.session,
          block: blockId("config"),
          values: { mode: "dev" },
        })
        yield* s.start("config")
        expect(yield* s.run("c")).toEqual(success)
        yield* s.client.SetValues({
          session: s.session,
          block: blockId("config"),
          values: { mode: "" },
        })
        yield* s.start("config")
        yield* s.run("c")
        return s.spawns.map((spawn) => spawn.env["SIZE"])
      }),
    )
    expect(ran).toEqual(["small", "none"])
  })

  it("waits for the output of the arm it takes, and for none of the other", async () => {
    await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          expect((yield* s.status("c"))?._tag).toBe("Idle")
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("config"),
            values: { useOutput: true },
          })
          yield* s.start("config")
          expect(yield* s.status("c")).toEqual({
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: blockId("source"), capability: "run" }],
          })
          yield* s.run("source")
          expect(yield* s.run("c")).toEqual(success)
          expect(s.spawns.at(-1)?.env["FROM"]).toBe("made")
        }),
      { does: ({ script }) => (script.endsWith("source") ? { outputs: ["k=made"] } : {}) },
    )
  })
})

describe("an output another block reads that a command doesn't declare", () => {
  const messageOf = (blocks: ReadonlyArray<string>) =>
    configErrors(
      parseRunbook(blocks.join("\n\n"), REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" }),
    )
      .filter((error) => error.code === "undeclaredOutput")
      .map((error) => error.message)

  it("says to add outputs to a command that declares none, and to write the longer list for one that does", () => {
    const reader = '<Command id="r" command="use" env={{ A: "{{ .outputs.build.tag }}" }} />'
    expect(messageOf(['<Command id="build" command="make" />', reader])).toEqual([
      '<Command id="build"> doesn\'t declare `tag`, which other blocks read. It declares no outputs. To declare it, add `outputs={["tag"]}` to <Command id="build">.',
    ])
    expect(messageOf(['<Command id="build" command="make" outputs={["path"]} />', reader])).toEqual(
      [
        '<Command id="build"> doesn\'t declare `tag`, which other blocks read. It declares: `path`. To declare it, write `outputs={["path", "tag"]}` on <Command id="build">.',
      ],
    )
  })
})

describe("its script", () => {
  it("runs as written, another tool's {{ }} and all", async () => {
    const script = `docker ps --format '{{.Names}}' && echo '\${{ steps.a.outputs.b }}'`
    const spawn = await withSession(`<Command id="c" command={${JSON.stringify(script)}} />`, (s) =>
      Effect.andThen(
        s.run("c"),
        Effect.sync(() => s.spawns[0]!),
      ),
    )
    expect(spawn.script).toEndWith(`; ${script}`)
  })

  it("runs a {{ }} value as written too, in its command or its file, with no error and no wait", async () => {
    const runbook = [
      `<Command id="c" outputs={["k"]} command='echo "{{ .inputs.region }}"' />`,
      "",
      '<Command id="f" path="a.sh" />',
    ].join("\n")
    const file = 'echo "{{ .outputs.c.k }}"\n'
    const files = { [RUNBOOK]: runbook, "/rb/a.sh": file }
    const loaded = await Effect.runPromise(
      Effect.provideService(
        loadRunbook(RUNBOOK, REGISTRY, { appVersion: "0.31.0" }),
        FileSystem,
        testFileSystem(files, ["/rb"]),
      ),
    )
    expect(configErrors(loaded)).toEqual([])
    const scripts = await withSession(
      runbook,
      (s) =>
        Effect.andThen(
          Effect.andThen(s.run("f"), s.run("c")),
          Effect.sync(() => s.spawns.map((spawn) => spawn.script)),
        ),
      { files },
    )
    expect(scripts[0]).toEndWith(`; ${file}`)
    expect(scripts[1]).toEndWith(`; echo "{{ .inputs.region }}"`)
  })
})

describe("stopping it", () => {
  it("when cancelled, stops the script and every process it started, and removes its folder", async () => {
    const [status, killed, folders] = await withSession(
      '<Command id="c" command="sleep 600" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.start("c")
          while (s.spawns.length === 0) yield* Effect.sleep(5)
          yield* s.client.CancelBlock({ session: s.session, block: blockId("c") })
          const { block } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("c"),
            timeoutMillis: 10_000,
          })
          return [statusOf(block), s.spawns[0]!.killed(), scriptFolders(s.files)] as const
        }),
      { does: () => ({ exit: "never" }) },
    )
    expect(status).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    expect(killed).toBe(true)
    expect(folders).toEqual([])
  })

  it("at timeoutMs, stops it as a cancel does, and says it timed out", async () => {
    const [status, killed] = await withSession(
      '<Command id="c" command="sleep 600" timeoutMs={50} />',
      (s) => Effect.all([s.run("c"), Effect.sync(() => s.spawns[0]!.killed())]),
      { does: () => ({ exit: "never" }) },
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: { _tag: "TaskTimedOut", afterMillis: 50 },
    })
    expect(killed).toBe(true)
  })

  it("leaves a script that ended alone", async () => {
    const killed = await withSession('<Command id="c" command="true" />', (s) =>
      Effect.andThen(
        s.run("c"),
        Effect.sync(() => s.spawns[0]!.killed()),
      ),
    )
    expect(killed).toBe(false)
  })
})

describe("running alone", () => {
  const exclusive = (block: string, runsAlone: "running" | "waiting") =>
    ({ _tag: "Blocked", by: [{ _tag: "Exclusive", block: blockId(block), runsAlone }] }) as const
  const idle = { _tag: "Idle" } as const

  it("with `exclusive`, holds every other command while it runs, naming it, and waits for one that is running", async () => {
    const seen = await withSession(
      [
        '<Command id="migrate" exclusive command="migrate" />',
        '<Command id="build" command="build" />',
        '<Command id="lint" exclusive={false} command="lint" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const target = (block: string) => ({ session: s.session, block: blockId(block) })
          const spawned = (count: number) =>
            Effect.gen(function* () {
              while (s.spawns.length < count) yield* Effect.sleep(5)
            })
          const stop = (block: string) =>
            Effect.andThen(
              s.client.CancelBlock(target(block)),
              s.client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }),
            )
          yield* s.start("migrate")
          yield* spawned(1)
          expect({
            build: yield* s.status("build"),
            lint: yield* s.status("lint"),
            run: yield* s.client.RunBlock(target("build")),
          }).toEqual({
            build: exclusive("migrate", "running"),
            lint: exclusive("migrate", "running"),
            run: { _tag: "Refused", reason: exclusive("migrate", "running") },
          })
          yield* stop("migrate")
          const afterMigrating = yield* s.status("build")

          yield* s.start("build")
          yield* spawned(2)
          const whileBuilding = yield* s.client.RunBlock(target("migrate"))
          yield* s.start("lint")
          yield* spawned(3)
          yield* stop("build")
          return {
            afterMigrating,
            whileBuilding,
            ran: s.spawns.map(writtenScript),
          }
        }),
      { does: ({ script }) => (script.endsWith("lint") ? {} : { exit: "never" }) },
    )
    expect(seen.afterMigrating).toEqual(idle)
    expect(seen.whileBuilding).toEqual({ _tag: "Refused", reason: exclusive("build", "waiting") })
    expect(seen.ran).toEqual(["migrate", "build", "lint"])
  })
})

describe("a command that cannot run", () => {
  const MISCONFIGURED = [
    '<Command id="both" command="x" path="a.sh" />',
    '<Command id="neither" />',
    '<Command id="named" command="x" outputs={["1st"]} />',
    '<Command id="slow" command="x" timeoutMs={0} />',
    '<Command id="empty" path="" />',
    '<Command id="alone" command="x" exclusive="yes" />',
  ].join("\n\n")

  it("is a configuration error, saying what to change", () => {
    const parsed = parseRunbook(MISCONFIGURED, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })
    const messages = configErrors(parsed)
      .filter((e) => e.code === "badProp")
      .map((e) => e.message)
    expect(messages).toEqual([
      expect.stringContaining("set `command` or `path`, not both"),
      expect.stringContaining("set `command`, the script itself, or `path`"),
      expect.stringContaining("an output's name is letters, digits and `_`"),
      expect.stringContaining("the `timeoutMs` prop of <Command>"),
      expect.stringContaining("the `path` prop of <Command>"),
      expect.stringContaining("the `exclusive` prop of <Command>"),
    ])
  })

  it("says a script file it names that doesn't exist is not found, with its path, in words a test's error_contains may hold", async () => {
    const loaded = await Effect.runPromise(
      Effect.provideService(
        loadRunbook(RUNBOOK, REGISTRY, { appVersion: "0.31.0" }),
        FileSystem,
        testFileSystem({ [RUNBOOK]: '<Command id="gone" path="scripts/gone.sh" />' }, ["/rb"]),
      ),
    )
    const [error] = configErrors(loaded)
    expect(error?.code).toBe("badFile")
    expect(error?.message).toBe(
      '`path` on <Command id="gone"> names scripts/gone.sh: script file not found. The path is relative to the runbook\'s folder.',
    )
  })

  it("is refused, and starts nothing", async () => {
    const [refusals, spawns] = await withSession(
      MISCONFIGURED,
      (s) =>
        Effect.all([
          Effect.forEach(["both", "neither", "named", "slow"], (id) => Effect.flip(s.start(id))),
          Effect.sync(() => s.spawns.length),
        ]),
      { files: { "/rb/a.sh": "echo" } },
    )
    expect(refusals).toEqual(Array(4).fill({ _tag: "Refused", reason: { _tag: "Misconfigured" } }))
    expect(spawns).toBe(0)
  })

  it("fails a run whose script could not start by the error's code, never quoting the environment", async () => {
    const status = await withSession('<Command id="c" command="echo hi" />', (s) => s.run("c"), {
      does: () => ({
        spawnFails: Object.assign(
          new Error(
            "The argument 'options.env['TOKEN']' must be a string without null bytes. Received 'hunter2\\x00'",
          ),
          { code: "ERR_INVALID_ARG_VALUE" },
        ),
      }),
    })
    expect(status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message: "Runbooks could not start bash: ERR_INVALID_ARG_VALUE.",
      },
    })
    expect(JSON.stringify(status)).not.toContain("hunter2")
  })

  it("is refused before the session is trusted, having written and spawned nothing, and read only inside the runbook's folder, but for the home folder's real path, which it compares the folder with", async () => {
    const [refusal, calls, spawns, providerCalls] = await withSession(
      '<Command id="c" command="echo hi" />',
      (s) =>
        Effect.all([
          Effect.flip(s.start("c")),
          Effect.sync(() => [...s.calls]),
          Effect.sync(() => [...s.spawns]),
          Effect.sync(() => [...s.providerCalls]),
        ]),
      { trusted: false },
    )
    const READS = new Set([
      "readFileBuffer",
      "readFileUpTo",
      "readdirWithTypes",
      "realpath",
      "stat",
    ])
    const inFolder = (at: unknown) =>
      at === "/rb" || (typeof at === "string" && at.startsWith("/rb/"))
    expect(refusal).toMatchObject({ _tag: "Refused" })
    expect(
      calls.filter((call) => call.service !== "FileSystem" || !READS.has(call.method)),
    ).toEqual([])
    expect(calls.filter((call) => !inFolder(call.args[0]))).toEqual([
      { service: "FileSystem", method: "realpath", args: ["/home/someone"] },
    ])
    expect(calls).toContainEqual({
      service: "FileSystem",
      method: "readFileBuffer",
      args: [RUNBOOK, { upTo: RUNBOOK_FILE_LIMITS.fileBytes + 1 }],
    })
    expect(spawns).toEqual([])
    expect(providerCalls).toEqual([])
  })
})

describe("its messages", () => {
  const runbook = [
    [
      '<Form id="who">',
      "```yaml",
      "- name: name",
      "  type: string",
      "- name: token",
      "  type: string",
      "  sensitive: true",
      "```",
      "</Form>",
    ].join("\n"),
    '<Command id="setup" command="setup" outputs={["region"]} />',
    [
      '<Command id="greet" inputsId="who" command="greet"',
      '  successMessage="Greeted **{{ .inputs.name }}** in {{ .outputs.setup.region }} with {{ .inputs.token }}"',
      '  failMessage="{{ .inputs.name }} was not greeted"',
      '  runningMessage="Greeting {{ .inputs.name }}" />',
    ].join("\n"),
  ].join("\n\n")

  it("are its successMessage, failMessage and runningMessage, which the document names", async () => {
    const block = await withSession(runbook, (s) =>
      Effect.map(s.client.GetDocument({ session: s.session }), ({ blocks }) => blocks[2]),
    )
    expect(block).toMatchObject({
      messages: { success: "successMessage", failure: "failMessage", running: "runningMessage" },
    })
  })

  it("hold nothing: an input with no value, or an output not given yet, that one reads doesn't wait", async () => {
    const [before, ran] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const idle = yield* s.status("greet")
        return [idle, yield* s.run("greet")] as const
      }),
    )
    expect(before).toEqual({ _tag: "Idle" })
    expect(ran).toEqual(success)
  })

  it("are shown filled from what the block reads, a sensitive value redacted", async () => {
    const shown = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("who"),
            values: { name: "Ada", token: "s3cret-token-value" },
          })
          yield* s.start("who")
          yield* s.run("setup")
          const session = yield* s.client.GetSession({ session: s.session })
          return session.shown.find((one) => one.index === 2)
        }),
      { does: ({ script }) => (script.endsWith("setup") ? { outputs: ["region=us-east-1"] } : {}) },
    )
    expect(shown?.props).toMatchObject({
      successMessage: "Greeted **Ada** in us-east-1 with <redacted>",
      failMessage: "Ada was not greeted",
      runningMessage: "Greeting Ada",
    })
    expect(JSON.stringify(shown?.markdown?.successMessage)).toContain('"value":"Ada"')
    expect(JSON.stringify(shown)).not.toContain("s3cret-token-value")
  })
})

describe("across a reload", () => {
  const written = (title: string, message: string, script: string) =>
    `<Command id="deploy" title="${title}" command="${script}" successMessage="${message}" failMessage="${message}" runningMessage="${message}" outputs={["out"]} />`

  it("keeps its run when only its title and the messages it shows change, and starts over when its command does", async () => {
    await withSession(
      written("Deploy", "Deployed.", "deploy"),
      (s) =>
        Effect.gen(function* () {
          expect(yield* s.run("deploy")).toEqual(success)
          const ran = asTask(yield* s.view("deploy"))
          expect(ran.outputs).toEqual({ out: { _tag: "Shown", value: "1" } })

          yield* s.save(written("Deploy the VPC", "The VPC is up.", "deploy"))
          const kept = asTask(yield* s.view("deploy"))
          expect(kept.title).toBe("Deploy the VPC")
          expect([kept.status, kept.log, kept.outputs]).toEqual([success, ran.log, ran.outputs])
          expect(s.spawns).toHaveLength(1)

          yield* s.save(written("Deploy the VPC", "The VPC is up.", "deploy --again"))
          const changed = asTask(yield* s.view("deploy"))
          expect([changed.status, changed.log, changed.outputs]).toEqual([
            { _tag: "Idle" },
            undefined,
            {},
          ])
        }),
      { watch: "runbook", does: () => ({ outputs: ["out=1"] }) },
    )
  })
})

describe("in instruction mode", () => {
  it("says to run the script as the runbook was trusted with it, and shows no value it reads", () => {
    const path = Schema.decodeSync(RunbookPath)("a.sh")
    const reads = {
      values: new Map([["token", Redacted.make<FieldValue>("fake-secret-7f3a")]]),
      outputs: new Map(),
      files: new Map([["a.sh", "#!/usr/bin/env python3\nprint(1)"]]),
      sensitive: { values: new Set<string>(), outputs: new Map() },
      fileBytes: new Map(),
    }
    expect(command.instruction({ path }, reads)).toEqual([
      { kind: "text", markdown: "Run this script:" },
      { kind: "code", language: "python3", code: "#!/usr/bin/env python3\nprint(1)" },
    ])
    expect(command.instruction({ command: "echo hi" }, reads)).toEqual([
      { kind: "text", markdown: "Run this command:" },
      { kind: "code", language: "bash", code: "echo hi" },
    ])
  })

  const stepsOf = (view: BlockView) =>
    asTask(view).instruction?.map((step) =>
      step.kind === "text" ? { kind: step.kind, markdown: step.markdown } : step,
    )
  const exports = (...lines: ReadonlyArray<string>) =>
    ({ kind: "code", language: "bash", code: lines.join("\n") }) as const

  it("gives its env as export lines, filled in and quoted, in a code step of their own before the command", async () => {
    const steps = await withSession(
      [
        [
          '<Form id="config">',
          "```yaml",
          "- name: region",
          "  type: string",
          "  default: us-east-1",
          "- name: note",
          "  type: string",
          `  default: "it's"`,
          "- name: mode",
          "  type: string",
          "  default: prod",
          "```",
          "</Form>",
        ].join("\n"),
        `<Command id="c" inputsId="config" env={{ REGION: "{{ .inputs.region }}", PORT: 8080, DEBUG: true, NOTE: "{{ .inputs.note }}", PREFIXED: "pre-{{ .inputs.region }}", SIZE: '{{ if eq .inputs.mode "prod" }}large{{ else }}small{{ end }}' }} command={'echo "$REGION"'} />`,
        '<Command id="plain" command="echo hi" />',
      ].join("\n\n"),
      (s) => Effect.all([s.view("c"), s.view("plain")]),
      { trusted: false },
    )
    expect(steps.map(stepsOf)).toEqual([
      [
        { kind: "text", markdown: "Run this command:" },
        exports(
          "export REGION='us-east-1'",
          "export PORT='8080'",
          "export DEBUG='true'",
          "export NOTE='it'\\''s'",
          "export PREFIXED='pre-us-east-1'",
          "export SIZE='large'",
        ),
        { kind: "code", language: "bash", code: 'echo "$REGION"' },
      ],
      [
        { kind: "text", markdown: "Run this command:" },
        { kind: "code", language: "bash", code: "echo hi" },
      ],
    ])
  })

  it("shows <key> for a value it has none of yet, an input not filled in or an output not given, and for a sensitive one, whose value never shows", async () => {
    const fake = { token: "fake-token-value-91c2", secret: "fake-secret-value-0f3e" }
    const [before, after, shown] = await withSession(
      [
        [
          '<Form id="config">',
          "```yaml",
          "- name: region",
          "  type: string",
          "- name: token",
          "  type: string",
          "  sensitive: true",
          "```",
          "</Form>",
        ].join("\n"),
        '<Command id="source" command="source" outputs={["k", "secret"]} />',
        '<Command id="c" inputsId="config" env={{ REGION: "{{ .inputs.region }}", PREFIXED: "pre-{{ .inputs.region }}", K: "{{ .outputs.source.k }}", TOKEN: "{{ .inputs.token }}", SECRET: "{{ .outputs.source.secret }}" }} command="deploy" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const empty = yield* s.view("c")
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("config"),
            values: { region: "eu-west-1", token: fake.token },
          })
          yield* s.start("config")
          expect(yield* s.run("source")).toEqual(success)
          const filled = yield* s.view("c")
          const session = yield* s.client.GetSession({ session: s.session })
          return [empty, filled, JSON.stringify([filled, session])] as const
        }),
      {
        does: ({ script }) =>
          script.endsWith("source") ? { outputs: ["k=v1", `sensitive:secret=${fake.secret}`] } : {},
      },
    )
    expect(stepsOf(before)?.[1]).toEqual(
      exports(
        "export REGION='<region>'",
        "export PREFIXED='pre-<region>'",
        "export K='<k>'",
        "export TOKEN='<token>'",
        "export SECRET='<secret>'",
      ),
    )
    expect(stepsOf(after)?.[1]).toEqual(
      exports(
        "export REGION='eu-west-1'",
        "export PREFIXED='pre-eu-west-1'",
        "export K='v1'",
        "export TOKEN='<token>'",
        "export SECRET='<secret>'",
      ),
    )
    expect(shown).not.toContain(fake.token)
    expect(shown).not.toContain(fake.secret)
  })

  const INVISIBLE_NOTE =
    "as it can't be pasted: it holds U+200B, a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."

  it("keeps a line break in a value inside its quotes, and leaves out a value a terminal can't take, a character a reader doesn't see or one too long, saying why under the exports", async () => {
    const view = await withSession(
      `<Command id="c" env={{ MULTI: "a\\nb", HIDDEN: "x\\u200By", LONG: "${"v".repeat(4097)}" }} command="x" />`,
      (s) => s.view("c"),
      { trusted: false },
    )
    expect(stepsOf(view)).toEqual([
      { kind: "text", markdown: "Run this command:" },
      exports("export MULTI='a\nb'", "export HIDDEN='<HIDDEN>'", "export LONG='<LONG>'"),
      { kind: "text", markdown: `The export of HIDDEN leaves out its value, ${INVISIBLE_NOTE}` },
      {
        kind: "text",
        markdown:
          "The export of LONG leaves out its value, as it can't be pasted: it is 4097 characters long, over the 4096 a command copied by hand takes.",
      },
      { kind: "code", language: "bash", code: "x" },
    ])
  })

  it("leaves out an input's value a terminal can't take, keeping the text around it and the input's <key>", async () => {
    const view = await withSession(
      [
        [
          '<Form id="config">',
          "```yaml",
          "- name: region",
          "  type: string",
          "```",
          "</Form>",
        ].join("\n"),
        '<Command id="c" inputsId="config" env={{ PREFIXED: "pre-{{ .inputs.region }}" }} command="deploy" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("config"),
            values: { region: `eu${String.fromCodePoint(0x200b)}west` },
          })
          yield* s.start("config")
          return yield* s.view("c")
        }),
    )
    expect(stepsOf(view)).toEqual([
      { kind: "text", markdown: "Run this command:" },
      exports("export PREFIXED='pre-<region>'"),
      { kind: "text", markdown: `The export of PREFIXED leaves out its value, ${INVISIBLE_NOTE}` },
      { kind: "code", language: "bash", code: "deploy" },
    ])
  })

  it("gives its env as a code step of its own before a script file, which keeps its language", async () => {
    const view = await withSession(
      '<Command id="c" path="scripts/a.py" env={{ A: "1" }} />',
      (s) => s.view("c"),
      { files: { "/rb/scripts/a.py": "#!/usr/bin/env python3\nprint(1)\n" }, trusted: false },
    )
    expect(stepsOf(view)).toEqual([
      { kind: "text", markdown: "Run this script:" },
      exports("export A='1'"),
      { kind: "code", language: "python3", code: "#!/usr/bin/env python3\nprint(1)\n" },
    ])
  })

  const SOURCE_NOTE = {
    kind: "text",
    markdown:
      "This script reads `$RUNBOOK_SOURCE_FILES`, which a run sets to a copy of the runbook's folder. Run by hand, set it to the folder itself first.",
  } as const

  const readsIn = (folder: string | undefined) => ({
    values: new Map(),
    outputs: new Map(),
    sensitive: { values: new Set<string>(), outputs: new Map() },
    files: new Map([["scripts/a.sh", 'source "$RUNBOOK_SOURCE_FILES/lib.sh"']]),
    fileBytes: new Map(),
    ...(folder === undefined
      ? {}
      : { runbookFolder: { path: folder, files: Option.none(), placeOf: () => undefined } }),
  })

  it("says to set $RUNBOOK_SOURCE_FILES to the runbook's folder first, for a script that reads it, and for no other", () => {
    const path = Schema.decodeSync(RunbookPath)("scripts/a.sh")
    const reads = readsIn("/home/someone/runbooks/vpc")
    const set = {
      kind: "code",
      language: "bash",
      code: "export RUNBOOK_SOURCE_FILES='/home/someone/runbooks/vpc'",
    } as const
    expect(command.instruction({ command: 'ls "$RUNBOOK_SOURCE_FILES"' }, reads)).toEqual([
      SOURCE_NOTE,
      set,
      { kind: "text", markdown: "Run this command:" },
      { kind: "code", language: "bash", code: 'ls "$RUNBOOK_SOURCE_FILES"' },
    ])
    expect(command.instruction({ path }, reads)).toEqual([
      SOURCE_NOTE,
      set,
      { kind: "text", markdown: "Run this script:" },
      { kind: "code", language: "bash", code: 'source "$RUNBOOK_SOURCE_FILES/lib.sh"' },
    ])
    expect(command.instruction({ command: "echo hi" }, reads)).toEqual([
      { kind: "text", markdown: "Run this command:" },
      { kind: "code", language: "bash", code: "echo hi" },
    ])
    expect(command.instruction({ path }, readsIn(undefined))).toEqual([
      { kind: "text", markdown: "Run this script:" },
      { kind: "code", language: "bash", code: 'source "$RUNBOOK_SOURCE_FILES/lib.sh"' },
    ])
  })

  it("leaves out a folder's path a terminal can't take, saying why", () => {
    const steps = command.instruction(
      { command: 'ls "$RUNBOOK_SOURCE_FILES"' },
      readsIn(`/home/someone/run${String.fromCodePoint(0x200b)}books`),
    )
    expect(steps.slice(0, 3)).toEqual([
      SOURCE_NOTE,
      {
        kind: "code",
        language: "bash",
        code: "export RUNBOOK_SOURCE_FILES='<the folder runbook.mdx is in>'",
      },
      {
        kind: "text",
        markdown:
          "The command leaves out the folder's path, as it can't be pasted: it holds U+200B, a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show.",
      },
    ])
  })
})

describe("its script files, read as the session holds them", () => {
  it("are the file it names, written in the interpreter it runs with, and never its inline command, which its props hold", async () => {
    const read = await withSession(
      [
        '<Command id="inline" command="echo {{ .inputs.region }}" />',
        '<Command id="file" path="scripts/a.py" />',
      ].join("\n\n"),
      ({ client, session }) =>
        Effect.all([
          client.GetDocument({ session }),
          client.GetScriptFiles({ session, block: blockId("inline") }),
          client.GetScriptFiles({ session, block: blockId("file") }),
        ]),
      { files: { "/rb/scripts/a.py": "#!/usr/bin/env python3\nprint(1)\n" }, trusted: false },
    )
    const [document, inline, file] = read
    expect(inline).toEqual({ document: document.hash, files: [] })
    const path = Schema.decodeSync(RunbookPath)("scripts/a.py")
    expect(file).toEqual({
      document: document.hash,
      files: [{ path, language: "python3", text: "#!/usr/bin/env python3\nprint(1)\n" }],
    })
    const [inlineBlock, fileBlock] = document.blocks
    expect(inlineBlock).toMatchObject({ props: { command: "echo {{ .inputs.region }}" } })
    expect(inlineBlock).not.toHaveProperty("scriptFiles")
    expect(fileBlock).toMatchObject({ scriptFiles: [path] })
  })

  it("are each written in the language its instruction gives it", () => {
    const path = Schema.decodeSync(RunbookPath)("a.sh")
    for (const script of ["#!/usr/bin/env python3\nprint(1)", "#!/bin/sh\necho hi", "echo hi"]) {
      const [, code] = command.instruction(
        { path },
        {
          values: new Map(),
          outputs: new Map(),
          files: new Map([["a.sh", script]]),
          sensitive: { values: new Set(), outputs: new Map() },
          fileBytes: new Map(),
        },
      )
      expect<unknown>(command.scriptLanguage?.({ path }, script)).toBe(
        code?.kind === "code" && code.language,
      )
    }
    expect(
      ["#!/usr/bin/env python3\n", "#!/bin/sh\n", ""].map((script) =>
        command.scriptLanguage?.({ path }, script),
      ),
    ).toEqual(["python3", "bash", "bash"])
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
            testFileSystem({ [RUNBOOK]: '<Command id="x" path="a.sh" />', "/rb/a.sh": script }, [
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
  const decoded = (p: object) => Schema.decodeUnknownSync(command.props)({ command: "true", ...p })

  it("names the roles it acts in, as one name or a list", () => {
    const prop: string | undefined = command.reaches?.prop
    expect(prop).toBe("azureTenants")
    expect(command.reaches?.roles(decoded({ azureTenants: "billing" }))).toEqual(["billing"])
    expect(command.reaches?.roles(decoded({ azureTenants: ["landing zone", "billing"] }))).toEqual([
      "landing zone",
      "billing",
    ])
    expect(command.reaches?.roles(decoded({}))).toEqual([])
  })

  it("refuses names that are not text, at the prop", () => {
    const errors = configErrors(
      parseRunbook(
        [
          '<Command id="a" command="x" azureTenants={[1]} />',
          '<Command id="b" command="x" azureTenants={["billing"]} />',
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
