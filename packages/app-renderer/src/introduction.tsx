import { ChevronDown, ChevronRight } from "lucide-react"
import type { ReactNode } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { AwayContext } from "./announced.tsx"
import { FIND_IGNORE } from "./find/matches.ts"
import type { Introduction } from "./markdown.tsx"
import { ScriptText } from "./scriptText.tsx"

/** The folded part around a node, which a jump or Find can open. */
export function foldedAround(node: Node): Element | null {
  const element = node instanceof Element ? node : node.parentElement
  return element?.closest(".runbook-intro[data-find-opens][hidden]") ?? null
}

interface Folding {
  readonly name: string | undefined
  /** Whether the chapter shown is one that folds the introduction. */
  readonly later: boolean
  readonly open: boolean
  readonly toggle: () => void
}

/** The root's parts, with each run of the introduction held where a later chapter can hide it. */
export function arrangeIntroduction(
  parts: ReactNode[],
  { runs, titleOnly, headed }: Introduction,
  { name, later, open, toggle }: Folding,
): ReactNode[] {
  const arranged: ReactNode[] = []
  let from = 0
  for (const [run, [start, end]] of runs.entries()) {
    arranged.push(...parts.slice(from, start))
    if (run === 0 && later)
      arranged.push(
        <IntroductionLine
          key="introduction"
          name={name}
          titleOnly={titleOnly}
          headed={headed}
          open={open}
          toggle={toggle}
        />,
      )
    arranged.push(
      <div
        key={`introduction:${start}`}
        className="runbook-intro"
        data-testid="runbook-intro"
        data-find-opens={titleOnly ? undefined : ""}
        hidden={later && (titleOnly || !open)}
      >
        <AwayContext value={later && (titleOnly || !open)}>{parts.slice(start, end)}</AwayContext>
      </div>,
    )
    if (run === runs.length - 1 && later && open && !titleOnly)
      arranged.push(
        <div
          key="introduction-end"
          className="runbook-intro-end"
          data-testid="runbook-intro-end"
        />,
      )
    from = end
  }
  arranged.push(...parts.slice(from))
  return arranged
}

function IntroductionLine({
  name,
  titleOnly,
  headed,
  open,
  toggle,
}: {
  readonly name: string | undefined
  readonly titleOnly: boolean
  readonly headed: boolean
  readonly open: boolean
  readonly toggle: () => void
}) {
  // The page keeps one first-level heading: the text's own while it shows.
  const Title = open && headed && !titleOnly ? "span" : "h1"
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div
      className="runbook-intro-line"
      data-testid="runbook-intro-line"
      {...(titleOnly ? {} : FIND_IGNORE)}
    >
      {name === undefined ? null : (
        <Title
          className="runbook-intro-title"
          data-testid="runbook-intro-title"
          onPointerEnter={({ currentTarget }) => {
            const cut = currentTarget.scrollWidth > currentTarget.clientWidth
            currentTarget.title = cut ? markedOneLine(name) : ""
          }}
        >
          <ScriptText text={name} oneLine />
        </Title>
      )}
      {titleOnly ? null : (
        <>
          {name === undefined ? null : <span aria-hidden="true">›</span>}
          <button
            type="button"
            className="runbook-intro-button"
            aria-expanded={open}
            title={open ? "Hide the introduction" : "Show the introduction"}
            onClick={toggle}
          >
            Introduction
            <Chevron aria-hidden="true" />
          </button>
        </>
      )}
    </div>
  )
}
