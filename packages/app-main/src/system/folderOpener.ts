import fs from "node:fs/promises"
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

/** The call is a step after the look, so a look that ends after the limit shows nothing. */
const showing = (showItem: (file: string) => void, file: string) =>
  Effect.gen(function* () {
    const found = yield* Effect.tryPromise({
      try: () => fs.stat(file),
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
    yield* Effect.try({
      try: () => showItem(file),
      catch: (cause) => notShown(errorMessage(cause)),
    })
  })

/** A session's folder is made when its first block runs, so a new session has none: it is made here, as that run would. Electron's shell.openPath answers an empty string when it opened the folder, else why not. */
export const shellFolderOpener = (
  openPath: (folder: string) => Promise<string>,
  showItem: (file: string) => void,
): FolderOpener["Service"] =>
  FolderOpener.of({
    showFile: (file) => showing(showItem, file),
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
          orElse: () => Effect.fail(notOpened(folder, "the file manager did not answer in time")),
        }),
        Effect.flatMap((why) => (why === "" ? Effect.void : Effect.fail(notOpened(folder, why)))),
      ),
  })
