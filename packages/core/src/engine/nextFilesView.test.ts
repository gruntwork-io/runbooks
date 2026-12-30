import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  CredentialError,
  ReachRole,
  defineTask,
  type RootedPath,
  TaskFailed,
  type TaskEvent,
} from "@runbooks/blocks-core/contract"
import { writeRendered } from "../domain/files/writeRendered.ts"
import { FileReadError, FileWriteError } from "../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { blockOfStateDir, testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { eventually } from "../test-utils/eventually.ts"
import { onQuickClock } from "../test-utils/quickClock.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import {
  type TestCipherOptions,
  testCiphertext,
  testPlaintext,
} from "../test-utils/TestSessionCipher.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { sameOrNew } from "../test-utils/sameOrNew.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { SettingsStore } from "./settings.ts"
import {
  type ApprovalId,
  Caller,
  type EditedFiles,
  LIMITS,
  NextFiles,
  type NextFilesState,
  NextFilesVersion,
  type SessionId,
  type SettingsChange,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const rendersInto: string[] = []

let renderGate: Deferred.Deferred<void> | undefined
const gatedInto: string[] = []

let failNextRender: string | undefined

const WRITER_PROPS = {
  fail: Schema.optionalKey(Schema.String),
  many: Schema.optionalKey(Schema.Number),
  stamp: Schema.optionalKey(Schema.Boolean),
  bytes: Schema.optionalKey(Schema.Number),
  blank: Schema.optionalKey(Schema.Number),
  hang: Schema.optionalKey(Schema.Boolean),
  when: Schema.optionalKey(Schema.String),
}

const writer = defineTask({
  name: "Writer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct(WRITER_PROPS),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      if (renderGate !== undefined) {
        gatedInto.push(into)
        yield* Deferred.await(renderGate)
        yield* Effect.orDie(fs.mkdir(into, { recursive: true }))
      }
      rendersInto.push(into)
      if (failNextRender !== undefined) {
        const message = failNextRender
        failNextRender = undefined
        return yield* new TaskFailed({ message })
      }
      if (p.fail !== undefined) return yield* new TaskFailed({ message: p.fail })
      const gate = p.when === undefined ? undefined : reads.values.get(p.when)
      if (gate !== undefined && Redacted.value(gate) === "") return
      for (const [name, value] of reads.values) {
        const text = JSON.stringify(Redacted.value(value)).slice(1, -1)
        if (text !== "") yield* Effect.orDie(fs.writeFile(`${into}/${name}.txt`, `${text}\n`))
      }
      for (let i = 0; i < (p.many ?? 0); i++)
        yield* Effect.orDie(fs.writeFile(`${into}/many/${i}.txt`, "x"))
      for (const [block, outputs] of reads.outputs)
        for (const [key, value] of outputs)
          yield* Effect.orDie(
            fs.writeFile(`${into}/${block}.${key}.txt`, `${Redacted.value(value)}\n`),
          )
      if (p.stamp === true)
        yield* Effect.orDie(fs.writeFile(`${into}/stamp.txt`, `${rendersInto.length}\n`))
      if (p.blank !== undefined)
        yield* Effect.orDie(
          fs.writeFile(
            `${into}/blank.txt`,
            `${"\n".repeat(p.blank)}${JSON.stringify(Redacted.value(reads.values.get("main") ?? Redacted.make("")))}\n`,
          ),
        )
      if (p.bytes !== undefined)
        yield* Effect.orDie(fs.writeFile(`${into}/big.bin`, "x".repeat(p.bytes)))
    }),
  run: (p, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const { rendered } = input
        if (rendered === undefined) return yield* Effect.die("A Writer's run is given its render.")
        const events: TaskEvent<never>[] = []
        for (const at of rendered.files) {
          const to = `${input.paths.output}/${at}`
          const existed = yield* fs.exists(to)
          yield* Effect.orDie(fs.copyFile(`${rendered.folder}/${at}`, to))
          events.push({ _tag: "File", path: to, change: existed ? "modified" : "created" })
        }
        for (const gone of rendered.removed) {
          const at = `${input.paths.output}/${gone}`
          yield* Effect.orDie(fs.rm(at))
          events.push({ _tag: "File", path: at, change: "deleted" })
        }
        return p.hang === true
          ? Stream.concat(Stream.fromIterable(events), Stream.never)
          : Stream.fromIterable(events)
      }),
    ),
  instruction: () => [],
})

const namer = defineTask({
  ...writer,
  name: "Namer",
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const main = reads.values.get("main")
      if (main === undefined) return yield* Effect.die("A Namer reads main.")
      const file = JSON.stringify(Redacted.value(main)).slice(1, -1)
      yield* Effect.orDie(fs.writeFile(`${into}/${file}`, `rendered ${file}\n`))
    }),
  run: (_p, { rendered, paths }) =>
    rendered === undefined
      ? Stream.die("A Namer's run is given its render.")
      : writeRendered(rendered, paths.output, {
          root: "generated",
          noun: "file",
          renderer: "the template",
          shown: (path) => path,
        }),
})

const unplaced = defineTask({
  name: "Unplaced",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  paths: () => ({}) as { readonly output: RootedPath },
  renderOutput: () => Effect.void,
  run: () => Stream.empty,
  instruction: () => [],
})

let emitted = 0

const emit = defineTask({
  name: "Emit",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ v: { sensitive: false } }),
  run: () =>
    Stream.suspend(() => Stream.make({ _tag: "Output", key: "v", value: `${++emitted}` } as const)),
  instruction: () => [],
})

/** Runs a script, so a session that holds one copies the runbook's folder. */
const scripted = defineTask({
  name: "Scripted",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ command: Schema.String }),
  children: { kind: "none" },
  references: {},
  scripts: { sources: () => [{ _tag: "Prop", prop: "command" }], language: () => "bash" },
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
})

const envWriter = defineTask({ ...writer, name: "EnvWriter", effects: ["files", "process"] })

const destWriter = defineTask({
  ...writer,
  name: "DestWriter",
  paths: (_p, values) => {
    const dest = Redacted.value(values.get("dest") ?? Redacted.make("a"))
    return { output: { root: "generated" as const, path: typeof dest === "string" ? dest : "a" } }
  },
})

let given = "same"

const give = defineTask({
  ...emit,
  name: "Give",
  run: () => Stream.suspend(() => Stream.make({ _tag: "Output", key: "v", value: given } as const)),
})

let giveFails = false

const giveOrFail = defineTask({
  ...give,
  name: "GiveOrFail",
  run: () =>
    Stream.suspend(() =>
      giveFails
        ? Stream.fail(new TaskFailed({ message: "It gave none." }))
        : Stream.make({ _tag: "Output", key: "v", value: given } as const),
    ),
})

const cloner = defineTask({
  name: "Cloner",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  repository: { path: "repo" },
  paths: (_props, values) => {
    const where = values.get("where")
    const value = where === undefined ? undefined : Redacted.value(where)
    return { repo: { root: "working" as const, path: typeof value === "string" ? value : "a" } }
  },
  run: () => Stream.empty,
  instruction: () => [],
})

const repoWriter = {
  ...writer,
  name: "RepoWriter",
  props: Schema.Struct({ ...WRITER_PROPS, repository: BlockId }),
  references: { repository: "repository" as const },
  paths: () => ({ output: { root: "repository" as const, path: "." } }),
}

const reachLogin = {
  ...TOY_REGISTRY.CloudLogin,
  name: "ReachLogin",
  props: Schema.Struct({
    detect: Schema.optionalKey(Schema.Boolean),
    levels: Schema.optionalKey(
      Schema.Struct({ account: Schema.Struct({ offersChange: Schema.Boolean }) }),
    ),
    tenants: Schema.optionalKey(Schema.Array(ReachRole)),
  }),
  references: {},
  reach: {
    prop: "tenants",
    level: "account",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: (p: { readonly tenants?: ReadonlyArray<ReachRole> }) => p.tenants ?? [],
  },
} as never

const REGISTRY = {
  ...TOY_REGISTRY,
  ReachLogin: reachLogin,
  Writer: writer,
  Namer: namer,
  EnvWriter: envWriter,
  Scripted: scripted,
  DestWriter: destWriter,
  Unplaced: unplaced,
  Emit: emit,
  Give: give,
  GiveOrFail: giveOrFail,
  Cloner: cloner,
  RepoWriter: repoWriter,
}

const form = (open: string, fields: ReadonlyArray<string>) =>
  [open, "```yaml", ...fields, "```", "</Form>"].join("\n")

const CONFIG = form('<Form id="cfg">', [
  "- name: main",
  "  type: string",
  "  default: one",
  "- name: extra",
  "  type: string",
  '  default: ""',
  "- name: token",
  "  type: string",
  '  default: ""',
  "  sensitive: true",
])

const RUNBOOK_TEXT = [CONFIG, '<Writer id="gen" inputsId={["cfg"]} />'].join("\n\n")

const UPSTREAM_TEXT = [
  CONFIG,
  '<Emit id="up" />',
  '<EnvWriter id="gen" inputsId={["cfg"]} env={{ V: "{{ .outputs.up.v }}" }} />',
].join("\n\n")

const WHEN_TEXT = [
  CONFIG,
  [
    '<Publisher id="pick" outputs={{ show: "show" }}>',
    "```yaml",
    "- name: show",
    "  type: string",
    "  default: shown",
    "```",
    "</Publisher>",
  ].join("\n"),
  '<When of="pick" key="show" is={["shown"]}>\n\n<Writer id="gen" inputsId={["cfg"]} />\n\n</When>',
].join("\n\n")

const WITH_FIELD = RUNBOOK_TEXT.replace(
  "- name: extra",
  "- name: more\n  type: string\n  default: m\n- name: extra",
)

interface Machine {
  readonly files: FileSystemShape
  readonly database: MemorySessionDatabase
}

const machineOf = (runbook: string): Machine => ({
  files: testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]),
  database: memorySessionDatabase(),
})

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem | SettingsStore>,
  settings: SettingsChange = {},
  machine: Machine = machineOf(runbook),
  stubs: {
    readonly boilerplate?: Parameters<typeof makeTestBoilerplate>[0]
    readonly providers?: Parameters<typeof testCredentialProviders>[0]
    readonly cipher?: TestCipherOptions
    readonly testClock?: boolean
  } = {},
): Promise<A> =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders(stubs.providers ?? {}, [])),
      Effect.provide(testSettingsStore({ autoAccept: false, ...settings })),
      Effect.provide(makeTestBoilerplate(stubs.boilerplate)),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database: machine.database, cipher: stubs.cipher ?? {} })),
      Effect.provide(Layer.succeed(FileSystem, machine.files)),
      Effect.provideService(Caller, { origin: "person" }),
      stubs.testClock === true ? Effect.provide(TestClock.layer()) : onQuickClock,
    ),
  )

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const opened = (trusted = true) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const result = yield* engine.openSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session, trust } = result.session
    if (trusted) {
      yield* engine.trustSession({ session, hash: trust.hash })
      yield* engine.runBlock({ session, block: blockId("cfg") })
    }
    return yield* commandsFor(session, trust.hash)
  })

const commandsFor = (
  session: SessionId,
  hash: Parameters<Engine["Service"]["trustSession"]>[0]["hash"],
) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const fs = yield* FileSystem
    const target = (block: string) => ({ session, block: blockId(block) })
    const output = `/work/${session}/generated`
    const { blocks } = yield* engine.getDocument({ session })
    const at = blocks.findIndex((block) => block.id === "gen")
    const state = Effect.map(
      engine.getSession({ session }),
      (view): NextFilesState | undefined =>
        view.shown.find((shown) => shown.index === at)?.nextFiles,
    )
    const rendered = (not?: NextFilesState) =>
      Effect.andThen(
        eventually(
          state,
          (got) =>
            got?._tag === "Rendered" && (not?._tag !== "Rendered" || got.version !== not.version),
        ),
        () => engine.getNextFiles(target("gen")),
      )
    return {
      session,
      output,
      trust: engine.trustSession({ session, hash }),
      state,
      rendered,
      listed: (next: NextFiles) =>
        next.files.map((file) => [
          file.path,
          file.change,
          file.diff._tag === "Lines"
            ? file.diff.lines.map(({ kind, text }) => `${kind} ${text}`)
            : file.diff._tag,
        ]),
      set: (values: Readonly<Record<string, string>>) =>
        engine.setValues({ ...target("cfg"), values }),
      setIn: (block: string, values: Readonly<Record<string, string>>) =>
        engine.setValues({ ...target(block), values }),
      run: (block: string) => engine.runBlock(target(block)),
      waitFor: (block: string) => engine.waitForBlock({ ...target(block), timeoutMillis: 5_000 }),
      enter: (value: string) =>
        engine.enterOutputs({
          ...target("gen"),
          outputs: [{ block: blockId("up"), key: "v", value }],
        }),
      reload: (text: string) =>
        Effect.andThen(
          fs.writeFile(RUNBOOK, text),
          Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read", "watcher")),
        ),
      confirm: engine.confirmValues(target("cfg")),
      start: (nextFilesVersion?: NextFilesVersion) =>
        engine.runBlock({
          ...target("gen"),
          ...(nextFilesVersion === undefined ? {} : { nextFilesVersion }),
        }),
      accept: (nextFilesVersion: NextFilesVersion, files: readonly [string, ...string[]]) =>
        engine.acceptNextFiles({ ...target("gen"), nextFilesVersion, files }),
      keep: (nextFilesVersion: NextFilesVersion, files: readonly [string, ...string[]]) =>
        engine.keepNextFiles({ ...target("gen"), nextFilesVersion, files }),
      wait: Effect.map(
        engine.waitForBlock({ ...target("gen"), timeoutMillis: 5_000 }),
        ({ block }) => asTask(block),
      ),
      reset: engine.resetBlock(target("gen")),
      resetIn: (block: string) => engine.resetBlock(target(block)),
      approval: Effect.map(engine.getBlock(target("gen")), (view) => asTask(view).approval),
      resolve: (approval: ApprovalId, approve: boolean) =>
        engine.resolveApproval({ session, approval, approve }),
      runs: Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (page) =>
        page.events.reduce(
          (count, { event }) =>
            event._tag === "BlockStatusChanged" &&
            event.block === blockId("gen") &&
            event.status._tag === "Running"
              ? count + 1
              : count,
          0,
        ),
      ),
      resolved: Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (page) =>
        page.events.flatMap(({ event }) =>
          event._tag === "ApprovalResolved" ? [[event.approval, event.approved] as const] : [],
        ),
      ),
      read: (file: string) => fs.readFile(`${output}/${file}`),
      exists: (file: string) => fs.exists(`${output}/${file}`),
      write: (file: string, text: string) => fs.writeFile(`${output}/${file}`, text),
      remove: (file: string) => fs.rm(`${output}/${file}`),
      getNextFiles: engine.getNextFiles(target("gen")),
      getSession: engine.getSession({ session }),
      close: engine.closeSession({ session }),
      folderExists: (folder: string) => fs.exists(folder),
      modeOf: (folder: string) => Effect.map(fs.stat(folder), ({ mode }) => mode),
    }
  })

const NEVER = Schema.decodeSync(NextFilesVersion)("0".repeat(32))

