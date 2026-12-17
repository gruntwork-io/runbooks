import { Effect, Option } from "effect"
import { namedWord } from "../exec/blockEnv.ts"
import { FileSystem, type FolderUse } from "../../services/FileSystem.ts"
import { CLONE_MAX_BYTES, CLONE_MAX_FILES } from "../../services/GitClient.ts"

export const CLONE_SIZE_POLL_MS = 1_000

const CLONE_BOUNDS: FolderUse = { bytes: CLONE_MAX_BYTES, entries: CLONE_MAX_FILES }

export type CloneBound =
  | { readonly kind: "bytes" }
  | { readonly kind: "entries" }
  | { readonly kind: "tooLong"; readonly path: string }

export const boundText = (bound: "bytes" | "entries"): string => {
  switch (bound) {
    case "bytes":
      return `${CLONE_MAX_BYTES / 1024 ** 3} GiB`
    case "entries":
      return `${CLONE_MAX_FILES.toLocaleString("en-US")} files and folders`
  }
}

const SHOWN_PATH_CHARS = 120

export const tooLongText = (path: string, folder: string): string =>
  namedWord(path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path, SHOWN_PATH_CHARS)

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

export const watchBounds = (folder: string): Effect.Effect<CloneBound, never, FileSystem> =>
  Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(CLONE_SIZE_POLL_MS)
      const passed = yield* passedBound(folder)
      if (Option.isSome(passed)) return passed.value
    }
  })
