/** Linux's longest path, in bytes. */
export const PATH_MAX = 4_096

export const pathParts = (written: string): ReadonlyArray<string> => written.split(/[/\\]/)

export const goesUp = (part: string): boolean => /^[. ]*\.\.[. ]*$/.test(part)

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i

export const windowsNameProblem = (part: string): string | undefined => {
  if (part === "" || part === "." || part === "..") return undefined
  if (part.includes(":")) return "has a colon"
  if (part.endsWith(".")) return "ends in a dot"
  if (part.endsWith(" ")) return "ends in a space"
  return WINDOWS_DEVICE.test(part) ? "is the name of a device on Windows" : undefined
}

export const isAbsoluteAnywhere = (written: string): boolean =>
  /^[/\\]/.test(written) || /^[A-Za-z]:/.test(written)

export const hasUpPart = (written: string): boolean => pathParts(written).some(goesUp)

const goesAbove = (parts: ReadonlyArray<string>): boolean => {
  let depth = 0
  return parts.some((part) => {
    if (goesUp(part)) depth -= 1
    else if (part !== "" && part !== ".") depth += 1
    return depth < 0
  })
}

export const staysInside = (written: string): boolean => {
  const [onWindows, elsewhere] = [pathParts(written), written.split("/")]
  return !isAbsoluteAnywhere(written) && !goesAbove(onWindows) && !goesAbove(elsewhere)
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
