/**
 * A block's summary or view, as the test made it: of the class it names, or
 * of one with a lifecycle (a form's, a task's or a credential block's). Each
 * throws for any other, which fails the test, so what it reads is what that
 * class has (`BlockSummary`, `BlockView`).
 */
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { BlockSummary, BlockView, DocumentBlock } from "../engine/protocol.ts"

type Shown = BlockSummary | BlockView
type ClassOf = Shown["class"]

const isOf =
  <C extends ClassOf>(blockClass: C) =>
  <V extends Shown>(shown: V): shown is Extract<V, { readonly class: C }> =>
    shown.class === blockClass

/** `shown`, which the test made one of `blockClass`'s. */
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

/** `shown`, which the test made a form's, task's or credential block's: each has a status and outputs. */
export const withLifecycle = <V extends Shown>(
  shown: V,
): Exclude<V, { readonly class: "display" }> => {
  if (hasLifecycle(shown)) return shown
  throw new Error(`Expected ${shown.block} to have a status, not to be a display block.`)
}

/**
 * Whether only the block's own fields hold its run (`runNeedsInput`), of a
 * block the test made a form or a task: no other class has the key.
 */
export const runNeedsInputOf = (shown: Shown): true | undefined => {
  if (shown.class === "form" || shown.class === "task") return shown.runNeedsInput
  throw new Error(`Expected ${shown.block} to be a form or a task, not a ${shown.class} block.`)
}

/** The status of the block `shown` is of, which the test made one that has one. */
export const statusOf = (shown: Shown): BlockStatus => withLifecycle(shown).status

type Configured<C> = Extract<DocumentBlock, { readonly _tag: "Configured"; readonly class: C }>

const isConfigured =
  <C extends DocumentBlock["class"]>(blockClass: C) =>
  (block: DocumentBlock | undefined): block is Configured<C> =>
    block?._tag === "Configured" && block.class === blockClass

/** `block`, which the test made a configured block of the document of `blockClass`. */
export const configured = <C extends DocumentBlock["class"]>(
  blockClass: C,
  block: DocumentBlock | undefined,
): Configured<C> => {
  if (isConfigured(blockClass)(block)) return block
  throw new Error(`Expected a configured ${blockClass} block, not ${JSON.stringify(block)}.`)
}
