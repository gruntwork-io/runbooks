import type { EarlierChanges, UncommittedFile } from "@runbooks/blocks-core/contract"
import { Effect, Order } from "effect"
import { GitClient, type StatusEntry } from "../../services/GitClient.ts"
import { isInEmbedded, listedOf } from "../files/changes.ts"
import { embeddedAmong } from "./operations.ts"

// The session's row holds 1,048,576 characters and is dropped if longer.
export const MAX_EARLIER_CHANGES_CHARS = 250_000

const JSON_CHARS_PER_FILE = 40

type Change = UncommittedFile["change"]

const RANK: Record<Change, number> = { created: 0, modified: 1, deleted: 2 }

const KEEP_RANK: Record<Change, number> = { modified: 0, deleted: 1, created: 2 }

const WORDS: Record<Change, string> = { created: "added", modified: "modified", deleted: "deleted" }

export const changeWord = (change: Change): string => WORDS[change]

const byChangeThenPath = Order.combine(
  Order.mapInput(Order.Number, (file: UncommittedFile) => RANK[file.change]),
  Order.mapInput(Order.String, (file: UncommittedFile) => file.path),
)

const byKeepThenPath = Order.combine(
  Order.mapInput(Order.Number, (file: UncommittedFile) => KEEP_RANK[file.change]),
  Order.mapInput(Order.String, (file: UncommittedFile) => file.path),
)

const changesByPath = (listed: ReadonlyArray<UncommittedFile>): ReadonlyMap<string, Change> => {
  const changes = new Map<string, Change>()
  for (const { path, change } of listed) {
    const other = changes.get(path)
    // Status names a file twice when it left the index and is still on disk.
    changes.set(path, other === undefined || other === change ? change : "modified")
  }
  return changes
}

const inOrder = (files: ReadonlyArray<UncommittedFile>): ReadonlyArray<UncommittedFile> =>
  [...files].sort(byChangeThenPath)

const firstThatFit = (files: ReadonlyArray<UncommittedFile>): ReadonlyArray<UncommittedFile> => {
  let chars = 0
  const over = files.findIndex(({ path }) => {
    chars += path.length + JSON_CHARS_PER_FILE
    return chars > MAX_EARLIER_CHANGES_CHARS
  })
  return over === -1 ? files : files.slice(0, over)
}

const cutToFit = (files: ReadonlyArray<UncommittedFile>): EarlierChanges => {
  const kept = firstThatFit([...files].sort(byKeepThenPath))
  return kept.length === files.length ? { files } : { files: inOrder(kept), more: true }
}

const committableAmong = (repoPath: string, entries: ReadonlyArray<StatusEntry>) =>
  Effect.gen(function* () {
    const embedded = yield* embeddedAmong(repoPath, entries)
    const committable = listedOf(entries).filter((file) => !isInEmbedded(file, embedded))
    return inOrder(Array.from(changesByPath(committable), ([path, change]) => ({ path, change })))
  })

/** The uncommitted files that a commit of the runbook would take in. */
export const uncommittedFiles = (repoPath: string) =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const entries = yield* git.status(repoPath)
    return cutToFit(yield* committableAmong(repoPath, entries))
  })

export const stillUncommitted = (
  recorded: ReadonlyArray<UncommittedFile>,
  entries: ReadonlyArray<StatusEntry>,
): ReadonlyArray<UncommittedFile> => {
  const now = changesByPath(listedOf(entries))
  return inOrder(
    recorded.flatMap(({ path }) => {
      const change = now.get(path)
      return change === undefined ? [] : [{ path, change }]
    }),
  )
}

export const earlierChangesNow = (
  repoPath: string,
  recorded: EarlierChanges,
  entries: ReadonlyArray<StatusEntry>,
) =>
  Effect.gen(function* () {
    const left = stillUncommitted(recorded.files, entries)
    if (left.length > 0 || recorded.more === undefined) return { files: left, toldApart: true }
    return { files: yield* committableAmong(repoPath, entries), toldApart: false }
  })

export const withoutCommitted = (
  recorded: EarlierChanges,
  committed: ReadonlyArray<StatusEntry>,
): EarlierChanges => {
  const held = new Set(listedOf(committed).map((file) => file.path))
  return { ...recorded, files: recorded.files.filter((file) => !held.has(file.path)) }
}
