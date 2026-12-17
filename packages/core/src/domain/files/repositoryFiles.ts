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

const isGits = (relative: string): boolean =>
  relative.split("/").some((part) => part.toLowerCase() === ".git")

/** Workaround: Bun 1.4.3's realpath takes a `\` in a name for a separator (https://github.com/oven-sh/bun/issues/33403). */
const realIn = (folder: string, at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const real = yield* Effect.all([fs.realpath(folder), fs.realpath(at)]).pipe(Effect.option)
    return Option.map(real, ([top, resolved]) => ({
      resolved,
      inside: path.relative(top, resolved).split(path.sep).join("/"),
    }))
  })

const outside = (inside: string): boolean =>
  inside === ".." || inside.startsWith("../") || path.isAbsolute(inside)

const hasNul = (relative: string): boolean => relative.includes("\0")

const under = (folder: string, relative: string): string =>
  path.join(folder, ...relative.split("/"))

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
      ...(info.remoteUrl === undefined || info.remoteUrl === ""
        ? {}
        : { remoteUrl: stripUrlCredentials(info.remoteUrl) }),
    }
  })

/** Code unit order, not the locale's. */
const byName = (a: RepositoryEntry, b: RepositoryEntry): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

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
    // git check-ignore gives each path back as asked, so a folder's keeps its `/`.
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
    if (!(yield* fs.isContainedInReal(asked, folder)))
      return without("It leads outside the repository.")
    const real = yield* realIn(folder, asked)
    if (Option.isNone(real)) return without("It is no longer there.")
    const { resolved: at, inside } = real.value
    if (outside(inside)) return without("It leads outside the repository.")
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
