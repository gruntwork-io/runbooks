/**
 * The runbook's progress steps, and when one counts as done. Which blocks
 * are steps is the engine's to say (`DocumentBlock.step`): a task, a
 * sign-in, and a form with its own Submit, but no form a task holds, no
 * block that shows nothing to do, and no misconfigured block, which shows
 * its errors in its place. A step is done:
 *
 * - while its block is Done, whatever its outcome, so a check that warned
 *   is, as today's Check and Prerequisites are;
 * - for a task whose run finishes the session (`DocumentBlock.finishesSession`),
 *   only after a clean success, so one that warned is not, as today's
 *   Finish is not.
 *
 * A sign-in is Done only while it is signed in: the engine says one about
 * to expire has Failed (packages/core/src/credential/lifecycle.ts).
 *
 * The frame's step mark, Contents' count per page (`pages.tsx`) and the
 * title bar's count (`progress.tsx`) read these.
 */
import type { BlockView, DocumentBlock, ShownView } from "@runbooks/core/protocol"

export function stepDone(block: DocumentBlock, status: BlockView["status"] | undefined): boolean {
  if (status?._tag !== "Done") return false
  return (
    block._tag !== "Configured" || block.finishesSession !== true || status.outcome === "success"
  )
}

/** A progress step, with its block's id. */
export interface Step {
  readonly id: string
  readonly block: DocumentBlock
}

/** The progress steps among `blocks`, in their order. */
export const stepsAmong = (blocks: ReadonlyArray<DocumentBlock>): ReadonlyArray<Step> =>
  blocks.flatMap((block) =>
    block._tag === "Configured" && block.step && block.id !== undefined
      ? [{ id: block.id, block }]
      : [],
  )

/** How many steps there are now, and how many of them are done. */
export interface Progress {
  readonly done: number
  readonly total: number
}

/**
 * How far through `steps` the session is, as `views` and `shown` hold their
 * blocks now. A step the engine hides (`ShownView.hidden`), as one in a
 * ShowWhen whose content doesn't show, counts in neither, until it shows,
 * but in instruction mode, where nothing hides.
 */
export function progressOf(
  steps: ReadonlyArray<Step>,
  views: ReadonlyMap<string, BlockView>,
  shown: ReadonlyMap<number, ShownView> | undefined,
  instructionMode: boolean,
): Progress {
  const counted = steps.filter(
    ({ block }) => instructionMode || shown?.get(block.index)?.hidden !== true,
  )
  return {
    done: counted.filter(({ id, block }) => stepDone(block, views.get(id)?.status)).length,
    total: counted.length,
  }
}
