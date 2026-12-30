import { DateTime } from "effect"
import { Flag, History, type LucideIcon, X } from "lucide-react"
import {
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  type DocumentView,
  markedOneLine,
  type ResumeProblem,
  type SessionId,
  type StepCount,
  stepNameOf,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { cn } from "@runbooks/ui/cn"
import { setOpeners } from "@runbooks/ui/openers"
import { type Said, StatusRegion } from "../announced.tsx"
import { FIND_IGNORE, isDrawn } from "../find/matches.ts"
import type { Opened } from "../live.ts"
import { ago } from "./ago.ts"
import { useDocument, useNotSaved, useOpening, useShownViews } from "../following.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { lendFocus } from "../lendFocus.ts"
import { progressText, useProgress } from "../progress.tsx"
import { ignoreRepeatedClicks, isRepeatedClick } from "@runbooks/ui/repeated-clicks"
import { lastReached } from "../scrolling.ts"
import { readPage, writePage } from "../system/pageStorage.ts"
import { useOpened, useSessionName } from "./following.ts"
import type { SessionRequests } from "./requests.ts"

const list = new Intl.ListFormat("en", { type: "conjunction" })

function byReason(problems: ReadonlyArray<ResumeProblem>): ReadonlyArray<ResumeProblem> {
  const merged = new Map<ResumeProblem["_tag"], ResumeProblem>()
  for (const problem of problems) {
    const blocks = merged.get(problem._tag)?.blocks ?? []
    merged.set(problem._tag, { ...problem, blocks: [...new Set([...blocks, ...problem.blocks])] })
  }
  return [...merged.values()]
}

export function problemText(
  problem: ResumeProblem,
  nameOf: (block: string) => string,
  unencrypted = false,
): string {
  const names = list.format(problem.blocks.map(nameOf))
  const one = problem.blocks.length === 1
  switch (problem._tag) {
    case "OlderVersion":
      return one
        ? `This step needs running again after the update: ${names}. Its values and sign-in were kept.`
        : `These steps need running again after the update: ${names}. Their values and sign-ins were kept.`
    case "NewerVersion":
      return one
        ? `A newer version of Runbooks saved this step, and this one can't read it, so it starts over: ${names}.`
        : `A newer version of Runbooks saved these steps, and this one can't read them, so they start over: ${names}.`
    case "RunbookChanged":
      if (problem.blocks.length === 0) return "The runbook changed since then."
      return one
        ? `The runbook changed, so this step starts over: ${names}.`
        : `The runbook changed, so these steps start over: ${names}.`
    case "Unreadable":
      if (!unencrypted)
        return one
          ? `This step couldn't be decrypted, so it starts over: ${names}.`
          : `These steps couldn't be decrypted, so they start over: ${names}.`
      return one
        ? `Runbooks can't read your saved progress for this step right now: ${names}. It comes back once your progress can be saved again, unless you do the step again first.`
        : `Runbooks can't read your saved progress for these steps right now: ${names}. It comes back once your progress can be saved again, except for steps you do again first.`
  }
}

interface NoticeWords {
  readonly title: string
  readonly text: string
  /** Stays the same for as long as this is the same return to the session. */
  readonly stamp: string
}

function wordsOf(
  name: string,
  { resumed, previousFinished, finished }: Opened,
  now: number,
  progress: StepCount,
  atNext: boolean,
  /** The title of the step it names as the next one. */
  next: string | undefined,
): NoticeWords | undefined {
  const when = (at: DateTime.Utc) => ago(DateTime.toEpochMillis(at), now)
  if (resumed !== undefined) {
    const finishedAt = resumed.finishedAt ?? finished?.at
    return {
      title: atNext ? "Resumed at your next step" : `Resumed session ${name}`,
      text: [
        `Last used ${when(resumed.lastUsed)}.`,
        ...(progress.total === 0 ? [] : [`${progressText(progress)}.`]),
        ...(resumed.unsaved
          ? [
              "Runbooks couldn't save what you did last time, so it didn't come back. The session's files are still here.",
            ]
          : []),
        ...(finishedAt === undefined
          ? []
          : [
              `You finished this runbook ${when(finishedAt)}. Next time you open the runbook, it won't come back to this session.`,
            ]),
        ...(next === undefined ? [] : [`Next: ${next}.`]),
      ].join(" "),
      stamp: String(DateTime.toEpochMillis(resumed.lastUsed)),
    }
  }
  if (previousFinished === undefined) return undefined
  return {
    title: `New session ${name}`,
    text: `You finished this runbook in session ${previousFinished.name} (${when(previousFinished.at)}), so it opened in a new one. The finished session is still saved.`,
    stamp: String(DateTime.toEpochMillis(previousFinished.at)),
  }
}

export function OpenedNotice({
  name: opening,
  session,
  document: openedDocument,
  requests,
  children,
}: {
  readonly name: string
  readonly session: SessionId
  readonly document: DocumentView
  readonly requests: SessionRequests
  /** `above` is for the place over the page, `inPage` for the page itself. */
  readonly children: (above: ReactNode, inPage: ReactNode) => ReactNode
}) {
  const name = useSessionName() ?? opening
  const opened = useOpened()
  const progress = useProgress(openedDocument)
  const document = useDocument() ?? openedDocument
  const shown = useShownViews()
  const unencrypted = useNotSaved()?.unencrypted === true
  const [dismissed, setDismissed] = useState(false)
  const [now] = useState(() => Date.now())
  const { at } = useOpening()
  const atNext = at._tag === "Next" && opened?.resumed !== undefined
  const titleOf = ({ index, block }: StepCount["steps"][number]) =>
    markedOneLine(stepNameOf(block, shown?.get(index)))
  /** The sign-ins whose saved login was checked again and is no good. */
  const [lost, setLost] = useState<ReadonlyArray<number>>([])
  const next =
    progress.steps.find(({ index, state }) => lost.includes(index) && state !== "done") ??
    (atNext ? progress.next : undefined)
  const words =
    opened === undefined || at._tag === "Unknown"
      ? undefined
      : wordsOf(
          name,
          opened,
          now,
          progress,
          atNext && lost.length === 0,
          next === undefined ? undefined : titleOf(next),
        )
  const stamp = words?.stamp
  const key = `runbooks.backNotice.${session}`
  /** `null`: this return to the session has had its notice already. */
  const [heard, setHeard] = useState<Said | null>()
  if (heard === undefined && words !== undefined)
    setHeard(readPage(key) === words.stamp ? null : { words: `${words.title}. ${words.text}` })
  const [heardLost, setHeardLost] = useState(false)
  if (lost.length > 0 && !heardLost && heard && words !== undefined) {
    setHeardLost(true)
    setHeard({ words: `${words.title}. ${words.text}` })
  }
  useEffect(() => {
    if (heard && stamp !== undefined) writePage(key, stamp)
  }, [heard, key, stamp])

  // It takes room above the page, so it goes once the person gets on with the runbook.
  const [seen, setSeen] = useState<Seen>()
  const resumed = opened?.resumed
  const listsSteps = resumed?.problems.some((problem) => problem.blocks.length > 0) === true
  if (resumed !== undefined && at._tag !== "Unknown" && !dismissed) {
    const newlyLost = seen === undefined ? [] : lostSince(seen, progress)
    const allLost = [...lost, ...newlyLost]
    const current = seenOf(progress, allLost, atNext)
    const stays = !atNext || listsSteps || seen?.atNext !== true
    if (!stays && movedOn(withLost(seen, newlyLost), current)) setDismissed(true)
    else {
      if (JSON.stringify(seen) !== JSON.stringify(current)) setSeen(current)
      if (newlyLost.length > 0) setLost(allLost)
    }
  }

  const nameOf = (id: string) => {
    const block = document.blocks.find((each) => each.id === id)
    return markedOneLine(block === undefined ? id : stepNameOf(block, shown?.get(block.index)))
  }
  const card =
    words === undefined || !heard || dismissed ? undefined : (
      <SessionNotice
        of="opened"
        icon={resumed === undefined ? Flag : History}
        title={words.title}
        text={words.text}
        action={
          resumed === undefined
            ? { label: "Switch session…", run: requests.switchSession }
            : { label: "Start new session", run: requests.resetSession }
        }
        onDismiss={() => {
          ignoreHeldKey()
          setDismissed(true)
        }}
      >
        {resumed === undefined || resumed.problems.length === 0 ? null : (
          <ul aria-label="Not resumed">
            {byReason(resumed.problems).map((problem) => (
              <li key={problem._tag}>{problemText(problem, nameOf, unencrypted)}</li>
            ))}
          </ul>
        )}
      </SessionNotice>
    )
  return children(
    atNext ? card : undefined,
    <>
      <div {...FIND_IGNORE}>
        <StatusRegion said={dismissed ? undefined : (heard ?? undefined)} />
      </div>
      {atNext ? null : card}
    </>,
  )
}

interface Seen {
  readonly atNext: boolean
  readonly done: number
  readonly total: number
  /** But for the sign-ins that are lost: nobody did that. */
  readonly failed: number
  readonly running: ReadonlyArray<number>
  readonly checking: ReadonlyArray<number>
}

const indexesOf = (steps: StepCount["steps"]) => steps.map(({ index }) => index)

const seenOf = (
  { done, total, steps }: StepCount,
  lost: ReadonlyArray<number>,
  atNext: boolean,
): Seen => ({
  atNext,
  done,
  total,
  failed: steps.filter(({ index, failed }) => failed && !lost.includes(index)).length,
  running: indexesOf(steps.filter(({ running }) => running)),
  checking: indexesOf(steps.filter(({ checking }) => checking)),
})

const lostSince = (before: Seen, { steps }: StepCount): ReadonlyArray<number> =>
  indexesOf(steps.filter(({ index, state }) => before.checking.includes(index) && state !== "done"))

/** What was seen, as if these sign-ins had been lost already. */
const withLost = (before: Seen, lost: ReadonlyArray<number>): Seen => ({
  ...before,
  done: before.done - lost.length,
  running: [...before.running, ...lost],
})

const movedOn = (before: Seen, now: Seen): boolean =>
  now.done !== before.done ||
  now.total !== before.total ||
  now.failed > before.failed ||
  now.running.some((step) => !before.running.includes(step))

const nameOfControl = (control: Element | null): string | null | undefined =>
  control?.getAttribute("aria-label") ?? control?.textContent

/** Where the focus goes from a notice that was taken away, drawn elsewhere or not: nothing scrolls. */
function focusInView(column: Element, of: NoticeOf, held: string | null | undefined): void {
  if (!column.isConnected) return
  const drawn = column.querySelector(`[data-notice="${of}"]`)
  if (drawn !== null) {
    const controls = [...drawn.querySelectorAll<HTMLElement>("button, a[href]")]
    controls.find((each) => nameOfControl(each) === held)?.focus({ preventScroll: true })
    return
  }
  const scroller = column.querySelector<HTMLElement>(":scope > .app-main")
  const body = scroller?.querySelector<HTMLElement>(".runbook-body")
  if (!scroller || !body) return
  const view = scroller.getBoundingClientRect()
  const bar = scroller.querySelector(".page-bar")?.getBoundingClientRect().bottom
  const line = Math.max(view.top, bar ?? view.top)
  const marks = [
    ...body.querySelectorAll<HTMLElement>(":is(h1, h2, h3, h4, h5, h6), [data-block-index]"),
  ].filter((mark) => isDrawn(mark) && !mark.matches("[data-runbook-page] > [data-block-index]"))
  const inView = marks.find((mark) => {
    const { top } = mark.getBoundingClientRect()
    return top >= line - 1 && top < view.bottom
  })
  const reached = lastReached(
    marks.map((element) => ({ element })),
    line,
  )
  lendFocus(inView ?? reached?.element ?? body)
}

const menuButton = (): ReadonlyArray<Element> => {
  const menu = globalThis.document.querySelector(".header-menu")
  return menu === null ? [] : [menu]
}

type NoticeOf = "opened" | "file"

interface NoticeAction {
  readonly label: string
  readonly run: () => void
  readonly primary?: boolean
}

export function SessionNotice({
  of,
  icon: Icon,
  tone = "info",
  region,
  className,
  title,
  text,
  action,
  onDismiss,
  children,
}: {
  readonly of: NoticeOf
  readonly icon: LucideIcon
  readonly tone?: "info" | "warning"
  readonly region?: string
  readonly className?: string | undefined
  readonly title: string | undefined
  readonly text: string
  readonly action: NoticeAction | undefined
  readonly onDismiss: () => void
  readonly children: ReactNode
}) {
  const box = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const notice = box.current
    if (notice !== null) setOpeners(notice, menuButton)
    return () => {
      const active = globalThis.document.activeElement
      if (!notice?.contains(active)) return
      const column = notice.closest(".runbook-column")
      const held = nameOfControl(active)
      if (column !== null) queueMicrotask(() => focusInView(column, of, held))
    }
  }, [of])
  return (
    <section
      className={cn("session-notice", className)}
      aria-label={region}
      data-notice={of}
      data-tone={tone}
      ref={box}
    >
      <Icon aria-hidden />
      <div className="session-notice-text">
        {title === undefined ? null : (
          <p className="session-notice-title" data-testid="session-notice-title">
            {title}
          </p>
        )}
        <p>{text}</p>
        {children}
      </div>
      {action === undefined ? null : <Action {...action} />}
      <Dismiss onDismiss={onDismiss} />
    </section>
  )
}

