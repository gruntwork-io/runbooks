import { Effect, Equal, Exit } from "effect"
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

/** The live view its session is drawn from, while it is drawn. */
type Drawn = Store<LiveStore | undefined>

/** Also over once that live view isn't drawn any more: it is read no further. */
const liveShows = (drawn: Drawn, block: BlockId, shows: (view: BlockView) => boolean) =>
  Effect.callback<void>((resume) => {
    const live = drawn.get()
    const over = () => {
      if (live === undefined || drawn.get() !== live) return true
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
    const leftDrawn = drawn.subscribe(check)
    const leftLive = live?.subscribe(check)
    const unsubscribe = () => {
      leftDrawn()
      leftLive?.()
    }
    check()
    return Effect.sync(unsubscribe)
  })

const asNewAs = (view: BlockView, readAt: number | undefined): boolean =>
  readAt === undefined || view.sequence === undefined || view.sequence >= readAt

const comparable = (view: BlockView) => ({
  ...view,
  sequence: undefined,
  // No event of the block's own follows a change of these.
  instruction: undefined,
  log: undefined,
  title: undefined,
  viewData: undefined,
})

/** Until the live view of a block is what reading it now gives, or newer. */
const untilShown = (engine: EngineClient, session: SessionId, drawn: Drawn, block: BlockId) =>
  Effect.flatMap(engine.GetBlock({ session, block }), (read) =>
    liveShows(
      drawn,
      block,
      (view) => asNewAs(view, read.sequence) || Equal.equals(comparable(view), comparable(read)),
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

export type RequestKind = "entry" | "submit" | "run" | "signIn" | "cancel" | "reset" | "keep"

interface Press {
  readonly block: BlockId | undefined
  readonly kind: RequestKind
}

/** A sign-in's action waits for each entry and each Submit pressed before it, and a run for the action. */
function signInsBefore(unanswered: ReadonlySet<Press>): ReadonlyArray<BlockId> {
  const signIns = new Set<BlockId>()
  let entered = false
  for (const press of unanswered) {
    if (press.kind === "entry" || press.kind === "submit") entered = true
    else if (press.kind === "signIn" && entered && press.block !== undefined)
      signIns.add(press.block)
  }
  return Array.from(signIns)
}

function makeHeldRuns(engine: EngineClient, session: SessionId, drawn: Drawn) {
  const store = makeStore(NONE_HELD)
  const unanswered = new Set<Press>()
  const release = (block: BlockId, signIns: ReadonlyArray<BlockId>) => {
    if (store.get().get(block) !== signIns) return
    const next = new Map(store.get())
    next.delete(block)
    store.set(next)
  }
  const releaseOnceShown = (block: BlockId, signIns: ReadonlyArray<BlockId>) => {
    if (store.get().get(block) !== signIns) return
    Effect.runFork(
      Effect.ensuring(
        untilShown(engine, session, drawn, block),
        Effect.sync(() => release(block, signIns)),
      ),
    )
  }
  return {
    get: store.get,
    subscribe: store.subscribe,
    isIdle: () => unanswered.size === 0 && store.get().size === 0,
    stopping: (block: BlockId): boolean =>
      Array.from(unanswered).some((press) => press.kind === "cancel" && press.block === block),
    listed: <A, E>(
      block: BlockId | undefined,
      kind: RequestKind,
      asked: Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        const signIns = kind === "run" ? signInsBefore(unanswered) : []
        const press: Press = { block, kind }
        unanswered.add(press)
        if (block !== undefined && signIns.length > 0)
          store.set(new Map(store.get()).set(block, signIns))
        return Effect.onExit(asked, (exit) =>
          Effect.sync(() => {
            unanswered.delete(press)
            if (block === undefined || signIns.length === 0) return
            if (Exit.isSuccess(exit)) releaseOnceShown(block, signIns)
            else release(block, signIns)
          }),
        )
      }),
  }
}

export function makePressed(
  engine: EngineClient,
  session: SessionId,
  first?: LiveStore,
): PressedStore & {
  readonly held: ReturnType<typeof makeHeldRuns>
  readonly during: (
    block: BlockId,
    run: Effect.Effect<string | undefined>,
  ) => Effect.Effect<string | undefined>
  readonly drawnFrom: (live: LiveStore) => () => void
  readonly isIdle: () => boolean
} {
  const drawn = makeStore(first)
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
    Effect.suspend(() => {
      const live = drawn.get()
      return live?.get().blocks.has(block)
        ? Effect.forEach(
            [block, ...formsNestedIn(live, block)],
            (each) => untilShown(engine, session, drawn, each),
            { concurrency: "unbounded", discard: true },
          )
        : Effect.void
    })

  const held = makeHeldRuns(engine, session, drawn)

  return {
    get: store.get,
    subscribe: store.subscribe,
    held,
    drawnFrom: (live) => {
      drawn.set(live)
      return () => {
        if (drawn.get() === live) drawn.set(undefined)
      }
    },
    isIdle: () => held.isIdle() && store.get().size === 0,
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

export type Pressed = ReturnType<typeof makePressed>

/** A press can be answered while another session is on screen. */
export function keepPressed(engine: EngineClient): (session: SessionId) => Pressed {
  const kept = new Map<SessionId, Pressed>()
  return (session) => {
    for (const [other, one] of kept) if (other !== session && one.isIdle()) kept.delete(other)
    const pressed = kept.get(session) ?? makePressed(engine, session)
    kept.set(session, pressed)
    return pressed
  }
}
