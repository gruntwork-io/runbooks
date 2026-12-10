import { createContext, type ReactNode, useContext } from "react"
import { tellJumped } from "./jumps.ts"

export interface Pages {
  readonly show: (id: string, position: ScrollLogicalPosition, focus: boolean) => boolean
}

export const PagesContext = createContext<Pages>({ show: () => false })

export const frameId = (block: string): string => `runbook-block-${block}`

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

/** A tabindex makes a click anywhere inside the frame focus it, so it lasts only until blur. */
export function focusFrame(frame: HTMLElement) {
  if (!frame.hasAttribute("tabindex")) {
    frame.tabIndex = -1
    frame.addEventListener("blur", () => frame.removeAttribute("tabindex"), { once: true })
  }
  frame.focus({ preventScroll: true })
}

export type FocusOnGo = "always" | "across-pages" | "never"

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
