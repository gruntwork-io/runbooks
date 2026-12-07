import { afterAll, describe, expect, it } from "bun:test"
import { DateTime, Effect, Schema } from "effect"
import JSZip from "jszip"
import { BlockId, BlockView, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"
import { makeRunLogStore } from "./runLog.ts"
import { blocksWithLogs, downloadLogs, logsZip, logsZipName } from "./zip.ts"

// Every block's run log as one zip (zip.ts), as today's palette downloads
// it (web/src/lib/logs.ts createLogsZipRaw, createLogsZipJson), from the
// real store (runLog.ts) over a main that answers `GetBlock` from the runs
// a test holds.

const uninstall = installDom()
afterAll(uninstall)

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
const block = Schema.decodeSync(BlockId)

/** Each block's run, as the engine holds it: its lines, or why `GetBlock` fails. */
type Runs = Record<string, ReadonlyArray<string> | { readonly failure: unknown }>

/** When the lines were taken. */
const LOGGED_AT = DateTime.makeUnsafe("2026-12-03T22:00:14Z")

/** `block`'s view, with its run's log from `offset`, at most `limit` lines. */
const viewOf = (id: string, texts: ReadonlyArray<string>, offset = 0, limit = texts.length) =>
  Schema.decodeUnknownSync(BlockView)({
    block: id,
    tag: "Example",
    class: "task",
    status: { _tag: "Done", outcome: "success" },
    actions: ["run"],
    outputs: {},
    log: {
      run: `run-${id}`,
      offset,
      total: texts.length,
      lines: texts
        .slice(offset, offset + limit)
        .map((text) => ({ stream: "stdout", text, at: LOGGED_AT })),
    },
  })

/** Runs `test` with the store and live views of `runs`, as the window holds them. */
const withRuns = <A>(
  runs: Runs,
  test: (
    store: ReturnType<typeof makeRunLogStore>,
    live: ReturnType<typeof makeLiveStore>,
  ) => Effect.Effect<A>,
) => {
  const main = fakeMain((tag, payload) => {
    if (tag !== "GetBlock") return undefined
    const {
      block: id,
      logOffset = 0,
      logLimit = 200,
    } = payload as {
      block: string
      logOffset?: number
      logLimit?: number
    }
    const run = runs[id]
    if (run === undefined) return fails({ _tag: "UnknownBlock", session: SESSION, block: id })
    if ("failure" in run) return run.failure
    return viewOf(id, run, logOffset, logLimit)
  })
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const live = makeLiveStore()
        // The window's views: each run's last page, or nothing for a failing one's.
        live.set({
          blocks: new Map(
            Object.entries(runs).map(([id, run]) => [
              block(id),
              "failure" in run
                ? viewOf(id, ["kept"])
                : viewOf(id, run, Math.max(0, run.length - 200)),
            ]),
          ),
        })
        return yield* test(makeRunLogStore(engine, SESSION, live), live)
      }),
    ),
  )
}

/** Each file in `zip`, by name, with its text. */
const filesOf = async (zip: ArrayBuffer) => {
  const opened = await JSZip.loadAsync(zip)
  const files: Record<string, string> = {}
  for (const name of Object.keys(opened.files))
    files[name] = await opened.file(name)!.async("string")
  return files
}

const SETUP = ["\u001b[32m[INFO]\u001b[0m  installing", "done"]
const APPLY = Array.from({ length: 450 }, (_, n) => `[2026-01-04T12:30:00Z] [INFO]  step ${n}`)

