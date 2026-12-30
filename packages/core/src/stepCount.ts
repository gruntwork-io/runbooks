import { type BlockClass, ifClass } from "@runbooks/blocks-core/contract"
import { type BlockStatus, finishesSessionWith } from "@runbooks/blocks-core/status"
import type {
  BlockSummary,
  BlockView,
  DocumentBlock,
  DocumentView,
  FieldView,
  ShownView,
} from "./engine/protocol.ts"
import { drawsChildrenWithErrors } from "./engine/byClass.ts"
import { bugInRunbooksError } from "./errors/bug.ts"

type Shown = Pick<BlockSummary | BlockView, "class"> & {
  readonly status?: BlockStatus | undefined
  readonly markedDone?: boolean | undefined
  readonly checkingSavedLogin?: boolean | undefined
  readonly byItself?: boolean | undefined
  readonly fields?: ReadonlyArray<FieldView> | undefined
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
      if (block?._tag === "Misconfigured" && !drawsChildrenWithErrors(block.class)) return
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

/** A saved login that reads other sign-ins is checked only after theirs, and only while they are. */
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

const partsOf = (field: FieldView) =>
  (field.parts ?? []).flatMap(({ key = [], value }) =>
    [...key, ...value].flatMap((piece) => (piece._tag === "Part" ? [piece.state] : [])),
  )

function waitsOnlyForCheck(field: FieldView, views: Views): boolean {
  const blocks = new Set(
    partsOf(field).flatMap((state) => (state._tag === "Waiting" ? [state.block] : [])),
  )
  // A wait that no part shows is said in `unresolved` alone.
  return (
    field.error === undefined &&
    blocks.size > 0 &&
    field.unresolved.length <= blocks.size &&
    Array.from(blocks).every((block) => checking(views.get(block), views))
  )
}

/** Whether the check is all that keeps the form from being read. */
function formWaitsOnlyForCheck(form: Shown | undefined, views: Views): boolean {
  const fields = form?.fields ?? []
  const late = fields.filter((field) => waitsOnlyForCheck(field, views))
  return (
    late.length > 0 &&
    fields.every(
      (field) =>
        late.includes(field) ||
        (field.error === undefined &&
          field.unresolved.length === 0 &&
          !partsOf(field).some(({ _tag }) => _tag === "Rendering")),
    )
  )
}

function stepDone(block: DocumentBlock, view: Shown | undefined) {
  if (view?.byItself === true) return true
  const status = statusOf(view)
  if (status?._tag !== "Done") return false
  const finishes = block._tag === "Configured" && ifClass(block, "task")?.finishesSession === true
  return !finishes || finishesSessionWith(status.outcome)
}

/** A form's view doesn't say whether it was submitted, so done or open isn't known. */
function saysIfDone(kind: BlockClass): boolean {
  switch (kind) {
    case "form":
      return false
    case "display":
    case "task":
    case "credential":
      return true
  }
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
    if (block._tag === "Misconfigured") return "cantRun"
    const view = viewOf(block)
    if (markedIn(view, instructionMode)) return "done"
    if (form?._tag === "Misconfigured") return "cantRun"
    if (!instructionMode && (checking(view, views) || stepDone(block, view))) return "done"
    const status = statusOf(view)
    const waits =
      !instructionMode &&
      status?._tag === "Blocked" &&
      !status.by.every(
        (blocker) =>
          ("block" in blocker && blocker.block === form?.id) ||
          (blocker._tag === "WaitingFor" &&
            (checking(views.get(blocker.block), views) ||
              (saysIfDone(block.class) &&
                blocker.capability === "values" &&
                formWaitsOnlyForCheck(views.get(blocker.block), views)))) ||
          (blocker._tag === "EmptyInput" &&
            blocker.block === block.id &&
            view?.fields?.some(
              (field) => field.name === blocker.input && waitsOnlyForCheck(field, views),
            ) === true),
      )
    return waits ? "waiting" : "open"
  }
  const counted = (block: DocumentBlock): CountedStep => {
    const state = stateOf(block)
    const status = state === "cantRun" ? undefined : statusOf(viewOf(block))
    const checks = checking(viewOf(block), views)
    return {
      index: block.index,
      block,
      state,
      failed:
        !instructionMode &&
        state !== "done" &&
        status?._tag === "Failed" &&
        status.error._tag !== "TaskCancelled",
      running: !checks && viewOf(block)?.byItself !== true && status?._tag === "Running",
      checking: !instructionMode && state === "done" && checks,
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
