import { DateTime, Effect } from "effect"
import { CheckCircle2, Loader2, Trash2, X } from "lucide-react"
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import type {
  EngineClient,
  SavedSessions,
  SavedSessionSummary,
  SessionId,
  SessionSummary,
  StepProgress,
  ScriptCheck,
} from "@runbooks/core/protocol"
import { markedOneLine, stopAsk } from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { Button } from "@runbooks/ui/button"
import { DialogDescription, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"
import { FIND_IGNORE } from "../find/matches.ts"
import { ignoreHeldKey } from "../heldKey.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { savedProgressText } from "../progress.tsx"
import { hostPlatform } from "../system/pathCopying.ts"
import { ago } from "./ago.ts"
import { Dismiss } from "./notices.tsx"
import { focusRecentPlace, recentPlaceOf } from "./recentSessions.tsx"
import type { SessionRequests } from "./requests.ts"
import {
  canChoose,
  deleting,
  focusAfterDelete,
  type FocusTarget,
  groupByRunbook,
  listing,
  resetting,
  resuming,
  rowState,
  type RowState,
  scriptRunning,
} from "./savedSessions.ts"

const TAGS: Readonly<Record<RowState, string | undefined>> = {
  onScreen: "On screen",
  agent: "Open in an AI agent",
  behind: undefined,
  closed: undefined,
}

const BIN_TITLES: Readonly<Record<RowState, string>> = {
  onScreen: "Switch to another session to delete this one",
  behind: "Switch to this session, then to another, to delete it",
  agent: "An AI agent has this session open, so it can't be deleted",
  closed: "Delete session",
}

const progressLine = (progress: StepProgress): string => {
  const { cantRun, next } = progress
  const count = savedProgressText(progress)
  return cantRun > 0 || next === undefined ? count : `${count} · next: ${next}`
}

type Stopping =
  | {
      readonly _tag: "Switch"
      readonly target: SavedSessionSummary
      /** A browser moves the focus off the row, disabled during the ask, at its next frame. */
      readonly from: Element | null
      readonly check: ScriptCheck
    }
  | { readonly _tag: "Reset"; readonly check: ScriptCheck }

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
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const [leaving, setLeaving] = useState<ReadonlySet<SessionId>>(new Set<SessionId>())
  const recentPlace = useRef<number | undefined>(undefined)
  const asked = useRef(0)
  const beingReplaced = useRef<SessionId | undefined>(undefined)

  useEffect(() => {
    beingReplaced.current = undefined
  }, [current?.session])

  useEffect(
    () =>
      requests.onSwitchSession(() => {
        recentPlace.current = recentPlaceOf(document.activeElement)
        setStopping(undefined)
        setOpen(true)
      }),
    [requests],
  )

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
    const inList = open
    setSaid(undefined)
    setProblem(undefined)
    setSwitching(target.session)
    const ask = Effect.gen(function* () {
      if (!stop && replacing !== undefined) {
        const check = yield* scriptRunning(engine, replacing)
        if (check !== 0) return { _tag: "Ask", check } as const
      }
      return yield* resuming(engine, target, current)
    })
    Effect.runFork(
      Effect.flatMap(ask, (result) =>
        Effect.sync(() => {
          if (result._tag === "Switched") {
            close()
            return onOpened(result.session)
          }
          if (beingReplaced.current === replacing) beingReplaced.current = undefined
          if (inList && at !== asked.current) return
          setSwitching(undefined)
          if (result._tag === "Ask")
            return setStopping({ _tag: "Switch", target, from, check: result.check })
          if (inList) setSaid(result.message)
          else setProblem(result.message)
        }),
      ),
    )
  }

  const remove = (target: SavedSessionSummary, answered: (deleted: boolean) => void) => {
    setSaid(undefined)
    setLeaving((before) => new Set(before).add(target.session))
    Effect.runFork(
      Effect.flatMap(deleting(engine, target), (result) =>
        Effect.sync(() => {
          answered(result === undefined)
          if (result === undefined) return requests.sessionDeleted(target.session)
          setLeaving((before) => new Set([...before].filter((each) => each !== target.session)))
          setSaid(result.message)
        }),
      ),
    )
  }

  const reset = (stop: boolean) => {
    if (current === undefined || beingReplaced.current === current.session) return
    const { session } = current
    beingReplaced.current = session
    setProblem(undefined)
    const ask = Effect.gen(function* () {
      if (!stop) {
        const check = yield* scriptRunning(engine, session)
        if (check !== 0) return { _tag: "Ask", check } as const
      }
      return yield* resetting(engine, current)
    })
    Effect.runFork(
      Effect.flatMap(ask, (result) =>
        Effect.sync(() => {
          if (result._tag === "Switched") return onOpened(result.session)
          if (beingReplaced.current === session) beingReplaced.current = undefined
          if (result._tag === "Ask") return setStopping({ _tag: "Reset", check: result.check })
          setProblem(result.message)
        }),
      ),
    )
  }

  useEffect(() => requests.onResetSession(() => reset(false)))
  useEffect(() => requests.onOpenSession((target) => switchTo(target, false)))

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
      {problem === undefined ? null : (
        <div role="alert" className="sessions-reset-problem">
          <p>{problem}</p>
          <Dismiss onDismiss={() => setProblem(undefined)} />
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
          leaving={leaving}
          onRemove={remove}
          onFocusBack={(opener) => {
            if (opener?.isConnected === true) opener.focus({ preventScroll: true })
            else if (recentPlace.current !== undefined) focusRecentPlace(recentPlace.current)
          }}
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
  leaving,
  onRemove,
  onFocusBack,
  onClose,
  children,
}: {
  readonly engine: EngineClient
  readonly current: SessionSummary | undefined
  readonly switching: SessionId | undefined
  readonly said: string | undefined
  readonly onSay: (message: string | undefined) => void
  readonly onSwitch: (target: SavedSessionSummary) => void
  readonly leaving: ReadonlySet<SessionId>
  readonly onRemove: (target: SavedSessionSummary, answered: (deleted: boolean) => void) => void
  readonly onFocusBack: (opener: HTMLElement | null) => void
  readonly onClose: () => void
  readonly children: ReactNode
}) {
  const [listed, setListed] = useState<SavedSessions | undefined>(undefined)
  const [now, setNow] = useState(0)
  const [query, setQuery] = useState("")
  const [confirming, setConfirming] = useState<SessionId | undefined>(undefined)
  const [removing, setRemoving] = useState<SessionId | undefined>(undefined)
  const live = useRef(true)
  const labels = useId()
  const filter = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const moving = useRef<{ readonly to: FocusTarget | undefined } | undefined>(undefined)

  const rowOf = (session: SessionId) =>
    list.current?.querySelector(`[data-session="${session}"]`) ?? null

  const moveFocus = (to: FocusTarget | undefined) => {
    ignoreHeldKey()
    moving.current = { to }
  }

  useLayoutEffect(() => {
    if (moving.current === undefined) return
    const { to } = moving.current
    moving.current = undefined
    if (to === undefined) return filter.current?.focus()
    const button = to.part === "row" ? ".sessions-row-open" : ".sessions-icon"
    rowOf(to.session)?.querySelector<HTMLElement>(button)?.focus()
  })

  useEffect(() => {
    live.current = true
    Effect.runFork(
      Effect.flatMap(listing(engine, true), (result) =>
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

  const busy = switching !== undefined || removing !== undefined
  const sessions =
    listed?.sessions.filter(({ session }) => session === removing || !leaving.has(session)) ?? []
  const groups = groupByRunbook(sessions, query, current?.path)

  const remove = (target: SavedSessionSummary) => {
    ignoreRepeatedClicks()
    const rows = groups.flatMap((group) => group.sessions)
    const next = focusAfterDelete(rows, target.session, current?.session)
    setRemoving(target.session)
    onRemove(target, (deleted) => {
      if (!live.current) return
      if (rowOf(target.session)?.contains(document.activeElement) === true)
        moveFocus(deleted ? next : { session: target.session, part: "bin" })
      setRemoving(undefined)
      setConfirming(undefined)
    })
  }
  return (
    <AppModal
      className="sessions-dialog"
      bodyClassName="flex flex-col"
      backdrop="sessions-backdrop"
      onClose={onClose}
      onFocusBack={onFocusBack}
      {...FIND_IGNORE}
    >
      <DialogHeader>
        <DialogTitle>Sessions</DialogTitle>
        <DialogDescription>
          Choose a session to go on with it. Each one keeps its progress and files.
        </DialogDescription>
      </DialogHeader>
      <input
        ref={filter}
        type="search"
        className="sessions-filter"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Filter by runbook or session name"
        aria-label="Filter sessions"
      />
      {said === undefined ? null : (
        <p role="alert" className="sessions-said">
          {said}
        </p>
      )}
      <div className="sessions-groups" ref={list}>
        {listed === undefined ? (
          said === undefined ? (
            <p className="sessions-quiet">
              <Loader2 aria-hidden className="animate-spin" /> Loading sessions…
            </p>
          ) : null
        ) : sessions.length === 0 ? (
          <p className="sessions-quiet">No saved sessions yet.</p>
        ) : groups.length === 0 ? (
          <p className="sessions-quiet wrap-anywhere">No sessions match {query.trim()}.</p>
        ) : (
          groups.map((group, at) => (
            <section
              key={group.path}
              role="group"
              aria-labelledby={`${labels}-title-${at} ${labels}-path-${at}`}
            >
              <h3
                id={`${labels}-title-${at}`}
                className="sessions-runbook"
                title={markedOneLine(group.title)}
              >
                {markedOneLine(group.title)}
              </h3>
              <p
                id={`${labels}-path-${at}`}
                className="sessions-path"
                title={markedOneLine(group.path)}
              >
                <bdi dir="ltr">{markedOneLine(group.path)}</bdi>
              </p>
              <ul>
                {group.sessions.map((session) => (
                  <SessionRow
                    key={session.session}
                    session={session}
                    state={rowState(session, current?.session)}
                    now={now}
                    busy={busy}
                    switching={switching === session.session}
                    confirming={confirming === session.session}
                    removing={removing === session.session}
                    onSwitch={() => onSwitch(session)}
                    onDelete={() => {
                      ignoreHeldKey()
                      ignoreRepeatedClicks()
                      setConfirming(session.session)
                    }}
                    onConfirm={() => remove(session)}
                    onCancel={() => {
                      moveFocus({ session: session.session, part: "bin" })
                      setConfirming(undefined)
                    }}
                  />
                ))}
              </ul>
            </section>
          ))
        )}
        {listed?.more === true ? (
          <p className="sessions-quiet">
            These are the {sessions.length} sessions you used most recently.
          </p>
        ) : null}
      </div>
      {children}
    </AppModal>
  )
}

function SessionRow({
  session,
  state,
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
  readonly state: RowState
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
  const { name, finishedAt, runbookFound, progress } = session
  const line = progress === undefined ? name : markedOneLine(progressLine(progress))
  const used = ago(DateTime.toEpochMillis(session.usedAt), now)
  const bin = hostPlatform() === "win32" ? "Recycle Bin" : "Trash"
  const tag = TAGS[state]
  const question = useId()
  const waiting = "aria-disabled:pointer-events-none aria-disabled:[&>svg]:opacity-40"
  return (
    <li className="sessions-row" data-session={session.session}>
      <button
        type="button"
        className="sessions-row-open"
        disabled={!canChoose(state, runbookFound) || busy}
        onClick={onSwitch}
      >
        <span className="sessions-row-name">
          <span title={line}>{line}</span>
          {tag === undefined ? null : <span className="sessions-badge">{tag}</span>}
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
        <span className="sessions-row-used" data-testid="sessions-row-used">
          {progress === undefined ? (
            `Used ${used}`
          ) : (
            <>
              <span className="sessions-row-session" title={name}>
                {name}
              </span>
              <span>{` · used ${used}`}</span>
            </>
          )}
        </span>
        {state !== "closed" || runbookFound ? null : (
          <span className="sessions-row-gone">
            Can't open: {markedOneLine(session.path)} isn't there any more.
          </span>
        )}
      </button>
      {confirming ? (
        <span className="sessions-row-confirm">
          <span id={question}>
            Delete {name}? Its files and cloned repositories go to the {bin}. Its progress and
            sign-ins are deleted for good.
          </span>
          <button
            type="button"
            className={`sessions-icon sessions-icon-delete aria-disabled:bg-destructive-fill/40 ${waiting}`}
            aria-label={removing ? "Deleting…" : "Delete"}
            title={`Delete ${name}`}
            aria-disabled={removing}
            onClick={removing ? undefined : onConfirm}
          >
            {removing ? <Loader2 aria-hidden className="animate-spin" /> : <Trash2 aria-hidden />}
          </button>
          <button
            type="button"
            className={`sessions-icon ${waiting}`}
            aria-label="Cancel"
            aria-describedby={question}
            autoFocus
            title="Keep this session"
            aria-disabled={removing}
            onClick={removing ? undefined : onCancel}
          >
            <X aria-hidden />
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="sessions-icon"
          aria-label={`Delete ${name}`}
          title={BIN_TITLES[state]}
          disabled={state !== "closed" || busy}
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
  const ask = stopAsk(stopping._tag === "Switch" ? "switch" : "start new", stopping.check)
  if (ask === undefined) return null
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
        <DialogDescription className="wrap-anywhere">{ask.detail}</DialogDescription>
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
