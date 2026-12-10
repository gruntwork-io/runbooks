import os from "node:os"
import path from "node:path"
import { LIMITS } from "@runbooks/core/protocol"

/** macOS starts a Dock app in /, Linux in home, and a Windows shortcut in the app's folder. */
export interface DesktopFolders {
  readonly home: string
  readonly appFolder: string
}

export const desktopFolders = (): DesktopFolders => ({
  home: os.homedir(),
  appFolder: path.dirname(process.execPath),
})

export function launchFolder(
  startedIn: string | undefined,
  desktop: DesktopFolders,
): string | undefined {
  if (startedIn === undefined || !path.isAbsolute(startedIn)) return undefined
  const folder = path.resolve(startedIn)
  const fromDesktop =
    folder === path.parse(folder).root ||
    folder === path.resolve(desktop.home) ||
    folder === path.resolve(desktop.appFolder)
  return fromDesktop || folder.length > LIMITS.maxLaunchFolderLength ? undefined : folder
}
