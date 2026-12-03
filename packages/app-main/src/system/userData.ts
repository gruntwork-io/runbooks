/**
 * The layout of the app's user data folder, `APP_USER_DATA`, which it
 * shares with today's app: today's settings files are there, which a
 * start with no settings file imports (`appEngine`'s `legacySettings`),
 * and today's sessions.
 */

/**
 * The folder, in the user data folder, that holds what this app keeps there
 * of its own: its sessions, clones and plugin copies. Today's app keeps its
 * sessions in `v0`, in a database this app can't read and that refuses
 * this app's, so each app keeps and resumes its own.
 */
export const LAYOUT_FOLDER = "v1"
