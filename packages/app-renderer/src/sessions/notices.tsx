import { DateTime } from "effect"
import { Flag, History, X } from "lucide-react"
import { useState } from "react"
import type { ResumeProblem } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import type { Opened } from "../live.ts"
import { ago } from "./ago.ts"
import { useNotSaved } from "../following.ts"
import { useOpened, useSessionName } from "./following.ts"
import type { SessionRequests } from "./requests.ts"

const list = new Intl.ListFormat("en", { type: "conjunction" })

export function problemText(problem: ResumeProblem, unencrypted = false): string {
  const blocks = list.format(problem.blocks)
  switch (problem._tag) {
    case "OlderVersion":
      return `An older Runbooks saved the runs of ${blocks}, so they were not kept. Their values and sign-ins were.`
    case "NewerVersion":
      return `A newer Runbooks saved what ${blocks} held, which this one can't read, so they start over.`
    case "RunbookChanged":
      return problem.blocks.length === 0
        ? "The runbook changed since then."
        : `The runbook changed since then, so the runs of ${blocks} were not kept.`
    case "Unreadable":
      if (!unencrypted) return `What ${blocks} held could not be decrypted, so they start over.`
      return problem.blocks.length === 1
        ? `Runbooks can't read your saved progress for this step right now: ${blocks}. It comes back once your progress can be saved again, unless you do the step again first.`
        : `Runbooks can't read your saved progress for these steps right now: ${blocks}. It comes back once your progress can be saved again, except for steps you do again first.`
  }
}

export function OpenedNotice({
  name: opening,
  requests,
}: {
  readonly name: string
  readonly requests: SessionRequests
}) {
  const name = useSessionName() ?? opening
  const opened = useOpened()
  const [dismissed, setDismissed] = useState(false)
  const [now] = useState(() => Date.now())
  return opened === undefined || dismissed ? null : (
    <SessionNotice
      name={name}
      opened={opened}
      now={now}
      onDismiss={() => setDismissed(true)}
      onStartOver={requests.resetSession}
      onSwitch={requests.switchSession}
    />
  )
}

export function SessionNotice({
  name,
  opened,
  now,
  onDismiss,
  onStartOver,
  onSwitch,
}: {
  readonly name: string
  readonly opened: Opened
  readonly now: number
  readonly onDismiss: () => void
  readonly onStartOver: () => void
  readonly onSwitch: () => void
}) {
  const { resumed, previousFinished, finished } = opened
  const unencrypted = useNotSaved()?.unencrypted === true
  const when = (at: DateTime.Utc) => ago(DateTime.toEpochMillis(at), now)
  if (resumed !== undefined) {
    const finishedAt = resumed.finishedAt ?? finished?.at
    return (
      <div role="status" className="session-notice">
        <History aria-hidden />
        <div className="session-notice-text">
          <p className="session-notice-title">Resumed session {name}</p>
          <p>
            Last used {when(resumed.lastUsed)}.{" "}
            {resumed.unsaved
              ? "Runbooks couldn't save what you did last time, so it isn't shown. The session's files are still here."
              : "Its blocks, files and environment are as you left them."}
            {finishedAt === undefined
              ? null
              : ` You finished this runbook in it (${when(finishedAt)}), so opening the runbook again won't resume it.`}
          </p>
          {resumed.problems.length === 0 ? null : (
            <ul aria-label="Not resumed">
              {resumed.problems.map((problem, index) => (
                <li key={index}>{problemText(problem, unencrypted)}</li>
              ))}
            </ul>
          )}
        </div>
        <Button variant="outline" size="sm" className="shrink-0" onClick={onStartOver}>
          Start new session
        </Button>
        <Dismiss onDismiss={onDismiss} />
      </div>
    )
  }
  if (previousFinished !== undefined)
    return (
      <div role="status" className="session-notice">
        <Flag aria-hidden />
        <div className="session-notice-text">
          <p className="session-notice-title">New session {name}</p>
          <p>
            You finished this runbook in session {previousFinished.name} (
            {when(previousFinished.at)}), so it opened in a new one. The finished session is still
            saved.
          </p>
        </div>
        <Button variant="outline" size="sm" className="shrink-0" onClick={onSwitch}>
          Switch session…
        </Button>
        <Dismiss onDismiss={onDismiss} />
      </div>
    )
  return null
}

export function Dismiss({ onDismiss }: { readonly onDismiss: () => void }) {
  return (
    <button
      type="button"
      className="session-notice-dismiss"
      aria-label="Dismiss"
      onClick={onDismiss}
    >
      <X aria-hidden />
    </button>
  )
}
