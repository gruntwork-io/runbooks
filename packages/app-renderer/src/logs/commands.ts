/**
 * The logs package's commands, as today's Header menu and palette have
 * them (web/src/components/layout/Header.tsx, CommandPalette.tsx):
 * Download logs (Raw) and Download logs (JSON), each a zip of every
 * block's whole log (`downloadLogs`), which Electron's main asks where to
 * save.
 *
 * - The Header menu lists both in its Logs section, with or without a
 *   runbook open; the palette lists them while one is.
 * - Each is disabled while no block's latest run wrote a line, as today's
 *   are without logs.
 * - A log that couldn't be read is left out of the zip, and the console
 *   says why, as it says why a settings change failed.
 */
import { Effect } from "effect"
import { Download } from "lucide-react"
import { catchUnlessInterrupted, defectText } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import type { Action, CommandSource } from "../palette/commands.ts"
import type { LogFormat } from "./download.ts"
import type { RunLogStore } from "./runLog.ts"
import { blocksWithLogs, downloadLogs } from "./zip.ts"

/** The shown session's logs, which the window publishes while it shows the session (`usePublished`). */
export interface SessionLogs {
  /** Reads each block's whole log. */
  readonly store: RunLogStore
  /** The blocks as the window has them now: whose latest run wrote a line. */
  readonly live: LiveStore
}

/** Each download, as today's names it. */
const DOWNLOADS: ReadonlyArray<{
  readonly id: string
  readonly format: LogFormat
  readonly name: string
}> = [
  { id: "downloadLogsRaw", format: "raw", name: "Raw" },
  { id: "downloadLogsJson", format: "json", name: "JSON" },
]

/** Downloads the zip of `logs` in `format`, and logs why it left out each log it did. */
const save = (logs: SessionLogs, format: LogFormat): Effect.Effect<void> =>
  downloadLogs(logs.store, logs.live, format).pipe(
    Effect.flatMap((unread) =>
      Effect.forEach(unread, (why) => Effect.logWarning(`The logs' zip leaves out ${why}`), {
        discard: true,
      }),
    ),
    catchUnlessInterrupted((cause) =>
      Effect.logWarning(`The logs could not be downloaded: ${defectText(cause)}`),
    ),
  )

export const logsCommands: CommandSource = ({ logs }) =>
  DOWNLOADS.map(({ id, format, name }): Action => ({
    _tag: "Action",
    id,
    group: "Logs",
    label: `Download logs (${name})`,
    icon: Download,
    keywords: ["export", "zip"],
    unlisted: logs === undefined,
    disabled: logs === undefined || blocksWithLogs(logs.live).length === 0,
    headerMenu: "Logs",
    run: () => {
      if (logs !== undefined) Effect.runFork(save(logs, format))
    },
  }))
