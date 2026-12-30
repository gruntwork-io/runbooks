import { Context, type Effect } from "effect"

export const MAX_RECENT_SESSIONS = 10

export class RecentSessions extends Context.Service<
  RecentSessions,
  {
    readonly opened: (runbook: string) => Effect.Effect<void>
    readonly changed: Effect.Effect<void>
  }
>()("@runbooks/core/domain/system/RecentSessions") {}

const PATH_SEPARATOR = /[\\/]/

export function runbookNameOf(file: string): string {
  const parts = file.split(PATH_SEPARATOR)
  const last = parts.at(-1) ?? ""
  const folder = parts.at(-2)
  return /^runbook\.mdx?$/i.test(last) && folder !== undefined && folder !== "" ? folder : last
}

export function listedNameOf({
  path,
  title,
}: {
  readonly path: string
  readonly title?: string | undefined
}): { readonly name: string; readonly folder: string | undefined } {
  const folder = runbookNameOf(path)
  const name = title ?? folder
  return { name, folder: name === folder ? undefined : folder }
}

/** The saved sessions, last used first as the session store lists them, whose runbook is still there. */
export function recentSessionsOf<S extends { readonly runbookFound: boolean }>(
  saved: ReadonlyArray<S>,
): ReadonlyArray<S> {
  return saved.filter(({ runbookFound }) => runbookFound).slice(0, MAX_RECENT_SESSIONS)
}
