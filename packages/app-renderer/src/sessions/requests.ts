/**
 * What the app's menu asks of the open session. Each menu item calls one
 * of these functions, and the session's bar, while one is open, does what
 * it asks. With no session open, nothing does.
 */
import { makeListeners } from "../store.ts"

const renames = makeListeners()

/** File > Rename Session…: shows the session's name as a field to type a new one in, focused. */
export function renameSession(): void {
  renames.notify()
}

/** Calls `listener` at each `renameSession`, until the function it returns is called. */
export const onRenameSession = (listener: () => void): (() => void) => renames.add(listener)
