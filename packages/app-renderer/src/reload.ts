import { Effect } from "effect"
import type {
  BlockView,
  DocumentView,
  EngineClient,
  FilesOnDisk,
  ReloadFilesResult,
  SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { makeStore, type Store } from "./store.ts"

const NOT_RELOADED = failureLines(", so nothing was reloaded")

type BlockId = BlockView["block"]

export interface Reloading {
  readonly hash: FilesOnDisk["hash"]
  readonly drawn: DocumentView | undefined
  readonly answer:
    | ReloadFilesResult
    | { readonly _tag: "Asking" }
    | { readonly _tag: "Failed"; readonly line: string }
}

export type ReloadingStore = Store<ReadonlyMap<BlockId, Reloading>>

export function makeReloadingStore(): ReloadingStore & {
  readonly set: (block: BlockId, reloading: Reloading) => void
} {
  const store = makeStore<ReadonlyMap<BlockId, Reloading>>(new Map())
  return {
    get: store.get,
    subscribe: store.subscribe,
    set: (block, next) => store.set(new Map(store.get()).set(block, next)),
  }
}

export const reloadOver = (
  reloading: Reloading | undefined,
  onDisk: FilesOnDisk,
  drawn: DocumentView | undefined,
): Reloading["answer"] | undefined =>
  reloading !== undefined && reloading.hash === onDisk.hash && reloading.drawn === drawn
    ? reloading.answer
    : undefined

export const askToReload = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
  hash: FilesOnDisk["hash"],
): Effect.Effect<Reloading["answer"]> => {
  const failed = (line: string) => Effect.succeed({ _tag: "Failed", line } as const)
  return engine.ReloadFiles({ session, block, hash }).pipe(
    Effect.catchTags({
      UnknownSession: () => failed(NOT_RELOADED.closed),
      UnknownBlock: () => failed(NOT_RELOADED.noBlock(block)),
      Forbidden: (error) => failed(NOT_RELOADED.refused(error.command)),
      RpcClientError: (error) => failed(NOT_RELOADED.unanswered(error)),
    }),
    catchUnlessInterrupted((cause) => failed(NOT_RELOADED.failed(cause))),
  )
}
