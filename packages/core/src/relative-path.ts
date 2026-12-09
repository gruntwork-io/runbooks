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
export const goesUp = (part: string): boolean => /^[. ]*\.\.[. ]*$/.test(part)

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
 * The label a window shows for `path`, absolute, in `root`, as
 * `session/<label>`: the rest of `path` after `root` and its separators,
 * never empty. A label, not a guard: it compares text and resolves
 * nothing, so it gives none where text alone can't place the path:
 * - an empty root or path, or `root` itself, which has no label;
 * - a `.` part, or a part that goes up as Windows reads one (`goesUp`:
 *   `..`, `...` or `.. `), under any root, as each rule here is one rule
 *   on every system: macOS and Linux read `...` as a name, and the window
 *   shows its whole path;
 * - under a root that uses `/`, where `\` is part of a name, a `\` in the
 *   path. A `\` that ends such a root is the end of its last folder's
 *   name, not a separator.
 * Whether a path is inside a root is `resolvePaths`'s to decide
 * (engine/roots.ts).
 */
export const labelInside = (root: string, path: string): string | undefined => {
  if (root === "" || path === "") return undefined
  const slashes = root.includes("/")
  if (slashes && path.includes("\\")) return undefined
  if (pathParts(path).some((part) => part === "." || goesUp(part))) return undefined
  const trimmed = root.replace(slashes ? /\/+$/ : /[/\\]+$/, "")
  if (!path.startsWith(trimmed)) return undefined
  const rest = path.slice(trimmed.length)
  if (!/^[/\\]/.test(rest)) return undefined
  return rest.replace(/^[/\\]+/, "") || undefined
}

/**
 * The pattern of a path neither absolute anywhere nor with a part that goes
 * up, for a form field's `regex` validation (compiled with no flags):
 * matches exactly when `!isAbsoluteAnywhere(p) && !hasUpPart(p)`.
 */
export const RELATIVE_NO_UP_PATTERN = String.raw`^(?![\\/]|[A-Za-z]:)(?![\s\S]*(?:^|[\\/])[. ]*\.\.[. ]*(?:[\\/]|$))`
