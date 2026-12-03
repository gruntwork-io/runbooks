/**
 * The bounds on a clone's folder, CLONE_MAX_BYTES and CLONE_MAX_FILES, and
 * the watch a clone keeps on them while its git runs: a remote runbook's
 * (GitClient's cloneSimple) and GitClone's. Each stops its git at the first
 * measure past a bound (`watchBounds`), measures once more when git ends
 * between two (`passedBound`), and fails in its own words, naming the bound
 * (`boundText`, `tooLongText`). A folder that holds a path too long to
 * open is past them too: what is under it can't be measured (`tooLong`).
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

/**
 * A bound a clone's folder passed: CLONE_MAX_BYTES (`bytes`), CLONE_MAX_FILES
 * (`entries`), or the longest path the system opens, at `path` (`tooLong`),
 * under which nothing can be measured.
 */
export type CloneBound =
  | { readonly kind: "bytes" }
  | { readonly kind: "entries" }
  | { readonly kind: "tooLong"; readonly path: string }

/** The bound as a message names it: `2 GiB`, or `100,000 files and folders`. */
export const boundText = (bound: "bytes" | "entries"): string => {
  switch (bound) {
    case "bytes":
      return `${CLONE_MAX_BYTES / 1024 ** 3} GiB`
    case "entries":
      return `${CLONE_MAX_FILES.toLocaleString("en-US")} files and folders`
  }
}

/** How much of a path too long to open a message shows. */
const SHOWN_PATH_CHARS = 120

/**
 * `path`, too long to open, as a message names it: from `folder`, the
 * clone's, its first SHOWN_PATH_CHARS characters, which say where in the
 * repository it is, then `…` for the rest.
 */
export const tooLongText = (path: string, folder: string): string => {
  const from = path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path
  return from.length > SHOWN_PATH_CHARS ? `${from.slice(0, SHOWN_PATH_CHARS)}…` : from
}

/** The bound `folder` holds more than, measured once, or none. */
export const passedBound = (
  folder: string,
): Effect.Effect<Option.Option<CloneBound>, never, FileSystem> =>
  Effect.gen(function* () {
    const { bytes, entries, tooLong } = yield* (yield* FileSystem).folderUse(folder, CLONE_BOUNDS)
    if (Option.isSome(tooLong))
      return Option.some<CloneBound>({ kind: "tooLong", path: tooLong.value })
    if (bytes > CLONE_MAX_BYTES) return Option.some<CloneBound>({ kind: "bytes" })
    if (entries > CLONE_MAX_FILES) return Option.some<CloneBound>({ kind: "entries" })
    return Option.none<CloneBound>()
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
