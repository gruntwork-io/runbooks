import { Effect, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type {
  BlockSummary,
  BlockView,
  DocumentBlock,
  EngineClient,
  SessionId,
} from "../engine/protocol.ts"

type Shown = BlockSummary | BlockView
type ClassOf = Shown["class"]

const isOf =
  <C extends ClassOf>(blockClass: C) =>
  <V extends Shown>(shown: V): shown is Extract<V, { readonly class: C }> =>
    shown.class === blockClass

export const ofClass = <C extends ClassOf, V extends Shown>(
  blockClass: C,
  shown: V,
): Extract<V, { readonly class: C }> => {
  if (isOf(blockClass)(shown)) return shown
  throw new Error(`Expected ${shown.block} to be a ${blockClass} block, not a ${shown.class} one.`)
}

export const asTask = <V extends Shown>(shown: V) => ofClass("task", shown)
export const asForm = <V extends Shown>(shown: V) => ofClass("form", shown)
export const asCredential = <V extends Shown>(shown: V) => ofClass("credential", shown)
export const asDisplay = <V extends Shown>(shown: V) => ofClass("display", shown)

const hasLifecycle = <V extends Shown>(
  shown: V,
): shown is Exclude<V, { readonly class: "display" }> => shown.class !== "display"

export const withLifecycle = <V extends Shown>(
  shown: V,
): Exclude<V, { readonly class: "display" }> => {
  if (hasLifecycle(shown)) return shown
  throw new Error(`Expected ${shown.block} to have a status, not to be a display block.`)
}

export const runNeedsInputOf = (shown: Shown): true | undefined => {
  if (shown.class === "form" || shown.class === "task") return shown.runNeedsInput
  throw new Error(`Expected ${shown.block} to be a form or a task, not a ${shown.class} block.`)
}

export const statusOf = (shown: Shown): BlockStatus => withLifecycle(shown).status

type Configured<C> = Extract<DocumentBlock, { readonly _tag: "Configured"; readonly class: C }>

const isConfigured =
  <C extends DocumentBlock["class"]>(blockClass: C) =>
  (block: DocumentBlock | undefined): block is Configured<C> =>
    block?._tag === "Configured" && block.class === blockClass

export const configured = <C extends DocumentBlock["class"]>(
  blockClass: C,
  block: DocumentBlock | undefined,
): Configured<C> => {
  if (isConfigured(blockClass)(block)) return block
  throw new Error(`Expected a configured ${blockClass} block, not ${JSON.stringify(block)}.`)
}

export interface ViewSession {
  readonly client: EngineClient
  readonly session: SessionId
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
}

const MOST_LOOKS = 500
const LOOK_WAIT_MILLIS = 50
const LOOK_EVERY_MILLIS = 1

/** The view once `done` holds, or as it is after 500 looks; a look returns as soon as the block changes or stops. */
export const viewWhen = <V extends BlockView>(
  s: ViewSession,
  block: string,
  as: (view: BlockView) => V,
  done: (view: V) => boolean,
) =>
  Effect.gen(function* () {
    for (let tries = 1; ; tries++) {
      const view = as(yield* s.view(block))
      if (done(view) || tries === MOST_LOOKS) return view
      yield* s.client.WaitForBlock({
        session: s.session,
        block: Schema.decodeSync(BlockId)(block),
        timeoutMillis: LOOK_WAIT_MILLIS,
      })
      // Without this sleep, 500 looks at a block at rest pass on a TestClock in no time.
      yield* Effect.sleep(LOOK_EVERY_MILLIS)
    }
  })
