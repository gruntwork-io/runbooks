import { DateTime, Effect } from "effect"
import { Clock } from "lucide-react"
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
import { ScriptText } from "../scriptText.tsx"
import { ago } from "./ago.ts"
import type { SessionRequests } from "./requests.ts"
import { listingRecent, resuming } from "./savedSessions.ts"

type Listed =
  | { readonly _tag: "Loading" }
  | {
      readonly _tag: "Listed"
      readonly sessions: ReadonlyArray<SavedSessionSummary>
      readonly now: number
    }
  | { readonly _tag: "Said"; readonly message: string }

const ROWS = ".welcome-recent button"

/** A list read again has no titles until its details come, so the rows keep the ones shown. */
const keepingTitles = (
  plain: ReadonlyArray<SavedSessionSummary>,
  shown: ReadonlyArray<SavedSessionSummary>,
): ReadonlyArray<SavedSessionSummary> => {
  const titles = new Map(shown.map(({ session, title }) => [session, title]))
  return plain.map((each) => {
    const title = each.title ?? titles.get(each.session)
    return title === undefined ? each : { ...each, title }
  })
}

export const recentPlaceOf = (element: Element | null): number | undefined => {
  const at = [...document.querySelectorAll(ROWS)].findIndex((row) => row === element)
  return at < 0 ? undefined : at
}

export const focusRecentPlace = (place: number): void => {
  const rows = document.querySelectorAll<HTMLElement>(ROWS)
  const next =
    rows[Math.min(place, rows.length - 1)] ?? document.querySelector<HTMLElement>(".welcome button")
  next?.focus({ preventScroll: true })
}

export function RecentSessionsList({
  engine,
  requests,
  onOpened,
}: {
  readonly engine: EngineClient
  readonly requests: SessionRequests
  readonly onOpened: (session: SessionId) => void
}) {
  const [listed, setListed] = useState<Listed>({ _tag: "Loading" })
  const [opening, setOpening] = useState<SessionId | undefined>(undefined)
  const [said, setSaid] = useState<
    { readonly session: SessionId; readonly message: string } | undefined
  >(undefined)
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
            if ("_tag" in result) return before._tag === "Listed" ? before : result
            const sessions =
              plain && before._tag === "Listed"
                ? keepingTitles(result.sessions, before.sessions)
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
  const recent = listed._tag === "Listed" ? recentSessionsOf(listed.sessions) : []
  if (listed._tag === "Loading" || (listed._tag === "Listed" && recent.length === 0)) return null
  if (listed._tag === "Said")
    return (
      <p role="alert" className="welcome-said">
        {listed.message}
      </p>
    )
  const open = (target: SavedSessionSummary) => {
    if (opening !== undefined) return
    setSaid(undefined)
    setOpening(target.session)
    Effect.runFork(
      resuming(engine, target, undefined).pipe(
        Effect.flatMap((result) =>
          Effect.sync(() => {
            setOpening(undefined)
            if (result._tag === "Switched") onOpened(result.session)
            else setSaid({ session: target.session, message: result.message })
          }),
        ),
      ),
    )
  }
  return (
    <section className="welcome-recent" aria-labelledby="welcome-recent-heading">
      <h2 id="welcome-recent-heading">Recent sessions</h2>
      <ul>
        {recent.map((session) => {
          const title = session.title ?? runbookNameOf(session.path)
          return (
            <li key={session.session} data-session={session.session}>
              <button
                type="button"
                disabled={opening !== undefined}
                title={`${markedOneLine(title)} (${session.name})\n${markedOneLine(session.path)}`}
                onClick={() => open(session)}
              >
                <Clock aria-hidden />
                <span className="welcome-recent-name">
                  <ScriptText text={title} oneLine />
                  <span>{` (${session.name})`}</span>
                </span>
                <span className="welcome-recent-used">
                  {ago(DateTime.toEpochMillis(session.usedAt), listed.now)}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {said === undefined ? null : (
        <p role="alert" className="welcome-said">
          {said.message}
        </p>
      )}
    </section>
  )
}
