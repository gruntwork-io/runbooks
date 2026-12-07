/**
 * Reads a repository for the Files panel's Repository context: what it has
 * checked out (`GetRepositoryInfo`), one of its folders
 * (`GetRepositoryFolder`) and one of its files (`GetRepositoryFile`). git
 * runs through `GitClient`, which runs no command the repository's own
 * config names. Nothing in a `.git` is listed or read, however it is
 * named, no link is followed out of the repository, and a read writes
 * nothing. A path is read at the real path it was checked at, and not at
 * all when it has none.
 */
import path from "node:path"
import { Effect, Option } from "effect"
import {
  LIMITS,
  type RepositoryEntry,
  type RepositoryFile,
  type RepositoryFolder,
  type RepositoryInfo,
  RepositoryUnreadable,
} from "../../engine/protocol.ts"
import type { GitError, SpawnError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { GitClient } from "../../services/GitClient.ts"
import { stripUrlCredentials } from "../git/url.ts"

const gitFailure = (error: GitError | SpawnError): string =>
  error._tag === "GitError" && error.stderr !== "" ? `: ${error.stderr}` : "."

/**
 * Whether a path in the repository, its parts joined with `/`, is in git's
 * own folder or is one, or a worktree's file that names it: a part `.git`
 * in any case. Where names ignore case (macOS, Windows) `.GIT` is that
 * folder, and git refuses the name where they don't (core.protectNTFS).
 */
const isGits = (relative: string): boolean =>
  relative.split("/").some((part) => part.toLowerCase() === ".git")

/**
 * Where `at`, in the repository at `folder`, is once every link in it is
 * followed: its real path, and that path in the repository, its parts
 * joined with `/`, which `isGits` and the containment judge. None when
 * either has no real path: a file that is gone, or a name the runtime
 * can't resolve. Bun's realpath on macOS takes a `\` in a name for a
 * separator, and fails, or gives another file. The read is of the real
 * path, so it reads what was judged, or nothing.
 */
const realIn = (folder: string, at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const real = yield* Effect.all([fs.realpath(folder), fs.realpath(at)]).pipe(Effect.option)
    return Option.map(real, ([top, resolved]) => ({
      resolved,
      inside: path.relative(top, resolved).split(path.sep).join("/"),
    }))
  })

/** Whether a path `realIn` gives is outside the repository. */
const outside = (inside: string): boolean =>
  inside === ".." || inside.startsWith("../") || path.isAbsolute(inside)

/** A name no file can have: one holding a NUL byte. */
const hasNul = (relative: string): boolean => relative.includes("\0")

/** Where `relative`, a `RepositoryPath`, is under `folder`. */
const under = (folder: string, relative: string): string =>
  path.join(folder, ...relative.split("/"))

/** What the repository at `folder`, its top folder, has checked out, and its `origin`. */
export const readRepositoryInfo = (
  folder: string,
): Effect.Effect<RepositoryInfo, RepositoryUnreadable, GitClient> =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const info = yield* git.getInfo(folder).pipe(
      Effect.mapError(
        (error) =>
          new RepositoryUnreadable({
            folder,
            message: `git could not say what ${folder} has checked out${gitFailure(error)}`,
          }),
      ),
    )
    return {
      folder,
      ref: info.branch,
      refType: info.refType,
      ...(info.commitSha === undefined || info.commitSha === "" ? {} : { commit: info.commitSha }),
      // The layer strips them too; the contract is the engine's to keep.
      ...(info.remoteUrl === undefined || info.remoteUrl === ""
        ? {}
        : { remoteUrl: stripUrlCredentials(info.remoteUrl) }),
    }
  })

/** Code unit order, the same on every system. */
const byName = (a: RepositoryEntry, b: RepositoryEntry): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/**
 * The folder at `relative` in the repository at `folder`, the top when
 * it is absent: its first `LIMITS.maxRepositoryEntries` entries in name
 * order, with no `.git`, each marked when git ignores it.
 */
