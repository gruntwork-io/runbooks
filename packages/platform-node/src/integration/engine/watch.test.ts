import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Schema, Stream } from "effect"
import { RunbookPath } from "@runbooks/blocks-core/contract"
import type { FileFact } from "@runbooks/core/document/files"
import { type Watched, watchSession } from "@runbooks/core/watcher"
import { eventually, POLL_MILLIS } from "@runbooks/core/test-utils/eventually"
import { WATCH_EVENT_MILLIS } from "@runbooks/core/test-utils/fileSystemContract"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

const TEST_MILLIS = 4 * WATCH_EVENT_MILLIS
/** Longer than the watcher's debounce, for a second report of one save to show. */
const QUIET = "2 seconds"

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

/** Watches the runbook in `folder` as `--watch` does with a copy held, and gives what a save tells the session. */
const watching = (
  folder: string,
  named: ReadonlyArray<string>,
  saves: (
    told: (save: () => void, expected: string) => Effect.Effect<ReadonlyArray<string>>,
  ) => Effect.Effect<void>,
) => {
  const calls: Array<string> = []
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
    refusedInFile: () => false,
    refusedUnread: () => false,
    unwatched: (message) => note(message),
  }
  const until = (expected: string) =>
    eventually(
      Effect.sync(() => [...calls]),
      (got) => got.includes(expected),
      WATCH_EVENT_MILLIS / POLL_MILLIS,
    )
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(watchSession("runbookAndFiles", watched))
        // Every watch's start ends with a read of each named file.
        yield* until(`files ${named.join(" ")}`)
        yield* saves((save, expected) =>
          Effect.gen(function* () {
            yield* Effect.sleep(QUIET)
            calls.length = 0
            save()
            yield* until(expected)
            yield* Effect.sleep(QUIET)
            return [...calls]
          }),
        )
      }),
    ).pipe(Effect.provide(NodeFileSystemLive)),
  )
}

describe("watching a runbook through links, on disk", () => {
  it(
    "reports each save once when the folder is a link: of the runbook, a named file and a helper",
    async () => {
      write("real/runbook.mdx", "# One\n")
      write("real/deploy.sh", "echo one\n")
      write("real/lib/helper.sh", "echo one\n")
      nodeFs.symlinkSync(at("real"), at("link"))
      await watching("link", ["deploy.sh"], (told) =>
        Effect.gen(function* () {
          const runbook = yield* told(() => write("real/runbook.mdx", "# Two\n"), "reload")
          expect(runbook).toEqual(["reload"])
          const named = yield* told(() => write("real/deploy.sh", "echo two\n"), "files deploy.sh")
          expect(named).toEqual(["files deploy.sh"])
          const helper = yield* told(() => write("real/lib/helper.sh", "echo two\n"), "folder")
          expect(helper).toEqual(["folder"])
        }),
      )
    },
    TEST_MILLIS,
  )

  it(
    "reports each save once when runbook.mdx is a link: of the runbook and a named file",
    async () => {
      write("real/runbook.mdx", "# One\n")
      write("opened/deploy.sh", "echo one\n")
      nodeFs.symlinkSync(at("real/runbook.mdx"), at("opened/runbook.mdx"))
      await watching("opened", ["deploy.sh"], (told) =>
        Effect.gen(function* () {
          const runbook = yield* told(() => write("real/runbook.mdx", "# Two\n"), "reload")
          expect(runbook).toEqual(["reload"])
          const named = yield* told(
            () => write("opened/deploy.sh", "echo two\n"),
            "files deploy.sh",
          )
          expect(named).toEqual(["files deploy.sh"])
        }),
      )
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
      await watching("rb", ["scripts/greet.sh", "deploy.sh"], (told) =>
        Effect.gen(function* () {
          const folderLink = yield* told(
            () => write("rb/kept/greet.sh", "echo two\n"),
            "files scripts/greet.sh",
          )
          expect(folderLink).toContain("files scripts/greet.sh")
          const fileLink = yield* told(
            () => write("rb/kept/real.sh", "echo two\n"),
            "files deploy.sh",
          )
          expect(fileLink).toContain("files deploy.sh")
        }),
      )
    },
    TEST_MILLIS,
  )
})
