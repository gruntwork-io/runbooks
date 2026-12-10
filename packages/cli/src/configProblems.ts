import path from "node:path"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import { markedInvisible, markedOneLine } from "@runbooks/core/document/invisible"

/**
 * Each character a reader doesn't see in the path, a tab and a line break too,
 * is written as its code point.
 */
export const shownPath = (file: string, cwd: string): string => {
  const relative = path.relative(cwd, file)
  return markedOneLine(
    relative === "" || relative.startsWith("..") || path.isAbsolute(relative) ? file : relative,
  )
}

/** Each line writes the hidden characters of the runbook's words as code points. */
export function problemLines(problem: ConfigError | ConfigWarning, cwd: string): string[] {
  const { file, span } = problem.location
  const severity = problem._tag === "ConfigError" ? "error" : "warning"
  const lines = [
    `${shownPath(file, cwd)}:${span.start.line}:${span.start.column}: ${severity} ${problem.code}: ${problem.message}`,
  ]
  if (problem._tag === "ConfigError") {
    if (problem.expected !== undefined) lines.push(`    expected: ${problem.expected}`)
    if (problem.received !== undefined) lines.push(`    received: ${problem.received}`)
  }
  if (problem.suggestion !== undefined) lines.push(`    did you mean: ${problem.suggestion}`)
  return lines.map(markedInvisible)
}
