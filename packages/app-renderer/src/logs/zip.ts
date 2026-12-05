/**
 * Every block's run log as one zip, as today's command palette and Header
 * menu download them, "Download logs (Raw)" and "Download logs (JSON)"
 * (web/src/hooks/useDownloadLogs.ts, web/src/lib/logs.ts createLogsZipRaw
 * and createLogsZipJson): a file for each block whose latest run wrote a
 * line, `<block>.log` or `<block>.json`, as the block's own download
 * writes it (`download.ts`), in `runbook-logs-<when>.zip`. Each log is the
 * whole log the session keeps, read as a block's download reads it
 * (`runLog.ts`).
 *
 * The palette's commands call these (palette/commands.ts, COMMAND_SOURCES).
 */
import { Effect } from "effect"
import JSZip from "jszip"
import type { BlockView } from "@runbooks/core/protocol"
import { logOf } from "../byClass.ts"
import type { LiveStore } from "../live.ts"
import { downloadBlob, type LogFormat, logFile } from "./download.ts"
import type { RunLogStore } from "./runLog.ts"

type BlockId = BlockView["block"]

/**
 * The blocks whose latest run wrote a line, as the window has them now
 * (`Live.blocks`): what the zip holds. None, and the commands are
 * disabled, as today's are without logs.
 */
export const blocksWithLogs = (live: LiveStore): ReadonlyArray<BlockId> =>
  [...live.get().blocks.values()]
    .filter((view) => (logOf(view)?.total ?? 0) > 0)
    .map((view) => view.block)

/** A zip of the blocks' logs, and why a block's log is not in it. */
export interface LogsZip {
  readonly zip: ArrayBuffer
  /** How many logs it holds. */
  readonly files: number
  /** For each block whose log couldn't be read, why. */
  readonly unread: ReadonlyArray<string>
}

/** `blocks`' whole logs in `format`, one file each, as a zip. */
export const logsZip = (
  store: RunLogStore,
  blocks: ReadonlyArray<BlockId>,
  format: LogFormat,
): Effect.Effect<LogsZip> =>
  Effect.gen(function* () {
    const read = yield* Effect.forEach(blocks, (block) =>
      Effect.map(store.whole(block), (got) => ({ block, got })),
    )
    const zip = new JSZip()
    const unread: string[] = []
    let files = 0
    for (const { block, got } of read) {
      // A block reset since has no run, so no log; one that wrote nothing since has no lines.
      if (got._tag === "NoRun") continue
      if (got._tag === "Failed") {
        unread.push(`${block}: ${got.line}`)
        continue
      }
      if (got.page.lines.length === 0) continue
      zip.file(
        `${block}.${format === "raw" ? "log" : "json"}`,
        logFile(got.page.lines, block, format),
      )
      files++
    }
    const bytes = yield* Effect.promise(() => zip.generateAsync({ type: "arraybuffer" }))
    return { zip: bytes, files, unread }
  })

/** The name the zip is offered under: `runbook-logs-<when>.zip`, as today's. */
export const logsZipName = (now: Date): string =>
  `runbook-logs-${now.toISOString().replace(/[:.]/g, "-")}.zip`

/**
 * Downloads the zip of every block's log that `live` shows a line of, in
 * `format`, which Electron's main asks the person where to save. A zip of
 * no logs is not offered. Gives why each log it left out couldn't be read.
 */
export const downloadLogs = (
  store: RunLogStore,
  live: LiveStore,
  format: LogFormat,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const { zip, files, unread } = yield* logsZip(store, blocksWithLogs(live), format)
    if (files > 0)
      downloadBlob(new Blob([zip], { type: "application/zip" }), logsZipName(new Date()))
    return unread
  })
