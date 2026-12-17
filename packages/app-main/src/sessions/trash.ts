import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Trash, TrashError } from "@runbooks/core/services/Trash"

export const TEST_TRASH = "RUNBOOKS_TEST_TRASH_DIR"

export const testTrashFolderOn = (
  packaged: boolean,
  environment: Readonly<Record<string, string>>,
): string | undefined => (packaged ? undefined : environment[TEST_TRASH] || undefined)

const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT"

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
