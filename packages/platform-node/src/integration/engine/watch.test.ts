import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { DateTime, Duration, Effect, Layer, Queue, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { RunbookPath } from "@runbooks/blocks-core/contract"
import type { FileFact } from "@runbooks/core/document/files"
import { type EventEnvelope, SessionId, type WatchMode } from "@runbooks/core/protocol"
import {
  type FileChangeEvent,
  FileSystem,
  type WatchEvent,
} from "@runbooks/core/services/FileSystem"
import { WATCH_DEBOUNCE, type Watched, watchSession } from "@runbooks/core/watcher"
import { WATCH_EVENT_MILLIS } from "@runbooks/core/test-utils/fileSystemContract"
import { settle } from "@runbooks/core/test-utils/settle"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

const TEST_MILLIS = 4 * WATCH_EVENT_MILLIS
/** macOS can drop a save made just after its watch is ready, so one that isn't reported is made again. */
const SAVED_AGAIN_MILLIS = 1_000
/** With the debounce before it, the real time a second report of a save is watched for. */
const LATE_MILLIS = 1_700

let root = ""

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-watch-")))
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

const at = (file: string) => nodePath.join(root, file)

const write = (file: string, text: string) => {
  nodeFs.mkdirSync(nodePath.dirname(at(file)), { recursive: true })
  nodeFs.writeFileSync(at(file), text)
}

/** `rest` is the watch for the files no block names, `named` each other one. */
const KINDS = ["named", "rest"] as const
type Kind = (typeof KINDS)[number]

interface HeldWatch {
  readonly kind: Kind
  readonly reported: Array<FileChangeEvent>
  readonly passOn: (event: WatchEvent) => void
}

/** The real file system, whose watches keep what they report until a test passes it on. */
const holdingReports = (watches: Set<HeldWatch>, begins: () => void) =>
  Layer.effect(
    FileSystem,
    Effect.map(FileSystem, (files) => ({
      ...files,
      watch: (...[paths, options]: Parameters<typeof files.watch>) =>
        Stream.callback<WatchEvent, Stream.Error<ReturnType<typeof files.watch>>>((queue) => {
          const held: HeldWatch = {
            kind: options?.skipNames === undefined ? "named" : "rest",
            reported: [],
            passOn: (event) => void Queue.offerUnsafe(queue, event),
          }
          return Effect.acquireRelease(
            Effect.sync(() => {
              watches.add(held)
              begins()
            }),
            () => Effect.sync(() => watches.delete(held)),
          ).pipe(
            Effect.andThen(
              Stream.runForEach(files.watch(paths, options), (event) =>
                Effect.sync(() =>
                  event.type === "ready" ? held.passOn(event) : void held.reported.push(event),
                ),
              ),
            ),
            Effect.catch((error) => Queue.fail(queue, error)),
          )
        }),
    })),
  ).pipe(Layer.provide(NodeFileSystemLive))

/** Waits in real time, for real files, while the watcher's clock stands still but for `each`. */
const until = (holds: () => boolean, each: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    const by = Date.now() + WATCH_EVENT_MILLIS
    while (!holds()) {
      if (Date.now() > by) return yield* Effect.die(new Error("It never came."))
      yield* each
      yield* Effect.promise(() => Bun.sleep(1))
    }
  })

const passDebounce = TestClock.adjust(WATCH_DEBOUNCE)

interface Watching {
  /** Lets the two looks a new watch takes at the files pass, of whose tellings `call` is one. */
  readonly started: (call: string) => Effect.Effect<void>
  /** Saves `file` until each watch in `reports` reports it at its path, then passes on the reports of one watch after another, a debounce apart. */
  readonly save: (file: string, reports: Partial<Record<Kind, string>>) => Effect.Effect<void>
  /** Waits in real time, and gives what the watches still report at `path` a debounce or more after the last save. */
  readonly reportedLate: (path: string) => Effect.Effect<ReadonlyArray<Kind>>
}

