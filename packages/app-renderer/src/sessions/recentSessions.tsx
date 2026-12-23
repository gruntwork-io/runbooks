import { DateTime, Effect } from "effect"
import { Clock } from "lucide-react"
import { useEffect, useState } from "react"
import {
  type EngineClient,
  markedOneLine,
  recentSessionsOf,
  runbookNameOf,
  type SavedSessionSummary,
  type SessionId,
} from "@runbooks/core/protocol"
import { ScriptText } from "../scriptText.tsx"
import { ago } from "./ago.ts"
import type { SessionRequests } from "./requests.ts"
import { listing, resuming } from "./savedSessions.ts"

type Listed =
  | { readonly _tag: "Loading" }
  | {
      readonly _tag: "Listed"
      readonly sessions: ReadonlyArray<SavedSessionSummary>
      readonly now: number
    }
  | { readonly _tag: "Said"; readonly message: string }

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
  const [said, setSaid] = useState<string | undefined>(undefined)
  useEffect(() => {
    const read = () =>
      Effect.runFork(
        Effect.flatMap(listing(engine), (result) =>
          Effect.sync(() => {
            const now = Date.now()
            setListed((before) => {
              if (!("_tag" in result)) return { _tag: "Listed", sessions: result.sessions, now }
              return before._tag === "Listed" ? before : result
            })
          }),
        ),
      )
    let fiber = read()
    const unlisten = requests.onSessionDeleted((deleted) => {
      fiber.interruptUnsafe()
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
            else setSaid(result.message)
          }),
        ),
      ),
    )
  }
  return (
    <section className="welcome-recent" aria-labelledby="welcome-recent-heading">
      <h2 id="welcome-recent-heading">Recent sessions</h2>
      <ul>
        {recent.map((session) => (
          <li key={session.session}>
            <button
              type="button"
              disabled={opening !== undefined}
              title={markedOneLine(session.path)}
              onClick={() => open(session)}
            >
              <Clock aria-hidden />
              <span className="welcome-recent-name">
                <ScriptText text={runbookNameOf(session.path)} oneLine />
                <span>{` (${session.name})`}</span>
              </span>
              <span className="welcome-recent-used">
                {ago(DateTime.toEpochMillis(session.usedAt), listed.now)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {said === undefined ? null : (
        <p role="alert" className="welcome-said">
          {said}
        </p>
      )}
    </section>
  )
}