describe("a task's next files", () => {
  it("are none before its first run, then what Update would change: none just after a run, then each change a value makes", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        expect(yield* rb.state).toBeUndefined()
        expect(yield* Effect.flip(rb.getNextFiles)).toMatchObject({ _tag: "NoNextFiles" })
        expect((yield* rb.start())._tag).toBe("Started")
        expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* rb.read("main.txt")).toBe("one\n")
        const same = yield* rb.rendered()
        expect([same.files, same.total, same.folder]).toEqual([[], 0, rb.output])
        yield* rb.set({ main: "two", extra: "more" })
        const next = yield* rb.rendered(yield* rb.state)
        expect(rb.listed(next)).toEqual([
          ["extra.txt", "created", ["addition more"]],
          ["main.txt", "modified", ["deletion one", "addition two"]],
        ])
        expect([next.total, yield* rb.read("main.txt"), yield* rb.exists("extra.txt")]).toEqual([
          2,
          "one\n",
          false,
        ])
        expect((yield* rb.start(next.version))._tag).toBe("Started")
        expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual([
          "two\n",
          "more\n",
        ])
        expect((yield* rb.state)?._tag).toBe("Rendered")
        expect((yield* rb.getNextFiles).files).toEqual([])
      }),
    )
  })

  describe("in instruction mode", () => {
    const WITH_OTHER = [
      CONFIG,
      '<Writer id="gen" inputsId={["cfg"]} />',
      form('<Form id="other">', ["- name: note", "  type: string", '  default: ""']),
    ].join("\n\n")

    it("render nothing, keep what they showed while nothing they read changes, drop it once a value they read changes, and render by themselves once the mode is off", async () => {
      await withEngine(
        WITH_OTHER,
        Effect.gen(function* () {
          const rb = yield* opened()
          const engine = yield* Engine
          const settings = yield* SettingsStore
          expect((yield* rb.start())._tag).toBe("Started")
          expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
          expect((yield* rb.rendered()).files).toEqual([])
          const before = yield* rb.state
          const renders = rendersInto.length
          yield* settings.change({ instructionMode: true })
          yield* engine.setValues({
            session: rb.session,
            block: blockId("other"),
            values: { note: "hi" },
          })
          yield* Effect.sleep("300 millis")
          expect(yield* rb.state).toEqual(before)
          expect((yield* rb.getNextFiles).files).toEqual([])
          yield* rb.set({ main: "two" })
          yield* Effect.sleep("300 millis")
          expect(rendersInto.length).toBe(renders)
          expect(yield* rb.state).toBeUndefined()
          expect(yield* Effect.flip(rb.getNextFiles)).toMatchObject({ _tag: "NoNextFiles" })
          yield* settings.change({ instructionMode: false })
          const next = yield* rb.rendered(before)
          expect(rb.listed(next)).toEqual([
            ["main.txt", "modified", ["deletion one", "addition two"]],
          ])
          expect(yield* rb.read("main.txt")).toBe("one\n")
        }),
      )
    })

    it("render by themselves once the mode is off with agent access on, where no denial of an agent's approvals starts it", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const before = yield* rb.state
          yield* settings.change({ instructionMode: true })
          yield* rb.set({ main: "two" })
          yield* Effect.sleep("100 millis")
          expect(yield* rb.state).toBeUndefined()
          yield* settings.change({ instructionMode: false })
          expect(rb.listed(yield* rb.rendered(before))).toEqual([
            ["main.txt", "modified", ["deletion one", "addition two"]],
          ])
        }),
        { agentAccess: true, autoAccept: false },
      )
    })

    it("let a render already going when the mode turns on end as it would", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          expect((yield* rb.start())._tag).toBe("Started")
          yield* rb.wait
          const before = yield* rb.rendered()
          const gate = yield* Deferred.make<void>()
          renderGate = gate
          yield* rb.set({ main: "two" })
          expect(yield* rb.state).toEqual({ _tag: "Rendering" })
          yield* settings.change({ instructionMode: true })
          renderGate = undefined
          yield* Deferred.succeed(gate, undefined)
          const next = yield* rb.rendered(yield* rb.state)
          expect(next.version).not.toBe(before.version)
          expect(rb.listed(next)).toEqual([
            ["main.txt", "modified", ["deletion one", "addition two"]],
          ])
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              renderGate = undefined
            }),
          ),
        ),
      )
    })
  })

  it("render again 250 ms after their last render started, at the soonest", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* settle
        yield* TestClock.adjust(250)
        yield* settle
        const before = rendersInto.length
        const renders = () => rendersInto.length - before
        yield* rb.set({ main: "two" })
        yield* settle
        const atOnce = renders()
        yield* rb.set({ main: "three" })
        yield* settle
        yield* TestClock.adjust(249)
        yield* settle
        const justBefore = renders()
        yield* rb.set({ main: "four" })
        yield* settle
        yield* TestClock.adjust(1)
        yield* settle
        expect([atOnce, justBefore, renders()]).toEqual([1, 1, 2])
        expect((yield* rb.state)?._tag).toBe("Rendered")
      }),
      {},
      undefined,
      { testClock: true },
    )
  })

  it("are said to render as soon as a value they read changes", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        expect(yield* rb.state).toEqual({ _tag: "Rendering" })
      }),
    )
  })

  it("are rendered again after a reload that puts a block before theirs", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.reload(
          `${form('<Form id="first">', ["- name: a", "  type: string"])}\n\n${RUNBOOK_TEXT}`,
        )
        yield* rb.set({ main: "two" })
        const next = yield* eventually(Effect.option(rb.getNextFiles), Option.isSome)
        expect(rb.listed(next.value)).toEqual([
          ["main.txt", "modified", ["deletion one", "addition two"]],
        ])
      }),
    )
  })

  it("list a file the run before wrote that the render no longer gives as removed, and Update removes it", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "more" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ extra: "" })
        const next = yield* rb.rendered(yield* rb.state)
        expect(rb.listed(next)).toEqual([["extra.txt", "deleted", ["deletion more"]]])
        yield* rb.start(next.version)
        yield* rb.wait
        expect([yield* rb.exists("extra.txt"), yield* rb.read("main.txt")]).toEqual([
          false,
          "one\n",
        ])
        expect((yield* rb.rendered()).files).toEqual([])
      }),
    )
  })

  it("read the output folder again at Update: a person's edit since is refused, shown at a new version as what Update writes over, and written over only then", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        const shown = yield* rb.rendered(yield* rb.state)
        yield* rb.write("main.txt", "one\nmine\n")
        expect(yield* rb.start(shown.version)).toEqual({
          _tag: "Refused",
          reason: { _tag: "NextFilesChanged" },
        })
        expect(yield* rb.read("main.txt")).toBe("one\nmine\n")
        const again = yield* rb.getNextFiles
        expect(again.version).not.toBe(shown.version)
        expect(rb.listed(again)).toEqual([
          ["main.txt", "modified", ["deletion one", "deletion mine", "addition two"]],
        ])
        expect(yield* rb.state).toEqual({ _tag: "Rendered", version: again.version })
        expect((yield* rb.start(again.version))._tag).toBe("Started")
        yield* rb.wait
        expect(yield* rb.read("main.txt")).toBe("two\n")
      }),
    )
  })

  it("write, at Update, the render they were read from, never one made at the click", async () => {
    await withEngine(
      [CONFIG, '<Writer id="gen" inputsId={["cfg"]} stamp />'].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        const shown = yield* rb.rendered()
        const stamp = shown.files.find((file) => file.path === "stamp.txt")
        const lines = stamp?.diff._tag === "Lines" ? stamp.diff.lines : []
        expect(stamp?.change).toBe("modified")
        yield* rb.start(shown.version)
        yield* rb.wait
        expect(yield* rb.read("stamp.txt")).toBe(`${lines.at(-1)?.text}\n`)
      }),
    )
  })

  it("refuse a version that is not the one shown, a value changed since among them, and any version for a task that renders no output", async () => {
    await withEngine(
      [RUNBOOK_TEXT, '<Run id="plain" command="echo" />'].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened()
        const engine = yield* Engine
        const before = yield* rb.start(NEVER)
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        const was = yield* rb.rendered(yield* rb.state)
        yield* rb.set({ main: "three" })
        const rendering = yield* rb.start(was.version)
        const now = yield* rb.rendered(yield* rb.state)
        const stale = yield* rb.start(was.version)
        const never = yield* rb.start(NEVER)
        const plain = yield* engine.runBlock({
          session: rb.session,
          block: blockId("plain"),
          nextFilesVersion: now.version,
        })
        expect([before, rendering, stale, never, plain]).toEqual(
          Array.from({ length: 5 }, () => ({
            _tag: "Refused",
            reason: { _tag: "NextFilesChanged" },
          })),
        )
        expect(yield* rb.read("main.txt")).toBe("one\n")
        expect(rb.listed(now)).toEqual([
          ["main.txt", "modified", ["deletion one", "addition three"]],
        ])
      }),
    )
  })

  it("fail a run whose block names no output path as a bug in Runbooks, not in the runbook", async () => {
    await withEngine(
      '<Unplaced id="gen" />',
      Effect.gen(function* () {
        const engine = yield* Engine
        const opening = yield* engine.openSession({ path: RUNBOOK })
        if (opening._tag !== "Opened") throw new Error("The runbook did not open.")
        const { session, trust } = opening.session
        yield* engine.trustSession({ session, hash: trust.hash })
        const target = { session, block: blockId("gen") }
        expect((yield* engine.runBlock(target))._tag).toBe("Started")
        const failed = yield* eventually(
          Effect.map(engine.getBlock(target), (view) => asTask(view).status),
          (status) => status?._tag === "Failed",
        )
        expect(failed).toMatchObject({
          _tag: "Failed",
          error: {
            message: expect.stringContaining("This is a bug in Runbooks, not in the runbook"),
          },
        })
      }),
    )
  })

  it("show a render that failed, as the run would fail, and its version is none", async () => {
    await withEngine(
      [
        CONFIG,
        '<Writer id="gen" inputsId={["cfg"]} fail="The template could not be rendered." />',
      ].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened()
        expect((yield* rb.start())._tag).toBe("Started")
        expect((yield* rb.wait).status).toMatchObject({
          _tag: "Failed",
          error: { _tag: "TaskFailed", message: "The template could not be rendered." },
        })
        expect(yield* eventually(rb.state, (got) => got?._tag === "Failed")).toEqual({
          _tag: "Failed",
          message: "The template could not be rendered.",
        })
        expect(yield* Effect.flip(rb.getNextFiles)).toMatchObject({ _tag: "NoNextFiles" })
        expect(yield* rb.start(NEVER)).toEqual({
          _tag: "Refused",
          reason: { _tag: "NextFilesChanged" },
        })
      }),
    )
  })

  it("fail a person's Update that sends no version while its check failed, with the reason the check gave, and write nothing: the files it would have written were never shown", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        failNextRender = "The template took over 2 seconds to render, so Runbooks stopped it."
        yield* rb.set({ main: "two" })
        const failed = yield* eventually(rb.state, (got) => got?._tag === "Failed")
        expect(failed).toEqual({
          _tag: "Failed",
          message: "The template took over 2 seconds to render, so Runbooks stopped it.",
        })
        expect((yield* rb.start())._tag).toBe("Started")
        expect((yield* rb.wait).status).toMatchObject({
          _tag: "Failed",
          error: {
            _tag: "TaskFailed",
            message: "The template took over 2 seconds to render, so Runbooks stopped it.",
          },
        })
        expect(yield* rb.read("main.txt")).toBe("one\n")
        const next = yield* rb.rendered()
        expect(rb.listed(next)).toEqual([
          ["main.txt", "modified", ["deletion one", "addition two"]],
        ])
        expect((yield* rb.start(next.version))._tag).toBe("Started")
        yield* rb.wait
        expect(yield* rb.read("main.txt")).toBe("two\n")
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            failNextRender = undefined
          }),
        ),
      ),
    )
  })

  it("fail a render of more than `maxRenderedFiles` files, its run's and its next files', naming the limit", async () => {
    await withEngine(
      [CONFIG, `<Writer id="gen" inputsId={["cfg"]} many={${LIMITS.maxRenderedFiles}} />`].join(
        "\n\n",
      ),
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        const message = `The render gave more than ${LIMITS.maxRenderedFiles} files, more than Runbooks writes in one run.`
        expect((yield* rb.wait).status).toMatchObject({ _tag: "Failed", error: { message } })
        expect(yield* rb.exists("main.txt")).toBe(false)
        expect(yield* eventually(rb.state, (got) => got?._tag === "Failed")).toEqual({
          _tag: "Failed",
          message,
        })
      }),
    )
  })

  it("fail a render of more than `maxRenderedBytes` bytes, its run's and its next files', naming the limit and the size", async () => {
    const size = LIMITS.maxRenderedBytes + 1
    const text = (bytes: number) => bytes.toLocaleString("en-US")
    const said = (message: string | undefined) => {
      const [, reached, limit] =
        /at least ([\d,]+) bytes, more than the ([\d,]+) bytes/.exec(message ?? "") ?? []
      return [Number(reached?.replaceAll(",", "")), limit] as const
    }
    await withEngine(
      [CONFIG, `<Writer id="gen" inputsId={["cfg"]} bytes={${size}} />`].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        const { status } = yield* rb.wait
        expect(status).toMatchObject({ _tag: "Failed", error: { _tag: "TaskFailed" } })
        const [reached, limit] = said(status._tag === "Failed" ? status.error.message : undefined)
        expect(reached).toBeGreaterThanOrEqual(size)
        expect(limit).toBe(text(LIMITS.maxRenderedBytes))
        expect(yield* rb.exists("main.txt")).toBe(false)
        const shown = yield* eventually(rb.state, (got) => got?._tag === "Failed")
        expect(said(shown?._tag === "Failed" ? shown.message : undefined)[1]).toBe(limit)
      }),
    )
  })

  it("give a reply of bounded size for files of millions of empty lines: each file's first `maxNextFileLines` lines, all files' at most `maxNextFilesLines`", async () => {
    // 520,000 empty lines are about the 512 KiB of a file `maxNextFileBytes` diffs.
    const blank = 520_000
    await withEngine(
      [CONFIG, `<Writer id="gen" inputsId={["cfg"]} blank={${blank}} />`].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        const next = yield* rb.rendered(yield* rb.state)
        const diff = next.files.find((file) => file.path === "blank.txt")?.diff
        expect(diff?._tag).toBe("Lines")
        const lines = diff?._tag === "Lines" ? diff.lines.length : -1
        expect(lines).toBe(LIMITS.maxNextFileLines)
        expect(diff?._tag === "Lines" && diff.more).toBe(blank + 2 - LIMITS.maxNextFileLines)
        expect(JSON.stringify(next).length).toBeLessThan(1_048_576)
        expect(Schema.decodeUnknownSync(NextFiles)(next).total).toBe(next.total)
      }),
    )
  })

  it("render in the session's state folder, never the output folder, and drop a render once a newer one is shown, or the session closes", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        rendersInto.length = 0
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        yield* rb.rendered(yield* rb.state)
        expect(rendersInto).toHaveLength(3)
        for (const folder of rendersInto)
          expect(folder.startsWith(`/state/${rb.session}/renders/`)).toBe(true)
        const [run, first, last] = rendersInto
        expect([
          yield* rb.folderExists(run ?? ""),
          yield* rb.folderExists(first ?? ""),
          yield* rb.folderExists(last ?? ""),
        ]).toEqual([false, false, true])
        expect([
          yield* rb.modeOf(last ?? ""),
          yield* rb.modeOf(`/state/${rb.session}/renders`),
        ]).toEqual([Option.some(0o700), Option.some(0o700)])
        yield* rb.close
        expect(yield* rb.folderExists(last ?? "")).toBe(false)
      }),
    )
  })

  it("leave no rendered file when the session closes while one renders", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    const gate = Deferred.makeUnsafe<void>()
    gatedInto.length = 0
    const files = FileSystem.of({
      ...machine.files,
      rm: (path, options) =>
        Effect.tap(machine.files.rm(path, options), () =>
          path === gatedInto[0]
            ? Effect.andThen(Deferred.succeed(gate, undefined), Effect.yieldNow)
            : Effect.void,
        ),
    })
    try {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          renderGate = gate
          yield* rb.set({ main: "two" })
          yield* eventually(
            Effect.sync(() => gatedInto.length),
            (length) => length === 1,
          )
          yield* rb.close
          const into = gatedInto[0] ?? ""
          expect([
            yield* rb.folderExists(into),
            yield* rb.folderExists(`${into}/main.txt`),
          ]).toEqual([false, false])
        }),
        {},
        { ...machine, files },
      )
    } finally {
      renderGate = undefined
    }
  })

  it("go on after a reset, from what the block wrote: they list the files it wrote the render no longer gives, and Generate removes them, as Update does", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "more" })
        yield* rb.start()
        yield* rb.wait
        expect(yield* rb.exists("extra.txt")).toBe(true)
        yield* rb.reset
        yield* rb.set({ extra: "" })
        const next = yield* rb.rendered()
        expect(rb.listed(next)).toEqual([["extra.txt", "deleted", ["deletion more"]]])
        expect((yield* rb.start(next.version))._tag).toBe("Started")
        yield* rb.wait
        expect([yield* rb.exists("extra.txt"), yield* rb.read("main.txt")]).toEqual([
          false,
          "one\n",
        ])
      }),
    )
  })

  it("go on after a reset and a first run that failed, from what the block wrote before the reset", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "more" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.reset
        yield* rb.rendered()
        failNextRender = "The template could not be rendered."
        yield* rb.set({ extra: "" })
        yield* eventually(rb.state, (got) => got?._tag === "Failed")
        yield* rb.start()
        expect((yield* rb.wait).status).toMatchObject({ _tag: "Failed" })
        expect(rb.listed(yield* rb.rendered())).toEqual([
          ["extra.txt", "deleted", ["deletion more"]],
        ])
      }),
    )
  })

  it("keep what a reset kept when the app is closed and opened again: the saved session holds the files the block wrote", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    const written = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "more" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.reset
        yield* rb.write("extra.txt", "more\nmine\n")
        return rb.session
      }),
      {},
      machine,
    )
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        expect(rb.session).toBe(written)
        yield* rb.set({ extra: "" })
        const next = yield* rb.rendered()
        expect(rb.listed(next)).toEqual([
          ["extra.txt", "deleted", ["deletion more", "deletion mine"]],
        ])
      }),
      { agentAccess: true, confirmAgentRuns: false },
      machine,
    )
  })

  it("are none while it runs, and in a session not trusted", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        const shown = yield* rb.rendered(yield* rb.state)
        const after = (yield* rb.getSession).sequence
        yield* rb.start(shown.version)
        yield* rb.wait
        const { events } = yield* engine.readEvents({
          session: rb.session,
          timeoutMillis: 0,
          ...(after === undefined ? {} : { after }),
        })
        const seen = events.flatMap(({ event }) =>
          event._tag === "ShownChanged" && event.shown.index === 1
            ? [event.shown.nextFiles?._tag ?? "none"]
            : event._tag === "BlockStatusChanged" && event.block === blockId("gen")
              ? [event.status._tag]
              : [],
        )
        expect(seen.slice(0, 4)).toEqual(["none", "Running", "Rendering", "Done"])
        const untrusted = yield* opened(false)
        expect(
          (yield* untrusted.getSession).shown.find((one) => one.index === 1)?.nextFiles,
        ).toBeUndefined()
      }),
    )
  })

  describe("for an agent", () => {
    const AGENTS: SettingsChange = { agentAccess: true, confirmAgentRuns: false }

    it("show where the engine is, never a file, a line or whether any differs", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const nothing = yield* asAgent(rb.state)
          yield* rb.set({ token: "s3cret" })
          const changed = yield* rb.rendered(nothing)
          expect(rb.listed(changed)).toEqual([["token.txt", "created", ["addition s3cret"]]])
          const seen = yield* asAgent(rb.getSession)
          const shown = seen.shown.find((one) => one.index === 1)
          expect([nothing, shown?.nextFiles]).toEqual([
            { _tag: "Rendered", version: expect.any(String) },
            { _tag: "Rendered", version: changed.version },
          ])
          expect(JSON.stringify(seen)).not.toContain("s3cret")
        }),
        AGENTS,
      )
    })

    it("learn nothing from them of whether a value it sets in a sensitive field was the value there", async () => {
      const seenAfter = (guess: string) =>
        withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const engine = yield* Engine
            const rb = yield* opened()
            yield* rb.start()
            yield* rb.wait
            yield* rb.rendered()
            const first = yield* rb.state
            yield* rb.set({ token: "s3cret" })
            yield* rb.rendered(first)
            const before = yield* asAgent(rb.getSession)
            yield* asAgent(rb.set({ token: guess }))
            yield* Effect.sleep("50 millis")
            yield* asAgent(rb.wait)
            const { events } = yield* asAgent(
              engine.readEvents({
                session: rb.session,
                timeoutMillis: 0,
                ...(before.sequence === undefined ? {} : { after: before.sequence }),
              }),
            )
            const view = yield* asAgent(rb.getSession)
            return sameOrNew(before, { events: events.map(({ event }) => event), view })
          }),
          AGENTS,
        )
      expect(await seenAfter("s3cret")).toEqual(await seenAfter("guess"))
    })

    it("drop a render that ends after an equal set to a sensitive value it reads asked again, and show one version", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      const versionsShown = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const first = yield* rb.state
          yield* rb.set({ token: "s3cret" })
          yield* rb.rendered(first)
          const gate = yield* Deferred.make<void>()
          renderGate = gate
          yield* rb.set({ main: "two" })
          expect(yield* rb.state).toEqual({ _tag: "Rendering" })
          const after = (yield* rb.getSession).sequence
          const saving = makeHold()
          machine.database.holding.set("putEvent", saving)
          const setting = yield* Effect.forkChild(rb.set({ token: "s3cret" }))
          yield* Deferred.await(saving.reached)
          const rendered = rendersInto.length
          renderGate = undefined
          yield* Deferred.succeed(gate, undefined)
          yield* eventually(
            Effect.sync(() => rendersInto.length),
            (count) => count > rendered,
          )
          yield* Effect.sleep("20 millis")
          machine.database.holding.delete("putEvent")
          yield* Deferred.succeed(saving.release, undefined)
          yield* Fiber.join(setting)
          yield* eventually(
            Effect.sync(() => rendersInto.length),
            (count) => count > rendered + 1,
          )
          yield* eventually(rb.state, (state) => state?._tag === "Rendered")
          yield* Effect.sleep("100 millis")
          const { events } = yield* engine.readEvents({
            session: rb.session,
            timeoutMillis: 0,
            ...(after === undefined ? {} : { after }),
          })
          return events.flatMap(({ event }) =>
            event._tag === "ShownChanged" && event.shown.nextFiles?._tag === "Rendered"
              ? [event.shown.nextFiles.version]
              : [],
          )
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              renderGate = undefined
            }),
          ),
        ),
        {},
        machine,
      )
      expect(versionsShown).toHaveLength(1)
    })

    it("may Update over its output as the block wrote it, writing the next files shown, without sending their version", async () => {
      await withEngine(
        [CONFIG, '<Writer id="gen" inputsId={["cfg"]} stamp />'].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* asAgent(rb.confirm)
          expect((yield* asAgent(rb.start()))._tag).toBe("Started")
          yield* rb.wait
          yield* asAgent(rb.set({ main: "two" }))
          yield* rb.wait
          const shown = yield* rb.getNextFiles
          const stamp = shown.files.find((file) => file.path === "stamp.txt")
          const lines = stamp?.diff._tag === "Lines" ? stamp.diff.lines : []
          expect((yield* asAgent(rb.start()))._tag).toBe("Started")
          yield* rb.wait
          expect([yield* rb.read("main.txt"), yield* rb.read("stamp.txt")]).toEqual([
            "two\n",
            `${lines.at(-1)?.text}\n`,
          ])
        }),
        AGENTS,
      )
    })

    it("is refused while its next files render, and WaitForBlock waits for them", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* asAgent(rb.confirm)
          yield* asAgent(rb.start())
          yield* rb.wait
          const gate = yield* Deferred.make<void>()
          renderGate = gate
          yield* asAgent(rb.set({ main: "two" }))
          expect(yield* rb.state).toEqual({ _tag: "Rendering" })
          expect(yield* asAgent(rb.start())).toEqual({
            _tag: "Refused",
            reason: { _tag: "NextFilesChanged" },
          })
          const waiting = yield* Effect.forkChild(asAgent(rb.wait))
          yield* Effect.sleep("20 millis")
          expect(waiting.pollUnsafe()).toBeUndefined()
          renderGate = undefined
          yield* Deferred.succeed(gate, undefined)
          yield* Fiber.join(waiting)
          expect((yield* rb.state)?._tag).toBe("Rendered")
          expect((yield* asAgent(rb.start()))._tag).toBe("Started")
          yield* rb.wait
          expect(yield* rb.read("main.txt")).toBe("two\n")
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              renderGate = undefined
            }),
          ),
        ),
        AGENTS,
      )
    })

    it("is refused OutputChanged over a file a person changed since the block wrote it, whenever they changed it, and writes nothing; a person's Update writes over it, and the agent's after that goes", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* asAgent(rb.confirm)
          yield* asAgent(rb.start())
          yield* rb.wait
          const refused = { _tag: "Refused", reason: { _tag: "OutputChanged" } } as const
          yield* rb.write("main.txt", "one\nmine\n")
          yield* asAgent(rb.set({ main: "two" }))
          yield* rb.wait
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("main.txt")).toBe("one\nmine\n")
          const shown = yield* rb.getNextFiles
          yield* rb.write("main.txt", "one\nmine, again\n")
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("main.txt")).toBe("one\nmine, again\n")
          const again = yield* rb.getNextFiles
          expect(again.version).not.toBe(shown.version)
          expect(rb.listed(again)).toEqual([
            ["main.txt", "modified", ["deletion one", "deletion mine, again", "addition two"]],
          ])
          expect((yield* rb.start(again.version))._tag).toBe("Started")
          yield* rb.wait
          yield* asAgent(rb.set({ main: "three" }))
          yield* rb.wait
          expect((yield* asAgent(rb.start()))._tag).toBe("Started")
          yield* rb.wait
          expect(yield* rb.read("main.txt")).toBe("three\n")
        }),
        AGENTS,
      )
    })

    it("is refused OutputChanged over a file the block didn't write, or one it would remove that a person changed", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* asAgent(rb.confirm)
          yield* asAgent(rb.start())
          yield* rb.wait
          const refused = { _tag: "Refused", reason: { _tag: "OutputChanged" } } as const
          yield* rb.write("extra.txt", "theirs\n")
          yield* asAgent(rb.set({ extra: "more" }))
          yield* rb.wait
          expect(rb.listed(yield* rb.getNextFiles)).toEqual([
            ["extra.txt", "modified", ["deletion theirs", "addition more"]],
          ])
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("extra.txt")).toBe("theirs\n")
          expect((yield* rb.start((yield* rb.getNextFiles).version))._tag).toBe("Started")
          yield* rb.wait
          yield* rb.write("extra.txt", "more, and mine\n")
          yield* asAgent(rb.set({ extra: "" }))
          yield* rb.wait
          expect(rb.listed(yield* rb.getNextFiles)).toEqual([
            ["extra.txt", "deleted", ["deletion more, and mine"]],
          ])
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("extra.txt")).toBe("more, and mine\n")
        }),
        AGENTS,
      )
    })

    it("is refused OutputChanged by a Generate after a reset, over a file a person changed before it, as an Update is: the reset forgets no file the block wrote", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* asAgent(rb.confirm)
          yield* asAgent(rb.start())
          yield* rb.wait
          yield* rb.write("main.txt", "one\nmine\n")
          yield* asAgent(rb.reset)
          yield* rb.wait
          const refused = { _tag: "Refused", reason: { _tag: "OutputChanged" } } as const
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("main.txt")).toBe("one\nmine\n")
          const shown = yield* rb.rendered()
          expect(rb.listed(shown)).toEqual([
            ["main.txt", "modified", ["context one", "deletion mine"]],
          ])
          expect((yield* rb.start(shown.version))._tag).toBe("Started")
          yield* rb.wait
          expect(yield* rb.read("main.txt")).toBe("one\n")
        }),
        AGENTS,
      )
    })

    it("may Generate after a reset over the files as the block wrote them", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* asAgent(rb.confirm)
          yield* asAgent(rb.start())
          yield* rb.wait
          yield* asAgent(rb.reset)
          yield* rb.wait
          expect((yield* asAgent(rb.start()))._tag).toBe("Started")
          expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
        }),
        AGENTS,
      )
    })

    it("is refused OutputChanged after a run that was stopped, whose files the block can't tell from a person's: it knows only that it wrote some", async () => {
      await withEngine(
        [CONFIG, '<Writer id="gen" inputsId={["cfg"]} hang />'].join("\n\n"),
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened()
          yield* asAgent(rb.confirm)
          expect((yield* asAgent(rb.start()))._tag).toBe("Started")
          yield* eventually(rb.exists("main.txt"), (there) => there)
          yield* engine.cancelBlock({ session: rb.session, block: blockId("gen") })
          yield* rb.wait
          yield* asAgent(rb.set({ main: "two" }))
          yield* rb.wait
          expect(yield* asAgent(rb.start())).toEqual({
            _tag: "Refused",
            reason: { _tag: "OutputChanged" },
          })
          expect(yield* rb.read("main.txt")).toBe("one\n")
          const shown = yield* rb.getNextFiles
          expect((yield* rb.start(shown.version))._tag).toBe("Started")
        }),
        AGENTS,
      )
    })

    describe("while confirmAgentRuns is on", () => {
      const CONFIRMED: SettingsChange = { agentAccess: true, confirmAgentRuns: true }

      it("asks the person to approve the next files shown, which approving writes", async () => {
        await withEngine(
          [CONFIG, '<Writer id="gen" inputsId={["cfg"]} stamp />'].join("\n\n"),
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.start()
            yield* rb.wait
            yield* asAgent(rb.confirm)
            yield* asAgent(rb.set({ main: "two" }))
            yield* rb.wait
            const shown = yield* rb.getNextFiles
            const stamp = shown.files.find((file) => file.path === "stamp.txt")
            const lines = stamp?.diff._tag === "Lines" ? stamp.diff.lines : []
            const asked = yield* asAgent(rb.start())
            if (asked._tag !== "AwaitingApproval")
              throw new Error(`Expected an approval: ${asked._tag}`)
            expect(yield* rb.approval).toEqual({
              approval: asked.approval,
              block: blockId("gen"),
              action: "run",
              nextFilesVersion: shown.version,
            })
            expect(yield* rb.read("main.txt")).toBe("one\n")
            yield* rb.resolve(asked.approval, true)
            yield* rb.wait
            expect([yield* rb.read("main.txt"), yield* rb.read("stamp.txt")]).toEqual([
              "two\n",
              `${lines.at(-1)?.text}\n`,
            ])
          }),
          CONFIRMED,
        )
      })

      it("writes nothing when a file changed after the approval was asked: approving withdraws it, and the next files show the change", async () => {
        await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.start()
            yield* rb.wait
            yield* asAgent(rb.confirm)
            yield* asAgent(rb.set({ main: "two" }))
            yield* rb.wait
            const shown = yield* rb.getNextFiles
            const asked = yield* asAgent(rb.start())
            if (asked._tag !== "AwaitingApproval")
              throw new Error(`Expected an approval: ${asked._tag}`)
            yield* rb.write("main.txt", "one\nmine\n")
            yield* rb.resolve(asked.approval, true)
            expect(yield* rb.resolved).toEqual([[asked.approval, false]])
            expect(yield* rb.approval).toBeUndefined()
            expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
            expect(yield* rb.read("main.txt")).toBe("one\nmine\n")
            const now = yield* rb.getNextFiles
            expect(now.version).not.toBe(shown.version)
            expect(rb.listed(now)).toEqual([
              ["main.txt", "modified", ["deletion one", "deletion mine", "addition two"]],
            ])
          }),
          CONFIRMED,
        )
      })

      it("withdraws the approval once the next files show at another version", async () => {
        await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.start()
            yield* rb.wait
            yield* asAgent(rb.confirm)
            yield* asAgent(rb.set({ main: "two" }))
            yield* rb.wait
            const shown = yield* rb.getNextFiles
            const asked = yield* asAgent(rb.start())
            if (asked._tag !== "AwaitingApproval")
              throw new Error(`Expected an approval: ${asked._tag}`)
            yield* rb.write("main.txt", "one\nmine\n")
            expect((yield* rb.start(shown.version))._tag).toBe("Refused")
            expect(yield* rb.approval).toBeUndefined()
            expect(yield* rb.resolved).toEqual([[asked.approval, false]])
          }),
          CONFIRMED,
        )
      })
    })
  })
})

describe("a reload that takes a changed helper file, beside a block that runs a script", () => {
  const WITH_SCRIPT = [RUNBOOK_TEXT, '<Scripted id="script" command="cat lib.sh" />'].join("\n\n")

  /** Changes a file no block names, reloads, and says whether the block that runs a script lost its approval. */
  const helperChanged = (rb: Effect.Success<ReturnType<typeof opened>>) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const fs = yield* FileSystem
      const script = { session: rb.session, block: blockId("script") }
      const waits = Effect.map(engine.getBlock(script), (view) => asTask(view).approval)
      expect((yield* asAgent(engine.runBlock(script)))._tag).toBe("AwaitingApproval")
      expect(yield* waits).toBeDefined()
      yield* fs.writeFile("/rb/lib.sh", "changed\n")
      expect(yield* rb.reload(WITH_SCRIPT)).toEqual({ _tag: "Unchanged" })
      return (yield* waits) === undefined
    })

  const CONFIRMED: SettingsChange = { agentAccess: true, confirmAgentRuns: true }

  it("withdraws the script's approval and keeps an agent's Accept of next files, whose approving writes them", async () => {
    await withEngine(
      WITH_SCRIPT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* asAgent(rb.confirm)
        yield* asAgent(rb.set({ main: "two" }))
        yield* rb.wait
        const shown = yield* rb.getNextFiles
        const asked = yield* asAgent(rb.start(shown.version))
        if (asked._tag !== "AwaitingApproval")
          throw new Error(`Expected an approval: ${asked._tag}`)
        expect(yield* helperChanged(rb)).toBe(true)
        expect((yield* rb.approval)?.approval).toBe(asked.approval)
        expect((yield* rb.getNextFiles).version).toBe(shown.version)
        yield* rb.resolve(asked.approval, true)
        yield* rb.wait
        expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual(["two\n", 2])
      }),
      CONFIRMED,
    )
  })

  it("starts no auto-accept, of an agent's change or of a file held for the person", async () => {
    await withEngine(
      WITH_SCRIPT,
      Effect.gen(function* () {
        const rb = yield* opened()
        const settled = Effect.gen(function* () {
          yield* Effect.sleep("300 millis")
          yield* rb.wait
          const next = yield* rb.rendered()
          return [yield* rb.read("main.txt"), next.total, yield* rb.runs]
        })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "mine\n")
        yield* rb.set({ main: "two" })
        yield* rb.rendered(yield* rb.state)
        const held = yield* settled
        expect(held).toEqual(["mine\n", 1, 1])
        expect(yield* helperChanged(rb)).toBe(true)
        expect(yield* settled).toEqual(held)
        yield* rb.write("main.txt", "one\n")
        const before = yield* rb.state
        yield* asAgent(rb.confirm)
        yield* asAgent(rb.set({ main: "three" }))
        yield* rb.rendered(before)
        const agents = yield* settled
        expect(agents).toEqual(["one\n", 1, 1])
        yield* (yield* FileSystem).writeFile("/rb/lib.sh", "changed again\n")
        yield* rb.reload(WITH_SCRIPT)
        expect(yield* settled).toEqual(agents)
      }),
      { ...CONFIRMED, autoAccept: true, editedFiles: "ask" },
    )
  })
})

