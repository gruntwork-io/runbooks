export const pathDelimiter = (platform: NodeJS.Platform): string =>
  platform === "win32" ? ";" : ":"

export const isPathName = (name: string, platform: NodeJS.Platform) =>
  platform === "win32" ? name.toUpperCase() === "PATH" : name === "PATH"

export const absoluteEntry = (listed: string, platform: NodeJS.Platform): string | undefined => {
  if (platform !== "win32") return listed.startsWith("/") ? listed : undefined
  const entry = listed.replace(/^"(.*)"$/, "$1")
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(entry) ? entry : undefined
}
