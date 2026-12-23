import { createContext, type ReactNode, useContext } from "react"
import { tellJumped } from "./jumps.ts"
import { lendFocus } from "./lendFocus.ts"
import { bringIntoView } from "./scrolling.ts"

export type Target = string | number

export interface Pages {
  readonly show: (target: Target, position: ScrollLogicalPosition, focus: boolean) => boolean
}

export const elementOf = (document: Document, target: Target): HTMLElement | null =>
  typeof target === "string"
    ? document.getElementById(target)
    : document.querySelector<HTMLElement>(`[data-block-index="${target}"]`)

export const PagesContext = createContext<Pages>({ show: () => false })

export const frameId = (block: string): string => `runbook-block-${block}`

export function scrollToBlock(document: Document, block: string) {
  const frame = document.getElementById(frameId(block))
  if (frame !== null) bringIntoView(frame, "center")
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
    if (focus === "always" && frame !== null) lendFocus(frame)
  }
  if (frame !== null) tellJumped(frame)
}

export function goToStep(
  show: Pages["show"],
  document: Document,
  index: number,
  focus: boolean,
): HTMLElement | null {
  const frame = elementOf(document, index)
  if (!show(index, "center", focus)) {
    frame?.scrollIntoView({ behavior: "smooth", block: "center" })
    if (focus && frame !== null) lendFocus(frame)
  }
  if (frame !== null) tellJumped(frame)
  return frame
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
