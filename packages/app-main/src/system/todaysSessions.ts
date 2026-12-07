/**
 * What the app does with the sessions today's app (0.35 and earlier) saved.
 * Today's app keeps them in `v0` in the user data folder: a database, a
 * folder of files for each session, and the sign-in folders of each. This
 * app reads none of it (its sessions are in `v1`, `LAYOUT_FOLDER`), so a
 * packaged app removes `v0` on its launch, and the person's saved sessions
 * don't carry over. An app that is not packaged never does: developers and
 * agents run it on machines whose `v0` belongs to the release they still use.
 *
 * Packaged is Electron's `app.isPackaged` and the app running from the
 * `app.asar` electron-builder packs it into. `isPackaged` alone is not
 * enough: Electron answers it true for an app started from a file when
 * ELECTRON_FORCE_IS_PACKAGED is set, and such an app, started from a
 * folder, has no `app.asar`.
 *
 * Main runs it once the engine has started, which has read the settings file
 * and imported today's settings, and once the window's first load has
 * settled, off the path the launch waits on: a folder of sessions can hold
 * thousands of files, and removing them holds up the other async file reads
 * of main for as long as it takes (seconds, for 50,000 files). A launch
 * after one that removed it finds nothing there.
 */
import path from "node:path"
import { Effect, Predicate } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { TODAYS_LAYOUT_FOLDER } from "./userData.ts"

/** Why `v0` was left alone. */
export type TodaysSessionsRefusal =
  /** The user data folder is a link, and what it leads to is the person's to say. */
  | "UserDataIsALink"
  /** `v0` is a link to the user data folder itself. */
  | "LeadsToUserData"
  /** `v0` is not a folder, so it isn't the folder today's app made. */
  | "NotAFolder"

/** What a launch did with `v0`. */
export type TodaysSessionsOutcome =
  /** Electron says the app isn't packaged, or it doesn't run from an `app.asar`. */
  | { readonly _tag: "NotPackaged" }
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Removed"; readonly folder: string }
  | {
      readonly _tag: "Refused"
      readonly folder: string
      readonly why: TodaysSessionsRefusal
    }
  /** The OS refused, and `code` is its error code, none when it gave none. */
  | { readonly _tag: "Failed"; readonly folder: string; readonly code: string | undefined }

/**
 * The line a launch logs for `outcome`, none when it did nothing worth a
 * line. It holds the path of `v0` and, for a failure, the OS's error code:
 * never a name from inside it, which a session's folder may hold secrets in.
 */
function lineOf(outcome: TodaysSessionsOutcome, userData: string): string | undefined {
  switch (outcome._tag) {
    case "NotPackaged":
    case "Absent":
      return undefined
    case "Removed":
      return `Runbooks removed ${outcome.folder}, where the version before kept its saved sessions. This version doesn't read them.`
    case "Refused":
      switch (outcome.why) {
        case "UserDataIsALink":
          return `Runbooks left ${outcome.folder} alone: its user data folder ${userData} is a link.`
        case "LeadsToUserData":
          return `Runbooks left ${outcome.folder} alone: it leads to the user data folder ${userData}.`
        case "NotAFolder":
          return `Runbooks left ${outcome.folder} alone: it is not a folder.`
        default: {
          const unhandled: never = outcome.why
          throw new Error(`No line for a refusal to remove v0: ${JSON.stringify(unhandled)}.`)
        }
      }
    case "Failed":
      return `Runbooks could not remove ${outcome.folder}${outcome.code === undefined ? "" : ` (${outcome.code})`}, where the version before kept its saved sessions. It tries again at the next start.`
    default: {
      const unhandled: never = outcome
      throw new Error(`No line for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The archive electron-builder packs a packaged app's code into, which `app.getAppPath()` names. */
const APP_ARCHIVE = "app.asar"

/** The error code of what the OS refused with, such as `EACCES`. */
const codeOf = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : undefined

/**
 * Removes `v0` from the user data folder `userData` when `isPackaged` and
 * `appPath`, the folder or archive the app's code runs from (Electron's
 * `app.getAppPath()`), is an `app.asar`, and logs once what it did, `log`
 * being given the line. It removes the entry
 * named `v0` directly in `userData`, no sibling that only starts with it,
 * and never what a link in it leads to: a `v0` that is a link loses the
 * link only. It leaves a `v0` that leads to `userData` itself, and every
 * `v0` when `userData` is a link, since where that leads is not Runbooks'
 * to judge. It never fails: an error is its outcome, and the launch goes on.
 */
export const removeTodaysSessions = (options: {
  readonly userData: string
  readonly isPackaged: boolean
  readonly appPath: string
  /** Done once the window's first load has settled, finished or failed. A load that never does leaves v0 for the next start. */
  readonly loaded: Effect.Effect<void>
  readonly log: (line: string) => void
}): Effect.Effect<TodaysSessionsOutcome, never, FileSystem> => {
  const { userData, isPackaged, appPath, loaded, log } = options
  const folder = path.join(userData, TODAYS_LAYOUT_FOLDER)
  const decided = Effect.gen(function* () {
    if (!isPackaged || path.basename(appPath) !== APP_ARCHIVE)
      return { _tag: "NotPackaged" } as const
    yield* loaded
    const fs = yield* FileSystem
    const refused = (why: TodaysSessionsRefusal) => ({ _tag: "Refused", folder, why }) as const
    // Nothing is there when the user data folder is not either.
    if (yield* fs.isSymbolicLink(userData)) return refused("UserDataIsALink")
    if (yield* fs.isSymbolicLink(folder)) {
      // Only the link goes, unless it leads to the user data folder itself.
      const target = yield* fs.realpath(folder).pipe(Effect.option)
      const data = yield* fs.realpath(userData)
      if (target._tag === "Some" && target.value === data) return refused("LeadsToUserData")
    } else if (!(yield* fs.stat(folder)).isDirectory) {
      return refused("NotAFolder")
    }
    yield* fs.rm(folder, { recursive: true, force: true })
    return { _tag: "Removed", folder } as const
  })
  return decided.pipe(
    Effect.catchTag("FileNotFoundError", () => Effect.succeed({ _tag: "Absent" } as const)),
    Effect.catch((error) =>
      Effect.succeed({ _tag: "Failed", folder, code: codeOf(error.cause) } as const),
    ),
    Effect.tap((outcome) =>
      Effect.sync(() => {
        const line = lineOf(outcome, userData)
        if (line !== undefined) log(line)
      }),
    ),
  )
}
