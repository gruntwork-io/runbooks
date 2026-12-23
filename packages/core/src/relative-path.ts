/** Linux's longest path, in bytes. */
export const PATH_MAX = 4_096

export const pathParts = (written: string): ReadonlyArray<string> => written.split(/[/\\]/)

export const goesUp = (part: string): boolean => /^[. ]*\.\.[. ]*$/.test(part)

export const isAbsoluteAnywhere = (written: string): boolean =>
  /^[/\\]/.test(written) || /^[A-Za-z]:/.test(written)

export const hasUpPart = (written: string): boolean => pathParts(written).some(goesUp)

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

export const RELATIVE_NO_UP_PATTERN = String.raw`^(?![\\/]|[A-Za-z]:)(?![\s\S]*(?:^|[\\/])[. ]*\.\.[. ]*(?:[\\/]|$))`
