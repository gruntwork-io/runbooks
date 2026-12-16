import { Effect } from "effect"
import { RecentSessions } from "@runbooks/core/domain/system/recentSessions"
import { markedOneLine } from "@runbooks/core/protocol"

export interface RecentChanges {
  readonly service: RecentSessions["Service"]
  readonly onChange: (listener: () => void) => () => void
}

export function makeRecentChanges(
  addRecentDocument: (runbook: string) => void,
  log: (line: string) => void,
): RecentChanges {
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) listener()
  }
  return {
    service: RecentSessions.of({
      opened: (runbook) =>
        Effect.sync(() => {
          try {
            addRecentDocument(runbook)
          } catch (error) {
            log(
              `Runbooks could not add ${markedOneLine(runbook)} to the system's recent documents: ${String(error)}`,
            )
          }
          notify()
        }),
      removed: Effect.sync(notify),
    }),
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