/** The second click of a double click may be on the notice behind the one that the first took away. */
function pressed(event: MouseEvent, run: () => void): void {
  if (isRepeatedClick(event)) return
  ignoreRepeatedClicks()
  run()
}

function Action({ label, run, primary = false }: NoticeAction) {
  const button = useRef<HTMLButtonElement>(null)
  // The cross takes the focus of a button that goes while its notice stays.
  useLayoutEffect(() => {
    const own = button.current
    const cross = own?.nextElementSibling
    return () => {
      if (own !== globalThis.document.activeElement || !(cross instanceof HTMLElement)) return
      queueMicrotask(() => {
        if (cross.isConnected) cross.focus({ preventScroll: true })
      })
    }
  }, [])
  return (
    <Button
      ref={button}
      variant={primary ? "default" : "outline"}
      size="sm"
      className={cn("shrink-0", primary && "bg-info text-info-foreground hover:bg-info/90")}
      onClick={(event) => pressed(event, run)}
    >
      {label}
    </Button>
  )
}

export function Dismiss({ onDismiss }: { readonly onDismiss: () => void }) {
  return (
    <button
      type="button"
      className="session-notice-dismiss"
      aria-label="Dismiss"
      title="Dismiss"
      onClick={(event) => pressed(event, onDismiss)}
    >
      <X aria-hidden />
    </button>
  )
}
