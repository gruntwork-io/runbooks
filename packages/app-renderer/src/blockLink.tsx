/**
 * A link to a block's frame, as the old app's `BlockLink` is: the frame's
 * element id, a scroll that brings the frame to the middle of the window,
 * and the link itself, which the frame's "Waiting for:" list, the page's
 * notes and a form's waiting chip draw. On the page shown it scrolls only,
 * as 0.35 and earlier did; a form's waiting chip moves focus to the frame
 * too (`focus`), this app's own choice, so a person at the keyboard goes on
 * from the block the chip waits for. A frame on a page of the runbook the
 * window hides (`pages.tsx`) shows its page first, and takes focus: the
 * page the link was on is hidden by it, and focus would fall to nothing.
 */
import { createContext, type ReactNode, useContext } from "react"
import { tellJumped } from "./jumps.ts"

/**
 * The runbook's pages, as a link sees them (`pages.tsx`): `show` shows the
 * hidden page that holds the element `id` names, then scrolls the element
 * into view, as `position` says, and focuses it (`focusFrame`) when `focus`
 * is true; it says whether it did. It shows nothing for an element on the
 * page shown, or on no page. With no pages, nothing is hidden.
 */
export interface Pages {
  readonly show: (id: string, position: ScrollLogicalPosition, focus: boolean) => boolean
}

export const PagesContext = createContext<Pages>({ show: () => false })

/** The element id of a block's frame, which a link to the block scrolls to. */
export const frameId = (block: string): string => `runbook-block-${block}`

/** Scrolls the frame of `block` to the middle of the window, as the old app's `BlockLink` does. */
export function scrollToBlock(
  document: {
    readonly getElementById: (
      id: string,
    ) => { readonly scrollIntoView: (options: ScrollIntoViewOptions) => void } | null
  },
  block: string,
) {
  document.getElementById(frameId(block))?.scrollIntoView({ behavior: "smooth", block: "center" })
}

/**
 * Focuses a block's frame, without a scroll of its own: the link's brings
 * it into view. A frame takes focus from a script alone (`tabindex` -1)
 * until focus leaves it, so a click inside it later focuses nothing it
 * would not.
 */
export function focusFrame(frame: HTMLElement) {
  if (!frame.hasAttribute("tabindex")) {
    frame.tabIndex = -1
    frame.addEventListener("blur", () => frame.removeAttribute("tabindex"), { once: true })
  }
  frame.focus({ preventScroll: true })
}

/**
 * When a go to a block's frame focuses it: `always`, as a waiting chip's
 * does; `across-pages`, only when it shows another page, as a link's does,
 * the link's own page being hidden by it; `never`, as a control that keeps
 * its own focus does, such as the progress count.
 */
export type FocusOnGo = "always" | "across-pages" | "never"

/**
 * Brings the frame of `block` to the middle of the window, as a link to it
 * does: `show` shows the hidden page that holds it first (`Pages.show`),
 * and the frame takes focus as `focus` says. It tells the window it jumped
 * there (`tellJumped`).
 */
export function goToBlock(
  show: Pages["show"],
  document: Document,
  block: string,
  focus: FocusOnGo,
): void {
  const frame = document.getElementById(frameId(block))
  if (!show(frameId(block), "center", focus !== "never")) {
    scrollToBlock(document, block)
    if (focus === "always" && frame !== null) focusFrame(frame)
  }
  if (frame !== null) tellJumped(frame)
}

/**
 * A block's id: a link that scrolls to its frame, and focuses it when
 * `focus` says so, or when it shows another page, or its text when the page
 * draws no frame for it, or hides the one it draws (`onPage`). A caller may
 * draw it as its own: what
 * it shows (`children`, the id unless given), its classes (`className`,
 * `block-link` unless given), what shows on hover (`title`) and its name
 * (`label`, its text unless given).
 */
export function BlockLink({
  block,
  onPage,
  focus = false,
  children,
  className = "block-link",
  title,
  label,
}: {
  readonly block: string
  readonly onPage: ReadonlySet<string>
  readonly focus?: boolean
  readonly children?: ReactNode
  readonly className?: string
  readonly title?: string
  readonly label?: string
}) {
  const pages = useContext(PagesContext)
  if (!onPage.has(block))
    return (
      <code className={className} title={title}>
        {children ?? block}
      </code>
    )
  return (
    <a
      href={`#${frameId(block)}`}
      className={className}
      title={title}
      aria-label={label}
      onClick={(event) => {
        event.preventDefault()
        goToBlock(
          pages.show,
          event.currentTarget.ownerDocument,
          block,
          focus ? "always" : "across-pages",
        )
      }}
    >
      {children ?? block}
    </a>
  )
}
