/**
 * Where today's app keeps its data, which the rebuilt app's first start
 * imports settings from (`appEngine`'s `legacySettings`).
 */
import path from "node:path"

/** Today's app's folder in the OS's app data folder. */
export const TODAYS_APP_FOLDER = "runbooks"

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
