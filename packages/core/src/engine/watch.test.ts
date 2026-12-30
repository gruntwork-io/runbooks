import path from "node:path"
import { describe, expect, it } from "bun:test"
import {
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Queue,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineForm,
  defineTask,
  RunbookPath,
  type TaskError,
  type TaskEvent,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { type FileFact, NOT_COPIED } from "../document/files.ts"
import { MAX_RUNBOOK_BYTES } from "../document/load.ts"
import { runbookHash } from "../document/parse.ts"
import { FileReadError, FileWatchError, FileWatchLimitError } from "../errors/index.ts"
import { FileSystem, type FileSystemShape, type WatchEvent } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { toyFormSpec, TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask, statusOf } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import {
  Caller,
  type EventEnvelope,
  type Origin,
  SessionId,
  SessionName,
  type SettingsChange,
  type SessionView,
  type WatchMode,
} from "./protocol.ts"
import { WATCH_DEBOUNCE, type Watched, watchSession } from "./watcher.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const sessionName = Schema.decodeSync(SessionName)

type Script = (input: TaskInput) => Stream.Stream<TaskEvent<string>, TaskError>

const printsFile =
  (file: string): Script =>
  (input) =>
    Stream.make({ _tag: "Output", key: "out", value: input.files.get(file) ?? "(none)" })

const gate = () => {
  const taken = Deferred.makeUnsafe<void>()
  const open = Deferred.makeUnsafe<void>()
  const script: Script = () =>
    Stream.fromEffectDrain(Effect.andThen(Deferred.succeed(taken, undefined), Deferred.await(open)))
  return { taken, open, script }
}

const registryWith = (more: Readonly<Record<string, Script>>, readingForm = () => {}) => {
  const scripts: Readonly<Record<string, Script>> = { deploy: printsFile("deploy.sh"), ...more }
  return {
    ...TOY_REGISTRY,
    FileForm: defineForm({
      name: "FileForm",
      since: "0.1.0",
      class: "form",
      props: Schema.Struct({ path: RunbookPath }),
      children: { kind: "none" },
      references: {},
      runbookFiles: (p) => [p.path],
      outputs: () => ({}),
      fields: () => Effect.succeed(toyFormSpec([{ name: "region", type: "string" }])),
    }),
    Form: {
      ...TOY_REGISTRY.Form,
      fields: (...read: Parameters<typeof TOY_REGISTRY.Form.fields>) => {
        readingForm()
        return TOY_REGISTRY.Form.fields(...read)
      },
    },
    Run: defineTask({
      ...TOY_REGISTRY.Run,
      run: (p, input) => scripts[p.command ?? ""]?.(input) ?? Stream.empty,
    }),
    Copies: defineTask({
      ...TOY_REGISTRY.Script,
      name: "Copies",
      outputs: () => ({ out: { sensitive: false } }),
      run: (_p, input) =>
        Stream.make({
          _tag: "Output",
          key: "out",
          value: Option.match(input.runbookFolder?.files ?? Option.none(), {
            onNone: () => "(no copy)",
            onSome: (files) => {
              const lib = files.get("lib.sh")
              return lib === undefined ? "(no lib.sh)" : new TextDecoder().decode(lib.bytes)
            },
          }),
        }),
    }),
  }
}

const runbookOf = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

const RUNBOOK_TEXT = runbookOf(
  '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
  '<Run id="nested" path="scripts/nested.sh" outputs={["out"]} />',
  '<Run id="folder" path="templates" outputs={["out"]} />',
)
const FILES = {
  "/rb/deploy.sh": "echo deploy\n",
  "/rb/scripts/nested.sh": "echo nested\n",
  "/rb/templates/a.txt": "a\n",
}
const FOLDERS = ["/rb", "/rb/scripts", "/rb/templates", "/rb/lib"]

interface Watching {
  readonly calls: Array<{
    readonly paths: ReadonlyArray<string>
    readonly depth?: number
    readonly skipNames?: ReadonlyArray<string>
  }>
  open: number
  runbookReads: number
  runbookReadsRun: number
  readonly reads: Array<string>
  /** What one of the watches reports besides what its files do. */
  readonly besides: Queue.Queue<WatchEvent>
  slowRead?: { readonly path: string; readonly until: Deferred.Deferred<void> }
  /** The next read of `path` answers with what the file held as it began, once `open`. */
  heldRead?: {
    readonly path: string
    readonly taken: Deferred.Deferred<void>
    readonly open: Deferred.Deferred<void>
  }
  /** Runs as each watch starts: a save it makes goes unreported, as one made while a watch scans may. */
  startingWatch?: (paths: ReadonlyArray<string>) => Effect.Effect<void, unknown>
  /** While true, no watch reports a change, as macOS may just after a watch is ready. */
  dropping?: boolean
  /** The first so many of `calls` report nothing more, as a watch whose folder moved. */
  dead?: number
  /** What a look at the runbook's path fails with, in place of what is there. */
  statFails?: FileReadError
  /** When the file at the runbook's path was last changed, in place of the fake's now. */
  mtime?: Date
  /** Which folder is at the runbook's folder path, in place of the fake's one. */
  folderIdentity?: string
  /** The file the runbook's path leads to, in place of itself. */
  leadsTo?: string
  /** What each watch started from now on fails with. */
  failing?: FileWatchLimitError
  /** What a read of the runbook's text fails with. */
  readFails?: FileReadError
  /** Runs once, as soon as the runbook was found at its path. */
  found?: Effect.Effect<void, unknown>
}

interface Options {
  readonly appWatch?: WatchMode
  readonly origin?: Origin
  readonly watchFailsWith?: FileWatchError | FileWatchLimitError
  /** What the watch of the runbook's folder for scripts' copy reports, given what it would. */
  readonly folderWatch?: (
    events: ReturnType<FileSystemShape["watch"]>,
  ) => ReturnType<FileSystemShape["watch"]>
  /** Each event names its file as a file system that ignores case spells it on disk. */
  readonly onDiskCase?: boolean
  readonly runbook?: string
  readonly files?: Readonly<Record<string, string>>
  readonly scripts?: Readonly<Record<string, Script>>
  readonly settings?: SettingsChange
  /** Called each time the fields of a `Form` are read. */
  readonly readingForm?: () => void
}

const withWatch = async <A, E>(
  program:
    | Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem>
    | ((watching: Watching) => Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem>),
  {
    appWatch,
    watchFailsWith,
    folderWatch,
    onDiskCase = false,
    origin = "person",
    runbook = RUNBOOK_TEXT,
    files: initial = FILES,
    scripts = {},
    settings = {},
    readingForm,
  }: Options = {},
) => {
  const inner = testFileSystem({ [RUNBOOK]: runbook, ...initial }, FOLDERS)
  const watching: Watching = {
    calls: [],
    open: 0,
    runbookReads: 0,
    runbookReadsRun: 0,
    reads: [],
    besides: Effect.runSync(Queue.unbounded<WatchEvent>()),
  }
  const heldAt = <Read, Fault>(
    file: string,
    read: Effect.Effect<Read, Fault>,
  ): Effect.Effect<Read, Fault> => {
    const held = watching.heldRead
    if (held?.path !== file) return read
    delete watching.heldRead
    return Effect.tap(read, () =>
      Effect.andThen(Deferred.succeed(held.taken, undefined), Deferred.await(held.open)),
    )
  }
  const files: FileSystemShape = {
    ...inner,
    readFileUpTo: (file, maxBytes) => {
      if (file === RUNBOOK) watching.runbookReads += 1
      return Effect.suspend(() => {
        if (file === RUNBOOK) watching.runbookReadsRun += 1
        if (file === RUNBOOK && watching.readFails !== undefined)
          return Effect.fail(watching.readFails)
        return heldAt(file, inner.readFileUpTo(file, maxBytes))
      })
    },
    readFileBuffer: (file) => {
      watching.reads.push(file)
      const slow = watching.slowRead
      return slow?.path === file
        ? Effect.andThen(Deferred.await(slow.until), inner.readFileBuffer(file))
        : heldAt(file, inner.readFileBuffer(file))
    },
    canonicalPath: (file) =>
      Effect.suspend(() =>
        file === RUNBOOK && watching.leadsTo !== undefined
          ? Effect.succeed(watching.leadsTo)
          : inner.canonicalPath(file),
      ),
    stat: (file) =>
      Effect.suspend(() =>
        file !== RUNBOOK
          ? inner
              .stat(file)
              .pipe(
                Effect.map((stat) =>
                  file === "/rb" && watching.folderIdentity !== undefined
                    ? { ...stat, identity: Option.some(watching.folderIdentity) }
                    : stat,
                ),
              )
          : watching.statFails !== undefined
            ? Effect.fail(watching.statFails)
            : inner.stat(file).pipe(
                Effect.tap(() => {
                  const then = watching.found ?? Effect.void
                  delete watching.found
                  return Effect.orDie(then)
                }),
                Effect.map((stat) => ({ ...stat, mtime: watching.mtime ?? stat.mtime })),
              ),
      ),
    watch: (paths, options) => {
      const nth = watching.calls.push({
        paths: [...paths],
        ...(options?.depth === undefined ? {} : { depth: options.depth }),
        ...(options?.skipNames === undefined ? {} : { skipNames: [...options.skipNames] }),
      })
      const fails = watching.failing ?? watchFailsWith
      if (fails !== undefined) return Stream.fail(fails)
      return Stream.unwrap(
        Effect.andThen(
          Effect.orDie(Effect.suspend(() => watching.startingWatch?.(paths) ?? Effect.void)),
          Effect.sync(() => {
            watching.open += 1
            const reported = inner.watch(paths, options)
            const watched =
              options?.skipNames === undefined ? reported : (folderWatch?.(reported) ?? reported)
            return Stream.merge(watched, Stream.fromQueue(watching.besides)).pipe(
              Stream.filter(
                (event) =>
                  event.type === "ready" ||
                  (watching.dropping !== true && nth > (watching.dead ?? 0)),
              ),
              Stream.map((event) =>
                onDiskCase && event.type !== "ready"
                  ? {
                      ...event,
                      path: path.join(
                        path.dirname(event.path),
                        path.basename(event.path).toUpperCase(),
                      ),
                    }
                  : event,
              ),
              Stream.ensuring(Effect.sync(() => (watching.open -= 1))),
            )
          }),
        ),
      )
    },
  }
  const result = await Effect.runPromise(
    (typeof program === "function" ? program(watching) : program).pipe(
      Effect.provide(
        Engine.layer({
          registry: registryWith(scripts, readingForm),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
          ...(appWatch === undefined ? {} : { watch: appWatch }),
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(Layer.succeed(FileSystem, files)),
      Effect.provideService(Caller, { origin }),
      Effect.provide(TestClock.layer()),
    ),
  )
  return { result, watching }
}

const tick = (millis: number) =>
  Effect.andThen(settle, Effect.andThen(TestClock.adjust(millis), settle))

const followed = (result: { readonly _tag: string; readonly session?: SessionView }) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const files = yield* FileSystem
    const view = result.session
    if (view === undefined) return yield* Effect.die(new Error(`No session: ${result._tag}`))
    const { session } = view
    const target = (block: string) => ({ session, block: blockId(block) })
    const recording = yield* Effect.forkChild(Stream.runCollect(engine.events({ session })))
    yield* settle
    return {
      view,
      trust: Effect.flatMap(engine.getSession({ session }), (now) =>
        engine.trustSession({ session, hash: now.trust.hash }),
      ),
      start: (block: string) => engine.runBlock(target(block)),
      run: (block: string) =>
        Effect.andThen(
          engine.runBlock(target(block)),
          engine.waitForBlock({ ...target(block), timeoutMillis: 5000 }),
        ),
      block: (block: string) => engine.getBlock(target(block)),
      session: engine.getSession({ session }),
      document: engine.getDocument({ session }),
      write: (file: string, text: string) => files.writeFile(file, text),
      remove: (file: string) => files.rm(file),
      close: engine.closeSession({ session }),
      logged: Effect.map(Fiber.join(recording), (events: ReadonlyArray<EventEnvelope>) =>
        events.map(({ event }) => ("block" in event ? `${event._tag} ${event.block}` : event._tag)),
      ),
    }
  })

const opened = (watch: WatchMode | undefined) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const result = yield* engine.openSession({
      path: RUNBOOK,
      ...(watch === undefined ? {} : { watch }),
    })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    return yield* followed(result)
  })

const resumed = (session: SessionId, replacing?: SessionId) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    return yield* followed(
      yield* engine.resumeSession({
        session,
        ...(replacing === undefined ? {} : { replacing }),
      }),
    )
  })

