import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { FileSystem } from "../services/FileSystem.ts"

export const MAX_LEGACY_FILE_BYTES = 64 * 1024

export const LEGACY_FILES = {
  customCa: "custom-ca.json",
  theme: "theme.json",
  agentAccess: "agent-access.json",
} as const

const readObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

export const readLegacySettings = (
  folder: string,
): Effect.Effect<Readonly<Record<string, unknown>>, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const read = (name: string) =>
      fs.readFileUpTo(path.join(folder, name), MAX_LEGACY_FILE_BYTES).pipe(
        Effect.map(({ text, truncated }) =>
          truncated ? undefined : Option.getOrUndefined(readObject(text)),
        ),
        Effect.catch(() => Effect.succeed(undefined)),
      )

    const customCa = yield* read(LEGACY_FILES.customCa)
    const theme = yield* read(LEGACY_FILES.theme)
    const agentAccess = yield* read(LEGACY_FILES.agentAccess)
    return {
      ...(customCa === undefined ? {} : { caBundleFile: customCa.path }),
      ...(theme === undefined ? {} : { theme: theme.theme }),
      ...(agentAccess === undefined
        ? {}
        : {
            agentAccess: agentAccess.enabled === true,
            confirmAgentRuns: agentAccess.confirmRuns !== false,
          }),
    }
  })
