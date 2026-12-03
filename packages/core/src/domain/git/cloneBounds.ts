/**
 * The bounds on a clone's folder, CLONE_MAX_BYTES and CLONE_MAX_FILES, and
 * the watch a clone keeps on them while its git runs: a remote runbook's
 * (GitClient's cloneSimple) and GitClone's. Each stops its git at the first
 * measure past a bound (`watchBounds`), measures once more when git ends
 * between two (`passedBound`), and fails in its own words, naming the bound
 * (`boundText`).
 */
import { Effect, Option } from "effect"
import { FileSystem, type FolderUse } from "../../services/FileSystem.ts"
import { CLONE_MAX_BYTES, CLONE_MAX_FILES } from "../../services/GitClient.ts"

/**
 * How often a clone's folder is measured against CLONE_MAX_BYTES and
 * CLONE_MAX_FILES while git runs: each second. A clone that writes 100 MB/s
 * overshoots the bound by about 100 MB before it is stopped; each measure
 * walks the folder, so a shorter interval costs more in a large checkout.
 */
export const CLONE_SIZE_POLL_MS = 1_000

const CLONE_BOUNDS: FolderUse = { bytes: CLONE_MAX_BYTES, entries: CLONE_MAX_FILES }

/** A bound a clone's folder passed: CLONE_MAX_BYTES (`bytes`) or CLONE_MAX_FILES (`entries`). */
export type CloneBound = keyof FolderUse

/** The bound as a message names it: `2 GiB`, or `100,000 files and folders`. */
export const boundText = (bound: CloneBound): string => {
  switch (bound) {
    case "bytes":
      return `${CLONE_MAX_BYTES / 1024 ** 3} GiB`
    case "entries":
      return `${CLONE_MAX_FILES.toLocaleString("en-US")} files and folders`
  }
}

/** The bound `folder` holds more than, measured once, or none. */
export const passedBound = (
  folder: string,
): Effect.Effect<Option.Option<CloneBound>, never, FileSystem> =>
  Effect.gen(function* () {
    const { bytes, entries } = yield* (yield* FileSystem).folderUse(folder, CLONE_BOUNDS)
    if (bytes > CLONE_MAX_BYTES) return Option.some("bytes" as const)
    if (entries > CLONE_MAX_FILES) return Option.some("entries" as const)
    return Option.none()
  })

/** Measures `folder` each CLONE_SIZE_POLL_MS, and ends with the bound of the first measure past one. */
export const watchBounds = (folder: string): Effect.Effect<CloneBound, never, FileSystem> =>
  Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(CLONE_SIZE_POLL_MS)
      const passed = yield* passedBound(folder)
      if (Option.isSome(passed)) return passed.value
    }
  })
