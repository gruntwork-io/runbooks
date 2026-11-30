/**
 * The saved sessions, as today's Sessions dialog has them
 * (web/src/components/layout/SessionsDialog.tsx). File > Switch Session…
 * (`SessionRequests.switchSession`) opens it, and so does a new session's notice after a
 * finished one, with a session open or none:
 *
 * - Every saved session, grouped by runbook, the runbook the window shows
 *   first, each with when it was last used, and Finished when a run
 *   finished it. A filter narrows them by name or runbook.
 * - A click opens one in place of the session the window shows
 *   (`ResumeSession`), which closes and stays saved. The window then shows
 *   the one that opened (`onOpened`). One whose runbook file is gone can't
 *   be opened, nor can one that is open: the window's own, or one an agent
 *   opened.
 * - Any session that isn't open can be deleted: its files go to the trash
 *   (`DeleteSavedSession`).
 *
 * File > Reset Session (`SessionRequests.resetSession`), and a resumed
 * session's notice,
 * start the session the window shows over, in a new session in its place
 * (`ResetSession`). A switch or a reset closes that session, which stops a
 * script running in it, so either asks first while the engine says one is.
 * What the engine says instead of opening one shows here: in the dialog,
 * or above the runbook for a reset.
 */
import { DateTime, Effect } from "effect"
import { CheckCircle2, Loader2, Trash2, X } from "lucide-react"
import { type ReactNode, useEffect, useId, useRef, useState } from "react"
import type {
  EngineClient,
  SavedSessions,
  SavedSessionSummary,
  SessionId,
  SessionSummary,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { ago } from "./ago.ts"
import type { SessionRequests } from "./requests.ts"
import {
  deleting,
  groupByRunbook,
  listing,
  resetting,
  resuming,
  type Said,
  scriptRunning,
  type Switched,
} from "./savedSessions.ts"

/** What waits for the person to agree to stop the running script. */
type Stopping =
  | { readonly _tag: "Switch"; readonly target: SavedSessionSummary }
  | { readonly _tag: "Reset" }

export function Sessions({
  engine,
  current,
  onOpened,
  requests,
}: {
  readonly engine: EngineClient
  /** The session the window shows, if any: a switch or a reset replaces it. */
  readonly current: SessionSummary | undefined
  /** Shows `session`, which the engine opened in place of `current`. */
  readonly onOpened: (session: SessionId) => void
  /** The window's: what its menus ask of the sessions. */
  readonly requests: SessionRequests
}) {
  // Each time the dialog opens, it lists the sessions afresh: its list mounts.
  const [open, setOpen] = useState(false)
  const [stopping, setStopping] = useState<Stopping | undefined>(undefined)
  const [switching, setSwitching] = useState<SessionId | undefined>(undefined)
  const [said, setSaid] = useState<string | undefined>(undefined)
  const [resetSaid, setResetSaid] = useState<string | undefined>(undefined)
  // What answers once the dialog it was asked from closed is not shown.
  const asked = useRef(0)

  useEffect(() => requests.onSwitchSession(() => setOpen(true)), [requests])

  const close = () => {
    asked.current += 1
    setOpen(false)
    setSwitching(undefined)
    setSaid(undefined)
  }

  const switched = (result: Switched | Said) => {
    setSwitching(undefined)
    if (result._tag === "Said") return setSaid(result.message)
    close()
    onOpened(result.session)
  }

  const switchTo = (target: SavedSessionSummary, stop: boolean) => {
    const at = asked.current
    setSaid(undefined)
    setSwitching(target.session)
    const replacing = current?.session
    const ask = Effect.gen(function* () {
      if (!stop && replacing !== undefined && (yield* scriptRunning(engine, replacing)))
        return "running" as const
      return yield* resuming(engine, target, replacing)
    })
    void Effect.runPromise(ask).then((result) => {
      if (at !== asked.current) return
      if (result !== "running") return switched(result)
      setSwitching(undefined)
      setStopping({ _tag: "Switch", target })
    })
  }

  const reset = (stop: boolean) => {
    if (current === undefined) return
    const { session } = current
    setResetSaid(undefined)
    const ask = Effect.gen(function* () {
      if (!stop && (yield* scriptRunning(engine, session))) return "running" as const
      return yield* resetting(engine, session)
    })
    void Effect.runPromise(ask).then((result) => {
      if (result === "running") return setStopping({ _tag: "Reset" })
      if (result._tag === "Said") return setResetSaid(result.message)
      onOpened(result.session)
    })
  }

  useEffect(() => requests.onResetSession(() => reset(false)))

  return (
    <>
      {resetSaid === undefined ? null : (
        <div role="alert" className="sessions-reset-problem">
          <p>{resetSaid}</p>
          <button
            type="button"
            className="session-notice-dismiss"
            aria-label="Dismiss"
            onClick={() => setResetSaid(undefined)}
          >
            <X aria-hidden />
          </button>
        </div>
      )}
      {open ? (
        <SessionsList
          engine={engine}
          current={current}
          switching={switching}
          said={said}
          onSay={setSaid}
          onSwitch={(target) => switchTo(target, false)}
          onClose={close}
        />
      ) : null}
      {stopping === undefined ? null : (
        <StopConfirm
          stopping={stopping}
          onKeep={() => setStopping(undefined)}
          onStop={() => {
            setStopping(undefined)
            if (stopping._tag === "Reset") reset(true)
            else switchTo(stopping.target, true)
          }}
        />
      )}
    </>
  )
}

/** The dialog's list: read from the engine as it opens, and kept as rows are deleted. */
function SessionsList({
  engine,
  current,
  switching,
  said,
  onSay,
  onSwitch,
  onClose,
}: {
  readonly engine: EngineClient
  readonly current: SessionSummary | undefined
  /** The session being opened, while the engine opens it. */
  readonly switching: SessionId | undefined
  /** What the engine said instead of doing what the dialog asked, if it did. */
  readonly said: string | undefined
  readonly onSay: (message: string | undefined) => void
  readonly onSwitch: (target: SavedSessionSummary) => void
  readonly onClose: () => void
}) {
  const [listed, setListed] = useState<SavedSessions | undefined>(undefined)
  // Read once: each row says how long ago as of when the list was read.
  const [now, setNow] = useState(0)
  const [query, setQuery] = useState("")
  const [confirming, setConfirming] = useState<SessionId | undefined>(undefined)
  const [removing, setRemoving] = useState<SessionId | undefined>(undefined)
  const title = useId()
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    void Effect.runPromise(listing(engine)).then((result) => {
      if (!live.current) return
      if ("_tag" in result) return onSay(result.message)
      setNow(Date.now())
      setListed(result)
    })
    return () => {
      live.current = false
    }
  }, [engine, onSay])

  const remove = (target: SavedSessionSummary) => {
    onSay(undefined)
    setRemoving(target.session)
    void Effect.runPromise(deleting(engine, target)).then((result) => {
      if (!live.current) return
      setRemoving(undefined)
      setConfirming(undefined)
      if (result !== undefined) return onSay(result.message)
      setListed((before) =>
        before === undefined
          ? before
          : { ...before, sessions: before.sessions.filter((s) => s.session !== target.session) },
      )
    })
  }

  const busy = switching !== undefined || removing !== undefined
  const groups = groupByRunbook(listed?.sessions ?? [], query, current?.path)
  return (
    <Modal className="sessions-dialog" labelledBy={title} onClose={onClose}>
      <div className="sessions-dialog-header">
        <h2 id={title}>Sessions</h2>
        <button
          type="button"
          className="session-notice-dismiss"
          aria-label="Close"
          onClick={onClose}
        >
          <X aria-hidden />
        </button>
      </div>
      <p className="sessions-dialog-description">
        Open a saved session to pick up where it left off, or delete one you no longer need.
      </p>
      <input
        type="search"
        className="sessions-filter"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Filter by session name or runbook"
        aria-label="Filter sessions"
        data-autofocus
      />
      {said === undefined ? null : (
        <p role="alert" className="sessions-said">
          {said}
        </p>
      )}
      <div className="sessions-groups">
        {listed === undefined ? (
          said === undefined ? (
            <p className="sessions-quiet">
              <Loader2 aria-hidden className="animate-spin" /> Loading sessions…
            </p>
          ) : null
        ) : listed.sessions.length === 0 ? (
          <p className="sessions-quiet">No saved sessions yet.</p>
        ) : groups.length === 0 ? (
          <p className="sessions-quiet">No sessions match {query.trim()}.</p>
        ) : (
          groups.map((group) => (
            <section key={group.path} aria-label={group.path}>
              <h3 className="sessions-runbook" title={group.path}>
                {group.path}
              </h3>
              <ul>
                {group.sessions.map((session) => (
                  <SessionRow
                    key={session.session}
                    session={session}
                    now={now}
                    busy={busy}
                    switching={switching === session.session}
                    confirming={confirming === session.session}
                    removing={removing === session.session}
                    onSwitch={() => onSwitch(session)}
                    onDelete={() => setConfirming(session.session)}
                    onConfirm={() => remove(session)}
                    onCancel={() => setConfirming(undefined)}
                  />
                ))}
              </ul>
            </section>
          ))
        )}
        {listed?.more === true ? (
          <p className="sessions-quiet">
            These are the {listed.sessions.length} sessions you used most recently.
          </p>
        ) : null}
      </div>
    </Modal>
  )
}

