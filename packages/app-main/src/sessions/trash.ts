/**
 * The system's trash, where the engine moves a session's folder when the
 * person deletes the session or retention drops it (`Trash`): Electron's
 * `shell.trashItem`, as today's app (electron/main/session-storage.ts).
 *
 * Unpackaged, with RUNBOOKS_TEST_TRASH_DIR naming a folder, it moves each
 * folder into that one instead, keeping its name, so an e2e run leaves
 * nothing in the person's trash and runs where the system has none
 * (`testTrashFolderOn`). A packaged app never does, whatever its
 * environment says.
 */
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Trash, TrashError } from "@runbooks/core/services/Trash"

/** The variable that names a folder to stand in for the trash in an app that is not packaged. */
export const TEST_TRASH = "RUNBOOKS_TEST_TRASH_DIR"

/** The folder that stands in for the trash: only unpackaged, with RUNBOOKS_TEST_TRASH_DIR set. */
export const testTrashFolderOn = (
  packaged: boolean,
  environment: Readonly<Record<string, string>>,
): string | undefined => (packaged ? undefined : environment[TEST_TRASH] || undefined)

const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT"

/**
 * The trash over `trashItem` (Electron's `shell.trashItem`), or over
 * `testFolder` when there is one. A folder that is not there is nothing to
 * move: a session may have written no file.
 */
export const appTrash = (
  trashItem: (path: string) => Promise<void>,
  testFolder: string | undefined,
): Layer.Layer<Trash> =>
  Layer.succeed(
    Trash,
    Trash.of({
      move: (folder) =>
        Effect.tryPromise({
          try: async () => {
            try {
              await fs.lstat(folder)
            } catch (error) {
              if (missing(error)) return
              throw error
            }
            await (testFolder === undefined
              ? trashItem(folder)
              : fs.rename(folder, path.join(testFolder, path.basename(folder))))
          },
          catch: (cause) => new TrashError({ path: folder, cause }),
        }),
    }),
  )
