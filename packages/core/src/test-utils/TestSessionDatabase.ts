/**
 * An in-memory `SessionDatabase` for tests. `sessionDatabaseContract.ts`
 * holds it to the same contract as the SQLite one. A test reads back every
 * row as saved, writes rows as another version would, can make any call
 * fail, or wait, as the disk would, and counts each call.
 */
import { Deferred, Effect, Layer, Option } from "effect"
import { SessionDatabaseError } from "../errors/index.ts"
import {
  type EventRow,
  MAX_SESSION_EVENTS,
  type RememberedTrustRow,
  SessionDatabase,
  type SessionDatabaseShape,
  type SessionRow,
} from "../services/SessionDatabase.ts"

export interface MemorySessionDatabase {
  readonly layer: Layer.Layer<SessionDatabase>
  /** Every session's row, in the order first saved. */
  readonly sessions: () => ReadonlyArray<SessionRow>
  /** Every session's events, in the order first saved. */
  readonly events: () => ReadonlyArray<EventRow>
  /** Every runbook's remembered trust, in the order saved. */
  readonly rememberedTrust: () => ReadonlyArray<RememberedTrustRow>
  /** Saves a runbook's remembered trust as another version, or another program, would have. */
  readonly putRememberedTrust: (row: RememberedTrustRow) => void
  /** Saves an event as another version of the app would have. False when its session does not exist. */
  readonly put: (row: EventRow) => boolean
  /** The calls that fail from now on, as a disk error would. */
  readonly failing: Set<keyof SessionDatabaseShape>
  /** The calls that wait from now on, as a slow disk would, until the test lets them go. */
  readonly holding: Map<keyof SessionDatabaseShape, Hold>
  /**
   * Refuses the next save of a session row `matches` picks, once, as a disk
   * error would, saying `cause` ("disk error" unless a test says). What it
   * gives is done once it has.
   */
  readonly refuseSession: (
    matches: (row: SessionRow) => boolean,
    cause?: string,
  ) => Deferred.Deferred<void>
  /** As `refuseSession`, for an event. */
  readonly refuseEvent: (
    matches: (row: EventRow) => boolean,
    cause?: string,
  ) => Deferred.Deferred<void>
  /** How many times `name` was called so far, refused or not. */
  readonly calls: (name: keyof SessionDatabaseShape) => number
}

/** A held call: `reached` once one is waiting, and each waits until `release`. */
export interface Hold {
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}

export const makeHold = (): Hold => ({
  reached: Deferred.makeUnsafe(),
  release: Deferred.makeUnsafe(),
})

const eventKey = (session: string, block: string, kind: string) =>
  JSON.stringify([session, block, kind])

/** A save to refuse once, saying `cause`: the first whose row `matches`, after which `refused` is done. */
interface Refusal<Row> {
  readonly matches: (row: Row) => boolean
  readonly cause: string
  readonly refused: Deferred.Deferred<void>
}

/** Takes from `refusals` the first that refuses `row`, if any. */
const refusalOf = <Row>(refusals: Array<Refusal<Row>>, row: Row): Refusal<Row> | undefined => {
  const at = refusals.findIndex(({ matches }) => matches(row))
  return at === -1 ? undefined : refusals.splice(at, 1)[0]
}

