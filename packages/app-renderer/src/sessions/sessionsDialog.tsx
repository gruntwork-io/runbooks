import { DateTime, Effect } from "effect"
import { CheckCircle2, Loader2, Trash2, X } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import type {
  EngineClient,
  SavedSessions,
  SavedSessionSummary,
  SessionId,
  SessionSummary,
  StopCheck,
} from "@runbooks/core/protocol"
import { markedOneLine, stopAsk } from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { Button } from "@runbooks/ui/button"
import { DialogDescription, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"
import { FIND_IGNORE } from "../find/matches.ts"
import { ago } from "./ago.ts"
import type { SessionRequests } from "./requests.ts"
import {
  deleting,
  groupByRunbook,
  listing,
  resetting,
  resuming,
  scriptRunning,
} from "./savedSessions.ts"

type Stopping =
  | {
      readonly _tag: "Switch"
      readonly target: SavedSessionSummary
      /** A browser moves the focus off the row, disabled during the ask, at its next frame. */
      readonly from: Element | null
      readonly check: StopCheck
    }
  | { readonly _tag: "Reset"; readonly check: StopCheck }

export function Sessions({
  engine,
  current,
  onOpened,
  requests,
}: {
  readonly engine: EngineClient
  readonly current: SessionSummary | undefined
  readonly onOpened: (session: SessionId) => void
  readonly requests: SessionRequests
}) {
  const [open, setOpen] = useState(false)
  const [stopping, setStopping] = useState<Stopping | undefined>(undefined)
  const [switching, setSwitching] = useState<SessionId | undefined>(undefined)
  const [said, setSaid] = useState<string | undefined>(undefined)
  const [resetSaid, setResetSaid] = useState<string | undefined>(undefined)
  const asked = useRef(0)
  const beingReplaced = useRef<SessionId | undefined>(undefined)

  useEffect(() => {
    beingReplaced.current = undefined
  }, [current?.session])

  useEffect(() => requests.onSwitchSession(() => setOpen(true)), [requests])

  const close = () => {
    asked.current += 1
    setOpen(false)
    setSwitching(undefined)
    setSaid(undefined)
  }

  const switchTo = (target: SavedSessionSummary, stop: boolean) => {
    const replacing = current?.session
    if (replacing !== undefined && beingReplaced.current === replacing) return
    beingReplaced.current = replacing
    const at = asked.current
    const from = document.activeElement
    setSaid(undefined)
    setSwitching(target.session)
    const ask = Effect.gen(function* () {
      if (!stop && replacing !== undefined) {
        const check = yield* scriptRunning(engine, replacing)
        if (check !== "none") return check
      }
      return yield* resuming(engine, target, current)
    })
    Effect.runFork(
      Effect.flatMap(ask, (result) =>
        Effect.sync(() => {
          if (typeof result !== "string" && result._tag === "Switched") {
            close()
            return onOpened(result.session)
          }
          if (beingReplaced.current === replacing) beingReplaced.current = undefined
          if (at !== asked.current) return
          setSwitching(undefined)
          if (typeof result === "string")
            return setStopping({ _tag: "Switch", target, from, check: result })
          setSaid(result.message)
        }),
      ),
    )
  }

  const reset = (stop: boolean) => {
    if (current === undefined || beingReplaced.current === current.session) return
    const { session } = current
    beingReplaced.current = session
    setResetSaid(undefined)
    const ask = Effect.gen(function* () {
      if (!stop) {
        const check = yield* scriptRunning(engine, session)
        if (check !== "none") return check
      }
      return yield* resetting(engine, current)
    })
    Effect.runFork(
      Effect.flatMap(ask, (result) =>
        Effect.sync(() => {
          if (typeof result !== "string" && result._tag === "Switched")
            return onOpened(result.session)
          if (beingReplaced.current === session) beingReplaced.current = undefined
          if (typeof result === "string") return setStopping({ _tag: "Reset", check: result })
          setResetSaid(result.message)
        }),
      ),
    )
  }

  useEffect(() => requests.onResetSession(() => reset(false)))

  const confirm =
    stopping === undefined ? null : (
      <StopConfirm
        stopping={stopping}
        onKeep={() => setStopping(undefined)}
        onStop={() => {
          setStopping(undefined)
          if (stopping._tag === "Reset") reset(true)
          else switchTo(stopping.target, true)
        }}
      />
    )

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
          onDeleted={requests.sessionDeleted}
          onClose={close}
        >
          {confirm}
        </SessionsList>
      ) : (
        confirm
      )}
    </>
  )
}

