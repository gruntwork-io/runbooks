/**
 * The session's repositories as the Files panel shows them: the list the
 * engine's `GetRepositories` gave last, and the changes
 * `GetRepositoryChanges` gave of the one the panel shows, the first
 * listed. The window reads them when it starts following the session,
 * again after a block's files or the kind of its status change, as for
 * the generated files, and every few seconds while there is a repository,
 * as today's panel polls, for what the person changes in it themselves.
 * It never runs git or reads the disk itself.
 */
import { Effect } from "effect"
import type {
  EngineClient,
  Repository,
  RepositoryChanges,
  SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { makeRereadStore, type RereadStore } from "./reread.ts"

/** How often the window reads a repository's changes again: today's 3 seconds. */
export const POLL_MILLIS = 3000

/** What the panel has of one repository's changes. */
export type ChangesRead =
  | { readonly _tag: "Read"; readonly changes: RepositoryChanges }
  | { readonly _tag: "Failed"; readonly message: string }

/** What the panel has of the session's repositories. */
export type RepositoriesRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Failed"; readonly message: string }
  | {
      readonly _tag: "Read"
      readonly repositories: ReadonlyArray<Repository>
      /** The repository the panel shows, and its changes: absent while there is none. */
      readonly shown?: { readonly repository: Repository; readonly changes: ChangesRead }
    }

const NOT_LISTED = failureLines(", so the panel can't show the repositories")
const NOT_READ = failureLines(", so the panel can't show what changed in the repository")

/** The repositories the session's blocks registered, as the panel shows them. */
const listRepositories = (engine: EngineClient, session: SessionId) =>
  engine.GetRepositories({ session }).pipe(
    Effect.map((repositories) => ({ _tag: "Listed", repositories }) as const),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed({ _tag: "Failed", message: NOT_LISTED.unanswered(error) } as const),
      UnknownSession: () => Effect.succeed({ _tag: "Failed", message: NOT_LISTED.closed } as const),
      Forbidden: () =>
        Effect.succeed({
          _tag: "Failed",
          message: NOT_LISTED.refused("a read of the repositories"),
        } as const),
    }),
  )

/** One read of `block`'s repository's changes, as the panel shows them. */
export const readChanges = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
): Effect.Effect<ChangesRead> =>
  engine.GetRepositoryChanges({ session, block }).pipe(
    Effect.map((changes): ChangesRead => ({ _tag: "Read", changes })),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: NOT_READ.unanswered(error) }),
      UnknownSession: () =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: NOT_READ.closed }),
      Forbidden: () =>
        Effect.succeed<ChangesRead>({
          _tag: "Failed",
          message: NOT_READ.refused("a read of a repository's changes"),
        }),
      // Reset, or running again, since it was listed: the next read lists it as it is.
      NoRepository: () =>
        Effect.succeed<ChangesRead>({
          _tag: "Failed",
          message: `${block} has no repository now: it was reset, or runs again.`,
        }),
      RepositoryUnreadable: (error) =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: error.message }),
    }),
  )

/** One read of the list, and of the first repository's changes. */
export const readRepositories = (
  engine: EngineClient,
  session: SessionId,
): Effect.Effect<RepositoriesRead> =>
  Effect.gen(function* (): Effect.fn.Return<RepositoriesRead> {
    const listed = yield* listRepositories(engine, session)
    if (listed._tag === "Failed") return listed
    const [repository] = listed.repositories
    if (repository === undefined) return { _tag: "Read", repositories: listed.repositories }
    return {
      _tag: "Read",
      repositories: listed.repositories,
      shown: { repository, changes: yield* readChanges(engine, session, repository.block) },
    }
  }).pipe(
    catchUnlessInterrupted((cause) =>
      Effect.succeed<RepositoriesRead>({ _tag: "Failed", message: NOT_LISTED.failed(cause) }),
    ),
  )

/**
 * The repositories of `session`, read again as `live` changes, and every
 * `everyMillis` while the last read listed one: the list itself changes
 * only as runs do, which `live` shows.
 */
export const makeRepositoriesStore = (
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
  everyMillis: number = POLL_MILLIS,
): RereadStore<RepositoriesRead> =>
  makeRereadStore<RepositoriesRead>({ _tag: "Reading" }, readRepositories(engine, session), live, {
    everyMillis,
    when: (last) => last._tag === "Read" && last.repositories.length > 0,
  })