export function memorySessionDatabase(): MemorySessionDatabase {
  // A Map keeps each key in the place it was first set, as SQLite keeps a replaced row's rowid.
  const sessions = new Map<string, SessionRow>()
  const events = new Map<string, EventRow>()
  // Deleted and set again on each save, so the order is the order saved, as SQLite's rowid.
  const remembered = new Map<string, RememberedTrustRow>()
  const remember = (row: RememberedTrustRow) => {
    remembered.delete(row.runbook)
    remembered.set(row.runbook, row)
  }
  const failing = new Set<keyof SessionDatabaseShape>()
  const holding = new Map<keyof SessionDatabaseShape, Hold>()
  const sessionRefusals: Array<Refusal<SessionRow>> = []
  const eventRefusals: Array<Refusal<EventRow>> = []
  const counts = new Map<keyof SessionDatabaseShape, number>()

  /** Runs `run` as the call `name`, unless it is failing, or `refusal` refuses it. */
  const call = <A>(
    name: keyof SessionDatabaseShape,
    run: () => A,
    refusal: () =>
      | { readonly cause: string; readonly refused: Deferred.Deferred<void> }
      | undefined = () => undefined,
  ) =>
    Effect.suspend(() => {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      const hold = holding.get(name)
      const wait =
        hold === undefined
          ? Effect.void
          : Effect.andThen(Deferred.succeed(hold.reached, undefined), Deferred.await(hold.release))
      const fail = (cause: string) =>
        Effect.fail(new SessionDatabaseError({ action: name, cause: new Error(cause) }))
      return Effect.andThen(
        wait,
        Effect.suspend(() => {
          if (failing.has(name)) return fail("disk error")
          const refused = refusal()
          return refused === undefined
            ? Effect.sync(run)
            : Effect.andThen(Deferred.succeed(refused.refused, undefined), fail(refused.cause))
        }),
      )
    })

  /** Most recently used first; a later session first among those used at once. */
  const byUse = () =>
    Array.from(sessions.values())
      .map((row, place) => ({ row, place }))
      .sort((a, b) => b.row.usedAt - a.row.usedAt || b.place - a.place)

  /** Whether the event was saved: its session must exist, as a foreign key requires. */
  const put = (row: EventRow): boolean => {
    if (!sessions.has(row.session)) return false
    events.set(eventKey(row.session, row.block, row.kind), row)
    return true
  }

  const shape: SessionDatabaseShape = {
    latest: (runbook) =>
      call("latest", () =>
        Option.fromUndefinedOr(byUse().find(({ row }) => row.runbook === runbook)?.row),
      ),
    latestUnfinishedSinceFinish: (runbook) =>
      call("latestUnfinishedSinceFinish", () => {
        const of = Array.from(sessions.values()).filter((row) => row.runbook === runbook)
        const finishes = of.flatMap((row) => Option.toArray(row.finishedAt))
        if (finishes.length === 0) return Option.none()
        const since = Math.max(...finishes)
        return Option.fromUndefinedOr(
          byUse().find(
            ({ row }) =>
              row.runbook === runbook && Option.isNone(row.finishedAt) && row.usedAt >= since,
          )?.row,
        )
      }),
    recent: (limit) =>
      call("recent", () =>
        byUse()
          .slice(0, limit)
          .map(({ row }) => row),
      ),
    lastLaunchedFrom: (folder) =>
      call("lastLaunchedFrom", () =>
        Option.fromUndefinedOr(
          byUse().find(({ row }) => Option.contains(row.launchedFrom, folder))?.row,
        ),
      ),
    session: (id) => call("session", () => Option.fromUndefinedOr(sessions.get(id))),
    namesTaken: (names) =>
      call("namesTaken", () =>
        Array.from(sessions.values(), (row) => row.name).filter((name) => names.includes(name)),
      ),
    putSession: (row) =>
      Effect.flatMap(
        call(
          "putSession",
          () => {
            const other = Array.from(sessions.values()).find(
              (saved) => saved.name === row.name && saved.id !== row.id,
            )
            if (other === undefined) sessions.set(row.id, row)
            return other
          },
          () => refusalOf(sessionRefusals, row),
        ),
        (other) =>
          other === undefined
            ? Effect.void
            : Effect.fail(
                new SessionDatabaseError({
                  action: "putSession",
                  cause: new Error(`Session ${other.id} is called ${row.name}.`),
                }),
              ),
      ),
    events: (session) =>
      call("events", () =>
        Array.from(events.values())
          .filter((row) => row.session === session)
          .slice(0, MAX_SESSION_EVENTS),
      ),
    putEvent: (row) =>
      Effect.flatMap(
        call(
          "putEvent",
          () => put(row),
          () => refusalOf(eventRefusals, row),
        ),
        (saved) =>
          saved
            ? Effect.void
            : Effect.fail(
                new SessionDatabaseError({
                  action: "putEvent",
                  cause: new Error(`There is no session ${row.session}.`),
                }),
              ),
      ),
    deleteEvent: (session, block, kind) =>
      call("deleteEvent", () => void events.delete(eventKey(session, block, kind))),
    expired: ({ before, keep, limit }) =>
      call("expired", () =>
        byUse()
          .filter(({ row }, rank) => row.usedAt < before || rank >= keep)
          .reverse()
          .slice(0, limit)
          .map(({ row }) => row.id),
      ),
    deleteSession: (id) =>
      call("deleteSession", () => {
        sessions.delete(id)
        for (const [key, row] of events) if (row.session === id) events.delete(key)
      }),
    rememberedTrust: (runbook) =>
      call("rememberedTrust", () => Option.fromUndefinedOr(remembered.get(runbook))),
    putRememberedTrust: (row, keep) =>
      call("putRememberedTrust", () => {
        remember(row)
        const kept = Array.from(remembered.values())
          .map((saved, place) => ({ saved, place }))
          .sort((a, b) => b.saved.at - a.saved.at || b.place - a.place)
          .slice(0, keep)
          .map(({ saved }) => saved.runbook)
        for (const runbook of remembered.keys())
          if (!kept.includes(runbook)) remembered.delete(runbook)
      }),
    forgetTrust: (runbook) =>
      call("forgetTrust", () => {
        remembered.delete(runbook)
        for (const [id, row] of sessions)
          if (row.runbook === runbook) sessions.set(id, { ...row, trusted: Option.none() })
      }),
  }

  return {
    layer: Layer.succeed(SessionDatabase, SessionDatabase.of(shape)),
    sessions: () => Array.from(sessions.values()),
    events: () => Array.from(events.values()),
    rememberedTrust: () => Array.from(remembered.values()),
    putRememberedTrust: remember,
    put,
    failing,
    holding,
    refuseSession: (matches, cause = "disk error") => {
      const refused = Deferred.makeUnsafe<void>()
      sessionRefusals.push({ matches, cause, refused })
      return refused
    },
    refuseEvent: (matches, cause = "disk error") => {
      const refused = Deferred.makeUnsafe<void>()
      eventRefusals.push({ matches, cause, refused })
      return refused
    },
    calls: (name) => counts.get(name) ?? 0,
  }
}