function SessionsList({
  engine,
  current,
  switching,
  said,
  onSay,
  onSwitch,
  onDeleted,
  onClose,
  children,
}: {
  readonly engine: EngineClient
  readonly current: SessionSummary | undefined
  readonly switching: SessionId | undefined
  readonly said: string | undefined
  readonly onSay: (message: string | undefined) => void
  readonly onSwitch: (target: SavedSessionSummary) => void
  readonly onDeleted: (session: SessionId) => void
  readonly onClose: () => void
  readonly children: ReactNode
}) {
  const [listed, setListed] = useState<SavedSessions | undefined>(undefined)
  const [now, setNow] = useState(0)
  const [query, setQuery] = useState("")
  const [confirming, setConfirming] = useState<SessionId | undefined>(undefined)
  const [removing, setRemoving] = useState<SessionId | undefined>(undefined)
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    Effect.runFork(
      Effect.flatMap(listing(engine), (result) =>
        Effect.sync(() => {
          if (!live.current) return
          if ("_tag" in result) return onSay(result.message)
          setNow(Date.now())
          setListed(result)
        }),
      ),
    )
    return () => {
      live.current = false
    }
  }, [engine, onSay])

  const remove = (target: SavedSessionSummary) => {
    onSay(undefined)
    setRemoving(target.session)
    Effect.runFork(
      Effect.flatMap(deleting(engine, target), (result) =>
        Effect.sync(() => {
          if (result === undefined) onDeleted(target.session)
          if (!live.current) return
          setRemoving(undefined)
          setConfirming(undefined)
          if (result !== undefined) return onSay(result.message)
          setListed((before) =>
            before === undefined
              ? before
              : {
                  ...before,
                  sessions: before.sessions.filter((s) => s.session !== target.session),
                },
          )
        }),
      ),
    )
  }

  const busy = switching !== undefined || removing !== undefined
  const groups = groupByRunbook(listed?.sessions ?? [], query, current?.path)
  return (
    <AppModal
      className="sessions-dialog"
      bodyClassName="flex flex-col"
      backdrop="sessions-backdrop"
      onClose={onClose}
      {...FIND_IGNORE}
    >
      <DialogHeader>
        <DialogTitle>Sessions</DialogTitle>
        <DialogDescription>
          Open a saved session to pick up where it left off, or delete one you no longer need.
        </DialogDescription>
      </DialogHeader>
      <input
        type="search"
        className="sessions-filter"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Filter by session name or runbook"
        aria-label="Filter sessions"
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
            <section key={group.path} aria-label={markedOneLine(group.path)}>
              <h3 className="sessions-runbook" title={markedOneLine(group.path)}>
                {markedOneLine(group.path)}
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
      {children}
    </AppModal>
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

function StopConfirm({
  stopping,
  onKeep,
  onStop,
}: {
  readonly stopping: Stopping
  readonly onKeep: () => void
  readonly onStop: () => void
}) {
  const from = stopping._tag === "Switch" ? stopping.from : null
  const ask = stopAsk(stopping._tag === "Switch" ? stopping.target.name : undefined, stopping.check)
  return (
    <AppModal
      className="sessions-confirm"
      backdrop="sessions-confirm-backdrop"
      role="alertdialog"
      showCloseButton={false}
      {...(from instanceof HTMLElement ? { onFocusBack: () => from.focus() } : {})}
      onClose={onKeep}
      {...FIND_IGNORE}
    >
      <DialogHeader>
        <DialogTitle>{ask.title}</DialogTitle>
        <DialogDescription>{ask.detail}</DialogDescription>
      </DialogHeader>
      <div className="sessions-confirm-actions">
        <Button variant="outline" onClick={onKeep}>
          {ask.keep}
        </Button>
        <Button onClick={onStop}>{ask.stop}</Button>
      </div>
    </AppModal>
  )
}
