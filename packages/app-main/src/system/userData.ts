/**
 * Where today's app keeps its data, which the rebuilt app's first start
 * imports settings from (`appEngine`'s `legacySettings`), and the folder
 * the rebuilt app keeps its own data in.
 */
import path from "node:path"

/** Today's app's folder in the OS's app data folder. */
export const TODAYS_APP_FOLDER = "runbooks"

/**
 * The folder, in the user data folder, that holds what this app keeps there
 * of its own: its sessions, clones and plugin copies. Today's app keeps its
 * sessions in `v0`, in a database this app can't read and that refuses
 * this app's, so a user data folder both apps use holds each one's apart.
 */
export const LAYOUT_FOLDER = "v1"

/**
 * Today's app's user data folder: `--user-data-dir`'s when the launch
 * gives one (`userData` is then that folder), as today's app takes it too,
 * else `runbooks` in the OS's app data folder (`appData`).
 */
export const todaysUserDataFolder = ({
  userDataDirGiven,
  userData,
  appData,
}: {
  readonly userDataDirGiven: boolean
  readonly userData: string
  readonly appData: string
}): string => (userDataDirGiven ? userData : path.join(appData, TODAYS_APP_FOLDER))
