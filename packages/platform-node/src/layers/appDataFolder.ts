import { userInfo } from "node:os"
import path from "node:path"

/** Electron's app.getPath("appData") on `platform`, for a person whose home is `home`. */
export function appDataFolder(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  if (platform === "darwin") return path.join(home, "Library", "Application Support")
  if (platform === "win32") return env.APPDATA ?? path.join(home, "AppData", "Roaming")
  const config = env.XDG_CONFIG_HOME
  return config !== undefined && path.isAbsolute(config)
    ? config
    : path.join(home || userInfo().homedir, ".config")
}
