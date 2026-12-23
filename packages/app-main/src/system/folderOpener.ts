import fs from "node:fs/promises"
import path from "node:path"
import { Duration, Effect } from "effect"
import { FolderOpener } from "@runbooks/core/domain/system/folderOpener"
import { OpenFolderError, RunbookFileGone } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { markedOneLine } from "@runbooks/core/protocol"

const OPEN_TIME_LIMIT = Duration.seconds(10)

const notOpened = (folder: string, why: string) =>
  new OpenFolderError({
    message: `Runbooks could not open ${markedOneLine(folder)}: ${markedOneLine(why)}`,
  })

const notShown = (why: string) =>
  new OpenFolderError({
    message: `Runbooks could not open the runbook's folder: ${markedOneLine(why)}`,
  })

const GONE: ReadonlySet<unknown> = new Set(["ENOENT", "ENOTDIR"])

const FILE_MANAGER_SILENT = "the file manager did not answer in time"

/** The call is a step after the look, so a look that ends after the limit shows nothing. */
const showing = (
  openPath: (folder: string) => Promise<string>,
  showItem: (file: string) => void,
  platform: NodeJS.Platform,
  file: string,
) =>
  Effect.gen(function* () {
    const { found, linked } = yield* Effect.tryPromise({
      try: async () => ({
        found: await fs.stat(file),
        linked: platform === "linux" && (await fs.lstat(file)).isSymbolicLink(),
      }),
      catch: (cause) => {
        const { code } = cause as NodeJS.ErrnoException
        return GONE.has(code)
          ? new RunbookFileGone({ path: file })
          : notShown(code ?? errorMessage(cause))
      },
    }).pipe(
      Effect.timeoutOrElse({
        duration: OPEN_TIME_LIMIT,
        orElse: () => Effect.fail(notShown("the disk did not answer in time")),
      }),
    )
    if (!found.isFile()) return yield* new RunbookFileGone({ path: file })
    if (!linked)
      return yield* Effect.try({
        try: () => showItem(file),
        catch: (cause) => notShown(errorMessage(cause)),
      })
    // showItem would show the target's folder, and the runbook's scripts are in the link's.
    const why = yield* Effect.tryPromise({
      try: () => openPath(path.dirname(file)),
      catch: (cause) => notShown(errorMessage(cause)),
    }).pipe(
      Effect.timeoutOrElse({
        duration: OPEN_TIME_LIMIT,
        orElse: () => Effect.fail(notShown(FILE_MANAGER_SILENT)),
      }),
    )
    if (why !== "") return yield* notShown(why)
  })

/** A session's folder is made when its first block runs, so a new session has none: it is made here, as that run would. Electron's shell.openPath answers an empty string when it opened the folder, else why not. */
export const shellFolderOpener = (
  openPath: (folder: string) => Promise<string>,
  showItem: (file: string) => void,
  platform: NodeJS.Platform = process.platform,
): FolderOpener["Service"] =>
  FolderOpener.of({
    showFile: (file) => showing(openPath, showItem, platform, file),
    open: (folder) =>
      Effect.tryPromise({
        try: async () => {
          await fs.mkdir(folder, { recursive: true })
          return await openPath(folder)
        },
        catch: (cause) => notOpened(folder, errorMessage(cause)),
      }).pipe(
        Effect.timeoutOrElse({
          duration: OPEN_TIME_LIMIT,
          orElse: () => Effect.fail(notOpened(folder, FILE_MANAGER_SILENT)),
        }),
        Effect.flatMap((why) => (why === "" ? Effect.void : Effect.fail(notOpened(folder, why)))),
      ),
  })
