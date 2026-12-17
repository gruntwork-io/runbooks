import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { Effect, Layer, Option } from "effect"
import { FileReadError, FileWriteError } from "@runbooks/core/errors"
import type { FileHead } from "@runbooks/core/services/FileSystem"
import { MAX_SETTINGS_BYTES, SettingsFile } from "@runbooks/core/services/SettingsFile"
import { readUpTo } from "./NodeFileSystem.ts"

const OWNER_ONLY_FILE = 0o600
const OWNER_ONLY_FOLDER = 0o700

const codeIs = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code

const isMissing = (error: unknown): boolean => codeIs(error, "ENOENT")

async function readHead(file: string): Promise<Option.Option<FileHead>> {
  try {
    return Option.some(await readUpTo(file, MAX_SETTINGS_BYTES))
  } catch (error) {
    if (isMissing(error)) return Option.none()
    throw error
  }
}

async function replaceWith(target: string, fill: (temporary: string) => Promise<void>) {
  await fs.mkdir(path.dirname(target), { recursive: true, mode: OWNER_ONLY_FOLDER })
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    await fill(temporary)
    await fs.rename(temporary, target)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export const nodeSettingsFile = (dataFolder: string): Layer.Layer<SettingsFile> => {
  const file = path.join(dataFolder, "settings.json")
  const aside = path.join(dataFolder, "settings.unreadable.json")
  const importedMark = path.join(dataFolder, "settings.imported")
  return Layer.succeed(
    SettingsFile,
    SettingsFile.of({
      path: file,
      read: Effect.tryPromise({
        try: () => readHead(file),
        catch: (cause) => new FileReadError({ path: file, cause }),
      }),
      replace: (text) =>
        Effect.tryPromise({
          try: () =>
            replaceWith(file, async (temporary) => {
              // wx (O_EXCL) creates the file with this mode, and fails rather than follow a link.
              const handle = await fs.open(temporary, "wx", OWNER_ONLY_FILE)
              try {
                await handle.writeFile(text, "utf8")
                await handle.sync()
              } finally {
                await handle.close()
              }
            }),
          catch: (cause) => new FileWriteError({ path: file, cause }),
        }),
      keepAside: Effect.tryPromise({
        try: async () => {
          await replaceWith(aside, async (temporary) => {
            await fs.copyFile(file, temporary, constants.COPYFILE_EXCL)
            await fs.chmod(temporary, OWNER_ONLY_FILE)
          })
          return aside
        },
        catch: (cause) => new FileWriteError({ path: aside, cause }),
      }),
      imported: Effect.tryPromise({
        try: () =>
          fs.lstat(importedMark).then(
            () => true,
            (error: unknown) => {
              if (isMissing(error)) return false
              throw error
            },
          ),
        catch: (cause) => new FileReadError({ path: importedMark, cause }),
      }),
      markImported: Effect.tryPromise({
        try: async () => {
          await fs.mkdir(dataFolder, { recursive: true, mode: OWNER_ONLY_FOLDER })
          try {
            await (await fs.open(importedMark, "wx", OWNER_ONLY_FILE)).close()
          } catch (error) {
            if (!codeIs(error, "EEXIST")) throw error
          }
        },
        catch: (cause) => new FileWriteError({ path: importedMark, cause }),
      }),
    }),
  )
}
