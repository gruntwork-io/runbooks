import { handChildren } from "@runbooks/platform-node/layers/ProcessEnvironment"

const SEARCH_LISTS = [
  // A PATH that isn't there leaves the search to the C library, whose default can look in the current folder.
  { name: "PATH", separator: ":", whenNone: "/usr/local/bin:/usr/bin:/bin" },
  { name: "LD_LIBRARY_PATH", separator: /[:;]/, whenNone: undefined },
  { name: "XDG_DATA_DIRS", separator: ":", whenNone: undefined },
  { name: "XDG_CONFIG_DIRS", separator: ":", whenNone: undefined },
]

const SEARCHED_FOLDERS = ["XDG_DATA_HOME", "XDG_CONFIG_HOME"]

/**
 * On Linux, Electron starts xdg-open with `env`, in a folder a runbook's author may be able to write,
 * so `env` keeps only the absolute entries of its search lists. The environment as it was goes to what
 * Runbooks starts, and is returned.
 */
export function splitEnvironment(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const own = platform === "linux" ? { ...env } : env
  handChildren(own)
  if (platform !== "linux") return own
  for (const { name, separator, whenNone } of SEARCH_LISTS) {
    const entries = env[name]?.split(separator)
    const kept = entries?.filter((entry) => entry.startsWith("/")) ?? []
    if (kept.length > 0 && kept.length === entries?.length) continue
    const value = kept.length > 0 ? kept.join(":") : whenNone
    if (value === undefined) delete env[name]
    else env[name] = value
  }
  for (const name of SEARCHED_FOLDERS) if (env[name]?.startsWith("/") === false) delete env[name]
  return own
}
