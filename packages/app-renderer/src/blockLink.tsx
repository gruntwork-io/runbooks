import { createContext, type ReactNode, useContext } from "react"
import { tellJumped } from "./jumps.ts"
import { lendFocus } from "./lendFocus.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { bringIntoView } from "./scrolling.ts"
import { ScriptText } from "./scriptText.tsx"
import { useStepNames } from "./following.ts"

/** An element, its id, or the index of a step's or a chapter's block. */
export type Target = string | number | HTMLElement

export interface Pages {
  readonly show: (target: Target, position: ScrollLogicalPosition, focus: boolean) => boolean
}

export function elementOf(document: Document, target: Target): HTMLElement | null {
  if (typeof target === "string") return document.getElementById(target)
  if (typeof target === "number")
    return document.querySelector<HTMLElement>(`[data-block-index="${target}"]`)
  return target.isConnected ? target : null
}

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
  ignoreRepeatedClicks()
  const frame = document.getElementById(frameId(block))
  if (!show(frameId(block), "center", focus !== "never")) {
    scrollToBlock(document, block)
    if (focus === "always" && frame !== null) lendFocus(frame)
  }
  if (frame !== null) tellJumped(frame)
}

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
  const name = useStepNames()(block)
  const text = children ?? <ScriptText text={name} oneLine />
  if (!onPage.has(block))
    return (
      <span className={className} title={title}>
        {text}
      </span>
    )
  return (
    <a
      href={`#${frameId(block)}`}
      className={className}
      title={title}
      aria-label={label}
      onClick={(event) => {
        event.preventDefault()
        goToBlock(pages.show, event.currentTarget.ownerDocument, block, "always")
      }}
    >
      {text}
    </a>
  )
}
