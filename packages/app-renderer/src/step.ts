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
 *   Finish is not;
 * - in instruction mode, while the person marks it done (`BlockView.markedDone`),
 *   whatever its status, as today's Mark as done: the person did it by
 *   hand. Out of it the mark counts for nothing, and counts again once the
 *   mode is back on.
 *
 * A sign-in is Done only while it is signed in: the engine says one about
 * to expire has Failed (packages/core/src/credential/lifecycle.ts).
 *
 * Contents' count per page (`pages.tsx`) and the title bar's count
 * (`progress.tsx`) read these.
 */
import type { BlockView, DocumentBlock, ShownView } from "@runbooks/core/protocol"
import { statusOf } from "./byClass.ts"

/** Whether the window shows `view` marked done: only in instruction mode, where it offers the mark. */
export const markedIn = (view: BlockView | undefined, instructionMode: boolean): boolean =>
  instructionMode && view?.markedDone === true

function stepDone(
  block: DocumentBlock,
  view: BlockView | undefined,
  instructionMode: boolean,
): boolean {
  if (markedIn(view, instructionMode)) return true
  const status = statusOf(view)
  if (status?._tag !== "Done") return false
  const finishes =
    block._tag === "Configured" && block.class === "task" && block.finishesSession === true
  return !finishes || status.outcome === "success"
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
 * The steps among `steps` that count now, as `shown` holds their blocks.
 * A step the engine hides (`ShownView.hidden`), as one in a ShowWhen whose
 * content doesn't show, counts in neither, until it shows, but in
 * instruction mode, where nothing hides.
 */
export const countedAmong = (
  steps: ReadonlyArray<Step>,
  shown: ReadonlyMap<number, ShownView> | undefined,
  instructionMode: boolean,
): ReadonlyArray<Step> =>
  steps.filter(({ block }) => instructionMode || shown?.get(block.index)?.hidden !== true)

/** How far through `steps` the session is, as `views` and `shown` hold their blocks now (`countedAmong`). */
export function progressOf(
  steps: ReadonlyArray<Step>,
  views: ReadonlyMap<string, BlockView>,
  shown: ReadonlyMap<number, ShownView> | undefined,
  instructionMode: boolean,
): Progress {
  const counted = countedAmong(steps, shown, instructionMode)
  return {
    done: counted.filter(({ id, block }) => stepDone(block, views.get(id), instructionMode)).length,
    total: counted.length,
  }
}

/** The steps `progressOf` counts that are not done, in their order. */
export const stepsLeft = (
  steps: ReadonlyArray<Step>,
  views: ReadonlyMap<string, BlockView>,
  shown: ReadonlyMap<number, ShownView> | undefined,
  instructionMode: boolean,
): ReadonlyArray<Step> =>
  countedAmong(steps, shown, instructionMode).filter(
    ({ id, block }) => !stepDone(block, views.get(id), instructionMode),
  )

/**
 * The step to go to next among `left`, the steps not done, in the order of
 * `steps`, after the one gone to last (`last`): the first of `left` after
 * it, or the first of all when none is after it, or none was gone to, or
 * it is no step now, as today's runbook-issues bar goes from issue to
 * issue (web/src/components/layout/ErrorSummaryBanner.tsx). None when
 * every step is done.
 */
export function nextStepAfter(
  steps: ReadonlyArray<Step>,
  left: ReadonlyArray<Step>,
  last: string | undefined,
): Step | undefined {
  const place = new Map(steps.map(({ id }, index) => [id, index]))
  const after = last === undefined ? -1 : (place.get(last) ?? -1)
  return left.find(({ id }) => (place.get(id) ?? -1) > after) ?? left[0]
}