export const readRepositoryFolder = (
  folder: string,
  relative?: string,
): Effect.Effect<RepositoryFolder, RepositoryUnreadable, FileSystem | GitClient> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const git = yield* GitClient
    const named = relative ?? folder
    const unreadable = (why: string) =>
      new RepositoryUnreadable({ folder, message: `${named} ${why}` })
    const gits = () => unreadable("is git's own, which the panel doesn't list.")
    if (relative !== undefined && isGits(relative)) return yield* gits()
    if (relative !== undefined && hasNul(relative))
      return yield* unreadable("names no folder: a name can't hold a NUL byte.")
    const asked = relative === undefined ? folder : under(folder, relative)
    if (!(yield* fs.isContainedInReal(asked, folder)))
      return yield* unreadable("leads outside the repository.")
    const real = yield* realIn(folder, asked)
    if (Option.isNone(real)) return yield* unreadable("is no longer there.")
    const { resolved: at, inside } = real.value
    if (outside(inside)) return yield* unreadable("leads outside the repository.")
    // Nor into git's own folder, by another name.
    if (isGits(inside)) return yield* gits()
    const stat = yield* fs
      .stat(at)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "FileNotFoundError"
            ? unreadable("is no longer there.")
            : unreadable("could not be listed."),
        ),
      )
    if (!stat.isDirectory) return yield* unreadable("is not a folder.")
    const listed = yield* fs
      .readdirWithTypes(at)
      .pipe(Effect.mapError(() => unreadable("could not be listed.")))
    const all = listed
      .filter(({ name }) => !isGits(name))
      .map(({ name, isDirectory }): RepositoryEntry => ({
        name,
        kind: isDirectory ? "folder" : "file",
      }))
      .sort(byName)
    const entries = all.slice(0, LIMITS.maxRepositoryEntries)
    const from = (entry: RepositoryEntry) =>
      `${relative === undefined ? "" : `${relative}/`}${entry.name}${entry.kind === "folder" ? "/" : ""}`
    // Unmarked when git can't say: the tree still shows every entry. git
    // gives back each ignored path as it was asked, a folder's with its `/`.
    const ignored = yield* git
      .checkIgnored(folder, entries.map(from))
      .pipe(Effect.orElseSucceed(() => new Set<string>()))
    return {
      folder,
      ...(relative === undefined ? {} : { path: relative }),
      entries: entries.map((entry) =>
        ignored.has(from(entry)) ? { ...entry, ignored: true } : entry,
      ),
      ...(all.length > entries.length ? { truncated: true } : {}),
    }
  })

/** The file at `relative` in the repository at `folder`, with its text if it has one. */
export const readRepositoryFile = (
  folder: string,
  relative: string,
): Effect.Effect<RepositoryFile, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const without = (reason: string): RepositoryFile => ({
      path: relative,
      size: 0,
      content: { _tag: "Unreadable", reason },
    })
    const gits = "It is git's own, which the panel doesn't show."
    if (isGits(relative)) return without(gits)
    if (hasNul(relative)) return without("It names no file: a name can't hold a NUL byte.")
    const asked = under(folder, relative)
    // A link the repository holds may lead anywhere: none is read past its folder.
    if (!(yield* fs.isContainedInReal(asked, folder)))
      return without("It leads outside the repository.")
    const real = yield* realIn(folder, asked)
    if (Option.isNone(real)) return without("It is no longer there.")
    const { resolved: at, inside } = real.value
    if (outside(inside)) return without("It leads outside the repository.")
    // Nor into git's own folder, by another name.
    if (isGits(inside)) return without(gits)
    const stat = yield* fs.stat(at)
    if (stat.isDirectory) return without("It is a folder.")
    const file = (content: RepositoryFile["content"]): RepositoryFile => ({
      path: relative,
      size: stat.size,
      content,
    })
    if (stat.size > LIMITS.maxRepositoryFileBytes) return file({ _tag: "TooLarge" })
    const head = yield* fs.readFileUpTo(at, LIMITS.maxRepositoryFileBytes)
    if (head.truncated) return file({ _tag: "TooLarge" })
    if (head.text.includes("\0")) return file({ _tag: "Binary" })
    return file({ _tag: "Text", text: head.text })
  }).pipe(
    Effect.catchTags({
      FileNotFoundError: () =>
        Effect.succeed<RepositoryFile>({
          path: relative,
          size: 0,
          content: { _tag: "Unreadable", reason: "It is no longer there." },
        }),
      FileReadError: () =>
        Effect.succeed<RepositoryFile>({
          path: relative,
          size: 0,
          content: { _tag: "Unreadable", reason: "It could not be read." },
        }),
    }),
  )
