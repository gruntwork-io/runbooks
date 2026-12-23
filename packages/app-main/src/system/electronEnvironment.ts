const SEARCH_LISTS = [
  // A PATH that isn't there leaves the search to the C library, whose default can look in the current folder.
  { name: "PATH", separator: ":", whenNone: "/usr/local/bin:/usr/bin:/bin" },
  { name: "LD_LIBRARY_PATH", separator: /[:;]/, whenNone: undefined },
  { name: "XDG_DATA_DIRS", separator: ":", whenNone: undefined },
  { name: "XDG_CONFIG_DIRS", separator: ":", whenNone: undefined },
]

/**
 * On Linux, Electron starts xdg-open with `env`, in a folder a runbook's author may be able to write,
 * so `env` keeps only the absolute entries of its search lists. Returns the environment as it was.
 */
export function splitEnvironment(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (platform !== "linux") return env
  const own = { ...env }
  for (const { name, separator, whenNone } of SEARCH_LISTS) {
    const entries = env[name]?.split(separator)
    const kept = entries?.filter((entry) => entry.startsWith("/")) ?? []
    if (kept.length > 0 && kept.length === entries?.length) continue
    const value = kept.length > 0 ? kept.join(":") : whenNone
    if (value === undefined) delete env[name]
    else env[name] = value
  }
  return own
}
