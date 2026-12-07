/**
 * The window reading a block's whole run log, every line the session keeps,
 * for the log views that show it and the downloads that save it, in a
 * store React reads:
 *
 * - The frame's view of a block holds its latest run's last page
 *   (`live.ts`). Once a view opens the block here, the store reads the
 *   run's log in pages of `LIMITS.maxLogLimit` from the start the session
 *   keeps, and again from where it got to each time `live` shows the
 *   block's log past it, so it follows a run as it writes.
 * - A page names its run (`LogPage.run`). One of another run starts the log
 *   over, read from its start, as a new run starts its log over. One that
 *   starts past what the store holds (the session dropped lines before the
 *   store read them) takes the place of what it holds.
 * - It holds at most `HELD_LINES` lines and `HELD_CHARS` characters of their
 *   text, the newest: what the session keeps of a run.
 * - It reads nothing for a block no view opened, and drops what it holds
 *   once the last one closes.
 */
import { Effect, type Fiber } from "effect"
import { createContext, useContext, useEffect, useSyncExternalStore } from "react"
import {
  type BlockView,
  type EngineClient,
  LIMITS,
  type LogPage,
  type SessionId,
} from "@runbooks/core/protocol"
import { logOf } from "../byClass.ts"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { LiveStore } from "../live.ts"
import { makeListeners } from "../store.ts"

type BlockId = BlockView["block"]

/** The lines the store holds of a run: as many as the session keeps (session.ts, MAX_RUN_LOG_LINES). */
export const HELD_LINES = 10_000

/** The characters of text the store holds of a run: as many as the session keeps (MAX_RUN_LOG_CHARS). */
export const HELD_CHARS = 2_097_152

/** What a block's open log views get of its run's log. */
export type RunLogShown =
  | { readonly _tag: "Reading" }
  /** Every line the store holds, from `offset`; `total` is how many the run has written. */
  | { readonly _tag: "Read"; readonly page: LogPage }
  /** The block has no run, so no log. */
  | { readonly _tag: "NoRun" }
  | { readonly _tag: "Failed"; readonly line: string }

export interface RunLogStore {
  /** What the open views of `block` get, or nothing while none is open. */
  readonly get: (block: BlockId) => RunLogShown | undefined
  /** Calls `listener` after each change, until the function it returns is called. */
  readonly subscribe: (listener: () => void) => () => void
  /** A view of `block` is open until the function it returns is called. */
  readonly open: (block: BlockId) => () => void
  /**
   * Opens `block` until it holds the whole log `live` shows of it, or fails,
   * and gives that: what a download saves.
   */
  readonly whole: (block: BlockId) => Effect.Effect<Exclude<RunLogShown, { _tag: "Reading" }>>
}

/** A store no window follows: it reads nothing, and an open view gets nothing. */
export const NO_RUN_LOGS: RunLogStore = {
  get: () => undefined,
  subscribe: () => () => {},
  open: () => () => {},
  whole: () => Effect.succeed({ _tag: "Failed", line: "This window follows no session." }),
}

/** The store the app gives the page's log views (`app.tsx`). */
export const RunLogContext = createContext<RunLogStore>(NO_RUN_LOGS)

/**
 * What the views of `block` get of its run's whole log while `open`, from
 * the store the page has; nothing while closed.
 */
export function useRunLog(block: BlockId, open: boolean): RunLogShown | undefined {
  const store = useContext(RunLogContext)
  useEffect(() => (open ? store.open(block) : undefined), [open, block, store])
  const select = () => (open ? store.get(block) : undefined)
  return useSyncExternalStore(store.subscribe, select, select)
}

const READING: RunLogShown = { _tag: "Reading" }
const NO_RUN: RunLogShown = { _tag: "NoRun" }

/** Where `page`'s lines end in the run's log. */
const endOf = (page: LogPage): number => page.offset + page.lines.length

/** Whether `live`'s page of a block's log holds lines past what `held` holds. */
const behind = (held: RunLogShown | undefined, live: LogPage | undefined): boolean => {
  if (live === undefined) return false
  if (held?._tag !== "Read") return true
  return held.page.run !== live.run || endOf(held.page) < live.total
}

/** `page`, its oldest lines dropped until it holds at most `HELD_LINES` lines and `HELD_CHARS` characters. */
const bounded = (page: LogPage): LogPage => {
  let from = Math.max(0, page.lines.length - HELD_LINES)
  let chars = 0
  for (let i = page.lines.length - 1; i >= from; i--) {
    // `i` is inside `page.lines`.
    chars += page.lines[i]!.text.length
    if (chars > HELD_CHARS) {
      from = i + 1
      break
    }
  }
  if (from === 0) return page
  return { ...page, offset: page.offset + from, lines: page.lines.slice(from) }
}

/**
 * What the store holds once it read `page` from line `from` of `held`'s
 * run: `page` added to what it held, or in its place. "again" when `page` is
 * another run's, read from past its start: the store reads it from the start.
 */
const joined = (
  held: LogPage | undefined,
  page: LogPage | undefined,
  from: number,
): LogPage | undefined | "again" => {
  if (page === undefined) return undefined
  if (held === undefined || page.run !== held.run) return from === 0 ? bounded(page) : "again"
  if (page.offset > endOf(held)) return bounded(page)
  return bounded({
    ...page,
    offset: held.offset,
    lines: [...held.lines, ...page.lines.slice(endOf(held) - page.offset)],
  })
}

