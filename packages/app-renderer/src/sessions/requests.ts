/**
 * What the app's menus ask of the sessions, in one window. The window's
 * commands make its own (`makeSessionRequests`, in `makeWindowCommands`),
 * and App passes them down. Each menu item
 * calls one of its functions, and the window does what it asks: the
 * session's bar, while a session is open, renames it; the Sessions dialog
 * (`sessionsDialog.tsx`) lists the saved sessions, and starts the open one
 * over. With no session open, a rename or a reset does nothing. Two
 * windows' requests, as two Apps in one process have, don't reach each
 * other.
 */
import { makeListeners } from "../store.ts"

export interface SessionRequests {
  /** File > Rename Session…: shows the session's name as a field to type a new one in, focused. */
  readonly renameSession: () => void
  /** Calls `listener` at each `renameSession`, until the function it returns is called. */
  readonly onRenameSession: (listener: () => void) => () => void
  /** File > Switch Session…: opens the Sessions dialog, with or without a session open. */
  readonly switchSession: () => void
  /** Calls `listener` at each `switchSession`, until the function it returns is called. */
  readonly onSwitchSession: (listener: () => void) => () => void
  /**
   * File > Reset Session: starts the open session's runbook over, in a new
   * session in its place, asking first when a script is running in it.
   */
  readonly resetSession: () => void
  /** Calls `listener` at each `resetSession`, until the function it returns is called. */
  readonly onResetSession: (listener: () => void) => () => void
  /** Close Runbook: closes the session the window shows, as File > Close Runbook does. */
  readonly closeRunbook: () => void
  /** Calls `listener` at each `closeRunbook`, until the function it returns is called. */
  readonly onCloseRunbook: (listener: () => void) => () => void
}

/** A window's requests, which reach only the listeners added to them. */
export function makeSessionRequests(): SessionRequests {
  const renames = makeListeners()
  const switches = makeListeners()
  const resets = makeListeners()
  const closes = makeListeners()
  return {
    renameSession: renames.notify,
    onRenameSession: renames.add,
    switchSession: switches.notify,
    onSwitchSession: switches.add,
    resetSession: resets.notify,
    onResetSession: resets.add,
    closeRunbook: closes.notify,
    onCloseRunbook: closes.add,
  }
}
