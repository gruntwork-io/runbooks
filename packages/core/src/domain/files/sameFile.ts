import { Effect, Option } from "effect"
import type { FileSystemShape } from "../../services/FileSystem.ts"

const keyOf = (fs: FileSystemShape, at: string): Effect.Effect<string> =>
  fs.stat(at).pipe(
    Effect.map((stat) => stat.identity),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(
      Option.match({
        onNone: () => `name:${at.normalize("NFD").toLowerCase()}`,
        onSome: (identity) => `file:${identity}`,
      }),
    ),
  )

/** Two names can be one file: macOS and Windows ignore case by default, and macOS Unicode normalization. */
export const sameAsWritten = (
  fs: FileSystemShape,
  candidates: ReadonlyArray<string>,
  written: ReadonlyArray<string>,
): Effect.Effect<ReadonlySet<string>> =>
  Effect.gen(function* () {
    if (candidates.length === 0 || written.length === 0) return new Set<string>()
    const keys = new Set<string>()
    for (const at of written) keys.add(yield* keyOf(fs, at))
    const same = new Set<string>()
    for (const at of candidates) if (keys.has(yield* keyOf(fs, at))) same.add(at)
    return same
  })
