import { useEffect, useLayoutEffect, useRef } from "react"
import { inFoot } from "../contents/open.ts"
import { isDrawn } from "../find/matches.ts"

const takesFocus = (element: Element | null): boolean => {
  if (!(element instanceof HTMLElement) || element === document.body) return false
  element.focus({ preventScroll: true })
  return document.activeElement === element
}

/** The Files button, or the Menu where the header is too narrow to draw it. */
export function focusFilesButton(): void {
  if (!takesFocus(document.querySelector(".header-files")))
    takesFocus(document.querySelector(".header-menu"))
}

/** What opened Files over the runbook, to give the focus back to. */
export function makeOpener() {
  let opener: Element | null = null
  return {
    keep: () => {
      opener = document.activeElement
    },
    forget: () => {
      opener = null
    },
    giveBack: () => {
      if (!takesFocus(opener)) focusFilesButton()
    },
  }
}

/** Where a change of width takes away what had the focus, the Files button gets it. */
export function useFocusAcross(wide: boolean): void {
  // Kept here: the browser may have put the focus on the body before the change can be seen.
  const had = useRef<Element | null>(null)
  useEffect(() => {
    const focused = ({ target }: FocusEvent) => {
      had.current = target instanceof Element ? target : null
    }
    const pressed = () => {
      had.current = null
    }
    document.addEventListener("focusin", focused)
    document.addEventListener("pointerdown", pressed, true)
    return () => {
      document.removeEventListener("focusin", focused)
      document.removeEventListener("pointerdown", pressed, true)
    }
  }, [])
  const was = useRef(wide)
  useLayoutEffect(() => {
    if (was.current === wide) return
    was.current = wide
    const last = had.current
    if (last !== null && !(last.isConnected && isDrawn(last)) && !inFoot(last)) focusFilesButton()
  }, [wide])
}
