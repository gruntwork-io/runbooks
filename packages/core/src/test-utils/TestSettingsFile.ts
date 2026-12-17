import { Effect, Layer, Option } from "effect"
import type { SettingsChange } from "../engine/protocol.ts"
import { SETTINGS_VERSION, SettingsStore } from "../engine/settings.ts"
import { FileReadError, FileWriteError } from "../errors/index.ts"
import { MAX_SETTINGS_BYTES, SettingsFile } from "../services/SettingsFile.ts"

export const SETTINGS_PATH = "/data/settings.json"
const ASIDE_PATH = "/data/settings.unreadable.json"
const IMPORTED_PATH = "/data/settings.imported"

export interface MemorySettingsFile {
  readonly layer: Layer.Layer<SettingsFile>
  readonly text: () => string | undefined
  readonly aside: () => string | undefined
  readonly replaced: ReadonlyArray<string>
  readonly remove: () => void
}

export interface Failures {
  readonly read?: boolean
  readonly replace?: boolean
  readonly keepAside?: boolean
  readonly imported?: boolean
  readonly markImported?: boolean
}

export function memorySettingsFile(
  initial?: string,
  fail: Failures = {},
  { writesPause = false }: { readonly writesPause?: boolean } = {},
): MemorySettingsFile {
  let text = initial
  let aside: string | undefined
  let imported = false
  const replaced: string[] = []
  const diskError = new Error("disk error")
  return {
    layer: Layer.succeed(
      SettingsFile,
      SettingsFile.of({
        path: SETTINGS_PATH,
        read: Effect.suspend(() => {
          if (fail.read === true)
            return Effect.fail(new FileReadError({ path: SETTINGS_PATH, cause: diskError }))
          if (text === undefined) return Effect.succeed(Option.none())
          const bytes = Buffer.from(text)
          return Effect.succeed(
            Option.some({
              text: bytes.subarray(0, MAX_SETTINGS_BYTES).toString("utf8"),
              truncated: bytes.length > MAX_SETTINGS_BYTES,
            }),
          )
        }),
        replace: (next) =>
          Effect.andThen(
            writesPause ? Effect.yieldNow : Effect.void,
            Effect.suspend(() => {
              replaced.push(next)
              if (fail.replace === true)
                return Effect.fail(new FileWriteError({ path: SETTINGS_PATH, cause: diskError }))
              text = next
              return Effect.void
            }),
          ),
        keepAside: Effect.suspend(() => {
          if (fail.keepAside === true)
            return Effect.fail(new FileWriteError({ path: ASIDE_PATH, cause: diskError }))
          aside = text
          return Effect.succeed(ASIDE_PATH)
        }),
        imported: Effect.suspend(() =>
          fail.imported === true
            ? Effect.fail(new FileReadError({ path: IMPORTED_PATH, cause: diskError }))
            : Effect.succeed(imported),
        ),
        markImported: Effect.suspend(() => {
          if (fail.markImported === true)
            return Effect.fail(new FileWriteError({ path: IMPORTED_PATH, cause: diskError }))
          imported = true
          return Effect.void
        }),
      }),
    ),
    text: () => text,
    aside: () => aside,
    replaced,
    remove: () => {
      text = undefined
    },
  }
}

export const testSettingsStore = (settings: SettingsChange = {}): Layer.Layer<SettingsStore> =>
  SettingsStore.layer.pipe(
    Layer.provide(
      memorySettingsFile(JSON.stringify({ version: SETTINGS_VERSION, settings })).layer,
    ),
  )
