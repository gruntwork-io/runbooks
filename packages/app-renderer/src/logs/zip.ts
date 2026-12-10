import { Effect } from "effect"
import JSZip from "jszip"
import type { BlockView } from "@runbooks/core/protocol"
import { logOf } from "../byClass.ts"
import type { LiveStore } from "../live.ts"
import { downloadBlob, type LogFormat, logFile } from "./download.ts"
import type { RunLogStore } from "./runLog.ts"

type BlockId = BlockView["block"]

export const blocksWithLogs = (live: LiveStore): ReadonlyArray<BlockId> =>
  [...live.get().blocks.values()]
    .filter((view) => (logOf(view)?.total ?? 0) > 0)
    .map((view) => view.block)

export interface LogsZip {
  readonly zip: ArrayBuffer
  readonly files: number
  readonly unread: ReadonlyArray<string>
}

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

export const logsZipName = (now: Date): string =>
  `runbook-logs-${now.toISOString().replace(/[:.]/g, "-")}.zip`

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
