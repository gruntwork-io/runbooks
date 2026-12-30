import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react"
import { flushSync } from "react-dom"
import { openersOf, setOpeners } from "@runbooks/ui/openers"
import { isDrawn } from "../find/matches.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { flash } from "../issues.tsx"
import { lendFocus } from "../lendFocus.ts"
import type { WindowCommands } from "../palette/windowCommands.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { rowIn } from "./keptFocus.ts"
import { buttonAt, type PanelAsked, type PanelStands } from "./open.ts"

const PANEL = ".contents-panel"
const ICON = ".contents-show"
const BUTTONS = "button[data-contents]"

const find = (selector: string) => globalThis.document.querySelector<HTMLElement>(selector)

const takes = (element: Element | null | undefined, ringed: boolean): boolean =>
  element instanceof HTMLElement && isDrawn(element) && lendFocus(element, ringed)

/** The icon in the panel's place, else the Contents of Files or the chapter bar, the count, or the Menu. */
function focusWayBack(ringed: boolean): void {
  const ways = [
    find(ICON),
    buttonAt("files"),
    buttonAt("bar"),
    buttonAt("header"),
    find(".header-menu"),
  ]
  ways.find((each) => takes(each, ringed))
}

function rowAt(key: string | undefined): HTMLElement | undefined {
  const panel = find(PANEL)
  if (panel === null) return undefined
  return rowIn(panel, key) ?? panel.querySelector<HTMLElement>("[data-key]") ?? undefined
}

const outside = (target: EventTarget | null): target is Element =>
  target instanceof Element && target.closest(PANEL) === null

interface From {
  readonly element: HTMLElement
  readonly by: PanelAsked
}

/** Call it before whatever else moves a focus that a change of layout lost. */
export function usePanelFocus(
  commands: WindowCommands | undefined,
  stands: PanelStands,
  draw: (open: boolean) => void,
) {
  /** Who asked for the change that is being drawn. "left": the reader turned to something else. */
  const asked = useRef<PanelAsked | "left">(undefined)
  /** Where the focus was before the panel opened. A dialog over the page gives the focus back. */
  const from = useRef<From>(undefined)
  const inside = useRef(false)
  // Kept here: the browser may have put the focus on the body before the change can be seen.
  const had = useRef<Element | null>(null)
  const was = useRef(stands)
  useEffect(() => {
    const leftList = (target: EventTarget | null) => {
      if (was.current === "over" || !(target instanceof Element)) return
      if (target.closest('.contents-list, [role="dialog"]') === null) from.current = undefined
    }
    const focused = ({ target }: FocusEvent) => {
      had.current = target instanceof Element ? target : null
      leftList(target)
    }
    const pressed = ({ target }: MouseEvent) => {
      had.current = null
      leftList(target)
    }
    document.addEventListener("focusin", focused)
    document.addEventListener("mousedown", pressed, true)
    return () => {
      document.removeEventListener("focusin", focused)
      document.removeEventListener("mousedown", pressed, true)
    }
  }, [])

  useLayoutEffect(() => {
    const before = was.current
    if (before === stands) return
    was.current = stands
    const by = asked.current
    asked.current = undefined
    if (stands !== "away") {
      inside.current = false
      if (by !== undefined || before === "over" || commands === undefined) return
      const last = had.current
      const onButton =
        last !== null &&
        last.matches(`[data-contents="bar"], ${ICON}`) &&
        (document.activeElement === last || document.activeElement === document.body)
      if (!onButton || takes(find('[data-testid="runbook-progress-count"]'), false)) return
      rowAt(commands.published.get().contents?.here())?.focus()
      return
    }
    const icon = find(ICON)
    if (before === "beside" && by === undefined && icon !== null) flash(icon, "info", "0px")
    const back = from.current
    const hadFocus = inside.current
    from.current = undefined
    inside.current = false
    const closed = by === "key" || by === "press"
    if (by === "left" || !(hadFocus || (closed && before === "over"))) return
    ignoreHeldKey()
    const ringed = by === "key"
    const returns = closed && (before === "over" || (ringed && back?.by === "key"))
    if (returns && back?.element.isConnected === true && takes(back.element, ringed)) return
    focusWayBack(ringed)
  }, [stands, commands])

  const change = (by: PanelAsked, open: boolean) => {
    ignoreHeldKey()
    ignoreRepeatedClicks()
    asked.current = by
    flushSync(() => draw(open))
    asked.current = undefined
  }
  const close = (by: PanelAsked) => change(by, false)
  const open = (by: PanelAsked) => {
    if (commands === undefined) return
    const here = commands.published.get().contents?.here()
    if (stands === "away") {
      const active = document.activeElement
      from.current =
        active instanceof HTMLElement && active !== document.body
          ? { element: active, by }
          : undefined
      change(by, true)
    } else {
      ignoreHeldKey()
      ignoreRepeatedClicks()
      const panel = find(PANEL)
      if (panel !== null) flash(panel, "info")
    }
    rowAt(here)?.focus(by === "key" ? { focusVisible: true } : {})
  }

  const leave = useEffectEvent(() => {
    asked.current = "left"
    draw(false)
  })
  const escape = useEffectEvent(() => close("key"))
  // Not a passive effect: these would hear the focus move as the panel closes.
  useLayoutEffect(() => {
    const panel = find(PANEL)
    if (panel !== null)
      setOpeners(panel, () => [
        ...(from.current === undefined ? [] : openersOf(from.current.element)),
        ...[buttonAt("header"), find(".header-menu")]
          .filter((each) => each !== null)
          .filter(isDrawn),
      ])
    if (stands !== "over") return
    // The buttons that go into the panel take the focus as they are pressed.
    let button: Element | null = null
    const pressed = ({ target }: MouseEvent) => {
      if (!outside(target)) return
      button = target.closest(BUTTONS)
      if (button === null) leave()
    }
    const focused = ({ target }: FocusEvent) => {
      if (!outside(target)) button = null
      else if (target !== button) leave()
    }
    const keyed = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      escape()
    }
    // An embedded page takes the focus with no focusin here. So does another app, which leaves it where it was.
    const blurred = () => {
      if (document.activeElement?.matches("webview") === true) leave()
    }
    document.addEventListener("mousedown", pressed, true)
    document.addEventListener("focusin", focused)
    document.addEventListener("keydown", keyed)
    window.addEventListener("blur", blurred)
    return () => {
      document.removeEventListener("mousedown", pressed, true)
      document.removeEventListener("focusin", focused)
      document.removeEventListener("keydown", keyed)
      window.removeEventListener("blur", blurred)
    }
  }, [stands])

  return {
    open,
    close,
    goneWithFocus: (): void => {
      inside.current = true
    },
  }
}
