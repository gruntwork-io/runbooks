/**
 * The session's repositories as the Files panel shows them: the list the
 * engine's `GetRepositories` gave last, what each has checked out
 * (`GetRepositoryInfo`), and the changes `GetRepositoryChanges` gave of
 * the one the panel shows: the one the person chose, or the first listed.
 * The window reads them when it starts following the session, again after
 * a block's files or the kind of its status change, as for the generated
 * files, and every few seconds while there is a repository, as today's
 * panel polls, for what the person changes in it themselves. It never
 * runs git or reads the disk itself.
 */
import { Effect } from "effect"
import type {
  EngineClient,
  Repository,
  RepositoryChanges,
  RepositoryInfo,
  SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { makeRereadStore, type RereadStore } from "./reread.ts"

/** How often the window reads a repository's changes again: today's 3 seconds. */
export const POLL_MILLIS = 3000

/** What the panel has of one repository's changes: reading, the first time it shows it. */
export type ChangesRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly changes: RepositoryChanges }
  | { readonly _tag: "Failed"; readonly message: string }

/** What the panel has of what one repository has checked out. */
export type InfoRead =
  | { readonly _tag: "Read"; readonly info: RepositoryInfo }
  | { readonly _tag: "Failed"; readonly message: string }

/** What the panel has of the session's repositories. */
export type RepositoriesRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Failed"; readonly message: string }
  | {
      readonly _tag: "Read"
      readonly repositories: ReadonlyArray<Repository>
      /** What each repository listed has checked out, by its block. */
      readonly infos: ReadonlyMap<string, InfoRead>
      /** The repository the panel shows, and its changes: absent while there is none. */
      readonly shown?: { readonly repository: Repository; readonly changes: ChangesRead }
    }

const NOT_LISTED = failureLines(", so the panel can't show the repositories")
const NOT_READ = failureLines(", so the panel can't show what changed in the repository")
const NO_INFO = failureLines(", so the panel can't show what the repository has checked out")

/** Reset, or running again, since it was listed: the next read lists it as it is. */
const gone = (block: Repository["block"]) =>
  `${block} has no repository now: it was reset, or runs again.`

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
      NoRepository: () => Effect.succeed<ChangesRead>({ _tag: "Failed", message: gone(block) }),
      RepositoryUnreadable: (error) =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: error.message }),
    }),
  )

/** One read of what `block`'s repository has checked out. */
export const readInfo = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
): Effect.Effect<InfoRead> =>
  engine.GetRepositoryInfo({ session, block }).pipe(
    Effect.map((info): InfoRead => ({ _tag: "Read", info })),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed<InfoRead>({ _tag: "Failed", message: NO_INFO.unanswered(error) }),
      UnknownSession: () => Effect.succeed<InfoRead>({ _tag: "Failed", message: NO_INFO.closed }),
      Forbidden: () =>
        Effect.succeed<InfoRead>({
          _tag: "Failed",
          message: NO_INFO.refused("a read of a repository's checkout"),
        }),
      NoRepository: () => Effect.succeed<InfoRead>({ _tag: "Failed", message: gone(block) }),
      RepositoryUnreadable: (error) =>
        Effect.succeed<InfoRead>({ _tag: "Failed", message: error.message }),
    }),
  )

/** How many repositories' checkouts the window asks for at once. */
const INFO_READS = 4

/**
 * One read of the list, what each listed repository has checked out, and
 * the changes of the one `chosen` names, or of the first while it names
 * none listed.
 */
export const readRepositories = (
  engine: EngineClient,
  session: SessionId,
  chosen?: string,
): Effect.Effect<RepositoriesRead> =>
  Effect.gen(function* (): Effect.fn.Return<RepositoriesRead> {
    const listed = yield* listRepositories(engine, session)
    if (listed._tag === "Failed") return listed
    const { repositories } = listed
    const repository = repositories.find(({ block }) => block === chosen) ?? repositories[0]
    const infos = Effect.forEach(
      repositories,
      ({ block }) => Effect.map(readInfo(engine, session, block), (info) => [block, info] as const),
      { concurrency: INFO_READS },
    )
    if (repository === undefined) return { _tag: "Read", repositories, infos: new Map() }
    const [read, changes] = yield* Effect.all(
      [infos, readChanges(engine, session, repository.block)],
      { concurrency: "unbounded" },
    )
    return { _tag: "Read", repositories, infos: new Map(read), shown: { repository, changes } }
  }).pipe(
    catchUnlessInterrupted((cause) =>
      Effect.succeed<RepositoriesRead>({ _tag: "Failed", message: NOT_LISTED.failed(cause) }),
    ),
  )

export type RepositoriesStore = RereadStore<RepositoriesRead> & {
  /**
   * Shows the repository `block` registered, reading its changes now: it
   * chooses what the panel shows, not what any block's run uses.
   */
  readonly choose: (block: Repository["block"]) => void
}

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
): RepositoriesStore => {
  let chosen: Repository["block"] | undefined
  const store = makeRereadStore<RepositoriesRead>(
    { _tag: "Reading" },
    Effect.suspend(() => readRepositories(engine, session, chosen)),
    live,
    { everyMillis, when: (last) => last._tag === "Read" && last.repositories.length > 0 },
  )
  return {
    get: store.get,
    subscribe: store.subscribe,
    start: store.start,
    refresh: store.refresh,
    choose: (block) => {
      chosen = block
      const last = store.get()
      const repository =
        last._tag === "Read" ? last.repositories.find((one) => one.block === block) : undefined
      if (last._tag !== "Read" || repository === undefined) return
      // Its changes read again for it, not shown from the one before.
      if (last.shown?.repository.block !== block)
        store.set({ ...last, shown: { repository, changes: { _tag: "Reading" } } })
      store.refresh()
    },
  }
}
