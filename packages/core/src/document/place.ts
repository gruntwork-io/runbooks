/**
 * Where a problem is in a runbook, as the window says it: its line, and
 * its file when that is not the runbook, from the runbook's folder. A
 * file's name is the runbook's own text (an Inputs block's `path`), so its
 * invisible characters, tabs and line breaks are marked: the name is a
 * string a tooltip or the copied issues hold too, where no mark can be
 * drawn. `runbooks test` says a configuration error in the same words.
 */
import type { Location } from "./configError.ts"
import { markedOneLine } from "./invisible.ts"

export function place({ file, span }: Location, runbook: string): string {
  const line = span.start.line
  if (file === runbook) return `Line ${line}`
  const folder = runbook.slice(0, Math.max(runbook.lastIndexOf("/"), runbook.lastIndexOf("\\")) + 1)
  return `${markedOneLine(file.startsWith(folder) ? file.slice(folder.length) : file)}, line ${line}`
}

/** A misconfigured block's error as the window lists it: the block's tag, the error's place, then its message. */
export function blockErrorLine(
  tag: string,
  error: { readonly location: Location; readonly message: string },
  runbook: string,
): string {
  return `[${tag}] ${place(error.location, runbook)}: ${error.message}`
}
