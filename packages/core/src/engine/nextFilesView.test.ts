/**
 * A task's next files (`ShownView.nextFiles`, `GetNextFiles`) through the
 * engine: when a task that renders its output shows them, what they list
 * against its output folder, that an Update that names them writes what
 * they list and nothing else, that a person's edit there is read again
 * before it is written over, where the render goes, and what an agent may
 * read and do.
 */
import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  type RootedPath,
  TaskFailed,
  type TaskEvent,
} from "@runbooks/blocks-core/contract"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import {
  type ApprovalId,
  Caller,
  Forbidden,
  LIMITS,
  NextFiles,
  type NextFilesState,
  NextFilesVersion,
  type SessionId,
  type SettingsChange,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** Each folder a `Writer` rendered into, in order. */
const rendersInto: string[] = []

/** While set, each render waits for it, so a test sees its next files `Rendering`. */
let renderGate: Deferred.Deferred<void> | undefined

/** While set, the next render fails with its text, and only that one: the next after it renders. */
let failNextRender: string | undefined

/**
 * A task that renders, for each value it reads that is not empty, the file
 * `<name>.txt` holding it, into the session's generated folder, as
 * Template renders its template; `fail` fails each render with its text,
 * `many` renders that many files more, `bytes` renders `big.bin` of that many
 * bytes, `blank` renders `blank.txt` of that many empty lines and then the value
 * of `main`, `hang` makes its run wait, once it wrote, until it is stopped, and `stamp` renders `stamp.txt`
 * holding how many renders there have been, so no two renders are the same. Its run writes the files of
 * the engine's render it lists (`TaskInput.rendered`), and removes what it says to.
 */
const writer = defineTask({
  name: "Writer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({
    fail: Schema.optionalKey(Schema.String),
    many: Schema.optionalKey(Schema.Number),
    stamp: Schema.optionalKey(Schema.Boolean),
    bytes: Schema.optionalKey(Schema.Number),
    blank: Schema.optionalKey(Schema.Number),
    hang: Schema.optionalKey(Schema.Boolean),
  }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      if (renderGate !== undefined) yield* Deferred.await(renderGate)
      rendersInto.push(into)
      if (failNextRender !== undefined) {
        const message = failNextRender
        failNextRender = undefined
        return yield* new TaskFailed({ message })
      }
      if (p.fail !== undefined) return yield* new TaskFailed({ message: p.fail })
      for (const [name, value] of reads.values) {
        const text = JSON.stringify(Redacted.value(value)).slice(1, -1)
        if (text !== "") yield* Effect.orDie(fs.writeFile(`${into}/${name}.txt`, `${text}\n`))
      }
      for (let i = 0; i < (p.many ?? 0); i++)
        yield* Effect.orDie(fs.writeFile(`${into}/many/${i}.txt`, "x"))
      if (p.stamp === true)
        yield* Effect.orDie(fs.writeFile(`${into}/stamp.txt`, `${rendersInto.length}\n`))
      // So many empty lines, then the value `main` holds, which a change to it moves to another line.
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
        // A run that never ends after it wrote: a test stops it.
        return p.hang === true
          ? Stream.concat(Stream.fromIterable(events), Stream.never)
          : Stream.fromIterable(events)
      }),
    ),
  instruction: () => [],
})

/**
 * A task that renders its output but, against its contract, names no `output`
 * path: a fault in Runbooks, which no runbook can cause.
 */
const unplaced = defineTask({
  name: "Unplaced",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files"],
  outputs: () => ({}),
  paths: () => ({}) as { readonly output: RootedPath },
  renderOutput: () => Effect.void,
  run: () => Stream.empty,
  instruction: () => [],
})

const REGISTRY = { ...TOY_REGISTRY, Writer: writer, Unplaced: unplaced }

/** A toy form's block, its fields written as YAML lines. */
const form = (open: string, fields: ReadonlyArray<string>) =>
  [open, "```yaml", ...fields, "```", "</Form>"].join("\n")

/** `main` and `extra`, both with a default, and a sensitive `token` with none. */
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

/** A machine whose files and sessions outlive one start of the engine, as the app's do. */
interface Machine {
  readonly files: FileSystemShape
  readonly database: MemorySessionDatabase
}

/** A machine holding `runbook`. */
const machineOf = (runbook: string): Machine => ({
  files: testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]),
  database: memorySessionDatabase(),
})

/**
 * `program` against an engine over `runbook`, with `settings` as a person set
 * them: on a machine of its own, or one a test starts the engine on again.
 */
