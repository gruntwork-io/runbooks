/**
 * What the app's menu asks of the sessions. Each menu item calls one of
 * these functions, and the window does what it asks: the session's bar,
 * while a session is open, renames it; the Sessions dialog
 * (`sessionsDialog.tsx`) lists the saved sessions, and starts the open one
 * over. With no session open, a rename or a reset does nothing.
 */
import { makeListeners } from "../store.ts"

const renames = makeListeners()
const switches = makeListeners()
const resets = makeListeners()

/** File > Rename Session…: shows the session's name as a field to type a new one in, focused. */
export function renameSession(): void {
  renames.notify()
}

/** Calls `listener` at each `renameSession`, until the function it returns is called. */
export const onRenameSession = (listener: () => void): (() => void) => renames.add(listener)

/** File > Switch Session…: opens the Sessions dialog, with or without a session open. */
export function switchSession(): void {
  switches.notify()
}

/** Calls `listener` at each `switchSession`, until the function it returns is called. */
export const onSwitchSession = (listener: () => void): (() => void) => switches.add(listener)

/**
 * File > Reset Session: starts the open session's runbook over, in a new
 * session in its place, asking first when a script is running in it.
 */
export function resetSession(): void {
  resets.notify()
}

/** Calls `listener` at each `resetSession`, until the function it returns is called. */
export const onResetSession = (listener: () => void): (() => void) => resets.add(listener)
