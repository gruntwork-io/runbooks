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
  issueLines,
} from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { frameId, goToBlock, PagesContext } from "./blockLink.tsx"
import { FIND_IGNORE } from "./find/matches.ts"

export const BLOCK_ERRORS_CLASS = "block-errors"

export const WARNINGS_CLASS = "warnings"

const MAX_LINES_SHOWN = 5

interface Spot {
  readonly line: number
  readonly block: string | undefined
}

const decodeBlockId = Schema.decodeUnknownOption(BlockId)

function spotsOf(group: IssueGroup): ReadonlyArray<Spot> {
  return issueLines(group).map((line) => {
    const id = group.places.find(({ span }) => span.start.line === line)?.block?.id
    return { line, block: id === undefined ? undefined : Option.getOrUndefined(decodeBlockId(id)) }
  })
}

function flash(element: Element, error: boolean) {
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

const counted = (n: number, noun: string): string => `${n} ${n === 1 ? noun : `${noun}s`}`

function copiedLine(group: IssueGroup, runbook: string): string {
  const lines = issueLines(group)
  const where = `${lines.length === 1 ? "line" : "lines"} ${lines.join(", ")}`
  const label =
    group.file === runbook
      ? `${where.charAt(0).toUpperCase()}${where.slice(1)}`
      : `${fileIn(group.file, runbook)}, ${where}`
  const times = group.places.length > 1 ? ` (×${group.count})` : ""
  return `${label}: ${group.message}${didYouMean(group)}${times}`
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
  const spots = spotsOf(group)
  const left = spots.length - MAX_LINES_SHOWN
  return (
    <li className="issues-group">
      <span className="issues-message">{`${group.message}${didYouMean(group)}`}</span>
      {group.places.length > 1 ? <span className="issues-times">{`×${group.count}`}</span> : null}
      <span className="issues-lines">
        {group.file === runbook ? null : `${fileIn(group.file, runbook)}: `}
        {spots.slice(0, MAX_LINES_SHOWN).map(({ line, block }) =>
          block === undefined ? (
            <span key={line} className="issues-line">
              {`line ${line}`}
            </span>
          ) : (
            <button
              key={line}
              type="button"
              className="issues-line"
              title="Scroll to this block"
              onClick={() => go(block, group.severity === "error")}
            >
              {`line ${line}`}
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

  const groups = groupIssues(
    [
      ...shown.blocks.flatMap((block) => (block._tag === "Misconfigured" ? block.errors : [])),
      ...shown.warnings,
    ],
    runbook,
  )
  if (groups.length === 0) return null

  const errors = groups.filter(({ severity }) => severity === "error")
  const warnings = groups.filter(({ severity }) => severity === "warning")
  const errorCount = errors.reduce((sum, group) => sum + group.count, 0)
  const warningCount = warnings.reduce((sum, group) => sum + group.count, 0)
  const collapsed = collapsedFor === shown.hash
  const copied = result?._tag === "Copied"

  const go = (block: string, error: boolean) => {
    const document = window.document
    goToBlock(pages.show, document, block, "across-pages")
    const frame = document.getElementById(frameId(block))
    if (frame !== null) flash(frame, error)
  }

  const counts = (
    <span className="issues-counts">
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
          aria-label={collapsed ? "Show errors and warnings" : "Hide errors and warnings"}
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
