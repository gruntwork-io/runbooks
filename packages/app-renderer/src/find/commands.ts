/**
 * Find…, Find Next and Find Previous: how the rest of the window asks for
 * them, and how a part of the page with a search of its own, such as a log
 * view, takes them while focus is in it.
 *
 * A command goes as a FindCommandEvent. `find` dispatches it at the focused
 * element, so it bubbles through the document, where `takeFindCommands`
 * listens, to the window, where the find bar does (`onFindCommand`), unless
 * something on the way took it. `findInPage` dispatches it at the window,
 * which an event reaches without passing the document, so the find bar
 * always gets it.
 */

/** Find…, Find Next and Find Previous, as the menu and the shortcuts name them. */
export type FindAction = "open" | "next" | "previous"

/** What the find bar is asked: to open, on `text` when given, or to step to the next or previous match. */
export type FindCommand =
  | { readonly action: "open"; readonly text?: string }
  | { readonly action: "next" | "previous" }

const FIND_COMMAND = "runbooks:find-command"

class FindCommandEvent extends Event {
  readonly command: FindCommand
  constructor(command: FindCommand) {
    super(FIND_COMMAND, { bubbles: true, cancelable: true })
    this.command = command
  }
}

/**
 * Edit > Find…, Find Next and Find Previous, and their shortcuts: the part
 * of the page focus is in takes `action` when it has a search of its own
 * (`takeFindCommands`), else the find bar does. Find Next and Find Previous
 * open the bar when it is closed.
 *
 * Call it from an event handler or a listener, not while React renders or
 * runs an effect: the bar draws itself before it takes focus.
 */
export function find(action: FindAction): void {
  const focused = document.activeElement ?? document.body
  focused.dispatchEvent(new FindCommandEvent({ action }))
}

/**
 * The palette's Find in page, and its Find "…" in page: opens the find bar,
 * on `text` when given, wherever focus is. Called as `find` is.
 */
export function findInPage(text?: string): void {
  window.dispatchEvent(
    new FindCommandEvent(text === undefined ? { action: "open" } : { action: "open", text }),
  )
}

/**
 * Offers `take` each Find…, Find Next and Find Previous before the find bar
 * gets it: with the element focus is in, it returns true to take the action,
 * as a log view does while focus is in it, and the find bar then does
 * nothing. Gives the function that stops it.
 */
export function takeFindCommands(
  take: (action: FindAction, focused: Element) => boolean,
): () => void {
  const listener = (event: Event) => {
    if (!(event instanceof FindCommandEvent) || !(event.target instanceof Element)) return
    if (take(event.command.action, event.target)) event.preventDefault()
  }
  document.addEventListener(FIND_COMMAND, listener)
  return () => document.removeEventListener(FIND_COMMAND, listener)
}

/** Has `handle` take each command that nothing in the page took. Gives the function that stops it. */
export function onFindCommand(handle: (command: FindCommand) => void): () => void {
  const listener = (event: Event) => {
    if (event instanceof FindCommandEvent && !event.defaultPrevented) handle(event.command)
  }
  window.addEventListener(FIND_COMMAND, listener)
  return () => window.removeEventListener(FIND_COMMAND, listener)
}

/**
 * The letter a key press types, lower case: its `key` when that is a Latin
 * letter, else the letter of the key's place (`code`, KeyF for F), so the
 * shortcuts work on a layout such as Cyrillic, whose F key types "а".
 */
function latinLetter(event: KeyboardEvent): string | undefined {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase()
  return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : undefined
}

/**
 * The action a key press asks for: Cmd+F, Cmd+G and Shift+Cmd+G on macOS,
 * Ctrl+F, Ctrl+G and Shift+Ctrl+G elsewhere, as today's Edit menu binds them
 * (CmdOrCtrl). On macOS, Ctrl+F stays the text field's move forward.
 */
function shortcutAction(event: KeyboardEvent, mac: boolean): FindAction | undefined {
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  const letter = latinLetter(event)
  if (!modifier || event.altKey || letter === undefined) return undefined
  switch (letter) {
    case "f":
      return event.shiftKey ? undefined : "open"
    case "g":
      return event.shiftKey ? "previous" : "next"
    default:
      return undefined
  }
}

/**
 * Binds the find shortcuts to `find` on the window, for macOS's keys when
 * `mac`, unless the page already handled the key press. Gives the function
 * that unbinds them.
 */
export function bindFindShortcuts(mac: boolean): () => void {
  const listener = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return
    const action = shortcutAction(event, mac)
    if (action === undefined) return
    event.preventDefault()
    find(action)
  }
  window.addEventListener("keydown", listener)
  return () => window.removeEventListener("keydown", listener)
}
