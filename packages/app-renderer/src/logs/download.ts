/**
 * A run's log as today's log view downloads it (web/src/lib/logs.ts): the
 * lines as plain text (`.log`), or as structured entries (`.json`), each
 * with its ANSI escape codes taken out. The page hands the file to the
 * browser's download, and Electron's main process asks the person where to
 * save it (`app-main/src/logs/downloads.ts`).
 */
import { DateTime } from "effect"
import type { LogLine } from "@runbooks/core/protocol"
import { stripAnsi } from "./ansi.ts"

/** The two files a log downloads as. */
export type LogFormat = "raw" | "json"

/** A log entry in the `.json` download, as today's app writes it. */
export interface StructuredLogEntry {
  /**
   * When the engine took the line that starts the entry (`LogLine.at`), in
   * ISO 8601: also for a line that starts with a [TIMESTAMP] of its own,
   * which the scripts' clock wrote, in any format.
   */
  readonly timestamp: string
  readonly level: string
  readonly message: string
  readonly block_id: string
}

/** `[TIMESTAMP] [LEVEL] Message`, as the scripts' log_info writes it. */
const FULL = /^\[(?<ts>[^\]]+)\]\s+\[(?<level>[^\]]+)\]\s*(?<msg>.*)$/

/** `[LEVEL] Message`, with a level the log helpers write, so a timestamp alone is not one. */
const SHORT = /^\[(?<level>INFO|WARN|ERROR|DEBUG)\]\s*(?<msg>.*)$/i

/**
 * `lines` as structured entries. A line in either format starts an entry;
 * any other line is added to the entry before it, or starts an INFO entry
 * when none is. A line's text with newlines in it is that many lines, each
 * taken when it was. Blank lines are left out.
 */
export function structuredLog(
  lines: ReadonlyArray<LogLine>,
  block: string,
): ReadonlyArray<StructuredLogEntry> {
  const entries: { timestamp: string; level: string; message: string; block_id: string }[] = []
  for (const { text, at } of lines) {
    const timestamp = DateTime.formatIso(at)
    for (const clean of stripAnsi(text).split("\n")) {
      if (!clean.trim()) continue
      // Every group in each pattern is required, so a match has them all.
      const parsed = (FULL.exec(clean) ?? SHORT.exec(clean))?.groups
      if (parsed !== undefined) {
        entries.push({
          timestamp,
          level: parsed["level"]!.trim().toUpperCase(),
          message: parsed["msg"]!,
          block_id: block,
        })
        continue
      }
      const previous = entries.at(-1)
      if (previous === undefined)
        entries.push({ timestamp, level: "INFO", message: clean, block_id: block })
      else previous.message += `\n${clean}`
    }
  }
  return entries
}

/** The text of the file `lines` download as in `format`. */
export function logFile(lines: ReadonlyArray<LogLine>, block: string, format: LogFormat): string {
  switch (format) {
    case "raw":
      return lines.map(({ text }) => stripAnsi(text)).join("\n")
    case "json":
      return JSON.stringify(structuredLog(lines, block), null, 2)
    default: {
      const unhandled: never = format
      throw new Error(`No log file for the format ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The name a log file is offered under: `runbook-<block>-<when>.log`, as today's. */
export function logFileName(block: string, format: LogFormat, now: Date): string {
  const when = now.toISOString().replace(/[:.]/g, "-")
  return `runbook-${block}-${when}.${format === "raw" ? "log" : "json"}`
}

const TYPES: Record<LogFormat, string> = {
  raw: "text/plain;charset=utf-8",
  json: "application/json;charset=utf-8",
}

/** Hands `text` to the browser's download as `name` (`downloadBlob`). */
export function download(text: string, name: string, format: LogFormat): void {
  downloadBlob(new Blob([text], { type: TYPES[format] }), name)
}

/**
 * Hands `blob` to the browser's download as `name`: Electron's main asks
 * the person where to save it. The URL goes once the download has it.
 */
export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}