function SessionRow({
  session,
  now,
  busy,
  switching,
  confirming,
  removing,
  onSwitch,
  onDelete,
  onConfirm,
  onCancel,
}: {
  readonly session: SavedSessionSummary
  readonly now: number
  /** Whether another switch or delete is under way. */
  readonly busy: boolean
  readonly switching: boolean
  readonly confirming: boolean
  readonly removing: boolean
  readonly onSwitch: () => void
  readonly onDelete: () => void
  readonly onConfirm: () => void
  readonly onCancel: () => void
}) {
  const { name, open, finishedAt, runbookFound } = session
  return (
    <li className="sessions-row">
      <button
        type="button"
        className="sessions-row-open"
        // An open one is the window's, or an agent's: the window takes neither from there.
        disabled={open || !runbookFound || busy}
        onClick={onSwitch}
      >
        <span className="sessions-row-name">
          <span>{name}</span>
          {open ? <span className="sessions-badge">Open</span> : null}
          {finishedAt === undefined ? null : (
            <span className="sessions-badge sessions-badge-finished">
              <CheckCircle2 aria-hidden />
              Finished
            </span>
          )}
          {switching ? (
            <span className="sessions-quiet">
              <Loader2 aria-hidden className="animate-spin" />
              Opening…
            </span>
          ) : null}
        </span>
        <span className="sessions-row-used">
          Used {ago(DateTime.toEpochMillis(session.usedAt), now)}
        </span>
        {runbookFound ? null : (
          <span className="sessions-row-gone">Its runbook is gone, so it can't be opened.</span>
        )}
      </button>
      {confirming ? (
        <span className="sessions-row-confirm">
          <span>Delete it? Its files go to the trash.</span>
          <button
            type="button"
            className="sessions-icon sessions-icon-delete"
            aria-label={removing ? "Deleting…" : "Delete"}
            title={`Delete ${name}`}
            disabled={removing}
            onClick={onConfirm}
          >
            {removing ? <Loader2 aria-hidden className="animate-spin" /> : <Trash2 aria-hidden />}
          </button>
          <button
            type="button"
            className="sessions-icon"
            aria-label="Cancel"
            title="Keep this session"
            disabled={removing}
            onClick={onCancel}
          >
            <X aria-hidden />
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="sessions-icon"
          aria-label={`Delete ${name}`}
          title={open ? "Switch to another session to delete this one" : "Delete session"}
          disabled={open || busy}
          onClick={onDelete}
        >
          <Trash2 aria-hidden />
        </button>
      )}
    </li>
  )
}

