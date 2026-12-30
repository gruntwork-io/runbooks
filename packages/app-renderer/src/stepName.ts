import {
  type DocumentBlock,
  type DocumentView,
  markedOneLineWithin,
  type ShownView,
  stepNameOf,
} from "@runbooks/core/protocol"
import { useDocument, useShownViews } from "./following.ts"

export type NameOf = (id: string) => string

export interface Named {
  readonly document?: DocumentView | undefined
  readonly shown?: ReadonlyMap<number, ShownView> | undefined
}

const MAX_HEARD = 80

export function stepIn(blocks: DocumentView["blocks"], id: string): DocumentBlock | undefined {
  const found = blocks.find((block) => block.id === id)
  return found !== undefined && "nestedIn" in found ? blocks[found.nestedIn] : found
}

export function sameStep(blocks: DocumentView["blocks"], one: string, other: string): boolean {
  const step = stepIn(blocks, one)
  return step !== undefined && step === stepIn(blocks, other)
}

export const stepNamesIn =
  ({ document, shown }: Named): NameOf =>
  (id) => {
    const step = stepIn(document?.blocks ?? [], id)
    return step === undefined ? id : stepNameOf(step, shown?.get(step.index))
  }

export const useStepNames = (): NameOf =>
  stepNamesIn({ document: useDocument(), shown: useShownViews() })

export const heardName = (name: string): string => markedOneLineWithin(name, MAX_HEARD)
