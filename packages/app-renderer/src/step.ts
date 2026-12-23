import {
  type BlockView,
  type DocumentBlock,
  finishesSessionWith,
  type ShownView,
} from "@runbooks/core/protocol"
import { statusOf } from "./byClass.ts"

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
  return !finishes || finishesSessionWith(status.outcome)
}

export interface Step {
  readonly id: string
  readonly block: DocumentBlock
}

export const stepsAmong = (blocks: ReadonlyArray<DocumentBlock>): ReadonlyArray<Step> =>
  blocks.flatMap((block) =>
    block._tag === "Configured" && block.step && block.id !== undefined
      ? [{ id: block.id, block }]
      : [],
  )

export interface Progress {
  readonly done: number
  readonly total: number
}

export const countedAmong = (
  steps: ReadonlyArray<Step>,
  shown: ReadonlyMap<number, ShownView> | undefined,
  instructionMode: boolean,
): ReadonlyArray<Step> =>
  steps.filter(({ block }) => instructionMode || shown?.get(block.index)?.hidden !== true)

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

export const stepsLeft = (
  steps: ReadonlyArray<Step>,
  views: ReadonlyMap<string, BlockView>,
  shown: ReadonlyMap<number, ShownView> | undefined,
  instructionMode: boolean,
): ReadonlyArray<Step> =>
  countedAmong(steps, shown, instructionMode).filter(
    ({ id, block }) => !stepDone(block, views.get(id), instructionMode),
  )

export function nextStepAfter(
  steps: ReadonlyArray<Step>,
  left: ReadonlyArray<Step>,
  last: string | undefined,
): Step | undefined {
  const place = new Map(steps.map(({ id }, index) => [id, index]))
  const after = last === undefined ? -1 : (place.get(last) ?? -1)
  return left.find(({ id }) => (place.get(id) ?? -1) > after) ?? left[0]
}
