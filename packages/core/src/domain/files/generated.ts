/**
 * Reads a session's generated folder for the Files panel
 * (`GetGeneratedFiles`): each regular file in it, with its size and text,
 * within the protocol's bounds, and the hash of what was read of it, which
 * the person's review names (review.ts). A read writes nothing, follows no
 * symbolic link, and lists nothing in a folder git reads as `.git`, as
 * today's panel lists no `.git` (`src/domain/workspace/file-tree.ts`).
 */
import { createHash } from "node:crypto"
import path from "node:path"
import { Effect, Stream } from "effect"
import {
  type GeneratedContent,
  type GeneratedFile,
  type GeneratedFiles,
  GeneratedFolderUnreadable,
  type GeneratedHash,
  LIMITS,
} from "../../engine/protocol.ts"
import { FileSystem, type WalkEntry } from "../../services/FileSystem.ts"
import { gitFolderPart } from "../git/git-folder.ts"

/**
 * The entries, files and folders, one read looks at: past it, the read
 * stops and says the folder may hold more (`truncated`). It bounds a read
 * of a folder holding a clone, whose `.git` it walks but never lists.
 */
export const GENERATED_WALK_LIMIT = 20_000

/** A file the walk found, and its path in the folder. */
interface Found {
  readonly entry: WalkEntry
  readonly path: string
}

/** What the walk found: the first `LIMITS.maxGeneratedFiles` files, and whether there may be more. */
const walk = (folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const found: Found[] = []
    let walked = 0
    let truncated = false
    yield* fs.walk(folder).pipe(
      Stream.takeWhile(() => {
        walked++
        if (walked <= GENERATED_WALK_LIMIT && found.length <= LIMITS.maxGeneratedFiles) return true
        truncated = true
        return false
      }),
      Stream.runForEach((entry) =>
        Effect.sync(() => {
          const relative = entry.relativePath.split(path.sep).join("/")
          if (entry.isFile && gitFolderPart(relative) === undefined)
            found.push({ entry, path: relative })
        }),
      ),
    )
    if (found.length > LIMITS.maxGeneratedFiles) {
      found.length = LIMITS.maxGeneratedFiles
      truncated = true
    }
    return { found, truncated }
  })

/** The hash of a text the engine read (`GeneratedHash`). */
export const hashOf = (text: string): GeneratedHash =>
  createHash("sha256").update(text, "utf8").digest("hex")

/**
 * A file's content, its text if it is no larger than
 * `LIMITS.maxGeneratedFileBytes` and fits `room`, and the hash of what was
 * read of it, when it was.
 */
const contentOf = (folder: string, { entry }: Found, room: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const without = (content: GeneratedContent) => ({ content })
    if (entry.size > LIMITS.maxGeneratedFileBytes) return without({ _tag: "TooLarge" })
    // A file the walk found may since be a link: none leads out of the folder.
    if (!(yield* fs.isContainedInReal(entry.path, folder)))
      return without({ _tag: "Unreadable", reason: "It leads outside the generated folder." })
    const head = yield* fs.readFileUpTo(entry.path, LIMITS.maxGeneratedFileBytes)
    if (head.truncated) return without({ _tag: "TooLarge" })
    const read = (content: GeneratedContent) => ({ content, hash: hashOf(head.text) })
    if (head.text.includes("\0")) return read({ _tag: "Binary" })
    if (head.text.length > room) return read({ _tag: "Skipped" })
    return read({ _tag: "Text", text: head.text })
  }).pipe(
    Effect.catchTags({
      FileNotFoundError: () =>
        Effect.succeed({
          content: { _tag: "Unreadable", reason: "It is no longer there." } as GeneratedContent,
        }),
      FileReadError: () =>
        Effect.succeed({
          content: { _tag: "Unreadable", reason: "It could not be read." } as GeneratedContent,
        }),
    }),
  )

/** Code unit order, the same on every system. */
const byPath = (a: Found, b: Found): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/**
 * The generated folder `folder`, absolute, as `GetGeneratedFiles` gives it:
 * empty when it is not there yet. Files are read in path order, and a text
 * that would take the answer past `LIMITS.maxGeneratedChars` is left out
 * (`Skipped`), so a later, smaller one may still be given.
 */
export const readGeneratedFiles = (
  folder: string,
): Effect.Effect<GeneratedFiles, GeneratedFolderUnreadable, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    if (!(yield* fs.exists(folder))) return { folder, files: [] }
    const { found, truncated } = yield* walk(folder).pipe(
      Effect.mapError(
        () =>
          new GeneratedFolderUnreadable({
            folder,
            message: `The generated folder ${folder}, or a folder in it, could not be listed.`,
          }),
      ),
    )
    const files: GeneratedFile[] = []
    let chars = 0
    for (const file of found.sort(byPath)) {
      const read = yield* contentOf(folder, file, LIMITS.maxGeneratedChars - chars)
      if (read.content._tag === "Text") chars += read.content.text.length
      files.push({ path: file.path, size: file.entry.size, ...read })
    }
    return truncated ? { folder, files, truncated: true } : { folder, files }
  })
