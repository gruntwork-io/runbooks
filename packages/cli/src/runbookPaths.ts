import path from "node:path"
import { Effect } from "effect"
import { isRunbookFile, RUNBOOK_FILE } from "@runbooks/core/document/runbookFile"
import type { FileNotFoundError, FileReadError } from "@runbooks/core/errors"
import { isRemoteSource, redactSourceCredentials } from "@runbooks/core/remote-source"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { CliFailure } from "./contract.ts"

export const TEST_FILE = "runbook_test.yml"

export const MAX_WALKED_ENTRIES = 20_000

const RECURSIVE = "/..."

/** One letter before the colon is a Windows drive. */
const WITH_SCHEME = /^\s*[a-z][a-z0-9+.-]+:[/\\]/i

const withoutLogin = (pattern: string): string => {
  if (!isRemoteSource(pattern) && !WITH_SCHEME.test(pattern)) return pattern
  const shown = redactSourceCredentials(pattern)
  return shown === pattern.trim() ? pattern : shown
}

const isSkipped = (name: string): boolean => name === "node_modules" || name.startsWith(".")

const causeText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause)

const failureAt =
  (at: string, absent: CliFailure) =>
  (error: FileNotFoundError | FileReadError): CliFailure =>
    error._tag === "FileNotFoundError"
      ? absent
      : { _tag: "Unreadable", path: at, message: causeText(error.cause) }

const walk = (
  pattern: string,
  folder: string,
): Effect.Effect<ReadonlyArray<string>, CliFailure, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const found: string[] = []
    const pending = [folder]
    let walked = 0
    while (pending.length > 0) {
      const dir = pending.pop()!
      const entries = yield* fs.readdirWithTypes(dir).pipe(
        Effect.mapError(({ cause }): CliFailure => ({
          _tag: "Unreadable",
          path: dir,
          message: causeText(cause),
        })),
      )
      walked += entries.length
      if (walked > MAX_WALKED_ENTRIES)
        return yield* Effect.fail<CliFailure>({
          _tag: "TooManyFiles",
          path: pattern,
          limit: MAX_WALKED_ENTRIES,
        })
      for (const entry of entries) {
        const child = path.join(dir, entry.name)
        if (entry.isFile && entry.name === RUNBOOK_FILE) found.push(child)
        else if (entry.isDirectory && !isSkipped(entry.name)) pending.push(child)
      }
    }
    return found.sort()
  })

const runbooksOf = (
  pattern: string,
  cwd: string,
): Effect.Effect<ReadonlyArray<string>, CliFailure, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const recursive = pattern.endsWith(RECURSIVE)
    const written = recursive ? pattern.slice(0, -RECURSIVE.length) || "." : pattern
    const target = path.resolve(cwd, written)
    const shown = withoutLogin(pattern)
    const notFound: CliFailure = { _tag: "PathNotFound", path: shown }
    const stat = yield* fs
      .stat(target)
      .pipe(Effect.mapError(shown === pattern ? failureAt(target, notFound) : () => notFound))
    if (recursive)
      return stat.isDirectory ? yield* walk(pattern, target) : yield* Effect.fail(notFound)
    if (!stat.isDirectory) return [target]
    const runbook = path.join(target, RUNBOOK_FILE)
    yield* fs
      .stat(runbook)
      .pipe(Effect.mapError(failureAt(runbook, { _tag: "PathNotFound", path: runbook })))
    return [runbook]
  })

interface Named {
  readonly files: ReadonlyArray<string>
  readonly emptyPatterns: ReadonlyArray<string>
}

export const findNamedFiles = (
  patterns: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<Named, CliFailure, FileSystem> =>
  Effect.gen(function* () {
    const found = new Set<string>()
    const empty = new Set<string>()
    for (const pattern of patterns) {
      const runbooks = yield* runbooksOf(pattern, cwd)
      if (runbooks.length === 0) empty.add(pattern)
      for (const runbook of runbooks) found.add(runbook)
    }
    if (found.size === 0)
      return yield* Effect.fail<CliFailure>({ _tag: "NoRunbooks", patterns: [...patterns] })
    return { files: [...found], emptyPatterns: [...empty] }
  })

export const findNamedRunbooks = (
  patterns: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<Named, CliFailure, FileSystem> =>
  Effect.gen(function* () {
    const named = yield* findNamedFiles(patterns, cwd)
    const refused = named.files.find((file) => !isRunbookFile(file))
    if (refused !== undefined)
      return yield* Effect.fail<CliFailure>({ _tag: "NotARunbook", path: refused })
    return named
  })

export const findRunbooks = (
  patterns: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<ReadonlyArray<string>, CliFailure, FileSystem> =>
  Effect.map(findNamedRunbooks(patterns, cwd), ({ files }) => files)
