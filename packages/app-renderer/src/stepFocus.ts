import { isDrawn } from "./find/matches.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { lendFocus } from "./lendFocus.ts"

const BLOCK = "section[data-block-index]"
const STEP = ':is([data-class="task"], [data-class="form"])'
const LINE = ".block-status"
const OPERABLE = "input, select, textarea, button"
const HIDING = ["class", "disabled", "hidden", "inert", "style"]
const PRESSES: ReadonlySet<string> = new Set(["Enter", " "])

interface Held {
  readonly step: HTMLElement
  readonly control: HTMLElement
  /** Finds the control again once its block draws it anew elsewhere, as another element. */
  readonly part: { readonly id: string; readonly name: string; readonly at: number } | undefined
  readonly field: Element | null
  readonly lineFirst: boolean
}

const nameOf = (control: Element): string =>
  control.getAttribute("href") ?? control.getAttribute("aria-label") ?? control.textContent ?? ""

const namesakesIn = (
  part: Element,
  { tagName }: Element,
  name: string,
): ReadonlyArray<HTMLElement> =>
  [...part.querySelectorAll<HTMLElement>(tagName)].filter((each) => nameOf(each) === name)

function partOf(control: HTMLElement, step: HTMLElement): Held["part"] {
  const part = control.closest("[id]")
  if (part === null || part === step || !step.contains(part)) return undefined
  const name = nameOf(control)
  return { id: part.id, name, at: namesakesIn(part, control, name).indexOf(control) }
}

function heldBy(control: EventTarget | null): Held | undefined {
  if (!(control instanceof HTMLElement)) return undefined
  const step = control.closest<HTMLElement>(BLOCK)
  if (step === null || !step.matches(STEP)) return undefined
  return {
    step,
    control,
    part: partOf(control, step),
    field: control.closest(".form-field"),
    lineFirst: control.matches(`[data-run], ${LINE}`),
  }
}

const isShown = (element: Element): boolean =>
  element.isConnected && isDrawn(element) && element.closest("[inert]") === null

function redrawn({ step, control, part }: Held): HTMLElement | null | undefined {
  if (part === undefined) return undefined
  const drawn = step.ownerDocument.getElementById(part.id)
  if (drawn === null || !step.contains(drawn)) return undefined
  return part.at === -1 ? drawn : namesakesIn(drawn, control, part.name)[part.at]
}

export function operableAt(id: string): HTMLElement | null {
  const control = globalThis.document.getElementById(id)
  return control?.matches(OPERABLE) === true
    ? control
    : (control?.querySelector<HTMLElement>(OPERABLE) ?? null)
}

function inField(field: Element | null): HTMLElement | null {
  const id = field?.isConnected === true ? field.querySelector("label")?.htmlFor : undefined
  return id === undefined ? null : operableAt(id)
}

function waysFrom(held: Held): ReadonlyArray<HTMLElement | null | undefined> {
  const { step, field, lineFirst } = held
  const drawn = step.querySelector<HTMLElement>(`:scope > .block-result ${LINE}`)
  const line = drawn?.textContent === "" ? null : drawn
  const row = step.querySelector<HTMLElement>(".block-buttons")
  const buttons = [...(row?.querySelectorAll("button") ?? [])]
  // A row with none waits for the next one.
  const seen = buttons.length === 0 || buttons.some(({ dataset }) => dataset["stop"] !== "unseen")
  return [
    redrawn(held),
    inField(field),
    step.dataset["folded"] === "true" ? step.querySelector<HTMLElement>(".block-fold") : null,
    lineFirst ? line : null,
    seen ? row : null,
    line,
    step,
  ]
}

const mayHide = ({ type }: MutationRecord): boolean => type === "attributes"

let handing = false

/** Whether the focus that is arriving was handed on, and not moved there by the person. */
export const isHandedFocus = (): boolean => handing

// The focus events are sent within the call.
function handTo(element: HTMLElement): boolean {
  handing = true
  const took = lendFocus(element)
  handing = false
  return took
}

/** One owner for the page of where the focus goes when what had it in a step goes away. A sign-in block hands on its own. */
export function followStepFocus(page: Document): () => void {
  let last: Held | undefined
  const changed = (records: ReadonlyArray<MutationRecord>) => {
    if (last === undefined) return
    const { control } = last
    const active = page.activeElement
    if (active === control && !records.some(mayHide)) return
    const free = active === null || active === page.body
    if (isShown(control)) {
      // The browser took it as the control was disabled, and doesn't give it back.
      const toggled = records.some(({ attributeName }) => attributeName === "disabled")
      if (toggled && free && !control.matches(":disabled")) handTo(control)
      return
    }
    if (!free && active !== control) return
    ignoreHeldKey(PRESSES)
    waysFrom(last).some((way) => way != null && isShown(way) && handTo(way))
    // A window behind another tells of no focus that moves.
    hold(heldBy(page.activeElement))
  }
  const observer = new MutationObserver(changed)
  const hold = (next: Held | undefined) => {
    if (next?.step !== last?.step) {
      observer.disconnect()
      if (next !== undefined)
        observer.observe(next.step, { childList: true, subtree: true, attributeFilter: HIDING })
    }
    last = next
  }
  const focused = ({ target }: Event) => hold(heldBy(target))
  // Chromium tells of a control that goes just before it is gone, and the same of a click on nothing.
  const left = () =>
    queueMicrotask(() => {
      if (last === undefined || page.activeElement === last.control) return
      if (isShown(last.control) && !last.control.matches(":disabled")) hold(undefined)
    })
  // A person who does anything while the control can't have the focus has moved on.
  const acted = (event: KeyboardEvent | PointerEvent) => {
    if (last === undefined || ("repeat" in event && event.repeat)) return
    if (page.activeElement !== last.control || last.control.matches(":disabled")) hold(undefined)
  }
  page.addEventListener("pointerdown", acted, true)
  page.addEventListener("keydown", acted, true)
  // Captured: what React draws as the focus moves would else come first, and pull the focus back.
  page.addEventListener("focusin", focused, true)
  page.addEventListener("focusout", left, true)
  hold(heldBy(page.activeElement))
  return () => {
    observer.disconnect()
    page.removeEventListener("focusin", focused, true)
    page.removeEventListener("focusout", left, true)
    page.removeEventListener("pointerdown", acted, true)
    page.removeEventListener("keydown", acted, true)
  }
}
