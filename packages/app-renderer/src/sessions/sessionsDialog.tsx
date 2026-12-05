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
 *   (`ResumeSession`), which closes and stays saved. The window then asks
 *   again what is shown (`onOpened`): the one that opened, which the
 *   engine lists last. One whose runbook file is gone can't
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
 * It sends one switch or reset of the shown session at a time: another,
 * asked before the window shows the session the first opened, does nothing.
 * What the engine says instead of opening one shows here: in the dialog,
 * or above the runbook for a reset.
 */
import { DateTime, Effect } from "effect"
import { CheckCircle2, Loader2, Trash2, X } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import type {
  EngineClient,
  SavedSessions,
  SavedSessionSummary,
  SessionId,
  SessionSummary,
} from "@runbooks/core/protocol"
import { markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogPortal,
  DialogTitle,
} from "@runbooks/ui/dialog"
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

/** What waits for the person to agree to stop the running script. */
type Stopping =
  | {
      readonly _tag: "Switch"
      readonly target: SavedSessionSummary
      /**
       * What had the focus as the switch was asked, its row: the ask gives
       * it back there. The row is disabled while the engine answers, and a
       * browser moves the focus off a disabled element at its next frame.
       */
      readonly from: Element | null
    }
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
  // Counts the list's closes: a switch's answer that switched nothing is
  // not shown once the list it was asked from closed.
  const asked = useRef(0)
  // The shown session a reset or a switch is replacing, from its ask until
  // the window shows another: a second reset or switch of it meanwhile, as
  // a double click sends, does nothing. The engine would refuse it as busy,
  // and the window would say so.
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
      if (!stop && replacing !== undefined && (yield* scriptRunning(engine, replacing)))
        return "running" as const
      return yield* resuming(engine, target, current)
    })
    Effect.runFork(
      Effect.flatMap(ask, (result) =>
        Effect.sync(() => {
          // The engine has switched, so the window shows what it opened, the list open or not.
          if (result !== "running" && result._tag === "Switched") {
            close()
            return onOpened(result.session)
          }
          if (beingReplaced.current === replacing) beingReplaced.current = undefined
          if (at !== asked.current) return
          setSwitching(undefined)
          if (result === "running") return setStopping({ _tag: "Switch", target, from })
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
      if (!stop && (yield* scriptRunning(engine, session))) return "running" as const
      return yield* resetting(engine, current)
    })
    Effect.runFork(
      Effect.flatMap(ask, (result) =>
        Effect.sync(() => {
          if (result !== "running" && result._tag === "Switched") return onOpened(result.session)
          if (beingReplaced.current === session) beingReplaced.current = undefined
          if (result === "running") return setStopping({ _tag: "Reset" })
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

/** The dialog's list: read from the engine as it opens, and kept as rows are deleted. */
function SessionsList({
  engine,
  current,
  switching,
  said,
  onSay,
  onSwitch,
  onClose,
  children,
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
  /**
   * A dialog over this one, which asks before a switch or a reset stops a
   * script. Drawn inside this one, Radix counts a press or the focus in it
   * as in this one, so this one stays open under it and after it.
   */
  readonly children: ReactNode
}) {
  const [listed, setListed] = useState<SavedSessions | undefined>(undefined)
  // Read once: each row says how long ago as of when the list was read.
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
    <Modal
      // The dialog's own width, as today's: it asked for max-w-2xl, which
      // the dialog's sm:max-w-lg overrode from a small window up.
      className="sessions-dialog"
      backdrop="sessions-backdrop"
      title="Sessions"
      description="Open a saved session to pick up where it left off, or delete one you no longer need."
      closeButton
      onClose={onClose}
    >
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
          <span>{markedOneLine(name)}</span>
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
            title={`Delete ${markedOneLine(name)}`}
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
          aria-label={`Delete ${markedOneLine(name)}`}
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
  return (
    <Modal
      className="sessions-confirm"
      backdrop="sessions-confirm-backdrop"
      role="alertdialog"
      {...(stopping._tag === "Switch" ? { returnFocusTo: stopping.from } : {})}
      title="Stop the running script?"
      description={
        stopping._tag === "Switch"
          ? `A script is still running. Switching to ${markedOneLine(stopping.target.name)} stops it.`
          : "A script is still running. Starting the runbook over stops it."
      }
      onClose={onKeep}
    >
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
 * A dialog of the sessions package's, on the kit's (`@runbooks/ui/dialog`)
 * as the AI Agent Access dialog draws one (agentAccess.tsx): not modal to
 * Radix, whose modal locks the page's scroll with a `<style>` element the
 * CSP refuses, so it says it is modal (`aria-modal`) and dims the page with
 * a backdrop of its own. It takes the focus (the element marked
 * `data-autofocus`), and Escape, its Close, a click beside it or focus
 * leaving it closes it (`onClose`). A dialog drawn in its children is in
 * it to Radix, which goes by the React tree: a press or the focus there
 * keeps it open, and Escape closes that one alone. Closed, it gives the
 * focus back to what had it as it opened (or `returnFocusTo`), unless the
 * person moved it elsewhere.
 */
function Modal({
  className,
  backdrop,
  role,
  title,
  description,
  closeButton = false,
  returnFocusTo,
  onClose,
  children,
}: {
  /** Its content's classes, after the kit's, which they override where they clash. */
  readonly className: string
  /** Its backdrop's test id. */
  readonly backdrop: string
  readonly role?: "alertdialog"
  readonly title: string
  readonly description: string
  /** Draws the kit's Close, the X at its top right. */
  readonly closeButton?: boolean
  /** What to give the focus back to, closed: by default, what had it as it opened. */
  readonly returnFocusTo?: Element | null
  readonly onClose: () => void
  readonly children: ReactNode
}) {
  // Read as it mounts: what had the focus as it opened.
  const [opener] = useState(() => returnFocusTo ?? document.activeElement)
  const content = useRef<HTMLDivElement>(null)
  return (
    <Dialog modal={false} open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPortal>
        <div aria-hidden data-testid={backdrop} className="sessions-backdrop" />
      </DialogPortal>
      <DialogContent
        ref={content}
        // Radix's own, "dialog", unless it is an alert dialog.
        {...(role === undefined ? {} : { role })}
        aria-modal="true"
        className={className}
        showCloseButton={closeButton}
        {...FIND_IGNORE}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          content.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus()
        }}
        onCloseAutoFocus={(event) => {
          // Radix gives it to a trigger, which a menu's command has none of.
          event.preventDefault()
          const now = document.activeElement
          const moved = now !== null && now !== document.body && now.isConnected
          if (!moved && opener instanceof HTMLElement) opener.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}
