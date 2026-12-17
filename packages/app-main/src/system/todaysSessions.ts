import path from "node:path"
import { Effect, Predicate } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { TODAYS_LAYOUT_FOLDER } from "./userData.ts"

export type TodaysSessionsRefusal = "UserDataIsALink" | "LeadsToUserData" | "NotAFolder"

export type TodaysSessionsOutcome =
  | { readonly _tag: "NotPackaged" }
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Removed"; readonly folder: string }
  | {
      readonly _tag: "Refused"
      readonly folder: string
      readonly why: TodaysSessionsRefusal
    }
  | { readonly _tag: "Failed"; readonly folder: string; readonly code: string | undefined }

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

/** A packaged app runs from app.asar, but ELECTRON_FORCE_IS_PACKAGED makes isPackaged true for one that runs from none. */
const APP_ARCHIVE = "app.asar"

const codeOf = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : undefined

export const removeTodaysSessions = (options: {
  readonly userData: string
  readonly isPackaged: boolean
  readonly appPath: string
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
    if (yield* fs.isSymbolicLink(userData)) return refused("UserDataIsALink")
    if (yield* fs.isSymbolicLink(folder)) {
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
