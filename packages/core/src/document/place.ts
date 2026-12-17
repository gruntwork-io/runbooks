import type { Location } from "./configError.ts"
import { markedOneLine } from "./invisible.ts"

export function fileIn(file: string, runbook: string): string {
  const folder = runbook.slice(0, Math.max(runbook.lastIndexOf("/"), runbook.lastIndexOf("\\")) + 1)
  return markedOneLine(file.startsWith(folder) ? file.slice(folder.length) : file)
}

export function place({ file, span }: Location, runbook: string): string {
  const line = span.start.line
  return file === runbook ? `Line ${line}` : `${fileIn(file, runbook)}, line ${line}`
}

export function blockErrorLine(
  tag: string,
  error: { readonly location: Location; readonly message: string },
  runbook: string,
): string {
  return `[${tag}] ${place(error.location, runbook)}: ${error.message}`
}
