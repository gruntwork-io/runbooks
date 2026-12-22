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
  Queue,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineTask,
  RunbookPath,
  type TaskError,
  type TaskEvent,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import type { FileFact } from "../document/files.ts"
import { FileWatchError, FileWatchLimitError } from "../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller, type EventEnvelope, type Origin, SessionId, type WatchMode } from "./protocol.ts"
import { WATCH_DEBOUNCE, type Watched, watchSession } from "./watcher.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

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

const registryWith = (more: Readonly<Record<string, Script>>) => {
  const scripts: Readonly<Record<string, Script>> = { deploy: printsFile("deploy.sh"), ...more }
  return {
    ...TOY_REGISTRY,
    Run: defineTask({
      ...TOY_REGISTRY.Run,
      run: (p, input) => scripts[p.command ?? ""]?.(input) ?? Stream.empty,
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
  readonly calls: Array<{ readonly paths: ReadonlyArray<string>; readonly depth?: number }>
  open: number
  runbookReads: number
  runbookReadsRun: number
  readonly reads: Array<string>
  slowRead?: { readonly path: string; readonly until: Deferred.Deferred<void> }
  /** Runs as each watch starts: a save it makes goes unreported, as one made while a watch scans may. */
  startingWatch?: (paths: ReadonlyArray<string>) => Effect.Effect<void, unknown>
  /** While true, no watch reports a change, as macOS may just after a watch is ready. */
  dropping?: boolean
}

interface Options {
  readonly watch?: WatchMode
  readonly origin?: Origin
  readonly watchFailsWith?: FileWatchError | FileWatchLimitError
  /** Each event names its file as a file system that ignores case spells it on disk. */
  readonly onDiskCase?: boolean
  readonly runbook?: string
  readonly files?: Readonly<Record<string, string>>
  readonly scripts?: Readonly<Record<string, Script>>
}

const withWatch = async <A, E>(
  program:
    | Effect.Effect<A, E, Engine | Caller | FileSystem>
    | ((watching: Watching) => Effect.Effect<A, E, Engine | Caller | FileSystem>),
  {
    watchFailsWith,
    onDiskCase = false,
    origin = "person",
    runbook = RUNBOOK_TEXT,
    files: initial = FILES,
    scripts = {},
  }: Options = {},
) => {
  const inner = testFileSystem({ [RUNBOOK]: runbook, ...initial }, FOLDERS)
  const watching: Watching = {
    calls: [],
    open: 0,
    runbookReads: 0,
    runbookReadsRun: 0,
    reads: [],
  }
  const files: FileSystemShape = {
    ...inner,
    readFileUpTo: (file, maxBytes) => {
      if (file === RUNBOOK) watching.runbookReads += 1
      return Effect.suspend(() => {
        if (file === RUNBOOK) watching.runbookReadsRun += 1
        return inner.readFileUpTo(file, maxBytes)
      })
    },
    readFileBuffer: (file) => {
      watching.reads.push(file)
      const slow = watching.slowRead
      return slow?.path === file
        ? Effect.andThen(Deferred.await(slow.until), inner.readFileBuffer(file))
        : inner.readFileBuffer(file)
    },
    watch: (paths, options) => {
      watching.calls.push({
        paths: [...paths],
        ...(options?.depth === undefined ? {} : { depth: options.depth }),
      })
      if (watchFailsWith !== undefined) return Stream.fail(watchFailsWith)
      return Stream.unwrap(
        Effect.andThen(
          Effect.orDie(Effect.suspend(() => watching.startingWatch?.(paths) ?? Effect.void)),
          Effect.sync(() => {
            watching.open += 1
            return inner.watch(paths, options).pipe(
              Stream.filter((event) => event.type === "ready" || watching.dropping !== true),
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
          registry: registryWith(scripts),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore()),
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

const opened = (watch: WatchMode | undefined) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const files = yield* FileSystem
    const result = yield* engine.openSession({
      path: RUNBOOK,
      ...(watch === undefined ? {} : { watch }),
    })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session } = result.session
    const target = (block: string) => ({ session, block: blockId(block) })
    const recording = yield* Effect.forkChild(Stream.runCollect(engine.events({ session })))
    yield* settle
    return {
      view: result.session,
      trust: Effect.flatMap(engine.getSession({ session }), (view) =>
        engine.trustSession({ session, hash: view.trust.hash }),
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
  const session = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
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
          source: () => "",
          sequence: () => last,
          events: () => Stream.fromQueue(events),
          filesChanged: () => Effect.void,
          reload: () => Effect.void,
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
                event: { _tag: "SessionRenamed", name: `deploy ${sequence}` },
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

  it("watches as the session it replaces did, in a session that resets it or resumes another in its place", async () => {
    const { result, watching } = await withWatch((watched) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* opened("notice")
        const reset = yield* engine.resetSession({ session: rb.view.session })
        if (reset._tag !== "Opened") throw new Error("The session was not reset.")
        yield* settle
        const resumed = yield* engine.resumeSession({
          session: rb.view.session,
          replacing: reset.session.session,
        })
        if (resumed._tag !== "Opened") throw new Error("The session was not resumed.")
        yield* settle
        return { open: watched.open }
      }),
    )
    expect(watching.calls).toHaveLength(6)
    expect(watching.calls.slice(4)).toEqual(watching.calls.slice(0, 2))
    expect(result.open).toBe(2)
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
    expect(watching.runbookReads).toBe(1)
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
    expect(watching.runbookReads).toBe(3)
    expect(watching.calls).toHaveLength(2)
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
        yield* tick(DEBOUNCE)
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
    expect(watching.runbookReads).toBe(3)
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

  it("in `notice`, doesn't read the runbook again when it reads the named files once more", async () => {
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
    expect(result).toEqual({ again: 3, runbookReads: 1 })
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
        return (yield* rb.session).reloadHeld?._tag
      }),
    )
    expect(result).toBe("Unreadable")
  })

  it("reloads a runbook missing as its watch became ready, whose return went unreported", async () => {
    const { result } = await withWatch((watched) =>
      Effect.gen(function* () {
        const files = yield* FileSystem
        watched.startingWatch = () => Effect.ignore(files.rm(RUNBOOK))
        watched.dropping = true
        const rb = yield* opened("runbook")
        yield* tick(DEBOUNCE)
        const missing = (yield* rb.session).reloadHeld?._tag
        yield* rb.write(RUNBOOK, `${RUNBOOK_TEXT}\n\nBack.`)
        yield* tick(SETTLES_IN)
        yield* tick(DEBOUNCE)
        const { reloadHeld } = yield* rb.session
        return {
          missing,
          held: reloadHeld?._tag,
          reloaded: (yield* rb.document).hash !== rb.view.trust.hash,
        }
      }),
    )
    expect(result).toEqual({ missing: "Unreadable", held: undefined, reloaded: true })
  })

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
