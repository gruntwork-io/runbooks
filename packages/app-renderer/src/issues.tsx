import { AlertTriangle, CheckIcon, ChevronDown, ChevronUp, Copy, XCircle } from "lucide-react"
import { Option, Schema } from "effect"
import { useContext, useId, useState } from "react"
import {
  BlockId,
  type DocumentView,
  didYouMean,
  fileIn,
  groupIssues,
  type IssueGroup,
  issueSpots,
  issueWhere,
  tallyProblems,
} from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { frameId, goToBlock, PagesContext } from "./blockLink.tsx"
import { FIND_IGNORE } from "./find/matches.ts"

export const BLOCK_ERRORS_CLASS = "block-errors"

export const WARNINGS_CLASS = "warnings"

const MAX_LINES_SHOWN = 5

interface Spot {
  readonly label: string
  readonly block: string | undefined
}

const decodeBlockId = Schema.decodeUnknownOption(BlockId)

function spotsOf(group: IssueGroup, runbook: string): ReadonlyArray<Spot> {
  return issueSpots(group).map(({ file, line, block }) => ({
    label: file === runbook ? `line ${line}` : `${fileIn(file, runbook)}:${line}`,
    block: block?.id === undefined ? undefined : Option.getOrUndefined(decodeBlockId(block.id)),
  }))
}

export function flash(
  element: Element,
  tone: "info" | "destructive" | "warning",
  // A small heading has no room below its letters, so most of its flash is outside.
  outlineOffset = /^H[3-6]$/.test(element.tagName) ? "-1px" : "-3px",
) {
  if (typeof element.animate !== "function") return
  const outline = `3px solid var(--color-${tone})`
  element.animate(
    [
      { outline, outlineOffset },
      { outline, outlineOffset, offset: 0.6 },
      { outline: "3px solid transparent", outlineOffset },
    ],
    { duration: 1800, easing: "ease-out" },
  )
}

const counted = (n: number, noun: string): string => `${n} ${n === 1 ? noun : `${noun}s`}`

function copiedLine(group: IssueGroup, runbook: string): string {
  const times = group.places.length > 1 ? ` (×${group.count})` : ""
  const where = issueWhere(group, (file) => (file === runbook ? undefined : fileIn(file, runbook)))
  return `${group.message}${didYouMean(group)}${times}: ${where}`
}

function Group({
  group,
  runbook,
  go,
}: {
  readonly group: IssueGroup
  readonly runbook: string
  readonly go: (block: string, error: boolean) => void
}) {
  const spots = spotsOf(group, runbook)
  const left = spots.length - MAX_LINES_SHOWN
  return (
    <li className="issues-group">
      <span className="issues-message">{`${group.message}${didYouMean(group)}`}</span>
      {group.places.length > 1 ? <span className="issues-times">{`×${group.count}`}</span> : null}
      <span className="issues-lines">
        {spots.slice(0, MAX_LINES_SHOWN).map(({ label, block }) =>
          block === undefined ? (
            <span key={label} className="issues-line" data-testid="issues-line">
              {label}
            </span>
          ) : (
            <button
              key={label}
              type="button"
              className="issues-line"
              data-testid="issues-line"
              title="Scroll to this block"
              onClick={() => go(block, group.severity === "error")}
            >
              {label}
            </button>
          ),
        )}
        {left > 0 ? <span className="issues-more">{`and ${left} more`}</span> : null}
      </span>
    </li>
  )
}

export function IssuesBar({
  document: shown,
  runbook,
}: {
  readonly document: DocumentView
  readonly runbook: string
}) {
  const { result, copy: copyIssues } = useCopyToClipboard()
  const [collapsedFor, setCollapsedFor] = useState<string | undefined>(undefined)
  const pages = useContext(PagesContext)
  const listId = useId()

  const problems = [
    ...shown.blocks.flatMap((block) => (block._tag === "Misconfigured" ? block.errors : [])),
    ...shown.warnings,
  ]
  const groups = groupIssues(problems, runbook)
  if (groups.length === 0) return null

  const errors = groups.filter(({ severity }) => severity === "error")
  const warnings = groups.filter(({ severity }) => severity === "warning")
  const { errors: errorCount, warnings: warningCount } = tallyProblems(problems)
  const collapsed = collapsedFor === shown.hash
  const copied = result?._tag === "Copied"

  const go = (block: string, error: boolean) => {
    const document = window.document
    goToBlock(pages.show, document, block, "across-pages")
    const frame = document.getElementById(frameId(block))
    if (frame !== null) flash(frame, error ? "destructive" : "warning")
  }

  const counts = (
    <span className="issues-counts" data-testid="issues-counts">
      {errorCount > 0 ? (
        <span className="issues-errors">
          <XCircle aria-hidden="true" />
          {counted(errorCount, "error")}
        </span>
      ) : null}
      {warningCount > 0 ? (
        <span className="issues-warnings">
          <AlertTriangle aria-hidden="true" />
          {counted(warningCount, "warning")}
        </span>
      ) : null}
    </span>
  )

  return (
    <div
      className="issues"
      data-errors={errorCount > 0 ? "" : undefined}
      data-collapsed={collapsed ? "" : undefined}
      {...FIND_IGNORE}
    >
      <div className="issues-head">
        <span className="issues-summary" role="status">
          {collapsed ? null : <span className="issues-title">This runbook has issues:</span>}
          {counts}
        </span>
        {collapsed ? null : (
          <>
            <button
              type="button"
              className="issues-copy"
              data-copied={copied ? "" : undefined}
              title="Copy all errors and warnings to clipboard"
              onClick={() =>
                copyIssues(groups.map((group) => copiedLine(group, runbook)).join("\n"))
              }
            >
              {copied ? <CheckIcon aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied ? "Copied!" : "Copy"}
            </button>
            {result?._tag === "NotCopied" ? (
              <span className="issues-not-copied">{`Not copied: ${result.reason}`}</span>
            ) : null}
          </>
        )}
        <button
          type="button"
          className="issues-toggle"
          aria-expanded={!collapsed}
          aria-controls={listId}
          aria-label={collapsed ? "Show errors and warnings" : "Hide until the runbook changes"}
          title={collapsed ? "Show errors and warnings" : "Hide until the runbook changes"}
          onClick={() => setCollapsedFor(collapsed ? undefined : shown.hash)}
        >
          {collapsed ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
        </button>
      </div>
      <div id={listId} hidden={collapsed}>
        {errors.length === 0 ? null : (
          <ul className="issues-list" aria-label="Errors">
            {errors.map((group, index) => (
              <Group key={index} group={group} runbook={runbook} go={go} />
            ))}
          </ul>
        )}
        {warnings.length === 0 ? null : (
          <ul className={`issues-list ${WARNINGS_CLASS}`} aria-label="Warnings">
            {warnings.map((group, index) => (
              <Group key={index} group={group} runbook={runbook} go={go} />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
