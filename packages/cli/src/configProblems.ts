import path from "node:path"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import { issueSpots, type IssueGroup } from "@runbooks/core/document/issueGroups"
import { markedInvisible, markedOneLine } from "@runbooks/core/document/invisible"

export const shownPath = (file: string, cwd: string): string => {
  const relative = path.relative(cwd, file)
  return markedOneLine(
    relative === "" || relative.startsWith("..") || path.isAbsolute(relative) ? file : relative,
  )
}

interface Shown {
  readonly severity: "error" | "warning"
  readonly code: string
  readonly message: string
  readonly expected?: string | undefined
  readonly received?: string | undefined
  readonly suggestion?: string | undefined
}

function shownLines(
  file: string,
  { line, column }: { readonly line: number; readonly column: number },
  { severity, code, message, expected, received, suggestion }: Shown,
  cwd: string,
  times = "",
): string[] {
  const lines = [
    `${shownPath(file, cwd)}:${line}:${column}: ${severity} ${code}: ${message}${times}`,
  ]
  if (expected !== undefined) lines.push(`    expected: ${expected}`)
  if (received !== undefined) lines.push(`    received: ${received}`)
  if (suggestion !== undefined) lines.push(`    did you mean: ${suggestion}`)
  return lines.map(markedInvisible)
}

export function problemLines(problem: ConfigError | ConfigWarning, cwd: string): string[] {
  const { file, span } = problem.location
  const isError = problem._tag === "ConfigError"
  return shownLines(
    file,
    span.start,
    {
      severity: isError ? "error" : "warning",
      code: problem.code,
      message: problem.message,
      expected: isError ? problem.expected : undefined,
      received: isError ? problem.received : undefined,
      suggestion: problem.suggestion,
    },
    cwd,
  )
}

export function groupLines(group: IssueGroup, cwd: string): string[] {
  const [first] = group.places
  const spots = issueSpots(group)
  const here = spots.filter(({ file }) => file === first.file).map(({ line }) => line)
  const elsewhere = spots
    .filter(({ file }) => file !== first.file)
    .map(({ file, line }) => `${shownPath(file, cwd)}:${line}`)
  const places = [`${here.length === 1 ? "line" : "lines"} ${here.join(", ")}`, ...elsewhere]
  const times = group.places.length > 1 ? ` (×${group.count}, ${places.join(", ")})` : ""
  return shownLines(first.file, first.span.start, group, cwd, times)
}
