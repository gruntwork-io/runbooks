import { type BlockStatus, finishesSessionWith } from "@runbooks/blocks-core/status"
import type { BlockSummary, BlockView, DocumentBlock, DocumentView } from "./engine/protocol.ts"
import { bugInRunbooksError } from "./errors/bug.ts"

type Shown = BlockSummary | BlockView

export function statusOf(shown: Shown | undefined): BlockStatus | undefined {
  if (shown === undefined) return undefined
  switch (shown.class) {
    case "display":
      return undefined
    case "form":
    case "task":
    case "credential":
      return shown.status
    default: {
      const unhandled: never = shown
      throw bugInRunbooksError(`no status of ${JSON.stringify(unhandled)}`)
    }
  }
}

export const markedIn = (view: Shown | undefined, instructionMode: boolean): boolean =>
  instructionMode && view?.markedDone === true

export function framedBlocksIn(
  tree: DocumentView["tree"],
  blocks: DocumentView["blocks"],
  hidden: (index: number) => boolean = () => false,
): ReadonlyArray<DocumentBlock> {
  const found: Array<DocumentBlock> = []
  const visit = (node: DocumentView["tree"]) => {
    const index = node.type === "block" ? node["index"] : undefined
    if (typeof index === "number") {
      if (hidden(index)) return
      const block = blocks[index]
      if (block !== undefined) found.push(block)
      if (block?._tag === "Misconfigured" && block.class !== "display") return
    }
    node.children?.forEach(visit)
  }
  visit(tree)
  return found
}

export const stepsAmong = (blocks: ReadonlyArray<DocumentBlock>): ReadonlyArray<DocumentBlock> =>
  blocks.filter((block) => block.step)

type StepState = "done" | "cantRun" | "waiting" | "open"

export interface CountedStep {
  readonly index: number
  readonly block: DocumentBlock
  readonly state: StepState
}

export interface StepCount {
  readonly steps: ReadonlyArray<CountedStep>
  readonly total: number
  readonly done: number
  readonly cantRun: number
  readonly next: CountedStep | undefined
}

function stepDone(block: DocumentBlock, view: Shown | undefined, instructionMode: boolean) {
  if (markedIn(view, instructionMode)) return true
  const status = statusOf(view)
  if (status?._tag !== "Done") return false
  const finishes =
    block._tag === "Configured" && block.class === "task" && block.finishesSession === true
  return !finishes || finishesSessionWith(status.outcome)
}

export function countSteps(
  document: Pick<DocumentView, "tree" | "blocks">,
  views: ReadonlyMap<string, Shown>,
  hidden: (index: number) => boolean,
  instructionMode: boolean,
): StepCount {
  const ownForms = new Map(
    document.blocks.flatMap((block) => ("nestedIn" in block ? [[block.nestedIn, block]] : [])),
  )
  const stateOf = (block: DocumentBlock): StepState => {
    const form = ownForms.get(block.index)
    if (block._tag === "Misconfigured" || form?._tag === "Misconfigured") return "cantRun"
    const view = block.id === undefined ? undefined : views.get(block.id)
    if (stepDone(block, view, instructionMode)) return "done"
    const status = statusOf(view)
    const waits =
      !instructionMode &&
      status?._tag === "Blocked" &&
      !status.by.every((blocker) => "block" in blocker && blocker.block === form?.id)
    return waits ? "waiting" : "open"
  }
  const steps = stepsAmong(framedBlocksIn(document.tree, document.blocks))
    .filter(({ index }) => instructionMode || !hidden(index))
    .map((block): CountedStep => ({ index: block.index, block, state: stateOf(block) }))
  return {
    steps,
    total: steps.length,
    done: steps.filter(({ state }) => state === "done").length,
    cantRun: steps.filter(({ state }) => state === "cantRun").length,
    next: steps.find(({ state }) => state === "open"),
  }
}
