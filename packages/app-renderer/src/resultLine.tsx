import { Equal, Predicate } from "effect"
import { Circle } from "lucide-react"
import {
  Children,
  createElement,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useState,
} from "react"
import { createPortal } from "react-dom"
import {
  type BlockStatus,
  type BlockView,
  type DocumentBlock,
  type EditedFiles,
  ifClass,
  type NextFilesState,
  type RunId,
  statusOf,
} from "@runbooks/core/protocol"
import { AwayContext } from "./announced.tsx"
import { BlockLink } from "./blockLink.tsx"
import { EarlierRunBadge } from "./earlierRunBadge.tsx"
import { noticeOf } from "./files/pendingText.ts"
import { useEditedFiles, useNextFiles, usePresses } from "./following.ts"
import { type Look, SIGN_OF } from "./look.ts"
import { InlineMarkdown } from "./markdown.tsx"
import type { NextFilesShown } from "./nextFiles.ts"
import { ScriptText } from "./scriptText.tsx"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>
type Task = Extract<BlockView, { readonly class: "task" }>
type Tag = BlockStatus["_tag"] | undefined
type Failure = Extract<BlockStatus, { readonly _tag: "Failed" }>["error"]
type TaskMessages = NonNullable<Extract<Configured, { readonly class: "task" }>["messages"]>

export interface OwnLine {
  readonly claim: "words" | "none" | undefined
  readonly setPlace: (place: HTMLElement | null) => void
  readonly resultLine: (words: ReactNode) => ReactNode
}

export function useOwnLine(): OwnLine {
  const [claim, setClaim] = useState<OwnLine["claim"]>(undefined)
  const [place, setPlace] = useState<HTMLElement | null>(null)
  return {
    claim,
    setPlace,
    resultLine: (words) => <Claimed words={words} place={place} take={setClaim} />,
  }
}

function Claimed({
  words,
  place,
  take,
}: {
  readonly words: ReactNode
  readonly place: HTMLElement | null
  readonly take: (claim: OwnLine["claim"]) => void
}) {
  const given = Children.toArray(words).length > 0
  useLayoutEffect(() => take(given ? "words" : "none"), [take, given])
  useLayoutEffect(() => () => take(undefined), [take])
  return given && place !== null ? createPortal(words, place) : null
}

interface Now {
  readonly run: RunId | undefined
  readonly tag: Tag
  readonly look: Look
  readonly folded: boolean
  readonly line: boolean
  readonly presses: number
  readonly hadNext: boolean
}

interface Drawn extends Now {
  /** Somebody pressed here since the last result. */
  readonly asked: boolean
  readonly news: boolean
}

/** A write that starts by itself, as at each letter typed, follows next files and no press. */
function isNews(seen: Drawn, look: Look, asked: boolean, form: boolean): boolean {
  switch (look) {
    case "notRun":
      return false
    case "running":
      return !seen.hadNext
    case "done":
      // A submitted form that waited is done again with nothing submitted.
      return (asked || !seen.hadNext) && !(form && seen.tag === "Blocked")
    case "warning":
    case "failed":
    case "stopped":
      return true
  }
}

function drawnAfter(seen: Drawn, now: Now, form: boolean, away: boolean): Drawn {
  const asked = seen.asked || now.presses > seen.presses
  const hadNext = seen.hadNext || now.hadNext
  if (seen.run === now.run && seen.tag === now.tag && seen.look === now.look) {
    const stays = !seen.line || (now.line && seen.folded === now.folded)
    return { ...now, hadNext, asked, news: seen.news && stays && !away }
  }
  const ended = now.look !== "notRun" && now.look !== "running"
  const news = !away && isNews(seen, now.look, asked, form)
  return { ...now, hadNext, asked: asked && !ended, news }
}

function useNews(now: Now, form: boolean, away: boolean): boolean {
  const [seen, setSeen] = useState<Drawn>({ ...now, asked: now.presses > 0, news: false })
  const next = drawnAfter(seen, now, form, away)
  if (!Equal.equals(next, seen)) setSeen(next)
  return next.news
}

function waitsNow(
  state: NextFilesState | undefined,
  shown: NextFilesShown | undefined,
  choice: EditedFiles,
): boolean | undefined {
  if (state === undefined || state._tag === "Failed" || shown?._tag === "Failed") return false
  if (state._tag === "Rendering" || shown === undefined || shown._tag === "Reading")
    return undefined
  const tone = shown.next.files.length === 0 ? undefined : noticeOf(shown.next, choice)?.tone
  return tone === "waits" || tone === "held"
}

/** While the next files are read, the last answer holds. */
function useChangesWait(
  block: BlockView["block"] | undefined,
  state: NextFilesState | undefined,
): boolean {
  const shown = useNextFiles(block, state)
  const choice = useEditedFiles()
  const [held, setHeld] = useState(true)
  const waits = waitsNow(state, shown, choice) ?? held
  if (waits !== held) setHeld(waits)
  return waits
}