const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem>,
  settings: SettingsChange = {},
  machine: Machine = machineOf(runbook),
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
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database: machine.database })),
      Effect.provide(Layer.succeed(FileSystem, machine.files)),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )

/** What `get` gives once `done` holds of it, polling each millisecond. Dies after five seconds. */
const eventually = <A, E, R>(get: Effect.Effect<A, E, R>, done: (got: A) => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 5000; tries++) {
      const got = yield* get
      if (done(got)) return got
      yield* Effect.sleep("1 millis")
    }
    return yield* Effect.die(new Error(`It never came: ${JSON.stringify(yield* get)}`))
  })

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

/**
 * The runbook's session, opened and, unless `trusted` is false, trusted
 * with its form submitted, and the commands a test sends it.
 */
const opened = (trusted = true) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const result = yield* engine.openSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session, trust } = result.session
    if (trusted) {
      yield* engine.trustSession({ session, hash: trust.hash })
      // Submitted, the form's values reach `gen` live, as a Template's own form's do.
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
    /** The next files `gen` shows now. */
    const state = Effect.map(
      engine.getSession({ session }),
      (view): NextFilesState | undefined =>
        view.shown.find((shown) => shown.index === 1)?.nextFiles,
    )
    /** `gen`'s next files once they are rendered at a version other than `not`'s. */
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
      /** Each file `gen`'s next files list, as `[path, change, lines as "kind text"]`. */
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
      /** Counts the form's values as an agent reviewed them. */
      confirm: engine.confirmValues(target("cfg")),
      /** Runs `gen`, sending `nextFilesVersion` if given, and gives what RunBlock answered. */
      start: (nextFilesVersion?: NextFilesVersion) =>
        engine.runBlock({
          ...target("gen"),
          ...(nextFilesVersion === undefined ? {} : { nextFilesVersion }),
        }),
      wait: Effect.map(
        engine.waitForBlock({ ...target("gen"), timeoutMillis: 5_000 }),
        ({ block }) => asTask(block),
      ),
      reset: engine.resetBlock(target("gen")),
      /** The approval `gen` awaits, if any. */
      approval: Effect.map(engine.getBlock(target("gen")), (view) => asTask(view).approval),
      resolve: (approval: ApprovalId, approve: boolean) =>
        engine.resolveApproval({ session, approval, approve }),
      /** How many runs of `gen` have started. */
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
      /** Each approval answered or withdrawn, and whether it was approved. */
      resolved: Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (page) =>
        page.events.flatMap(({ event }) =>
          event._tag === "ApprovalResolved" ? [[event.approval, event.approved] as const] : [],
        ),
      ),
      read: (file: string) => fs.readFile(`${output}/${file}`),
      exists: (file: string) => fs.exists(`${output}/${file}`),
      write: (file: string, text: string) => fs.writeFile(`${output}/${file}`, text),
      getNextFiles: engine.getNextFiles(target("gen")),
      getSession: engine.getSession({ session }),
      close: engine.closeSession({ session }),
      folderExists: (folder: string) => fs.exists(folder),
    }
  })

/** A version no next files were given. */
const NEVER = Schema.decodeSync(NextFilesVersion)("0".repeat(32))

