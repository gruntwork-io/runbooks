import { win32 } from "node:path"
import { absoluteEntry } from "@runbooks/core/domain/git/pathEntries"

type Env = Readonly<Record<string, string | undefined>>

const variable = (env: Env, name: string): string | undefined => {
  const key = Object.keys(env)
    .sort()
    .find((each) => each.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

const folded = (file: string): string => win32.normalize(file).toLowerCase()

const isWsls = (file: string, env: Env): boolean => {
  const windows = variable(env, "SYSTEMROOT") || "C:\\Windows"
  const appData = variable(env, "LOCALAPPDATA")
  const places = [
    ...["System32", "Sysnative", "SysWOW64"].map((folder) =>
      win32.join(windows, folder, "bash.exe"),
    ),
    ...(appData ? [win32.join(appData, "Microsoft", "WindowsApps", "bash.exe")] : []),
  ]
  return places.map(folded).includes(folded(file))
}

export const wslBash = (env: Env, isThere: (file: string) => boolean): string | undefined => {
  for (const listed of (variable(env, "PATH") ?? "").split(win32.delimiter)) {
    const entry = absoluteEntry(listed, "win32")
    if (entry === undefined) continue
    const first = ["bash.com", "bash.exe"]
      .map((name) => win32.join(entry, name))
      .find((file) => isThere(file))
    if (first !== undefined) return isWsls(first, env) ? first : undefined
  }
  return undefined
}
