import { useEffect, useLayoutEffect, useRef } from "react"
import { flushSync } from "react-dom"
import { isDrawn } from "../find/matches.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { lendFocus } from "../lendFocus.ts"
import type { WindowCommands } from "../palette/windowCommands.ts"
import { rowIn } from "./keptFocus.ts"
import { buttonAt, closeContents, type PanelToggle } from "./open.ts"

const takes = (element: Element | null | undefined, ringed: boolean): boolean =>
  element instanceof HTMLElement && isDrawn(element) && lendFocus(element, ringed)

/** The chapter bar's Contents, else the count, else the header's Contents. */
function focusContentsButton(ringed: boolean): void {
  if (takes(buttonAt("bar"), ringed) || takes(buttonAt("header"), ringed)) return
  takes(globalThis.document.querySelector(".header-menu"), ringed)
}

function rowAt(key: string | undefined): HTMLElement | undefined {
  const panel = globalThis.document.querySelector<HTMLElement>(".contents-panel")
  if (panel === null) return undefined
  return rowIn(panel, key) ?? panel.querySelector<HTMLElement>("[data-key]") ?? undefined
}

/**
 * Where the focus goes as the panel comes and goes. Call it before whatever else moves a focus that
 * a change of layout lost.
 */
export function usePanelFocus(commands: WindowCommands | undefined, shown: boolean) {
  const asked = useRef<PanelToggle>(undefined)
  // Where the focus was before a key opened the panel. A dialog over the page gives the focus back.
  const from = useRef<HTMLElement>(undefined)
  const inside = useRef(false)
  // Kept here: the browser may have put the focus on the body before the change can be seen.
  const had = useRef<Element | null>(null)
  useEffect(() => {
    const leftList = (target: EventTarget | null) => {
      if (target instanceof Element && target.closest('.contents-list, [role="dialog"]') === null)
        from.current = undefined
    }
    const focused = ({ target }: FocusEvent) => {
      had.current = target instanceof Element ? target : null
      leftList(target)
    }
    const pressed = ({ target }: PointerEvent) => {
      had.current = null
      leftList(target)
    }
    document.addEventListener("focusin", focused)
    document.addEventListener("pointerdown", pressed, true)
    return () => {
      document.removeEventListener("focusin", focused)
      document.removeEventListener("pointerdown", pressed, true)
    }
  }, [])

  const was = useRef(shown)
  useLayoutEffect(() => {
    if (was.current === shown) return
    was.current = shown
    const by = asked.current
    if (!shown) {
      if (!inside.current) return
      inside.current = false
      ignoreHeldKey()
      const ringed = by === "key"
      if (ringed && takes(from.current?.isConnected ? from.current : null, ringed)) return
      return focusContentsButton(ringed)
    }
    inside.current = false
    if (by !== undefined || commands === undefined) return
    const { contentsMenu, published } = commands
    const menuOpen = contentsMenu.get().place !== undefined
    const last = had.current
    const onButton =
      last !== null &&
      (last.matches('[data-contents="bar"]') || last.closest(".contents-menu") !== null) &&
      (document.activeElement === last || document.activeElement === document.body)
    if (menuOpen) closeContents(contentsMenu)
    if (!menuOpen && !onButton) return
    const count = document.querySelector('[data-testid="runbook-progress-count"]')
    if (takes(count, false)) return
    rowAt(published.get().contents?.here())?.focus()
  }, [shown, commands])

  return {
    /** Draws the panel opened or closed by `choose`, with the focus where it belongs. */
    toggle: (by: PanelToggle, choose: (open: boolean) => void) => {
      if (commands === undefined) return
      ignoreHeldKey()
      const open = !shown
      const active = document.activeElement
      if (open)
        from.current =
          by === "key" && active instanceof HTMLElement && active !== document.body
            ? active
            : undefined
      const here = open ? commands.published.get().contents?.here() : undefined
      asked.current = by
      flushSync(() => choose(open))
      asked.current = undefined
      if (open) rowAt(here)?.focus(by === "key" ? { focusVisible: true } : {})
    },
    goneWithFocus: (): void => {
      inside.current = true
    },
  }
}
