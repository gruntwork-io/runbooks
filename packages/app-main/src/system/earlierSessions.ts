import path from "node:path"
import { Effect, Predicate } from "effect"
import type { FolderOpener } from "@runbooks/core/domain/system/folderOpener"
import { errorMessage } from "@runbooks/core/errors/message"
import { markedOneLine } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { LaunchQuestion } from "../launch.ts"
import { EARLIER_LAYOUT_FOLDER, LAYOUT_FOLDER } from "./userData.ts"

/** A packaged app runs from app.asar, but ELECTRON_FORCE_IS_PACKAGED makes isPackaged true for one that runs from none. */
const APP_ARCHIVE = "app.asar"

const SHOWN_RECORD = "earlier-sessions-shown"

const OPEN_FOLDER = 0

interface Options {
  readonly userData: string
  readonly isPackaged: boolean
  readonly appPath: string
  readonly loaded: Effect.Effect<boolean>
  readonly ask: (question: LaunchQuestion) => Promise<number | undefined>
  readonly folderOpener: FolderOpener["Service"]
  readonly log: (line: string) => void
}

type SignIns =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Deleted" }
  | { readonly _tag: "Refused"; readonly level: string; readonly why: "ALink" | "NotAFolder" }
  | { readonly _tag: "Failed"; readonly code: string | undefined }

const codeOf = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && typeof cause.code === "string" ? cause.code : undefined

const inBrackets = (code: string | undefined): string => (code === undefined ? "" : ` (${code})`)

function signInsLine(outcome: SignIns, credentials: string): string | undefined {
  switch (outcome._tag) {
    case "Absent":
      return undefined
    case "Deleted":
      return `Runbooks deleted the sign-in files an earlier version saved in ${credentials}.`
    case "Refused":
      switch (outcome.why) {
        case "ALink":
          return `Runbooks left an earlier version's sign-in files alone: ${outcome.level} is a link.`
        case "NotAFolder":
          return `Runbooks left an earlier version's sign-in files alone: ${outcome.level} is not a folder.`
        default: {
          const unhandled: never = outcome.why
          throw new Error(`No line for a refusal: ${JSON.stringify(unhandled)}.`)
        }
      }
    case "Failed":
      return `Runbooks could not delete the sign-in files an earlier version saved in ${credentials}${inBrackets(outcome.code)}. It tries again at the next start.`
    default: {
      const unhandled: never = outcome
      throw new Error(`No line for ${JSON.stringify(unhandled)}.`)
    }
  }
}

const deleteSignIns = ({ userData, log }: Options) => {
  const earlier = path.join(userData, EARLIER_LAYOUT_FOLDER)
  const sessions = path.join(earlier, "sessions")
  const credentials = path.join(sessions, "credentials")
  const decided = Effect.gen(function* () {
    const fs = yield* FileSystem
    for (const level of [path.resolve(userData), earlier, sessions, credentials]) {
      if (yield* fs.isSymbolicLink(level)) return { _tag: "Refused", level, why: "ALink" } as const
      if (!(yield* fs.stat(level)).isDirectory)
        return { _tag: "Refused", level, why: "NotAFolder" } as const
    }
    yield* fs.rm(credentials, { recursive: true, force: true })
    return { _tag: "Deleted" } as const
  })
  return decided.pipe(
    Effect.catchTag("FileNotFoundError", () => Effect.succeed({ _tag: "Absent" } as const)),
    Effect.catch((error) => Effect.succeed({ _tag: "Failed", code: codeOf(error.cause) } as const)),
    Effect.flatMap((outcome) =>
      Effect.sync(() => {
        const line = signInsLine(outcome, credentials)
        if (line !== undefined) log(line)
      }),
    ),
  )
}

const holdsASession = (folder: string, log: Options["log"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    return yield* fs.readdirWithTypes(folder).pipe(
      Effect.map((entries) => entries.some((entry) => entry.isDirectory)),
      Effect.catch((error) =>
        Effect.sync(() => {
          const code = codeOf(error.cause)
          if (code !== "ENOENT" && code !== "ENOTDIR")
            log(`Runbooks could not read ${folder}${inBrackets(code)}.`)
          return false
        }),
      ),
    )
  })

const whereTheyAre = (folder: string): LaunchQuestion => ({
  type: "info",
  message: "Sessions saved by an earlier version don't open in this one",
  detail: `Their folders are kept, with any repositories cloned into them, in this folder:\n${markedOneLine(folder)}\n\nYou can delete the v0 folder that holds them when you no longer need it.`,
  buttons: ["Open Folder", "Close"],
  defaultId: OPEN_FOLDER,
  cancelId: 1,
  noLink: true,
})

const answerAbout = (folder: string, { ask, log }: Options) =>
  Effect.tryPromise({ try: () => ask(whereTheyAre(folder)), catch: (cause) => cause }).pipe(
    Effect.catch((cause) =>
      Effect.sync(() => {
        log(
          `Runbooks could not say that an earlier version's sessions are in ${folder}: ${errorMessage(cause)}`,
        )
        return undefined
      }),
    ),
  )

const recordShown = (record: string, log: Options["log"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const folder = path.dirname(record)
    yield* fs.mkdir(folder, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fs.writeFile(record, "")),
      Effect.catch((error) =>
        Effect.sync(() =>
          log(
            `Runbooks could not record in ${folder}${inBrackets(codeOf(error.cause))} that it said where an earlier version's sessions are, so it says so again at the next start.`,
          ),
        ),
      ),
    )
  })

// The opener makes a missing folder, and nothing may be written in v0.
const openIfThere = (folder: string, { folderOpener, log }: Options) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const there = yield* fs.stat(folder).pipe(
      Effect.map((stat) => stat.isDirectory),
      Effect.orElseSucceed(() => false),
    )
    if (!there) return log(`Runbooks did not open ${folder}: it is no longer there.`)
    yield* folderOpener
      .open(folder)
      .pipe(Effect.catch((error) => Effect.sync(() => log(error.message))))
  })

const sayOnceWhereTheyAre = (options: Options) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const record = path.join(options.userData, LAYOUT_FOLDER, SHOWN_RECORD)
    if (yield* fs.exists(record)) return
    const folder = path.join(options.userData, EARLIER_LAYOUT_FOLDER, "sessions", "dirs")
    if (!(yield* holdsASession(folder, options.log))) return
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const answer = yield* restore(answerAbout(folder, options))
        if (answer === undefined) return
        yield* recordShown(record, options.log)
        if (answer === OPEN_FOLDER) yield* restore(openIfThere(folder, options))
      }),
    )
  })

export const keepEarlierSessions = (options: Options): Effect.Effect<void, never, FileSystem> =>
  Effect.gen(function* () {
    if (!options.isPackaged || path.basename(options.appPath) !== APP_ARCHIVE) return
    if (!(yield* options.loaded)) return
    yield* deleteSignIns(options)
    yield* sayOnceWhereTheyAre(options)
  })