/**
 * What a view of a block shows while it has the block open here: the whole
 * log the store holds, and the lines of `page`, the block's live page, past
 * its end, which the store reads next; `page` itself when it starts past
 * that end. Absent while the store holds none of `page`'s run.
 */
export function wholeLog(shown: RunLogShown | undefined, page: LogPage): LogPage | undefined {
  if (shown?._tag !== "Read" || shown.page.run !== page.run) return undefined
  const held = shown.page
  // Past what the store holds: the page is newer, until the store reads on.
  if (page.offset > endOf(held)) return page
  if (endOf(held) >= endOf(page)) return held
  return {
    ...page,
    offset: held.offset,
    lines: [...held.lines, ...page.lines.slice(endOf(held) - page.offset)],
  }
}

const NOT_READ = failureLines(", so the whole log can't be read")

/**
 * The whole run logs of `session`'s blocks, read from `engine` for the open
 * views, each followed as `live` shows the block's log growing.
 */
export function makeRunLogStore(
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
): RunLogStore {
  const opens = new Map<BlockId, number>()
  const shown = new Map<BlockId, RunLogShown>()
  const reads = new Map<BlockId, Fiber.Fiber<void>>()
  // Blocks whose log grew while a read of it was out: read again once it ends.
  const again = new Set<BlockId>()
  const listeners = makeListeners()
  let unfollow: (() => void) | undefined

  const set = (block: BlockId, next: RunLogShown) => {
    shown.set(block, next)
    listeners.notify()
  }

  /** Reads `block`'s log from where the store got to, page after page, to the end the engine has. */
  const readAll = Effect.fnUntraced(
    function* (block: BlockId) {
      for (;;) {
        const before = shown.get(block)
        const held = before?._tag === "Read" ? before.page : undefined
        const liveRun = logOf(live.get().blocks.get(block))?.run
        const from =
          held !== undefined && (liveRun === undefined || liveRun === held.run) ? endOf(held) : 0
        const view = yield* engine.GetBlock({
          session,
          block,
          logOffset: from,
          logLimit: LIMITS.maxLogLimit,
        })
        const next = joined(held, logOf(view), from)
        if (next === "again") {
          set(block, READING)
          continue
        }
        if (next === undefined) {
          set(block, NO_RUN)
          return
        }
        set(block, { _tag: "Read", page: next })
        if (endOf(next) >= next.total) return
      }
    },
    (effect, block) =>
      effect.pipe(
        Effect.catchTags({
          UnknownSession: () => Effect.sync(() => set(block, failed(NOT_READ.closed))),
          UnknownBlock: () => Effect.sync(() => set(block, failed(NOT_READ.noBlock(block)))),
          Forbidden: () => Effect.sync(() => set(block, failed(NOT_READ.refused("that")))),
          RpcClientError: (error) =>
            Effect.sync(() => set(block, failed(NOT_READ.unanswered(error)))),
        }),
        catchUnlessInterrupted((cause) =>
          Effect.sync(() => set(block, failed(NOT_READ.failed(cause)))),
        ),
      ),
  )

  const read = (block: BlockId) => {
    if (reads.has(block)) {
      again.add(block)
      return
    }
    const reading: { fiber?: Fiber.Fiber<void> } = {}
    reading.fiber = Effect.runFork(
      Effect.ensuring(
        readAll(block),
        Effect.sync(() => {
          // A view that closed and opened again while this read stopped has a read of its own.
          if (reads.get(block) !== reading.fiber) return
          reads.delete(block)
          if (again.delete(block)) readIfBehind(block)
        }),
      ),
    )
    reads.set(block, reading.fiber)
  }

  const readIfBehind = (block: BlockId) => {
    if (behind(shown.get(block), logOf(live.get().blocks.get(block)))) read(block)
  }

  const open = (block: BlockId) => {
    const before = opens.get(block) ?? 0
    opens.set(block, before + 1)
    if (before === 0) {
      unfollow ??= live.subscribe(() => {
        for (const each of opens.keys()) readIfBehind(each)
      })
      read(block)
      listeners.notify()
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
      shown.delete(block)
      again.delete(block)
      reads.get(block)?.interruptUnsafe()
      reads.delete(block)
      if (opens.size === 0) {
        unfollow?.()
        unfollow = undefined
      }
      listeners.notify()
    }
  }

  return {
    get: (block) => (opens.has(block) ? (shown.get(block) ?? READING) : undefined),
    subscribe: listeners.add,
    open,
    whole: (block) =>
      Effect.callback((resume) => {
        const close = open(block)
        const check = () => {
          const now = shown.get(block)
          if (now === undefined || now._tag === "Reading") return
          if (now._tag === "Read" && behind(now, logOf(live.get().blocks.get(block)))) return
          unlisten()
          close()
          resume(Effect.succeed(now))
        }
        const unlisten = listeners.add(check)
        check()
        return Effect.sync(() => {
          unlisten()
          close()
        })
      }),
  }
}

const failed = (line: string): RunLogShown => ({ _tag: "Failed", line })
