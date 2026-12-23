import type { SavedSessionSummary, SessionId } from "@runbooks/core/protocol"
import { makeListeners } from "../store.ts"

export type SessionAction = "copyName" | "openFolder" | "copyFolder" | "copyRunbook"

export interface SessionRequests {
  readonly actOnSession: (action: SessionAction) => void
  readonly onSessionAction: (listener: (action: SessionAction) => void) => () => void
  readonly renameSession: () => void
  readonly onRenameSession: (listener: () => void) => () => void
  readonly switchSession: () => void
  readonly onSwitchSession: (listener: () => void) => () => void
  readonly openSession: (target: SavedSessionSummary) => void
  readonly onOpenSession: (listener: (target: SavedSessionSummary) => void) => () => void
  readonly resetSession: () => void
  readonly onResetSession: (listener: () => void) => () => void
  readonly sessionDeleted: (session: SessionId) => void
  readonly onSessionDeleted: (listener: (session: SessionId) => void) => () => void
}

export function makeSessionRequests(): SessionRequests {
  const actions = makeListeners<SessionAction>()
  const renames = makeListeners()
  const switches = makeListeners()
  const resets = makeListeners()
  const openings = makeListeners<SavedSessionSummary>()
  const deletions = makeListeners<SessionId>()
  return {
    actOnSession: actions.notify,
    onSessionAction: actions.add,
    renameSession: renames.notify,
    onRenameSession: renames.add,
    switchSession: switches.notify,
    onSwitchSession: switches.add,
    openSession: openings.notify,
    onOpenSession: openings.add,
    resetSession: resets.notify,
    onResetSession: resets.add,
    sessionDeleted: deletions.notify,
    onSessionDeleted: deletions.add,
  }
}
