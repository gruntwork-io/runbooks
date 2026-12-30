import { Effect } from "effect"
import {
  approvalOf,
  type BlockView,
  type CountedStep,
  countSteps,
  ifClass,
  statusOf,
} from "@runbooks/core/protocol"
import { SCROLL_KEYS } from "./files/userScrolls.ts"
import { MODIFIERS } from "./heldKey.ts"
import type { Live, LiveStore } from "./live.ts"
import type { Place } from "./place.ts"
import { makeStore, type Store } from "./store.ts"
import { trustAskedOf } from "./trust.ts"

export type Opening =
  | { readonly _tag: "Unknown" }
  /** At its top, until it is trusted. */
  | { readonly _tag: "Waits" }
  | { readonly _tag: "Next"; readonly step: number; readonly trusted: boolean }
  | {
      readonly _tag: "Stays"
      /** The block an agent asks about, to bring into view. */
      readonly asked?: string | undefined
      /** Requests that don't move a person who was already using the page. */
      readonly left?: ReadonlySet<string> | undefined
    }

export interface OpeningState {
  readonly at: Opening
  /** Whether the steps' states are in, or the session has ended. */
  readonly known: boolean
  /** Whether the page is drawn before that: it took too long, or a person asked for something on it. */
  readonly late: boolean
  /** Next step was asked for before anything says where it is. */
  readonly nextAsked?: { readonly byShortcut: boolean } | undefined
}

export interface OpeningStore extends Store<OpeningState> {
  readonly start: () => () => void
  /** `go` is false where trusting already took the page somewhere, or it has to stay. */
  readonly trusted: (go: boolean) => void
  /** The person went somewhere else while it waited for trust. */
  readonly forget: () => void
  /** The person asked for something on the page: it is drawn now, and goes nowhere by itself. */
  readonly ask: () => void
  readonly askNext: (byShortcut: boolean) => void
  /** Gives what was asked for once. Going on in any other way takes it back. */
  readonly takeNext: () => OpeningState["nextAsked"]
}

/** A key that goes on reading, not a shortcut's keys or a key held from a menu. */
export function movesOn({ key, repeat, metaKey, ctrlKey }: KeyboardEvent): boolean {
  if (MODIFIERS.has(key)) return false
  if (repeat) return SCROLL_KEYS.has(key)
  return !((metaKey || ctrlKey) && key.toLowerCase() === "r")
}

export function requestsOf(
  views: ReadonlyMap<string, BlockView>,
): ReadonlyArray<{ readonly block: BlockView["block"]; readonly key: string }> {
  return [...views.values()].flatMap((view) => {
    const approval = approvalOf(view)
    const question = ifClass(view, "task")?.question
    return [
      ...(approval === undefined
        ? []
        : [{ block: view.block, key: `approval ${approval.approval}` }]),
      ...(question?.origin === "agent"
        ? [{ block: view.block, key: `question ${view.block} ${question.subject}` }]
        : []),
    ]
  })
}

function untrusted(view: BlockView): boolean {
  const status = statusOf(view)
  return (
    status?._tag === "Blocked" &&
    status.by.some((blocker) => "_tag" in blocker && blocker._tag === "Untrusted")
  )
}

const finished = ({ opened }: Live): boolean =>
  opened?.finished !== undefined || opened?.resumed?.finishedAt !== undefined

function notSignIn({ block }: CountedStep): boolean {
  switch (block.class) {
    case "display":
    case "form":
    case "task":
      return true
    case "credential":
      return false
  }
}

const STAYS: Opening = { _tag: "Stays" }

function waitsForTrust(live: Live): boolean {
  const { trust, document, instructionMode = false } = live
  if (finished(live) || document === undefined) return false
  return trustAskedOf({ trust, trusting: {}, document, instructionMode }) !== undefined
}

