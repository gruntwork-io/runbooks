/**
 * The layout of the app's user data folder, `APP_USER_DATA`, which it
 * shares with 0.35: 0.35's settings files are there, which a start with no
 * settings file imports (`appEngine`'s `legacySettings`), and 0.35's
 * sessions.
 */

/**
 * The folder, in the user data folder, that holds what this app keeps there
 * of its own: its sessions, clones and plugin copies. 0.35 keeps its
 * sessions in `v0`, in a database this app can't read (its schema is
 * 0.35's version 1), so this app keeps its own here, and a packaged app
 * removes 0.35's folder on its launch (`removeTodaysSessions`).
 */
export const LAYOUT_FOLDER = "v1"

/** The folder, in the user data folder, that 0.35 and earlier keep their saved sessions in. */
export const TODAYS_LAYOUT_FOLDER = "v0"
