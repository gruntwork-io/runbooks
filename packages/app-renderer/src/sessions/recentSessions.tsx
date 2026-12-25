import { DateTime, Effect } from "effect"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  type EngineClient,
  markedOneLine,
  recentSessionsOf,
  runbookNameOf,
  type SavedSessionSummary,
  type SessionId,
} from "@runbooks/core/protocol"
import { ignoreHeldKey } from "../heldKey.ts"
import { savedProgressText } from "../progress.tsx"
import { ScriptText } from "../scriptText.tsx"
import type { NotOpened } from "../system/cannotOpen.tsx"
import { ago } from "./ago.ts"
import type { SessionRequests } from "./requests.ts"
import { listingRecent, resuming } from "./savedSessions.ts"

type Listed =
  | { readonly _tag: "Waiting" }
  /** No list yet, after the wait for one. */
  | { readonly _tag: "Overdue" }
  | {
      readonly _tag: "Listed"
      readonly sessions: ReadonlyArray<SavedSessionSummary>
      readonly now: number
    }
  | { readonly _tag: "Said"; readonly message: string }

const SHOWN = 5

const ROWS = ".welcome-recent li button"
const ALL = ".welcome-all"

/** A list read again has no titles until its details come, so the rows keep the ones shown. */
const keepingDetails = (
  plain: ReadonlyArray<SavedSessionSummary>,
  shown: ReadonlyArray<SavedSessionSummary>,
): ReadonlyArray<SavedSessionSummary> => {
  const before = new Map(shown.map((each) => [each.session, each]))
  return plain.map((each) => {
    const { title, progress } = before.get(each.session) ?? {}
    return {
      ...(title === undefined ? {} : { title }),
      ...(progress === undefined ? {} : { progress }),
      ...each,
    }
  })
}

/** The link over the list goes with the list, so the focus on it goes on as from the first row. */
export const recentPlaceOf = (element: Element | null): number | undefined => {
  if (element?.matches(ALL) === true) return 0
  const at = [...document.querySelectorAll(ROWS)].findIndex((row) => row === element)
  return at < 0 ? undefined : at
}

export const focusRecentPlace = (place: number): void => {
  const rows = document.querySelectorAll<HTMLElement>(ROWS)
  const next =
    rows[Math.min(place, rows.length - 1)] ?? document.querySelector<HTMLElement>(".welcome button")
  next?.focus({ preventScroll: true })
}

export function useRecentSessions(
  engine: EngineClient,
  requests: SessionRequests,
  onOpened: (session: SessionId) => void,
) {
  const [listed, setListed] = useState<Listed>({ _tag: "Waiting" })
  const [opening, setOpening] = useState<SessionId | undefined>(undefined)
  const [said, setSaid] = useState<
    { readonly session: SessionId; readonly message: string } | undefined
  >(undefined)
  const [failed, setFailed] = useState<
    { readonly target: SavedSessionSummary; readonly notice: NotOpened } | undefined
  >(undefined)
  const dismissed = useRef(false)
  const placeLost = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    const place = placeLost.current
    if (place === undefined) return
    placeLost.current = undefined
    focusRecentPlace(place)
  })
  useEffect(() => {
    const read = () =>
      Effect.runFork(
        listingRecent(engine, (result, plain) => {
          const now = Date.now()
          setListed((before) => {
            if (result === undefined)
              return before._tag === "Waiting" ? { _tag: "Overdue" } : before
            if ("_tag" in result) return before._tag === "Listed" ? before : result
            const sessions =
              plain && before._tag === "Listed"
                ? keepingDetails(result.sessions, before.sessions)
                : result.sessions
            return { _tag: "Listed", sessions, now }
          })
        }),
      )
    let fiber = read()
    const unlisten = requests.onSessionDeleted((deleted) => {
      fiber.interruptUnsafe()
      const focused = document.activeElement
      if (focused?.closest("li")?.dataset["session"] === deleted) {
        placeLost.current = recentPlaceOf(focused)
        ignoreHeldKey()
      }
      setSaid((before) => (before?.session === deleted ? undefined : before))
      setListed((before) =>
        before._tag === "Listed"
          ? { ...before, sessions: before.sessions.filter(({ session }) => session !== deleted) }
          : before,
      )
      fiber = read()
    })
    return () => {
      unlisten()
      fiber.interruptUnsafe()
    }
  }, [engine, requests])
  const resume = (target: SavedSessionSummary) => {
    dismissed.current = false
    setSaid(undefined)
    setOpening(target.session)
    Effect.runFork(
      resuming(engine, target, undefined).pipe(
        Effect.flatMap((result) =>
          Effect.sync(() => {
            setOpening(undefined)
            if (dismissed.current && result._tag !== "Switched") return
            const notice = result._tag === "Said" ? result.notOpened : undefined
            setFailed(notice && { target, notice })
            if (result._tag === "Switched") onOpened(result.session)
            else if (notice === undefined)
              setSaid({ session: target.session, message: result.message })
          }),
        ),
      ),
    )
  }
  const open = (target: SavedSessionSummary) => {
    if (opening !== undefined) return
    // The row keeps the focus, where a held Enter would open it again.
    ignoreHeldKey()
    resume(target)
  }
  const retry = () => {
    if (failed === undefined || opening !== undefined) return
    setFailed({ ...failed, notice: { ...failed.notice, retry: "running" } })
    resume(failed.target)
  }
  return {
    waiting: listed._tag === "Waiting",
    recent: listed._tag === "Listed" ? recentSessionsOf(listed.sessions).slice(0, SHOWN) : [],
    now: listed._tag === "Listed" ? listed.now : 0,
    unlisted: listed._tag === "Said" ? listed.message : undefined,
    opening: opening !== undefined,
    said: said?.message,
    open,
    notOpened: failed?.notice ?? null,
    retry,
    close: () => {
      dismissed.current = true
      setFailed(undefined)
    },
  }
}

export function RecentSessions({
  recent,
  now,
  opening,
  said,
  open,
  openAll,
}: Pick<ReturnType<typeof useRecentSessions>, "recent" | "now" | "opening" | "said" | "open"> & {
  readonly openAll: () => void
}) {
  return (
    <div className="welcome-recent">
      <div className="welcome-recent-head">
        <h2 id="welcome-recent-heading">Recent sessions</h2>
        <button
          type="button"
          className="welcome-all welcome-link"
          aria-disabled={opening}
          onClick={() => {
            if (!opening) openAll()
          }}
        >
          All sessions…
        </button>
      </div>
      <section aria-labelledby="welcome-recent-heading">
        <ul>
          {recent.map((session) => {
            const { name, path, progress } = session
            const title = session.title ?? runbookNameOf(path)
            return (
              <li key={session.session} data-session={session.session}>
                <button
                  type="button"
                  aria-disabled={opening}
                  title={`${markedOneLine(title)}\n${name}\n${markedOneLine(path)}`}
                  onClick={() => open(session)}
                >
                  <span className="welcome-recent-title">
                    <ScriptText text={title} oneLine />
                  </span>
                  <span className="welcome-recent-used">
                    {ago(DateTime.toEpochMillis(session.usedAt), now)}
                  </span>
                  <span className="welcome-recent-line">
                    {progress === undefined ? null : (
                      <span className="welcome-recent-progress">{`${savedProgressText(progress)} · `}</span>
                    )}
                    <span className="welcome-recent-session" data-testid="welcome-recent-session">
                      {name}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
        {said === undefined ? null : (
          <p role="alert" className="welcome-said">
            {said}
          </p>
        )}
      </section>
    </div>
  )
}
