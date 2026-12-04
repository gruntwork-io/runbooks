/**
 * The bar that says a runbook has issues, as today's
 * ErrorSummaryBanner.tsx: floating under the title bar, it counts the
 * configuration errors of the runbook's misconfigured blocks and its
 * warnings, copies them, and goes to each place the page shows one, in
 * page order (Show details, then Next issue), back to the first after the
 * last. Each misconfigured block still shows its own errors in its frame
 * (frame.tsx), and the warnings their list (runbook.tsx): those are the
 * places it goes to.
 */
import { Effect } from "effect"
import { AlertTriangle, CheckIcon, Copy, XCircle } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { DocumentView } from "@runbooks/core/protocol"
import { FIND_IGNORE } from "./find/matches.ts"
import { place } from "./place.ts"

/** The class of a misconfigured frame's list of errors (frame.tsx): a place the bar goes to. */
export const BLOCK_ERRORS_CLASS = "block-errors"

/** The class of the runbook's list of warnings (runbook.tsx): the other place the bar goes to. */
export const WARNINGS_CLASS = "warnings"

/** The places the page shows an issue: the warnings' list, and each misconfigured frame's errors. */
const ISSUE_PLACES = `.${WARNINGS_CLASS}, .${BLOCK_ERRORS_CLASS}`

/** How long Copied! shows, as today's. */
const COPIED_FOR_MS = 2_000

/** Where the details link went last: the nth of the places, and how many there were. */
interface Shown {
  readonly position: number
  readonly total: number
  /** How many issues there were then: the count goes once that changes. */
  readonly issues: number
}

/** The element a place stands for: a misconfigured block's frame, or the warnings' list. */
const targetOf = (spot: Element): Element => spot.closest(".block") ?? spot

/** The index of the first place after the one shown last, or the first. */
function nextIndex(places: ReadonlyArray<Element>, last: Element | null): number {
  if (last?.isConnected !== true) return 0
  const index = places.findIndex(
    (spot) => (last.compareDocumentPosition(spot) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  )
  return index === -1 ? 0 : index
}

/** Outlines `element` for a moment, as today's, so it stands out where it lands. */
function flash(element: Element, error: boolean) {
  // jsdom has no animations.
  if (typeof element.animate !== "function") return
  const outline = `3px solid var(${error ? "--color-destructive" : "--color-warning"})`
  element.animate(
    [
      { outline, outlineOffset: "3px" },
      { outline, outlineOffset: "3px", offset: 0.6 },
      { outline: "3px solid transparent", outlineOffset: "3px" },
    ],
    { duration: 1800, easing: "ease-out" },
  )
}

export function IssuesBar({
  document: shown,
  runbook,
}: {
  readonly document: DocumentView
  /** The runbook's path, which each issue's place is relative to. */
  readonly runbook: string
}) {
  const [copied, setCopied] = useState(false)
  const [went, setWent] = useState<Shown | undefined>(undefined)
  const last = useRef<Element | null>(null)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_FOR_MS)
    return () => clearTimeout(timer)
  }, [copied])

  const errors = shown.blocks.flatMap((block) =>
    block._tag === "Misconfigured"
      ? block.errors.map(
          (error) => `[${block.tag}] ${place(error.location, runbook)}: ${error.message}`,
        )
      : [],
  )
  const warnings = shown.warnings.map(
    (warning) => `${place(warning.location, runbook)}: ${warning.message}`,
  )
  const issues = errors.length + warnings.length
  if (issues === 0) return null

  const copy = () =>
    Effect.runFork(
      Effect.tryPromise(() =>
        navigator.clipboard.writeText([...errors, ...warnings].join("\n")),
      ).pipe(
        Effect.matchEffect({
          onSuccess: () => Effect.sync(() => setCopied(true)),
          onFailure: (cause) => Effect.logWarning("The issues were not copied.", cause),
        }),
      ),
    )

  const showNext = () => {
    const places = [...window.document.querySelectorAll(ISSUE_PLACES)]
    const index = nextIndex(places, last.current)
    const next = places[index]
    if (next === undefined) return
    last.current = next
    const target = targetOf(next)
    target.scrollIntoView({ behavior: "smooth", block: "center" })
    flash(target, next.classList.contains(BLOCK_ERRORS_CLASS))
    setWent({ position: index + 1, total: places.length, issues })
  }

  // Once the link has gone to one of several, it counts them.
  const cycling = went !== undefined && went.total > 1 && went.issues === issues
  const hasErrors = errors.length > 0
  return (
    <div className="issues" data-errors={hasErrors ? "" : undefined} role="status" {...FIND_IGNORE}>
      <span className="issues-title">This runbook has issues:</span>
      <span className="issues-counts">
        {hasErrors ? (
          <span className="issues-errors">
            <XCircle aria-hidden="true" />
            {`${errors.length} ${errors.length === 1 ? "error" : "errors"}`}
          </span>
        ) : null}
        {warnings.length > 0 ? (
          <span className="issues-warnings">
            <AlertTriangle aria-hidden="true" />
            {`${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}`}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        className="issues-copy"
        data-copied={copied ? "" : undefined}
        title="Copy all errors to clipboard"
        onClick={copy}
      >
        {copied ? <CheckIcon aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? "Copied!" : "Copy"}
      </button>
      <span className="issues-details">
        {cycling ? (
          <span className="issues-position">{`${went.position} of ${went.total}`}</span>
        ) : null}
        <button
          type="button"
          title="Scroll to where the next error or warning shows"
          onClick={showNext}
        >
          {cycling ? "Next issue" : "Show details"}
        </button>
      </span>
    </div>
  )
}
