import { type BlockStatus, finishesSessionWith } from "@runbooks/blocks-core/status"
import type {
  BlockSummary,
  BlockView,
  DocumentBlock,
  DocumentView,
  ShownView,
} from "./engine/protocol.ts"
import { bugInRunbooksError } from "./errors/bug.ts"

type Shown = Pick<BlockSummary | BlockView, "class"> & {
  readonly status?: BlockStatus | undefined
  readonly markedDone?: boolean | undefined
  readonly checkingSavedLogin?: boolean | undefined
}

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
      const unhandled: never = shown.class
      throw bugInRunbooksError(`no status of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function stepNameOf(block: DocumentBlock, shown: ShownView | undefined): string {
  const title = shown?.title ?? block.title
  return title?.trim() ? title : (block.idAsWritten ?? block.id ?? "Untitled step")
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
  readonly failed: boolean
  readonly running: boolean
  /** A sign-in that counts as done while the login saved with the session is checked again. */
  readonly checking: boolean
}

export interface StepCount {
  readonly steps: ReadonlyArray<CountedStep>
  readonly total: number
  readonly done: number
  readonly cantRun: number
  readonly failed: number
  readonly running: number
  readonly next: CountedStep | undefined
}

type Views = ReadonlyMap<string, Shown>

/** A saved login that reads other sign-ins is checked only after theirs, and counts only while they do. */
function checking(view: Shown | undefined, views: Views): boolean {
  if (view?.checkingSavedLogin !== true) return false
  const status = statusOf(view)
  return (
    status?._tag !== "Blocked" ||
    status.by.every(
      (blocker) => blocker._tag === "WaitingFor" && checking(views.get(blocker.block), views),
    )
  )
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
  views: Views,
  hidden: (index: number) => boolean,
  instructionMode: boolean,
): StepCount {
  const ownForms = new Map(
    document.blocks.flatMap((block) => ("nestedIn" in block ? [[block.nestedIn, block]] : [])),
  )
  const viewOf = (block: DocumentBlock) =>
    block.id === undefined ? undefined : views.get(block.id)
  const stateOf = (block: DocumentBlock): StepState => {
    const form = ownForms.get(block.index)
    if (block._tag === "Misconfigured" || form?._tag === "Misconfigured") return "cantRun"
    const view = viewOf(block)
    if (checking(view, views) || stepDone(block, view, instructionMode)) return "done"
    const status = statusOf(view)
    const waits =
      !instructionMode &&
      status?._tag === "Blocked" &&
      !status.by.every(
        (blocker) =>
          ("block" in blocker && blocker.block === form?.id) ||
          (blocker._tag === "WaitingFor" && checking(views.get(blocker.block), views)),
      )
    return waits ? "waiting" : "open"
  }
  const counted = (block: DocumentBlock): CountedStep => {
    const state = stateOf(block)
    const status = state === "cantRun" ? undefined : statusOf(viewOf(block))
    const checks = state === "done" && checking(viewOf(block), views)
    return {
      index: block.index,
      block,
      state,
      failed:
        state !== "done" && status?._tag === "Failed" && status.error._tag !== "TaskCancelled",
      running: !checks && status?._tag === "Running",
      checking: checks,
    }
  }
  const steps = stepsAmong(framedBlocksIn(document.tree, document.blocks))
    .filter(({ index }) => instructionMode || !hidden(index))
    .map(counted)
  return {
    steps,
    total: steps.length,
    done: steps.filter(({ state }) => state === "done").length,
    cantRun: steps.filter(({ state }) => state === "cantRun").length,
    failed: steps.filter(({ failed }) => failed).length,
    running: steps.filter(({ running }) => running).length,
    next: steps.find(({ state }) => state === "open"),
  }
}
