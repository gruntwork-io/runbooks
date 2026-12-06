/**
 * Which of some paths are the one file a run writes, as the file system
 * counts files. A run that writes `README.txt` and removes `readme.txt`,
 * the file an earlier run wrote under the old name, removes the file it just
 * wrote where the file system ignores case (macOS's and Windows's do, by
 * default), or Unicode normalization (macOS's): the two names are one file.
 * No comparison of the names themselves is right on every system, so the
 * files are compared by their identity (`FileStat.identity`: device and
 * index node). Where the system gives no index node, names that differ only
 * by case or normalization count as one file, so a file is kept, never
 * removed wrongly.
 */
import { Effect, Option } from "effect"
import type { FileSystemShape } from "../../services/FileSystem.ts"

/** What names the file at `at` when comparing: its identity, or its name with case and normalization folded. */
const keyOf = (fs: FileSystemShape, at: string): Effect.Effect<string> =>
  fs.stat(at).pipe(
    Effect.map((stat) => stat.identity),
    // Nothing there, or nothing to read: no file's identity, so only its name tells.
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(
      Option.match({
        onNone: () => `name:${at.normalize("NFD").toLowerCase()}`,
        onSome: (identity) => `file:${identity}`,
      }),
    ),
  )

/**
 * Each of `candidates` that is the same file as one of `written`, both
 * absolute paths as `fs` takes them. It reads nothing but each file's
 * identity, and none when there are no candidates.
 */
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
