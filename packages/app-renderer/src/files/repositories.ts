import { Effect } from "effect"
import {
  type EngineClient,
  markedOneLine,
  type Repository,
  type RepositoryChanges,
  type RepositoryInfo,
  type SessionId,
} from "@runbooks/core/protocol"
import { POLL_MILLIS } from "@runbooks/ui/lookup"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { stepNamesIn } from "../stepName.ts"
import { makeRereadStore, type RereadStore } from "./reread.ts"

export type ChangesRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly changes: RepositoryChanges }
  | { readonly _tag: "Failed"; readonly message: string }

export type InfoRead =
  | { readonly _tag: "Read"; readonly info: RepositoryInfo }
  | { readonly _tag: "Failed"; readonly message: string }

export type RepositoriesRead =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Failed"; readonly message: string }
  | {
      readonly _tag: "Read"
      readonly repositories: ReadonlyArray<Repository>
      readonly infos: ReadonlyMap<string, InfoRead>
      readonly shown?: { readonly repository: Repository; readonly changes: ChangesRead }
    }

const NOT_LISTED = failureLines(", so the panel can't show the repositories")
const NOT_READ = failureLines(", so the panel can't show what changed in the repository")
const NO_INFO = failureLines(", so the panel can't show what the repository has checked out")

export const goneLine = (live: LiveStore, block: Repository["block"]): string =>
  `${markedOneLine(stepNamesIn(live.get())(block))} has no repository now: it was reset, or runs again.`

const listRepositories = (engine: EngineClient, session: SessionId) =>
  engine.GetRepositories({ session }).pipe(
    Effect.map((repositories) => ({ _tag: "Listed", repositories }) as const),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed({ _tag: "Failed", message: NOT_LISTED.unanswered(error) } as const),
      UnknownSession: () => Effect.succeed({ _tag: "Failed", message: NOT_LISTED.closed } as const),
      Forbidden: (error) =>
        Effect.succeed({
          _tag: "Failed",
          message: NOT_LISTED.refused(error.command),
        } as const),
    }),
  )

export const readChanges = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  live: LiveStore,
): Effect.Effect<ChangesRead> =>
  engine.GetRepositoryChanges({ session, block }).pipe(
    Effect.map((changes): ChangesRead => ({ _tag: "Read", changes })),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: NOT_READ.unanswered(error) }),
      UnknownSession: () =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: NOT_READ.closed }),
      Forbidden: (error) =>
        Effect.succeed<ChangesRead>({
          _tag: "Failed",
          message: NOT_READ.refused(error.command),
        }),
      NoRepository: () =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: goneLine(live, block) }),
      RepositoryUnreadable: (error) =>
        Effect.succeed<ChangesRead>({ _tag: "Failed", message: error.message }),
    }),
  )

export const readInfo = (
  engine: EngineClient,
  session: SessionId,
  block: Repository["block"],
  live: LiveStore,
): Effect.Effect<InfoRead> =>
  engine.GetRepositoryInfo({ session, block }).pipe(
    Effect.map((info): InfoRead => ({ _tag: "Read", info })),
    Effect.catchTags({
      RpcClientError: (error) =>
        Effect.succeed<InfoRead>({ _tag: "Failed", message: NO_INFO.unanswered(error) }),
      UnknownSession: () => Effect.succeed<InfoRead>({ _tag: "Failed", message: NO_INFO.closed }),
      Forbidden: (error) =>
        Effect.succeed<InfoRead>({
          _tag: "Failed",
          message: NO_INFO.refused(error.command),
        }),
      NoRepository: () =>
        Effect.succeed<InfoRead>({ _tag: "Failed", message: goneLine(live, block) }),
      RepositoryUnreadable: (error) =>
        Effect.succeed<InfoRead>({ _tag: "Failed", message: error.message }),
    }),
  )

const INFO_READS = 4

export const readRepositories = (
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
  chosen?: string,
): Effect.Effect<RepositoriesRead> =>
  Effect.gen(function* (): Effect.fn.Return<RepositoriesRead> {
    const listed = yield* listRepositories(engine, session)
    if (listed._tag === "Failed") return listed
    const { repositories } = listed
    const repository = repositories.find(({ block }) => block === chosen) ?? repositories[0]
    const infos = Effect.forEach(
      repositories,
      ({ block }) =>
        Effect.map(readInfo(engine, session, block, live), (info) => [block, info] as const),
      { concurrency: INFO_READS },
    )
    if (repository === undefined) return { _tag: "Read", repositories, infos: new Map() }
    const [read, changes] = yield* Effect.all(
      [infos, readChanges(engine, session, repository.block, live)],
      { concurrency: "unbounded" },
    )
    return { _tag: "Read", repositories, infos: new Map(read), shown: { repository, changes } }
  }).pipe(
    catchUnlessInterrupted((cause) =>
      Effect.succeed<RepositoriesRead>({ _tag: "Failed", message: NOT_LISTED.failed(cause) }),
    ),
  )

export type RepositoriesStore = RereadStore<RepositoriesRead> & {
  readonly choose: (block: Repository["block"]) => void
}

export const makeRepositoriesStore = (
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
  everyMillis: number = POLL_MILLIS,
): RepositoriesStore => {
  let chosen: Repository["block"] | undefined
  const store = makeRereadStore<RepositoriesRead>(
    { _tag: "Reading" },
    Effect.suspend(() => readRepositories(engine, session, live, chosen)),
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
      if (last.shown?.repository.block !== block)
        store.set({ ...last, shown: { repository, changes: { _tag: "Reading" } } })
      store.refresh()
    },
  }
}
