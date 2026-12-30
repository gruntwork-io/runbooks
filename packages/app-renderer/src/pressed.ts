import { Effect, Equal } from "effect"
import {
  type BlockId,
  type BlockView,
  type EngineClient,
  ifClass,
  type SessionId,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted } from "./defect.ts"
import type { LiveStore } from "./live.ts"
import { makeStore, type Store } from "./store.ts"

export type HeldRunStore = Store<ReadonlyMap<BlockId, ReadonlyArray<BlockId>>>

export type PressedStore = Store<ReadonlyMap<BlockId, number>> & { readonly held: HeldRunStore }

const NONE: ReadonlyMap<BlockId, number> = new Map()

const NONE_HELD: ReadonlyMap<BlockId, ReadonlyArray<BlockId>> = new Map()

export const NOTHING_PRESSED: PressedStore = {
  get: () => NONE,
  subscribe: () => () => {},
  held: { get: () => NONE_HELD, subscribe: () => () => {} },
}

const liveShows = (live: LiveStore, block: BlockId, shows: (view: BlockView) => boolean) =>
  Effect.callback<void>((resume) => {
    const over = () => {
      const { blocks, ended } = live.get()
      const view = blocks.get(block)
      return ended !== undefined || view === undefined || shows(view)
    }
    let resumed = false
    const check = () => {
      if (resumed || !over()) return
      resumed = true
      unsubscribe()
      resume(Effect.void)
    }
    const unsubscribe = live.subscribe(check)
    check()
    return Effect.sync(unsubscribe)
  })

const asNewAs = (view: BlockView, readAt: number | undefined): boolean =>
  readAt === undefined || view.sequence === undefined || view.sequence >= readAt

const unnumbered = (view: BlockView) => ({ ...view, sequence: undefined })

/** Until the live view of a block is what reading it now gives, or newer. */
const untilShown = (engine: EngineClient, session: SessionId, live: LiveStore, block: BlockId) =>
  Effect.flatMap(engine.GetBlock({ session, block }), (read) =>
    liveShows(
      live,
      block,
      (view) => asNewAs(view, read.sequence) || Equal.equals(unnumbered(view), unnumbered(read)),
    ),
  ).pipe(catchUnlessInterrupted(() => Effect.void))

const formsNestedIn = (live: LiveStore, step: BlockId): ReadonlyArray<BlockId> => {
  const blocks = live.get().document?.blocks ?? []
  const index = blocks.find(({ id }) => id === step)?.index
  return blocks.flatMap((block) => {
    const form = ifClass(block, "form")
    return form !== undefined &&
      "nestedIn" in form &&
      form.nestedIn === index &&
      form.id !== undefined
      ? [form.id]
      : []
  })
}

function makeHeldRuns(engine: EngineClient, session: SessionId, live: LiveStore) {
  const store = makeStore(NONE_HELD)
  const release = (block: BlockId, signIns: ReadonlyArray<BlockId>) => {
    if (store.get().get(block) !== signIns) return
    const next = new Map(store.get())
    next.delete(block)
    store.set(next)
  }
  return {
    get: store.get,
    subscribe: store.subscribe,
    hold: (block: BlockId, signIns: ReadonlyArray<BlockId>) =>
      store.set(new Map(store.get()).set(block, signIns)),
    release,
    releaseOnceShown: (block: BlockId, signIns: ReadonlyArray<BlockId>) => {
      Effect.runFork(
        Effect.ensuring(
          untilShown(engine, session, live, block),
          Effect.sync(() => release(block, signIns)),
        ),
      )
    },
  }
}

export function makePressed(
  engine: EngineClient,
  session: SessionId,
  live: LiveStore,
): PressedStore & {
  readonly held: ReturnType<typeof makeHeldRuns>
  readonly during: (
    block: BlockId,
    run: Effect.Effect<string | undefined>,
  ) => Effect.Effect<string | undefined>
} {
  const store = makeStore(NONE)
  const count = (block: BlockId, by: 1 | -1) => {
    const next = new Map(store.get())
    const open = (next.get(block) ?? 0) + by
    if (open === 0) next.delete(block)
    else next.set(block, open)
    store.set(next)
  }
  const release = (block: BlockId) => Effect.sync(() => count(block, -1))

  /** The step and each form written in it then show what the engine holds. */
  const untilTheHoldShows = (block: BlockId) =>
    Effect.suspend(() =>
      live.get().blocks.has(block)
        ? Effect.forEach(
            [block, ...formsNestedIn(live, block)],
            (each) => untilShown(engine, session, live, each),
            { concurrency: "unbounded", discard: true },
          )
        : Effect.void,
    )

  return {
    get: store.get,
    subscribe: store.subscribe,
    held: makeHeldRuns(engine, session, live),
    during: (block, run) =>
      Effect.acquireUseRelease(
        Effect.sync(() => count(block, 1)),
        () => run,
        (_, exit) =>
          exit._tag === "Success" && exit.value === undefined
            ? Effect.sync(() => {
                Effect.runFork(Effect.ensuring(untilTheHoldShows(block), release(block)))
              })
            : release(block),
      ),
  }
}
