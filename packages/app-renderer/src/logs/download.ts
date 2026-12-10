import { DateTime } from "effect"
import type { LogLine } from "@runbooks/core/protocol"
import { stripAnsi } from "./ansi.ts"

export type LogFormat = "raw" | "json"

export interface StructuredLogEntry {
  readonly timestamp: string
  readonly level: string
  readonly message: string
  readonly block_id: string
}

/** `[TIMESTAMP] [LEVEL] Message`, as the scripts' log_info writes it. */
const FULL = /^\[(?<ts>[^\]]+)\]\s+\[(?<level>[^\]]+)\]\s*(?<msg>.*)$/

const SHORT = /^\[(?<level>INFO|WARN|ERROR|DEBUG)\]\s*(?<msg>.*)$/i

export function structuredLog(
  lines: ReadonlyArray<LogLine>,
  block: string,
): ReadonlyArray<StructuredLogEntry> {
  const entries: { timestamp: string; level: string; message: string; block_id: string }[] = []
  for (const { text, at } of lines) {
    const timestamp = DateTime.formatIso(at)
    for (const clean of stripAnsi(text).split("\n")) {
      if (!clean.trim()) continue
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

export function logFileName(block: string, format: LogFormat, now: Date): string {
  const when = now.toISOString().replace(/[:.]/g, "-")
  return `runbook-${block}-${when}.${format === "raw" ? "log" : "json"}`
}

const TYPES: Record<LogFormat, string> = {
  raw: "text/plain;charset=utf-8",
  json: "application/json;charset=utf-8",
}

export function download(text: string, name: string, format: LogFormat): void {
  downloadBlob(new Blob([text], { type: TYPES[format] }), name)
}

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
