import { DateTime } from "effect"
import { Flag, History, type LucideIcon, X } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import {
  type DocumentView,
  markedOneLine,
  type ResumeProblem,
  type SessionId,
  type StepCount,
  stepNameOf,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { type Said, StatusRegion } from "../announced.tsx"
import { FIND_IGNORE } from "../find/matches.ts"
import type { Opened } from "../live.ts"
import { ago } from "./ago.ts"
import { useDocument, useNotSaved, useShownViews } from "../following.ts"
import { progressText, useProgress } from "../progress.tsx"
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
): NoticeWords | undefined {
  const when = (at: DateTime.Utc) => ago(DateTime.toEpochMillis(at), now)
  if (resumed !== undefined) {
    const finishedAt = resumed.finishedAt ?? finished?.at
    return {
      title: `Resumed session ${name}`,
      text: [
        `Last used ${when(resumed.lastUsed)}.`,
        ...(progress.total === 0 ? [] : [`${progressText(progress)}.`]),
        ...(resumed.unsaved
          ? [
              "Runbooks couldn't save what you did last time, so it isn't shown. The session's files are still here.",
            ]
          : []),
        ...(finishedAt === undefined
          ? []
          : [
              `You finished this runbook ${when(finishedAt)}. Next time you open the runbook, it won't come back to this session.`,
            ]),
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
}: {
  readonly name: string
  readonly session: SessionId
  readonly document: DocumentView
  readonly requests: SessionRequests
}) {
  const name = useSessionName() ?? opening
  const opened = useOpened()
  const progress = useProgress(openedDocument)
  const document = useDocument() ?? openedDocument
  const shown = useShownViews()
  const unencrypted = useNotSaved()?.unencrypted === true
  const [dismissed, setDismissed] = useState(false)
  const [now] = useState(() => Date.now())
  const words = opened === undefined ? undefined : wordsOf(name, opened, now, progress)
  const stamp = words?.stamp
  const key = `runbooks.backNotice.${session}`
  /** `null`: this return to the session has had its notice already. */
  const [heard, setHeard] = useState<Said | null>()
  if (heard === undefined && words !== undefined)
    setHeard(readPage(key) === words.stamp ? null : { words: `${words.title}. ${words.text}` })
  useEffect(() => {
    if (heard && stamp !== undefined) writePage(key, stamp)
  }, [heard, key, stamp])

  const nameOf = (id: string) => {
    const block = document.blocks.find((each) => each.id === id)
    return markedOneLine(block === undefined ? id : stepNameOf(block, shown?.get(block.index)))
  }
  const resumed = opened?.resumed
  return (
    <>
      <div {...FIND_IGNORE}>
        <StatusRegion said={dismissed ? undefined : (heard ?? undefined)} />
      </div>
      {words === undefined || !heard || dismissed ? null : (
        <SessionNotice
          icon={resumed === undefined ? Flag : History}
          title={words.title}
          text={words.text}
          action={
            resumed === undefined
              ? { label: "Switch session…", run: requests.switchSession }
              : { label: "Start new session", run: requests.resetSession }
          }
          onDismiss={() => setDismissed(true)}
        >
          {resumed === undefined || resumed.problems.length === 0 ? null : (
            <ul aria-label="Not resumed">
              {byReason(resumed.problems).map((problem) => (
                <li key={problem._tag}>{problemText(problem, nameOf, unencrypted)}</li>
              ))}
            </ul>
          )}
        </SessionNotice>
      )}
    </>
  )
}

function SessionNotice({
  icon: Icon,
  title,
  text,
  action,
  onDismiss,
  children,
}: {
  readonly icon: LucideIcon
  readonly title: string
  readonly text: string
  readonly action: { readonly label: string; readonly run: () => void }
  readonly onDismiss: () => void
  readonly children: ReactNode
}) {
  return (
    <div className="session-notice">
      <Icon aria-hidden />
      <div className="session-notice-text">
        <p className="session-notice-title">{title}</p>
        <p>{text}</p>
        {children}
      </div>
      <Button variant="outline" size="sm" className="shrink-0" onClick={action.run}>
        {action.label}
      </Button>
      <Dismiss onDismiss={onDismiss} />
    </div>
  )
}

export function Dismiss({ onDismiss }: { readonly onDismiss: () => void }) {
  return (
    <button
      type="button"
      className="session-notice-dismiss"
      aria-label="Dismiss"
      title="Dismiss"
      onClick={onDismiss}
    >
      <X aria-hidden />
    </button>
  )
}
