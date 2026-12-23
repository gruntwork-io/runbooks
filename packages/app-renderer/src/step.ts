import { flushSync } from "react-dom"
import { elementOf } from "./blockLink.tsx"
import { flash } from "./issues.tsx"
import { tellJumped } from "./jumps.ts"
import { lendFocus } from "./lendFocus.ts"
import type { Published } from "./palette/commands.ts"
import { bringIntoView } from "./scrolling.ts"

function land(element: HTMLElement, tone: Parameters<typeof flash>[1], byShortcut: boolean): void {
  bringIntoView(element, "center")
  lendFocus(element, byShortcut)
  flash(element, tone)
}

/**
 * Brings a step to the reader, from whatever covers or folds it, and gives it the focus. Not from a
 * render or an effect: it draws the step's chapter with flushSync.
 */
export function landOnStep(
  { files, navigation }: Pick<Published, "files" | "navigation">,
  index: number,
  tone: "info" | "destructive",
  byShortcut = false,
  before?: string,
): void {
  files?.revealRunbook()
  flushSync(() => navigation?.showHidden(index, "center", false))
  const step = elementOf(globalThis.document, index)
  if (step === null) return
  for (let at = step.parentElement; at !== null; at = at.parentElement)
    if (at.tagName === "DETAILS") at.setAttribute("open", "")
  land(step, tone, byShortcut)
  tellJumped(step, before)
}

/** Tells no jump: the place kept for after trust would be forgotten. */
export function landOnTrust({ files }: Pick<Published, "files">, byShortcut = false): void {
  files?.revealRunbook()
  const notice = globalThis.document.querySelector<HTMLElement>(".runbook > .trust")
  if (notice !== null) land(notice, "warning", byShortcut)
}