export function ResultLine({
  view,
  message,
  look,
  folded,
  nextFiles,
  hidden,
  ownLine,
  onPage,
  reply,
}: {
  readonly view: BlockView
  readonly message: ReactNode | undefined
  readonly look: Look
  readonly folded: boolean
  readonly nextFiles: NextFilesState | undefined
  readonly hidden: boolean
  readonly ownLine: OwnLine
  readonly onPage: ReadonlySet<string>
  readonly reply: ReactNode
}) {
  const away = useContext(AwayContext) || hidden
  const task = ifClass(view, "task")
  const status = statusOf(view)
  const run = task?.log?.run
  const waits = useChangesWait(task?.block, nextFiles)
  const presses = usePresses({ id: view.block })
  const { claim, setPlace } = ownLine
  const words =
    task?.question !== undefined || claim === "none"
      ? null
      : claim === "words"
        ? undefined
        : status?._tag === "Done" && waits
          ? null
          : (message ?? wordsOf(status, task, onPage))
  const hadNext = look !== "running" && nextFiles !== undefined
  const news = useNews(
    { run, tag: status?._tag, look, folded, line: words !== null, presses, hadNext },
    ifClass(view, "form") !== undefined,
    away,
  )
  const line =
    words === null ? null : (
      <div key={run} className="block-result-line">
        {createElement(look === "notRun" ? Circle : SIGN_OF[look], { "aria-hidden": "true" })}
        <p
          className="block-status"
          data-testid="block-status"
          ref={claim === "words" ? setPlace : undefined}
        >
          {words}
        </p>
      </div>
    )
  return (
    <>
      <div className={folded ? "block-result sr-only" : "block-result"} data-testid="block-result">
        <div aria-live="polite" aria-atomic="true">
          {news ? line : null}
        </div>
        {news || folded ? null : line}
      </div>
      {folded || task?.fromEarlierRun !== true ? null : (
        <div className="block-earlier-run">
          <EarlierRunBadge />
        </div>
      )}
      {folded ? null : reply}
    </>
  )
}

function wordsOf(
  status: BlockStatus | undefined,
  task: Task | undefined,
  onPage: ReadonlySet<string>,
): ReactNode {
  switch (status?._tag) {
    case undefined:
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return null
    case "Running":
      return `${(task?.labels?.running ?? "Running").replace(/[.…]+$/u, "")}…`
    case "Done":
      if (status.outcome === "success" || status.optional === true)
        return task?.labels?.done ?? "Done"
      return status.exitCode === undefined
        ? "Done. You can go on, but read the log first: it has a warning."
        : "Done. You can go on, but read the log first: the script gave a warning."
    case "Failed":
      return failure(status.error, task?.keptOutputs === true, onPage)
    default: {
      const unhandled: never = status
      throw new Error(`The frame has no words for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}

const failedByWhatItRan = (error: Failure): boolean =>
  error._tag === "TaskFailed" && (error.exitCode !== undefined || error.verdict === true)

function messagePropFor(messages: TaskMessages, status: BlockStatus): string | undefined {
  switch (status._tag) {
    case "Running":
      return messages.running
    case "Done":
      return status.outcome === "success" ? messages.success : messages.warning
    case "Failed":
      return failedByWhatItRan(status.error) ? messages.failure : undefined
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return undefined
    default: {
      const unhandled: never = status
      throw new Error(`The frame has no message for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}

export function messageOf(
  block: Configured,
  status: BlockStatus | undefined,
  runbook: string,
  session: string,
): ReactNode | undefined {
  const messages = ifClass(block, "task")?.messages
  const prop =
    messages === undefined || status === undefined ? undefined : messagePropFor(messages, status)
  const { props } = block
  if (prop === undefined || !Predicate.isObjectOrArray(props)) return undefined
  const text = new Map(Object.entries(props)).get(prop)
  if (typeof text !== "string" || text.trim() === "") return undefined
  const tree = block.markdown?.[prop]
  return tree === undefined ? (
    <ScriptText text={text} />
  ) : (
    <InlineMarkdown tree={tree} runbook={runbook} session={session} />
  )
}

function failure(error: Failure, kept: boolean, onPage: ReadonlySet<string>): ReactNode {
  switch (error._tag) {
    case "TaskFailed":
      return error.credential === undefined
        ? failed(error.message)
        : credentialFailure(error.message, error.credential, onPage)
    case "PathOutsideRoot":
    case "CredentialError":
      return failed(error.message)
    case "TaskCancelled":
      return kept
        ? "Stopped. It may already have changed things. Steps that read its outputs still get the earlier ones."
        : "Stopped. It may already have changed things."
    case "TaskTimedOut":
      return `Timed out after ${Math.round(error.afterMillis / 1000)} seconds`
    case "PropError":
      return failed(error.message, error.prop)
    case "TaskBlocked":
      return `Failed: it was blocked by ${error.by.join(", ")}`
    default: {
      const unhandled: never = error
      throw new Error(`The frame has no words for the failure ${JSON.stringify(unhandled)}.`)
    }
  }
}

function failed(message: string, prop?: string): ReactNode {
  return (
    <>
      {prop === undefined ? "Failed: " : `Failed: \`${prop}\` `}
      <ScriptText text={message} />
    </>
  )
}

function credentialFailure(
  message: string,
  credential: NonNullable<Extract<Failure, { readonly _tag: "TaskFailed" }>["credential"]>,
  onPage: ReadonlySet<string>,
): ReactNode {
  return (
    <>
      {failed(message)}
      {" It relies on "}
      <BlockLink block={credential.block} onPage={onPage} />.
    </>
  )
}
