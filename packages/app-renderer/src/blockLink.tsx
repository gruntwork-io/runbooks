/**
 * A link to a block's frame, as the old app's `BlockLink` is: the frame's
 * element id, a scroll that brings the frame to the middle of the window,
 * and the link itself, which the frame's "Waiting for:" list and the
 * page's notes draw. A frame on a page of the runbook the window hides
 * (`pages.tsx`) shows its page first.
 */
import { createContext, useContext } from "react"

/**
 * The runbook's pages, as a link sees them (`pages.tsx`): `show` shows the
 * hidden page that holds the element `id` names, then scrolls the element
 * into view, as `position` says; it says whether it did. It shows nothing
 * for an element on the page shown, or on no page. With no pages, nothing
 * is hidden.
 */
export interface Pages {
  readonly show: (id: string, position: ScrollLogicalPosition) => boolean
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

/** A block's id: a link that scrolls to its frame, or its text when the page draws none. */
export function BlockLink({
  block,
  onPage,
}: {
  readonly block: string
  readonly onPage: ReadonlySet<string>
}) {
  const pages = useContext(PagesContext)
  if (!onPage.has(block)) return <code className="block-link">{block}</code>
  return (
    <a
      href={`#${frameId(block)}`}
      className="block-link"
      onClick={(event) => {
        event.preventDefault()
        if (!pages.show(frameId(block), "center"))
          scrollToBlock(event.currentTarget.ownerDocument, block)
      }}
    >
      {block}
    </a>
  )
}
