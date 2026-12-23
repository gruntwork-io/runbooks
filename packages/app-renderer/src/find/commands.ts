import { overOthersUp } from "@runbooks/ui/openers"
import { latinLetter } from "../latinLetter.ts"
import { onceFocusLeaves } from "../lendFocus.ts"

export type FindAction = "open" | "next" | "previous"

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

let keptOnPage: { readonly element: Element } | undefined

/**
 * Keeps Find the page's where closing it left the focus, so a part with a search of its own doesn't
 * take the next one until the person moves there themselves.
 */
export function keepFindOnPage(): void {
  const element = document.activeElement
  if (element === null) return
  const kept = { element }
  keptOnPage = kept
  const forget = () => {
    document.removeEventListener("pointerdown", forget, true)
    if (keptOnPage === kept) keptOnPage = undefined
  }
  document.addEventListener("pointerdown", forget, true)
  onceFocusLeaves(element, forget)
}

/** Not from a render or an effect: the bar draws itself with flushSync, which can't run there. */
export function find(action: FindAction): void {
  if (overOthersUp()) return
  const focused = document.activeElement ?? document.body
  const target = focused === keptOnPage?.element ? window : focused
  target.dispatchEvent(new FindCommandEvent({ action }))
}

export function findInPage(text?: string): void {
  window.dispatchEvent(
    new FindCommandEvent(text === undefined ? { action: "open" } : { action: "open", text }),
  )
}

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

export function onFindCommand(handle: (command: FindCommand) => void): () => void {
  const listener = (event: Event) => {
    if (event instanceof FindCommandEvent && !event.defaultPrevented) handle(event.command)
  }
  window.addEventListener(FIND_COMMAND, listener)
  return () => window.removeEventListener(FIND_COMMAND, listener)
}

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