/** Watches the runbook in `folder` as `--watch` does with a copy held, and gives what the saves tell the session. */
const watching = async (
  folder: string,
  named: ReadonlyArray<string>,
  saves: (watch: Watching) => Effect.Effect<void>,
  {
    mode = "runbookAndFiles",
    ...session
  }: Partial<Watched> & { readonly mode?: Exclude<WatchMode, "off"> } = {},
): Promise<ReadonlyArray<string>> => {
  const calls: Array<string> = []
  const forget = () => void (calls.length = 0)
  const runbook = at(`${folder}/runbook.mdx`)
  const missing: FileFact = { _tag: "Missing" }
  const files = new Map(named.map((file) => [Schema.decodeSync(RunbookPath)(file), missing]))
  const note = (call: string) => Effect.sync(() => void calls.push(call))
  const watched: Watched = {
    runbook,
    files: () => files,
    copied: () => true,
    lastRead: () => nodeFs.readFileSync(runbook, "utf8"),
    sequence: () => undefined,
    events: () => Stream.never,
    filesChanged: (paths) => note(`files ${paths.join(" ")}`),
    folderChanged: () => note("folder"),
    reload: () => note("reload"),
    runbookSeen: () => Effect.void,
    isGone: () => false,
    refusedAsMissing: () => false,
    refusedFiles: () => [],
    refusedUnread: () => false,
    unwatched: (message) => note(message),
    ...session,
  }
  const watches = new Set<HeldWatch>()
  const reportedBy = (kind: Kind) =>
    [...watches].filter((watch) => watch.kind === kind).flatMap(({ reported }) => reported)
  /** macOS reports what was written just before a watch began too. */
  const savedBefore = new Set(
    [...new Bun.Glob("**").scanSync({ cwd: at(folder), followSymlinks: true })].map((file) =>
      at(`${folder}/${file}`),
    ),
  )
  const test: Watching = {
    started: (call) =>
      Effect.andThen(
        until(() => calls.filter((each) => each === call).length === 2, passDebounce),
        Effect.sync(forget),
      ),
    save: (file, reports) =>
      Effect.gen(function* () {
        const told = calls.length
        const paths = Object.values(reports).map(at)
        for (const path of paths) savedBefore.delete(path)
        let savedAt = 0
        yield* until(
          () =>
            KINDS.every(
              (kind) =>
                reports[kind] === undefined ||
                reportedBy(kind).some((event) => event.path === at(reports[kind] ?? "")),
            ),
          Effect.sync(() => {
            if (Date.now() - savedAt < SAVED_AGAIN_MILLIS) return
            nodeFs.appendFileSync(at(file), "# Saved\n")
            savedAt = Date.now()
          }),
        )
        for (const kind of KINDS) {
          for (const watch of watches)
            if (watch.kind === kind)
              for (const event of watch.reported.splice(0))
                if (!savedBefore.has(event.path)) watch.passOn(event)
          yield* settle
          yield* passDebounce
          if (reports[kind] !== undefined) yield* until(() => calls.length > told, passDebounce)
        }
        for (const path of paths) savedBefore.add(path)
      }),
    reportedLate: (path) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.sleep(Duration.toMillis(WATCH_DEBOUNCE)))
        for (const watch of watches) watch.reported.length = 0
        yield* Effect.promise(() => Bun.sleep(LATE_MILLIS))
        return KINDS.filter((kind) => reportedBy(kind).some((event) => event.path === at(path)))
      }),
  }
  await Effect.runPromise(
    Effect.scoped(Effect.andThen(Effect.forkScoped(watchSession(mode, watched)), saves(test))).pipe(
      Effect.provide(holdingReports(watches, forget)),
      Effect.provide(TestClock.layer()),
    ),
  )
  return calls
}