function nextOf(live: Live, trusted: boolean): Opening {
  const { document, blocks, opened, shown, instructionMode = false } = live
  if (document === undefined || finished(live)) return STAYS
  const hidden = (index: number) => shown?.get(index)?.hidden === true
  const { steps, next } = countSteps(document, blocks, hidden, instructionMode)
  // A new session's sign-ins can finish before the person does anything.
  const theirs = opened?.resumed === undefined ? steps.filter(notSignIn) : steps
  const started = theirs.some(({ state, failed }) => state === "done" || failed)
  if (!started || next === undefined) return STAYS
  return { _tag: "Next", step: next.index, trusted }
}

export function makeOpening({
  live,
  place,
}: {
  readonly live: LiveStore
  readonly place: Place | undefined
}): OpeningStore {
  const store = makeStore<OpeningState>({ at: { _tag: "Unknown" }, known: false, late: false })
  let moved = false
  let askedLast = false
  let going = false
  const set = (at: Opening) => store.set({ ...store.get(), at, known: true })

  const first = (now: Live): Opening => {
    if (now.ended !== undefined || place !== undefined) return STAYS
    const requests = requestsOf(now.blocks)
    const asked = requests.at(-1)?.block
    const waits = waitsForTrust(now)
    if (moved && !(waits && askedLast && asked === undefined))
      return { _tag: "Stays", left: new Set(requests.map(({ key }) => key)) }
    if (asked !== undefined) return { _tag: "Stays", asked }
    if (waits) return { _tag: "Waits" }
    return finished(now) || now.document === undefined ? STAYS : nextOf(now, false)
  }

  // The window may read that it is trusted before it reads the states that trust changes.
  const afterTrust = (now: Live) => {
    if ([...now.blocks.values()].some(untrusted)) return
    const asked = requestsOf(now.blocks).at(-1)?.block
    set(asked === undefined ? nextOf(now, true) : { _tag: "Stays", asked })
  }

  const read = () => {
    const now = live.get()
    const { _tag } = store.get().at
    if (_tag === "Unknown") {
      if (now.trust !== undefined || now.ended !== undefined) set(first(now))
    } else if (_tag === "Waits" && going) afterTrust(now)
  }
  // Subscribed before anything draws, so a draw of the states draws the decision too.
  live.subscribe(read)
  read()

  const settle = () => {
    if (store.get().at._tag === "Waits") set(STAYS)
  }

  const takeNext = () => {
    const { nextAsked, ...now } = store.get()
    if (nextAsked !== undefined) store.set(now)
    return nextAsked
  }

  const moves = () => {
    moved = true
    askedLast = false
    takeNext()
  }

  return {
    get: store.get,
    subscribe: store.subscribe,
    trusted: (go) => {
      if (!go) return settle()
      going = true
      read()
    },
    forget: () => {
      askedLast = false
      settle()
    },
    ask: () => {
      moves()
      askedLast = true
      if (!store.get().known) store.set({ ...store.get(), late: true })
    },
    askNext: (byShortcut) => {
      moves()
      askedLast = true
      store.set({ ...store.get(), nextAsked: { byShortcut } })
    },
    takeNext,
    start: () => {
      const pressed = (event: KeyboardEvent) => {
        if (movesOn(event)) moves()
      }
      window.addEventListener("wheel", moves, { capture: true, passive: true })
      window.addEventListener("pointerdown", moves, true)
      window.addEventListener("keydown", pressed, true)
      const waiting = Effect.runFork(
        Effect.andThen(
          Effect.sleep("500 millis"),
          Effect.sync(() => store.set({ ...store.get(), late: true })),
        ),
      )
      return () => {
        waiting.interruptUnsafe()
        window.removeEventListener("wheel", moves, true)
        window.removeEventListener("pointerdown", moves, true)
        window.removeEventListener("keydown", pressed, true)
      }
    },
  }
}

/** For what is drawn apart from a session that was opened. */
export const SETTLED: OpeningStore = {
  get: () => SETTLED_STATE,
  subscribe: () => () => {},
  start: () => () => {},
  trusted: () => {},
  forget: () => {},
  ask: () => {},
  askNext: () => {},
  takeNext: () => undefined,
}

const SETTLED_STATE: OpeningState = { at: STAYS, known: true, late: false }
