import { Context, type Effect, type Option } from "effect"
import type { SessionDatabaseError } from "../errors/index.ts"

export const MAX_SESSION_EVENTS = 10_000

export interface SessionRow {
  readonly id: string
  readonly name: string
  readonly runbook: string
  readonly createdAt: number
  readonly usedAt: number
  readonly trusted: Option.Option<string>
  readonly nextSequence: number
  readonly finishedAt: Option.Option<number>
  readonly launchedFrom: Option.Option<string>
}

export interface RememberedTrustRow {
  readonly runbook: string
  readonly hashes: string
  readonly at: number
}

export interface EventRow {
  readonly session: string
  readonly block: string
  readonly kind: string
  readonly version: number
  readonly at: number
  readonly runbookHash: string
  readonly fileHashes: Readonly<Record<string, string>>
  readonly payload: Uint8Array
}

export type DatabaseProblem =
  | { readonly _tag: "Damaged"; readonly found: string }
  | { readonly _tag: "Newer"; readonly version: number; readonly reads: number }
  | { readonly _tag: "Held" }
  | { readonly _tag: "Unusable"; readonly why: string }

export interface InMemoryOnly {
  readonly file: string
  readonly problem: DatabaseProblem
}

export interface SessionDatabaseShape {
  /** Set when the file can't be used: every row is then in memory, and gone when Runbooks quits. */
  readonly inMemory: Option.Option<InMemoryOnly>
  readonly latest: (
    runbook: string,
  ) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  readonly latestUnfinishedSinceFinish: (
    runbook: string,
  ) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  readonly recent: (limit: number) => Effect.Effect<ReadonlyArray<SessionRow>, SessionDatabaseError>
  readonly lastLaunchedFrom: (
    folder: string,
  ) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  readonly session: (id: string) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  readonly namesTaken: (
    names: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, SessionDatabaseError>
  readonly putSession: (row: SessionRow) => Effect.Effect<void, SessionDatabaseError>
  readonly events: (session: string) => Effect.Effect<ReadonlyArray<EventRow>, SessionDatabaseError>
  /** Each of the sessions' event of one block and kind, for those that have one. */
  readonly eventsOf: (
    sessions: ReadonlyArray<string>,
    block: string,
    kind: string,
  ) => Effect.Effect<ReadonlyArray<EventRow>, SessionDatabaseError>
  readonly putEvent: (row: EventRow) => Effect.Effect<void, SessionDatabaseError>
  readonly deleteEvent: (
    session: string,
    block: string,
    kind: string,
  ) => Effect.Effect<void, SessionDatabaseError>
  readonly expired: (options: {
    readonly before: number
    readonly keep: number
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<string>, SessionDatabaseError>
  readonly deleteSession: (id: string) => Effect.Effect<void, SessionDatabaseError>
  readonly rememberedTrust: (
    runbook: string,
  ) => Effect.Effect<Option.Option<RememberedTrustRow>, SessionDatabaseError>
  readonly putRememberedTrust: (
    row: RememberedTrustRow,
    keep: number,
  ) => Effect.Effect<void, SessionDatabaseError>
  readonly forgetTrust: (runbook: string) => Effect.Effect<void, SessionDatabaseError>
}

export class SessionDatabase extends Context.Service<SessionDatabase, SessionDatabaseShape>()(
  "@runbooks/core/services/SessionDatabase",
) {}