describe("watching a refused runbook, on disk", () => {
  it(
    "reloads on a save of a file that only the refused version names",
    async () => {
      write("rb/runbook.mdx", "# One\n")
      write("rb/s.sh", "true\n")
      write("rb/t/boilerplate.yml", "variables: []\n")
      const events = Effect.runSync(Queue.unbounded<EventEnvelope>())
      let refused: ReadonlyArray<string> = []
      const calls = await watching(
        "rb",
        ["s.sh"],
        ({ started, save }) =>
          Effect.gen(function* () {
            yield* started("files s.sh")
            refused = [at("rb/t/boilerplate.yml")]
            Queue.offerUnsafe(events, {
              session: Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6"),
              sequence: 0,
              at: DateTime.nowUnsafe(),
              event: { _tag: "ReloadHeldChanged" },
            })
            yield* started("reload")
            yield* save("rb/t/boilerplate.yml", { named: "rb/t/boilerplate.yml" })
            yield* save("rb/s.sh", { named: "rb/s.sh" })
          }),
        { mode: "runbook", events: () => Stream.fromQueue(events), refusedFiles: () => refused },
      )
      expect(calls).toEqual(["reload", "files s.sh"])
    },
    TEST_MILLIS,
  )
})

describe("watching a runbook through links, on disk", () => {
  it(
    "reports each save once when the folder is a link: of the runbook, a named file and a helper",
    async () => {
      write("real/runbook.mdx", "# One\n")
      write("real/deploy.sh", "echo one\n")
      write("real/lib/helper.sh", "echo one\n")
      nodeFs.symlinkSync(at("real"), at("link"))
      let late: ReadonlyArray<string> = ["unwatched"]
      const calls = await watching("link", ["deploy.sh"], ({ started, save, reportedLate }) =>
        Effect.gen(function* () {
          const both = (file: string) => ({ named: `link/${file}`, rest: `link/${file}` })
          yield* started("folder")
          yield* save("real/runbook.mdx", both("runbook.mdx"))
          yield* save("real/deploy.sh", both("deploy.sh"))
          yield* save("real/lib/helper.sh", { rest: "link/lib/helper.sh" })
          yield* save("real/runbook.mdx", both("runbook.mdx"))
          late = yield* reportedLate("link/runbook.mdx")
        }),
      )
      expect(calls).toEqual(["reload", "files deploy.sh", "folder", "reload"])
      expect(late).toEqual([])
    },
    TEST_MILLIS,
  )

  it(
    "reports each save once when runbook.mdx is a link: of the runbook and a named file",
    async () => {
      write("real/runbook.mdx", "# One\n")
      write("opened/deploy.sh", "echo one\n")
      nodeFs.symlinkSync(at("real/runbook.mdx"), at("opened/runbook.mdx"))
      const calls = await watching("opened", ["deploy.sh"], ({ started, save }) =>
        Effect.gen(function* () {
          const both = { named: "opened/deploy.sh", rest: "opened/deploy.sh" }
          yield* started("folder")
          yield* save("real/runbook.mdx", { named: "opened/runbook.mdx" })
          yield* save("opened/deploy.sh", both)
          yield* save("real/runbook.mdx", { named: "opened/runbook.mdx" })
        }),
      )
      expect(calls).toEqual(["reload", "files deploy.sh", "reload"])
    },
    TEST_MILLIS,
  )

  it(
    "reports a save of a named file reached by a link inside the folder: its folder a link, or itself one",
    async () => {
      write("rb/runbook.mdx", "# One\n")
      write("rb/kept/greet.sh", "echo one\n")
      write("rb/kept/real.sh", "echo one\n")
      nodeFs.symlinkSync(at("rb/kept"), at("rb/scripts"))
      nodeFs.symlinkSync(at("rb/kept/real.sh"), at("rb/deploy.sh"))
      const calls = await watching("rb", ["scripts/greet.sh", "deploy.sh"], ({ started, save }) =>
        Effect.gen(function* () {
          yield* started("folder")
          yield* save("rb/kept/greet.sh", { named: "rb/scripts/greet.sh" })
          yield* save("rb/kept/real.sh", { named: "rb/deploy.sh" })
        }),
      )
      expect(calls).toContain("files scripts/greet.sh")
      expect(calls).toContain("files deploy.sh")
    },
    TEST_MILLIS,
  )
})
