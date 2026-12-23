export const DIALOG = '[role="dialog"], [role="alertdialog"]'

const KEEPS = "data-keeps-focus"

/** For what takes the focus from an open dialog on purpose: the dialog closes and leaves it there. */
export const KEEPS_FOCUS = { [KEEPS]: "" } as const

const OVER = "data-over-others"

/** For a dialog that opens over whatever is open, which stays open below it. */
export const OVER_OTHERS = { [OVER]: "" } as const

export const overOthers = (element: Element | null): boolean =>
  element?.closest(`[${OVER}]`) != null

export const overOthersUp = (): boolean =>
  globalThis.document?.querySelector(`[${OVER}][role="dialog"]:not([data-state="closed"])`) != null

export const keepsFocus = (element: Element | null): boolean =>
  element?.closest(`${DIALOG}, [role="menu"], [${KEEPS}]`) != null

export const onThePage = (element: Element | null): boolean =>
  element !== null && element !== document.body && element.isConnected

/** In a dialog or a menu that is fading out. */
const inClosing = (element: Element): boolean =>
  element.closest(`${DIALOG}, [role="menu"]`)?.getAttribute("data-state") === "closed"

const openersIn = new WeakMap<Element, () => ReadonlyArray<Element>>()

/** For a box whose button Radix doesn't know: what gets the focus once the box is gone, best first. */
export function setOpeners(box: Element, openers: () => ReadonlyArray<Element>): void {
  openersIn.set(box, openers)
}

const buttonOf = (box: Element): Element | undefined =>
  box.id === ""
    ? undefined
    : [...box.ownerDocument.querySelectorAll("[aria-controls]")].find(
        (each) => each.getAttribute("aria-controls") === box.id && !box.contains(each),
      )

/** The element, then what opened the menu, box or dialog it is in, and so on out to the page. */
export function openersOf(element: Element): ReadonlyArray<Element> {
  for (let box: Element | null = element; box !== null; box = box.parentElement) {
    const openers = openersIn.get(box)?.()
    if (openers !== undefined) return [element, ...openers]
    const button = buttonOf(box)
    if (button !== undefined) return [element, ...openersOf(button)]
  }
  return [element]
}

/** The first of them that is still there, else the first of all. */
export function openerLeft(openers: ReadonlyArray<Element>): HTMLElement | null {
  const left = openers.find((each) => onThePage(each) && !inClosing(each)) ?? openers[0]
  return left instanceof HTMLElement ? left : null
}
