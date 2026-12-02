/**
 * A link to a block's frame, as the old app's `BlockLink` is: the frame's
 * element id, a scroll that brings the frame to the middle of the window,
 * and the link itself, which the frame's "Waiting for:" list, the page's
 * notes and a form's waiting chip draw. Following it moves focus to the
 * frame too, as the brief for ruling 2c asks of the waiting chip, so a
 * person at the keyboard goes on from the block the link names; today's
 * scrolls only. A frame on a page of the runbook the window hides
 * (`pages.tsx`) shows its page first.
 */
import { createContext, type ReactNode, useContext } from "react"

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
 * Focuses a block's frame, which takes focus from a script alone (`tabindex`
 * -1, set the first time), without a scroll of its own: the link's brings
 * it into view.
 */
export function focusFrame(frame: HTMLElement) {
  if (!frame.hasAttribute("tabindex")) frame.tabIndex = -1
  frame.focus({ preventScroll: true })
}

/**
 * A block's id: a link that scrolls to its frame and focuses it, or its
 * text when the page draws none. A caller may draw it as its own: what it
 * shows (`children`, the id unless given), its classes (`className`,
 * `block-link` unless given), what shows on hover (`title`) and its name
 * (`label`, its text unless given).
 */
export function BlockLink({
  block,
  onPage,
  children,
  className = "block-link",
  title,
  label,
}: {
  readonly block: string
  readonly onPage: ReadonlySet<string>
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
        if (pages.show(frameId(block), "center", true)) return
        const document = event.currentTarget.ownerDocument
        scrollToBlock(document, block)
        const frame = document.getElementById(frameId(block))
        if (frame !== null) focusFrame(frame)
      }}
    >
      {children ?? block}
    </a>
  )
}
