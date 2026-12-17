import { Context, type Effect, type Option } from "effect"
import type { FileReadError, FileWriteError } from "../errors/index.ts"
import type { FileHead } from "./FileSystem.ts"

export const MAX_SETTINGS_BYTES = 64 * 1024

export interface SettingsFileShape {
  readonly path: string
  readonly read: Effect.Effect<Option.Option<FileHead>, FileReadError>
  readonly replace: (text: string) => Effect.Effect<void, FileWriteError>
  readonly keepAside: Effect.Effect<string, FileReadError | FileWriteError>
  readonly imported: Effect.Effect<boolean, FileReadError>
  readonly markImported: Effect.Effect<void, FileWriteError>
}

export class SettingsFile extends Context.Service<SettingsFile, SettingsFileShape>()(
  "@runbooks/core/services/SettingsFile",
) {}
