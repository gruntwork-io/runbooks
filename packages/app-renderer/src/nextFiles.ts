import { Effect, type Fiber } from "effect"
import type {
  BlockView,
  EngineClient,
  NextFiles,
  NextFilesVersion,
  SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import { makeListeners } from "./store.ts"

type BlockId = BlockView["block"]

export type NextFilesShown =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly next: NextFiles }
  | { readonly _tag: "Failed"; readonly line: string }

const READING: NextFilesShown = { _tag: "Reading" }

export interface NextFilesStore {
  readonly get: (block: BlockId, version: NextFilesVersion) => NextFilesShown | undefined
  readonly subscribe: (listener: () => void) => () => void
  readonly open: (block: BlockId, version: NextFilesVersion) => () => void
}

export const NO_NEXT_FILES: NextFilesStore = {
  get: () => undefined,
  subscribe: () => () => {},
  open: () => () => {},
}

const keyOf = (block: BlockId, version: NextFilesVersion) => `${block}\u0000${version}`

export function makeNextFilesStore(
  engine: EngineClient,
  session: SessionId,
): NextFilesStore & { readonly stop: () => void } {
  const opens = new Map<string, number>()
  const answers = new Map<string, NextFilesShown>()
  const reads = new Map<string, Fiber.Fiber<void>>()
  const listeners = makeListeners()

  return {
    get: (block, version) => {
      const key = keyOf(block, version)
      if (!opens.has(key)) return undefined
      return answers.get(key) ?? READING
    },
    subscribe: listeners.add,
    open: (block, version) => {
      const key = keyOf(block, version)
      const before = opens.get(key) ?? 0
      opens.set(key, before + 1)
      if (before === 0) {
        reads.set(
          key,
          Effect.runFork(
            Effect.flatMap(readNextFiles(engine, session, block), (answer) =>
              Effect.sync(() => {
                reads.delete(key)
                answers.set(key, answer)
                listeners.notify()
              }),
            ),
          ),
        )
        listeners.notify()
      }
      let closed = false
      return () => {
        if (closed) return
        closed = true
        const left = (opens.get(key) ?? 1) - 1
        if (left > 0) {
          opens.set(key, left)
          return
        }
        opens.delete(key)
        answers.delete(key)
        reads.get(key)?.interruptUnsafe()
        reads.delete(key)
        listeners.notify()
      }
    },
    stop: () => {
      for (const fiber of reads.values()) fiber.interruptUnsafe()
      reads.clear()
    },
  }
}

const NOT_SHOWN = failureLines(", so what the template would write can't be shown")

const readNextFiles = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
): Effect.Effect<NextFilesShown> => {
  const failed = (line: string) => Effect.succeed({ _tag: "Failed", line } as const)
  return engine.GetNextFiles({ session, block }).pipe(
    Effect.map((next): NextFilesShown => ({ _tag: "Read", next })),
    Effect.catchTags({
      NoNextFiles: () => Effect.succeed(READING),
      UnknownSession: () => failed(NOT_SHOWN.closed),
      UnknownBlock: () => failed(NOT_SHOWN.noBlock(block)),
      Forbidden: (error) => failed(NOT_SHOWN.refused(error.command)),
      RpcClientError: (error) => failed(NOT_SHOWN.unanswered(error)),
    }),
    catchUnlessInterrupted((cause) => failed(NOT_SHOWN.failed(cause))),
  )
}