/** Asks before a switch or a reset stops the script running in the session the window shows. */
function StopConfirm({
  stopping,
  onKeep,
  onStop,
}: {
  readonly stopping: Stopping
  readonly onKeep: () => void
  readonly onStop: () => void
}) {
  const title = useId()
  return (
    <Modal className="sessions-confirm" role="alertdialog" labelledBy={title} onClose={onKeep}>
      <h2 id={title}>Stop the running script?</h2>
      <p>
        {stopping._tag === "Switch"
          ? `A script is still running. Switching to ${stopping.target.name} stops it.`
          : "A script is still running. Starting the runbook over stops it."}
      </p>
      <div className="sessions-confirm-actions">
        <Button variant="outline" data-autofocus onClick={onKeep}>
          Keep running
        </Button>
        <Button onClick={onStop}>
          {stopping._tag === "Switch" ? "Stop and switch" : "Stop and start over"}
        </Button>
      </div>
    </Modal>
  )
}

/**
 * A modal dialog, the browser's own (`showModal`): the rest of the window
 * is inert while it is up, it takes the focus (the element marked
 * `data-autofocus`, if any), and Escape or a click beside it closes it.
 */
function Modal({
  className,
  role,
  labelledBy,
  onClose,
  children,
}: {
  readonly className: string
  readonly role?: "alertdialog"
  readonly labelledBy: string
  readonly onClose: () => void
  readonly children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (dialog === null) return
    dialog.showModal()
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={className}
      role={role}
      aria-labelledby={labelledBy}
      onCancel={(event) => {
        // Escape: the window closes it, so it stays open while it shows.
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        // The dialog's own box is the backdrop beside its content.
        if (event.target === event.currentTarget) onClose()
      }}
    >
      {children}
    </dialog>
  )
}
