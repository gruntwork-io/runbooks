import { Effect, type Fiber } from "effect"
import type {
  BlockView,
  DocumentView,
  EngineClient,
  ScriptFile,
  SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"
import type { LiveStore } from "./live.ts"
import { makeListeners } from "./store.ts"

type BlockId = BlockView["block"]

export type ScriptFilesShown =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly files: ReadonlyArray<ScriptFile> }
  | { readonly _tag: "Failed"; readonly line: string }

type Answer =
  | {
      readonly _tag: "Read"
      readonly document: DocumentView["hash"]
      readonly shown: Extract<ScriptFilesShown, { readonly _tag: "Read" }>
    }
  | { readonly _tag: "Failed"; readonly line: string }

const READING: ScriptFilesShown = { _tag: "Reading" }

export interface ScriptFilesStore {
  readonly get: (block: BlockId) => ScriptFilesShown | undefined
  readonly subscribe: (listener: () => void) => () => void
  readonly open: (block: BlockId) => () => void
}

export const NO_SCRIPT_FILES: ScriptFilesStore = {
  get: () => undefined,
  subscribe: () => () => {},
  open: () => () => {},
}

export function makeScriptFilesStore(
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
): ScriptFilesStore & { readonly start: () => () => void } {
  const opens = new Map<BlockId, number>()
  const answers = new Map<BlockId, Answer>()
  const reads = new Map<BlockId, Fiber.Fiber<void>>()
  const listeners = makeListeners()
  const changed = listeners.notify

  const read = (block: BlockId) => {
    reads.get(block)?.interruptUnsafe()
    if (live.get().document === undefined) return
    reads.set(
      block,
      Effect.runFork(
        Effect.flatMap(readScriptFiles(engine, session, block), (answer) =>
          Effect.sync(() => {
            reads.delete(block)
            answers.set(block, answer)
            changed()
          }),
        ),
      ),
    )
  }

  return {
    get: (block) => {
      if (!opens.has(block)) return undefined
      const answer = answers.get(block)
      if (answer === undefined) return READING
      if (answer._tag === "Failed") return answer
      return answer.document === live.get().document?.hash ? answer.shown : READING
    },
    subscribe: (listener) => {
      const unlisten = listeners.add(listener)
      const unsubscribe = live.subscribe(listener)
      return () => {
        unlisten()
        unsubscribe()
      }
    },
    open: (block) => {
      const before = opens.get(block) ?? 0
      opens.set(block, before + 1)
      if (before === 0) {
        read(block)
        changed()
      }
      let closed = false
      return () => {
        if (closed) return
        closed = true
        const left = (opens.get(block) ?? 1) - 1
        if (left > 0) {
          opens.set(block, left)
          return
        }
        opens.delete(block)
        answers.delete(block)
        reads.get(block)?.interruptUnsafe()
        reads.delete(block)
        changed()
      }
    },
    start: () => {
      let drawn = live.get().document
      const unsubscribe = live.subscribe(() => {
        const now = live.get().document
        if (now === drawn) return
        drawn = now
        for (const block of opens.keys()) read(block)
        changed()
      })
      return () => {
        unsubscribe()
        for (const fiber of reads.values()) fiber.interruptUnsafe()
        reads.clear()
      }
    },
  }
}

const NOT_SHOWN = failureLines(", so its script files can't be shown")

const readScriptFiles = (
  engine: EngineClient,
  session: SessionId,
  block: BlockId,
): Effect.Effect<Answer> => {
  const failed = (line: string) => Effect.succeed({ _tag: "Failed", line } as const)
  return engine.GetScriptFiles({ session, block }).pipe(
    Effect.map(({ document, files }): Answer => ({
      _tag: "Read",
      document,
      shown: { _tag: "Read", files },
    })),
    Effect.catchTags({
      UnknownSession: () => failed(NOT_SHOWN.closed),
      UnknownBlock: () => failed(NOT_SHOWN.noBlock(block)),
      Forbidden: (error) => failed(NOT_SHOWN.refused(error.command)),
      RpcClientError: (error) => failed(NOT_SHOWN.unanswered(error)),
    }),
    catchUnlessInterrupted((cause) => failed(NOT_SHOWN.failed(cause))),
  )
}
