import { Equal, Predicate } from "effect"
import { Circle } from "lucide-react"
import {
  Children,
  createContext,
  createElement,
  Fragment,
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
import { useEditedFiles, usePresses } from "./following.ts"
import { type Look, SIGN_OF } from "./look.ts"
import { InlineMarkdown } from "./markdown.tsx"
import type { NextFilesShown } from "./nextFiles.ts"
import { ScriptText } from "./scriptText.tsx"
import { useStepNames } from "./stepName.ts"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>
type Task = Extract<BlockView, { readonly class: "task" }>
type Tag = BlockStatus["_tag"] | undefined
type Failure = Extract<BlockStatus, { readonly _tag: "Failed" }>["error"]
type TaskMessages = NonNullable<Extract<Configured, { readonly class: "task" }>["messages"]>

export interface OwnLine {
  readonly claim: "words" | "busy" | "none" | undefined
  readonly setPlace: (place: HTMLElement | null) => void
  readonly setBelow: (place: HTMLElement | null) => void
  readonly resultLine: (words: ReactNode, busy?: boolean) => ReactNode
  readonly belowLine: (content: ReactNode) => ReactNode
}

export function useOwnLine(): OwnLine {
  const [claim, setClaim] = useState<OwnLine["claim"]>(undefined)
  const [place, setPlace] = useState<HTMLElement | null>(null)
  const [below, setBelow] = useState<HTMLElement | null>(null)
  return {
    claim,
    setPlace,
    setBelow,
    resultLine: (words, busy = false) => (
      <Claimed words={words} busy={busy} place={place} take={setClaim} />
    ),
    belowLine: (content) => (below === null ? null : createPortal(content, below)),
  }
}

function Claimed({
  words,
  busy,
  place,
  take,
}: {
  readonly words: ReactNode
  readonly busy: boolean
  readonly place: HTMLElement | null
  readonly take: (claim: OwnLine["claim"]) => void
}) {
  const given = Children.toArray(words).length > 0
  useLayoutEffect(() => take(given ? (busy ? "busy" : "words") : "none"), [take, given, busy])
  useLayoutEffect(() => () => take(undefined), [take])
  return given && place !== null ? createPortal(words, place) : null
}

type News = "none" | "due" | "said"

interface Now {
  readonly run: RunId | undefined
  readonly tag: Tag
  readonly look: Look
  readonly folded: boolean
  readonly words: boolean
  readonly busy: boolean
  readonly pressed: boolean
  readonly byItself: boolean
  readonly hadNext: boolean
  readonly waits: boolean | undefined
}

interface Drawn extends Now {
  readonly waits: boolean
  readonly line: boolean
  readonly news: News
}

/** A run that was over before the window read it as running has no `byItself`. */
function startedByItself(seen: Drawn, now: Now): boolean {
  if (seen.run === now.run) return seen.byItself
  if (now.tag === "Running") return now.byItself
  return seen.hadNext && !seen.pressed && !now.pressed
}

function isNews(seen: Drawn, look: Look, byItself: boolean, form: boolean): boolean {
  switch (look) {
    case "notRun":
      return false
    case "running":
      return !seen.hadNext
    case "done":
      // A submitted form that waited is done again with nothing submitted.
      return !byItself && !(form && seen.tag === "Blocked")
    case "warning":
    case "failed":
    case "stopped":
      return true
  }
}

function toldOf(tag: Tag, waits: boolean | undefined): News {
  if (tag !== "Done" || waits === false) return "said"
  return waits === undefined ? "due" : "none"
}

function drawnAfter(seen: Drawn, now: Now, form: boolean, away: boolean): Drawn {
  const hadNext = seen.hadNext || now.hadNext
  const byItself = startedByItself(seen, now)
  const known = hadNext ? now.waits : false
  const waits = known ?? (now.tag === "Running" && !byItself ? false : seen.waits)
  const line = now.words && !(now.tag === "Done" && waits)
  const drawn = { ...now, hadNext, byItself, waits, line }
  if (away) return { ...drawn, news: "none" }
  if (seen.run !== now.run || seen.tag !== now.tag || seen.look !== now.look) {
    const news = isNews(seen, now.look, byItself, form) ? toldOf(now.tag, known) : "none"
    return { ...drawn, news }
  }
  if (seen.busy !== now.busy) return { ...drawn, news: now.busy ? "said" : "none" }
  if (seen.news === "due") return { ...drawn, news: toldOf(now.tag, known) }
  const stays = !seen.line || (line && seen.folded === now.folded)
  return { ...drawn, news: stays ? seen.news : "none" }
}

function useNews(now: Now, form: boolean, away: boolean): Drawn {
  const [seen, setSeen] = useState<Drawn>({
    ...now,
    waits: now.hadNext && now.waits !== false,
    line: now.words,
    news: "none",
  })
  const next = drawnAfter(seen, now, form, away)
  if (!Equal.equals(next, seen)) setSeen(next)
  return next
}

function waitsNow(
  state: NextFilesState | undefined,
  read: NextFilesShown | undefined,
  choice: EditedFiles,
): boolean | undefined {
  if (state === undefined || state._tag === "Rendering") return undefined
  if (state._tag === "Failed" || read?._tag === "Failed") return true
  if (read?._tag !== "Read") return undefined
  if (read.next.files.length === 0) return false
  const tone = noticeOf(read.next, choice)?.tone
  // Changes with no notice are what Auto-accept writes next.
  return tone === undefined ? undefined : tone !== "kept"
}

/** Whether the line around is being read out: a name in it then keeps its words. */
const SaidContext = createContext(false)

function StepName({ block }: { readonly block: string }) {
  const name = useStepNames()(block)
  const said = useContext(SaidContext)
  const [first] = useState(name)
  return <ScriptText text={said ? first : name} oneLine />
}

export function ResultLine({
  view,
  message,
  look,
  folded,
  nextFiles,
  read,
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
  readonly read: NextFilesShown | undefined
  readonly hidden: boolean
  readonly ownLine: OwnLine
  readonly onPage: ReadonlySet<string>
  readonly reply: ReactNode
}) {
  const away = useContext(AwayContext) || hidden
  const choice = useEditedFiles()
  const pressed = usePresses({ id: view.block }) > 0
  const task = ifClass(view, "task")
  const status = statusOf(view)
  const run = task?.log?.run
  const { claim, setPlace, setBelow } = ownLine
  const viewSays = claim === "words" || claim === "busy"
  const busy = claim === "busy" && status?._tag !== "Running"
  const words =
    task?.question !== undefined || claim === "none"
      ? null
      : viewSays
        ? undefined
        : (message ?? wordsOf(status, task, onPage))
  const { line: hasLine, news } = useNews(
    {
      run,
      tag: status?._tag,
      look,
      folded,
      words: words !== null,
      busy,
      pressed,
      byItself: task?.byItself === true,
      hadNext: nextFiles !== undefined,
      waits: waitsNow(nextFiles, read, choice),
    },
    ifClass(view, "form") !== undefined,
    away,
  )
  const said = news === "said"
  const line = hasLine ? (
    <div key={run} className="block-result-line" data-busy={busy || undefined}>
      {createElement(busy ? SIGN_OF.running : look === "notRun" ? Circle : SIGN_OF[look], {
        "aria-hidden": "true",
      })}
      <p className="block-status" data-testid="block-status" ref={viewSays ? setPlace : undefined}>
        {words}
      </p>
    </div>
  ) : null
  return (
    <>
      <div className={folded ? "block-result sr-only" : "block-result"} data-testid="block-result">
        <div aria-live="polite" aria-atomic="true">
          {said ? <SaidContext value={true}>{line}</SaidContext> : null}
        </div>
        {said || folded ? null : line}
      </div>
      {folded || task?.fromEarlierRun !== true ? null : (
        <div className="block-earlier-run">
          <EarlierRunBadge />
        </div>
      )}
      {folded ? null : reply}
      {folded ? null : <div ref={setBelow} className="mt-3 empty:hidden" />}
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
      return (
        <>
          {"Failed: it was blocked by "}
          {error.by.map((block, index) => (
            <Fragment key={block}>
              {index === 0 ? null : ", "}
              <StepName block={block} />
            </Fragment>
          ))}
        </>
      )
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
      <BlockLink block={credential.block} onPage={onPage}>
        <StepName block={credential.block} />
      </BlockLink>
      .
    </>
  )
}