describe("a task's next files", () => {
  it("are none before its first run, then what Update would change: none just after a run, then each change a value makes", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        expect(yield* rb.state).toBeUndefined()
        expect(yield* Effect.flip(rb.getNextFiles)).toMatchObject({ _tag: "NoNextFiles" })
        // Generate: no version, the run renders as it starts.
        expect((yield* rb.start())._tag).toBe("Started")
        expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* rb.read("main.txt")).toBe("one\n")
        // Nothing to change: every file is there as Update would write it.
        const same = yield* rb.rendered()
        expect([same.files, same.total, same.folder]).toEqual([[], 0, rb.output])
        // A value changes: the next files say what Update would write, and nothing is written.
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
        // Update writes them, and then there is nothing to change again.
        expect((yield* rb.start(next.version))._tag).toBe("Started")
        expect((yield* rb.wait).status).toEqual({ _tag: "Done", outcome: "success" })
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual([
          "two\n",
          "more\n",
        ])
        // WaitForBlock waits out the render after the run too: they show, and there is nothing to change.
        expect((yield* rb.state)?._tag).toBe("Rendered")
        expect((yield* rb.getNextFiles).files).toEqual([])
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
        // Nothing was written, and the edit shows as what Update would write over.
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
        // While it renders again, and once it has.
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
        // The check fails once, as a render that takes too long does under load: the next render would succeed.
        failNextRender = "The template took over 2 seconds to render, so Runbooks stopped it."
        yield* rb.set({ main: "two" })
        const failed = yield* eventually(rb.state, (got) => got?._tag === "Failed")
        expect(failed).toEqual({
          _tag: "Failed",
          message: "The template took over 2 seconds to render, so Runbooks stopped it.",
        })
        // The window offers Update with no version then. It must not write what nobody saw.
        expect((yield* rb.start())._tag).toBe("Started")
        expect((yield* rb.wait).status).toMatchObject({
          _tag: "Failed",
          error: {
            _tag: "TaskFailed",
            message: "The template took over 2 seconds to render, so Runbooks stopped it.",
          },
        })
        expect(yield* rb.read("main.txt")).toBe("one\n")
        // The run renewed the check: it shows what Update would write now, and Update at that version writes it.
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
    // The render also gives main.txt, so it is a few bytes more.
    const size = LIMITS.maxRenderedBytes + 1
    const text = (bytes: number) => bytes.toLocaleString("en-US")
    /** The size a message says the render reached, and the limit it names. */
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
        // The protocol takes the reply as it is.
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
        // The run's render, the render after it, and the one after the change.
        expect(rendersInto).toHaveLength(3)
        for (const folder of rendersInto)
          expect(folder.startsWith(`/state/${rb.session}/renders/`)).toBe(true)
        const [run, first, last] = rendersInto
        expect([
          yield* rb.folderExists(run ?? ""),
          yield* rb.folderExists(first ?? ""),
          yield* rb.folderExists(last ?? ""),
        ]).toEqual([false, false, true])
        yield* rb.close
        expect(yield* rb.folderExists(last ?? "")).toBe(false)
      }),
    )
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
        // The block is idle again, and what it wrote is still there to compare with.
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
        // A person's edit, which the block that wrote the file must meet again.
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
        // An Update's run: the step it starts in shows none, and the step it ends in renders again.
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

    it("show where the engine is, never a file, a line or whether any differs, and GetNextFiles is the person's only", async () => {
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
          // The same shape whether a file differs or none does.
          expect([nothing, shown?.nextFiles]).toEqual([
            { _tag: "Rendered", version: expect.any(String) },
            { _tag: "Rendered", version: changed.version },
          ])
          expect(JSON.stringify(seen)).not.toContain("s3cret")
          expect(yield* Effect.flip(asAgent(rb.getNextFiles))).toEqual(
            new Forbidden({ command: "GetNextFiles", origin: "agent", reason: "personOnly" }),
          )
        }),
        AGENTS,
      )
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
          // The render the person could see, not one made as it started.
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
          // No later test's render waits for a gate this one left shut.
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
          // Changed before the next files rendered.
          yield* rb.write("main.txt", "one\nmine\n")
          yield* asAgent(rb.set({ main: "two" }))
          yield* rb.wait
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("main.txt")).toBe("one\nmine\n")
          // Changed after: read again, it is shown at a new version, and the agent is refused the same.
          const shown = yield* rb.getNextFiles
          yield* rb.write("main.txt", "one\nmine, again\n")
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("main.txt")).toBe("one\nmine, again\n")
          const again = yield* rb.getNextFiles
          expect(again.version).not.toBe(shown.version)
          expect(rb.listed(again)).toEqual([
            ["main.txt", "modified", ["deletion one", "deletion mine, again", "addition two"]],
          ])
          // The person sees it and updates: what the agent writes over next is the block's own.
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
          // A person's own file, where the render now gives one.
          yield* rb.write("extra.txt", "theirs\n")
          yield* asAgent(rb.set({ extra: "more" }))
          yield* rb.wait
          expect(rb.listed(yield* rb.getNextFiles)).toEqual([
            ["extra.txt", "modified", ["deletion theirs", "addition more"]],
          ])
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("extra.txt")).toBe("theirs\n")
          // Once the block wrote it, a change to it before the render no longer gives it.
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
          // A person's edit to what the block wrote, then the agent resets the block and runs it again.
          yield* rb.write("main.txt", "one\nmine\n")
          yield* asAgent(rb.reset)
          // As for an Update, the agent waits for the block to check what it would write.
          yield* rb.wait
          const refused = { _tag: "Refused", reason: { _tag: "OutputChanged" } } as const
          expect(yield* asAgent(rb.start())).toEqual(refused)
          expect(yield* rb.read("main.txt")).toBe("one\nmine\n")
          // Nothing the agent did let it past: the person's Generate shows the edit, and writes over it once they have.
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
          // It has written main.txt and waits; the person stops it.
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
          // The person's Update names what they see, and writes it.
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
            // The person's own Update reads the edit, and shows it at a new version.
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

