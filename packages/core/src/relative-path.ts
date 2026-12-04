/**
 * A relative path a runbook writes (a folder, a file a template renders, a
 * manifest entry) is read here by one rule, the same on every system, so a
 * runbook that stays in its folder on macOS does on Windows too: either
 * separator, a drive letter, and the parts Windows reads as `..`.
 *
 * It imports nothing, so a block's definition can use it (a block.ts loads
 * no Node built-in).
 */

/** The parts of a path as written, split at either separator. */
export const pathParts = (written: string): ReadonlyArray<string> => written.split(/[/\\]/)

/**
 * Whether a part goes up a folder: `..`, or two dots with only dots and
 * spaces around them, as `.. ` or `...`, which Windows reads as `..` since
 * it drops a part's trailing dots and spaces.
 */
const goesUp = (part: string): boolean => /^[. ]*\.\.[. ]*$/.test(part)

/**
 * Whether `written` is absolute on some system: a leading `/` or `\`
 * (a UNC path too), or a drive letter such as `C:`, with or without a
 * separator after it.
 */
export const isAbsoluteAnywhere = (written: string): boolean =>
  /^[/\\]/.test(written) || /^[A-Za-z]:/.test(written)

/** Whether any part of `written` goes up a folder (see goesUp). */
export const hasUpPart = (written: string): boolean => pathParts(written).some(goesUp)

/**
 * Whether `written` stays inside the folder it is relative to: not
 * absolute anywhere, and never above that folder, part by part. A part that
 * goes up and comes back (`envs/../envs`) stays.
 */
export const staysInside = (written: string): boolean => {
  if (isAbsoluteAnywhere(written)) return false
  let depth = 0
  for (const part of pathParts(written)) {
    if (goesUp(part)) depth -= 1
    else if (part !== "" && part !== ".") depth += 1
    if (depth < 0) return false
  }
  return true
}

/**
 * Where `path`, absolute, is inside `root`: the rest of it after `root` and
 * a separator, or `""` for `root` itself. Undefined when `path` doesn't
 * start with `root` so, as a path the engine resolved inside a root
 * (`TaskInput.paths`) always does.
 */
export const insideRoot = (root: string, path: string): string | undefined => {
  const trimmed = root.replace(/[/\\]+$/, "")
  if (path === trimmed) return ""
  if (!path.startsWith(trimmed)) return undefined
  const rest = path.slice(trimmed.length)
  return /^[/\\]/.test(rest) ? rest.replace(/^[/\\]+/, "") : undefined
}

/**
 * The pattern of a path neither absolute anywhere nor with a part that goes
 * up, for a form field's `regex` validation (compiled with no flags):
 * matches exactly when `!isAbsoluteAnywhere(p) && !hasUpPart(p)`.
 */
export const RELATIVE_NO_UP_PATTERN = String.raw`^(?![\\/]|[A-Za-z]:)(?![\s\S]*(?:^|[\\/])[. ]*\.\.[. ]*(?:[\\/]|$))`