const afterSaves = (rb: Effect.Success<ReturnType<typeof followed>>) =>
  Effect.gen(function* () {
    yield* rb.trust
    yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
    yield* tick(DEBOUNCE)
    const noticed = (yield* rb.block("deploy")).filesOnDisk !== undefined
    yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved.`)
    yield* tick(DEBOUNCE)
    const reloaded = (yield* rb.document).hash !== rb.view.trust.hash
    yield* rb.trust
    return { noticed, reloaded, ran: ranWith(asTask((yield* rb.run("deploy")).block)) }
  })

const AS_OPENED = { _tag: "Shown", value: "echo deploy\n" }
const AFTER_SAVES = {
  off: { noticed: false, reloaded: false, ran: AS_OPENED },
  notice: { noticed: true, reloaded: false, ran: AS_OPENED },
  runbook: { noticed: true, reloaded: true, ran: AS_OPENED },
  runbookAndFiles: {
    noticed: true,
    reloaded: true,
    ran: { ...AS_OPENED, value: "echo deploy v2\n" },
  },
}

const TAKEN_UP = {
  "resumed with nothing open": (before: WatchMode) =>
    Effect.gen(function* () {
      const saved = yield* opened(before)
      yield* saved.close
      return yield* resumed(saved.view.session)
    }),
  "resumed in place of another": (before: WatchMode) =>
    Effect.gen(function* () {
      const saved = yield* opened("off")
      const standing = yield* opened(before)
      yield* saved.close
      return yield* resumed(saved.view.session, standing.view.session)
    }),
  reset: (before: WatchMode) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const standing = yield* opened(before)
      return yield* followed(yield* engine.resetSession({ session: standing.view.session }))
    }),
}

const ranWith = (view: { readonly outputs: Readonly<Record<string, unknown>> }) =>
  view.outputs["out"]

const DEBOUNCE = 300

/** What a watch fails with on Linux past `fs.inotify.max_user_watches`. */
const PAST_LIMIT = new FileWatchLimitError({
  cause: new Error("System limit for number of file watchers reached"),
})

interface SessionByHand {
  readonly name: (file: string) => void
  readonly send: (sequence: number) => Effect.Effect<void>
  readonly watched: ReadonlyArray<ReadonlyArray<string>>
}

const watchingByHand = (
  after: number | undefined,
  test: (session: SessionByHand) => Effect.Effect<void>,
) => {
  const missing: FileFact = { _tag: "Missing" }
  const naming = (file: string) =>
    new Map([[Schema.decodeSync(RunbookPath)(file), missing]] as const)
  const session = Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6")
  const inner = testFileSystem({ [RUNBOOK]: "" }, ["/rb", "/rb/a", "/rb/b"])
  const watched: Array<ReadonlyArray<string>> = []
  const files: FileSystemShape = {
    ...inner,
    watch: (paths, options) => {
      watched.push([...paths])
      return inner.watch(paths, options)
    },
  }
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<EventEnvelope>()
        let named = naming("a/x.sh")
        let last = after
        const byHand: Watched = {
          runbook: RUNBOOK,
          files: () => named,
          lastRead: () => "",
          sequence: () => last,
          events: () => Stream.fromQueue(events),
          filesChanged: () => Effect.void,
          reload: () => Effect.void,
          runbookSeen: () => Effect.void,
          isGone: () => false,
          refusedAsMissing: () => false,
          refusedFiles: () => [],
          refusedUnread: () => false,
          unwatched: () => Effect.void,
        }
        yield* Effect.forkScoped(watchSession("notice", byHand))
        yield* settle
        yield* test({
          name: (file) => {
            named = naming(file)
          },
          send: (sequence) =>
            Effect.suspend(() => {
              last = sequence
              Queue.offerUnsafe(events, {
                session,
                sequence,
                at: DateTime.makeUnsafe("2026-12-03T12:00:00Z"),
                event: { _tag: "SessionRenamed", name: sessionName(`deploy-${sequence}`) },
              })
              return settle
            }),
          watched,
        })
      }),
    ).pipe(Effect.provide(Layer.succeed(FileSystem, files)), Effect.provide(TestClock.layer())),
  )
}

describe("a session's watcher", () => {
  it("waits 300 ms for a burst of saves to end", () => {
    expect(Duration.toMillis(WATCH_DEBOUNCE)).toBe(DEBOUNCE)
  })

  it("watches nothing when the session is opened with no watch mode, or `off`", async () => {
    for (const watch of [undefined, "off"] as const) {
      const { result, watching } = await withWatch(
        Effect.gen(function* () {
          const rb = yield* opened(watch)
          yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
          yield* tick(DEBOUNCE)
          return (yield* rb.block("deploy")).filesOnDisk
        }),
      )
      expect(result).toBeUndefined()
      expect(watching.calls).toEqual([])
    }
  })

  it("watches the runbook's folder and each named file's folder at depth 0, and each named folder whole", async () => {
    const { watching } = await withWatch(opened("notice"))
    expect(watching.calls).toEqual([
      { paths: ["/rb", "/rb/scripts"], depth: 0 },
      { paths: ["/rb/templates"] },
    ])
  })

  it.each([
    ["resumed with nothing open", "notice", "off"],
    ["resumed with nothing open", "runbook", "off"],
    ["resumed with nothing open", "runbookAndFiles", "off"],
    ["resumed in place of another", "runbook", "off"],
    ["resumed in place of another", "notice", "runbookAndFiles"],
    ["reset", "runbookAndFiles", "off"],
    ["reset", "runbook", "notice"],
    ["resumed with nothing open", undefined, "notice"],
    ["resumed in place of another", undefined, "runbookAndFiles"],
    ["reset", undefined, "runbookAndFiles"],
  ] as const)(
    "watches a session %s in the engine's mode %p, after one opened in `%s`",
    async (way, appWatch, before) => {
      const { result, watching } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* TAKEN_UP[way](before)
            const open = watched.open
            return { open, saves: yield* afterSaves(rb) }
          }),
        appWatch === undefined ? {} : { appWatch },
      )
      expect(result.saves).toEqual(AFTER_SAVES[appWatch ?? "off"])
      expect(result.open).toBe(appWatch === undefined ? 0 : 2)
      if (appWatch === undefined && before !== "off") expect(watching.calls).toHaveLength(2)
    },
  )

  it.each([
    ["opened by its path", "runbookAndFiles", "notice"],
    ["launched", "notice", "runbook"],
    ["launched", undefined, "runbookAndFiles"],
    ["launched again after it closed", "runbookAndFiles", "notice"],
  ] as const)(
    "watches a runbook %s in the mode the request names, in an engine in %p: `%s`",
    async (way, appWatch, asked) => {
      const { result } = await withWatch(
        Effect.gen(function* () {
          const engine = yield* Engine
          if (way === "opened by its path") return yield* afterSaves(yield* opened(asked))
          const launch = { path: RUNBOOK, launchedFrom: "/rb" }
          if (way === "launched")
            return yield* afterSaves(
              yield* followed(yield* engine.launchRunbook({ ...launch, watch: asked })),
            )
          const first = yield* followed(yield* engine.launchRunbook(launch))
          yield* first.close
          const again = yield* engine.launchRunbook({ launchedFrom: "/rb", watch: asked })
          return yield* afterSaves(yield* followed(again))
        }),
        appWatch === undefined ? {} : { appWatch },
      )
      expect(result).toEqual(AFTER_SAVES[asked])
    },
  )

  it("keeps the mode of a session already open that is shown again, watching nothing anew", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* resumed(rb.view.session)
        return yield* afterSaves(rb)
      }),
      { appWatch: "runbookAndFiles" },
    )
    expect(result).toEqual(AFTER_SAVES.notice)
    expect(watching.calls).toHaveLength(2)
  })

  it("watches nothing for an agent that opens with no mode, whatever the engine's", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened(undefined)
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE)
        return (yield* rb.block("deploy")).filesOnDisk
      }),
      { appWatch: "notice", origin: "agent" },
    )
    expect(result).toBeUndefined()
    expect(watching.calls).toEqual([])
  })

  it.each([
    ["resumes once the agent closed it", "runbookAndFiles", undefined],
    ["resumes once the agent closed it", undefined, "notice"],
    ["resets", "runbook", "notice"],
  ] as const)(
    "watches a session of an agent's that a person %s in the engine's mode %p, after the agent asked for %p",
    async (way, appWatch, asked) => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const engine = yield* Engine
            const asAgent = Effect.provideService(Caller, { origin: "agent" })
            const agents = yield* asAgent(opened(asked))
            const { session } = agents.view
            if (way === "resumes once the agent closed it") yield* asAgent(agents.close)
            const rb =
              way === "resets"
                ? yield* followed(yield* engine.resetSession({ session }))
                : yield* resumed(session)
            const open = watched.open
            return { open, saves: yield* afterSaves(rb) }
          }),
        appWatch === undefined ? {} : { appWatch },
      )
      expect(result).toEqual({
        open: appWatch === undefined ? 0 : 2,
        saves: AFTER_SAVES[appWatch ?? "off"],
      })
    },
  )

  it("in `runbookAndFiles`, resumes a session as its files are now, asks for trust in what changed while it was closed, and reloads only on a save after", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const saved = yield* opened("off")
        yield* saved.trust
        yield* saved.close
        yield* saved.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* saved.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved while closed.`)
        const rb = yield* resumed(saved.view.session)
        yield* tick(DEBOUNCE)
        const shown = {
          changed: rb.view.trust.hash !== saved.view.trust.hash,
          trusted: (yield* rb.session).trust.trusted,
          reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
          noticed: (yield* rb.block("deploy")).filesOnDisk !== undefined,
        }
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved while open.`)
        yield* tick(DEBOUNCE)
        const { trust } = yield* rb.session
        return {
          shown,
          after: { reloaded: trust.hash !== rb.view.trust.hash, trusted: trust.trusted },
        }
      }),
      { appWatch: "runbookAndFiles" },
    )
    expect(result).toEqual({
      shown: { changed: true, trusted: false, reloaded: false, noticed: false },
      after: { reloaded: true, trusted: false },
    })
  })

  it("says a resumed session's folder can't be watched", async () => {
    const { result } = await withWatch(
      Effect.flatMap(TAKEN_UP["resumed with nothing open"]("off"), (rb) => rb.session),
      {
        appWatch: "notice",
        watchFailsWith: new FileWatchError({ cause: new Error("EACCES: permission denied") }),
      },
    )
    expect(result.unwatched?.message).toContain("EACCES: permission denied")
  })

  it("in `notice`, shows each named file saved once a burst of saves ends, and never reloads", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE - 1)
        const early = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.write("/rb/deploy.sh", "echo deploy v3\n")
        yield* rb.write("/rb/scripts/nested.sh", "echo nested v2\n")
        yield* rb.write("/rb/templates/b.txt", "b\n")
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved.`)
        yield* tick(DEBOUNCE - 1)
        const later = (yield* rb.block("deploy")).filesOnDisk
        yield* tick(1)
        const deploy = (yield* rb.block("deploy")).filesOnDisk
        const nested = (yield* rb.block("nested")).filesOnDisk
        const folder = (yield* rb.block("folder")).filesOnDisk
        yield* rb.remove("/rb/deploy.sh")
        yield* tick(DEBOUNCE)
        const removed = (yield* rb.block("deploy")).filesOnDisk
        const { reloadHeld } = yield* rb.session
        const { hash } = yield* rb.document
        yield* rb.close
        return {
          early,
          later,
          deploy,
          nested,
          folder,
          removed,
          reloadHeld,
          reloaded: hash !== rb.view.trust.hash,
          logged: yield* rb.logged,
        }
      }),
    )
    expect([result.early, result.later]).toEqual([undefined, undefined])
    expect(result.deploy?.files).toMatchObject([
      {
        path: "deploy.sh",
        change: "modified",
        hunks: [{ lines: [{ kind: "deletion" }, { kind: "addition", text: "echo deploy v3" }] }],
      },
    ])
    expect(result.nested?.files).toMatchObject([{ path: "scripts/nested.sh", change: "modified" }])
    expect(result.folder?.files).toMatchObject([{ path: "templates/b.txt", change: "created" }])
    expect(result.removed?.files).toMatchObject([{ path: "deploy.sh", change: "deleted" }])
    expect([result.reloadHeld, result.reloaded]).toEqual([undefined, false])
    expect(result.logged.filter((tag) => tag.startsWith("FilesOnDisk"))).toEqual([
      "FilesOnDiskChanged deploy",
      "FilesOnDiskChanged nested",
      "FilesOnDiskChanged folder",
      "FilesOnDiskChanged deploy",
    ])
    expect(result.logged).not.toContain("DocumentChanged")
    expect(watching.runbookReads).toBe(2)
  })

  it("in `notice`, holds no notice back for saves of the runbook, which it doesn't reload", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(200)
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved at 200.`)
        yield* tick(DEBOUNCE - 200 - 1)
        const early = (yield* rb.block("deploy")).filesOnDisk
        yield* tick(1)
        const shown = (yield* rb.block("deploy")).filesOnDisk
        for (const at of [400, 600, 800]) {
          yield* tick(at === 400 ? 100 : 200)
          yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved at ${at}.`)
        }
        yield* tick(DEBOUNCE)
        return { early, shown }
      }),
    )
    expect(result.early).toBeUndefined()
    expect(result.shown?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
  })

  it("holds no notice back for a save in a watched folder of a file the runbook doesn't name", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE - 100)
        yield* rb.write("/rb/notes.txt", "not named\n")
        yield* tick(100)
        return (yield* rb.block("deploy")).filesOnDisk
      }),
    )
    expect(result?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
  })

  it("in `notice`, shows each further change past the first 256 KiB of a runbook, longer or later", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* tick(DEBOUNCE)
        const savedAs = (tail: string, at: number) =>
          Effect.gen(function* () {
            watched.mtime = new Date(at)
            yield* rb.write(RUNBOOK, `${"x".repeat(MAX_RUNBOOK_BYTES)}${tail}`)
            yield* tick(DEBOUNCE)
            return (yield* rb.session).runbookOnDisk
          })
        return [yield* savedAs("a", 1), yield* savedAs("ab", 1), yield* savedAs("cd", 2)] as const
      }),
    )
    const [first, longer, later] = result
    expect(first?._tag).toBe("Changed")
    expect(longer).not.toEqual(first)
    expect(later).not.toEqual(longer)
  })

  it("in `runbook`, reloads on a save of the runbook with each named file at the text the session holds, and shows it on disk", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved.`)
        yield* tick(DEBOUNCE)
        const reloaded = (yield* rb.document).hash !== rb.view.trust.hash
        const ran = ranWith(asTask((yield* rb.run("deploy")).block))
        const deploy = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.write("/rb/scripts/nested.sh", "echo nested v2\n")
        yield* tick(DEBOUNCE)
        const nested = (yield* rb.block("nested")).filesOnDisk
        yield* rb.close
        return { reloaded, ran, deploy, nested, logged: yield* rb.logged }
      }),
    )
    expect(result.reloaded).toBe(true)
    expect(result.ran).toEqual({ _tag: "Shown", value: "echo deploy\n" })
    expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(result.nested?.files).toMatchObject([{ path: "scripts/nested.sh" }])
    expect(result.logged.filter((tag) => tag === "DocumentChanged")).toHaveLength(1)
    expect(watching.runbookReads).toBe(2)
    expect(watching.calls).toHaveLength(2)
  })

  it("in `runbook`, keeps each named file at the text the session holds through a save that changes nothing in the runbook", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
        yield* tick(DEBOUNCE)
        const ran = ranWith(asTask((yield* rb.run("deploy")).block))
        const deploy = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.close
        return { ran, deploy }
      }),
    )
    expect(watching.runbookReads).toBe(2)
    expect(result.ran).toEqual({ _tag: "Shown", value: "echo deploy\n" })
    expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
  })

  const savedAsOpened = (watch: WatchMode, file: string, text?: string) =>
    withWatch(
      Effect.gen(function* () {
        const engine = yield* Engine
        const files = yield* FileSystem
        const open = yield* engine.openSession({ path: RUNBOOK, watch })
        if (open._tag !== "Opened") throw new Error("The runbook did not open.")
        const { session } = open.session
        yield* text === undefined ? files.rm(file) : files.writeFile(file, text)
        const recording = yield* Effect.forkChild(Stream.runCollect(engine.events({ session })))
        yield* tick(text === undefined ? DEBOUNCE + GONE_AFTER : DEBOUNCE)
        const document = yield* engine.getDocument({ session })
        const deploy = (yield* engine.getBlock({ session, block: blockId("deploy") })).filesOnDisk
        const { reloadHeld } = yield* engine.getSession({ session })
        yield* engine.closeSession({ session })
        const events = yield* Fiber.join(recording)
        return {
          reloaded: document.hash !== open.session.trust.hash,
          document: JSON.stringify(document),
          deploy,
          reloadHeld,
          logged: events.map(({ event }) => event._tag),
        }
      }),
    )

  it("in `runbook`, reloads a save of the runbook made as the session opens, before its watch is ready", async () => {
    const { result, watching } = await savedAsOpened(
      "runbook",
      RUNBOOK,
      `${RUNBOOK_TEXT}\n\nSaved at once.`,
    )
    expect(result.reloaded).toBe(true)
    expect(result.document).toContain("Saved at once.")
    expect(result.logged.filter((tag) => tag === "DocumentChanged")).toHaveLength(1)
    expect(watching.runbookReads).toBe(3)
  })

  it("in `notice`, shows a named file saved as the session opens, before its watch is ready", async () => {
    const { result } = await savedAsOpened("notice", "/rb/deploy.sh", "echo deploy v2\n")
    expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(result.logged).toContain("FilesOnDiskChanged")
    expect(result.logged).not.toContain("DocumentChanged")
  })

  it("in `runbook`, says the runbook can't be read when it is removed as the session opens, before its watch is ready", async () => {
    const { result } = await savedAsOpened("runbook", RUNBOOK)
    expect(result.reloaded).toBe(false)
    expect(result.reloadHeld).toEqual({
      _tag: "Unreadable",
      message: `There is no file at ${RUNBOOK}.`,
    })
    expect(result.logged).not.toContain("DocumentChanged")
  })

  it("takes a save made in a folder watched whole before that folder's watch is ready, once every watch is", async () => {
    const scanning = Deferred.makeUnsafe<void>()
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        // The depth-0 watch is ready; the folder's, as chokidar's may, is still scanning it.
        watched.startingWatch = (paths) =>
          paths.includes("/rb/templates") ? Deferred.await(scanning) : Effect.void
        const rb = yield* opened("notice")
        yield* rb.write("/rb/templates/b.txt", "b\n")
        yield* tick(DEBOUNCE)
        const scanned = (yield* rb.block("folder")).filesOnDisk
        yield* Deferred.succeed(scanning, undefined)
        yield* tick(DEBOUNCE)
        return { scanned, ready: (yield* rb.block("folder")).filesOnDisk }
      }),
    )
    expect(result.scanned).toBeUndefined()
    expect(result.ready?.files).toMatchObject([{ path: "templates/b.txt", change: "created" }])
  })

  it("in `runbookAndFiles`, reloads on a save of the runbook reading each named file again", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.trust
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved.`)
        yield* tick(DEBOUNCE)
        const ran = ranWith(asTask((yield* rb.run("deploy")).block))
        const deploy = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.write("/rb/scripts/nested.sh", "echo nested v2\n")
        yield* tick(DEBOUNCE)
        const nested = (yield* rb.block("nested")).filesOnDisk
        yield* rb.close
        return { ran, deploy, nested, logged: yield* rb.logged }
      }),
    )
    expect(result.ran).toEqual({ _tag: "Shown", value: "echo deploy v2\n" })
    expect(result.deploy).toBeUndefined()
    expect(result.nested?.files).toMatchObject([{ path: "scripts/nested.sh" }])
    expect(result.logged.filter((tag) => tag === "DocumentChanged")).toHaveLength(1)
    expect(watching.runbookReads).toBe(2)
  })

  const vars = (name: string) => `variables:\n  - name: ${name}`
  const LONG = "n".repeat(101)
  const VARS_FORM = '<FileForm id="vars" path="vars.yml" />'
  const PAST_SECOND_READ = 1500

  it.each(["runbook", "runbookAndFiles"] as const)(
    "in `%s`, reloads a runbook refused for a name in a file it names once only that file is mended",
    async (mode) => {
      const { result } = await withWatch(
        (watching) =>
          Effect.gen(function* () {
            const rb = yield* opened(mode)
            yield* tick(PAST_SECOND_READ)
            const reads = watching.runbookReads
            yield* rb.write("/rb/vars.yml", vars("size"))
            yield* tick(DEBOUNCE)
            const untouched = [watching.runbookReads - reads, (yield* rb.document).hash]
            yield* rb.write("/rb/vars.yml", vars(LONG))
            yield* rb.write(RUNBOOK, `${VARS_FORM}\n\nSaved.`)
            yield* tick(DEBOUNCE)
            const held = (yield* rb.session).reloadHeld
            const before = (yield* rb.document).hash
            yield* rb.write("/rb/vars.yml", vars("zone"))
            yield* tick(DEBOUNCE)
            return {
              opened: rb.view.trust.hash,
              untouched,
              held,
              before,
              after: (yield* rb.document).hash,
              heldAfter: (yield* rb.session).reloadHeld,
            }
          }),
        { runbook: VARS_FORM, files: { "/rb/vars.yml": vars("region") } },
      )
      expect(result.untouched).toEqual([0, result.opened])
      expect(result.held).toMatchObject({
        _tag: "Invalid",
        errors: [{ code: "nameTooLong", location: { file: "/rb/vars.yml" } }],
      })
      expect(result.before).toBe(result.opened)
      expect(result.after).not.toBe(result.opened)
      expect(result.heldAfter).toBeUndefined()
    },
  )

  it.each(["runbook", "runbookAndFiles"] as const)(
    "in `%s`, reloads once a file that only the refused runbook names, beside it, is mended",
    async (mode) => {
      const { result } = await withWatch(
        Effect.gen(function* () {
          const rb = yield* opened(mode)
          yield* tick(PAST_SECOND_READ)
          yield* rb.write("/rb/vars.yml", vars(LONG))
          yield* rb.write(RUNBOOK, `Saved.\n\n${VARS_FORM}`)
          yield* tick(DEBOUNCE)
          const held = (yield* rb.session).reloadHeld?._tag
          yield* rb.write("/rb/vars.yml", vars("zone"))
          yield* tick(DEBOUNCE)
          return {
            held,
            reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
            heldAfter: (yield* rb.session).reloadHeld,
          }
        }),
        { runbook: "Opened.", files: {} },
      )
      expect(result).toEqual({ held: "Invalid", reloaded: true, heldAfter: undefined })
    },
  )

  const BESIDE_FORM = '<FileForm id="vars" path="t/vars.yml" />'
  const BESIDE = "/rb/t/vars.yml"

  const opensWith = [
    ["no script block", "# One"],
    ["an inline command", '<Run id="c" command="c" />'],
    ["a script file", '<Run id="c" path="s.sh" />'],
  ] as const

  it.each(
    opensWith.flatMap(([blocks, base]) =>
      (["runbook", "runbookAndFiles"] as const).flatMap((mode) =>
        ["there before", "made just before"].map((folder) => ({ blocks, base, mode, folder })),
      ),
    ),
  )(
    "in `$mode`, opened with $blocks, reloads once a file in a folder $folder, which only the refused runbook names, is mended",
    async ({ base, mode, folder }) => {
      const { result } = await withWatch(
        Effect.gen(function* () {
          const rb = yield* opened(mode)
          const disk = yield* FileSystem
          yield* tick(PAST_SECOND_READ)
          if (folder === "made just before") yield* disk.mkdir("/rb/t")
          yield* rb.write(BESIDE, vars(LONG))
          yield* rb.write(RUNBOOK, runbookOf(base, BESIDE_FORM))
          yield* tick(DEBOUNCE)
          const held = (yield* rb.session).reloadHeld?._tag
          yield* tick(PAST_SECOND_READ)
          yield* rb.write(BESIDE, vars("zone"))
          yield* tick(DEBOUNCE)
          return {
            held,
            reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
            heldAfter: (yield* rb.session).reloadHeld,
          }
        }),
        {
          runbook: base,
          files: {
            "/rb/s.sh": "true\n",
            ...(folder === "there before" ? { "/rb/t/other.yml": "" } : {}),
          },
        },
      )
      expect(result).toEqual({ held: "Invalid", reloaded: true, heldAfter: undefined })
    },
  )

  it.each([
    ["runbook.mdx", RUNBOOK, BESIDE],
    ["the other file", BESIDE, RUNBOOK],
  ])(
    "reloads once both runbook.mdx and a file beside it are mended, %s first",
    async (_, first, second) => {
      const mended: Record<string, string> = { [RUNBOOK]: BESIDE_FORM, [BESIDE]: vars("zone") }
      const { result } = await withWatch(
        Effect.gen(function* () {
          const rb = yield* opened("runbook")
          yield* tick(PAST_SECOND_READ)
          yield* rb.write(BESIDE, vars(LONG))
          yield* rb.write(RUNBOOK, runbookOf("<Nope />", BESIDE_FORM))
          yield* tick(PAST_SECOND_READ)
          yield* rb.write(first, mended[first]!)
          yield* tick(PAST_SECOND_READ)
          const between = (yield* rb.session).reloadHeld?._tag
          yield* rb.write(second, mended[second]!)
          yield* tick(DEBOUNCE)
          return { between, heldAfter: (yield* rb.session).reloadHeld }
        }),
        { runbook: "Opened.", files: {} },
      )
      expect(result).toEqual({ between: "Invalid", heldAfter: undefined })
    },
  )

  it("reloads once a refused file that is taken away and written anew is mended", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        yield* tick(PAST_SECOND_READ)
        yield* rb.write(BESIDE, vars(LONG))
        yield* rb.write(RUNBOOK, BESIDE_FORM)
        yield* tick(PAST_SECOND_READ)
        yield* rb.remove(BESIDE)
        yield* rb.write(BESIDE, vars("zone"))
        yield* tick(DEBOUNCE)
        return {
          reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
          heldAfter: (yield* rb.session).reloadHeld,
        }
      }),
      { runbook: "Opened.", files: {} },
    )
    expect(result).toEqual({ reloaded: true, heldAfter: undefined })
  })

  it("reads the runbook again on a save of the refused file, not of another beside it", async () => {
    const { result } = await withWatch(
      (watching) =>
        Effect.gen(function* () {
          const rb = yield* opened("runbook")
          const readsFor = (file: string, text: string) =>
            Effect.gen(function* () {
              yield* tick(PAST_SECOND_READ)
              const before = watching.runbookReads
              yield* rb.write(file, text)
              yield* tick(DEBOUNCE)
              return watching.runbookReads - before
            })
          yield* tick(PAST_SECOND_READ)
          yield* rb.write(BESIDE, vars(LONG))
          yield* rb.write(RUNBOOK, BESIDE_FORM)
          yield* tick(DEBOUNCE)
          const other = yield* readsFor("/rb/t/other.yml", "a: 1")
          const refused = yield* readsFor(BESIDE, vars(`${LONG}n`))
          yield* rb.write(BESIDE, vars("zone"))
          yield* tick(DEBOUNCE)
          return { other, refused, after: yield* readsFor("/rb/t/other.yml", "a: 2") }
        }),
      { runbook: "Opened.", files: {}, onDiskCase: true },
    )
    expect(result).toEqual({ other: 0, refused: 1, after: 0 })
  })

  it("in `notice`, watches no file that only the refused runbook names, and reloads nothing by itself", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        const reloads = yield* RunbookReloads
        yield* tick(PAST_SECOND_READ)
        yield* rb.write(BESIDE, vars(LONG))
        yield* rb.write(RUNBOOK, BESIDE_FORM)
        yield* tick(DEBOUNCE)
        const refused = (yield* reloads.reload(rb.view.session, "read", "reread"))._tag
        yield* tick(DEBOUNCE)
        yield* rb.write(BESIDE, vars("zone"))
        yield* tick(DEBOUNCE)
        return {
          refused,
          held: (yield* rb.session).reloadHeld?._tag,
          reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
        }
      }),
      { runbook: "Opened.", files: {} },
    )
    expect(result).toEqual({ refused: "Invalid", held: "Invalid", reloaded: false })
    expect(watching.calls.flatMap(({ paths }) => paths)).not.toContain("/rb/t")
  })

  it("says the session is unwatched when the refused file's folder can't be watched", async () => {
    const { result, watching } = await withWatch(
      (watched) =>
        Effect.gen(function* () {
          const rb = yield* opened("runbook")
          yield* tick(PAST_SECOND_READ)
          watched.failing = PAST_LIMIT
          yield* rb.write(BESIDE, vars(LONG))
          yield* rb.write(RUNBOOK, BESIDE_FORM)
          yield* tick(DEBOUNCE)
          const { reloadHeld, unwatched } = yield* rb.session
          return { held: reloadHeld?._tag, unwatched }
        }),
      { runbook: "Opened.", files: {} },
    )
    expect(watching.calls.at(-1)?.paths).toEqual(["/rb", "/rb/t"])
    expect(result.held).toBe("Invalid")
    expect(result.unwatched?.message).toContain("could not watch")
  })

  it.each(["runbook", "runbookAndFiles"] as const)(
    "in `%s`, reads nothing again on a save of a named file while only runbook.mdx has errors",
    async (mode) => {
      const { result } = await withWatch(
        (watching) =>
          Effect.gen(function* () {
            const rb = yield* opened(mode)
            yield* tick(PAST_SECOND_READ)
            yield* rb.write(RUNBOOK, "<Nope />")
            yield* tick(DEBOUNCE)
            const reads = watching.runbookReads
            yield* rb.write("/rb/vars.yml", vars("zone"))
            yield* tick(DEBOUNCE)
            return [(yield* rb.session).reloadHeld?._tag, watching.runbookReads - reads]
          }),
        { runbook: VARS_FORM, files: { "/rb/vars.yml": vars("region") } },
      )
      expect(result).toEqual(["Invalid", 0])
    },
  )

  it("in `notice`, reloads nothing by itself once the file a View > Reload refused is mended", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        const reloads = yield* RunbookReloads
        yield* tick(PAST_SECOND_READ)
        yield* rb.write("/rb/vars.yml", vars(LONG))
        yield* tick(DEBOUNCE)
        const refused = (yield* reloads.reload(rb.view.session, "read", "reread"))._tag
        yield* rb.write("/rb/vars.yml", vars("zone"))
        yield* tick(DEBOUNCE)
        return {
          refused,
          held: (yield* rb.session).reloadHeld?._tag,
          reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
        }
      }),
      { runbook: VARS_FORM, files: { "/rb/vars.yml": vars("region") } },
    )
    expect(result).toEqual({ refused: "Invalid", held: "Invalid", reloaded: false })
  })

  const askedToReload = (rb: Effect.Success<ReturnType<typeof followed>>) =>
    Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(rb.view.session, "read", "reread"))

  it("in `notice`, keeps a Reload's refusal for another file through the watch's first looks and an unchanged save, until mended and reloaded", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* rb.write("/rb/vars.yml", vars(LONG))
        const refused = (yield* askedToReload(rb))._tag
        yield* tick(PAST_SECOND_READ)
        const looked = (yield* rb.session).reloadHeld?._tag
        yield* rb.write(RUNBOOK, VARS_FORM)
        yield* tick(DEBOUNCE)
        const saved = (yield* rb.session).reloadHeld?._tag
        yield* rb.write("/rb/vars.yml", vars("zone"))
        const mended = (yield* askedToReload(rb))._tag
        return { refused, looked, saved, mended, held: (yield* rb.session).reloadHeld }
      }),
      { runbook: VARS_FORM, files: { "/rb/vars.yml": vars("region") } },
    )
    expect(result).toEqual({
      refused: "Invalid",
      looked: "Invalid",
      saved: "Invalid",
      mended: "Reloaded",
      held: undefined,
    })
  })

  it("in `notice`, keeps a Reload's refusal for another file through the looks of a watch that starts again", async () => {
    const both = `${VARS_FORM}\n\n${BESIDE_FORM.replace('"vars"', '"more"')}`
    const { result } = await withWatch(
      (watching) =>
        Effect.gen(function* () {
          const rb = yield* opened("notice")
          yield* tick(PAST_SECOND_READ)
          const watches = watching.calls.length
          yield* rb.write(RUNBOOK, both)
          const reloaded = (yield* askedToReload(rb))._tag
          yield* settle
          const startedAgain = watching.calls.length > watches
          yield* rb.write("/rb/vars.yml", vars(LONG))
          const refused = (yield* askedToReload(rb))._tag
          yield* tick(PAST_SECOND_READ)
          return { reloaded, startedAgain, refused, held: (yield* rb.session).reloadHeld?._tag }
        }),
      { runbook: VARS_FORM, files: { "/rb/vars.yml": vars("region"), [BESIDE]: vars("zone") } },
    )
    expect(result).toEqual({
      reloaded: "Reloaded",
      startedAgain: true,
      refused: "Invalid",
      held: "Invalid",
    })
  })

  it("in `notice`, drops a Reload's refusal for the runbook's own error, pressed before the first look, once the file is put back", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* rb.write(RUNBOOK, "<Nope />")
        const refused = (yield* askedToReload(rb))._tag
        yield* rb.write(RUNBOOK, VARS_FORM)
        yield* tick(PAST_SECOND_READ)
        return { refused, held: (yield* rb.session).reloadHeld }
      }),
      { runbook: VARS_FORM, files: { "/rb/vars.yml": vars("region") } },
    )
    expect(result).toEqual({ refused: "Invalid", held: undefined })
  })

  it("in `runbook`, keeps the refusal of a runbook that Reload script's file doesn't take, until the watcher takes it", async () => {
    const script = '<Run id="s" path="vars.yml" />'
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        const engine = yield* Engine
        yield* tick(PAST_SECOND_READ)
        yield* rb.write("/rb/vars.yml", vars("zone"))
        yield* rb.write(RUNBOOK, runbookOf(script, VARS_FORM))
        yield* tick(DEBOUNCE)
        const refused = (yield* rb.session).reloadHeld?._tag
        const shown = (yield* rb.block("s")).filesOnDisk
        if (shown === undefined) return yield* Effect.die(new Error("s shows no files on disk"))
        const taken = yield* engine.reloadFiles({
          session: rb.view.session,
          block: blockId("s"),
          hash: shown.hash,
        })
        const held = (yield* rb.session).reloadHeld?._tag
        yield* rb.write("/rb/vars.yml", vars("zone"))
        yield* tick(DEBOUNCE)
        return {
          refused,
          taken: taken._tag,
          held,
          blocks: (yield* rb.session).blocks.map(({ block }) => block),
          heldAfter: (yield* rb.session).reloadHeld,
        }
      }),
      { runbook: script, files: { "/rb/vars.yml": vars(LONG) } },
    )
    expect(result).toEqual({
      refused: "Invalid",
      taken: "Reloaded",
      held: "Invalid",
      blocks: [blockId("s"), blockId("vars")],
      heldAfter: undefined,
    })
  })

  it("in `runbookAndFiles`, leaves a run and its log through a refusal for a long name and the wait for the step after it is mended", async () => {
    const step = gate()
    const runbook = runbookOf('<Run id="kept" command="kept" />', VARS_FORM)
    const logs: Script = (input) =>
      Stream.concat(
        Stream.make({ _tag: "Log", stream: "stdout", line: "started" } as const),
        step.script(input),
      )
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        const ran = Effect.map(rb.block("kept"), (view) => {
          const { status, log } = asTask(view)
          return [status._tag, log?.lines.map(({ text }) => text)]
        })
        const at = Effect.gen(function* () {
          const held = (yield* rb.session).reloadHeld
          return {
            held: held?._tag,
            reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
            ran: yield* ran,
          }
        })
        yield* rb.trust
        yield* rb.start("kept")
        yield* Deferred.await(step.taken)
        yield* tick(PAST_SECOND_READ)
        yield* rb.write("/rb/vars.yml", vars(LONG))
        yield* rb.write(RUNBOOK, `${runbook}\n\nSaved.`)
        yield* tick(DEBOUNCE)
        const refused = yield* at
        yield* rb.write("/rb/vars.yml", vars("zone"))
        yield* tick(DEBOUNCE)
        const waiting = yield* at
        yield* Deferred.succeed(step.open, undefined)
        yield* settle
        return { refused, waiting, ended: yield* at }
      }),
      { runbook, files: { "/rb/vars.yml": vars("region") }, scripts: { kept: logs } },
    )
    expect(result).toEqual({
      refused: { held: "Invalid", reloaded: false, ran: ["Running", ["started"]] },
      waiting: { held: "Running", reloaded: false, ran: ["Running", ["started"]] },
      ended: { held: undefined, reloaded: true, ran: ["Done", ["started"]] },
    })
  })

  it("shows a named file saved with a runbook the session refuses, and holds the runbook back", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.write(RUNBOOK, '<Run id="broken"')
        yield* tick(DEBOUNCE)
        return {
          deploy: (yield* rb.block("deploy")).filesOnDisk,
          held: (yield* rb.session).reloadHeld?._tag,
        }
      }),
    )
    expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(result.held).toBe("Invalid")
  })

  it("watches again what a reloaded runbook names, and stops watching what it no longer names", async () => {
    const { result, watching } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write("/rb/lib/added.sh", "echo added\n")
        yield* rb.write(
          RUNBOOK,
          runbookOf(
            '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
            '<Run id="added" path="lib/added.sh" outputs={["out"]} />',
          ),
        )
        yield* tick(DEBOUNCE)
        yield* rb.write("/rb/lib/added.sh", "echo added v2\n")
        yield* tick(DEBOUNCE)
        return { added: (yield* rb.block("added")).filesOnDisk, open: watched.open }
      }),
    )
    expect(result.added?.files).toMatchObject([{ path: "lib/added.sh", change: "modified" }])
    expect(watching.calls.slice(2)).toEqual([{ paths: ["/rb", "/rb/lib"], depth: 0 }])
    expect(result.open).toBe(1)
  })

  it("takes a save of a file a reload names made as that file is watched anew, before its watch is ready", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        watched.startingWatch = (paths) =>
          paths.includes("/rb/lib") ? rb.write("/rb/lib/added.sh", "echo added v2\n") : Effect.void
        yield* rb.write("/rb/lib/added.sh", "echo added\n")
        yield* rb.write(
          RUNBOOK,
          runbookOf(
            '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
            '<Run id="added" path="lib/added.sh" outputs={["out"]} />',
          ),
        )
        yield* tick(DEBOUNCE)
        yield* tick(DEBOUNCE)
        return (yield* rb.block("added")).filesOnDisk
      }),
    )
    expect(result?.files).toMatchObject([{ path: "lib/added.sh", change: "modified" }])
  })

  it("in `runbook`, watches what a reload names, and shows how each held file differs on disk", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* rb.write("/rb/lib/added.sh", "echo added\n")
        yield* rb.write(
          RUNBOOK,
          runbookOf(
            '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
            '<Run id="added" path="lib/added.sh" />',
          ),
        )
        yield* tick(DEBOUNCE)
        return (yield* rb.block("deploy")).filesOnDisk
      }),
    )
    expect(result?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(watching.calls.slice(2)).toEqual([{ paths: ["/rb", "/rb/lib"], depth: 0 }])
  })

  it("watches what a reload held back until a run ended names, and takes the saves it saw before", async () => {
    const held = gate()
    const text = runbookOf(
      '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
      '<Run id="wait" command="wait" />',
    )
    const { result, watching } = await withWatch(
      (watched) =>
        Effect.gen(function* () {
          const rb = yield* opened("runbook")
          yield* rb.trust
          yield* rb.start("wait")
          yield* Deferred.await(held.taken)
          yield* rb.write(RUNBOOK, runbookOf(text, '<Run id="added" path="lib/added.sh" />'))
          yield* tick(DEBOUNCE)
          const reloadHeld = (yield* rb.session).reloadHeld?._tag
          yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
          yield* tick(DEBOUNCE - 100)
          yield* Deferred.succeed(held.open, undefined)
          yield* settle
          const watchedAgain = watched.calls.slice(1)
          yield* tick(DEBOUNCE - 1)
          const early = (yield* rb.block("deploy")).filesOnDisk
          yield* tick(1)
          return {
            reloadHeld,
            watchedAgain,
            early,
            deploy: (yield* rb.block("deploy")).filesOnDisk,
          }
        }),
      {
        runbook: text,
        files: { "/rb/deploy.sh": "echo deploy\n", "/rb/lib/added.sh": "echo added\n" },
        scripts: { wait: held.script },
      },
    )
    expect(result.reloadHeld).toBe("Running")
    expect(result.watchedAgain).toEqual([{ paths: ["/rb", "/rb/lib"], depth: 0 }])
    expect(result.early).toBeUndefined()
    expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(watching.calls).toHaveLength(2)
  })

  it("takes a batch whole before it watches what a reload taken meanwhile names", async () => {
    const held = gate()
    const until = Deferred.makeUnsafe<void>()
    const text = runbookOf(
      '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
      '<Run id="wait" command="wait" />',
    )
    const { result } = await withWatch(
      (watched) =>
        Effect.gen(function* () {
          const rb = yield* opened("runbook")
          yield* rb.trust
          yield* rb.start("wait")
          yield* Deferred.await(held.taken)
          yield* rb.write(RUNBOOK, runbookOf(text, '<Run id="added" path="lib/added.sh" />'))
          yield* tick(DEBOUNCE)
          watched.slowRead = { path: "/rb/deploy.sh", until }
          yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
          yield* tick(DEBOUNCE)
          yield* Deferred.succeed(held.open, undefined)
          yield* settle
          const reloadHeld = (yield* rb.session).reloadHeld
          yield* Deferred.succeed(until, undefined)
          yield* settle
          return {
            reloadHeld,
            deploy: (yield* rb.block("deploy")).filesOnDisk,
            watchedAgain: watched.calls.slice(1),
          }
        }),
      {
        runbook: text,
        files: { "/rb/deploy.sh": "echo deploy\n", "/rb/lib/added.sh": "echo added\n" },
        scripts: { wait: held.script },
      },
    )
    expect(result.reloadHeld).toBeUndefined()
    expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(result.watchedAgain).toEqual([{ paths: ["/rb", "/rb/lib"], depth: 0 }])
  })

  it("matches a saved file as a file system that ignores case spells it", async () => {
    const named = '<Run id="deploy" path="Deploy.sh" />'
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write("/rb/Deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE)
        const deploy = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.write(RUNBOOK, `${named}\n\nSaved.`)
        yield* tick(DEBOUNCE)
        return { deploy, reloaded: (yield* rb.document).hash !== rb.view.trust.hash }
      }),
      { onDiskCase: true, runbook: named, files: { "/rb/Deploy.sh": "echo deploy\n" } },
    )
    expect(result.deploy?.files).toMatchObject([{ path: "Deploy.sh" }])
    expect(result.reloaded).toBe(true)
  })

  it("watches no folder outside the runbook's, for a path a block names there", async () => {
    const { watching } = await withWatch(opened("notice"), {
      runbook: '<Run id="outside" path="../outside.sh" />',
      files: { "/outside.sh": "echo outside\n" },
    })
    expect(watching.calls).toEqual([{ paths: ["/rb"], depth: 0 }])
  })

  it("shows the first block of an id how its files differ on disk, whatever a later block of that id names", async () => {
    const runbook = runbookOf(
      '<Run id="deploy" path="deploy.sh" />',
      '<Run id="deploy" path="other.sh" />',
    )
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE)
        const saved = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.write(RUNBOOK, `${runbook}\n\nSaved.`)
        yield* tick(DEBOUNCE)
        const reloaded = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.close
        return { saved, reloaded }
      }),
      { runbook, files: { "/rb/deploy.sh": "echo deploy\n", "/rb/other.sh": "echo other\n" } },
    )
    expect(result.saved?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(result.reloaded?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
  })

  it("watches the folder of a file a block names that is missing, so creating it gives the notice", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* rb.write("/rb/lib/later.sh", "echo later\n")
        yield* tick(DEBOUNCE)
        return (yield* rb.block("later")).filesOnDisk
      }),
      { runbook: '<Run id="later" path="lib/later.sh" />', files: {} },
    )
    expect(watching.calls).toEqual([{ paths: ["/rb", "/rb/lib"], depth: 0 }])
    expect(result?.files).toMatchObject([{ path: "lib/later.sh", change: "created" }])
  })

  it("watches the runbook's folder for a runbook that names no file", async () => {
    const { result, watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write(RUNBOOK, "# Deploy\n\nSaved.")
        yield* tick(DEBOUNCE)
        return (yield* rb.document).hash !== rb.view.trust.hash
      }),
      { runbook: "# Deploy", files: {} },
    )
    expect(watching.calls).toEqual([{ paths: ["/rb"], depth: 0 }])
    expect(result).toBe(true)
  })

  it("reads every named file again once its watch is ready, then only the files saved since it last read", async () => {
    const { watching } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* tick(DEBOUNCE)
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE)
        yield* rb.write("/rb/scripts/nested.sh", "echo nested v2\n")
        yield* tick(DEBOUNCE)
      }),
    )
    expect(watching.reads).toEqual([
      "/rb/deploy.sh",
      "/rb/scripts/nested.sh",
      "/rb/templates/a.txt",
      "/rb/deploy.sh",
      "/rb/scripts/nested.sh",
      "/rb/templates/a.txt",
      "/rb/deploy.sh",
      "/rb/scripts/nested.sh",
    ])
  })

  const SETTLES_IN = 1_000
  const GONE_AFTER = 1_000

  const savedUnreported = (watch: WatchMode, saves: Readonly<Record<string, string>>) =>
    withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened(watch)
        yield* tick(DEBOUNCE)
        watched.dropping = true
        for (const [file, text] of Object.entries(saves)) yield* rb.write(file, text)
        yield* settle
        watched.dropping = false
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        yield* tick(60_000)
        const { hash } = yield* rb.document
        const deploy = (yield* rb.block("deploy")).filesOnDisk
        yield* rb.close
        return { reloaded: hash !== rb.view.trust.hash, deploy, logged: yield* rb.logged }
      }),
    )

  it("reloads a save of the runbook that its watch, just ready, didn't report", async () => {
    const { result } = await savedUnreported("runbookAndFiles", {
      [RUNBOOK]: `${RUNBOOK_TEXT}\n\nSaved at once.`,
    })
    expect(result.reloaded).toBe(true)
    expect(result.logged.filter((tag) => tag === "DocumentChanged")).toHaveLength(1)
  })

  it("shows a named file saved that its watch, just ready, didn't report", async () => {
    const { result } = await savedUnreported("notice", { "/rb/deploy.sh": "echo deploy v2\n" })
    expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(result.logged.filter((tag) => tag.startsWith("FilesOnDisk"))).toEqual([
      "FilesOnDiskChanged deploy",
    ])
  })

  it("refuses once a broken runbook saved as its watch starts, though it reads the file again", async () => {
    for (const reported of [true, false]) {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const rb = yield* opened("runbook")
          yield* tick(DEBOUNCE)
          watched.dropping = !reported
          yield* rb.write(RUNBOOK, "<Nope />")
          yield* settle
          watched.dropping = false
          yield* tick(DEBOUNCE)
          yield* tick(SETTLES_IN)
          yield* tick(DEBOUNCE)
          yield* tick(60_000)
          const { reloadHeld } = yield* rb.session
          yield* rb.close
          return { held: reloadHeld?._tag, logged: yield* rb.logged }
        }),
      )
      expect({ reported, held: result.held }).toEqual({ reported, held: "Invalid" })
      expect(result.logged.filter((tag) => tag === "ReloadHeldChanged")).toHaveLength(1)
    }
  })

  it("reads every named file once more, a second after its watch is ready, and shows no save twice", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* tick(DEBOUNCE)
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE)
        const before = watched.reads.length
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        yield* tick(60_000)
        const again = watched.reads.slice(before)
        yield* rb.close
        return { again, logged: yield* rb.logged }
      }),
    )
    expect(result.again).toEqual(["/rb/deploy.sh", "/rb/scripts/nested.sh", "/rb/templates/a.txt"])
    expect(result.logged.filter((tag) => tag.startsWith("FilesOnDisk"))).toEqual([
      "FilesOnDiskChanged deploy",
    ])
  })

  it("sees a file saved without a report about a second after another watch opened or closed, and opens no watch for that look", async () => {
    const { result, watching } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        const watches = watched.calls.length
        watched.dropping = true
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* Queue.offer(watched.besides, { type: "ready", again: true })
        yield* tick(DEBOUNCE)
        const before = (yield* rb.block("deploy")).filesOnDisk
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        const after = (yield* rb.block("deploy")).filesOnDisk
        yield* tick(60_000)
        return { watches, before, after }
      }),
    )
    expect(result.before).toBeUndefined()
    expect(result.after?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    expect(watching.calls).toHaveLength(result.watches)
  })

  it("looks once for many watches opening and closing in a row", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        yield* opened("notice")
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        const before = watched.reads.length
        for (const _ of [1, 2, 3, 4]) {
          yield* Queue.offer(watched.besides, { type: "ready", again: true })
          yield* tick(SETTLES_IN / 2)
        }
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        yield* tick(60_000)
        return watched.reads.slice(before)
      }),
    )
    expect(result).toEqual(["/rb/deploy.sh", "/rb/scripts/nested.sh", "/rb/templates/a.txt"])
  })

  it("in `runbook`, reloads a save no watch reported once another watch opened, and tells nothing on a look that finds no change", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        const lookAgain = Effect.gen(function* () {
          yield* Queue.offer(watched.besides, { type: "ready", again: true })
          yield* tick(SETTLES_IN)
          yield* tick(DEBOUNCE)
        })
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        watched.dropping = true
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved unreported.`)
        yield* lookAgain
        yield* lookAgain
        yield* rb.close
        return yield* rb.logged
      }),
    )
    expect(result.filter((tag) => tag === "DocumentChanged")).toHaveLength(1)
  })

  it("still sees a file saved after the second look", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE)
        return (yield* rb.block("deploy")).filesOnDisk
      }),
    )
    expect(result?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
  })

  it("reads nothing and logs nothing once a session is closed within a second of its watch being ready", async () => {
    const logged: Array<unknown> = []
    const capture = Logger.make<unknown, void>(({ message }) => {
      logged.push(message)
    })
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* tick(DEBOUNCE)
        yield* rb.close
        const count = () => ({
          reads: watched.reads.length,
          runbookReads: watched.runbookReads,
          runbookReadsRun: watched.runbookReadsRun,
        })
        const before = count()
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        const after = count()
        return { before, after, open: watched.open }
      }).pipe(Effect.provide(Logger.layer([capture]))),
    )
    expect(result.after).toEqual(result.before)
    expect(result.open).toBe(0)
    expect(logged).toEqual([])
  })

  it("in `notice`, reads the runbook once at each of the two times it reads the named files", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        yield* opened("notice")
        yield* tick(DEBOUNCE)
        const before = watched.reads.length
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        return { again: watched.reads.length - before, runbookReads: watched.runbookReads }
      }),
    )
    expect(result).toEqual({ again: 3, runbookReads: 3 })
  })

  it("shows a save of a file a reload names that the new watch, just ready, didn't report", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write("/rb/lib/added.sh", "echo added\n")
        yield* rb.write(
          RUNBOOK,
          runbookOf(
            '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
            '<Run id="added" path="lib/added.sh" outputs={["out"]} />',
          ),
        )
        yield* tick(DEBOUNCE)
        yield* tick(DEBOUNCE)
        watched.dropping = true
        yield* rb.write("/rb/lib/added.sh", "echo added v2\n")
        yield* settle
        watched.dropping = false
        const unreported = (yield* rb.block("added")).filesOnDisk
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        return { unreported, added: (yield* rb.block("added")).filesOnDisk }
      }),
    )
    expect(result.unreported).toBeUndefined()
    expect(result.added?.files).toMatchObject([{ path: "lib/added.sh", change: "modified" }])
  })

  it("refuses once a runbook broken, or removed, before its watch is ready, though it reads it again", async () => {
    for (const [text, held] of [
      ["<Nope />", "Invalid"],
      [undefined, "Unreadable"],
    ] as const) {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const files = yield* FileSystem
          watched.startingWatch = () =>
            text === undefined ? Effect.ignore(files.rm(RUNBOOK)) : files.writeFile(RUNBOOK, text)
          const rb = yield* opened("runbook")
          yield* tick(DEBOUNCE)
          yield* tick(SETTLES_IN)
          yield* tick(DEBOUNCE)
          const { reloadHeld } = yield* rb.session
          yield* rb.close
          return { held: reloadHeld?._tag, logged: yield* rb.logged }
        }),
      )
      expect(result.held).toBe(held)
      expect(result.logged.filter((tag) => tag === "ReloadHeldChanged")).toHaveLength(1)
    }
  })

  it("says the runbook can't be read when its watch, just ready, didn't report it removed", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbook")
        yield* tick(DEBOUNCE)
        watched.dropping = true
        yield* rb.remove(RUNBOOK)
        yield* settle
        watched.dropping = false
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        yield* tick(GONE_AFTER)
        return (yield* rb.session).reloadHeld?._tag
      }),
    )
    expect(result).toBe("Unreadable")
  })

  it.each([
    ["at its second look, within the second it waits for it", DEBOUNCE, SETTLES_IN, undefined],
    ["at a later look, once it is refused", DEBOUNCE + GONE_AFTER, 2_000, "Unreadable"],
  ] as const)(
    "reloads a runbook missing as its watch became ready, whose return went unreported, %s",
    async (_, away, looksAfter, missing) => {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const files = yield* FileSystem
          watched.startingWatch = () => Effect.ignore(files.rm(RUNBOOK))
          watched.dropping = true
          const rb = yield* opened("runbook")
          yield* tick(away)
          const before = (yield* rb.session).reloadHeld?._tag
          delete watched.startingWatch
          yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nBack.`)
          yield* tick(looksAfter - away)
          yield* tick(DEBOUNCE)
          const { reloadHeld, runbookOnDisk } = yield* rb.session
          return {
            before,
            held: reloadHeld?._tag,
            runbookOnDisk,
            reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
          }
        }),
      )
      expect(result).toEqual({
        before: missing,
        held: undefined,
        runbookOnDisk: undefined,
        reloaded: true,
      })
    },
  )

  it("reloads an unreported save of the runbook after its watch reported a save of a file it names", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(DEBOUNCE)
        watched.dropping = true
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved at once.`)
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        return (yield* rb.document).hash !== rb.view.trust.hash
      }),
    )
    expect(result).toBe(true)
  })

  it("reloads an unreported save of the runbook after a reload its first watch reported started another", async () => {
    const { result, watching } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write("/rb/lib/added.sh", "echo added\n")
        yield* rb.write(RUNBOOK, '<Run id="added" path="lib/added.sh" outputs={["out"]} />')
        yield* tick(DEBOUNCE)
        yield* tick(DEBOUNCE)
        const { hash } = yield* rb.document
        watched.dropping = true
        yield* rb.write(RUNBOOK, '<Run id="again" path="lib/added.sh" outputs={["out"]} />')
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        return { first: hash !== rb.view.trust.hash, second: (yield* rb.document).hash !== hash }
      }),
    )
    expect(watching.calls.at(-1)?.paths).toEqual(["/rb", "/rb/lib"])
    expect(result).toEqual({ first: true, second: true })
  })

  it("counts the second before it reads again from when its last watch is ready", async () => {
    const scanning = Deferred.makeUnsafe<void>()
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        watched.startingWatch = (paths) =>
          paths.includes("/rb/templates") ? Deferred.await(scanning) : Effect.void
        const rb = yield* opened("notice")
        yield* tick(SETTLES_IN / 2)
        yield* Deferred.succeed(scanning, undefined)
        yield* tick(SETTLES_IN / 2)
        yield* tick(DEBOUNCE)
        watched.dropping = true
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        return (yield* rb.block("deploy")).filesOnDisk
      }),
    )
    expect(result?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
  })

  describe.each([
    ["folder is swapped for another", (watched: Watching) => (watched.folderIdentity = "other")],
    ["link points elsewhere", (watched: Watching) => (watched.leadsTo = "/other/runbook.mdx")],
  ])("a runbook whose %s", (_, swap) => {
    const LOOKS_EVERY = 2_000
    const SWAPPED = `${RUNBOOK_TEXT}\n\nSwapped.`
    const swappedFor = (rb: Effect.Success<ReturnType<typeof followed>>, watched: Watching) =>
      Effect.gen(function* () {
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        watched.dead = watched.calls.length
        yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
        swap(watched)
      })
    const onDisk = (rb: Effect.Success<ReturnType<typeof followed>>) =>
      Effect.gen(function* () {
        const { runbookOnDisk, trust } = yield* rb.session
        return { runbookOnDisk, hash: (yield* rb.document).hash, trusted: trust.trusted }
      })

    it.each(["notice", "runbook", "runbookAndFiles"] as const)(
      "is noticed with `%s` within 2 seconds, trusted as after a save, and then has its saves seen",
      async (mode) => {
        const { result } = await withWatch((watched) =>
          Effect.gen(function* () {
            const rb = yield* opened(mode)
            yield* rb.trust
            yield* swappedFor(rb, watched)
            yield* rb.write(RUNBOOK, SWAPPED)
            yield* tick(LOOKS_EVERY)
            yield* tick(DEBOUNCE)
            const noticed = yield* onDisk(rb)
            const script = (yield* rb.block("deploy")).filesOnDisk?.files
            const ran = ranWith(asTask((yield* rb.run("deploy")).block))
            yield* rb.write(RUNBOOK, `${SWAPPED}\n\nSaved.`)
            yield* tick(DEBOUNCE)
            return { noticed, script, ran, saved: yield* onDisk(rb) }
          }),
        )
        const { noticed, saved } = result
        expect(noticed.trusted).toBe(true)
        if (mode === "notice") {
          expect(noticed.runbookOnDisk?._tag).toBe("Changed")
          expect(saved.runbookOnDisk).not.toEqual(noticed.runbookOnDisk)
        } else expect(saved.hash).not.toEqual(noticed.hash)
        if (mode === "runbookAndFiles")
          expect(result.ran).toMatchObject({ value: "echo deploy v2\n" })
        else {
          expect(result.ran).toMatchObject(AS_OPENED)
          expect(result.script).toMatchObject([{ path: "deploy.sh", change: "modified" }])
        }
      },
    )

    it("brings no notice when its text is the same, and then has its saves seen", async () => {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const rb = yield* opened("notice")
          yield* swappedFor(rb, watched)
          yield* tick(LOOKS_EVERY)
          yield* tick(DEBOUNCE)
          const same = (yield* rb.session).runbookOnDisk
          yield* rb.write(RUNBOOK, SWAPPED)
          yield* tick(DEBOUNCE)
          return { same, saved: (yield* rb.session).runbookOnDisk?._tag }
        }),
      )
      expect(result).toEqual({ same: undefined, saved: "Changed" })
    })
  })

  describe("a runbook that is missing for a while, and is back", () => {
    const LOOKS_EVERY = 2_000
    const looksTwice = Effect.andThen(tick(SETTLES_IN), tick(DEBOUNCE))
    /** Out of reach and back with the same text, and the watches of then report nothing more. */
    const awayAndBack = (
      watched: Watching,
      rb: Effect.Success<ReturnType<typeof followed>>,
      { reported }: { readonly reported: boolean },
    ) =>
      Effect.gen(function* () {
        watched.dropping = !reported
        yield* rb.remove(RUNBOOK)
        yield* tick(reported ? DEBOUNCE : LOOKS_EVERY)
        watched.dead = watched.calls.length
        yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
        watched.dropping = false
        yield* tick(LOOKS_EVERY)
        yield* tick(DEBOUNCE)
      })

    it.each([
      ["notice", true],
      ["notice", false],
      ["runbook", true],
      ["runbook", false],
      ["runbookAndFiles", true],
      ["runbookAndFiles", false],
    ] as const)(
      "in `%s`, is watched again, so later saves count, with its going reported: %p",
      async (mode, reported) => {
        const { result, watching } = await withWatch((watched) =>
          Effect.gen(function* () {
            const rb = yield* opened(mode)
            yield* tick(DEBOUNCE)
            yield* looksTwice
            const watches = watched.calls.length
            yield* awayAndBack(watched, rb, { reported })
            const again = watched.calls.length - watches
            yield* looksTwice
            yield* tick(LOOKS_EVERY)
            const { reloadHeld } = yield* rb.session
            return {
              again: again / watches,
              more: watched.calls.length - watches - again,
              held: reloadHeld?._tag,
              saves: yield* afterSaves(rb),
            }
          }),
        )
        expect(result).toEqual({ again: 1, more: 0, held: undefined, saves: AFTER_SAVES[mode] })
        expect(watching.open).toBe(0)
      },
    )

    it.each(["notice", "runbook", "runbookAndFiles"] as const)(
      "in `%s`, is watched again when its watch reported only its going, and no look found it missing",
      async (mode) => {
        const { result } = await withWatch((watched) =>
          Effect.gen(function* () {
            const rb = yield* opened(mode)
            yield* tick(DEBOUNCE)
            yield* looksTwice
            yield* rb.remove(RUNBOOK)
            yield* settle
            watched.dead = watched.calls.length
            yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
            yield* tick(LOOKS_EVERY)
            yield* tick(DEBOUNCE)
            yield* looksTwice
            return yield* afterSaves(rb)
          }),
        )
        expect(result).toEqual(AFTER_SAVES[mode])
      },
    )

    describe("saved by an editor that deletes it and is slow to write it anew", () => {
      const WAITS = `${RUNBOOK_TEXT}\n\n<Run id="wait" command="wait" />`
      const CHANGED = `${WAITS}\n\nChanged.`
      const justLooked = tick(LOOKS_EVERY - SETTLES_IN - 2 * DEBOUNCE)
      const savedSlowly = (rb: Effect.Success<ReturnType<typeof followed>>) =>
        Effect.gen(function* () {
          yield* rb.remove(RUNBOOK)
          yield* tick(DEBOUNCE)
          yield* rb.write(RUNBOOK, CHANGED)
          yield* tick(DEBOUNCE)
        })

      it("with `--watch`, takes the runbook alone, and shows a script saved after it as changed", async () => {
        const { result, watching } = await withWatch(
          () =>
            Effect.gen(function* () {
              const rb = yield* opened("runbookAndFiles")
              yield* rb.trust
              yield* tick(DEBOUNCE)
              yield* looksTwice
              yield* justLooked
              yield* rb.remove(RUNBOOK)
              yield* tick(150)
              yield* rb.write(RUNBOOK, CHANGED)
              yield* tick(DEBOUNCE)
              const taken = (yield* rb.document).hash
              yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
              yield* tick(DEBOUNCE)
              yield* tick(LOOKS_EVERY)
              yield* tick(DEBOUNCE)
              yield* looksTwice
              return {
                reloaded: taken !== rb.view.trust.hash,
                again: (yield* rb.document).hash !== taken,
                deploy: (yield* rb.block("deploy")).filesOnDisk?.files,
                trusted: (yield* rb.session).trust.trusted,
              }
            }),
          { runbook: WAITS },
        )
        expect(watching.calls.length).toBeGreaterThan(2)
        expect(result).toMatchObject({
          reloaded: true,
          again: false,
          deploy: [{ path: "deploy.sh", change: "modified" }],
          trusted: true,
        })
      })

      it("shows a script saved between the old watches and the new ones", async () => {
        const { result, watching } = await withWatch(
          (watched) =>
            Effect.gen(function* () {
              const files = yield* FileSystem
              const rb = yield* opened("notice")
              yield* tick(DEBOUNCE)
              yield* looksTwice
              yield* justLooked
              yield* savedSlowly(rb)
              watched.startingWatch = () => {
                delete watched.startingWatch
                return files.writeFile("/rb/deploy.sh", "echo deploy v2\n")
              }
              yield* tick(LOOKS_EVERY)
              yield* tick(DEBOUNCE)
              return (yield* rb.block("deploy")).filesOnDisk?.files
            }),
          { runbook: WAITS },
        )
        expect(watching.calls).toHaveLength(4)
        expect(result).toMatchObject([{ path: "deploy.sh", change: "modified" }])
      })

      it.each([
        ["the watcher's reload", "watcher", "runs on", true],
        ["the watcher's reload", "watcher", "has ended", true],
        ["a View > Reload", "reread", "runs on", false],
        ["a View > Reload", "reread", "has ended", false],
      ] as const)(
        "asks for the trust once, or not at all, for %s (%s) that waits for a step, when the step %s as it is read again: trusted %p",
        async (_, by, step, trusted) => {
          const run = gate()
          const { result } = await withWatch(
            (watched) =>
              Effect.gen(function* () {
                const reloads = yield* RunbookReloads
                const rb = yield* opened("runbookAndFiles")
                yield* rb.trust
                yield* tick(DEBOUNCE)
                yield* looksTwice
                yield* justLooked
                yield* rb.start("wait")
                yield* Deferred.await(run.taken)
                yield* savedSlowly(rb)
                if (by === "reread") yield* reloads.reload(rb.view.session, "read", "reread")
                const waiting = (yield* rb.session).reloadHeld?._tag
                const watches = watched.calls.length
                const end = Effect.andThen(Deferred.succeed(run.open, undefined), settle)
                if (step === "has ended") yield* end
                yield* tick(LOOKS_EVERY)
                yield* tick(DEBOUNCE)
                yield* looksTwice
                const again = watched.calls.length > watches
                yield* end
                const { trust, reloadHeld } = yield* rb.session
                yield* rb.close
                const logged = yield* rb.logged
                const count = (tag: string) => logged.filter((one) => one === tag).length
                return {
                  waiting,
                  again,
                  held: reloadHeld?._tag,
                  trusted: trust.trusted,
                  changed: trust.hash !== rb.view.trust.hash,
                  taken: count("DocumentChanged"),
                  heldSaid: count("ReloadHeldChanged"),
                }
              }),
            { runbook: WAITS, scripts: { wait: run.script } },
          )
          expect(result).toEqual({
            waiting: "Running",
            again: true,
            held: undefined,
            trusted,
            changed: true,
            taken: 1,
            heldSaid: 2,
          })
        },
      )
    })

    it("is watched again when a reload began to watch it while it was missing", async () => {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const files = yield* FileSystem
          const text = '<Run id="added" command="deploy" path="lib/added.sh" outputs={["out"]} />'
          const rb = yield* opened("runbook")
          yield* tick(DEBOUNCE)
          yield* looksTwice
          yield* rb.write("/rb/lib/added.sh", "echo added\n")
          watched.startingWatch = (paths) =>
            paths.includes("/rb/lib") ? Effect.ignore(files.rm(RUNBOOK)) : Effect.void
          yield* rb.write(RUNBOOK, text)
          yield* tick(DEBOUNCE)
          delete watched.startingWatch
          watched.dead = watched.calls.length
          yield* rb.write(RUNBOOK, text)
          yield* tick(LOOKS_EVERY)
          yield* tick(DEBOUNCE)
          yield* looksTwice
          const { hash } = yield* rb.document
          yield* rb.write("/rb/lib/added.sh", "echo added v2\n")
          yield* rb.write(RUNBOOK, `${text}\n\nSaved.`)
          yield* tick(DEBOUNCE)
          return {
            added: (yield* rb.block("added")).filesOnDisk?.files,
            reloaded: (yield* rb.document).hash !== hash,
          }
        }),
      )
      expect(result.added).toMatchObject([{ path: "lib/added.sh", change: "modified" }])
      expect(result.reloaded).toBe(true)
    })

    it.each([
      ["is a file now in place of its folder", "ENOTDIR", 2],
      ["can't be looked at", "EACCES", 1],
    ] as const)("%s (%s): sets of watches in all, %p", async (_, code, watches) => {
      const { watching } = await withWatch((watched) =>
        Effect.gen(function* () {
          yield* opened("notice")
          yield* tick(DEBOUNCE)
          const cause = Object.assign(new Error(code), { code })
          watched.statFails = new FileReadError({ path: RUNBOOK, cause })
          yield* tick(LOOKS_EVERY)
          delete watched.statFails
          yield* tick(LOOKS_EVERY)
          yield* tick(LOOKS_EVERY)
        }),
      )
      expect(watching.calls.filter(({ depth }) => depth === 0)).toHaveLength(watches)
    })

    it("with `--watch`, is watched again at most once each 2 seconds while its reload finds no file and a look finds one", async () => {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const rb = yield* opened("runbookAndFiles")
          yield* tick(DEBOUNCE)
          yield* looksTwice
          const sets = () => watched.calls.filter(({ depth }) => depth === 0).length
          const cause = Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" })
          watched.readFails = new FileReadError({ path: RUNBOOK, cause })
          yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved.`)
          yield* tick(DEBOUNCE)
          const refused = (yield* rb.session).reloadHeld?._tag
          const again: Array<number> = []
          for (let look = 0; look < 4; look++) {
            const before = sets()
            yield* tick(LOOKS_EVERY)
            again.push(sets() - before)
          }
          delete watched.readFails
          yield* tick(LOOKS_EVERY)
          yield* tick(DEBOUNCE)
          return { refused, again, held: (yield* rb.session).reloadHeld }
        }),
      )
      expect(result).toEqual({ refused: "Unreadable", again: [1, 1, 1, 1], held: undefined })
    })

    it("says what is wrong with it now when it is back and too large, not that there is no file", async () => {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const rb = yield* opened("runbook")
          yield* tick(DEBOUNCE)
          yield* looksTwice
          yield* rb.remove(RUNBOOK)
          yield* tick(DEBOUNCE)
          yield* tick(GONE_AFTER)
          const missing = (yield* rb.session).reloadHeld?._tag
          watched.dead = watched.calls.length
          yield* rb.write(RUNBOOK, "x".repeat(MAX_RUNBOOK_BYTES + 1))
          yield* tick(LOOKS_EVERY)
          return { missing, back: (yield* rb.session).reloadHeld?._tag }
        }),
      )
      expect(result).toEqual({ missing: "Unreadable", back: "Invalid" })
    })

    it("keeps its trust, its runs and the copy scripts get, though the copy was read while it was missing", async () => {
      const COPIES = '<Copies id="copy" command="cat lib.sh" />'
      const text = `${COPIES}\n\n${RUNBOOK_TEXT}`
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const files = yield* FileSystem
            const rb = yield* opened("runbookAndFiles")
            yield* rb.trust
            yield* tick(DEBOUNCE)
            yield* looksTwice
            yield* rb.run("deploy")
            const copied = Effect.gen(function* () {
              return ranWith(asTask((yield* rb.run("copy")).block))
            })
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* settle
            watched.dropping = true
            watched.found = files.rm("/rb", { recursive: true })
            yield* tick(DEBOUNCE)
            const missing = yield* copied
            watched.dead = watched.calls.length
            for (const folder of FOLDERS) yield* files.mkdir(folder, { recursive: true })
            for (const [file, held] of Object.entries({ ...FILES, "/rb/lib.sh": "v2\n" }))
              yield* rb.write(file, held)
            yield* rb.write(RUNBOOK, text)
            watched.dropping = false
            yield* tick(LOOKS_EVERY)
            yield* tick(DEBOUNCE)
            const back = yield* copied
            const deploy = yield* rb.block("deploy")
            yield* rb.write("/rb/lib.sh", "v3\n")
            yield* tick(DEBOUNCE)
            const saved = yield* copied
            const { trust, reloadHeld } = yield* rb.session
            const { hash } = yield* rb.document
            yield* rb.close
            return {
              sameHash: hash === rb.view.trust.hash,
              copies: { missing, back, saved },
              deploy: { status: statusOf(deploy), changed: deploy.filesOnDisk },
              trusted: trust.trusted,
              reloadHeld,
              logged: (yield* rb.logged).filter((tag) =>
                ["TrustChanged", "OutputsWithdrawn deploy"].includes(tag),
              ),
            }
          }),
        { runbook: text, files: { ...FILES, "/rb/lib.sh": "v1\n" } },
      )
      expect(result).toEqual({
        sameHash: true,
        copies: {
          missing: { _tag: "Shown", value: "(no copy)" },
          back: { _tag: "Shown", value: "v2\n" },
          saved: { _tag: "Shown", value: "v3\n" },
        },
        deploy: { status: { _tag: "Done", outcome: "success" }, changed: undefined },
        trusted: true,
        reloadHeld: undefined,
        logged: ["TrustChanged"],
      })
    })
  })

  describe("what is at the runbook's path now", () => {
    const LOOKS_EVERY = 2_000
    const EDITED = `${RUNBOOK_TEXT}\n\nEdited.`
    const AGAIN = `${RUNBOOK_TEXT}\n\nEdited again.`
    /** Named, as `toEqual` takes a list that ends in `undefined` for one without it. */
    const AS_READ = "as read"
    const GONE = { _tag: "Gone", path: RUNBOOK } as const
    const changedTo = (text: string) => ({ _tag: "Changed", hash: runbookHash(text) }) as const
    const CHANGED_PAST_THE_LIMIT = { _tag: "Changed", hash: expect.any(String) } as const
    type Followed = Effect.Success<ReturnType<typeof followed>>

    /** Opens the runbook, lets both first looks pass, and gives each value its events tell from then on. */
    const told = async (
      mode: WatchMode,
      test: (
        rb: Followed,
        watched: Watching,
      ) => Effect.Effect<void, unknown, Caller | FileSystem | RunbookReloads>,
      options: Options = {},
    ) => {
      const { result, watching } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const engine = yield* Engine
            const rb = yield* opened(mode)
            const { session } = rb.view
            const recording = yield* Effect.forkChild(Stream.runCollect(engine.events({ session })))
            yield* tick(DEBOUNCE)
            yield* tick(SETTLES_IN)
            yield* tick(LOOKS_EVERY - SETTLES_IN - DEBOUNCE)
            yield* test(rb, watched)
            const { runbookOnDisk, reloadHeld, trust } = yield* rb.session
            yield* rb.close
            const events: ReadonlyArray<EventEnvelope> = yield* Fiber.join(recording)
            return {
              now: runbookOnDisk,
              held: reloadHeld?._tag,
              trusted: trust.trusted,
              events: events.map(({ event }) => event),
            }
          }),
        options,
      )
      expect(watching.open).toBe(0)
      return {
        ...result,
        said: result.events.flatMap((event) =>
          event._tag === "RunbookOnDiskChanged" ? [event.runbookOnDisk ?? AS_READ] : [],
        ),
      }
    }

    it("says a save with other text, each by its own hash, and stops once the text is back as it was", async () => {
      const { said, now, events } = await told("notice", (rb) =>
        Effect.gen(function* () {
          for (const text of [RUNBOOK_TEXT, EDITED, EDITED, AGAIN, RUNBOOK_TEXT]) {
            yield* rb.write(RUNBOOK, text)
            yield* tick(DEBOUNCE)
          }
        }),
      )
      expect(said).toEqual([changedTo(EDITED), changedTo(AGAIN), AS_READ])
      expect(now).toBeUndefined()
      expect(events.filter(({ _tag }) => _tag === "DocumentChanged")).toEqual([])
    })

    it("says a save made while the session opened, which no watch reported", async () => {
      const { result } = await withWatch((watched) =>
        Effect.gen(function* () {
          const files = yield* FileSystem
          watched.startingWatch = () => files.writeFile(RUNBOOK, EDITED)
          const rb = yield* opened("notice")
          yield* tick(DEBOUNCE)
          return (yield* rb.session).runbookOnDisk
        }),
      )
      expect(result).toEqual(changedTo(EDITED))
    })

    it("in `notice`, runs a block as the session holds it, though the file gives it another command by now", async () => {
      const edited = RUNBOOK_TEXT.replace('command="deploy"', 'command="edited"')
      const { said } = await told("notice", (rb) =>
        Effect.gen(function* () {
          yield* rb.trust
          yield* rb.write(RUNBOOK, edited)
          yield* tick(DEBOUNCE)
          expect(ranWith(asTask((yield* rb.run("deploy")).block))).toEqual(AS_OPENED)
        }),
      )
      expect(said).toEqual([changedTo(edited)])
    })

    it.each(["runbook", "runbookAndFiles"] as const)(
      "says no save in `%s`, which reloads it, also after the file was gone",
      async (mode) => {
        const { said, events } = await told(mode, (rb) =>
          Effect.gen(function* () {
            yield* rb.remove(RUNBOOK)
            yield* tick(DEBOUNCE + GONE_AFTER)
            yield* rb.write(RUNBOOK, EDITED)
            yield* tick(DEBOUNCE)
            yield* rb.write(RUNBOOK, "<Nope />")
            yield* tick(DEBOUNCE)
          }),
        )
        expect(said).toEqual([GONE, AS_READ])
        expect(events.filter(({ _tag }) => _tag === "DocumentChanged")).toHaveLength(1)
      },
    )

    it("says nothing of a file missing for under a second, twice in a row, and says it is gone after that", async () => {
      const seen: Array<unknown> = []
      const { said } = await told("notice", (rb) =>
        Effect.gen(function* () {
          for (let time = 0; time < 2; time++) {
            yield* rb.remove(RUNBOOK)
            yield* tick(999)
            yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
            yield* settle
          }
          yield* tick(LOOKS_EVERY)
          seen.push((yield* rb.session).runbookOnDisk)
          yield* rb.remove(RUNBOOK)
          yield* tick(DEBOUNCE + GONE_AFTER)
          seen.push((yield* rb.session).runbookOnDisk)
        }),
      )
      expect(seen).toEqual([undefined, GONE])
      expect(said).toEqual([GONE])
    })

    it.each([
      ["notice", true, []],
      ["notice", false, []],
      ["runbookAndFiles", true, ["Unreadable", AS_READ]],
      ["runbookAndFiles", false, ["Unreadable", AS_READ]],
    ] as const)(
      "in `%s`, says it is gone within 5 seconds, and back within 5 more, its going reported: %p",
      async (mode, reported, held) => {
        const seen: Array<unknown> = []
        const { events } = await told(mode, (rb, watched) =>
          Effect.gen(function* () {
            watched.dropping = !reported
            yield* rb.remove(RUNBOOK)
            for (let second = 0; second < 5; second++) yield* tick(1_000)
            seen.push((yield* rb.session).runbookOnDisk)
            const watches = watched.calls.length
            for (let second = 0; second < 9; second++) yield* tick(1_000)
            expect(watched.calls).toHaveLength(watches)
            watched.dead = watches
            yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
            for (let second = 0; second < 5; second++) yield* tick(1_000)
            seen.push((yield* rb.session).runbookOnDisk ?? AS_READ)
          }),
        )
        expect(seen).toEqual([GONE, AS_READ])
        const about = events.flatMap((event) =>
          event._tag === "RunbookOnDiskChanged"
            ? [["on disk", event.runbookOnDisk?._tag ?? AS_READ]]
            : event._tag === "ReloadHeldChanged"
              ? [["held", event.held?._tag ?? AS_READ]]
              : [],
        )
        expect(about.filter(([what]) => what === "on disk")).toEqual([
          ["on disk", "Gone"],
          ["on disk", AS_READ],
        ])
        expect(about.filter(([what]) => what === "held")).toEqual(held.map((tag) => ["held", tag]))
        expect(about[0]).toEqual(["on disk", "Gone"])
        expect(events.map(({ _tag }) => _tag)).not.toContain("DocumentChanged")
      },
    )

    it("waits its second for a file that goes just as a look finds it", async () => {
      const { said } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          const files = yield* FileSystem
          yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
          yield* settle
          watched.dropping = true
          watched.found = files.rm(RUNBOOK)
          yield* tick(DEBOUNCE)
          expect((yield* rb.session).runbookOnDisk).toBeUndefined()
          yield* tick(LOOKS_EVERY)
          yield* tick(DEBOUNCE + GONE_AFTER)
        }),
      )
      expect(said).toEqual([GONE])
    })

    it("says it changed when it is back with other text", async () => {
      const { said } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          yield* rb.remove(RUNBOOK)
          yield* tick(DEBOUNCE + GONE_AFTER)
          watched.dead = watched.calls.length
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(LOOKS_EVERY)
          yield* tick(DEBOUNCE)
        }),
      )
      expect(said).toEqual([GONE, changedTo(EDITED)])
    })

    it("says it changed once more when a second save came while a reload waited for a step", async () => {
      const run = gate()
      const runbook = `${RUNBOOK_TEXT}\n\n<Run id="wait" command="wait" />`
      const during: Array<unknown> = []
      const { said, now, held, trusted } = await told(
        "notice",
        (rb) =>
          Effect.gen(function* () {
            const reloads = yield* RunbookReloads
            yield* rb.trust
            yield* rb.start("wait")
            yield* Deferred.await(run.taken)
            yield* rb.write(RUNBOOK, `${runbook}\n\nFirst.`)
            yield* tick(DEBOUNCE)
            during.push((yield* reloads.reload(rb.view.session, "read", "reread"))._tag)
            yield* rb.write(RUNBOOK, `${runbook}\n\nSecond.`)
            yield* tick(DEBOUNCE)
            during.push((yield* rb.session).reloadHeld?._tag)
            yield* Deferred.succeed(run.open, undefined)
            yield* tick(DEBOUNCE)
            expect(JSON.stringify(yield* rb.document)).toContain("First.")
          }),
        { runbook, scripts: { wait: run.script } },
      )
      expect(during).toEqual(["Running", "Running"])
      expect(said).toEqual([changedTo(`${runbook}\n\nFirst.`), changedTo(`${runbook}\n\nSecond.`)])
      expect({ now, held, trusted }).toEqual({
        now: changedTo(`${runbook}\n\nSecond.`),
        held: undefined,
        trusted: false,
      })
    })

    it("says nothing more once a View > Reload has read the saved text, which asks for the trust", async () => {
      const { said, trusted } = await told("notice", (rb) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          yield* rb.trust
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(DEBOUNCE)
          expect(yield* reloads.reload(rb.view.session, "read", "reread")).toEqual({
            _tag: "Reloaded",
          })
        }),
      )
      expect(said).toEqual([changedTo(EDITED), AS_READ])
      expect(trusted).toBe(false)
    })

    it("says nothing of a save that a View > Reload read before any look did", async () => {
      const { said } = await told("notice", (rb) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          yield* rb.write(RUNBOOK, EDITED)
          yield* reloads.reload(rb.view.session, "read", "reread")
          yield* tick(LOOKS_EVERY)
        }),
      )
      expect(said).toEqual([])
    })

    it("answers a View > Reload that waits for a look's read with the text saved since, and asks for the trust", async () => {
      const slow = {
        path: RUNBOOK,
        taken: Deferred.makeUnsafe<void>(),
        open: Deferred.makeUnsafe<void>(),
      }
      const { said, now, trusted } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          yield* rb.trust
          watched.heldRead = slow
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(DEBOUNCE)
          yield* Deferred.await(slow.taken)
          yield* rb.write(RUNBOOK, AGAIN)
          const asked = yield* Effect.forkChild(reloads.reload(rb.view.session, "read", "reread"))
          yield* settle
          yield* Deferred.succeed(slow.open, undefined)
          expect(yield* Fiber.join(asked)).toEqual({ _tag: "Reloaded" })
          yield* tick(DEBOUNCE)
          expect(JSON.stringify(yield* rb.document)).toContain("Edited again.")
        }),
      )
      expect(said).toEqual([changedTo(EDITED), AS_READ])
      expect({ now, trusted }).toEqual({ now: undefined, trusted: false })
    })

    it("stands beside a reload that found errors, and stays until the file is right", async () => {
      const { said, held } = await told("notice", (rb) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          yield* rb.write(RUNBOOK, "<Nope />")
          yield* tick(DEBOUNCE)
          yield* reloads.reload(rb.view.session, "read", "reread")
          yield* tick(LOOKS_EVERY)
          expect((yield* rb.session).reloadHeld?._tag).toBe("Invalid")
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(DEBOUNCE)
        }),
      )
      expect(said).toEqual([changedTo("<Nope />"), changedTo(EDITED)])
      expect(held).toBe("Invalid")
    })

    it.each([
      ["and a look had seen it go", DEBOUNCE + GONE_AFTER, true],
      ["between two looks", 100, false],
    ] as const)(
      "in `notice`, drops a View > Reload's refusal of a missing file once it is back, %s",
      async (_, away, seen) => {
        const refused: Array<unknown> = []
        const { said, held } = await told("notice", (rb, watched) =>
          Effect.gen(function* () {
            const reloads = yield* RunbookReloads
            watched.dropping = !seen
            yield* rb.remove(RUNBOOK)
            yield* tick(away)
            refused.push(yield* reloads.reload(rb.view.session, "read", "reread"))
            refused.push((yield* rb.session).reloadHeld)
            watched.dead = watched.calls.length
            yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
            yield* tick(LOOKS_EVERY)
          }),
        )
        const why = { _tag: "Unreadable", message: `There is no file at ${RUNBOOK}.` }
        expect(refused).toEqual([why, why])
        expect(held).toBeUndefined()
        expect(said).toEqual(seen ? [GONE, AS_READ] : [])
      },
    )

    const BROKEN = "<Nope />"
    const TOO_LONG = `${RUNBOOK_TEXT.padEnd(MAX_RUNBOOK_BYTES, " ")}more`
    const askedReload = (rb: Followed) =>
      Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(rb.view.session, "read", "reread"))

    it.each([
      ["errors", BROKEN],
      ["a file over the size limit", TOO_LONG],
    ])(
      "in `notice`, drops a View > Reload's refusal for %s once the text is as it was, and says the next edit",
      async (_, refused) => {
        const { said, held, events } = await told("notice", (rb) =>
          Effect.gen(function* () {
            yield* rb.write(RUNBOOK, refused)
            yield* tick(DEBOUNCE)
            expect((yield* askedReload(rb))._tag).toBe("Invalid")
            yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
            yield* tick(DEBOUNCE)
            const { reloadHeld, runbookOnDisk } = yield* rb.session
            expect([reloadHeld, runbookOnDisk]).toEqual([undefined, undefined])
            yield* rb.write(RUNBOOK, EDITED)
            yield* tick(DEBOUNCE)
          }),
        )
        expect(said).toEqual([CHANGED_PAST_THE_LIMIT, AS_READ, changedTo(EDITED)])
        expect(held).toBeUndefined()
        expect(events.filter(({ _tag }) => _tag === "ReloadHeldChanged")).toHaveLength(2)
        expect(events.filter(({ _tag }) => _tag === "DocumentChanged")).toEqual([])
      },
    )

    it("in `notice`, drops a View > Reload's refusal of a file that can't be read once it can be and is as it was, though no watch reports it", async () => {
      const { said, held } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          watched.dropping = true
          watched.readFails = new FileReadError({ path: RUNBOOK, cause: new Error("EACCES") })
          expect((yield* askedReload(rb))._tag).toBe("Unreadable")
          yield* tick(LOOKS_EVERY + DEBOUNCE)
          expect((yield* rb.session).reloadHeld?._tag).toBe("Unreadable")
          delete watched.readFails
          yield* tick(LOOKS_EVERY + DEBOUNCE)
        }),
      )
      expect(held).toBeUndefined()
      expect(said).toEqual([])
    })

    it.each(["runbook", "runbookAndFiles"] as const)(
      "in `%s`, drops a View > Reload's refusal of a file that can't be read once it can be, with no save",
      async (mode) => {
        const { held, trusted } = await told(mode, (rb, watched) =>
          Effect.gen(function* () {
            yield* rb.trust
            watched.dropping = true
            watched.readFails = new FileReadError({ path: RUNBOOK, cause: new Error("EACCES") })
            expect((yield* askedReload(rb))._tag).toBe("Unreadable")
            yield* tick(LOOKS_EVERY + DEBOUNCE)
            expect((yield* rb.session).reloadHeld?._tag).toBe("Unreadable")
            delete watched.readFails
            yield* tick(LOOKS_EVERY + DEBOUNCE)
          }),
        )
        expect({ held, trusted }).toEqual({ held: undefined, trusted: true })
      },
    )

    it.each(["runbook", "runbookAndFiles"] as const)(
      "in `%s`, reloads a refused read once each time the file can be read again, on the same watch",
      async (mode) => {
        const inner = testFileSystem({ [RUNBOOK]: RUNBOOK_TEXT }, ["/rb"])
        let readable = true
        let refused = false
        let reloads = 0
        let watches = 0
        const files: FileSystemShape = {
          ...inner,
          readFileUpTo: (file, maxBytes) =>
            Effect.suspend(() =>
              readable
                ? inner.readFileUpTo(file, maxBytes)
                : Effect.fail(new FileReadError({ path: file, cause: "EACCES" })),
            ),
          watch: (paths, options) => {
            watches += 1
            return inner.watch(paths, options)
          },
        }
        const byHand: Watched = {
          runbook: RUNBOOK,
          files: () => new Map(),
          lastRead: () => (refused ? undefined : RUNBOOK_TEXT),
          sequence: () => undefined,
          events: () => Stream.never,
          filesChanged: () => Effect.void,
          reload: () => Effect.sync(() => (reloads += 1)),
          runbookSeen: () => Effect.void,
          isGone: () => false,
          refusedAsMissing: () => false,
          refusedFiles: () => [],
          refusedUnread: () => refused,
          unwatched: () => Effect.void,
        }
        const minute = Effect.gen(function* () {
          for (let look = 0; look < 30; look++) yield* tick(LOOKS_EVERY)
          return { reloads, watches }
        })
        const counted = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.forkScoped(watchSession(mode, byHand))
              const before = yield* minute
              refused = true
              const first = yield* minute
              readable = false
              yield* tick(LOOKS_EVERY + DEBOUNCE)
              readable = true
              const again = yield* minute
              refused = false
              yield* tick(LOOKS_EVERY)
              refused = true
              return { before, first, again, anew: yield* minute }
            }),
          ).pipe(
            Effect.provide(Layer.succeed(FileSystem, files)),
            Effect.provide(TestClock.layer()),
          ),
        )
        const started = counted.before.watches
        expect(counted).toEqual({
          before: { reloads: 0, watches: started },
          first: { reloads: 1, watches: started },
          again: { reloads: 2, watches: started },
          anew: { reloads: 3, watches: started },
        })
      },
    )

    it.each([
      ["another edit", EDITED],
      ["a file over the size limit that starts with all the session's text", TOO_LONG],
    ])("in `notice`, keeps a View > Reload's refusal through %s", async (_, saved) => {
      const text = RUNBOOK_TEXT.padEnd(MAX_RUNBOOK_BYTES, " ")
      const { held, events } = await told(
        "notice",
        (rb) =>
          Effect.gen(function* () {
            yield* rb.write(RUNBOOK, BROKEN)
            yield* askedReload(rb)
            yield* rb.write(RUNBOOK, saved)
            yield* tick(DEBOUNCE)
            yield* tick(LOOKS_EVERY)
          }),
        { runbook: text },
      )
      expect(held).toBe("Invalid")
      expect(events.filter(({ _tag }) => _tag === "ReloadHeldChanged")).toHaveLength(1)
    })

    it("in `notice`, asks for the trust at a View > Reload after a dropped refusal, when a file a block names changed", async () => {
      const { said, held, trusted } = await told("notice", (rb) =>
        Effect.gen(function* () {
          yield* rb.trust
          yield* rb.write(RUNBOOK, BROKEN)
          yield* askedReload(rb)
          yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
          yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
          yield* tick(DEBOUNCE)
          yield* tick(LOOKS_EVERY)
          const { reloadHeld, trust } = yield* rb.session
          expect([reloadHeld, trust.trusted]).toEqual([undefined, true])
          expect((yield* rb.block("deploy")).filesOnDisk?.files).toMatchObject([
            { path: "deploy.sh", change: "modified" },
          ])
          expect(yield* askedReload(rb)).toEqual({ _tag: "Reloaded" })
        }),
      )
      expect(said).toEqual([changedTo(BROKEN), AS_READ])
      expect({ held, trusted }).toEqual({ held: undefined, trusted: false })
    })

    it("in `notice`, leaves a View > Reload that waits for a running step waiting once the text is as it was, and takes the text it read", async () => {
      const { taken, open, script } = gate()
      const { said, held } = await told(
        "notice",
        (rb) =>
          Effect.gen(function* () {
            yield* rb.trust
            const run = yield* Effect.forkChild(rb.run("deploy"))
            yield* Deferred.await(taken)
            yield* rb.write(RUNBOOK, EDITED)
            expect((yield* askedReload(rb))._tag).toBe("Running")
            yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
            yield* tick(DEBOUNCE)
            expect((yield* rb.session).reloadHeld?._tag).toBe("Running")
            yield* Deferred.succeed(open, undefined)
            yield* Fiber.join(run)
            yield* settle
            expect(JSON.stringify(yield* rb.document)).toContain("Edited.")
          }),
        { scripts: { deploy: script } },
      )
      expect(held).toBeUndefined()
      expect(said).toEqual([changedTo(EDITED), AS_READ, changedTo(RUNBOOK_TEXT)])
    })

    it("with `--watch`, keeps the trust a refused View > Reload asks for until the runbook reloads, though its text is as it was", async () => {
      const { held, trusted } = await told("runbook", (rb) =>
        Effect.gen(function* () {
          yield* rb.trust
          yield* rb.write(RUNBOOK, BROKEN)
          yield* tick(DEBOUNCE)
          yield* askedReload(rb)
          yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
          yield* rb.write(RUNBOOK, RUNBOOK_TEXT)
          yield* tick(DEBOUNCE)
        }),
      )
      expect({ held, trusted }).toEqual({ held: undefined, trusted: false })
    })

    it("with `--watch`, refuses a missing file once, though a person chose Reload while it was waited for, and asks for the trust when it is back changed", async () => {
      const { said, held, trusted, events } = await told("runbookAndFiles", (rb) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          yield* rb.trust
          yield* rb.remove(RUNBOOK)
          yield* tick(DEBOUNCE)
          yield* reloads.reload(rb.view.session, "read", "reread")
          yield* tick(LOOKS_EVERY)
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(DEBOUNCE)
        }),
      )
      expect(said).toEqual([GONE, AS_READ])
      expect(events.filter(({ _tag }) => _tag === "ReloadHeldChanged")).toHaveLength(2)
      expect({ held, trusted }).toEqual({ held: undefined, trusted: false })
    })

    it("with `--watch`, says once that it is gone, and refuses it once, while a file is in the place of its folder", async () => {
      const { said, held, trusted, events } = await told("runbookAndFiles", (rb, watched) =>
        Effect.gen(function* () {
          yield* rb.trust
          const cause = Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" })
          const failure = new FileReadError({ path: RUNBOOK, cause })
          Object.assign(watched, { statFails: failure, readFails: failure })
          for (let look = 0; look < 2; look++) yield* tick(LOOKS_EVERY)
          expect(yield* rb.session).toMatchObject({
            runbookOnDisk: GONE,
            reloadHeld: { _tag: "Unreadable", message: `There is no file at ${RUNBOOK}.` },
          })
          const { sequence } = yield* rb.session
          for (let look = 0; look < 5; look++) yield* tick(LOOKS_EVERY)
          expect((yield* rb.session).sequence).toBe(sequence)
          yield* rb.write(RUNBOOK, EDITED)
          delete watched.statFails
          delete watched.readFails
          yield* tick(LOOKS_EVERY)
          yield* tick(DEBOUNCE)
        }),
      )
      expect(said).toEqual([GONE, AS_READ])
      expect(events.filter(({ _tag }) => _tag === "ReloadHeldChanged")).toHaveLength(2)
      expect(events.filter(({ _tag }) => _tag === "DocumentChanged")).toHaveLength(1)
      expect({ held, trusted }).toEqual({ held: undefined, trusted: true })
    })

    it("in `notice`, drops a View > Reload's refusal once its folder is back in place of a file", async () => {
      const { said, held } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          const cause = Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" })
          const failure = new FileReadError({ path: RUNBOOK, cause })
          Object.assign(watched, { statFails: failure, readFails: failure })
          yield* reloads.reload(rb.view.session, "read", "reread")
          expect(yield* rb.session).toMatchObject({
            reloadHeld: { _tag: "Unreadable", message: `There is no file at ${RUNBOOK}.` },
          })
          delete watched.statFails
          delete watched.readFails
          yield* tick(LOOKS_EVERY)
        }),
      )
      expect(held).toBeUndefined()
      expect(said).toEqual([])
    })

    it("asks for the trust that a refused View > Reload would have, though a look finds the file before the watcher reloads it", async () => {
      const { said, held, trusted } = await told("runbookAndFiles", (rb) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          yield* rb.trust
          yield* rb.remove(RUNBOOK)
          yield* tick(DEBOUNCE + GONE_AFTER)
          yield* reloads.reload(rb.view.session, "read", "reread")
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(DEBOUNCE - 100)
          yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
          yield* tick(100)
          expect(yield* rb.session).toMatchObject({ reloadHeld: { _tag: "Unreadable" } })
          expect((yield* rb.session).runbookOnDisk).toBeUndefined()
          yield* tick(DEBOUNCE)
        }),
      )
      expect(said).toEqual([GONE, AS_READ])
      expect({ held, trusted }).toEqual({ held: undefined, trusted: false })
    })

    it("says a file longer than a runbook may be, also when it starts with all the session's text", async () => {
      const full = RUNBOOK_TEXT.padEnd(MAX_RUNBOOK_BYTES, " ")
      const { said } = await told(
        "notice",
        (rb) =>
          Effect.gen(function* () {
            yield* rb.write(RUNBOOK, `${full}more`)
            yield* tick(DEBOUNCE)
          }),
        { runbook: full },
      )
      expect(said).toEqual([CHANGED_PAST_THE_LIMIT])
    })

    it("says nothing of a file that can't be read, and looks again until it can be", async () => {
      const { said } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          watched.readFails = new FileReadError({ path: RUNBOOK, cause: "permission denied" })
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(LOOKS_EVERY)
          expect((yield* rb.session).runbookOnDisk).toBeUndefined()
          delete watched.readFails
          yield* tick(LOOKS_EVERY)
          yield* tick(DEBOUNCE)
          const reads = watched.runbookReads
          yield* tick(LOOKS_EVERY)
          yield* tick(LOOKS_EVERY)
          expect(watched.runbookReads).toBe(reads)
        }),
      )
      expect(said).toEqual([changedTo(EDITED)])
    })

    it("goes on saying what it last read of a file that can't be read now", async () => {
      const { said } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(DEBOUNCE)
          watched.readFails = new FileReadError({ path: RUNBOOK, cause: "permission denied" })
          yield* rb.write(RUNBOOK, AGAIN)
          yield* tick(LOOKS_EVERY)
          expect((yield* rb.session).runbookOnDisk).toEqual(changedTo(EDITED))
        }),
      )
      expect(said).toEqual([changedTo(EDITED)])
    })

    it("says nothing in a session that isn't watched, also after a View > Reload that found errors, or no file", async () => {
      const { said } = await told("off", (rb) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          yield* rb.write(RUNBOOK, "<Nope />")
          yield* reloads.reload(rb.view.session, "read", "reread")
          yield* rb.remove(RUNBOOK)
          yield* reloads.reload(rb.view.session, "read", "reread")
          yield* tick(LOOKS_EVERY)
          yield* tick(LOOKS_EVERY)
        }),
      )
      expect(said).toEqual([])
    })

    it("stops saying it once the runbook can't be watched any more", async () => {
      const { said } = await told("notice", (rb, watched) =>
        Effect.gen(function* () {
          yield* rb.remove(RUNBOOK)
          yield* tick(DEBOUNCE + GONE_AFTER)
          watched.failing = PAST_LIMIT
          yield* rb.write(RUNBOOK, EDITED)
          yield* tick(LOOKS_EVERY)
          expect((yield* rb.session).unwatched).toBeDefined()
          yield* tick(LOOKS_EVERY)
        }),
      )
      expect(said).toEqual([GONE, changedTo(EDITED), AS_READ])
    })

    it("goes on saying it when only the rest of the folder can't be watched any more", async () => {
      const fails = Deferred.makeUnsafe<never, FileWatchLimitError>()
      const { said, events } = await told(
        "runbookAndFiles",
        (rb) =>
          Effect.gen(function* () {
            yield* rb.remove(RUNBOOK)
            yield* tick(DEBOUNCE + GONE_AFTER)
            yield* Deferred.fail(fails, PAST_LIMIT)
            yield* tick(DEBOUNCE)
          }),
        {
          runbook: '<Copies id="copy" command="cat lib.sh" />',
          files: { "/rb/lib.sh": "v1\n" },
          folderWatch: (reported) =>
            Stream.merge(reported, Stream.fromEffect(Deferred.await(fails))),
        },
      )
      expect(events.map(({ _tag }) => _tag)).toContain("Unwatched")
      expect(said).toEqual([GONE])
    })

    it("leaves an agent's request, a run and the trust as they are, whatever is at the path", async () => {
      const { said, trusted } = await told(
        "notice",
        (rb) =>
          Effect.gen(function* () {
            yield* rb.trust
            const asked = yield* Effect.provideService(rb.start("deploy"), Caller, {
              origin: "agent",
            })
            if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
            yield* rb.write(RUNBOOK, EDITED)
            yield* tick(DEBOUNCE)
            yield* rb.remove(RUNBOOK)
            yield* tick(DEBOUNCE + GONE_AFTER)
            expect(asTask(yield* rb.block("deploy")).approval?.approval).toBe(asked.approval)
            expect(statusOf((yield* rb.run("nested")).block)).toEqual({
              _tag: "Done",
              outcome: "success",
            })
          }),
        { settings: { agentAccess: true } },
      )
      expect(said).toEqual([changedTo(EDITED), GONE])
      expect(trusted).toBe(true)
    })

    it("ends with its session, while it waits for a missing file", async () => {
      const { said } = await told("runbookAndFiles", (rb) =>
        Effect.andThen(rb.remove(RUNBOOK), tick(DEBOUNCE + 100)),
      )
      expect(said).toEqual([])
    })
  })

  describe("the runbook's folder, copied for scripts", () => {
    const COPIES = '<Copies id="copy" command="cat lib.sh" />'
    const COPY_FILES = { "/rb/lib.sh": "v1\n" }
    const FOLDER_WATCH = { paths: ["/rb"], depth: 16, skipNames: [...NOT_COPIED] }
    const DEPTH_0 = { paths: ["/rb"], depth: 0 }
    const folderReads = (watching: Watching) =>
      watching.reads.filter((file) => file === "/rb/lib.sh").length

    it("in `runbookAndFiles`, is watched 16 deep without the folders a copy leaves out, beside the folder's depth-0 watch", async () => {
      const { watching } = await withWatch(opened("runbookAndFiles"), {
        runbook: runbookOf(COPIES, '<Run id="deploy" command="deploy" path="deploy.sh" />'),
        files: { ...COPY_FILES, "/rb/deploy.sh": "echo deploy\n" },
      })
      expect(watching.calls).toEqual([DEPTH_0, FOLDER_WATCH])
    })

    it.each(["resumed with nothing open", "resumed in place of another", "reset"] as const)(
      "is watched in a session %s in an engine in `runbookAndFiles`, so the next run gets a save",
      async (way) => {
        const { result, watching } = await withWatch(
          Effect.gen(function* () {
            const rb = yield* TAKEN_UP[way]("off")
            yield* rb.trust
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* tick(DEBOUNCE)
            return ranWith(asTask((yield* rb.run("copy")).block))
          }),
          { appWatch: "runbookAndFiles", runbook: COPIES, files: COPY_FILES },
        )
        expect(result).toEqual({ _tag: "Shown", value: "v2\n" })
        expect(watching.calls).toEqual([DEPTH_0, FOLDER_WATCH])
      },
    )

    it("is watched beside the folder of a script file in a folder a copy leaves out", async () => {
      const { watching } = await withWatch(opened("runbookAndFiles"), {
        runbook: runbookOf(
          COPIES,
          '<Run id="deploy" command="deploy" path="node_modules/pkg/deploy.sh" />',
        ),
        files: { ...COPY_FILES, "/rb/node_modules/pkg/deploy.sh": "echo deploy\n" },
      })
      expect(watching.calls).toEqual([
        { paths: ["/rb", "/rb/node_modules/pkg"], depth: 0 },
        FOLDER_WATCH,
      ])
    })

    it("is read once as its watch starts, so a save made while it started reaches the next run", async () => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const files = yield* FileSystem
            watched.startingWatch = (paths) =>
              paths.includes("/rb") ? files.writeFile("/rb/lib.sh", "v2\n") : Effect.void
            const rb = yield* opened("runbookAndFiles")
            delete watched.startingWatch
            yield* rb.trust
            yield* tick(DEBOUNCE)
            return ranWith(asTask((yield* rb.run("copy")).block))
          }),
        { runbook: COPIES, files: COPY_FILES },
      )
      expect(result).toEqual({ _tag: "Shown", value: "v2\n" })
    })

    it("is read again once for a burst of saves of files no block names, which the next run gets, reloading nothing else", async () => {
      const { result, watching } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("runbookAndFiles")
            yield* rb.trust
            yield* tick(DEBOUNCE)
            const before = ranWith(asTask((yield* rb.run("copy")).block))
            const reads = folderReads(watched)
            const runbookReads = watched.runbookReads
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* rb.write("/rb/notes.txt", "a note\n")
            yield* rb.write("/rb/lib/helper.sh", "echo helper\n")
            yield* tick(DEBOUNCE)
            const after = ranWith(asTask((yield* rb.run("copy")).block))
            const session = yield* rb.session
            yield* rb.close
            return {
              before,
              after,
              reread: folderReads(watched) - reads,
              runbookReread: watched.runbookReads - runbookReads,
              trusted: session.trust.trusted,
              logged: yield* rb.logged,
            }
          }),
        { runbook: COPIES, files: COPY_FILES },
      )
      expect(result.before).toEqual({ _tag: "Shown", value: "v1\n" })
      expect(result.after).toEqual({ _tag: "Shown", value: "v2\n" })
      expect(result.reread).toBe(1)
      expect(result.runbookReread).toBe(0)
      expect(result.trusted).toBe(true)
      expect(result.logged.filter((tag) => tag === "DocumentChanged")).toEqual([])
      expect(result.logged.filter((tag) => tag === "TrustChanged")).toHaveLength(1)
      expect(watching.calls).toEqual([DEPTH_0, FOLDER_WATCH])
    })

    it("is not read again for a save under a folder a copy leaves out, nor for a save of a file a block names, which shows as before", async () => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("runbookAndFiles")
            yield* rb.trust
            yield* tick(DEBOUNCE)
            const reads = folderReads(watched)
            yield* rb.write("/rb/node_modules/pkg/index.js", "skipped\n")
            yield* rb.write("/rb/lib/.git/HEAD", "skipped\n")
            yield* rb.write("/rb/scripts/.venv/bin/python", "skipped\n")
            yield* tick(DEBOUNCE)
            const skipped = folderReads(watched) - reads
            yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
            yield* tick(DEBOUNCE)
            return {
              skipped,
              named: folderReads(watched) - reads,
              deploy: (yield* rb.block("deploy")).filesOnDisk,
            }
          }),
        {
          runbook: runbookOf(COPIES, '<Run id="deploy" command="deploy" path="deploy.sh" />'),
          files: { ...COPY_FILES, "/rb/deploy.sh": "echo deploy\n" },
        },
      )
      expect(result.skipped).toBe(0)
      expect(result.named).toBe(0)
      expect(result.deploy?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    })

    it("is watched only while a block runs a script: from a reload that adds one, until a reload that takes it out", async () => {
      const { result, watching } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("runbookAndFiles")
            yield* rb.write(RUNBOOK, runbookOf("# Deploy", COPIES))
            yield* tick(DEBOUNCE)
            const added = watched.open
            yield* rb.write(RUNBOOK, "# Deploy\n\nNo scripts now.")
            yield* tick(DEBOUNCE)
            return { added, removed: watched.open }
          }),
        { runbook: "# Deploy", files: COPY_FILES },
      )
      expect(watching.calls).toEqual([DEPTH_0, DEPTH_0, FOLDER_WATCH, DEPTH_0])
      expect(result).toEqual({ added: 2, removed: 1 })
    })

    it("keeps a save in the folder made while a reload of the runbook waits for a run: a run in the wait reads it, and so does the next once the reload applies", async () => {
      const held = gate()
      const text = runbookOf(COPIES, '<Run id="wait" command="wait" />')
      const { result } = await withWatch(
        Effect.gen(function* () {
          const rb = yield* opened("runbookAndFiles")
          yield* rb.trust
          yield* tick(DEBOUNCE)
          yield* rb.start("wait")
          yield* Deferred.await(held.taken)
          yield* rb.write(RUNBOOK, `${text}\n\nChanged.`)
          yield* tick(DEBOUNCE)
          const waiting = (yield* rb.session).reloadHeld?._tag
          yield* rb.write("/rb/lib.sh", "v2\n")
          yield* tick(DEBOUNCE)
          const during = ranWith(asTask((yield* rb.run("copy")).block))
          yield* Deferred.succeed(held.open, undefined)
          yield* settle
          yield* tick(DEBOUNCE)
          const applied = (yield* rb.session).reloadHeld === undefined
          yield* rb.trust
          const after = ranWith(asTask((yield* rb.run("copy")).block))
          return { waiting, during, applied, after }
        }),
        { runbook: text, files: COPY_FILES, scripts: { wait: held.script } },
      )
      expect(result).toEqual({
        waiting: "Running",
        during: { _tag: "Shown", value: "v2\n" },
        applied: true,
        after: { _tag: "Shown", value: "v2\n" },
      })
    })

    it("withdraws an agent's run that waits for approval when a save changes a helper, with no reload and no run, and keeps it when the save changes nothing, or only a .DS_Store", async () => {
      const askedThenSaved = (text: string, file = "/rb/lib.sh") =>
        withWatch(
          Effect.gen(function* () {
            const engine = yield* Engine
            const rb = yield* opened("runbookAndFiles")
            yield* rb.trust
            yield* tick(DEBOUNCE)
            const asked = yield* Effect.provideService(rb.start("copy"), Caller, {
              origin: "agent",
            })
            if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
            const recording = yield* Effect.forkChild(
              Stream.runCollect(engine.events({ session: rb.view.session })),
            )
            yield* rb.write(file, text)
            yield* tick(DEBOUNCE)
            const waits = asTask(yield* rb.block("copy")).approval?.approval === asked.approval
            const answered = yield* Effect.result(
              engine.resolveApproval({
                session: rb.view.session,
                approval: asked.approval,
                approve: true,
              }),
            )
            yield* settle
            const { trusted } = (yield* rb.session).trust
            const out = ranWith(asTask(yield* rb.block("copy")))
            yield* rb.close
            const events: ReadonlyArray<EventEnvelope> = yield* Fiber.join(recording)
            return {
              waits,
              answered: answered._tag,
              resolved: events.flatMap(({ event }) =>
                event._tag === "ApprovalResolved" ? [event.approved] : [],
              ),
              reloaded: events.some(({ event }) => event._tag === "DocumentChanged"),
              trusted,
              out,
            }
          }),
          { runbook: COPIES, files: COPY_FILES, settings: { agentAccess: true } },
        )
      expect((await askedThenSaved("v2\n")).result).toEqual({
        waits: false,
        answered: "Failure",
        resolved: [false],
        reloaded: false,
        trusted: true,
        out: undefined,
      })
      for (const same of [
        await askedThenSaved("v1\n"),
        await askedThenSaved("finder\n", "/rb/.DS_Store"),
        await askedThenSaved("finder\n", "/rb/lib/.DS_Store"),
      ])
        expect(same.result).toEqual({
          waits: true,
          answered: "Success",
          resolved: [true],
          reloaded: false,
          trusted: true,
          out: { _tag: "Shown", value: "v1\n" },
        })
    })

    it("starts nothing for an approval given while a save of a helper is being read, and withdraws it", async () => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const engine = yield* Engine
            const rb = yield* opened("runbookAndFiles")
            yield* rb.trust
            yield* tick(DEBOUNCE)
            const asked = yield* Effect.provideService(rb.start("copy"), Caller, {
              origin: "agent",
            })
            if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
            const until = Deferred.makeUnsafe<void>()
            watched.slowRead = { path: "/rb/lib.sh", until }
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* tick(DEBOUNCE)
            const answering = yield* Effect.forkChild(
              Effect.result(
                engine.resolveApproval({
                  session: rb.view.session,
                  approval: asked.approval,
                  approve: true,
                }),
              ),
            )
            yield* settle
            const waits = asTask(yield* rb.block("copy")).approval?.approval === asked.approval
            yield* Deferred.succeed(until, undefined)
            const answered = yield* Fiber.join(answering)
            yield* settle
            const { approval, outputs } = asTask(yield* rb.block("copy"))
            return { waits, answered: answered._tag, approval, outputs }
          }),
        { runbook: COPIES, files: COPY_FILES, settings: { agentAccess: true } },
      )
      expect(result).toEqual({
        waits: true,
        answered: "Failure",
        approval: undefined,
        outputs: {},
      })
    })

    it("is watched no further than its depth-0 watch while it is over the limits a copy has", async () => {
      const { watching } = await withWatch(opened("runbookAndFiles"), {
        runbook: COPIES,
        files: {
          ...COPY_FILES,
          ...Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`/rb/lib/f${i}`, "f"])),
        },
      })
      expect(watching.calls).toEqual([{ paths: ["/rb"], depth: 0 }])
    })

    it("is read no second time for a save its watch reports long after the folder's depth-0 watch does", async () => {
      const runbook = runbookOf(COPIES, '<Run id="deploy" command="deploy" path="deploy.sh" />')
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("runbookAndFiles")
            yield* tick(SETTLES_IN)
            yield* tick(DEBOUNCE)
            const before = folderReads(watched)
            yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
            yield* tick(DEBOUNCE)
            const shown = (yield* rb.block("deploy")).filesOnDisk
            yield* tick(2000)
            const afterNamed = folderReads(watched) - before
            yield* rb.write(RUNBOOK, `${runbook}\n\nSaved.`)
            yield* tick(DEBOUNCE)
            const reloaded = (yield* rb.document).hash !== rb.view.trust.hash
            const atReload = folderReads(watched) - before
            yield* tick(2000)
            yield* rb.close
            return {
              shown: shown?.files.map((file) => String(file.path)),
              afterNamed,
              reloaded,
              after: folderReads(watched) - before - atReload,
              logged: yield* rb.logged,
            }
          }),
        {
          runbook,
          files: { ...COPY_FILES, "/rb/deploy.sh": "echo deploy\n" },
          folderWatch: Stream.tap((event) =>
            event.type === "ready" ? Effect.void : Effect.sleep(1000),
          ),
        },
      )
      expect([result.shown, result.afterNamed]).toEqual([["deploy.sh"], 0])
      expect([result.reloaded, result.after]).toEqual([true, 0])
      expect(result.logged.filter((tag) => tag === "DocumentChanged")).toHaveLength(1)
      expect(result.logged.filter((tag) => tag === "FilesOnDiskChanged deploy")).toHaveLength(2)
    })

    const UNLISTABLE = new FileWatchError({
      cause: new Error("EACCES: permission denied, watch '/rb/locked'"),
    })
    const restUnwatched = (reason: string) =>
      `Runbooks could not watch the files in /rb that no block names for changes (${reason}), so saving one shows nothing here. Saving the runbook reads them again.`

    it("goes on watching the runbook and its named files when the folder's watch fails at once, says so, and still takes a save made as the watches started", async () => {
      const runbook = runbookOf(COPIES, '<Run id="deploy" command="deploy" path="deploy.sh" />')
      let saved = false
      const { result, watching } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const files = yield* FileSystem
            watched.startingWatch = () =>
              Effect.suspend(() => {
                if (saved) return Effect.void
                saved = true
                return files.writeFile("/rb/deploy.sh", "echo deploy v2\n")
              })
            const rb = yield* opened("runbookAndFiles")
            yield* tick(DEBOUNCE)
            const atStart = (yield* rb.block("deploy")).filesOnDisk
            const { unwatched } = yield* rb.session
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* rb.write(RUNBOOK, `${runbook}\n\nSaved.`)
            yield* tick(DEBOUNCE)
            yield* rb.trust
            const ran = ranWith(asTask((yield* rb.run("copy")).block))
            const reloaded = (yield* rb.document).hash !== rb.view.trust.hash
            yield* rb.close
            return { atStart, unwatched, ran, reloaded }
          }),
        {
          runbook,
          files: { ...COPY_FILES, "/rb/deploy.sh": "echo deploy\n" },
          folderWatch: () => Stream.fail(UNLISTABLE),
        },
      )
      expect(result.atStart?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
      expect(result.unwatched).toEqual({
        message: restUnwatched("EACCES: permission denied, watch '/rb/locked'"),
      })
      expect([result.reloaded, result.ran]).toEqual([true, { _tag: "Shown", value: "v2\n" }])
      expect(watching.calls).toEqual([DEPTH_0, FOLDER_WATCH])
    })

    it("goes on with the other watches when the folder's watch fails after it was ready, gives Linux's advice for its limit, and doesn't count it ready twice", async () => {
      const scanning = Deferred.makeUnsafe<void>()
      const failing = Deferred.makeUnsafe<void, FileWatchLimitError>()
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            watched.startingWatch = (paths) =>
              paths.includes("/rb/templates") ? Deferred.await(scanning) : Effect.void
            const rb = yield* opened("runbookAndFiles")
            yield* Deferred.fail(failing, PAST_LIMIT)
            yield* tick(DEBOUNCE)
            const { unwatched } = yield* rb.session
            yield* rb.write("/rb/templates/b.txt", "b\n")
            yield* Deferred.succeed(scanning, undefined)
            yield* tick(DEBOUNCE)
            const folder = (yield* rb.block("folder")).filesOnDisk
            yield* rb.write("/rb/templates/c.txt", "c\n")
            yield* tick(DEBOUNCE)
            const later = (yield* rb.block("folder")).filesOnDisk
            yield* rb.close
            return { unwatched, folder, later, logged: yield* rb.logged }
          }),
        {
          runbook: runbookOf(COPIES, '<Run id="folder" path="templates" />'),
          files: { ...COPY_FILES, "/rb/templates/a.txt": "a\n" },
          folderWatch: Stream.interruptWhen(Deferred.await(failing)),
        },
      )
      expect(result.unwatched).toEqual({
        message: `${restUnwatched("System limit for number of file watchers reached")} Linux's limit on file watches was reached: raise fs.inotify.max_user_watches, then open the runbook again.`,
      })
      expect(result.folder?.files).toMatchObject([{ path: "templates/b.txt" }])
      expect(result.later?.files).toHaveLength(2)
      expect(result.logged.filter((tag) => tag === "Unwatched")).toHaveLength(1)
    })

    it("does not try the folder's watch again once it failed, when a reload changes what is watched", async () => {
      const { result, watching } = await withWatch(
        Effect.gen(function* () {
          const rb = yield* opened("runbookAndFiles")
          yield* rb.write(RUNBOOK, runbookOf(COPIES, '<Run id="deploy" path="lib/deploy.sh" />'))
          yield* tick(DEBOUNCE)
          yield* rb.write("/rb/lib/deploy.sh", "echo deploy v2\n")
          yield* tick(DEBOUNCE)
          return (yield* rb.block("deploy")).filesOnDisk
        }),
        {
          runbook: COPIES,
          files: { ...COPY_FILES, "/rb/lib/deploy.sh": "echo deploy\n" },
          folderWatch: () => Stream.fail(UNLISTABLE),
        },
      )
      expect(result?.files).toMatchObject([{ path: "lib/deploy.sh", change: "modified" }])
      expect(watching.calls).toEqual([
        DEPTH_0,
        FOLDER_WATCH,
        { paths: ["/rb", "/rb/lib"], depth: 0 },
      ])
    })

    it("is not watched in `notice` or `runbook`", async () => {
      for (const watch of ["notice", "runbook"] as const) {
        const { watching } = await withWatch(opened(watch), { runbook: COPIES, files: COPY_FILES })
        expect(watching.calls).toEqual([{ paths: ["/rb"], depth: 0 }])
      }
    })

    it("is read once more a second after its watch is ready, so a save that the watch didn't report reaches the next run", async () => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("runbookAndFiles")
            yield* rb.trust
            yield* tick(DEBOUNCE)
            watched.dropping = true
            yield* rb.write("/rb/lib.sh", "v2\n")
            yield* settle
            watched.dropping = false
            yield* tick(SETTLES_IN)
            yield* tick(DEBOUNCE)
            return ranWith(asTask((yield* rb.run("copy")).block))
          }),
        { runbook: COPIES, files: COPY_FILES },
      )
      expect(result).toEqual({ _tag: "Shown", value: "v2\n" })
    })

    it("keeps an agent's run that waits for approval at that second read when nothing changed, and withdraws it for an unreported save", async () => {
      const waitsAfter = async (save: boolean) => {
        const { result } = await withWatch(
          (watched) =>
            Effect.gen(function* () {
              const rb = yield* opened("runbookAndFiles")
              yield* rb.trust
              yield* tick(DEBOUNCE)
              const asked = yield* Effect.provideService(rb.start("copy"), Caller, {
                origin: "agent",
              })
              if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
              const before = folderReads(watched)
              if (save) {
                watched.dropping = true
                yield* rb.write("/rb/lib.sh", "v2\n")
                yield* settle
                watched.dropping = false
              }
              yield* tick(SETTLES_IN)
              yield* tick(DEBOUNCE)
              return {
                reads: folderReads(watched) - before,
                waits: asTask(yield* rb.block("copy")).approval?.approval === asked.approval,
              }
            }),
          { runbook: COPIES, files: COPY_FILES, settings: { agentAccess: true } },
        )
        return result
      }
      expect(await waitsAfter(false)).toEqual({ reads: 1, waits: true })
      expect(await waitsAfter(true)).toEqual({ reads: 1, waits: false })
    })

    it("may fail at its start, and a named file saved unreported just after shows all the same", async () => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("runbookAndFiles")
            yield* tick(DEBOUNCE)
            watched.dropping = true
            yield* rb.write("/rb/deploy.sh", "echo deploy v2\n")
            yield* settle
            watched.dropping = false
            yield* tick(SETTLES_IN)
            yield* tick(DEBOUNCE)
            return (yield* rb.block("deploy")).filesOnDisk
          }),
        {
          runbook: runbookOf(COPIES, '<Run id="deploy" command="deploy" path="deploy.sh" />'),
          files: { ...COPY_FILES, "/rb/deploy.sh": "echo deploy\n" },
          folderWatch: () => Stream.fail(PAST_LIMIT),
        },
      )
      expect(result?.files).toMatchObject([{ path: "deploy.sh", change: "modified" }])
    })
  })

  describe("beside a View > Reload", () => {
    const WAITS = runbookOf(
      '<Run id="deploy" command="deploy" path="deploy.sh" outputs={["out"]} />',
      '<Run id="wait" command="wait" />',
    )
    const CHANGED = `${WAITS}\n\nChanged.`
    const BROKEN = `${WAITS}\n\n<div title="unclosed"`
    const DEPLOY = { "/rb/deploy.sh": "echo deploy\n" }
    const COPIES = '<Copies id="copy" command="cat lib.sh" />'
    const RENAMED = WAITS.replace('command="deploy"', 'command="other"')
    const WITH_FORM = runbookOf(
      WAITS,
      '<Form id="cfg">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
    )

    const heldRead = (file: string) => ({
      path: file,
      taken: Deferred.makeUnsafe<void>(),
      open: Deferred.makeUnsafe<void>(),
    })

    const reread = (session: SessionId) =>
      Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read", "reread"))

    it("keeps a View > Reload that waits, or found errors, when a slower read of an older save ends after it, so the runbook it read asks for trust again", async () => {
      const racing = async (waitsFor: "run" | "fix") => {
        const run = gate()
        const { result } = await withWatch(
          (watched) =>
            Effect.gen(function* () {
              const rb = yield* opened("runbookAndFiles")
              yield* rb.trust
              yield* tick(DEBOUNCE)
              yield* tick(SETTLES_IN)
              if (waitsFor === "run") {
                yield* rb.start("wait")
                yield* Deferred.await(run.taken)
              }
              const slow = heldRead(RUNBOOK)
              watched.heldRead = slow
              yield* rb.write(RUNBOOK, WAITS)
              yield* tick(DEBOUNCE)
              yield* Deferred.await(slow.taken)
              yield* rb.write(RUNBOOK, waitsFor === "run" ? CHANGED : BROKEN)
              const asked = yield* Effect.forkChild(reread(rb.view.session))
              yield* settle
              yield* Deferred.succeed(slow.open, undefined)
              const answered = (yield* Fiber.join(asked))._tag
              if (waitsFor === "fix") yield* rb.write(RUNBOOK, CHANGED)
              yield* tick(DEBOUNCE)
              yield* Deferred.succeed(run.open, undefined)
              yield* settle
              const { trust } = yield* rb.session
              return {
                answered,
                trusted: trust.trusted,
                changed: trust.hash !== rb.view.trust.hash,
              }
            }),
          { runbook: WAITS, files: DEPLOY, scripts: { wait: run.script } },
        )
        return result
      }
      expect(await racing("run")).toEqual({ answered: "Running", trusted: false, changed: true })
      expect(await racing("fix")).toEqual({ answered: "Invalid", trusted: false, changed: true })
    })

    it("stops a run, denies an approval and closes the session while a read never ends, and then answers a View > Reload that waits for it", async () => {
      const LIB = "/rb/lib.sh"
      const run = gate()
      const hanging = async (file: string, save: string, asker: "watcher" | "person") => {
        const { result, watching } = await withWatch(
          (watched) =>
            Effect.gen(function* () {
              const engine = yield* Engine
              const rb = yield* opened("runbookAndFiles")
              const { session } = rb.view
              yield* rb.trust
              yield* tick(DEBOUNCE)
              yield* tick(SETTLES_IN)
              yield* rb.start("wait")
              yield* Deferred.await(run.taken)
              const asked = yield* Effect.provideService(rb.start("copy"), Caller, {
                origin: "agent",
              })
              if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
              const never = heldRead(file)
              watched.heldRead = never
              if (asker === "watcher") {
                yield* rb.write(file, save)
                yield* tick(DEBOUNCE)
              }
              const reload = yield* Effect.forkChild(Effect.exit(reread(session)))
              yield* Deferred.await(never.taken)
              yield* engine.cancelBlock({ session, block: blockId("wait") })
              const stopped = statusOf(yield* rb.block("wait"))._tag
              yield* engine.resolveApproval({ session, approval: asked.approval, approve: false })
              const { approval } = asTask(yield* rb.block("copy"))
              yield* rb.close
              yield* asker === "watcher" ? Fiber.join(reload) : Fiber.interrupt(reload)
              return { stopped, approval }
            }),
          {
            runbook: runbookOf(WAITS, COPIES),
            files: { ...DEPLOY, [LIB]: "v1\n" },
            scripts: { wait: run.script },
            settings: { agentAccess: true },
          },
        )
        return { ...result, open: watching.open }
      }
      const ended = { stopped: "Failed" as const, approval: undefined, open: 0 }
      expect(await hanging(RUNBOOK, CHANGED, "watcher")).toEqual(ended)
      expect(await hanging("/rb/deploy.sh", "echo v2\n", "watcher")).toEqual(ended)
      expect(await hanging(LIB, "v2\n", "watcher")).toEqual(ended)
      expect(await hanging(RUNBOOK, CHANGED, "person")).toEqual(ended)
    })

    it("says that the session is unknown to a View > Reload whose read ends once it is closed, and takes nothing", async () => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("off")
            yield* rb.trust
            const slow = heldRead(RUNBOOK)
            watched.heldRead = slow
            yield* rb.write(RUNBOOK, CHANGED)
            const asked = yield* Effect.forkChild(Effect.flip(reread(rb.view.session)))
            yield* Deferred.await(slow.taken)
            yield* rb.close
            yield* Deferred.succeed(slow.open, undefined)
            return { refused: (yield* Fiber.join(asked))._tag, logged: yield* rb.logged }
          }),
        { runbook: WAITS, files: DEPLOY },
      )
      expect(result.refused).toBe("UnknownSession")
      expect(result.logged).not.toContain("DocumentChanged")
    })

    it("leaves the folder's newest copy, and a named file's newest text, when a View > Reload that read them earlier ends later", async () => {
      const saved = async (file: string) => {
        const { result } = await withWatch(
          (watched) =>
            Effect.gen(function* () {
              const rb = yield* opened("runbookAndFiles")
              yield* rb.trust
              yield* tick(DEBOUNCE)
              yield* tick(SETTLES_IN)
              const slow = heldRead(file)
              watched.heldRead = slow
              const asked = yield* Effect.forkChild(reread(rb.view.session))
              yield* Deferred.await(slow.taken)
              yield* rb.write(file, "v2\n")
              yield* tick(DEBOUNCE)
              yield* Deferred.succeed(slow.open, undefined)
              yield* Fiber.join(asked)
              yield* settle
              return {
                copy: ranWith(asTask((yield* rb.run("copy")).block)),
                deploy: (yield* rb.block("deploy")).filesOnDisk?.files,
              }
            }),
          { runbook: runbookOf(WAITS, COPIES), files: { ...DEPLOY, "/rb/lib.sh": "v1\n" } },
        )
        return result
      }
      expect((await saved("/rb/lib.sh")).copy).toEqual({ _tag: "Shown", value: "v2\n" })
      expect((await saved("/rb/deploy.sh")).deploy).toMatchObject([{ change: "modified" }])
    })

    it("takes the newest text of a named file when an earlier read of it by the watcher ends after a View > Reload was asked for", async () => {
      const { result } = await withWatch(
        (watched) =>
          Effect.gen(function* () {
            const rb = yield* opened("runbookAndFiles")
            yield* rb.trust
            yield* tick(DEBOUNCE)
            yield* tick(SETTLES_IN)
            const slow = heldRead("/rb/deploy.sh")
            watched.heldRead = slow
            yield* rb.write("/rb/deploy.sh", "v2\n")
            yield* tick(DEBOUNCE)
            yield* Deferred.await(slow.taken)
            watched.dropping = true
            yield* rb.write("/rb/deploy.sh", "v3\n")
            const asked = yield* Effect.forkChild(reread(rb.view.session))
            yield* settle
            yield* Deferred.succeed(slow.open, undefined)
            yield* Fiber.join(asked)
            yield* settle
            return (yield* rb.block("deploy")).filesOnDisk
          }),
        { runbook: WAITS, files: DEPLOY },
      )
      expect(result).toBeUndefined()
    })

    describe("that waits for a read while the watcher takes the save", () => {
      const SAVED_SCRIPT = [["/rb/deploy.sh", "echo v2\n"]] as const
      const SAVED_RUNBOOK = [[RUNBOOK, CHANGED]] as const
      const SAVED_BOTH = [...SAVED_SCRIPT, ...SAVED_RUNBOOK]
      const UNTRUSTED = {
        _tag: "Refused",
        reason: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
      } as const

      type Followed = Effect.Success<ReturnType<typeof followed>>

      const racing = async <A>(
        story: (
          rb: Followed,
          watched: Watching,
        ) => Effect.Effect<A, unknown, Engine | RunbookReloads | Caller | FileSystem>,
        options: Options = {},
      ) => {
        const { result } = await withWatch(
          (watched) =>
            Effect.gen(function* () {
              const rb = yield* opened("runbookAndFiles")
              yield* rb.trust
              yield* tick(DEBOUNCE)
              yield* tick(SETTLES_IN)
              return yield* story(rb, watched)
            }),
          { runbook: WAITS, files: DEPLOY, ...options },
        )
        return result
      }

      const holding = (watched: Watching, file: string) => {
        const read = heldRead(file)
        watched.heldRead = read
        return read
      }
      const release = (read: ReturnType<typeof heldRead>) => Deferred.succeed(read.open, undefined)
      const asking = (rb: Followed) =>
        Effect.tap(Effect.forkChild(reread(rb.view.session)), () => settle)
      const answerOf = (asked: Effect.Success<ReturnType<typeof asking>>) =>
        Effect.map(Fiber.join(asked), (answer) => answer._tag)
      const saving = (rb: Followed, saves: ReadonlyArray<readonly [string, string]>) =>
        Effect.forEach(saves, ([file, text]) => rb.write(file, text))
      const trustOf = (rb: Followed) =>
        Effect.map(rb.session, ({ trust }) => ({
          trusted: trust.trusted,
          changed: trust.hash !== rb.view.trust.hash,
        }))

      it.each([
        ["the watcher reads the runbook first", "watcher", SAVED_RUNBOOK, RUNBOOK, 1],
        ["the watcher reads a script saved beside it", "watcher", SAVED_BOTH, RUNBOOK, 1],
        ["the watcher looks at a script alone", "watcher", SAVED_SCRIPT, "/rb/deploy.sh", 1],
        ["two Reloads wait for the watcher", "watcher", SAVED_RUNBOOK, RUNBOOK, 2],
        ["the Reload reads first", "reload", SAVED_RUNBOOK, RUNBOOK, 1],
      ] as const)(
        "asks for the trust once and answers `Reloaded`: %s",
        async (_name, first, saves, file, reloads) => {
          const seen = await racing((rb, watched) =>
            Effect.gen(function* () {
              if (first === "reload") yield* saving(rb, saves)
              const slow = holding(watched, file)
              if (first === "watcher") {
                yield* saving(rb, saves)
                yield* tick(DEBOUNCE)
                yield* Deferred.await(slow.taken)
              }
              const asked = yield* Effect.forEach(Array.from({ length: reloads }), () => asking(rb))
              if (first === "reload") yield* tick(DEBOUNCE)
              yield* release(slow)
              const answers = yield* Effect.forEach(asked, answerOf)
              yield* tick(DEBOUNCE)
              const trust = yield* trustOf(rb)
              const run = yield* rb.start("deploy")
              yield* rb.close
              const taken = (yield* rb.logged).filter((tag) => tag === "DocumentChanged").length
              return { answers, ...trust, run, taken }
            }),
          )
          expect(seen).toEqual({
            answers: Array.from({ length: reloads }, () => "Reloaded" as const),
            trusted: false,
            changed: true,
            run: UNTRUSTED,
            taken: 1,
          })
        },
      )

      it("asks for the trust when a Reload is asked while the watcher's take is under way", async () => {
        let readings: number | undefined
        let ask = () => {}
        const seen = await racing(
          (rb) =>
            Effect.gen(function* () {
              const reloads = yield* RunbookReloads
              let asked: Fiber.Fiber<{ readonly _tag: string }, unknown> | undefined
              ask = () => {
                asked = Effect.runFork(reloads.reload(rb.view.session, "read", "reread"))
              }
              readings = 0
              yield* rb.write(RUNBOOK, `${WITH_FORM}\n\nChanged.`)
              yield* tick(DEBOUNCE)
              if (asked === undefined) return yield* Effect.die(new Error("No Reload was asked."))
              return { answered: (yield* Fiber.join(asked))._tag, ...(yield* trustOf(rb)) }
            }),
          {
            runbook: WITH_FORM,
            // The first reading is the parse of the disk's text, the second the take's.
            readingForm: () => {
              if (readings === undefined) return
              readings += 1
              if (readings === 2) ask()
            },
          },
        )
        expect(seen).toEqual({ answered: "Reloaded", trusted: false, changed: true })
      })

      it.each([
        ["the runbook's own text", [[RUNBOOK, RENAMED]], RUNBOOK],
        ["a named script", SAVED_SCRIPT, "/rb/deploy.sh"],
        ["both", [...SAVED_SCRIPT, [RUNBOOK, RENAMED]], RUNBOOK],
      ] as const)(
        "runs what was trusted when a run starts before the save is taken, and takes it when the run ends: %s",
        async (_name, saves, file) => {
          const run = gate()
          const ran: Array<string | undefined> = []
          const seen = await racing(
            (rb, watched) =>
              Effect.gen(function* () {
                const slow = holding(watched, file)
                yield* saving(rb, saves)
                yield* tick(DEBOUNCE)
                yield* Deferred.await(slow.taken)
                const asked = yield* asking(rb)
                yield* rb.start("deploy")
                yield* Deferred.await(run.taken)
                yield* release(slow)
                const answered = yield* answerOf(asked)
                yield* tick(DEBOUNCE)
                const running = {
                  ...(yield* trustOf(rb)),
                  held: (yield* rb.session).reloadHeld?._tag,
                }
                yield* Deferred.succeed(run.open, undefined)
                yield* settle
                return { answered, running, ended: yield* trustOf(rb) }
              }),
            {
              scripts: {
                deploy: (input) => {
                  ran.push(input.files.get("deploy.sh"))
                  return run.script(input)
                },
                other: () => {
                  ran.push("other")
                  return Stream.empty
                },
              },
            },
          )
          expect(seen).toEqual({
            answered: "Running",
            running: { trusted: true, changed: false, held: "Running" },
            ended: { trusted: false, changed: true },
          })
          expect(ran).toEqual(["echo deploy\n"])
        },
      )

      it("asks for the trust when the end of a run lets through what waited, while a Reload waits for its read", async () => {
        const run = gate()
        const seen = await racing(
          (rb, watched) =>
            Effect.gen(function* () {
              yield* rb.start("wait")
              yield* Deferred.await(run.taken)
              yield* saving(rb, SAVED_RUNBOOK)
              yield* tick(DEBOUNCE)
              const slow = holding(watched, RUNBOOK)
              const asked = yield* asking(rb)
              yield* Deferred.await(slow.taken)
              yield* Deferred.succeed(run.open, undefined)
              yield* settle
              const whileWaiting = yield* trustOf(rb)
              yield* release(slow)
              return { whileWaiting, answered: yield* answerOf(asked) }
            }),
          { scripts: { wait: run.script } },
        )
        expect(seen).toEqual({
          whileWaiting: { trusted: false, changed: true },
          answered: "Reloaded",
        })
      })

      it("keeps the trust when Reload script takes a file while a Reload waits for its read", async () => {
        const seen = await racing(
          (_rb, watched) =>
            Effect.gen(function* () {
              const engine = yield* Engine
              const rb = yield* opened("notice")
              const target = { session: rb.view.session, block: blockId("deploy") }
              yield* rb.trust
              yield* tick(DEBOUNCE)
              yield* tick(SETTLES_IN)
              yield* saving(rb, SAVED_SCRIPT)
              yield* tick(DEBOUNCE)
              const hash = (yield* engine.getBlock(target)).filesOnDisk?.hash
              if (hash === undefined) return yield* Effect.die(new Error("No file to load."))
              const slow = holding(watched, "/rb/lib.sh")
              const script = yield* Effect.forkChild(engine.reloadFiles({ ...target, hash }))
              yield* Deferred.await(slow.taken)
              const asked = yield* asking(rb)
              yield* release(slow)
              const answers = [(yield* Fiber.join(script))._tag, yield* answerOf(asked)]
              return { answers, ...(yield* trustOf(rb)) }
            }),
          { runbook: runbookOf(WAITS, COPIES), files: { ...DEPLOY, "/rb/lib.sh": "v1\n" } },
        )
        expect(seen).toEqual({ answers: ["Reloaded", "Reloaded"], trusted: true, changed: true })
      })

      it("runs what was saved when a run is asked for while the watcher takes the save", async () => {
        const ran: string[] = []
        const records = (command: string) => () => {
          ran.push(command)
          return Stream.empty
        }
        let readings: number | undefined
        let ask = () => {}
        const seen = await racing(
          (rb) =>
            Effect.gen(function* () {
              const run = yield* Effect.map(Effect.context<Engine | Caller>(), (context) =>
                Effect.runForkWith(context),
              )
              let asked: Fiber.Fiber<unknown, unknown> | undefined
              ask = () => {
                asked = run(rb.run("deploy"))
              }
              readings = 0
              yield* rb.write(RUNBOOK, WITH_FORM.replace('command="deploy"', 'command="other"'))
              yield* tick(DEBOUNCE)
              if (asked === undefined) return yield* Effect.die(new Error("No run was asked for."))
              yield* Fiber.join(asked)
              return { ran, status: statusOf(yield* rb.block("deploy"))._tag }
            }),
          {
            runbook: WITH_FORM,
            scripts: { deploy: records("deploy"), other: records("other") },
            readingForm: () => {
              if (readings === undefined) return
              readings += 1
              if (readings === 2) ask()
            },
          },
        )
        expect(seen).toEqual({ ran: ["other"], status: "Done" })
      })

      it.each([
        ["before the watcher takes the save", "before", true],
        ["after the watcher takes the save", "after", false],
        ["after the watcher finds a run going", "running", true],
      ] as const)(
        "leaves nothing behind when it is given up, and takes back no question: %s",
        async (_name, when, trusted) => {
          const run = gate()
          const seen = await racing(
            (rb, watched) =>
              Effect.gen(function* () {
                if (when === "running") {
                  yield* rb.start("wait")
                  yield* Deferred.await(run.taken)
                }
                const slow = holding(watched, RUNBOOK)
                yield* saving(rb, SAVED_RUNBOOK)
                yield* tick(DEBOUNCE)
                yield* Deferred.await(slow.taken)
                const asked = yield* asking(rb)
                if (when === "before") yield* Fiber.interrupt(asked)
                const own = holding(watched, RUNBOOK)
                yield* release(slow)
                if (when !== "before") {
                  yield* Deferred.await(own.taken)
                  yield* Fiber.interrupt(asked)
                }
                delete watched.heldRead
                yield* Deferred.succeed(run.open, undefined)
                yield* settle
                return yield* trustOf(rb)
              }),
            { scripts: { wait: run.script } },
          )
          expect(seen).toEqual({ trusted, changed: true })
        },
      )

      it.each([0, 1])("still asks for the trust when one of two is given up: %d", async (at) => {
        const seen = await racing((rb, watched) =>
          Effect.gen(function* () {
            const slow = holding(watched, RUNBOOK)
            yield* saving(rb, SAVED_RUNBOOK)
            yield* tick(DEBOUNCE)
            yield* Deferred.await(slow.taken)
            const asked = [yield* asking(rb), yield* asking(rb)] as const
            yield* Fiber.interrupt(at === 0 ? asked[0] : asked[1])
            yield* release(slow)
            const answered = yield* answerOf(at === 0 ? asked[1] : asked[0])
            return { answered, ...(yield* trustOf(rb)) }
          }),
        )
        expect(seen).toEqual({ answered: "Reloaded", trusted: false, changed: true })
      })

      it("keeps the trust for the watcher's saves once a Reload has found nothing changed", async () => {
        const seen = await racing((rb) =>
          Effect.gen(function* () {
            const answered = (yield* reread(rb.view.session))._tag
            yield* saving(rb, SAVED_RUNBOOK)
            yield* tick(DEBOUNCE)
            const first = yield* trustOf(rb)
            const again = (yield* reread(rb.view.session))._tag
            yield* rb.write(RUNBOOK, `${CHANGED} Twice.`)
            yield* tick(DEBOUNCE)
            return { answered, first, again, second: yield* trustOf(rb) }
          }),
        )
        const kept = { trusted: true, changed: true }
        expect(seen).toEqual({
          answered: "Unchanged",
          first: kept,
          again: "Unchanged",
          second: kept,
        })
      })

      it("keeps a trust that is remembered for what is taken", async () => {
        const seen = await racing((rb, watched) =>
          Effect.gen(function* () {
            const engine = yield* Engine
            const { session, trust } = rb.view
            yield* engine.trustSession({ session, hash: trust.hash, remember: true })
            yield* saving(rb, SAVED_RUNBOOK)
            yield* tick(DEBOUNCE)
            const slow = holding(watched, RUNBOOK)
            yield* rb.write(RUNBOOK, WAITS)
            yield* tick(DEBOUNCE)
            yield* Deferred.await(slow.taken)
            const asked = yield* asking(rb)
            yield* release(slow)
            return { answered: yield* answerOf(asked), trust: (yield* rb.session).trust }
          }),
        )
        expect(seen.answered).toBe("Reloaded")
        expect(seen.trust).toMatchObject({ trusted: true, remembered: true })
      })
    })

    describe("looks again a second after its watch is ready, and compares with what the last reload read", () => {
      const inFirstSecond = async (
        saves: (
          write: (file: string, text: string) => Effect.Effect<void, unknown>,
          reload: Effect.Effect<unknown, unknown, Engine | RunbookReloads>,
          watched: Watching,
        ) => Effect.Effect<unknown, unknown, Engine | RunbookReloads>,
        atStart?: string,
      ) => {
        const { result } = await withWatch(
          (watched) =>
            Effect.gen(function* () {
              const files = yield* FileSystem
              if (atStart !== undefined)
                watched.startingWatch = () => files.writeFile(RUNBOOK, atStart)
              const rb = yield* opened("runbookAndFiles")
              delete watched.startingWatch
              yield* saves(rb.write, reread(rb.view.session), watched)
              yield* tick(SETTLES_IN)
              yield* tick(DEBOUNCE)
              const { reloadHeld } = yield* rb.session
              const text = JSON.stringify(yield* rb.document)
              const deploy = (yield* rb.block("deploy")).filesOnDisk?.files.length ?? 0
              yield* rb.close
              const refusals = (yield* rb.logged).filter((tag) => tag === "ReloadHeldChanged")
              return { held: reloadHeld?._tag, text, deploy, refusals: refusals.length }
            }),
          { runbook: WAITS, files: DEPLOY },
        )
        return result
      }

      it("takes a save no watch reported after one it did", async () => {
        const { text } = await inFirstSecond((write, _reload, watched) =>
          Effect.gen(function* () {
            yield* write(RUNBOOK, CHANGED)
            yield* tick(DEBOUNCE)
            watched.dropping = true
            yield* write(RUNBOOK, `${CHANGED} Twice.`)
          }),
        )
        expect(text).toContain("Twice.")
      })

      it("refuses once a runbook broken twice, of which the first look read the second", async () => {
        const seen = await inFirstSecond((write, _reload, watched) => {
          watched.dropping = true
          return Effect.andThen(write(RUNBOOK, `${BROKEN}>`), tick(DEBOUNCE))
        }, BROKEN)
        expect(seen).toMatchObject({ held: "Invalid", refusals: 1 })
      })

      it("refuses once a runbook a View > Reload refused, and leaves a script saved since that reload changed on disk", async () => {
        const reloaded = (text: string) =>
          inFirstSecond((write, reload, watched) =>
            Effect.gen(function* () {
              yield* tick(DEBOUNCE)
              watched.dropping = true
              yield* write(RUNBOOK, text)
              yield* reload
              yield* write("/rb/deploy.sh", "v2\n")
            }),
          )
        expect(await reloaded(BROKEN)).toMatchObject({ held: "Invalid", refusals: 1 })
        const changed = await reloaded(CHANGED)
        expect(changed.text).toContain("Changed.")
        expect(changed.deploy).toBe(1)
      })

      it("takes back a refusal once the runbook is as it was opened", async () => {
        const { held } = await inFirstSecond((write, _reload, watched) => {
          watched.dropping = true
          return Effect.andThen(tick(DEBOUNCE), write(RUNBOOK, WAITS))
        }, BROKEN)
        expect(held).toBeUndefined()
      })
    })
  })

  it("closes its watches when the session closes", async () => {
    const { result, watching } = await withWatch((watched) =>
      Effect.gen(function* () {
        const rb = yield* opened("notice")
        const open = watched.open
        yield* rb.close
        yield* settle
        return open
      }),
    )
    expect(result).toBe(2)
    expect(watching.calls).toHaveLength(2)
    expect(watching.open).toBe(0)
  })

  it("keeps the mode a session was opened in when its runbook is opened again in another", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const kept = yield* opened("notice")
        const other = yield* opened("runbookAndFiles")
        yield* kept.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved.`)
        yield* tick(DEBOUNCE)
        return {
          kept: (yield* kept.document).hash !== kept.view.trust.hash,
          other: (yield* other.document).hash !== other.view.trust.hash,
          sessions: (yield* (yield* Engine).listSessions).length,
        }
      }),
    )
    expect(result).toEqual({ kept: false, other: true, sessions: 2 })
  })

  const openedAs = {
    "opened new": opened,
    "opened again from what was saved": (watch: WatchMode) =>
      Effect.gen(function* () {
        const saved = yield* opened("off")
        yield* saved.close
        return yield* opened(watch)
      }),
    "launched by path": (watch: WatchMode) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        return yield* followed(yield* engine.launchRunbook({ path: RUNBOOK, watch }))
      }),
    "launched to resume the last": (watch: WatchMode) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const saved = yield* followed(yield* engine.launchRunbook({ path: RUNBOOK }))
        yield* saved.close
        return yield* followed(yield* engine.launchRunbook({ watch }))
      }),
    "resumed with nothing open": () => TAKEN_UP["resumed with nothing open"]("off"),
    "resumed in place of another": () => TAKEN_UP["resumed in place of another"]("off"),
    reset: () => TAKEN_UP.reset("off"),
  }

  it.each(
    Object.keys(openedAs).flatMap((way) =>
      (["off", "notice", "runbook", "runbookAndFiles"] as const).map(
        (mode) => [way as keyof typeof openedAs, mode] as const,
      ),
    ),
  )(
    "says in the view of a session %s in `%s` whether a save of the runbook reloads it",
    async (way, mode) => {
      const { result } = await withWatch(
        Effect.flatMap(openedAs[way](mode), (rb) =>
          Effect.map(rb.session, (now) => [rb.view, now]),
        ),
        { appWatch: mode },
      )
      const reloads = mode === "runbook" || mode === "runbookAndFiles"
      for (const view of result) {
        expect(view.reloadsOnSave).toBe(reloads ? true : undefined)
        expect("reloadsOnSave" in view).toBe(reloads)
      }
    },
  )

  it("watches for an agent that opens the runbook in `notice`", async () => {
    const { watching } = await withWatch(opened("notice"), { origin: "agent" })
    expect(watching.calls).toHaveLength(2)
  })

  it("says a watch past Linux's limit failed, and how to raise the limit, and holds nothing back", async () => {
    const { result } = await withWatch(
      Effect.gen(function* () {
        const rb = yield* opened("runbookAndFiles")
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nSaved.`)
        yield* tick(DEBOUNCE)
        const view = yield* rb.session
        yield* rb.close
        return {
          reloadHeld: view.reloadHeld,
          reloaded: view.trust.hash !== rb.view.trust.hash,
          unwatched: view.unwatched,
          logged: yield* rb.logged,
        }
      }),
      { watchFailsWith: PAST_LIMIT },
    )
    expect([result.reloadHeld, result.reloaded]).toEqual([undefined, false])
    const message = `Runbooks could not watch ${RUNBOOK}, or the files it names, for changes (System limit for number of file watchers reached), so saving them shows nothing here. Linux's limit on file watches was reached: raise fs.inotify.max_user_watches, then open the runbook again.`
    expect(result.unwatched).toEqual({ message })
    expect(result.logged.filter((tag) => tag === "Unwatched")).toEqual(["Unwatched"])
  })

  it("says any other watch that fails, and to open the runbook again, in `notice` too", async () => {
    const { result } = await withWatch(
      Effect.flatMap(opened("notice"), (rb) => rb.session),
      {
        watchFailsWith: new FileWatchError({
          cause: new Error("EACCES: permission denied, watch '/rb/scripts'"),
        }),
      },
    )
    expect(result.unwatched).toEqual({
      message: `Runbooks could not watch ${RUNBOOK}, or the files it names, for changes (EACCES: permission denied, watch '/rb/scripts'), so saving them shows nothing here. Open the runbook again to watch it.`,
    })
  })

  it("gives the limit's advice for the limit's error alone, not for a failure that names ENOSPC", async () => {
    const { result } = await withWatch(
      Effect.flatMap(opened("runbook"), (rb) => rb.session),
      { watchFailsWith: new FileWatchError({ cause: new Error("ENOSPC in a message") }) },
    )
    expect(result.unwatched?.message).toEndWith("Open the runbook again to watch it.")
  })

  it("watches again what the session names once its events jump past ones it dropped, as a reload's may be", () =>
    watchingByHand(4, ({ name, send, watched }) =>
      Effect.gen(function* () {
        expect(watched).toEqual([["/rb", "/rb/a"]])
        name("b/y.sh")
        yield* send(5)
        expect(watched).toHaveLength(1)
        yield* send(8)
        expect(watched).toEqual([
          ["/rb", "/rb/a"],
          ["/rb", "/rb/b"],
        ])
      }),
    ))

  it("keeps its watch when its events jump and the session still names what it watches", () =>
    watchingByHand(4, ({ send, watched }) =>
      Effect.gen(function* () {
        yield* send(8)
        expect(watched).toEqual([["/rb", "/rb/a"]])
      }),
    ))

  it("takes the event after a jump as following it, not as another jump", () =>
    watchingByHand(4, ({ name, send, watched }) =>
      Effect.gen(function* () {
        yield* send(8)
        name("b/y.sh")
        yield* send(9)
        expect(watched).toEqual([["/rb", "/rb/a"]])
      }),
    ))

  it("takes 0 as the first event when the session had logged none as the watch started", () =>
    watchingByHand(undefined, ({ name, send, watched }) =>
      Effect.gen(function* () {
        name("b/y.sh")
        yield* send(0)
        expect(watched).toEqual([["/rb", "/rb/a"]])
        yield* send(2)
        expect(watched).toEqual([
          ["/rb", "/rb/a"],
          ["/rb", "/rb/b"],
        ])
      }),
    ))
})
