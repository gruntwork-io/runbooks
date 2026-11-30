/**
 * Reads a repository for the Files panel's Repository context: what it has
 * checked out (`GetRepositoryInfo`), one of its folders
 * (`GetRepositoryFolder`) and one of its files (`GetRepositoryFile`). git
 * runs through `GitClient`, which runs no command the repository's own
 * config names. Nothing in a `.git` is listed or read, no link is
 * followed out of the repository, and a read writes nothing.
 */
import path from "node:path"
import { Effect } from "effect"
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

/** git's own folder, or a worktree's file that names it: never the repository's. */
const isGits = (relative: string): boolean => relative.split("/").includes(".git")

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
    if (relative !== undefined && isGits(relative))
      return yield* unreadable("is git's own, which the panel doesn't list.")
    const at = relative === undefined ? folder : under(folder, relative)
    if (!(yield* fs.isContainedInReal(at, folder)))
      return yield* unreadable("leads outside the repository.")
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
      .filter(({ name }) => name !== ".git")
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
    if (isGits(relative)) return without("It is git's own, which the panel doesn't show.")
    const at = under(folder, relative)
    // A link the repository holds may lead anywhere: none is read past its folder.
    if (!(yield* fs.isContainedInReal(at, folder)))
      return without("It leads outside the repository.")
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
