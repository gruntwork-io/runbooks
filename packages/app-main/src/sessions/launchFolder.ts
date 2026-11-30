/**
 * The folder a launch of the app came from, as the session it opens records
 * it (`LaunchRunbook.launchedFrom`), so that `runbooks` run there again with
 * no runbook resumes it: today's app's `launchDirContext`
 * (electron/main/launch-dir.ts).
 *
 * A folder the desktop starts the app in says nothing of where the person
 * was working, so it is none: the file system's root, where macOS starts an
 * app opened from the dock; the home folder, where Linux desktops start
 * one; and the app's own folder, where a Windows shortcut starts it. A
 * launch from none resumes the most recent session of all.
 */
import os from "node:os"
import path from "node:path"
import { LIMITS } from "@runbooks/core/protocol"

/** The folders the desktop starts the app in. */
export interface DesktopFolders {
  readonly home: string
  /** The folder of the app's executable. */
  readonly appFolder: string
}

/** This machine's: the person's home folder, and the folder of the running app's executable. */
export const desktopFolders = (): DesktopFolders => ({
  home: os.homedir(),
  appFolder: path.dirname(process.execPath),
})

/**
 * The folder `startedIn` names for the sessions, or none: when it is not
 * known (`startedIn` undefined, as when the folder was deleted), not
 * absolute, one the desktop starts the app in, or longer than the engine
 * takes (`LIMITS.maxLaunchFolderLength`), so the launch still opens.
 */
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