const CHOICES: ReadonlyArray<EditedFiles> = ["template", "mine", "ask"]

describe("auto-accept", () => {
  const ON: SettingsChange = { autoAccept: true, editedFiles: "ask" }

  // Auto-accept decides under the session's lock, so a person's Confirm queued after it returns after that.
  const settled = (rb: Effect.Success<ReturnType<typeof opened>>, not?: NextFilesState) =>
    Effect.gen(function* () {
      yield* rb.rendered(not)
      yield* Effect.yieldNow
      yield* rb.confirm
      yield* rb.wait
      return yield* rb.rendered()
    })

  it("writes a person's change at once, once the block ran, and then shows nothing to accept", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ main: "zero" })
        expect([yield* rb.state, yield* rb.exists("main.txt"), yield* rb.runs]).toEqual([
          undefined,
          false,
          0,
        ])
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two", extra: "more" })
        const next = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual([
          "two\n",
          "more\n",
        ])
        expect([next.files, next.total, next.edited, yield* rb.runs]).toEqual([[], 0, undefined, 2])
      }),
      ON,
    )
  })

  it("holds a file a person changed since the block wrote it, and writes the rest; the person's Accept all holds it still, and their Accept of the file writes it over", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "mine\n")
        yield* rb.set({ main: "two", extra: "f" })
        const held = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual(["mine\n", "f\n"])
        expect(yield* rb.runs).toBe(2)
        expect(rb.listed(held)).toEqual([
          ["main.txt", "modified", ["deletion mine", "addition two"]],
        ])
        expect([held.files[0]?.edited, held.edited, held.total]).toEqual(["changed", 1, 1])
        yield* rb.set({ extra: "g" })
        const again = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual(["mine\n", "g\n"])
        expect([again.edited, yield* rb.runs]).toEqual([1, 3])
        yield* rb.start(again.version)
        yield* rb.wait
        const still = yield* rb.rendered()
        expect([yield* rb.read("main.txt"), rb.listed(still), still.held]).toEqual([
          "mine\n",
          [["main.txt", "modified", ["deletion mine", "addition two"]]],
          1,
        ])
        expect((yield* rb.accept(still.version, ["main.txt"]))._tag).toBe("Started")
        yield* rb.wait
        expect(yield* rb.read("main.txt")).toBe("two\n")
        const accepted = yield* rb.rendered()
        expect([accepted.total, accepted.edited]).toEqual([0, undefined])
        yield* rb.set({ main: "three" })
        yield* settled(rb, yield* rb.state)
        expect(yield* rb.read("main.txt")).toBe("three\n")
      }),
      ON,
    )
  })

  it("holds a file the render no longer gives that a person changed, and removes one they didn't; Accept all leaves it, and the person's Accept of it removes it", async () => {
    await withEngine(
      [CONFIG, '<Writer id="gen" inputsId={["cfg"]} many={2} />'].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("extra.txt", "mine\n")
        yield* rb.set({ extra: "", main: "two" })
        const held = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("extra.txt"), yield* rb.read("main.txt")]).toEqual([
          "mine\n",
          "two\n",
        ])
        expect(rb.listed(held)).toEqual([["extra.txt", "deleted", ["deletion mine"]]])
        expect(held.files[0]?.edited).toBe("changed")
        yield* rb.start(held.version)
        yield* rb.wait
        const still = yield* rb.rendered()
        expect([yield* rb.exists("extra.txt"), rb.listed(still)]).toEqual([
          true,
          [["extra.txt", "deleted", ["deletion mine"]]],
        ])
        yield* rb.accept(still.version, ["extra.txt"])
        yield* rb.wait
        expect(yield* rb.exists("extra.txt")).toBe(false)
      }),
      ON,
    )
  })

  it("writes nothing an agent changed, nor a person's change after it, until the person accepts it", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* asAgent(rb.set({ main: "agent" }))
        const byAgent = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual(["one\n", 1])
        expect(rb.listed(byAgent)).toEqual([
          ["main.txt", "modified", ["deletion one", "addition agent"]],
        ])
        yield* rb.set({ extra: "person" })
        const both = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.exists("extra.txt"), yield* rb.runs]).toEqual(
          ["one\n", false, 1],
        )
        yield* rb.start(both.version)
        yield* rb.wait
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual([
          "agent\n",
          "person\n",
        ])
        yield* rb.rendered()
        yield* rb.set({ extra: "later" })
        yield* settled(rb, yield* rb.state)
        expect(yield* rb.read("extra.txt")).toBe("later\n")
      }),
      { ...ON, agentAccess: true, confirmAgentRuns: false },
    )
  })

  describe("an agent's change to a form read through another form", () => {
    const AGENTS: SettingsChange = { ...ON, agentAccess: true, confirmAgentRuns: false }
    const HIDDEN = "{{ if .flag }}{{ .name }}{{ else }}plain{{ end }}"

    const through = (main: string, ...before: ReadonlyArray<string>) =>
      [
        ...before,
        form('<Form id="base">', [
          "- name: name",
          "  type: string",
          "  default: zero",
          "- name: flag",
          "  type: string",
          '  default: ""',
        ]),
        form('<Form id="cfg" inputsId="base">', [
          "- name: main",
          "  type: string",
          `  default: '${main}'`,
        ]),
        '<Writer id="gen" inputsId={["cfg"]} />',
      ].join("\n\n")

    const reading = (output: string, ...before: ReadonlyArray<string>) =>
      through(HIDDEN, ...before).replace(
        "- name: flag",
        `- name: dep\n  type: string\n  default: "{{ .outputs.${output} }}"\n- name: flag`,
      )

    const written = Effect.gen(function* () {
      const rb = yield* opened()
      yield* rb.run("base")
      yield* rb.start()
      yield* rb.wait
      yield* rb.rendered()
      return rb
    })

    const waitsForThePerson = (
      rb: Effect.Success<typeof written>,
      held: NextFiles,
      before: string,
      after: string,
    ) =>
      Effect.gen(function* () {
        expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual([before, 1])
        expect(held.waits).toBe("agentChange")
        expect(rb.listed(held)).toEqual([
          ["main.txt", "modified", [`deletion ${before.trimEnd()}`, `addition ${after.trimEnd()}`]],
        ])
        expect((yield* rb.start(held.version))._tag).toBe("Started")
        yield* rb.wait
        expect(yield* rb.read("main.txt")).toBe(after)
      })

    it("waits when a template hid the change until the person's next one", async () => {
      await withEngine(
        through(HIDDEN),
        Effect.gen(function* () {
          const rb = yield* written
          yield* asAgent(rb.setIn("base", { name: "agent" }))
          yield* rb.setIn("base", { flag: "on" })
          const held = yield* settled(rb, yield* rb.state)
          yield* waitsForThePerson(rb, held, "plain\n", "agent\n")
        }),
        AGENTS,
      )
    })

    it("still waits when a template hid the change and the session closed at once after it", async () => {
      const machine = machineOf(through(HIDDEN))
      await withEngine(
        through(HIDDEN),
        Effect.gen(function* () {
          const rb = yield* written
          yield* asAgent(rb.setIn("base", { name: "agent" }))
          yield* rb.close
        }),
        AGENTS,
        machine,
      )
      await withEngine(
        through(HIDDEN),
        Effect.gen(function* () {
          const rb = yield* opened()
          const was = yield* rb.rendered()
          yield* rb.setIn("base", { flag: "on" })
          const held = yield* settled(rb, { _tag: "Rendered", version: was.version })
          expect([held.waits, yield* rb.read("main.txt"), yield* rb.runs]).toEqual([
            "agentChange",
            "plain\n",
            0,
          ])
          yield* rb.start(held.version)
          yield* rb.wait
          expect(yield* rb.read("main.txt")).toBe("agent\n")
        }),
        AGENTS,
        machine,
      )
    })

    it("waits when the change was made while the value of an earlier one rendered", async () => {
      let gate: Deferred.Deferred<void> | undefined
      const reached = Effect.runSync(Deferred.make<void>())
      await withEngine(
        through("{{ .name | upper }}"),
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* written
          const release = yield* Deferred.make<void>()
          gate = release
          const theirs = yield* Effect.forkChild(rb.setIn("base", { name: "person" }))
          yield* Deferred.await(reached)
          const agents = yield* Effect.forkChild(asAgent(rb.setIn("base", { name: "agent" })))
          yield* eventually(
            engine.getBlock({ session: rb.session, block: blockId("base") }),
            (view) => JSON.stringify(view).includes('"agent"'),
          )
          gate = undefined
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(theirs)
          yield* Fiber.join(agents)
          const held = yield* settled(rb, yield* rb.state)
          yield* waitsForThePerson(rb, held, "ZERO\n", "AGENT\n")
        }),
        AGENTS,
        undefined,
        {
          boilerplate: {
            renderPreview: (_template, variables) =>
              Effect.gen(function* () {
                if (gate !== undefined) {
                  yield* Deferred.succeed(reached, undefined)
                  yield* Deferred.await(gate)
                }
                const text = String(variables["name"]).toUpperCase()
                return { text, length: text.length }
              }),
          },
        },
      )
    })

    it("writes the person's next change after an agent's that changed nothing the block reads", async () => {
      await withEngine(
        through(
          HIDDEN,
          form('<Form id="other">', ["- name: x", "  type: string", '  default: ""']),
        ),
        Effect.gen(function* () {
          const rb = yield* written
          yield* asAgent(rb.setIn("other", { x: "agent" }))
          yield* asAgent(rb.setIn("base", { name: "zero" }))
          yield* rb.setIn("base", { name: "one" })
          yield* asAgent(rb.setIn("base", { name: "one" }))
          yield* rb.setIn("base", { flag: "on" })
          yield* settled(rb, yield* rb.state)
          expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual(["one\n", 2])
        }),
        AGENTS,
      )
    })

    const rerun = (value: string) =>
      Effect.gen(function* () {
        const rb = yield* opened()
        given = "same"
        yield* rb.run("up")
        yield* rb.waitFor("up")
        yield* rb.run("base")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        given = value
        yield* asAgent(rb.run("up"))
        yield* rb.waitFor("up")
        yield* rb.setIn("base", { flag: "on" })
        return { rb, next: yield* settled(rb, yield* rb.state) }
      })

    it("writes the person's next change after an agent's run that ended with the same outputs", async () => {
      await withEngine(
        reading("up.v", '<Give id="up" />'),
        Effect.gen(function* () {
          const { rb } = yield* rerun("same")
          expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual(["zero\n", 2])
        }),
        AGENTS,
      )
    })

    it("writes what the person's run gives after an agent's run of the same block that failed", async () => {
      await withEngine(
        through("{{ .dep }}", '<GiveOrFail id="up" />').replace(
          "- name: flag",
          '- name: dep\n  type: string\n  default: "{{ .outputs.up.v }}"\n- name: flag',
        ),
        Effect.gen(function* () {
          const rb = yield* opened()
          given = "one"
          yield* rb.run("up")
          yield* rb.waitFor("up")
          yield* rb.run("base")
          yield* rb.start()
          yield* rb.wait
          yield* settled(rb)
          const before = yield* rb.state
          giveFails = true
          yield* asAgent(rb.run("up"))
          yield* rb.waitFor("up")
          giveFails = false
          given = "two"
          yield* rb.run("up")
          yield* rb.waitFor("up")
          const next = yield* settled(rb, before)
          expect([yield* rb.read("main.txt"), yield* rb.runs, next.waits]).toEqual([
            "two\n",
            2,
            undefined,
          ])
        }),
        AGENTS,
      )
    })

    it("waits after an agent's run that ended with different outputs, which a template hid", async () => {
      await withEngine(
        reading("up.v", '<Give id="up" />'),
        Effect.gen(function* () {
          const { rb, next } = yield* rerun("other")
          yield* waitsForThePerson(rb, next, "plain\n", "zero\n")
        }),
        AGENTS,
      )
    })

    it("writes the person's next change after an agent had a sign-in read through a form check again", async () => {
      await withEngine(
        reading("cloud.account", '<CloudLogin id="cloud" detect={true} />'),
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened()
          const signin = { session: rb.session, block: blockId("cloud") }
          const until = (tag: string) =>
            eventually(engine.getBlock(signin), (view) =>
              JSON.stringify(view).includes(`"_tag":"${tag}"`),
            )
          yield* until("Found")
          yield* engine.actOnCredential({ ...signin, action: { _tag: "Confirm" } })
          yield* until("Ready")
          yield* rb.run("base")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* asAgent(engine.actOnCredential({ ...signin, action: { _tag: "CheckAgain" } }))
          yield* until("Ready")
          yield* rb.setIn("base", { flag: "on" })
          yield* settled(rb, yield* rb.state)
          expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual(["zero\n", 2])
        }),
        AGENTS,
        undefined,
        {
          providers: {
            cloud: () => ({
              info: {
                methods: [{ name: "token", label: "Token", fields: [] }],
                levels: [],
                sources: [],
                requirements: [],
                names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT"],
              },
              detect: () =>
                Effect.succeed(
                  Option.some({
                    identity: {
                      principal: "octocat",
                      kind: "user",
                      method: "token",
                      targets: { account: { id: "111", name: "acct-111" } },
                    },
                    source: "env",
                  }),
                ),
              env: Effect.succeed({
                values: [
                  {
                    name: "account",
                    value: Redacted.make("111"),
                    sensitive: false,
                    to: ["output"],
                    file: false,
                  },
                ],
                expiresAt: Option.none(),
              }),
              select: () => Effect.die("No target to select."),
            }),
          },
        },
      )
    })

    it("credits nobody new at a reload, and keeps the agent's change from before it", async () => {
      const text = through(HIDDEN)
      const reloads = (by: "agent" | "nobody") =>
        withEngine(
          text,
          Effect.gen(function* () {
            const engine = yield* Engine
            const rb = yield* written
            if (by === "agent") yield* asAgent(rb.setIn("base", { name: "agent" }))
            yield* rb.reload(
              `${text.replace("- name: flag", "- name: more\n  type: string\n  default: m\n- name: flag")}\n`,
            )
            const { trust } = yield* engine.getSession({ session: rb.session })
            yield* engine.trustSession({ session: rb.session, hash: trust.hash })
            yield* rb.run("base")
            yield* rb.setIn("base", { flag: "on" })
            const next = yield* settled(rb, yield* rb.state)
            return [next.total, yield* rb.read("main.txt")]
          }),
          AGENTS,
        )
      expect(await reloads("nobody")).toEqual([0, "zero\n"])
      expect(await reloads("agent")).toEqual([1, "plain\n"])
    })
  })

  describe("an agent's change of the repository the block writes into", () => {
    const AGENTS: SettingsChange = { ...ON, agentAccess: true, confirmAgentRuns: false }
    const CLONED = [
      CONFIG,
      form('<Form id="place">', ["- name: where", "  type: string", "  default: a"]),
      '<Cloner id="clone" inputsId={["place"]} />',
      '<RepoWriter id="gen" inputsId={["cfg"]} repository="clone" />',
    ].join("\n\n")

    const movedTo = (where: string) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened()
        yield* rb.run("place")
        yield* rb.run("clone")
        yield* rb.waitFor("clone")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* asAgent(rb.setIn("place", { where }))
        yield* asAgent(engine.confirmValues({ session: rb.session, block: blockId("place") }))
        yield* asAgent(rb.run("clone"))
        yield* rb.waitFor("clone")
        yield* rb.set({ extra: "person" })
        const next = yield* settled(rb, where === "a" ? yield* rb.state : undefined)
        const fs = yield* FileSystem
        const written = (file: string) => fs.exists(`/work/${rb.session}/${where}/${file}`)
        return { rb, next, written }
      })

    it("waits for the person once the agent moved the repository", async () => {
      await withEngine(
        CLONED,
        Effect.gen(function* () {
          const { rb, next, written } = yield* movedTo("b")
          expect([yield* written("main.txt"), yield* written("extra.txt"), yield* rb.runs]).toEqual(
            [false, false, 1],
          )
          expect(rb.listed(next).map(([path]) => path)).toEqual(["extra.txt", "main.txt"])
          expect(next.waits).toBe("agentChange")
          expect((yield* rb.start(next.version))._tag).toBe("Started")
          yield* rb.wait
          expect([yield* written("main.txt"), yield* written("extra.txt")]).toEqual([true, true])
        }),
        AGENTS,
      )
    })

    it("writes the person's next change after the agent cloned the same repository again", async () => {
      await withEngine(
        CLONED,
        Effect.gen(function* () {
          const { rb, written } = yield* movedTo("a")
          expect([yield* written("extra.txt"), yield* rb.runs]).toEqual([true, 2])
        }),
        AGENTS,
      )
    })
  })

  describe("trust lost at a reload, and given again", () => {
    const AGENTS: SettingsChange = { ...ON, agentAccess: true, confirmAgentRuns: false }
    // A change `name` alone makes is hidden until `flag` shows it.
    const HIDDEN = [
      form('<Form id="base">', [
        "- name: name",
        "  type: string",
        "  default: zero",
        "- name: flag",
        "  type: string",
        '  default: ""',
      ]),
      form('<Form id="cfg" inputsId="base">', [
        "- name: main",
        "  type: string",
        "  default: '{{ if .flag }}{{ .name }}{{ else }}plain{{ end }}'",
      ]),
      '<Writer id="gen" inputsId={["cfg"]} />',
    ].join("\n\n")

    const untrusted = (runbook: string) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const fs = yield* FileSystem
        const rb = yield* opened()
        if (runbook === HIDDEN) yield* rb.run("base")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        const lose = Effect.gen(function* () {
          yield* fs.writeFile(RUNBOOK, `${runbook}\n\nMore words.\n`)
          yield* (yield* RunbookReloads).reload(rb.session, "read", "reread")
          const { trust } = yield* engine.getSession({ session: rb.session })
          expect(trust.trusted).toBe(false)
          return engine.trustSession({ session: rb.session, hash: trust.hash })
        })
        return { rb, lose }
      })

    it("keeps an agent's hidden change waiting for the person", async () => {
      await withEngine(
        HIDDEN,
        Effect.gen(function* () {
          const { rb, lose } = yield* untrusted(HIDDEN)
          yield* asAgent(rb.setIn("base", { name: "agent" }))
          const trust = yield* lose
          yield* trust
          yield* rb.rendered()
          const before = yield* rb.state
          yield* rb.setIn("base", { flag: "on" })
          const held = yield* settled(rb, before)
          expect([yield* rb.read("main.txt"), held.waits]).toEqual(["plain\n", "agentChange"])
          expect((yield* rb.start(held.version))._tag).toBe("Started")
          yield* rb.wait
          expect(yield* rb.read("main.txt")).toBe("agent\n")
        }),
        AGENTS,
      )
    })

    it("holds an agent's change made while untrusted until the person accepts it", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const { rb, lose } = yield* untrusted(RUNBOOK_TEXT)
          const trust = yield* lose
          yield* asAgent(rb.set({ main: "agent" }))
          yield* trust
          yield* rb.rendered()
          const before = yield* rb.state
          yield* rb.set({ extra: "person" })
          const held = yield* settled(rb, before)
          expect([yield* rb.read("main.txt"), yield* rb.exists("extra.txt")]).toEqual([
            "one\n",
            false,
          ])
          expect(held.waits).toBe("agentChange")
          expect((yield* rb.start(held.version))._tag).toBe("Started")
          yield* rb.wait
          expect(yield* rb.read("main.txt")).toBe("agent\n")
        }),
        AGENTS,
      )
    })

    it("writes nothing as trust is given for a person's change made while untrusted", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const { rb, lose } = yield* untrusted(RUNBOOK_TEXT)
          const trust = yield* lose
          yield* rb.set({ main: "person" })
          yield* trust
          const next = yield* rb.rendered()
          // Nothing tells when an auto-accept that would be wrong has had its turn.
          yield* Effect.sleep("200 millis")
          yield* rb.confirm
          yield* rb.wait
          expect([yield* rb.read("main.txt"), rb.listed(next).map(([path]) => path)]).toEqual([
            "one\n",
            ["main.txt"],
          ])
          expect(next.waits).toBe("noPersonChange")
        }),
        AGENTS,
      )
    })
  })

  describe("who changed what a sign-in gives", () => {
    const AGENTS: SettingsChange = { ...ON, agentAccess: true, confirmAgentRuns: false }
    const LOGIN = '<GitLogin id="git" form />'
    const DIRECT = [
      LOGIN,
      CONFIG,
      '<EnvWriter id="gen" inputsId={["cfg"]} env={{ V: "{{ .outputs.git.user }}" }} />',
      '<Run id="use" envFrom={["git"]} />',
    ].join("\n\n")
    const THROUGH_FORM = [
      LOGIN,
      CONFIG,
      form('<Form id="mid">', [
        "- name: acct",
        "  type: string",
        '  default: "{{ .outputs.git.user }}"',
      ]),
      '<Writer id="gen" inputsId={["cfg", "mid"]} />',
    ].join("\n\n")

    const account = () => {
      const now = { user: "one", other: "one", signIn: "works" as "works" | "fails" | "hangs" }
      return {
        now,
        providers: {
          git: ({ stateDir }: { readonly stateDir: string }) => ({
            info: {
              methods: [{ name: "token", label: "Token", fields: [] }],
              levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" as const }],
              sources: [],
              requirements: [],
              names: ["GITHUB_TOKEN", "user"],
            },
            targets: () =>
              Effect.succeed([
                { id: "github.com", name: "GitHub" },
                { id: "gitlab.com", name: "GitLab" },
              ]),
            signIn: () => {
              if (now.signIn === "hangs") return Stream.never
              if (now.signIn === "fails")
                return Stream.fail(
                  new CredentialError({ kind: "accessDenied", message: "refused" }),
                )
              return Stream.make({
                _tag: "SignedIn" as const,
                identity: {
                  principal: now.user,
                  kind: "user" as const,
                  method: "token",
                  targets: { host: { id: "github.com", name: "GitHub" } },
                },
              })
            },
            env: Effect.sync(() => ({
              values: [
                {
                  name: "user",
                  value: Redacted.make(
                    blockOfStateDir(stateDir) === "other" ? now.other : now.user,
                  ),
                  sensitive: false,
                  to: ["output" as const],
                  file: false,
                },
                {
                  name: "GITHUB_TOKEN",
                  value: Redacted.make("tok-SECRETSECRET"),
                  sensitive: true,
                  to: ["env" as const],
                  file: false,
                },
              ],
              expiresAt: Option.none(),
            })),
          }),
        },
      }
    }

    const signingIn = {
      _tag: "SignIn",
      method: "token",
      fields: {},
      targets: { host: "github.com" },
    } as const

    const loginOf = (session: SessionId, block = "git") =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const git = { session, block: blockId(block) }
        const until = (tag: string) =>
          eventually(engine.getBlock(git), (view) =>
            JSON.stringify(view).includes(`"_tag":"${tag}"`),
          )
        const act = (action: Parameters<typeof engine.actOnCredential>[0]["action"]) =>
          engine.actOnCredential({ ...git, action })
        const signIn = Effect.andThen(act(signingIn), until("Ready"))
        const signOut = Effect.andThen(act({ _tag: "SignOut" }), until("SignedOut"))
        return { act, until, signIn, signOut, again: Effect.andThen(signOut, signIn) }
      })

    const written = (through: boolean) =>
      Effect.gen(function* () {
        const rb = yield* opened()
        const login = yield* loginOf(rb.session)
        yield* login.until("SignedOut")
        yield* login.signIn
        if (through) yield* rb.run("mid")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        return { rb, login }
      })

    const withLogin = <A, E>(
      runbook: string,
      signedIn: ReturnType<typeof account>,
      program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem | SettingsStore>,
      settings: SettingsChange = AGENTS,
    ) => withEngine(runbook, program, settings, undefined, { providers: signedIn.providers })

    const SHAPES = [
      ["read directly", DIRECT, false, "git.user.txt"],
      ["read through a form", THROUGH_FORM, true, "acct.txt"],
    ] as const

    for (const [shape, text, through, file] of SHAPES)
      for (const [how, confirmAgentRuns] of [
        ["signs in to another account", false],
        ["signs in to another account, with a person's approval,", true],
      ] as const)
        it(`waits for the person once an agent ${how} ${shape}`, async () => {
          const signedIn = account()
          await withLogin(
            text,
            signedIn,
            Effect.gen(function* () {
              const { rb, login } = yield* written(through)
              const before = yield* rb.state
              const byAgent = (action: Parameters<typeof login.act>[0]) =>
                Effect.gen(function* () {
                  const asked = yield* asAgent(login.act(action))
                  expect(asked._tag).toBe(confirmAgentRuns ? "AwaitingApproval" : "Accepted")
                  if (asked._tag === "AwaitingApproval") yield* rb.resolve(asked.approval, true)
                })
              signedIn.now.user = "two"
              yield* byAgent({ _tag: "SignOut" })
              yield* login.until("SignedOut")
              const signedOut = yield* rb.state
              yield* byAgent(signingIn)
              yield* login.until("Ready")
              if (through) yield* rb.run("mid")
              const theirs = yield* rb.rendered(signedOut ?? before)
              expect(theirs.total).toBe(1)
              const waiting = yield* rb.state
              yield* rb.set({ extra: "person" })
              const held = yield* settled(rb, waiting)
              expect([yield* rb.read(file), yield* rb.exists("extra.txt"), yield* rb.runs]).toEqual(
                ["one\n", false, 1],
              )
              expect(rb.listed(held).map(([path]) => path)).toEqual(["extra.txt", file].sort())
              expect(held.waits).toBe("agentChange")
              expect((yield* rb.start(held.version))._tag).toBe("Started")
              yield* rb.wait
              expect(yield* rb.read(file)).toBe("two\n")
            }),
            { ...AGENTS, confirmAgentRuns },
          )
        })

    const unwritten = (rb: Effect.Success<ReturnType<typeof opened>>, file: string) =>
      Effect.gen(function* () {
        // Nothing tells when an auto-accept that would be wrong has had its turn.
        yield* Effect.sleep("200 millis")
        yield* rb.confirm
        yield* rb.wait
        return yield* rb.read(file)
      })

    const writesTheNext = (rb: Effect.Success<ReturnType<typeof opened>>) =>
      Effect.gen(function* () {
        const before = yield* rb.state
        yield* rb.set({ extra: "person" })
        yield* settled(rb, before)
        expect(yield* rb.read("extra.txt")).toBe("person\n")
      })

    it("writes the person's next change after an agent signed out and in to the same account", async () => {
      const signedIn = account()
      await withLogin(
        DIRECT,
        signedIn,
        Effect.gen(function* () {
          const { rb, login } = yield* written(false)
          yield* asAgent(login.again)
          yield* writesTheNext(rb)
          expect(yield* rb.read("git.user.txt")).toBe("one\n")
        }),
      )
    })

    const waitsForAccept = (
      rb: Effect.Success<ReturnType<typeof opened>>,
      file: string,
      was: string,
      becomes: string,
    ) =>
      Effect.gen(function* () {
        const before = yield* rb.state
        yield* rb.set({ extra: "person" })
        const held = yield* settled(rb, before)
        expect([yield* rb.read(file), yield* rb.exists("extra.txt")]).toEqual([was, false])
        expect(held.waits).toBe("agentChange")
        expect((yield* rb.start(held.version))._tag).toBe("Started")
        yield* rb.wait
        expect(yield* rb.read(file)).toBe(becomes)
      })

    it("waits with what the person's own sign-in changed, after an agent's sign-in that changed nothing", async () => {
      const signedIn = account()
      await withLogin(
        DIRECT,
        signedIn,
        Effect.gen(function* () {
          const { rb, login } = yield* written(false)
          yield* asAgent(login.again)
          yield* login.signOut
          const signedOut = yield* rb.state
          signedIn.now.user = "two"
          yield* login.signIn
          yield* rb.rendered(signedOut)
          yield* waitsForAccept(rb, "git.user.txt", "one\n", "two\n")
        }),
      )
    })

    it.each(CHOICES)(
      "writes what the person's switch of account changed with their next change, where no agent asked for anything, and by the choice (%s) a file the person edited",
      async (choice) => {
        const signedIn = account()
        await withLogin(
          THROUGH_FORM,
          signedIn,
          Effect.gen(function* () {
            const { rb, login } = yield* written(true)
            yield* rb.write("main.txt", "mine\n")
            const before = yield* rb.state
            signedIn.now.user = "two"
            expect((yield* login.act({ _tag: "Switch", level: "host" }))._tag).toBe("Accepted")
            yield* login.until("Switching")
            yield* login.signIn
            yield* rb.run("mid")
            yield* rb.rendered(before)
            expect(yield* unwritten(rb, "acct.txt")).toBe("one\n")
            expect((yield* rb.rendered()).waits).toBe("noPersonChange")
            yield* writesTheNext(rb)
            const next = yield* rb.rendered()
            expect([
              yield* rb.read("acct.txt"),
              yield* rb.read("main.txt"),
              yield* rb.runs,
            ]).toEqual(["two\n", choice === "template" ? "one\n" : "mine\n", 2])
            expect([
              next.files.map(({ path, state }) => [path, state]),
              next.kept,
              next.held,
            ]).toEqual(
              choice === "template"
                ? [[], undefined, undefined]
                : choice === "mine"
                  ? [[["main.txt", "kept"]], 1, undefined]
                  : [[["main.txt", "held"]], undefined, 1],
            )
          }),
          { ...AGENTS, editedFiles: choice },
        )
      },
    )

    for (const [how, asks] of [
      ["asks for a step that is refused", "refused"],
      ["resets a block", "reset"],
      ["cancels a block", "cancel"],
      ["sets a value as it already is", "set"],
      ["confirms a form", "confirm"],
    ] as const)
      it(`waits with what the person's switch of account changed once an agent ${how}`, async () => {
        const signedIn = account()
        await withLogin(
          DIRECT,
          signedIn,
          Effect.gen(function* () {
            const engine = yield* Engine
            const { rb, login } = yield* written(false)
            const use = { session: rb.session, block: blockId("use") }
            if (asks === "refused")
              expect(
                (yield* asAgent(login.act({ _tag: "ChooseTarget", level: "host", id: "x" })))._tag,
              ).not.toBe("Accepted")
            else if (asks === "reset") yield* asAgent(engine.resetBlock(use))
            else if (asks === "set") yield* asAgent(rb.set({ main: "one" }))
            else if (asks === "confirm") yield* asAgent(rb.confirm)
            else yield* asAgent(engine.cancelBlock(use))
            const before = yield* rb.state
            signedIn.now.user = "two"
            yield* login.again
            yield* rb.rendered(before)
            yield* waitsForAccept(rb, "git.user.txt", "one\n", "two\n")
          }),
        )
      })

    it("waits for the person once an agent cancels a switch of account that ends at another one", async () => {
      const signedIn = account()
      await withLogin(
        DIRECT,
        signedIn,
        Effect.gen(function* () {
          const { rb, login } = yield* written(false)
          yield* login.act({ _tag: "Switch", level: "host" })
          yield* login.until("Switching")
          const before = yield* rb.state
          signedIn.now.user = "two"
          yield* asAgent(login.act({ _tag: "Cancel" }))
          yield* login.until("Ready")
          yield* rb.rendered(before)
          yield* waitsForAccept(rb, "git.user.txt", "one\n", "two\n")
        }),
      )
    })

    const cloudAccounts = () => {
      const now = {
        token: "one",
        asksAccount: false,
        levelReaches: false,
        listing: undefined as
          | { readonly reached: Deferred.Deferred<void>; readonly open: Deferred.Deferred<void> }
          | undefined,
      }
      const cloud = (config: { readonly settings: Readonly<Record<string, unknown>> }) => {
        let current = "111"
        let pinned: string | undefined
        const identity = (chosen = true) => ({
          principal: "octocat",
          kind: "user" as const,
          method: "token",
          targets: chosen ? { account: { id: current, name: current } } : {},
        })
        return {
          info: {
            methods: [{ name: "token", label: "Token", fields: [] }],
            levels: [
              {
                name: "account",
                label: "Account",
                chosen: "afterSignIn" as const,
                ...(now.levelReaches ? { reach: true as const } : {}),
              },
            ],
            sources: [],
            requirements: [],
            names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "token"],
          },
          detect: (
            _sources: unknown,
            { pins }: { readonly pins: Readonly<Record<string, string>> },
          ) =>
            Effect.sync(() => {
              pinned = pins["account"]
              current = pinned ?? current
              return Option.some({ identity: identity(), source: "token" })
            }),
          signIn: () =>
            Stream.make({ _tag: "SignedIn" as const, identity: identity(!now.asksAccount) }),
          targets: () =>
            Effect.gen(function* () {
              const held = now.listing
              if (held !== undefined) {
                yield* Deferred.succeed(held.reached, undefined)
                yield* Deferred.await(held.open)
              }
              return [
                { id: "111", name: "111" },
                { id: "222", name: "222" },
              ]
            }),
          select: (target: Readonly<Record<string, string | null>>) =>
            Effect.gen(function* () {
              if (pinned !== undefined && target["account"] !== pinned)
                return yield* new CredentialError({ kind: "pinMismatch", message: "pinned" })
              current = String(target["account"])
              return identity()
            }),
          env: Effect.sync(() => {
            const region = config.settings["defaultRegion"]
            return {
              values: [
                [
                  "account",
                  region === undefined ? current : `${current}/${String(region as string)}`,
                ],
                ["token", now.token],
              ].map(([name = "", value = ""]) => ({
                name,
                value: Redacted.make(value),
                sensitive: false,
                to: ["output" as const],
                file: false,
              })),
              expiresAt: Option.none(),
            }
          }),
        }
      }
      return { now, providers: { cloud } }
    }

    const cloudOf = (session: SessionId) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const cloud = { session, block: blockId("cloud") }
        const shows = (text: string) =>
          eventually(engine.getBlock(cloud), (view) => JSON.stringify(view).includes(text))
        const until = (tag: string) => shows(`"_tag":"${tag}"`)
        const moved = Effect.andThen(shows('"name":"222"'), until("Ready"))
        const act = (action: Parameters<typeof engine.actOnCredential>[0]["action"]) =>
          engine.actOnCredential({ ...cloud, action })
        const signIn = Effect.andThen(
          act({ _tag: "SignIn", method: "token", fields: {} }),
          until("Ready"),
        )
        return { act, until, signIn, moved }
      })

    const withCloud = <A, E>(
      runbook: ReadonlyArray<string>,
      signedIn: ReturnType<typeof cloudAccounts>,
      program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem | SettingsStore>,
    ) =>
      withEngine(runbook.join("\n\n"), program, AGENTS, undefined, {
        providers: signedIn.providers as never,
      })

    const writtenFromCloud = Effect.gen(function* () {
      const rb = yield* opened()
      const cloud = yield* cloudOf(rb.session)
      yield* cloud.until("SignedOut")
      yield* cloud.signIn
      yield* rb.start()
      yield* rb.wait
      yield* rb.rendered()
      return { rb, cloud }
    })

    const CLOUD =
      '<CloudLogin id="cloud" detect={false} levels={{ account: { offersChange: true } }} />'
    const reader = (output: string) =>
      `<EnvWriter id="gen" inputsId={["cfg"]} env={{ V: "{{ .outputs.cloud.${output} }}" }} />`
    const USE = '<Run id="use" envFrom={["cloud"]} />'
    const toAccount = { _tag: "ChooseTarget", level: "account", id: "222" } as const

    const refresh = (rb: Effect.Success<ReturnType<typeof opened>>) =>
      Effect.andThen(rb.run("use"), rb.waitFor("use"))

    it("waits for the person once an agent changes a value a sign-in's props read", async () => {
      await withCloud(
        [
          CONFIG,
          form('<Form id="place">', ["- name: region", "  type: string", "  default: r1"]),
          '<CloudLogin id="cloud" detect={false} inputsId={["place"]} region="{{ .inputs.region }}" />',
          reader("account"),
        ],
        cloudAccounts(),
        Effect.gen(function* () {
          const rb = yield* opened()
          const cloud = yield* cloudOf(rb.session)
          yield* rb.run("place")
          yield* cloud.until("SignedOut")
          yield* cloud.signIn
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const before = yield* rb.state
          yield* asAgent(rb.setIn("place", { region: "r2" }))
          yield* asAgent(rb.run("place"))
          yield* rb.rendered(before)
          yield* waitsForAccept(rb, "cloud.account.txt", "111/r1\n", "111/r2\n")
        }),
      )
    })

    it("waits for the person once an agent runs again the block whose output a sign-in's props read", async () => {
      given = "111"
      await withCloud(
        [
          '<Give id="up" />',
          '<CloudLogin id="cloud" account="{{ .outputs.up.v }}" />',
          CONFIG,
          reader("account"),
        ],
        cloudAccounts(),
        Effect.gen(function* () {
          const rb = yield* opened()
          const cloud = yield* cloudOf(rb.session)
          yield* rb.run("up")
          yield* rb.waitFor("up")
          yield* cloud.until("Ready")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const before = yield* rb.state
          given = "222"
          yield* asAgent(rb.run("up"))
          yield* cloud.moved
          yield* rb.rendered(before)
          yield* waitsForAccept(rb, "cloud.account.txt", "111\n", "222\n")
        }),
      )
    })

    it("waits for the person once an agent signs in the block whose output another sign-in's props read", async () => {
      const git = account()
      git.now.user = "111"
      const signedIn = cloudAccounts()
      await withEngine(
        [
          LOGIN,
          '<CloudLogin id="cloud" account="{{ .outputs.git.user }}" />',
          CONFIG,
          reader("account"),
        ].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened()
          const login = yield* loginOf(rb.session)
          const cloud = yield* cloudOf(rb.session)
          yield* login.until("SignedOut")
          yield* login.signIn
          yield* cloud.until("Ready")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const before = yield* rb.state
          git.now.user = "222"
          yield* login.signOut
          yield* asAgent(login.signIn)
          yield* cloud.moved
          yield* rb.rendered(before)
          yield* waitsForAccept(rb, "cloud.account.txt", "111\n", "222\n")
        }),
        AGENTS,
        undefined,
        { providers: { ...git.providers, ...signedIn.providers } as never },
      )
    })

    it("waits for the person once an agent chooses the account after signing in", async () => {
      const signedIn = cloudAccounts()
      await withCloud(
        [CLOUD, CONFIG, reader("account")],
        signedIn,
        Effect.gen(function* () {
          const { rb, cloud } = yield* writtenFromCloud
          const before = yield* rb.state
          signedIn.now.asksAccount = true
          yield* cloud.act({ _tag: "SignOut" })
          yield* cloud.until("SignedOut")
          yield* cloud.act({ _tag: "SignIn", method: "token", fields: {} })
          yield* cloud.until("ChoosingTarget")
          expect((yield* asAgent(cloud.act(toAccount)))._tag).toBe("Accepted")
          yield* cloud.until("Ready")
          yield* rb.rendered(before)
          yield* waitsForAccept(rb, "cloud.account.txt", "111\n", "222\n")
        }),
      )
    })

    for (const meanwhile of ["a role's row moves", "the person presses Check again"] as const)
      it(`waits for the person once ${meanwhile} while an agent's change of account lists`, async () => {
        const signedIn = cloudAccounts()
        const reaches = meanwhile === "a role's row moves"
        signedIn.now.levelReaches = reaches
        await withCloud(
          [
            CONFIG,
            form('<Form id="ids">', ["- name: tenant", "  type: string", "  default: t1"]),
            reaches
              ? '<ReachLogin id="cloud" detect={false} levels={{ account: { offersChange: true } }} inputsId={["ids"]} tenants={[{ role: "r", id: "{{ .inputs.tenant }}" }]} />'
              : CLOUD,
            reader("account"),
          ],
          signedIn,
          Effect.gen(function* () {
            const rb = yield* opened()
            const cloud = yield* cloudOf(rb.session)
            yield* rb.run("ids")
            yield* cloud.until("SignedOut")
            yield* cloud.signIn
            yield* rb.start()
            yield* rb.wait
            yield* rb.rendered()
            const before = yield* rb.state
            const listing = {
              reached: yield* Deferred.make<void>(),
              open: yield* Deferred.make<void>(),
            }
            signedIn.now.listing = listing
            const theirs = yield* Effect.forkChild(asAgent(cloud.act(toAccount)))
            yield* Deferred.await(listing.reached)
            signedIn.now.listing = undefined
            if (reaches) {
              yield* rb.setIn("ids", { tenant: "t2" })
              yield* rb.run("ids")
            } else expect((yield* cloud.act({ _tag: "CheckAgain" }))._tag).toBe("Accepted")
            yield* Deferred.succeed(listing.open, undefined)
            expect((yield* Fiber.join(theirs))._tag).toBe("Accepted")
            yield* rb.rendered(before)
            yield* waitsForAccept(rb, "cloud.account.txt", "111\n", "222\n")
          }),
        )
      })

    for (const [whose, personToo] of [
      ["an agent's Check again", false],
      ["an agent's Check again and then the person's", true],
    ] as const)
      it(`waits for the person with a refresh after ${whose}`, async () => {
        const signedIn = cloudAccounts()
        await withCloud(
          [CLOUD, CONFIG, reader("token"), USE],
          signedIn,
          Effect.gen(function* () {
            const { rb, cloud } = yield* writtenFromCloud
            yield* asAgent(cloud.act({ _tag: "CheckAgain" }))
            yield* cloud.until("Ready")
            if (personToo) yield* cloud.act({ _tag: "CheckAgain" })
            yield* cloud.until("Ready")
            const before = yield* rb.state
            signedIn.now.token = "two"
            yield* refresh(rb)
            yield* rb.rendered(before)
            yield* waitsForAccept(rb, "cloud.token.txt", "one\n", "two\n")
          }),
        )
      })

    for (const change of [
      "a refresh",
      "a switch of account",
      "a refresh after Check again",
    ] as const)
      it(`writes what ${change} gave with the person's next change, where no agent asked for anything`, async () => {
        const signedIn = cloudAccounts()
        const switched = change === "a switch of account"
        const file = switched ? "cloud.account.txt" : "cloud.token.txt"
        await withCloud(
          [CLOUD, CONFIG, reader(switched ? "account" : "token"), USE],
          signedIn,
          Effect.gen(function* () {
            const { rb, cloud } = yield* writtenFromCloud
            if (change === "a refresh after Check again") {
              yield* cloud.act({ _tag: "CheckAgain" })
              yield* cloud.until("Ready")
            }
            const before = yield* rb.state
            if (switched) yield* cloud.act(toAccount)
            else {
              signedIn.now.token = "two"
              yield* refresh(rb)
            }
            yield* rb.rendered(before)
            expect(yield* unwritten(rb, file)).toBe(switched ? "111\n" : "one\n")
            expect((yield* rb.rendered()).waits).toBe("noPersonChange")
            yield* writesTheNext(rb)
            expect(yield* rb.read(file)).toBe(switched ? "222\n" : "two\n")
          }),
        )
      })

    const ACCT = (value: string) => [
      form('<Form id="mid">', ["- name: acct", "  type: string", `  default: '${value}'`]),
      '<Writer id="gen" inputsId={["cfg", "mid"]} />',
    ]

    for (const [shape, readers, through] of [
      ["read directly", [reader("account")], false],
      ["read through a form", ACCT("{{ .outputs.cloud.account }}"), true],
    ] as const)
      it(`writes the person's next change after a refresh of an output nothing reads, beside one ${shape}, once an agent asked for a step`, async () => {
        const signedIn = cloudAccounts()
        await withCloud(
          [CLOUD, CONFIG, ...readers, USE],
          signedIn,
          Effect.gen(function* () {
            const rb = yield* opened()
            const cloud = yield* cloudOf(rb.session)
            yield* cloud.until("SignedOut")
            yield* cloud.signIn
            if (through) yield* rb.run("mid")
            yield* rb.start()
            yield* rb.wait
            yield* rb.rendered()
            yield* asAgent(cloud.act({ _tag: "CheckAgain" }))
            yield* cloud.until("Ready")
            signedIn.now.token = "two"
            yield* refresh(rb)
            yield* writesTheNext(rb)
          }),
        )
      })

    it("waits for the person once a refresh changed, after an agent's step, an output named in a branch a template doesn't take", async () => {
      const signedIn = cloudAccounts()
      await withCloud(
        [
          CLOUD,
          CONFIG,
          ...ACCT('{{ if eq "a" "b" }}{{ .outputs.cloud.token }}{{ else }}plain{{ end }}'),
          USE,
        ],
        signedIn,
        Effect.gen(function* () {
          const rb = yield* opened()
          const cloud = yield* cloudOf(rb.session)
          yield* cloud.until("SignedOut")
          yield* cloud.signIn
          yield* rb.run("mid")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* asAgent(cloud.act({ _tag: "CheckAgain" }))
          yield* cloud.until("Ready")
          signedIn.now.token = "two"
          yield* refresh(rb)
          const before = yield* rb.state
          yield* rb.set({ extra: "person" })
          const held = yield* settled(rb, before)
          expect([yield* rb.exists("extra.txt"), held.waits]).toEqual([false, "agentChange"])
        }),
      )
    })

    it("waits for the person once they make the block read an output an agent changed while nothing read it", async () => {
      const signedIn = cloudAccounts()
      await withCloud(
        [CLOUD, CONFIG, ...ACCT("{{ .outputs.cloud.account }}"), USE],
        signedIn,
        Effect.gen(function* () {
          const rb = yield* opened()
          const cloud = yield* cloudOf(rb.session)
          yield* cloud.until("SignedOut")
          yield* cloud.signIn
          yield* rb.run("mid")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          signedIn.now.token = "two"
          yield* asAgent(refresh(rb))
          yield* rb.setIn("mid", { acct: "{{ .outputs.cloud.token }}" })
          const before = yield* rb.state
          yield* rb.run("mid")
          yield* rb.rendered(before)
          expect(yield* unwritten(rb, "acct.txt")).toBe("111\n")
          yield* waitsForAccept(rb, "acct.txt", "111\n", "two\n")
        }),
      )
    })

    for (const [when, beforeFirstRun] of [
      ["before the block's first run", true],
      ["before the person runs the block again", false],
    ] as const)
      it(`waits for the person once they make the block read an output an agent changed, while nothing read it, ${when}`, async () => {
        const signedIn = cloudAccounts()
        await withCloud(
          [CLOUD, CONFIG, ...ACCT("{{ .outputs.cloud.account }}"), USE],
          signedIn,
          Effect.gen(function* () {
            const rb = yield* opened()
            const cloud = yield* cloudOf(rb.session)
            yield* cloud.until("SignedOut")
            yield* cloud.signIn
            yield* rb.run("mid")
            const agentChanges = Effect.suspend(() => {
              signedIn.now.token = "two"
              return asAgent(refresh(rb))
            })
            const personRuns = Effect.gen(function* () {
              yield* rb.start()
              yield* rb.wait
              yield* rb.rendered()
            })
            if (beforeFirstRun) yield* agentChanges
            yield* personRuns
            if (!beforeFirstRun) {
              yield* agentChanges
              yield* personRuns
            }
            yield* rb.setIn("mid", { acct: "{{ .outputs.cloud.token }}" })
            const before = yield* rb.state
            yield* rb.run("mid")
            yield* rb.rendered(before)
            expect(yield* unwritten(rb, "acct.txt")).toBe("111\n")
            yield* waitsForAccept(rb, "acct.txt", "111\n", "two\n")
          }),
        )
      })

    it("waits for the person once they make the block read a sign-in that nothing had read, after an agent changed its account", async () => {
      await withCloud(
        [CLOUD, CONFIG, ...ACCT("plain"), USE],
        cloudAccounts(),
        Effect.gen(function* () {
          const rb = yield* opened()
          const cloud = yield* cloudOf(rb.session)
          yield* cloud.until("SignedOut")
          yield* cloud.signIn
          yield* rb.run("mid")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* asAgent(cloud.act(toAccount))
          yield* cloud.moved
          yield* rb.setIn("mid", { acct: "{{ .outputs.cloud.account }}" })
          const before = yield* rb.state
          yield* rb.run("mid")
          yield* rb.rendered(before)
          expect(yield* unwritten(rb, "acct.txt")).toBe("plain\n")
          yield* waitsForAccept(rb, "acct.txt", "plain\n", "222\n")
        }),
      )
    })

    // Each render gives another stamp.txt, so whoever a sign-in is credited to shows as a write.
    const STAMPED = DIRECT.replace("env={{", "stamp={true} env={{")

    const writesNothingAt = (
      rb: Effect.Success<ReturnType<typeof opened>>,
      signIn: Effect.Effect<unknown, unknown, Engine | RunbookReloads | Caller>,
      signedOut: NextFilesState | undefined,
    ) =>
      Effect.gen(function* () {
        const before = [yield* rb.read("stamp.txt"), yield* rb.runs]
        yield* signIn
        const next = yield* rb.rendered(signedOut)
        // Nothing tells when an auto-accept that would be wrong has had its turn.
        yield* Effect.sleep("200 millis")
        yield* rb.confirm
        yield* rb.wait
        expect([yield* rb.read("stamp.txt"), yield* rb.runs]).toEqual(before)
        expect(rb.listed(next).map(([path]) => path)).toEqual(["stamp.txt"])
        expect(next.waits).toBe("noPersonChange")
      })

    for (const by of ["person", "agent"] as const)
      it(`credits nobody when the ${by} signs in again with the same outputs after a reload`, async () => {
        const signedIn = account()
        await withLogin(
          STAMPED,
          signedIn,
          Effect.gen(function* () {
            const engine = yield* Engine
            const { rb, login } = yield* written(false)
            yield* rb.reload(
              `${STAMPED.replace("- name: extra", '- name: more\n  type: string\n  default: ""\n- name: extra')}\n`,
            )
            const { trust } = yield* engine.getSession({ session: rb.session })
            yield* engine.trustSession({ session: rb.session, hash: trust.hash })
            yield* login.until("Ready")
            yield* by === "agent" ? asAgent(login.signOut) : login.signOut
            const signedOut = yield* rb.state
            yield* writesNothingAt(
              rb,
              by === "agent" ? asAgent(login.signIn) : login.signIn,
              signedOut,
            )
            yield* rb.run("cfg")
            yield* writesTheNext(rb)
          }),
        )
      })

    it("credits nobody when the person signs in again in a session restored signed out", async () => {
      const signedIn = account()
      await withLogin(
        STAMPED,
        signedIn,
        Effect.gen(function* () {
          const { rb, login } = yield* written(false)
          yield* login.signOut
          yield* rb.close
          const restored = yield* opened(false)
          yield* restored.trust
          const loginNow = yield* loginOf(restored.session)
          yield* loginNow.until("SignedOut")
          yield* writesNothingAt(restored, loginNow.signIn, yield* restored.state)
        }),
      )
    })

    for (const [how, signIn, cancels] of [
      ["fails", "fails", false],
      ["is cancelled", "hangs", true],
    ] as const)
      it(`writes the person's next change after an agent's sign-in that ${how}`, async () => {
        const signedIn = account()
        await withLogin(
          DIRECT,
          signedIn,
          Effect.gen(function* () {
            const { rb, login } = yield* written(false)
            yield* login.signOut
            signedIn.now.signIn = signIn
            yield* asAgent(login.act(signingIn))
            if (cancels) {
              yield* login.until("SigningIn")
              yield* asAgent(login.act({ _tag: "Cancel" }))
            }
            yield* login.until("SignedOut")
            signedIn.now.signIn = "works"
            yield* login.signIn
            yield* writesTheNext(rb)
          }),
        )
      })

    it("writes the person's next change after an agent cancelled a switch of account", async () => {
      const signedIn = account()
      await withLogin(
        DIRECT,
        signedIn,
        Effect.gen(function* () {
          const { rb, login } = yield* written(false)
          yield* asAgent(login.act({ _tag: "Switch", level: "host" }))
          yield* login.until("Switching")
          yield* asAgent(login.act({ _tag: "Cancel" }))
          yield* login.until("Ready")
          yield* writesTheNext(rb)
        }),
      )
    })

    it("waits for the person with a refresh after an agent's sign-in, though the person has run the block since", async () => {
      const signedIn = account()
      await withLogin(
        DIRECT,
        signedIn,
        Effect.gen(function* () {
          const { rb, login } = yield* written(false)
          const before = yield* rb.state
          signedIn.now.user = "two"
          yield* asAgent(login.again)
          const theirs = yield* rb.rendered(before)
          yield* rb.start(theirs.version)
          yield* rb.wait
          yield* rb.rendered()
          signedIn.now.user = "three"
          const ran = yield* rb.state
          yield* rb.run("use")
          yield* rb.waitFor("use")
          yield* rb.rendered(ran)
          yield* waitsForAccept(rb, "git.user.txt", "two\n", "three\n")
        }),
      )
    })
  })

  describe("whose change a block's files wait for, when no value it reads showed the change", () => {
    it("writes nothing into a repository the person moved, until they change a value the block reads", async () => {
      await withEngine(
        [
          CONFIG,
          form('<Form id="place">', ["- name: where", "  type: string", "  default: a"]),
          '<Cloner id="clone" inputsId={["place"]} />',
          '<RepoWriter id="gen" inputsId={["cfg"]} repository="clone" />',
        ].join("\n\n"),
        Effect.gen(function* () {
          const fs = yield* FileSystem
          const rb = yield* opened()
          const cloned = Effect.andThen(rb.run("clone"), rb.waitFor("clone"))
          yield* rb.run("place")
          yield* cloned
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const before = yield* rb.state
          yield* rb.setIn("place", { where: "b" })
          yield* cloned
          const moved = yield* rb.rendered(before)
          // Nothing tells when an auto-accept that would be wrong has had its turn.
          yield* Effect.sleep("200 millis")
          yield* rb.confirm
          yield* rb.wait
          const written = fs.exists(`/work/${rb.session}/b/main.txt`)
          expect([yield* written, yield* rb.runs]).toEqual([false, 1])
          expect(rb.listed(moved).map(([path]) => path)).toEqual(["main.txt"])
          expect(moved.waits).toBe("noPersonChange")
          yield* rb.set({ extra: "person" })
          yield* settled(rb, yield* rb.state)
          expect([yield* written, yield* rb.runs]).toEqual([true, 2])
        }),
        ON,
      )
    })

    it("waits for the person once an agent changed one part of a field's template", async () => {
      given = "same"
      await withEngine(
        [
          '<Give id="up" />',
          form('<Form id="base">', [
            "- name: dep",
            "  type: string",
            '  default: "{{ .outputs.up.v }}-dep"',
            "- name: flag",
            "  type: string",
            '  default: ""',
          ]),
          form('<Form id="cfg" inputsId="base">', [
            "- name: main",
            "  type: string",
            "  default: '{{ if .flag }}{{ .dep }}{{ else }}plain{{ end }}'",
          ]),
          '<Writer id="gen" inputsId={["cfg"]} />',
        ].join("\n\n"),
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened()
          yield* rb.run("up")
          yield* rb.waitFor("up")
          const enterPart = (value: string) =>
            engine.setValues({
              session: rb.session,
              block: blockId("base"),
              values: {},
              parts: { dep: [{ key: "outputs.up.v", value }] },
            })
          yield* enterPart("person")
          yield* rb.run("base")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          expect((yield* asAgent(enterPart("agent"))).rejected).toEqual({})
          yield* rb.setIn("base", { flag: "on" })
          const held = yield* settled(rb, yield* rb.state)
          expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual(["plain\n", 1])
          expect(held.waits).toBe("agentChange")
          expect(rb.listed(held)).toEqual([
            ["main.txt", "modified", ["deletion plain", "addition agent-dep"]],
          ])
        }),
        { ...ON, agentAccess: true, confirmAgentRuns: false },
      )
    })
  })

  it("writes nothing while it is off, nor in instruction mode, though a render that started before either ends", async () => {
    for (const change of [{ autoAccept: false }, { instructionMode: true }]) {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const shown = yield* rb.state
          const gate = yield* Deferred.make<void>()
          renderGate = gate
          yield* rb.set({ main: "two" })
          yield* settings.change(change)
          renderGate = undefined
          yield* Deferred.succeed(gate, undefined)
          const next = yield* settled(rb, shown)
          expect([yield* rb.read("main.txt"), next.total, yield* rb.runs]).toEqual(["one\n", 1, 1])
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              renderGate = undefined
            }),
          ),
        ),
        ON,
      )
    }
  })

  it("writes nothing after a reset, until the block runs again", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.reset
        yield* rb.set({ main: "two" })
        const next = yield* settled(rb)
        expect([yield* rb.read("main.txt"), next.total, yield* rb.runs]).toEqual(["one\n", 1, 1])
      }),
      ON,
    )
  })

  it("writes nothing as a session is opened again and trusted, though it shows files to accept, and writes them with the person's next change", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        yield* rb.rendered(yield* rb.state)
        yield* rb.write("extra.txt", "theirs\n")
      }),
      {},
      machine,
    )
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        const next = yield* settled(rb)
        yield* Effect.sleep("300 millis")
        expect([yield* rb.read("main.txt"), next.total, yield* rb.runs]).toEqual(["one\n", 1, 0])
        yield* rb.set({ extra: "e" })
        const after = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual([
          "two\n",
          "theirs\n",
        ])
        expect(rb.listed(after)).toEqual([
          ["extra.txt", "modified", ["deletion theirs", "addition e"]],
        ])
        expect(after.files[0]?.edited).toBe("wasThere")
      }),
      ON,
      machine,
    )
  })

  it("remembers, in a session opened again, the files the block wrote and the one a person changed", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "mine\n")
        yield* rb.set({ main: "two", extra: "f" })
        yield* settled(rb, yield* rb.state)
        expect(yield* rb.read("extra.txt")).toBe("f\n")
      }),
      ON,
      machine,
    )
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        const next = yield* settled(rb)
        expect(rb.listed(next)).toEqual([
          ["main.txt", "modified", ["deletion mine", "addition two"]],
        ])
        expect(next.edited).toBe(1)
        yield* rb.set({ extra: "g" })
        yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual(["mine\n", "g\n"])
      }),
      ON,
      machine,
    )
  })

  it("reads the output folder again before it writes, and holds a file a person changed after the render read it", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    let editAfterRead: string | undefined
    const files: FileSystemShape = {
      ...machine.files,
      readFileRange: (at, start, end) =>
        at !== editAfterRead
          ? machine.files.readFileRange(at, start, end)
          : Stream.ensuring(
              machine.files.readFileRange(at, start, end),
              Effect.suspend(() => {
                editAfterRead = undefined
                return Effect.orDie(machine.files.writeFile(at, "mine\n"))
              }),
            ),
    }
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        editAfterRead = `${rb.output}/main.txt`
        yield* rb.set({ main: "two", extra: "more" })
        const held = yield* settled(rb, yield* rb.state)
        expect(editAfterRead).toBeUndefined()
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt"), yield* rb.runs]).toEqual([
          "mine\n",
          "more\n",
          2,
        ])
        expect(rb.listed(held)).toEqual([
          ["main.txt", "modified", ["deletion mine", "addition two"]],
        ])
      }),
      ON,
      { ...machine, files },
    )
  })

  it("starts a run only when a file besides those it holds would change, one it removes among them", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "mine\n")
        yield* rb.set({ main: "two" })
        const held = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.runs]).toEqual(["mine\n", 1])
        expect([held.edited, held.total]).toEqual([1, 1])
        yield* rb.set({ extra: "" })
        const removed = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.exists("extra.txt"), yield* rb.runs]).toEqual(
          ["mine\n", false, 2],
        )
        expect(rb.listed(removed)).toEqual([
          ["main.txt", "modified", ["deletion mine", "addition two"]],
        ])
      }),
      ON,
    )
  })

  it("writes nothing after a failed run", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        failNextRender = "It broke."
        yield* rb.start()
        const failed = yield* rb.wait
        yield* rb.set({ main: "two" })
        const next = yield* settled(rb, yield* rb.state)
        expect(failed.status._tag).toBe("Failed")
        expect([yield* rb.read("main.txt"), next.total, yield* rb.runs]).toEqual(["one\n", 1, 2])
      }),
      ON,
    )
  })

  it("withdraws an agent's waiting approval of the block's run at the person's change, before the render it then writes", async () => {
    await withEngine(
      UPSTREAM_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.enter("a")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* asAgent(rb.confirm)
        const asked = yield* asAgent(rb.start())
        if (asked._tag !== "AwaitingApproval")
          throw new Error(`Expected an approval: ${asked._tag}`)
        const shown = yield* rb.state
        const gate = yield* Deferred.make<void>()
        renderGate = gate
        yield* rb.enter("b")
        expect([yield* rb.state, yield* rb.approval, yield* rb.resolved]).toEqual([
          { _tag: "Rendering" },
          undefined,
          [[asked.approval, false]],
        ])
        renderGate = undefined
        yield* Deferred.succeed(gate, undefined)
        yield* settled(rb, shown)
        expect([yield* rb.read("up.v.txt"), yield* rb.runs]).toEqual(["b\n", 2])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            renderGate = undefined
          }),
        ),
      ),
      { ...ON, agentAccess: true, confirmAgentRuns: true },
    )
  })

  it("writes nothing while the block is hidden, nor once a render that started while it showed ends", async () => {
    await withEngine(
      WHEN_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.run("pick")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        const gate = yield* Deferred.make<void>()
        renderGate = gate
        const gated = gatedInto.length
        yield* rb.set({ main: "two" })
        expect(yield* rb.state).toEqual({ _tag: "Rendering" })
        const into = yield* eventually(
          Effect.sync(() => gatedInto[gated]),
          (folder) => folder !== undefined,
        )
        yield* rb.setIn("pick", { show: "hidden" })
        renderGate = undefined
        yield* Deferred.succeed(gate, undefined)
        yield* eventually(rb.folderExists(into ?? ""), (kept) => !kept)
        const renders = rendersInto.length
        yield* rb.set({ extra: "more" })
        yield* rb.confirm
        yield* rb.wait
        expect([
          yield* rb.read("main.txt"),
          yield* rb.exists("extra.txt"),
          yield* rb.runs,
          yield* rb.state,
          rendersInto.length - renders,
        ]).toEqual(["one\n", false, 1, undefined, 0])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            renderGate = undefined
          }),
        ),
      ),
      ON,
    )
  })

  it("writes the change a person's run of a block it reads the outputs of makes", async () => {
    emitted = 0
    await withEngine(
      UPSTREAM_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.run("up")
        yield* rb.waitFor("up")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        expect(yield* rb.read("up.v.txt")).toBe("1\n")
        yield* rb.run("up")
        yield* rb.waitFor("up")
        const next = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("up.v.txt"), next.total, yield* rb.runs]).toEqual(["2\n", 0, 2])
      }),
      ON,
    )
  })

  it("writes nothing for an agent's run of a block it reads the outputs of, one the person approved too", async () => {
    for (const confirmAgentRuns of [false, true]) {
      emitted = 0
      await withEngine(
        UPSTREAM_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.run("up")
          yield* rb.waitFor("up")
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          const asked = yield* asAgent(rb.run("up"))
          if (asked._tag === "AwaitingApproval") yield* rb.resolve(asked.approval, true)
          expect(asked._tag).toBe(confirmAgentRuns ? "AwaitingApproval" : "Started")
          yield* rb.waitFor("up")
          const next = yield* settled(rb, yield* rb.state)
          expect([yield* rb.read("up.v.txt"), yield* rb.runs]).toEqual(["1\n", 1])
          expect(rb.listed(next)).toEqual([["up.v.txt", "modified", ["deletion 1", "addition 2"]]])
        }),
        { ...ON, agentAccess: true, confirmAgentRuns },
      )
    }
  })

  it("writes what the person's Submit gives the block, an agent's values among it, and nothing an agent's Submit gives it", async () => {
    for (const submitter of ["person", "agent"] as const) {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened(false)
          yield* rb.trust
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* asAgent(rb.set({ main: "agent" }))
          yield* asAgent(rb.confirm)
          const submit = rb.run("cfg")
          yield* submitter === "agent" ? asAgent(submit) : submit
          const next = yield* settled(rb, yield* rb.state)
          expect([yield* rb.read("main.txt"), next.total, yield* rb.runs]).toEqual(
            submitter === "agent" ? ["one\n", 1, 1] : ["agent\n", 0, 2],
          )
        }),
        { ...ON, agentAccess: true, confirmAgentRuns: false },
      )
    }
  })

  it("writes nothing for a change no one made, as a reload that gives a form a new field", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.reload(WITH_FIELD)
        const next = yield* settled(rb, yield* rb.state)
        expect([yield* rb.exists("more.txt"), yield* rb.runs]).toEqual([false, 1])
        expect(rb.listed(next)).toEqual([["more.txt", "created", ["addition m"]]])
      }),
      ON,
    )
  })

  it("writes nothing at a reload after a person's change that changed no file", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "two\n")
        yield* rb.set({ main: "two" })
        const same = yield* settled(rb, yield* rb.state)
        expect([same.total, yield* rb.runs]).toEqual([0, 1])
        yield* rb.reload(WITH_FIELD)
        yield* Effect.sleep("300 millis")
        expect([yield* rb.exists("more.txt"), yield* rb.runs]).toEqual([false, 1])
        yield* rb.run("cfg")
        const next = yield* settled(rb, yield* rb.state)
        expect([yield* rb.exists("more.txt"), next.total, yield* rb.runs]).toEqual([true, 0, 2])
      }),
      ON,
    )
  })

  it("writes a person's change it showed while auto-accept was off once auto-accept is on, and nothing at a reload after", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        const shown = yield* settled(rb, yield* rb.state)
        expect([shown.total, yield* rb.runs]).toEqual([1, 1])
        yield* (yield* SettingsStore).change({ autoAccept: true })
        const written = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), written.total, yield* rb.runs]).toEqual(["two\n", 0, 2])
        yield* rb.reload(WITH_FIELD)
        yield* Effect.sleep("300 millis")
        expect([yield* rb.exists("more.txt"), yield* rb.runs]).toEqual([false, 2])
        yield* rb.run("cfg")
        yield* settled(rb, yield* rb.state)
        expect([yield* rb.exists("more.txt"), yield* rb.runs]).toEqual([true, 3])
      }),
    )
  })

  it("writes nothing for a person's change that changed no file, nor at the render showing the block again gives, though it writes a file they removed", async () => {
    await withEngine(
      WHEN_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.run("pick")
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "two\n")
        yield* rb.set({ main: "two" })
        const same = yield* settled(rb, yield* rb.state)
        expect([same.total, yield* rb.runs]).toEqual([0, 1])
        yield* rb.remove("extra.txt")
        yield* rb.setIn("pick", { show: "hidden" })
        expect(yield* rb.state).toBeUndefined()
        yield* rb.setIn("pick", { show: "shown" })
        const shown = yield* settled(rb)
        expect([yield* rb.exists("extra.txt"), yield* rb.runs]).toEqual([false, 1])
        expect(rb.listed(shown)).toEqual([["extra.txt", "created", ["addition e"]]])
      }),
      ON,
    )
  })

  it("writes nothing at the render showing the block again gives, after the person's Update found the change they made had nothing left to write", async () => {
    await withEngine(
      WHEN_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.run("pick")
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.set({ main: "two" })
        const shown = yield* rb.rendered(yield* rb.state)
        expect(shown.total).toBe(1)
        yield* rb.write("main.txt", "two\n")
        expect(yield* rb.start(shown.version)).toEqual({
          _tag: "Refused",
          reason: { _tag: "NextFilesChanged" },
        })
        yield* (yield* SettingsStore).change({ autoAccept: true })
        yield* rb.remove("extra.txt")
        yield* rb.setIn("pick", { show: "hidden" })
        yield* rb.setIn("pick", { show: "shown" })
        const again = yield* settled(rb)
        expect([yield* rb.exists("extra.txt"), yield* rb.runs]).toEqual([false, 1])
        expect(rb.listed(again)).toEqual([["extra.txt", "created", ["addition e"]]])
      }),
    )
  })

  it("writes nothing once the block is made not ready while a render of a person's change runs", async () => {
    emitted = 0
    await withEngine(
      UPSTREAM_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.run("up")
        yield* rb.waitFor("up")
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        const gate = yield* Deferred.make<void>()
        renderGate = gate
        const gated = gatedInto.length
        yield* rb.set({ main: "two" })
        const into = yield* eventually(
          Effect.sync(() => gatedInto[gated]),
          (folder) => folder !== undefined,
        )
        yield* rb.resetIn("up")
        expect(yield* rb.state).toBeUndefined()
        renderGate = undefined
        yield* Deferred.succeed(gate, undefined)
        yield* eventually(rb.folderExists(into ?? ""), (kept) => !kept)
        expect([yield* rb.read("main.txt"), yield* rb.runs, yield* rb.state]).toEqual([
          "one\n",
          1,
          undefined,
        ])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            renderGate = undefined
          }),
        ),
      ),
      ON,
    )
  })

  const savedWithout = async (
    machine: Machine,
    before: (
      rb: Effect.Success<ReturnType<typeof opened>>,
    ) => Effect.Effect<void, unknown, Engine | RunbookReloads | Caller>,
    change: (run: Record<string, unknown>, output: string) => Record<string, unknown> = (run) =>
      run,
  ) => {
    const output = await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* before(rb)
        return rb.output
      }),
      {},
      machine,
    )
    for (const row of machine.database.events()) {
      if (row.block !== "gen") continue
      if (row.kind === "owned") machine.database.drop(row)
      if (row.kind !== "run") continue
      const run = JSON.parse(Option.getOrThrow(testPlaintext(row.payload)))
      machine.database.put({
        ...row,
        payload: testCiphertext(JSON.stringify(change(run, output))),
      })
    }
    return output
  }

  const AS_FAILED = ({ log, files }: Record<string, unknown>) => ({
    _tag: "Failed",
    error: { _tag: "TaskFailed", message: "It broke." },
    log,
    files,
  })

  it("lists a file a save without ownership says the block wrote, which the template no longer renders, as removed and edited, after a Done run, a Failed one and a Reset, and not one it renders as it is", async () => {
    for (const [ended, change] of [
      ["Done", undefined],
      ["Failed", AS_FAILED],
      ["Reset", undefined],
    ] as const) {
      const machine = machineOf(RUNBOOK_TEXT)
      await savedWithout(
        machine,
        (rb) => (ended === "Reset" ? Effect.asVoid(rb.reset) : Effect.void),
        change,
      )
      const listed = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.set({ extra: "" })
          const next = yield* settled(rb)
          return [ended, rb.listed(next), next.files.map(({ edited }) => edited), yield* rb.runs]
        }),
        ON,
        machine,
      )
      expect(listed).toEqual([ended, [["extra.txt", "deleted", ["deletion e"]]], ["untracked"], 0])
    }
  })

  it("after a save without ownership, leaves a file the template no longer renders under auto-accept, and an agent's Update over it is refused, until the person's Accept of it removes it", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    await savedWithout(machine, () => Effect.void)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "" })
        const held = yield* settled(rb)
        expect([yield* rb.exists("extra.txt"), yield* rb.runs, held.edited]).toEqual([true, 0, 1])
        yield* asAgent(rb.confirm)
        expect(yield* asAgent(rb.start())).toEqual({
          _tag: "Refused",
          reason: { _tag: "OutputChanged" },
        })
        expect((yield* rb.accept(held.version, ["extra.txt"]))._tag).toBe("Started")
        yield* rb.wait
        expect([yield* rb.exists("extra.txt"), yield* rb.read("main.txt")]).toEqual([
          false,
          "one\n",
        ])
      }),
      { ...ON, agentAccess: true, confirmAgentRuns: false },
      machine,
    )
  })

  it("seeds nothing from a saved file outside the output folder, a deleted one, or the output folder itself", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    const outside = "/work/outside.txt"
    const output = await savedWithout(
      machine,
      (rb) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem
          yield* Effect.orDie(fs.writeFile(outside, "theirs\n"))
          yield* Effect.orDie(rb.write("gone.txt", "back\n"))
        }).pipe(Effect.provideService(FileSystem, machine.files)),
      (run, at) => ({
        ...run,
        files: [
          ...(run.files as ReadonlyArray<unknown>),
          { path: outside, change: "created" },
          { path: `${at}/gone.txt`, change: "deleted" },
          { path: at, change: "created" },
        ],
      }),
    )
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "" })
        const next = yield* settled(rb)
        expect(rb.listed(next).map(([at]) => at)).toEqual(["extra.txt"])
        yield* rb.accept(next.version, ["extra.txt"])
        yield* rb.wait
        const fs = yield* FileSystem
        expect([
          yield* fs.readFile(outside),
          yield* rb.read("gone.txt"),
          yield* rb.exists("extra.txt"),
          rb.output,
        ]).toEqual(["theirs\n", "back\n", false, output])
      }),
      ON,
      machine,
    )
  })

  it("keeps a save's seed through a failed run, and once a run writes, leaves the zero hash on a file it held, which a session opened again still holds", async () => {
    const failing = machineOf(RUNBOOK_TEXT)
    await savedWithout(failing, () => Effect.void)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        failNextRender = "It broke."
        yield* rb.start()
        expect((yield* rb.wait).status._tag).toBe("Failed")
        yield* rb.set({ extra: "" })
        const failed = yield* settled(rb)
        expect([rb.listed(failed).map(([at]) => at), failed.edited]).toEqual([["extra.txt"], 1])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            failNextRender = undefined
          }),
        ),
      ),
      ON,
      failing,
    )
    const machine = machineOf(RUNBOOK_TEXT)
    await savedWithout(machine, () => Effect.void)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "", token: "t" })
        const wrote = yield* settled(rb)
        expect([
          yield* rb.read("token.txt"),
          yield* rb.exists("extra.txt"),
          yield* rb.runs,
        ]).toEqual(["t\n", true, 1])
        expect([rb.listed(wrote).map(([at]) => at), wrote.edited]).toEqual([["extra.txt"], 1])
      }),
      ON,
      machine,
    )
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ main: "two" })
        const next = yield* settled(rb)
        expect([yield* rb.read("main.txt"), yield* rb.exists("extra.txt")]).toEqual(["two\n", true])
        expect([rb.listed(next).map(([at]) => at), next.edited]).toEqual([["extra.txt"], 1])
      }),
      ON,
      machine,
    )
  })

  const ZERO = "0".repeat(64)

  const genRows = (machine: Machine, kind: string) =>
    machine.database
      .events()
      .flatMap((row) =>
        row.kind === kind && row.block === "gen"
          ? [JSON.parse(Option.getOrThrow(testPlaintext(row.payload)))]
          : [],
      )

  const savedGen = (machine: Machine) =>
    genRows(machine, "run").map((run) => ({ ...run, owned: genRows(machine, "owned")[0] }))

  const heldUnderZero = (output: string) => ({
    output,
    files: ["extra.txt", "main.txt"].map((path) => [path, ZERO]),
  })

  type Commands = Effect.Success<ReturnType<typeof opened>>

  const heldOpenRead = <A, E, R>(
    use: (rb: Commands, gate: Deferred.Deferred<void>) => Effect.Effect<A, E, R>,
  ) => {
    const gate = Effect.runSync(Deferred.make<void>())
    return Effect.gen(function* () {
      renderGate = gate
      const gated = gatedInto.length
      const rb = yield* opened()
      yield* eventually(
        Effect.sync(() => gatedInto.length),
        (count) => count > gated,
      )
      renderGate = undefined
      const result = yield* use(rb, gate)
      yield* rb.close
      return result
    }).pipe(
      Effect.ensuring(
        Effect.andThen(
          Effect.sync(() => {
            renderGate = undefined
            failNextRender = undefined
          }),
          Deferred.succeed(gate, undefined),
        ),
      ),
    )
  }

  const failsWhileReadsWait = (rb: Commands, gate: Deferred.Deferred<void>) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const renders = rendersInto.length
      yield* rb.start()
      yield* eventually(
        Effect.sync(() => rendersInto.length),
        (rendered) => rendered > renders,
      )
      renderGate = gate
      return yield* eventually(
        Effect.map(
          engine.getBlock({ session: rb.session, block: blockId("gen") }),
          (view) => asTask(view).status,
        ),
        (status) => status._tag === "Failed",
      )
    })

  const failedRunAfter = (first: "read" | "held read" | "failed read") =>
    first === "held read"
      ? heldOpenRead((rb, gate) =>
          Effect.gen(function* () {
            failNextRender = "It broke."
            expect(yield* failsWhileReadsWait(rb, gate)).toEqual({
              _tag: "Failed",
              error: new TaskFailed({ message: "It broke." }),
            })
          }),
        )
      : Effect.gen(function* () {
          if (first === "failed read") failNextRender = "It broke."
          const rb = yield* opened()
          if (first === "read") yield* rb.rendered()
          else yield* eventually(rb.state, (state) => state?._tag === "Failed")
          failNextRender = "It broke."
          yield* rb.start()
          expect((yield* rb.wait).status._tag).toBe("Failed")
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              failNextRender = undefined
            }),
          ),
        )

  const SEEDED_SESSIONS = {
    "a read turned it first": ["read"],
    "a run failed in its render before any read": ["held read"],
    "a run failed in its render, and the render still fails once the session opens again": [
      "held read",
      "failed read",
    ],
  } as const

  it.each(
    (["Done", "Reset"] as const).flatMap((ended) =>
      Object.entries(SEEDED_SESSIONS).map(([how, sessions]) => [ended, how, sessions] as const),
    ),
  )(
    "keeps the seed of a save without ownership after a %s run through sessions opened again and failed runs, when %s, saved as owned under the zero hash, then lists extra.txt as removed and edited",
    async (ended, _, sessions) => {
      const machine = machineOf(RUNBOOK_TEXT)
      const output = await savedWithout(machine, (rb) =>
        ended === "Reset" ? Effect.asVoid(rb.reset) : Effect.void,
      )
      for (const first of sessions)
        await withEngine(RUNBOOK_TEXT, failedRunAfter(first), {}, machine)
      expect(savedGen(machine).map(({ _tag, owned }) => [_tag, owned])).toEqual([
        ["Failed", heldUnderZero(output)],
      ])
      const listed = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.rendered()
          const was = yield* rb.state
          yield* rb.set({ extra: "" })
          const next = yield* rb.rendered(was)
          return [rb.listed(next), next.files.map(({ edited }) => edited)]
        }),
        {},
        machine,
      )
      expect(listed).toEqual([[["extra.txt", "deleted", ["deletion e"]]], ["untracked"]])
    },
  )

  it.each(["Done", "Reset"] as const)(
    "turns the seed of a save without ownership after a %s run once a read knows its output folder, and saves it as owned under the zero hash, nothing else changed",
    async (ended) => {
      const machine = machineOf(RUNBOOK_TEXT)
      const output = await savedWithout(machine, (rb) =>
        ended === "Reset" ? Effect.asVoid(rb.reset) : Effect.void,
      )
      const before = savedGen(machine).map(({ _tag, owned }) => [_tag, owned])
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.rendered()
          yield* rb.close
        }),
        {},
        machine,
      )
      expect([before, savedGen(machine).map(({ _tag, owned }) => [_tag, owned])]).toEqual([
        [[ended, undefined]],
        [[ended, heldUnderZero(output)]],
      ])
    },
  )

  it("keeps what a run that wrote owns when a read that turns the seed, held while the run went, ends after it", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    const output = await savedWithout(machine, () => Effect.void)
    await withEngine(
      RUNBOOK_TEXT,
      heldOpenRead((rb, gate) =>
        Effect.gen(function* () {
          const into = gatedInto.at(-1)
          yield* rb.start()
          expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
          yield* Deferred.succeed(gate, undefined)
          yield* eventually(rb.folderExists(into ?? ""), (kept) => !kept)
        }),
      ),
      {},
      machine,
    )
    const [saved] = savedGen(machine)
    expect([
      saved?.owned?.output,
      saved?.owned?.files.map(([path, hash]: [string, string]) => [path, hash === ZERO]),
    ]).toEqual([
      output,
      [
        ["extra.txt", false],
        ["main.txt", false],
      ],
    ])
  })

  it.each(["its render's files can't be read", "its process fails"] as const)(
    "saves the seed a run's render turned, as owned under the zero hash, when the run then fails because %s",
    async (failure) => {
      const machine = machineOf(RUNBOOK_TEXT)
      const output = await savedWithout(machine, () => Effect.void)
      const armed = { walk: false, copy: false }
      const { files } = machine
      const broken: Machine = {
        database: machine.database,
        files: {
          ...files,
          walk: (dir) =>
            armed.walk
              ? Stream.fail(new FileReadError({ path: dir, cause: "broken" }))
              : files.walk(dir),
          copyFile: (from, to) =>
            armed.copy
              ? Effect.fail(new FileWriteError({ path: to, cause: "broken" }))
              : files.copyFile(from, to),
        },
      }
      await withEngine(
        RUNBOOK_TEXT,
        heldOpenRead((rb, gate) =>
          Effect.gen(function* () {
            if (failure === "its process fails") armed.copy = true
            else armed.walk = true
            yield* failsWhileReadsWait(rb, gate)
          }),
        ),
        {},
        broken,
      )
      expect(savedGen(machine).map(({ _tag, owned }) => [_tag, owned])).toEqual([
        ["Failed", heldUnderZero(output)],
      ])
    },
  )

  it("seeds nothing from a save that holds neither ownership nor files", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    await savedWithout(
      machine,
      () => Effect.void,
      (run) => ({ ...run, files: [] }),
    )
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ main: "two", extra: "" })
        const next = yield* settled(rb)
        expect([rb.listed(next).map(([at]) => at), next.files.map(({ edited }) => edited)]).toEqual(
          [["main.txt"], ["wasThere"]],
        )
      }),
      ON,
      machine,
    )
  })

  it("holds each file a session saved before the block owned its files left in the output", async () => {
    const machine = machineOf(RUNBOOK_TEXT)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
      }),
      ON,
      machine,
    )
    const saved = machine.database.events().filter(({ kind }) => kind === "owned")
    for (const row of saved) machine.database.drop(row)
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        yield* rb.set({ main: "two", extra: "f" })
        const held = yield* settled(rb)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt"), yield* rb.runs]).toEqual([
          "one\n",
          "e\n",
          0,
        ])
        expect([saved.length, held.edited, held.files.map(({ edited }) => edited)]).toEqual([
          1,
          2,
          ["untracked", "untracked"],
        ])
      }),
      ON,
      machine,
    )
  })

  describe("a person's edit in the output folder, by the edited-files choice", () => {
    const editedAfterRun = (rb: Commands) =>
      Effect.gen(function* () {
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "mine\n")
        yield* rb.set({ main: "two", extra: "f" })
      })

    const marks = (next: NextFiles) => [
      next.files.map(({ path, edited, state }) => [path, edited, state]),
      next.held,
      next.kept,
      next.waits,
    ]

    const seenAt = (next: NextFiles): NextFilesState => ({
      _tag: "Rendered",
      version: next.version,
    })

    const written = (rb: Commands) =>
      Effect.all([rb.read("main.txt"), rb.read("extra.txt"), rb.runs])

    it.each(CHOICES)(
      "auto-accepts a person's change under %s, writing the rest and, by the choice, the template's file over their edit, keeping theirs, or holding it",
      async (choice) => {
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* editedAfterRun(rb)
            const next = yield* settled(rb, yield* rb.state)
            return [yield* written(rb), marks(next)]
          }),
          { autoAccept: true, editedFiles: choice },
        )
        expect<unknown>(seen).toEqual(
          {
            template: [
              ["two\n", "f\n", 2],
              [[], undefined, undefined, undefined],
            ],
            mine: [
              ["mine\n", "f\n", 2],
              [[["main.txt", "changed", "kept"]], undefined, 1, undefined],
            ],
            ask: [
              ["mine\n", "f\n", 2],
              [[["main.txt", "changed", "held"]], 1, undefined, undefined],
            ],
          }[choice],
        )
      },
    )

    it.each(CHOICES)(
      "shows a person's change waiting with auto-accept off, and their Accept all under %s writes the rest and, by the choice, the template's file over their edit, keeps theirs, or holds it",
      async (choice) => {
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* editedAfterRun(rb)
            const shown = yield* rb.rendered(yield* rb.state)
            const before = [yield* written(rb), marks(shown)]
            expect((yield* rb.start(shown.version))._tag).toBe("Started")
            yield* rb.wait
            return [before, yield* written(rb), marks(yield* rb.rendered())]
          }),
          { autoAccept: false, editedFiles: choice },
        )
        const extra = ["extra.txt", undefined, undefined]
        expect<unknown>(seen).toEqual(
          {
            template: [
              [
                ["mine\n", "e\n", 1],
                [
                  [extra, ["main.txt", "changed", undefined]],
                  undefined,
                  undefined,
                  "autoAcceptOff",
                ],
              ],
              ["two\n", "f\n", 2],
              [[], undefined, undefined, undefined],
            ],
            mine: [
              [
                ["mine\n", "e\n", 1],
                [[extra, ["main.txt", "changed", "kept"]], undefined, 1, "autoAcceptOff"],
              ],
              ["mine\n", "f\n", 2],
              [[["main.txt", "changed", "kept"]], undefined, 1, undefined],
            ],
            ask: [
              [
                ["mine\n", "e\n", 1],
                [
                  [extra, ["main.txt", "changed", undefined]],
                  undefined,
                  undefined,
                  "autoAcceptOff",
                ],
              ],
              ["mine\n", "f\n", 2],
              [[["main.txt", "changed", "held"]], 1, undefined, undefined],
            ],
          }[choice],
        )
      },
    )

    it.each(CHOICES)(
      "through Accept all under %s, keeps or removes a person's changed file that the template now makes a folder",
      async (choice) => {
        const seen = await withEngine(
          [CONFIG, '<Namer id="gen" inputsId={["cfg"]} />'].join("\n\n"),
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.set({ main: "app" })
            yield* rb.start()
            yield* rb.wait
            yield* rb.rendered()
            yield* rb.write("app", "mine\n")
            yield* rb.set({ main: "app/main.tf" })
            const shown = yield* rb.rendered(yield* rb.state)
            expect((yield* rb.start(shown.version))._tag).toBe("Started")
            const { status } = yield* rb.wait
            const read = (file: string) => Effect.option(rb.read(file))
            return {
              status: status._tag,
              app: Option.getOrUndefined(yield* read("app")),
              main: Option.getOrUndefined(yield* read("app/main.tf")),
            }
          }),
          { autoAccept: false, editedFiles: choice },
        )
        const kept = { status: "Done", app: "mine\n", main: undefined }
        expect<unknown>(seen).toEqual(
          {
            template: { status: "Done", app: undefined, main: "rendered app/main.tf\n" },
            mine: kept,
            ask: kept,
          }[choice],
        )
      },
    )

    it("writes only the files a person's Accept names, at the version they saw, and refuses a file it would not write, a version since changed and instruction mode", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const shown = yield* rb.rendered(yield* rb.state)
          expect([
            yield* rb.accept(shown.version, ["none.txt"]),
            yield* rb.accept(NEVER, ["main.txt"]),
          ]).toEqual([
            { _tag: "Refused", reason: { _tag: "NotOffered", offered: ["extra.txt", "main.txt"] } },
            { _tag: "Refused", reason: { _tag: "NextFilesChanged" } },
          ])
          const settings = yield* SettingsStore
          yield* settings.change({ instructionMode: true })
          expect(yield* Effect.flip(rb.accept(shown.version, ["main.txt"]))).toMatchObject({
            _tag: "InstructionModeOn",
          })
          yield* settings.change({ instructionMode: false })
          expect([yield* written(rb), (yield* rb.rendered()).version]).toEqual([
            ["mine\n", "e\n", 1],
            shown.version,
          ])
          expect((yield* rb.accept(shown.version, ["main.txt"]))._tag).toBe("Started")
          yield* rb.wait
          const after = yield* rb.rendered()
          expect([yield* written(rb), rb.listed(after)]).toEqual([
            ["two\n", "e\n", 2],
            [["extra.txt", "modified", ["deletion e", "addition f"]]],
          ])
        }),
        { autoAccept: false, editedFiles: "ask" },
      )
    })

    it("keeps a person's edited file on their Keep, at a new version, refusing a file that isn't edited and a version since changed, and the keep holds through the person's next change and their Keep of another file", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const held = yield* settled(rb, yield* rb.state)
          expect([
            yield* rb.keep(held.version, ["extra.txt"]),
            yield* rb.keep(NEVER, ["main.txt"]),
          ]).toEqual([
            { _tag: "Refused", reason: { _tag: "NotOffered", offered: ["main.txt"] } },
            { _tag: "Refused", reason: { _tag: "NextFilesChanged" } },
          ])
          expect(yield* rb.keep(held.version, ["main.txt"])).toEqual({ _tag: "Kept" })
          const kept = yield* rb.rendered()
          expect([kept.version === held.version, marks(kept)]).toEqual([
            false,
            [[["main.txt", "changed", "kept"]], undefined, 1, undefined],
          ])
          yield* rb.set({ extra: "g" })
          const next = yield* settled(rb, yield* rb.state)
          expect([yield* written(rb), marks(next)]).toEqual([
            ["mine\n", "g\n", 3],
            [[["main.txt", "changed", "kept"]], undefined, 1, undefined],
          ])
          yield* rb.write("extra.txt", "mine too\n")
          yield* rb.write("main.txt", "mine again\n")
          yield* rb.set({ extra: "h" })
          const both = yield* settled(rb, yield* rb.state)
          yield* rb.keep(both.version, ["main.txt"])
          expect([marks(yield* settled(rb)), yield* rb.read("extra.txt")]).toEqual([
            [
              [
                ["extra.txt", "changed", "held"],
                ["main.txt", "changed", "kept"],
              ],
              1,
              1,
              undefined,
            ],
            "mine too\n",
          ])
          const last = yield* rb.rendered()
          expect(yield* rb.keep(last.version, ["extra.txt"])).toEqual({ _tag: "Kept" })
          expect(marks(yield* rb.rendered())).toEqual([
            [
              ["extra.txt", "changed", "kept"],
              ["main.txt", "changed", "kept"],
            ],
            undefined,
            2,
            undefined,
          ])
        }),
        ON,
      )
    })

    it("reads the output folder again at a person's Keep: an edit since is refused, whatever file it names, and shown at a new version", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const seen = yield* rb.rendered(yield* rb.state)
          yield* rb.write("main.txt", "mine again\n")
          const refused = { _tag: "Refused", reason: { _tag: "NextFilesChanged" } } as const
          expect(yield* rb.keep(seen.version, ["main.txt"])).toEqual(refused)
          expect(yield* rb.keep(seen.version, ["extra.txt"])).toEqual(refused)
          const now = yield* rb.rendered()
          expect([now.version === seen.version, marks(now)[2]]).toEqual([false, undefined])
        }),
        { autoAccept: false },
      )
    })

    it("answers a Keep on a form with the class it is for", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const engine = yield* Engine
          const { session } = yield* opened()
          const keep = { session, block: blockId("cfg"), nextFilesVersion: NEVER }
          expect(
            yield* Effect.flip(engine.keepNextFiles({ ...keep, files: ["main.txt"] })),
          ).toMatchObject({ _tag: "WrongClass", class: "form", expected: ["task"] })
        }),
      )
    })

    it("says why a change waits: instruction mode before an agent's change, an agent's change before auto-accept off, then nothing once auto-accept takes the person's change", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          yield* rb.start()
          yield* rb.wait
          const none = yield* rb.rendered()
          yield* asAgent(rb.set({ main: "agent" }))
          const shown = yield* rb.rendered(seenAt(none))
          yield* settings.change({ instructionMode: true })
          const inInstruction = yield* rb.getNextFiles
          yield* settings.change({ instructionMode: false })
          const byAgent = yield* rb.getNextFiles
          yield* rb.start(byAgent.version)
          yield* rb.wait
          expect([shown.waits, inInstruction.version, byAgent.version]).toEqual([
            "agentChange",
            shown.version,
            shown.version,
          ])
          yield* rb.set({ extra: "p" })
          const byPerson = yield* rb.rendered(yield* rb.state)
          yield* settings.change({ autoAccept: true })
          const taken = yield* settled(
            rb,
            byPerson.version === undefined ? undefined : yield* rb.state,
          )
          expect([
            none.waits,
            inInstruction.waits,
            byAgent.waits,
            byPerson.waits,
            taken.waits,
            taken.total,
            yield* rb.read("extra.txt"),
          ]).toEqual([
            undefined,
            "instructionMode",
            "agentChange",
            "autoAcceptOff",
            undefined,
            0,
            "p\n",
          ])
        }),
        { autoAccept: false, agentAccess: true },
      )
    })

    it("says a reload's change waits for no person's change, and writes nothing of it", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          const was = yield* rb.rendered()
          yield* rb.reload(WITH_FIELD)
          const next = yield* rb.rendered(seenAt(was))
          expect([
            next.waits,
            rb.listed(next),
            yield* rb.exists("more.txt"),
            yield* rb.runs,
          ]).toEqual(["noPersonChange", [["more.txt", "created", ["addition m"]]], false, 1])
        }),
        ON,
      )
    })

    it("says a person's change after a failed run waits for that run, auto-accepts nothing, and the person's Accept all writes it", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* (yield* SettingsStore).change({ autoAccept: false })
          yield* rb.set({ main: "two" })
          yield* rb.rendered(yield* rb.state)
          failNextRender = "It broke."
          yield* rb.start()
          expect((yield* rb.wait).status._tag).toBe("Failed")
          yield* (yield* SettingsStore).change({ autoAccept: true })
          yield* rb.set({ main: "three" })
          const after = yield* settled(rb, yield* rb.state)
          expect([after.waits, yield* rb.read("main.txt"), yield* rb.runs]).toEqual([
            "lastRunFailed",
            "one\n",
            2,
          ])
          yield* rb.start(after.version)
          expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
          expect(yield* rb.read("main.txt")).toBe("three\n")
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              failNextRender = undefined
            }),
          ),
        ),
        ON,
      )
    })

    it("says files a person's Accept left waiting, its run having failed, wait for that run", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      let broken = false
      const { files } = machine
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          const was = yield* rb.rendered()
          yield* rb.reload(WITH_FIELD)
          const shown = yield* rb.rendered(seenAt(was))
          broken = true
          expect((yield* rb.accept(shown.version, ["more.txt"]))._tag).toBe("Started")
          expect((yield* rb.wait).status._tag).toBe("Failed")
          const after = yield* rb.rendered()
          expect([after.waits, after.total, yield* rb.exists("more.txt")]).toEqual([
            "lastRunFailed",
            1,
            false,
          ])
        }),
        ON,
        {
          database: machine.database,
          files: {
            ...files,
            copyFile: (from, to) =>
              broken
                ? Effect.fail(new FileWriteError({ path: to, cause: "broken" }))
                : files.copyFile(from, to),
          },
        },
      )
    })

    it("says files a cut-off run left waiting wait for that run, in a session opened again", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      const copying = Deferred.makeUnsafe<void>()
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* Deferred.await(copying)
        }),
        ON,
        {
          database: machine.database,
          files: {
            ...machine.files,
            copyFile: () => Effect.andThen(Deferred.succeed(copying, undefined), Effect.never),
          },
        },
      )
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const next = yield* rb.rendered()
          expect([(yield* rb.wait).status._tag, next.waits, next.total]).toEqual([
            "Failed",
            "lastRunFailed",
            1,
          ])
        }),
        ON,
        machine,
      )
    })

    it("auto-writes no agent's change hidden behind a value, through a person's change that renders nothing new, nor at the person's next change; the person's Accept all writes it", async () => {
      await withEngine(
        [CONFIG, '<Writer id="gen" inputsId={["cfg"]} when="extra" />'].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          const empty = yield* rb.rendered()
          yield* asAgent(rb.set({ main: "agent" }))
          const hidden = yield* rb.rendered(seenAt(empty))
          yield* rb.set({ token: "t" })
          const still = yield* settled(rb, seenAt(hidden))
          yield* rb.set({ extra: "e" })
          const shown = yield* settled(rb, seenAt(still))
          expect([
            [empty.total, hidden.total, still.total],
            rb.listed(shown).map(([at]) => at),
            shown.waits,
            yield* rb.exists("main.txt"),
            yield* rb.runs,
          ]).toEqual([[0, 0, 0], ["extra.txt", "main.txt", "token.txt"], "agentChange", false, 1])
          yield* rb.start(shown.version)
          yield* rb.wait
          expect(yield* rb.read("main.txt")).toBe("agent\n")
        }),
        { ...ON, agentAccess: true },
      )
    })

    it("writes the held files and only those once ask turns to the template's file, after a Done run, and gives every block's next files a new version", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const held = yield* settled(rb, yield* rb.state)
          yield* rb.write("theirs.txt", "theirs\n")
          yield* (yield* SettingsStore).change({ editedFiles: "template" })
          const after = yield* settled(rb, seenAt(held))
          expect([after.version === held.version, yield* written(rb), marks(after)]).toEqual([
            false,
            ["two\n", "f\n", 3],
            [[], undefined, undefined, undefined],
          ])
          expect(yield* rb.read("theirs.txt")).toBe("theirs\n")
        }),
        ON,
      )
    })

    it("writes the held file and not a change that waits beside it once ask turns to the template's file", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          yield* editedAfterRun(rb)
          const held = yield* settled(rb, yield* rb.state)
          yield* settings.change({ autoAccept: false })
          yield* rb.set({ extra: "g" })
          const waiting = yield* rb.rendered(seenAt(held))
          yield* settings.change({ editedFiles: "template" })
          yield* eventually(rb.runs, (count) => count > 2)
          yield* rb.wait
          const after = yield* rb.rendered(seenAt(waiting))
          expect([yield* written(rb), marks(after)]).toEqual([
            ["two\n", "f\n", 3],
            [[["extra.txt", undefined, undefined]], undefined, undefined, "autoAcceptOff"],
          ])
        }),
        { ...ON, agentAccess: true },
      )
    })

    it("writes no file once ask turns to the template's file where the held one was put back as the last run left it", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const held = yield* settled(rb, yield* rb.state)
          yield* rb.write("main.txt", "one\n")
          yield* (yield* SettingsStore).change({ editedFiles: "template" })
          const after = yield* settled(rb, seenAt(held))
          expect([marks(held)[1], yield* written(rb), rb.listed(after).map(([at]) => at)]).toEqual([
            1,
            ["one\n", "f\n", 2],
            ["main.txt"],
          ])
        }),
        ON,
      )
    })

    it("reads the output folder again once the setting changes, and keeps an edit made since", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const before = yield* rb.rendered(yield* rb.state)
          yield* rb.write("extra.txt", "mine too\n")
          yield* (yield* SettingsStore).change({ editedFiles: "mine" })
          const after = yield* rb.rendered(seenAt(before))
          expect([marks(before)[2], marks(after)[2]]).toEqual([undefined, 2])
        }),
        { autoAccept: false, editedFiles: "ask" },
      )
    })

    it("starts no run once ask turns to the template's file where no file is held", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const waiting = yield* rb.rendered(yield* rb.state)
          yield* (yield* SettingsStore).change({ editedFiles: "template" })
          const after = yield* rb.rendered(seenAt(waiting))
          yield* settled(rb)
          expect([yield* written(rb), after.waits]).toEqual([["mine\n", "e\n", 1], "autoAcceptOff"])
        }),
        { autoAccept: false, editedFiles: "ask" },
      )
    })

    it("writes no held file in instruction mode, though ask turns to the template's file", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          yield* editedAfterRun(rb)
          const held = yield* settled(rb, yield* rb.state)
          yield* settings.change({ instructionMode: true })
          yield* settings.change({ editedFiles: "template" })
          yield* rb.rendered(seenAt(held))
          yield* settled(rb)
          expect(yield* written(rb)).toEqual(["mine\n", "f\n", 2])
        }),
        ON,
      )
    })

    it("writes nothing once ask turns to the template's file after the block was reset, which held nothing more", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          yield* settled(rb, yield* rb.state)
          yield* rb.reset
          const reset = yield* rb.rendered()
          yield* (yield* SettingsStore).change({ editedFiles: "template" })
          const after = yield* rb.rendered(seenAt(reset))
          expect([marks(reset)[0], yield* written(rb), rb.listed(after).map(([at]) => at)]).toEqual(
            [[["main.txt", "changed", undefined]], ["mine\n", "f\n", 2], ["main.txt"]],
          )
        }),
        ON,
      )
    })

    it("writes nothing it held once ask turns to the template's file after the block's run failed", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* editedAfterRun(rb)
          const held = yield* settled(rb, yield* rb.state)
          failNextRender = "It broke."
          yield* rb.start()
          expect((yield* rb.wait).status._tag).toBe("Failed")
          const failed = yield* rb.getNextFiles
          yield* (yield* SettingsStore).change({ editedFiles: "template" })
          const after = yield* rb.rendered(seenAt(failed))
          expect([
            marks(held)[1],
            marks(failed)[1],
            yield* written(rb),
            rb.listed(after).map(([at]) => at),
          ]).toEqual([1, 1, ["mine\n", "f\n", 3], ["main.txt"]])
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              failNextRender = undefined
            }),
          ),
        ),
        ON,
      )
    })

    it("keeps every edited file once ask turns to keeping theirs, and writes none an agent's change left once it turns to the template's", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* rb.write("main.txt", "mine\n")
          yield* asAgent(rb.set({ main: "agent", extra: "a" }))
          const byAgent = yield* rb.rendered(yield* rb.state)
          yield* rb.start(byAgent.version)
          yield* rb.wait
          const held = yield* rb.rendered()
          yield* settings.change({ editedFiles: "template" })
          const template = yield* rb.rendered(seenAt(held))
          yield* settings.change({ editedFiles: "ask" })
          const asked = yield* rb.rendered(seenAt(template))
          yield* settings.change({ editedFiles: "mine" })
          const mine = yield* rb.rendered(seenAt(asked))
          expect([
            marks(held),
            yield* written(rb),
            [template.waits, asked.waits],
            marks(mine),
          ]).toEqual([
            [[["main.txt", "changed", "held"]], 1, undefined, undefined],
            ["mine\n", "a\n", 2],
            ["agentChange", "agentChange"],
            [[["main.txt", "changed", "kept"]], undefined, 1, undefined],
          ])
        }),
        { ...ON, agentAccess: true },
      )
    })

    it.each(CHOICES)(
      "refuses an agent's Update over a person's edit under %s, and the person's approval of an agent's run follows the person's choice",
      async (choice) => {
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* editedAfterRun(rb)
            yield* rb.rendered(yield* rb.state)
            yield* asAgent(rb.confirm)
            const refused = yield* asAgent(rb.start())
            yield* (yield* SettingsStore).change({ confirmAgentRuns: true })
            const asked = yield* asAgent(rb.start())
            const approval = yield* rb.approval
            if (approval === undefined) return [refused, asked._tag]
            yield* rb.resolve(approval.approval, true)
            yield* rb.wait
            return [refused, asked._tag, yield* written(rb)]
          }),
          { autoAccept: false, editedFiles: choice, agentAccess: true, confirmAgentRuns: false },
        )
        expect<unknown>(seen).toEqual([
          { _tag: "Refused", reason: { _tag: "OutputChanged" } },
          "AwaitingApproval",
          [choice === "template" ? "two\n" : "mine\n", "f\n", 2],
        ])
      },
    )

    it.each(CHOICES)(
      "auto-accepts a person's change past a file the block wrote that a person deleted under %s: the template's file back, theirs gone, or held; an agent's Update over it is refused, and a session opened again holds a keep",
      async (choice) => {
        const machine = machineOf(RUNBOOK_TEXT)
        const first = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.set({ extra: "e" })
            yield* rb.start()
            yield* rb.wait
            yield* rb.rendered()
            yield* rb.remove("extra.txt")
            yield* rb.set({ main: "two" })
            const next = yield* settled(rb, yield* rb.state)
            const gone = [yield* rb.read("main.txt"), yield* rb.exists("extra.txt"), yield* rb.runs]
            yield* asAgent(rb.confirm)
            const refused = next.total === 0 ? undefined : yield* asAgent(rb.start())
            return [gone, marks(next), refused]
          }),
          { autoAccept: true, editedFiles: choice, agentAccess: true, confirmAgentRuns: false },
          machine,
        )
        const again = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            return marks(yield* rb.rendered())
          }),
          { autoAccept: true, editedFiles: choice },
          machine,
        )
        const deleted = ["extra.txt", "deleted"]
        const OUTPUT_CHANGED = { _tag: "Refused", reason: { _tag: "OutputChanged" } }
        expect<unknown>([first, again]).toEqual(
          {
            template: [
              [["two\n", true, 2], [[], undefined, undefined, undefined], undefined],
              [[], undefined, undefined, undefined],
            ],
            mine: [
              [
                ["two\n", false, 2],
                [[[...deleted, "kept"]], undefined, 1, undefined],
                OUTPUT_CHANGED,
              ],
              [[[...deleted, "kept"]], undefined, 1, undefined],
            ],
            ask: [
              [
                ["two\n", false, 2],
                [[[...deleted, "held"]], 1, undefined, undefined],
                OUTPUT_CHANGED,
              ],
              [[[...deleted, undefined]], undefined, undefined, "noPersonChange"],
            ],
          }[choice],
        )
      },
    )

    it("writes a file a person deleted again on their Accept, with the new input, and then nothing waits", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.set({ extra: "e" })
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* rb.remove("extra.txt")
          yield* rb.set({ extra: "edge" })
          const held = yield* settled(rb, yield* rb.state)
          expect(marks(held)).toEqual([[["extra.txt", "deleted", "held"]], 1, undefined, undefined])
          expect((yield* rb.accept(held.version, ["extra.txt"]))._tag).toBe("Started")
          yield* rb.wait
          const after = yield* rb.rendered()
          expect([yield* rb.read("extra.txt"), marks(after)]).toEqual([
            "edge\n",
            [[], undefined, undefined, undefined],
          ])
        }),
        { autoAccept: true, editedFiles: "ask" },
      )
    })

    it("lists every file as a plain create once the whole output folder is gone, holding none, and the files the block wrote in a removed folder inside it as deleted", async () => {
      await withEngine(
        [CONFIG, '<Writer id="gen" inputsId={["cfg"]} many={2} />'].join("\n\n"),
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* rb.remove("many")
          yield* rb.set({ extra: "e" })
          const inner = yield* rb.rendered(yield* rb.state)
          yield* Effect.orDie((yield* FileSystem).rm(rb.output))
          yield* rb.set({ extra: "f" })
          const whole = yield* rb.rendered(yield* rb.state)
          expect([marks(inner), marks(whole)]).toEqual([
            [
              [
                ["extra.txt", undefined, undefined],
                ["many/0.txt", "deleted", undefined],
                ["many/1.txt", "deleted", undefined],
              ],
              undefined,
              undefined,
              "autoAcceptOff",
            ],
            [
              [
                ["extra.txt", undefined, undefined],
                ["main.txt", undefined, undefined],
                ["many/0.txt", undefined, undefined],
                ["many/1.txt", undefined, undefined],
              ],
              undefined,
              undefined,
              "autoAcceptOff",
            ],
          ])
        }),
        { autoAccept: false, editedFiles: "ask" },
      )
    })

    it.each(CHOICES)(
      "after a save without ownership, under %s, writes, keeps or holds a seeded file a person changed and one they deleted, with the rest of a person's change",
      async (choice) => {
        const machine = machineOf(RUNBOOK_TEXT)
        await savedWithout(machine, () => Effect.void)
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.rendered()
            yield* rb.write("main.txt", "mine\n")
            yield* rb.remove("extra.txt")
            yield* rb.set({ token: "t" })
            const next = yield* settled(rb, yield* rb.state)
            return [
              yield* rb.read("main.txt"),
              yield* rb.exists("extra.txt"),
              yield* rb.read("token.txt"),
              marks(next),
            ]
          }),
          { autoAccept: true, editedFiles: choice },
          machine,
        )
        const files = (state: string) => [
          ["extra.txt", "deleted", state],
          ["main.txt", "untracked", state],
        ]
        expect<unknown>(seen).toEqual(
          {
            template: ["one\n", true, "t\n", [[], undefined, undefined, undefined]],
            mine: ["mine\n", false, "t\n", [files("kept"), undefined, 2, undefined]],
            ask: ["mine\n", false, "t\n", [files("held"), 2, undefined, undefined]],
          }[choice],
        )
      },
    )

    it("after a save without ownership, writes every file once the output folder is gone, holding none", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      await savedWithout(machine, () => Effect.void)
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.rendered()
          yield* Effect.orDie((yield* FileSystem).rm(rb.output))
          yield* rb.set({ main: "two" })
          const next = yield* settled(rb, yield* rb.state)
          expect([yield* written(rb), marks(next)]).toEqual([
            ["two\n", "e\n", 1],
            [[], undefined, undefined, undefined],
          ])
        }),
        ON,
        machine,
      )
    })

    it.each(CHOICES)(
      "reads a file a cut ownership left out as untracked in a session opened again, and under %s auto-accept writes, keeps or holds it",
      async (choice) => {
        const machine = machineOf(RUNBOOK_TEXT)
        const output = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.set({ extra: "e" })
            yield* rb.start()
            yield* rb.wait
            return rb.output
          }),
          {},
          machine,
        )
        for (const row of machine.database.events())
          if (row.kind === "owned")
            machine.database.put({
              ...row,
              payload: testCiphertext(JSON.stringify({ output, files: [], cut: true })),
            })
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.rendered()
            yield* rb.set({ extra: "f" })
            const next = yield* settled(rb, yield* rb.state)
            return [yield* rb.read("extra.txt"), marks(next)]
          }),
          { autoAccept: true, editedFiles: choice },
          machine,
        )
        expect<unknown>(seen).toEqual(
          {
            template: ["f\n", [[], undefined, undefined, undefined]],
            mine: ["e\n", [[["extra.txt", "untracked", "kept"]], undefined, 1, undefined]],
            ask: ["e\n", [[["extra.txt", "untracked", "held"]], 1, undefined, undefined]],
          }[choice],
        )
      },
    )

    it.each(CHOICES)(
      "keeps a file a person kept under %s through a session opened again while both its sides stay, and once the template's file changes, writes, keeps or holds it again by the choice",
      async (choice) => {
        const machine = machineOf(RUNBOOK_TEXT)
        await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* editedAfterRun(rb)
            const shown = yield* rb.rendered(yield* rb.state)
            expect(yield* rb.keep(shown.version, ["main.txt"])).toEqual({ _tag: "Kept" })
          }),
          { autoAccept: false, editedFiles: choice },
          machine,
        )
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            const again = yield* rb.rendered()
            yield* rb.set({ main: "three" })
            const next = yield* settled(rb, yield* rb.state)
            return [marks(again), yield* written(rb), marks(next)]
          }),
          { autoAccept: true, editedFiles: choice },
          machine,
        )
        const extra = ["extra.txt", undefined, undefined]
        expect<unknown>(seen).toEqual([
          [[extra, ["main.txt", "changed", "kept"]], undefined, 1, "noPersonChange"],
          ...{
            template: [
              ["three\n", "f\n", 1],
              [[], undefined, undefined, undefined],
            ],
            mine: [
              ["mine\n", "f\n", 1],
              [[["main.txt", "changed", "kept"]], undefined, 1, undefined],
            ],
            ask: [
              ["mine\n", "f\n", 1],
              [[["main.txt", "changed", "held"]], 1, undefined, undefined],
            ],
          }[choice],
        ])
      },
    )

    it("writes nothing when auto-accept turns on in instruction mode, says the change waits for instruction mode, and writes it once instruction mode is off", async () => {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const settings = yield* SettingsStore
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* rb.set({ main: "two" })
          yield* rb.rendered(yield* rb.state)
          yield* settings.change({ instructionMode: true })
          yield* settings.change({ autoAccept: true })
          const waiting = yield* rb.getNextFiles
          expect([waiting.waits, yield* rb.read("main.txt"), yield* rb.runs]).toEqual([
            "instructionMode",
            "one\n",
            1,
          ])
          yield* settings.change({ instructionMode: false })
          const after = yield* settled(rb, seenAt(waiting))
          expect([after.total, yield* rb.read("main.txt"), yield* rb.runs]).toEqual([0, "two\n", 2])
        }),
        { autoAccept: false },
      )
    })
  })

  describe("a person's keep in another output folder", () => {
    const DEST_TEXT = [
      form('<Form id="cfg">', [
        "- name: main",
        "  type: string",
        "  default: one",
        "- name: dest",
        "  type: string",
        "  default: a",
      ]),
      '<DestWriter id="gen" inputsId={["cfg"]} />',
    ].join("\n\n")
    const RELOADED = `${DEST_TEXT}\n\n${form('<Form id="other">', ["- name: z", "  type: string", '  default: ""'])}`

    const mainIn = (next: NextFiles) =>
      [next.kept, next.files.find(({ path }) => path === "main.txt")?.state] as const

    const primed = (rb: Commands) =>
      Effect.gen(function* () {
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("b/main.txt", "mine B\n")
        yield* rb.write("c/main.txt", "mine C\n")
      })

    const movedTo = (rb: Commands, dest: string) =>
      Effect.gen(function* () {
        const before = yield* rb.state
        yield* rb.set({ dest })
        return yield* rb.rendered(before)
      })

    const keptIn = (rb: Commands, dest: string) =>
      Effect.gen(function* () {
        const shown = yield* movedTo(rb, dest)
        expect(yield* rb.keep(shown.version, ["main.txt"])).toEqual({ _tag: "Kept" })
        return yield* rb.getNextFiles
      })

    it("holds a keep in a folder the block never ran into through a reload, and through a move to the folder it ran into or a third and back", async () => {
      await withEngine(
        DEST_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* primed(rb)
          const kept = yield* keptIn(rb, "b")
          const before = yield* rb.state
          yield* rb.reload(RELOADED)
          const reloaded = yield* rb.rendered(before)
          yield* movedTo(rb, "a")
          const fromA = yield* movedTo(rb, "b")
          yield* movedTo(rb, "c")
          const fromC = yield* movedTo(rb, "b")
          expect([kept, reloaded, fromA, fromC].map(mainIn)).toEqual([
            [1, "kept"],
            [1, "kept"],
            [1, "kept"],
            [1, "kept"],
          ])
          expect(yield* rb.read("b/main.txt")).toBe("mine B\n")
        }),
        { editedFiles: "template" },
      )
    })

    it("carries a keep in another folder through the person's Accept all into it, and through a run into a third, leaving another folder's keep", async () => {
      await withEngine(
        DEST_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* primed(rb)
          yield* keptIn(rb, "c")
          const keptB = yield* keptIn(rb, "b")
          expect((yield* rb.start(keptB.version))._tag).toBe("Started")
          yield* rb.wait
          const afterB = yield* rb.rendered()
          const inC = yield* movedTo(rb, "c")
          const toA = yield* movedTo(rb, "a")
          expect((yield* rb.start(toA.version))._tag).toBe("Started")
          yield* rb.wait
          const backB = yield* movedTo(rb, "b")
          const backC = yield* movedTo(rb, "c")
          expect([
            yield* rb.read("b/main.txt"),
            yield* rb.read("b/dest.txt"),
            ...[afterB, inC, backB, backC].map(mainIn),
          ]).toEqual(["mine B\n", "b\n", [1, "kept"], [1, "kept"], [1, "kept"], [1, "kept"]])
        }),
        { editedFiles: "template" },
      )
    })

    it("keeps a kept file through a run into another folder and back", async () => {
      await withEngine(
        DEST_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* primed(rb)
          const keptB = yield* keptIn(rb, "b")
          yield* rb.start(keptB.version)
          yield* rb.wait
          const afterB = yield* rb.rendered()
          const inC = yield* movedTo(rb, "c")
          yield* rb.start(inC.version)
          yield* rb.wait
          const back = yield* movedTo(rb, "b")
          expect([
            mainIn(afterB),
            yield* rb.read("c/main.txt"),
            mainIn(back),
            yield* rb.read("b/main.txt"),
          ]).toEqual([[1, "kept"], "one\n", [1, "kept"], "mine B\n"])
        }),
        { editedFiles: "template" },
      )
    })

    it("forgets a folder's keep once the person takes the template's file there, so their next edit there is no keep after a run elsewhere, and reads as there before the block, whose record now holds only the other folder", async () => {
      await withEngine(
        DEST_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* primed(rb)
          const keptB = yield* keptIn(rb, "b")
          yield* rb.start(keptB.version)
          yield* rb.wait
          const afterB = yield* rb.rendered()
          expect((yield* rb.accept(afterB.version, ["main.txt"]))._tag).toBe("Started")
          yield* rb.wait
          const taken = [yield* rb.read("b/main.txt"), (yield* rb.rendered()).kept]
          yield* rb.write("b/main.txt", "mine B\n")
          const toA = yield* movedTo(rb, "a")
          yield* rb.start(toA.version)
          yield* rb.wait
          const back = yield* movedTo(rb, "b")
          expect([
            taken,
            mainIn(back),
            back.files.find(({ path }) => path === "main.txt")?.edited,
          ]).toEqual([["one\n", undefined], [undefined, undefined], "wasThere"])
        }),
        { editedFiles: "template" },
      )
    })
  })

  describe("a person's change that wrote nothing, each file it would write being held or kept", () => {
    const edited = (rb: Commands) =>
      Effect.gen(function* () {
        yield* rb.set({ extra: "e" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.write("main.txt", "mine\n")
        yield* rb.write("extra.txt", "mine too\n")
      })

    const flags = (next: NextFiles) => [next.held, next.kept, next.wroteNothing]

    const wroteNothing = (rb: Commands) =>
      Effect.gen(function* () {
        yield* edited(rb)
        yield* rb.set({ main: "two", extra: "f" })
        return yield* settled(rb, yield* rb.state)
      })

    it.each(["ask", "mine"] as const)(
      "under %s, holds or keeps each file it would write, starts no run, and says so",
      async (choice) => {
        const seen = await withEngine(
          WITH_FIELD,
          Effect.gen(function* () {
            const rb = yield* opened()
            const next = yield* wroteNothing(rb)
            return [flags(next), yield* rb.runs, yield* rb.read("main.txt")]
          }),
          { autoAccept: true, editedFiles: choice },
        )
        expect<unknown>(seen).toEqual([
          choice === "ask" ? [2, undefined, true] : [undefined, 2, true],
          1,
          "mine\n",
        ])
      },
    )

    it.each(["ask", "mine"] as const)(
      "under %s, is a run that says nothing of writing nothing when the change also writes a file the person didn't change",
      async (choice) => {
        const seen = await withEngine(
          WITH_FIELD,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* edited(rb)
            yield* rb.set({ main: "two", extra: "f", more: "n" })
            const next = yield* settled(rb, yield* rb.state)
            return [flags(next), yield* rb.runs, yield* rb.read("more.txt")]
          }),
          { autoAccept: true, editedFiles: choice },
        )
        expect<unknown>(seen).toEqual([
          choice === "ask" ? [2, undefined, undefined] : [undefined, 2, undefined],
          2,
          "n\n",
        ])
      },
    )

    const WAYS: ReadonlyArray<
      readonly [
        string,
        EditedFiles,
        (rb: Commands, next: NextFiles) => Effect.Effect<unknown, unknown, Caller>,
      ]
    > = [
      ["an auto-accept run", "ask", (rb) => rb.set({ more: "n" })],
      ["Accept all", "ask", (rb, next) => rb.start(next.version)],
      ["Update as it is", "ask", (rb) => rb.start()],
      ["a file's own Accept", "ask", (rb, next) => rb.accept(next.version, ["main.txt"])],
      [
        "an agent's run the person approves",
        "mine",
        (rb) =>
          Effect.gen(function* () {
            yield* asAgent(rb.confirm)
            const asked = yield* asAgent(rb.start())
            if (asked._tag !== "AwaitingApproval")
              throw new Error(`Expected an approval: ${JSON.stringify(asked)}`)
            yield* rb.resolve(asked.approval, true)
          }),
      ],
    ]

    it.each(WAYS)("is gone once %s starts a run, under %s", async (_, choice, starts) => {
      const seen = await withEngine(
        WITH_FIELD,
        Effect.gen(function* () {
          const rb = yield* opened()
          const next = yield* wroteNothing(rb)
          const before = yield* rb.state
          yield* starts(rb, next)
          const after = yield* settled(rb, before)
          return [next.wroteNothing, yield* rb.runs, after.wroteNothing]
        }),
        { autoAccept: true, editedFiles: choice, agentAccess: true, confirmAgentRuns: true },
      )
      expect<unknown>(seen).toEqual([true, 2, undefined])
    })

    it("is gone once the block is reset, and a change after that waits as the reset's doesn't bring it back", async () => {
      const seen = await withEngine(
        WITH_FIELD,
        Effect.gen(function* () {
          const rb = yield* opened()
          const next = yield* wroteNothing(rb)
          yield* rb.reset
          const reset = yield* rb.state
          yield* rb.set({ more: "n" })
          const after = yield* rb.rendered(reset)
          return [next.wroteNothing, after.files.length, after.waits, after.wroteNothing]
        }),
        { autoAccept: true, editedFiles: "ask" },
      )
      expect<unknown>(seen).toEqual([true, 3, "blockReset", undefined])
    })

    it("says nothing of a person's change back to what the block wrote, which leaves nothing to write", async () => {
      const seen = await withEngine(
        WITH_FIELD,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* rb.set({ main: "two" })
          const waiting = yield* rb.rendered(yield* rb.state)
          yield* rb.set({ main: "one" })
          const back = yield* rb.rendered(yield* rb.state)
          return [waiting.total, back.total, back.wroteNothing]
        }),
        { autoAccept: false, editedFiles: "template" },
      )
      expect<unknown>(seen).toEqual([1, 0, undefined])
    })

    it("keeps saying so across a reload of the runbook, which lets go of the files it held", async () => {
      const seen = await withEngine(
        WITH_FIELD,
        Effect.gen(function* () {
          const rb = yield* opened()
          const next = yield* wroteNothing(rb)
          const before = yield* rb.state
          yield* rb.reload(`${WITH_FIELD}\n\nA line after the block.\n`)
          const after = yield* rb.rendered(before)
          return [flags(next), flags(after)]
        }),
        { autoAccept: true, editedFiles: "ask" },
      )
      expect<unknown>(seen).toEqual([
        [2, undefined, true],
        [undefined, undefined, true],
      ])
    })

    it.each([
      ["only the files the person changed", { main: "two", extra: "f" }, true],
      ["a file they didn't change too", { main: "two", extra: "f", more: "n" }, undefined],
    ] as const)(
      "with auto-accept off, under mine, keeps the files a person changed, and says a change that would write %s wrote nothing only when it writes no other file",
      async (_, values, said) => {
        const seen = await withEngine(
          WITH_FIELD,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* edited(rb)
            yield* rb.set(values)
            const next = yield* rb.rendered(yield* rb.state)
            return [next.kept, next.wroteNothing, yield* rb.runs]
          }),
          { autoAccept: false, editedFiles: "mine" },
        )
        expect<unknown>(seen).toEqual([2, said, 1])
      },
    )

    it("says nothing of an agent's change that would write only files the person changed", async () => {
      const seen = await withEngine(
        WITH_FIELD,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* edited(rb)
          yield* asAgent(rb.set({ main: "two", extra: "f" }))
          const next = yield* rb.rendered(yield* rb.state)
          return [flags(next), yield* rb.runs]
        }),
        { autoAccept: true, editedFiles: "mine", agentAccess: true },
      )
      expect<unknown>(seen).toEqual([[undefined, 2, undefined], 1])
    })

    it("says nothing once Accept all's run, past an agent's change, holds the files the person changed", async () => {
      const seen = await withEngine(
        WITH_FIELD,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* edited(rb)
          yield* asAgent(rb.set({ more: "n" }))
          yield* rb.set({ main: "two", extra: "f" })
          const shown = yield* rb.rendered(yield* rb.state)
          const before = yield* rb.state
          expect((yield* rb.start(shown.version))._tag).toBe("Started")
          yield* rb.wait
          const ran = yield* rb.rendered(before)
          return [shown.waits, flags(ran), yield* rb.read("more.txt"), yield* rb.runs]
        }),
        { autoAccept: true, editedFiles: "ask", agentAccess: true },
      )
      expect<unknown>(seen).toEqual(["agentChange", [2, undefined, undefined], "n\n", 2])
    })
  })

  describe("a reset block's next files, by who changed what it reads", () => {
    const AGENT_ON: SettingsChange = {
      autoAccept: true,
      editedFiles: "ask",
      agentAccess: true,
      confirmAgentRuns: false,
    }

    const generatedThenReset = (rb: Commands) =>
      Effect.gen(function* () {
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
        yield* rb.reset
        return yield* rb.state
      })

    const BY = [
      ["an agent's", "agentChange", asAgent],
      ["a person's", "blockReset", <A, E, R>(change: Effect.Effect<A, E, R>) => change],
    ] as const

    it.each(BY)(
      "waits on %s change after the reset as %s, writing nothing",
      async (_, waits, by) => {
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            const reset = yield* generatedThenReset(rb)
            yield* by(rb.set({ main: "two" }))
            const after = yield* rb.rendered(reset)
            yield* Effect.yieldNow
            return [after.waits, yield* rb.runs, yield* rb.read("main.txt")]
          }),
          AGENT_ON,
        )
        expect<unknown>(seen).toEqual([waits, 1, "one\n"])
      },
    )

    it.each(
      BY.flatMap(([who, , by]) =>
        (["Accept all", "Update as it is"] as const).map((how) => [who, how, by] as const),
      ),
    )(
      "writes %s change after the reset at the person's %s, and the block is done",
      async (_, how, by) => {
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            const reset = yield* generatedThenReset(rb)
            yield* by(rb.set({ main: "two" }))
            const after = yield* rb.rendered(reset)
            const started = yield* how === "Accept all" ? rb.start(after.version) : rb.start()
            const done = yield* rb.wait
            return [started._tag, done.status, yield* rb.read("main.txt"), yield* rb.runs]
          }),
          AGENT_ON,
        )
        expect<unknown>(seen).toEqual(["Started", { _tag: "Done", outcome: "success" }, "two\n", 2])
      },
    )

    it("still waits on an agent's change made before the reset as the agent's", async () => {
      const seen = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          const first = yield* rb.state
          yield* asAgent(rb.set({ main: "two" }))
          const before = yield* rb.rendered(first)
          yield* rb.reset
          yield* rb.rendered()
          yield* Effect.yieldNow
          const after = yield* rb.getNextFiles
          return [before.waits, after.waits, yield* rb.runs, yield* rb.read("main.txt")]
        }),
        AGENT_ON,
      )
      expect<unknown>(seen).toEqual(["agentChange", "agentChange", 1, "one\n"])
    })

    it.each(["mine", "ask"] as const)(
      "under %s with auto-accept on, starts no run for a person's change after the reset that would write only files they changed, and says nothing of writing nothing",
      async (choice) => {
        const seen = await withEngine(
          WITH_FIELD,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.set({ extra: "e" })
            const reset = yield* generatedThenReset(rb)
            yield* rb.write("main.txt", "mine\n")
            yield* rb.write("extra.txt", "mine too\n")
            yield* rb.set({ main: "two", extra: "f" })
            const after = yield* rb.rendered(reset)
            yield* Effect.yieldNow
            return [
              after.waits,
              after.kept,
              after.wroteNothing,
              yield* rb.runs,
              yield* rb.read("main.txt"),
            ]
          }),
          { autoAccept: true, editedFiles: choice },
        )
        expect<unknown>(seen).toEqual(
          choice === "mine"
            ? [undefined, 2, undefined, 1, "mine\n"]
            : ["blockReset", undefined, undefined, 1, "mine\n"],
        )
      },
    )

    it.each([
      [
        "after a reset, with instruction mode turned on after it",
        "instructionMode",
        true,
        { autoAccept: true },
        "instructionMode",
      ],
      [
        "after a reset, with auto-accept off",
        "blockReset",
        true,
        { autoAccept: false },
        "blockReset",
      ],
      [
        "with no reset and auto-accept on",
        "nothing: it is written",
        false,
        { autoAccept: true },
        undefined,
      ],
    ] as const)("waits on a person's change %s as %s", async (_, __, reset, settings, waits) => {
      const seen = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const store = yield* SettingsStore
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          if (reset) yield* rb.reset
          const before = yield* rb.state
          yield* rb.set({ main: "two" })
          yield* settled(rb, before)
          if (waits === "instructionMode") yield* store.change({ instructionMode: true })
          return [(yield* rb.getNextFiles).waits, yield* rb.read("main.txt")]
        }),
        { ...settings, editedFiles: "ask" },
      )
      expect<unknown>(seen).toEqual([waits, waits === undefined ? "two\n" : "one\n"])
    })

    it.each(
      BY.flatMap(([who, waits, by]) =>
        (["opened as a person opens it", "opened and trusted, and nothing else"] as const).map(
          (open) => [who, open, waits, by] as const,
        ),
      ),
    )("waits on %s first change to a saved reset block, %s, as %s", async (_, open, waits, by) => {
      const machine = machineOf(RUNBOOK_TEXT)
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          yield* generatedThenReset(yield* opened())
        }),
        AGENT_ON,
        machine,
      )
      const seen = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb =
            open === "opened as a person opens it"
              ? yield* opened()
              : yield* Effect.gen(function* () {
                  const result = yield* engine.openSession({ path: RUNBOOK })
                  if (result._tag !== "Opened") throw new Error("The runbook did not open.")
                  const { session, trust } = result.session
                  yield* engine.trustSession({ session, hash: trust.hash })
                  return yield* commandsFor(session, trust.hash)
                })
          const was = yield* rb.rendered()
          yield* by(rb.set({ main: "two" }))
          const after = yield* rb.rendered({ _tag: "Rendered", version: was.version })
          return [after.waits, yield* rb.runs, yield* rb.read("main.txt")]
        }),
        AGENT_ON,
        machine,
      )
      expect<unknown>(seen).toEqual([waits, 0, "one\n"])
    })
  })

  describe("a block whose run a session the app cannot encrypt forgot", () => {
    const generate = (rb: Commands) =>
      Effect.gen(function* () {
        yield* rb.set({ extra: "e", token: "t" })
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
      })

    /** Generates, then runs again once the app can no longer encrypt, and edits one file. */
    const forgotten = async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      let available = true
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* generate(rb)
          available = false
          yield* rb.start()
          yield* rb.wait
          yield* rb.write("main.txt", "mine\n")
          yield* rb.close
        }),
        {},
        machine,
        { cipher: { available: () => available } },
      )
      expect(genRows(machine, "run")).toEqual([])
      expect(genRows(machine, "owned")).toHaveLength(1)
      return machine
    }

    it.each(CHOICES)(
      "comes back reset, knowing its files, and under %s treats each as before",
      async (choice) => {
        const machine = await forgotten()
        const seen = await withEngine(
          RUNBOOK_TEXT,
          Effect.gen(function* () {
            const rb = yield* opened()
            yield* rb.set({ main: "two", extra: "", token: "u" })
            const next = yield* settled(rb, yield* rb.state)
            const read = (file: string) =>
              Effect.flatMap(rb.exists(file), (there) =>
                there ? rb.read(file) : Effect.succeed(undefined),
              )
            const files = Effect.all([read("main.txt"), read("extra.txt"), read("token.txt")])
            const status = (yield* rb.wait).status._tag
            const before = yield* files
            yield* rb.start(next.version)
            yield* rb.wait
            return {
              status,
              before,
              marks: next.files.map(({ path, change, edited, state }) => [
                path,
                change,
                edited,
                state,
              ]),
              waits: next.waits,
              after: yield* files,
            }
          }),
          { autoAccept: true, editedFiles: choice },
          machine,
        )
        const forgot = ["mine\n", "e\n", "t\n"]
        const listed = (state?: string) =>
          [
            ["extra.txt", "deleted"],
            ["main.txt", "modified"],
            ["token.txt", "modified"],
          ].map(([path, change]) => [path, change, "untracked", state])
        expect<unknown>(seen).toEqual({
          status: "Idle",
          before: forgot,
          ...{
            template: {
              marks: listed(),
              waits: "blockReset",
              after: ["two\n", undefined, "u\n"],
            },
            mine: { marks: listed("kept"), waits: undefined, after: forgot },
            ask: { marks: listed(), waits: "blockReset", after: forgot },
          }[choice],
        })
      },
    )

    const opening = (
      machine: Machine,
      act: (rb: Commands) => ReturnType<typeof generate>,
      available = true,
    ) =>
      withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* act(rb)
          yield* rb.close
        }),
        { autoAccept: false },
        machine,
        { cipher: { available: () => available } },
      )

    /** What each file is marked as once the values change all three. */
    const marksAfterChange = (machine: Machine) =>
      withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.set({ main: "two", extra: "", token: "u" })
          // A block that came back as new shows its next files only once it has run.
          const was = yield* rb.state
          if (was === undefined) yield* rb.start()
          const next = yield* was === undefined ? rb.rendered() : settled(rb, was)
          return next.files.map(({ path, edited }) => [path, edited])
        }),
        { autoAccept: true, editedFiles: "ask" },
        machine,
      )

    const marked = (main: string, token = main) => [
      ["main.txt", main],
      ["token.txt", token],
    ]

    it("still knows its files after a session that can encrypt and another that cannot", async () => {
      const machine = await forgotten()
      // Closed before its files were read, so the ownership is saved as restored: with no hashes.
      await withEngine(
        RUNBOOK_TEXT,
        heldOpenRead(() => Effect.void),
        {},
        machine,
      )
      await opening(machine, (rb) => Effect.andThen(rb.start(), Effect.asVoid(rb.wait)), false)
      expect(genRows(machine, "run")).toEqual([])
      expect<unknown>(await marksAfterChange(machine)).toEqual([
        ["extra.txt", "untracked"],
        ...marked("untracked"),
      ])
    })

    const owning = async (fields: (output: string) => object) => {
      const machine = await forgotten()
      for (const row of machine.database.events()) {
        if (row.block !== "gen" || row.kind !== "owned") continue
        const { output } = JSON.parse(Option.getOrThrow(testPlaintext(row.payload)))
        const owned = { output: "", files: [], ...fields(output) }
        machine.database.put({ ...row, payload: testCiphertext(JSON.stringify(owned)) })
      }
      return machine
    }

    it("comes back as new from a row with no output and no seed", async () => {
      const machine = await owning(() => ({}))
      const seen = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.set({ extra: "" })
          return [(yield* rb.wait).status._tag, yield* rb.state]
        }),
        { autoAccept: false },
        machine,
      )
      expect<unknown>(seen).toEqual(["Idle", undefined])
    })

    it.each<[string, object, ReadonlyArray<ReadonlyArray<string>>]>([
      ["", {}, marked("untracked", "wasThere")],
      [" of a list that was cut", { cut: true }, marked("untracked")],
    ])("knows the file a row seeds%s", async (_, cut, marks) => {
      const machine = await owning((output) => ({ seeded: [`${output}/main.txt`], ...cut }))
      expect<unknown>(await marksAfterChange(machine)).toEqual(marks)
    })

    it("takes a row's seed over the files of the run saved beside it, which may be cut", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      await opening(machine, generate)
      for (const row of machine.database.events()) {
        if (row.block !== "gen" || row.kind !== "owned") continue
        const { output } = JSON.parse(Option.getOrThrow(testPlaintext(row.payload)))
        const owned = { output: "", files: [], seeded: [`${output}/main.txt`] }
        machine.database.put({ ...row, payload: testCiphertext(JSON.stringify(owned)) })
      }
      expect<unknown>(await marksAfterChange(machine)).toEqual(marked("untracked", "wasThere"))
    })

    it.each(["Done", "Reset"])(
      "takes no file past a %s run's cut list for one that was there",
      async (tag) => {
        const machine = machineOf(RUNBOOK_TEXT)
        await opening(machine, generate)
        for (const row of machine.database.events()) {
          if (row.block !== "gen") continue
          if (row.kind === "owned") machine.database.drop(row)
          if (row.kind !== "run") continue
          const run = JSON.parse(Option.getOrThrow(testPlaintext(row.payload)))
          const files = run.files.filter(({ path }: { path: string }) => path.endsWith("main.txt"))
          const cut = { ...run, _tag: tag, files, filesTruncated: true }
          machine.database.put({ ...row, payload: testCiphertext(JSON.stringify(cut)) })
        }
        expect<unknown>(await marksAfterChange(machine)).toEqual(marked("untracked"))
      },
    )

    it.each([
      ["is of an older version", { version: 1 }],
      ["was saved before its script changed", { runbookHash: "another" }],
    ] as const)("comes back as new where its saved run %s", async (_, change) => {
      const machine = machineOf(RUNBOOK_TEXT)
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* generate(rb)
          yield* rb.close
        }),
        {},
        machine,
      )
      for (const row of machine.database.events())
        if (row.block === "gen" && row.kind === "run") machine.database.put({ ...row, ...change })
      const seen = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.set({ extra: "" })
          const status = (yield* rb.wait).status._tag
          const shown = yield* rb.state
          yield* rb.start()
          yield* rb.wait
          return { status, shown, extra: yield* rb.exists("extra.txt") }
        }),
        { autoAccept: false },
        machine,
      )
      expect(seen).toEqual({ status: "Idle", shown: undefined, extra: true })
    })
  })

  describe("an agent's change waiting where the block's saved run is gone", () => {
    const AGENTS: SettingsChange = {
      autoAccept: true,
      editedFiles: "template",
      agentAccess: true,
      confirmAgentRuns: false,
    }

    const waiting = async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* asAgent(rb.set({ main: "agent" }))
          yield* rb.rendered()
          yield* rb.close
        }),
        AGENTS,
        machine,
      )
      return machine
    }

    const reopened = (machine: Machine) =>
      withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.set({ extra: "person" })
          const next = yield* settled(rb, yield* rb.state)
          return [next.waits, yield* rb.read("main.txt"), yield* rb.runs]
        }),
        AGENTS,
        machine,
      )

    it("still waits after a session the app cannot encrypt forgot the run", async () => {
      const machine = await waiting()
      let available = true
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened()
          available = false
          yield* engine.markDone({ session: rb.session, block: blockId("gen"), done: true })
          yield* rb.close
        }),
        AGENTS,
        machine,
        { cipher: { available: () => available } },
      )
      expect(genRows(machine, "run")).toEqual([])
      expect<unknown>(await reopened(machine)).toEqual(["agentChange", "one\n", 0])
    })

    it("asks for nothing more where the saved run is left out because its script changed", async () => {
      const machine = await waiting()
      for (const row of machine.database.events())
        if (row.block === "gen" && row.kind === "run")
          machine.database.put({ ...row, runbookHash: "another" })
      const seen = await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const engine = yield* Engine
          const rb = yield* opened()
          yield* Effect.yieldNow
          const block = asTask(
            yield* engine.getBlock({ session: rb.session, block: blockId("gen") }),
          )
          const shown = yield* rb.state
          yield* rb.start()
          yield* rb.wait
          return {
            status: block.status._tag,
            approval: block.approval,
            shown,
            main: yield* rb.read("main.txt"),
          }
        }),
        AGENTS,
        machine,
      )
      expect(seen).toEqual({
        status: "Idle",
        approval: undefined,
        shown: undefined,
        main: "agent\n",
      })
    })
  })

  describe("an agent's change waiting when the session is closed", () => {
    const AGENTS: SettingsChange = {
      autoAccept: true,
      editedFiles: "template",
      agentAccess: true,
      confirmAgentRuns: false,
    }

    const session = <A, E>(
      machine: Machine,
      use: (
        rb: Commands,
      ) => Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem | SettingsStore>,
      settings: SettingsChange = AGENTS,
    ) =>
      withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          const result = yield* use(rb)
          yield* rb.close
          return result
        }),
        settings,
        machine,
      )

    const generated = (rb: Commands) =>
      Effect.gen(function* () {
        yield* rb.start()
        yield* rb.wait
        yield* rb.rendered()
      })

    const marks = (machine: Machine) =>
      genRows(machine, "owned").map(({ agentChange }) => agentChange)

    const changesExtra = (rb: Commands) =>
      Effect.gen(function* () {
        const was = yield* rb.rendered()
        yield* rb.set({ extra: "person" })
        return yield* settled(rb, { _tag: "Rendered", version: was.version })
      })

    const waiting = async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      await session(machine, (rb) =>
        Effect.gen(function* () {
          yield* generated(rb)
          yield* asAgent(rb.set({ main: "agent" }))
          yield* rb.rendered()
        }),
      )
      expect(marks(machine)).toEqual([true])
      return machine
    }

    it("still waits as the agent's, and the person's change of another field writes nothing of it", async () => {
      const machine = await waiting()
      await session(machine, (rb) =>
        Effect.gen(function* () {
          const held = yield* changesExtra(rb)
          expect([held.waits, yield* rb.read("main.txt"), yield* rb.runs]).toEqual([
            "agentChange",
            "one\n",
            0,
          ])
          expect(yield* rb.exists("extra.txt")).toBe(false)
          yield* rb.start(held.version)
          yield* rb.wait
          expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual([
            "agent\n",
            "person\n",
          ])
        }),
      )
    })

    it.each([
      ["accepted", "Done"],
      ["run", "Done"],
      ["run that failed, writing no file", "Failed"],
    ] as const)("is gone from the row once %s, and after opening again", async (how, ended) => {
      const machine = await waiting()
      await session(machine, (rb) =>
        Effect.gen(function* () {
          const next = yield* rb.rendered()
          if (ended === "Failed") failNextRender = "It broke."
          yield* how === "accepted" ? rb.start(next.version) : rb.start()
          expect((yield* rb.wait).status._tag).toBe(ended)
        }),
      )
      expect(marks(machine)).toEqual([undefined])
      await session(machine, (rb) =>
        Effect.gen(function* () {
          const was = yield* rb.rendered()
          yield* rb.set({ extra: "person" })
          const next = yield* settled(rb, { _tag: "Rendered", version: was.version })
          expect(next.waits).toBe(ended === "Done" ? undefined : "lastRunFailed")
        }),
      )
    })

    it("is kept for a block that wrote no file yet", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      await session(machine, (rb) =>
        Effect.gen(function* () {
          failNextRender = "It broke."
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* asAgent(rb.set({ main: "agent" }))
        }),
      )
      expect(genRows(machine, "owned")).toEqual([{ output: "", files: [], agentChange: true }])
      await session(machine, (rb) =>
        Effect.gen(function* () {
          const held = yield* changesExtra(rb)
          expect([held.waits, yield* rb.exists("main.txt")]).toEqual(["agentChange", false])
        }),
      )
    })

    it("is kept for a block whose ownership is only seeded, which stays seeded", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      const output = await savedWithout(machine, () => Effect.void)
      await withEngine(
        RUNBOOK_TEXT,
        heldOpenRead((rb) => asAgent(rb.set({ main: "agent", extra: "" }))),
        AGENTS,
        machine,
      )
      const seeded = ["extra.txt", "main.txt"].map((file) => `${output}/${file}`)
      expect(genRows(machine, "owned")).toEqual([
        { output: "", files: [], seeded, agentChange: true },
      ])
      await session(machine, (rb) =>
        Effect.gen(function* () {
          const next = yield* rb.rendered()
          expect([next.waits, rb.listed(next).map(([at]) => at), next.edited]).toEqual([
            "agentChange",
            ["extra.txt", "main.txt"],
            2,
          ])
          expect(yield* rb.read("main.txt")).toBe("one\n")
        }),
      )
    })

    it("is kept for a reset block", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      await session(machine, (rb) =>
        Effect.gen(function* () {
          yield* generated(rb)
          yield* rb.reset
          yield* asAgent(rb.set({ main: "agent" }))
          yield* rb.rendered()
        }),
      )
      await session(machine, (rb) =>
        Effect.gen(function* () {
          const held = yield* changesExtra(rb)
          expect([held.waits, yield* rb.read("main.txt"), yield* rb.runs]).toEqual([
            "agentChange",
            "one\n",
            0,
          ])
        }),
      )
    })

    it("is read as none from a row without it", async () => {
      const machine = await waiting()
      for (const row of machine.database.events()) {
        if (row.block !== "gen" || row.kind !== "owned") continue
        const { agentChange: _, ...owned } = JSON.parse(
          Option.getOrThrow(testPlaintext(row.payload)),
        )
        machine.database.put({ ...row, payload: testCiphertext(JSON.stringify(owned)) })
      }
      await session(machine, (rb) =>
        Effect.gen(function* () {
          expect((yield* rb.rendered()).waits).toBe("noPersonChange")
        }),
      )
    })

    it.each([
      ["damaged", "agentChange", { payload: new Uint8Array([0]) }],
      ["refused by the schema", "agentChange", { payload: testCiphertext('{"output":1}') }],
      ["of a newer version", "agentChange", { version: 3 }],
      ["of an older version", "agentChange", { version: 1 }],
      ["not there", undefined, undefined],
    ] as const)("reads a row that is %s as waiting on %p", async (_, waits, change) => {
      const machine = machineOf(RUNBOOK_TEXT)
      await session(machine, generated)
      for (const row of machine.database.events()) {
        if (row.block !== "gen" || row.kind !== "owned") continue
        if (change === undefined) machine.database.drop(row)
        else machine.database.put({ ...row, ...change })
      }
      await session(machine, (rb) =>
        Effect.gen(function* () {
          const next = yield* changesExtra(rb)
          expect([next.waits, yield* rb.exists("extra.txt")]).toEqual([waits, waits === undefined])
        }),
      )
    })

    // The database takes `writes` more rows and then nothing, and no file is copied from then on.
    const stopping = (machine: Machine, writes: number) => {
      let left = -1
      const { database, files } = machine
      return {
        machine: {
          database,
          files: {
            ...files,
            copyFile: (from: string, to: string) =>
              left === 0 ? Effect.never : files.copyFile(from, to),
          },
        },
        stop: Effect.sync(() => {
          left = writes
          database.refuseEvent((row) => {
            if (row.kind === "overview") return false
            left -= 1
            if (left === 0) {
              database.failing.add("putEvent")
              database.failing.add("deleteEvent")
            }
            return false
          })
        }),
        restart: () => database.failing.clear(),
      }
    }

    const savedMain = (machine: Machine) =>
      machine.database
        .events()
        .flatMap((row) =>
          row.kind === "values" && row.block === "cfg"
            ? [JSON.parse(Option.getOrThrow(testPlaintext(row.payload))).values.main]
            : [],
        )

    it.each([1, 2])(
      "saves no agent's value unmarked when the database stops after %i rows of the agent's change",
      async (writes) => {
        const machine = machineOf(RUNBOOK_TEXT)
        const crash = stopping(machine, writes)
        await session(crash.machine, (rb) =>
          Effect.gen(function* () {
            yield* generated(rb)
            yield* crash.stop
            yield* asAgent(rb.set({ main: "agent" }))
          }),
        )
        crash.restart()
        expect([marks(machine), JSON.stringify(savedMain(machine)).includes("agent")]).toEqual([
          [true],
          writes === 2,
        ])
        await session(machine, (rb) =>
          Effect.gen(function* () {
            yield* rb.set({ extra: "person" })
            yield* rb.rendered()
            yield* rb.confirm
            expect([yield* rb.read("main.txt"), yield* rb.exists("extra.txt")]).toEqual([
              "one\n",
              false,
            ])
          }),
        )
      },
    )

    it.each([1, 2, 3, 4])(
      "reopens no agent's value unwritten and unmarked under a Done run when the database stops after %i rows of the Accept",
      async (writes) => {
        const machine = machineOf(RUNBOOK_TEXT)
        const crash = stopping(machine, writes)
        await session(crash.machine, (rb) =>
          Effect.gen(function* () {
            yield* generated(rb)
            yield* asAgent(rb.set({ main: "agent", extra: "new" }))
            const next = yield* rb.rendered()
            yield* crash.stop
            yield* rb.start(next.version)
            yield* writes > 2 ? Effect.asVoid(rb.wait) : Effect.yieldNow
          }),
        )
        crash.restart()
        const owned: ReadonlyArray<readonly [string, string]> = genRows(machine, "owned")[0].files
        await session(machine, (rb) =>
          Effect.gen(function* () {
            const { status } = asTask(
              yield* (yield* Engine).getBlock({ session: rb.session, block: blockId("gen") }),
            )
            const next = yield* rb.rendered()
            const unwritten = (yield* rb.read("main.txt")) === "one\n"
            expect(status._tag === "Done" && unwritten && next.waits !== "agentChange").toBe(false)
            for (const [path] of owned) expect(yield* rb.exists(path)).toBe(true)
          }),
        )
      },
    )

    it("saves no mark for a person's change that waits", async () => {
      const machine = machineOf(RUNBOOK_TEXT)
      await session(
        machine,
        (rb) =>
          Effect.gen(function* () {
            yield* generated(rb)
            yield* rb.set({ main: "two" })
            expect((yield* rb.rendered()).waits).toBe("autoAcceptOff")
          }),
        { ...AGENTS, autoAccept: false },
      )
      expect(marks(machine)).toEqual([undefined])
    })
  })
})