describe("auto-accept", () => {
  const ON: SettingsChange = { autoAccept: true }

  /**
   * Once `gen` shows next files at a version other than `not`'s, what it
   * shows when any run auto-accept started has ended: a run it would start
   * starts as the render's step ends, so a test that waits that long sees it.
   */
  const settled = (rb: Effect.Success<ReturnType<typeof opened>>, not?: NextFilesState) =>
    Effect.gen(function* () {
      yield* rb.rendered(not)
      yield* Effect.sleep("50 millis")
      yield* rb.wait
      return yield* rb.rendered()
    })

  it("writes a person's change at once, once the block ran, and then shows nothing to accept", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      Effect.gen(function* () {
        const rb = yield* opened()
        // Never before its first run: Generate writes the first files.
        yield* rb.set({ main: "zero" })
        yield* Effect.sleep("50 millis")
        expect([yield* rb.exists("main.txt"), yield* rb.runs]).toEqual([false, 0])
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

  it("holds a file a person changed since the block wrote it, and writes the rest; the person's Accept then writes it over", async () => {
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
        // Written but the file the person changed, which stays as they left it.
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual(["mine\n", "f\n"])
        expect(yield* rb.runs).toBe(2)
        expect(rb.listed(held)).toEqual([
          ["main.txt", "modified", ["deletion mine", "addition two"]],
        ])
        expect([held.files[0]?.edited, held.edited, held.total]).toEqual([true, 1, 1])
        // Still held at the next change: it is still not as the block wrote it.
        yield* rb.set({ extra: "g" })
        const again = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual(["mine\n", "g\n"])
        expect([again.edited, yield* rb.runs]).toEqual([1, 3])
        // The person's Accept writes what they saw, the file they changed among it.
        expect((yield* rb.start(again.version))._tag).toBe("Started")
        yield* rb.wait
        expect(yield* rb.read("main.txt")).toBe("two\n")
        const accepted = yield* rb.rendered()
        expect([accepted.total, accepted.edited]).toEqual([0, undefined])
        // The block wrote it now, so the next change writes it at once.
        yield* rb.set({ main: "three" })
        yield* settled(rb, yield* rb.state)
        expect(yield* rb.read("main.txt")).toBe("three\n")
      }),
      ON,
    )
  })

  it("holds a file the render no longer gives that a person changed, and removes one they didn't", async () => {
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
        expect(held.files[0]?.edited).toBe(true)
        // Accepted, it goes.
        yield* rb.start(held.version)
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
        // A person's change after it writes nothing either: the agent's would go with it.
        yield* rb.set({ extra: "person" })
        const both = yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.exists("extra.txt"), yield* rb.runs]).toEqual(
          ["one\n", false, 1],
        )
        // The person's Accept writes both.
        yield* rb.start(both.version)
        yield* rb.wait
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual([
          "agent\n",
          "person\n",
        ])
        // Accepted, the agent's change is behind it: a person's next change writes at once.
        yield* rb.rendered()
        yield* rb.set({ extra: "later" })
        yield* settled(rb, yield* rb.state)
        expect(yield* rb.read("extra.txt")).toBe("later\n")
      }),
      { ...ON, agentAccess: true, confirmAgentRuns: false },
    )
  })

  it("writes nothing while it is off, nor in instruction mode", async () => {
    for (const settings of [{ autoAccept: false }, { autoAccept: true, instructionMode: true }]) {
      await withEngine(
        RUNBOOK_TEXT,
        Effect.gen(function* () {
          const rb = yield* opened()
          yield* rb.start()
          yield* rb.wait
          yield* rb.rendered()
          yield* rb.set({ main: "two" })
          const next = yield* settled(rb, yield* rb.state)
          expect([yield* rb.read("main.txt"), next.total, yield* rb.runs]).toEqual(["one\n", 1, 1])
        }),
        settings,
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
        // Changed while auto-accept was off: shown, and not written.
        yield* rb.set({ main: "two" })
        yield* rb.rendered(yield* rb.state)
        // A file the block held for the person, which a session opened again holds still.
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
        expect(after.files[0]?.edited).toBe(true)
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
        // The block's own file is its own still: a change writes it, and holds the person's.
        yield* rb.set({ extra: "g" })
        yield* settled(rb, yield* rb.state)
        expect([yield* rb.read("main.txt"), yield* rb.read("extra.txt")]).toEqual(["mine\n", "g\n"])
      }),
      ON,
      machine,
    )
  })
})
