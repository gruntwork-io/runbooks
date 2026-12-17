import { Context, type Effect } from "effect"
import type { SavedSessionSummary } from "../../engine/protocol.ts"

export const MAX_RECENT_SESSIONS = 10

export class RecentSessions extends Context.Service<
  RecentSessions,
  {
    readonly opened: (runbook: string) => Effect.Effect<void>
    readonly removed: Effect.Effect<void>
  }
>()("@runbooks/core/domain/system/RecentSessions") {}

const PATH_SEPARATOR = /[\\/]/

/** The folder's name for a runbook.mdx, and the file's name for any other file. */
export function runbookNameOf(file: string): string {
  const parts = file.split(PATH_SEPARATOR)
  const last = parts.at(-1) ?? ""
  const folder = parts.at(-2)
  return /^runbook\.mdx?$/i.test(last) && folder !== undefined && folder !== "" ? folder : last
}

/** The saved sessions, last used first as the session store lists them, whose runbook is still there. */
export function recentSessionsOf(
  saved: ReadonlyArray<SavedSessionSummary>,
): ReadonlyArray<SavedSessionSummary> {
  return saved.filter(({ runbookFound }) => runbookFound).slice(0, MAX_RECENT_SESSIONS)
}
