/**
 * The sessions database: the only storage the session store reads and
 * writes. platform-node's `nodeSessionDatabase` keeps it in SQLite in the
 * app's data folder; tests use `../test-utils/TestSessionDatabase.ts`, and
 * `../test-utils/sessionDatabaseContract.ts` holds both to one contract.
 *
 * It keeps what it is given: the store encrypts every payload before it
 * gets here, so the database holds no secret in clear. Times are epoch
 * milliseconds.
 */
import { Context, type Effect, type Option } from "effect"
import type { SessionDatabaseError } from "../errors/index.ts"

/**
 * The most events `events` returns for one session: a block saves a few
 * kinds (its form's values, its run, its sign-in, the values entered in
 * place of outputs its env reads), for each of a couple of thousand blocks.
 */
export const MAX_SESSION_EVENTS = 10_000

export interface SessionRow {
  readonly id: string
  /** What the person calls the session (`SessionSummary.name`): no two rows have one name. */
  readonly name: string
  /** The runbook file, as an absolute path: a session is found by it. */
  readonly runbook: string
  readonly createdAt: number
  /** When the session was last opened or closed. Retention goes by it. */
  readonly usedAt: number
  /** The content hash the person trusted the session for, if they did. */
  readonly trusted: Option.Option<string>
  /** The event sequence a later session of this id starts from. */
  readonly nextSequence: number
  /**
   * When a run or a mark finished the session, if one did: the runbook's next open
   * then starts a new session.
   */
  readonly finishedAt: Option.Option<number>
  /**
   * The folder the person last launched the app from to open it, if any
   * (`LaunchRunbook.launchedFrom`): a launch there with no runbook resumes
   * it.
   */
  readonly launchedFrom: Option.Option<string>
}

/**
 * A runbook the person chose to trust until it changes, as the store saved
 * it: by its path, the hashes of its content as the store wrote them
 * (`hashes`), and when the person chose (`at`).
 */
export interface RememberedTrustRow {
  readonly runbook: string
  readonly hashes: string
  readonly at: number
}

/** A block's latest event of one kind. Saving another of the same block and kind replaces it. */
export interface EventRow {
  readonly session: string
  readonly block: string
  readonly kind: string
  /** The saved-session version the payload was written in. */
  readonly version: number
  readonly at: number
  /** The runbook's content hash when the event was saved. */
  readonly runbookHash: string
  /** The content hash of each file the block names, by path, when the event was saved. */
  readonly fileHashes: Readonly<Record<string, string>>
  /** Encrypted. */
  readonly payload: Uint8Array
}

export interface SessionDatabaseShape {
  /** The runbook's most recently used session. None when it has none. */
  readonly latest: (
    runbook: string,
  ) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  /**
   * The runbook's most recently used unfinished session, of those used at
   * or since its last finish, in whichever of its sessions that was. None
   * when it has none, or was never finished.
   */
  readonly latestUnfinishedSinceFinish: (
    runbook: string,
  ) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  /**
   * The sessions of every runbook, the most recently used first, a later
   * session first among those used at once, at most `limit`.
   */
  readonly recent: (limit: number) => Effect.Effect<ReadonlyArray<SessionRow>, SessionDatabaseError>
  /**
   * The most recently used session launched from `folder`, the later of
   * two used at once. None when none was.
   */
  readonly lastLaunchedFrom: (
    folder: string,
  ) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  /** The session `id`'s row. None when there is no such session. */
  readonly session: (id: string) => Effect.Effect<Option.Option<SessionRow>, SessionDatabaseError>
  /** Those of `names` a session has, in no order. A caller asks about a few: one new session's candidates. */
  readonly namesTaken: (
    names: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, SessionDatabaseError>
  /**
   * Adds the session, or replaces its row. Its events stay. A name another
   * session has fails it, and changes nothing.
   */
  readonly putSession: (row: SessionRow) => Effect.Effect<void, SessionDatabaseError>
  /** The session's events, oldest first, at most `MAX_SESSION_EVENTS`. */
  readonly events: (session: string) => Effect.Effect<ReadonlyArray<EventRow>, SessionDatabaseError>
  /** Saves the event in place of the block's last one of its kind. Its session must exist. */
  readonly putEvent: (row: EventRow) => Effect.Effect<void, SessionDatabaseError>
  /** Deletes the block's event of `kind`. Deleting one that does not exist does nothing. */
  readonly deleteEvent: (
    session: string,
    block: string,
    kind: string,
  ) => Effect.Effect<void, SessionDatabaseError>
  /**
   * The sessions retention drops: each last used before `before`, and each
   * beyond the `keep` most recently used. Least recently used first, at
   * most `limit`.
   */
  readonly expired: (options: {
    readonly before: number
    readonly keep: number
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<string>, SessionDatabaseError>
  /** Deletes the session and its events. Deleting one that does not exist does nothing. */
  readonly deleteSession: (id: string) => Effect.Effect<void, SessionDatabaseError>
  /** The runbook's remembered trust. None when the person chose none, or forgot it. */
  readonly rememberedTrust: (
    runbook: string,
  ) => Effect.Effect<Option.Option<RememberedTrustRow>, SessionDatabaseError>
  /**
   * Saves `row` in place of its runbook's, then deletes every runbook's but
   * the `keep` chosen last, the later saved of two chosen at once. One step:
   * a failure saves and deletes nothing.
   */
  readonly putRememberedTrust: (
    row: RememberedTrustRow,
    keep: number,
  ) => Effect.Effect<void, SessionDatabaseError>
  /**
   * Deletes the runbook's remembered trust and the trust each of its
   * sessions holds (`SessionRow.trusted`). One step: a failure changes
   * neither. Forgetting what is not there does nothing.
   */
  readonly forgetTrust: (runbook: string) => Effect.Effect<void, SessionDatabaseError>
}

export class SessionDatabase extends Context.Service<SessionDatabase, SessionDatabaseShape>()(
  "@runbooks/core/services/SessionDatabase",
) {}