describe("every block's log as one zip", () => {
  it("holds a raw log for each block whose run wrote a line, every line the session keeps", async () => {
    const { zip, files, unread } = await withRuns(
      { setup: SETUP, apply: APPLY, quiet: [] },
      (store, live) => logsZip(store, blocksWithLogs(live), "raw"),
    )
    expect({ files, unread }).toEqual({ files: 2, unread: [] })
    expect(await filesOf(zip)).toEqual({
      "setup.log": "[INFO]  installing\ndone",
      "apply.log": APPLY.join("\n"),
    })
  })

  it("holds structured entries for each, as a block's own download writes them", async () => {
    const { zip } = await withRuns({ setup: SETUP }, (store, live) =>
      logsZip(store, blocksWithLogs(live), "json"),
    )
    expect(JSON.parse((await filesOf(zip))["setup.json"]!)).toEqual([
      {
        timestamp: "2026-12-03T22:00:14.000Z",
        level: "INFO",
        message: "installing\ndone",
        block_id: "setup",
      },
    ])
  })

  it("says why it left out a log it couldn't read, and holds the rest", async () => {
    const { zip, files, unread } = await withRuns(
      {
        setup: SETUP,
        gone: { failure: fails({ _tag: "UnknownSession", session: SESSION }) },
      },
      (store, live) => logsZip(store, blocksWithLogs(live), "raw"),
    )
    expect(files).toBe(1)
    expect(unread).toEqual(["gone: This runbook's session closed, so the whole log can't be read."])
    expect(Object.keys(await filesOf(zip))).toEqual(["setup.log"])
  })

  it("leaves out a block it is given whose run wrote nothing, as today's", async () => {
    const { zip, files } = await withRuns({ setup: SETUP, quiet: [] }, (store) =>
      logsZip(store, [block("setup"), block("quiet")], "raw"),
    )
    expect(files).toBe(1)
    expect(Object.keys(await filesOf(zip))).toEqual(["setup.log"])
  })

  it("has no blocks to zip while no run wrote a line", async () => {
    expect(
      await withRuns({ quiet: [] }, (_, live) => Effect.succeed(blocksWithLogs(live))),
    ).toEqual([])
  })

  it("is offered as runbook-logs-<when>.zip, as today's", () => {
    expect(logsZipName(new Date("2026-01-04T12:30:00.123Z"))).toBe(
      "runbook-logs-2026-01-04T12-30-00-123Z.zip",
    )
  })
})

describe("downloading every block's log", () => {
  /** What the page handed the browser to download: each file's name, type and bytes. */
  const downloading = async <A>(run: () => Promise<A>) => {
    const saved: { name: string; type: string; bytes: Promise<ArrayBuffer> }[] = []
    const blobs = new Map<string, Blob>()
    const { createObjectURL, revokeObjectURL } = URL
    URL.createObjectURL = (blob: Blob) => {
      const url = `blob:http://localhost/${blobs.size}`
      blobs.set(url, blob)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      blobs.delete(url)
    }
    const onClick = (event: MouseEvent) => {
      const link = event.target
      if (!(link instanceof HTMLAnchorElement) || !link.download) return
      event.preventDefault()
      const blob = blobs.get(link.href)
      if (blob === undefined) throw new Error(`No blob at ${link.href}`)
      saved.push({ name: link.download, type: blob.type, bytes: blob.arrayBuffer() })
    }
    document.addEventListener("click", onClick)
    try {
      return { result: await run(), saved }
    } finally {
      URL.createObjectURL = createObjectURL
      URL.revokeObjectURL = revokeObjectURL
      document.removeEventListener("click", onClick)
    }
  }

  it("hands the browser the zip, which main asks where to save", async () => {
    const { result, saved } = await downloading(() =>
      withRuns({ setup: SETUP, apply: APPLY }, (store, live) => downloadLogs(store, live, "raw")),
    )
    expect(result).toEqual([])
    expect(saved.map(({ name, type }) => ({ name, type }))).toEqual([
      {
        name: expect.stringMatching(
          /^runbook-logs-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.zip$/,
        ),
        type: "application/zip",
      },
    ])
    expect(Object.keys(await filesOf(await saved[0]!.bytes))).toEqual(["setup.log", "apply.log"])
  })

  it("offers no zip when it could read no log, and says why", async () => {
    const { result, saved } = await downloading(() =>
      withRuns(
        { gone: { failure: fails({ _tag: "UnknownSession", session: SESSION }) } },
        (store, live) => downloadLogs(store, live, "json"),
      ),
    )
    expect(result).toEqual(["gone: This runbook's session closed, so the whole log can't be read."])
    expect(saved).toEqual([])
  })
})
