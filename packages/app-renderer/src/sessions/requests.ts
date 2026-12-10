import { makeListeners } from "../store.ts"

export interface SessionRequests {
  readonly renameSession: () => void
  readonly onRenameSession: (listener: () => void) => () => void
  readonly switchSession: () => void
  readonly onSwitchSession: (listener: () => void) => () => void
  readonly resetSession: () => void
  readonly onResetSession: (listener: () => void) => () => void
}

export function makeSessionRequests(): SessionRequests {
  const renames = makeListeners()
  const switches = makeListeners()
  const resets = makeListeners()
  return {
    renameSession: renames.notify,
    onRenameSession: renames.add,
    switchSession: switches.notify,
    onSwitchSession: switches.add,
    resetSession: resets.notify,
    onResetSession: resets.add,
  }
}
