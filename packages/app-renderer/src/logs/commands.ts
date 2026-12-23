import { Effect } from "effect"
import { Download } from "lucide-react"
import { catchUnlessInterrupted, defectText } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import type { Action, CommandSource } from "../palette/commands.ts"
import type { LogFormat } from "./download.ts"
import type { RunLogStore } from "./runLog.ts"
import { blocksWithLogs, downloadLogs } from "./zip.ts"

export interface SessionLogs {
  readonly store: RunLogStore
  readonly live: LiveStore
}

const DOWNLOADS: ReadonlyArray<{
  readonly id: string
  readonly format: LogFormat
  readonly name: string
  readonly keywords: ReadonlyArray<string>
}> = [
  { id: "downloadLogsRaw", format: "raw", name: "Text", keywords: ["download logs (raw)"] },
  { id: "downloadLogsJson", format: "json", name: "JSON", keywords: ["download logs (json)"] },
]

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
  DOWNLOADS.map(({ id, format, name, keywords }): Action => ({
    _tag: "Action",
    id,
    group: "Logs",
    label: `Download All Logs (${name})`,
    icon: Download,
    keywords: ["export", "zip", ...keywords],
    unlisted: logs === undefined,
    disabled: logs === undefined || blocksWithLogs(logs.live).length === 0,
    headerMenu: "Logs",
    run: () => {
      if (logs !== undefined) Effect.runFork(save(logs, format))
    },
  }))
