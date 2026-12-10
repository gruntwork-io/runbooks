export type LogLevel = "INFO" | "WARN" | "ERROR" | "DEBUG"

export interface LogChannel {
  readonly level: LogLevel | null
  readonly envVar: string
  readonly fileName: string
}

export interface LevelLogChannel extends LogChannel {
  readonly level: LogLevel
}

export const RUNBOOK_LOG_CHANNEL: LogChannel = {
  level: null,
  envVar: "RUNBOOK_LOG",
  fileName: "runbook.log",
}

export const LEVEL_LOG_CHANNELS: readonly LevelLogChannel[] = [
  { level: "INFO", envVar: "RUNBOOK_INFO_LOG", fileName: "info.log" },
  { level: "WARN", envVar: "RUNBOOK_WARN_LOG", fileName: "warn.log" },
  { level: "ERROR", envVar: "RUNBOOK_ERROR_LOG", fileName: "error.log" },
  { level: "DEBUG", envVar: "RUNBOOK_DEBUG_LOG", fileName: "debug.log" },
]

export const LOG_CHANNELS: readonly LogChannel[] = [RUNBOOK_LOG_CHANNEL, ...LEVEL_LOG_CHANNELS]

export const logChannelFiles = <C extends LogChannel>(dir: string, channels: readonly C[]) =>
  channels.map((channel) => ({ ...channel, path: `${dir}/${channel.fileName}` }))

/**
 * The start of a line the LOGGING_FUNCTIONS helpers print, "[<UTC timestamp>] [<LEVEL>] ",
 * a copy of their format.
 */
const HELPER_PREFIX = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\] \[(?:INFO|WARN|ERROR|DEBUG)\] /

export const logTimestamp = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z")

export function tagLogLine(line: string, level: LogLevel, at?: Date): string {
  if (line.trim() === "" || HELPER_PREFIX.test(line)) return line
  const tag = `[${level}]`.padEnd("[ERROR] ".length)
  return at ? `[${logTimestamp(at)}] ${tag}${line}` : `${tag}${line}`
}

export function orderLogChannelLines(
  files: ReadonlyArray<{
    readonly level: LogLevel
    readonly text: string
    readonly lastWritten?: Date
  }>,
): string[] {
  const entries: { key: string; line: string }[] = []
  for (const { level, text, lastWritten } of files) {
    const lines = text.split("\n").map((line) => line.replace(/\r$/, ""))
    if (lines.at(-1) === "") lines.pop()
    const stamps = lines.map((line) => HELPER_PREFIX.exec(line)?.[1] ?? "")

    const keys: string[] = []
    let next = ""
    for (let i = lines.length - 1; i >= 0; i--) {
      next = stamps[i] || next
      keys[i] = next
    }
    let previous = ""
    for (const [i, line] of lines.entries()) {
      previous = stamps[i] || previous
      const key = keys[i] || (lastWritten ? logTimestamp(lastWritten) : previous)
      entries.push({ key, line: tagLogLine(line, level) })
    }
  }
  return entries
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((entry) => entry.line)
}
