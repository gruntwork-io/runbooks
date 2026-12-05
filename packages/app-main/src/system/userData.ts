/**
 * The layout of the app's user data folder, `APP_USER_DATA`, which it
 * shares with today's app: today's settings files are there, which a
 * start with no settings file imports (`appEngine`'s `legacySettings`),
 * and today's sessions.
 */

/**
 * The folder, in the user data folder, that holds what this app keeps there
 * of its own: its sessions, clones and plugin copies. Today's app keeps its
 * sessions in `v0`, in a database this app can't read (its schema is
 * today's version 1), so this app keeps its own here and leaves today's
 * file as it is.
 */
export const LAYOUT_FOLDER = "v1"
