/**
 * What the window says of how the session opened, at the top of the
 * runbook until the person dismisses it, as today's SessionResumedNotice
 * and FinishedSessionNotice say it:
 *
 * - The engine resumed a saved session (`SessionView.resumed`): its name,
 *   when it was last used, when its runbook was finished in it if it was,
 *   and what it did not take back (`ResumeProblem`), which today's app
 *   does not say. Start new session starts the runbook over instead
 *   (`onStartOver`).
 * - The engine started a new session in place of a finished one
 *   (`SessionView.previousFinished`): its name and when it was finished.
 *   Switch session… opens the Sessions dialog (`onSwitch`), to go back to
 *   the finished one or another.
 */
import { DateTime } from "effect"
import { Flag, History, X } from "lucide-react"
import { useState } from "react"
import type { ResumeProblem } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import type { Opened } from "../live.ts"
import { ago } from "./ago.ts"
import { useOpened, useSessionName } from "./following.ts"
import type { SessionRequests } from "./requests.ts"

const list = new Intl.ListFormat("en", { type: "conjunction" })

/** What a resumed session did not take back, as a sentence. */
export function problemText(problem: ResumeProblem): string {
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
      return `What ${blocks} held could not be decrypted, so they start over.`
  }
}

/**
 * The notice of how the session the window follows opened, once the window
 * has read it, until the person dismisses it.
 */
export function OpenedNotice({
  name: opening,
  requests,
}: {
  /** The session's name as the window opened it, which shows until the window reads it. */
  readonly name: string
  /** The window's: what its menus ask of the sessions. */
  readonly requests: SessionRequests
}) {
  const name = useSessionName() ?? opening
  const opened = useOpened()
  const [dismissed, setDismissed] = useState(false)
  // Read once: a notice says how long ago as of when it showed.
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
  /** The session's name now. */
  readonly name: string
  readonly opened: Opened
  /** The time to say each time relative to, in milliseconds. */
  readonly now: number
  readonly onDismiss: () => void
  /** Starts the runbook over, in a new session in this one's place: Reset Session's. */
  readonly onStartOver: () => void
  /** Opens the Sessions dialog: Switch Session…'s. */
  readonly onSwitch: () => void
}) {
  const { resumed, previousFinished, finished } = opened
  const when = (at: DateTime.Utc) => ago(DateTime.toEpochMillis(at), now)
  if (resumed !== undefined) {
    // A session saved as finished says when; one a run or a mark finished since, which block too.
    const finishedAt = resumed.finishedAt ?? finished?.at
    return (
      <div role="status" className="session-notice">
        <History aria-hidden />
        <div className="session-notice-text">
          <p className="session-notice-title">Resumed session {name}</p>
          <p>
            Last used {when(resumed.lastUsed)}. Its blocks, files and environment are as you left
            them.
            {finishedAt === undefined
              ? null
              : ` You finished this runbook in it (${when(finishedAt)}), so opening the runbook again won't resume it.`}
          </p>
          {resumed.problems.length === 0 ? null : (
            <ul aria-label="Not resumed">
              {resumed.problems.map((problem, index) => (
                <li key={index}>{problemText(problem)}</li>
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

/** A notice's X, which hides it: the PATH notice's too (system/pathNotice.tsx). */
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
