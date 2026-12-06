/**
 * The window reading what a task's Update would write (`GetNextFiles`), for
 * the view the frame draws above its Update, in a store React reads:
 *
 * - It reads a block's next files once a view shows them rendered at a
 *   version (`ShownView.nextFiles`), and again for each newer version
 *   while the view is open. It reads nothing for a block no view shows,
 *   and drops what it read once the last view of that version closes.
 * - The engine answers with the render it keeps, which may be newer than
 *   the version the view asked at: the view shows that one, and Update
 *   names it (`RunBlock.nextFilesVersion`). One the engine no longer keeps
 *   (`NoNextFiles`) shows it is reading: the state that comes next says
 *   what replaced it.
 */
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

/** What a view of a block's next files shows. */
export type NextFilesShown =
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Read"; readonly next: NextFiles }
  | { readonly _tag: "Failed"; readonly line: string }

const READING: NextFilesShown = { _tag: "Reading" }

export interface NextFilesStore {
  /** What the open views of `block` at `version` show, or nothing while none is open. */
  readonly get: (block: BlockId, version: NextFilesVersion) => NextFilesShown | undefined
  /** Calls `listener` after each change, until the function it returns is called. */
  readonly subscribe: (listener: () => void) => () => void
  /** A view of `block`'s next files at `version` is open until the function it returns is called. */
  readonly open: (block: BlockId, version: NextFilesVersion) => () => void
}

/** A store no window follows: it reads nothing, and an open view shows it is reading. */
export const NO_NEXT_FILES: NextFilesStore = {
  get: () => undefined,
  subscribe: () => () => {},
  open: () => () => {},
}

/** A block's next files at a version, as the store keys them. */
const keyOf = (block: BlockId, version: NextFilesVersion) => `${block}\u0000${version}`

/**
 * The next files of `session`'s blocks, read from `engine`. `stop` stops
 * every read on its way.
 */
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

const NOT_SHOWN = failureLines(", so what Update would write can't be shown")

/** Reads `block`'s next files in `session`. Every failure but a newer render is a line that says why there are none. */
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
      Forbidden: () => failed(NOT_SHOWN.refused("that")),
      RpcClientError: (error) => failed(NOT_SHOWN.unanswered(error)),
    }),
    catchUnlessInterrupted((cause) => failed(NOT_SHOWN.failed(cause))),
  )
}
