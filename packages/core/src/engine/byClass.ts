import type { BlockClass } from "@runbooks/blocks-core/contract"
import type { Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import type { CredentialState } from "../credential/lifecycle.ts"
import { bugInRunbooksError } from "../errors/bug.ts"
import type {
  Approval,
  BlockSummary,
  BlockView,
  CanRun,
  DocumentBlock,
  FieldView,
  Instruction,
  LogPage,
  OutputView,
  Page,
} from "./protocol.ts"

type Shown = BlockSummary | BlockView
type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

export function canRunOf(shown: Shown | undefined): CanRun | undefined {
  if (shown === undefined) return undefined
  switch (shown.class) {
    case "form":
    case "task":
      return shown.canRun
    case "display":
    case "credential":
      return undefined
    default: {
      const unhandled: never = shown
      throw bugInRunbooksError(`no canRun of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function waitingLineOf(view: BlockView): ReadonlyArray<Blocker> {
  switch (view.class) {
    case "task": {
      const by = blockersOfCanRun(view.canRun)
      const ran = view.status._tag === "Done" || view.status._tag === "Failed"
      return ran && by.length > 0 ? (view.waitsForSubmit ?? []) : by
    }
    case "form":
      return view.canRun === undefined
        ? blockersOfStatus(view.status)
        : blockersOfCanRun(view.canRun)
    case "credential":
      return blockersOfStatus(view.status)
    case "display":
      return []
    default: {
      const unhandled: never = view
      throw bugInRunbooksError(`no waiting line of ${JSON.stringify(unhandled)}`)
    }
  }
}

const blockersOfStatus = (status: BlockStatus): ReadonlyArray<Blocker> =>
  status._tag === "Blocked" ? status.by : []

function blockersOfCanRun(canRun: CanRun): ReadonlyArray<Blocker> {
  switch (canRun._tag) {
    case "Blocked":
      return canRun.by
    case "Starting":
      return canRun.by ?? []
    case "Ready":
    case "NeedsInput":
    case "Running":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
      return []
    default: {
      const unhandled: never = canRun
      throw bugInRunbooksError(`no blockers of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function logOf(view: BlockView | undefined): LogPage | undefined {
  if (view === undefined) return undefined
  switch (view.class) {
    case "task":
      return view.log
    case "display":
    case "form":
    case "credential":
      return undefined
    default: {
      const unhandled: never = view
      throw bugInRunbooksError(`no log of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function instructionOf(view: BlockView | undefined): Instruction | undefined {
  if (view === undefined) return undefined
  switch (view.class) {
    case "task":
    case "credential":
      return view.instruction
    case "display":
    case "form":
      return undefined
    default: {
      const unhandled: never = view
      throw bugInRunbooksError(`no instruction of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function approvalOf(view: BlockView | undefined): Approval | undefined {
  if (view === undefined) return undefined
  switch (view.class) {
    case "form":
    case "task":
    case "credential":
      return view.approval
    case "display":
      return undefined
    default: {
      const unhandled: never = view
      throw bugInRunbooksError(`no approval of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function pageOf(block: DocumentBlock): Page | undefined {
  switch (block.class) {
    case "display":
      return block.page
    case "form":
    case "task":
    case "credential":
      return undefined
    default: {
      const unhandled: never = block
      throw bugInRunbooksError(`no page of ${JSON.stringify(unhandled)}`)
    }
  }
}

/** Whether a heading inside the block is the runbook's own, not a part of a step. */
export function holdsSections(block: DocumentBlock): boolean {
  switch (block.class) {
    case "display":
      return true
    case "form":
    case "task":
    case "credential":
      return false
    default: {
      const unhandled: never = block
      throw bugInRunbooksError(`no sections of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function viewDataDoesOf(block: Configured): string | undefined {
  switch (block.class) {
    case "display":
    case "form":
    case "task":
      return block.viewDataDoes
    case "credential":
      return undefined
    default: {
      const unhandled: never = block
      throw bugInRunbooksError(`no view data of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function credentialOf(view: BlockView | undefined): CredentialState | undefined {
  if (view === undefined) return undefined
  switch (view.class) {
    case "credential":
      return view.credential
    case "display":
    case "form":
    case "task":
      return undefined
    default: {
      const unhandled: never = view
      throw bugInRunbooksError(`no credential of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function outputsOf(view: BlockView | undefined): Readonly<Record<string, OutputView>> {
  if (view === undefined) return {}
  switch (view.class) {
    case "form":
    case "task":
    case "credential":
      return view.outputs
    case "display":
      return {}
    default: {
      const unhandled: never = view
      throw bugInRunbooksError(`no outputs of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function fieldsOf(view: BlockView | undefined): ReadonlyArray<FieldView> {
  if (view === undefined) return []
  switch (view.class) {
    case "form":
    case "task":
      return view.fields ?? []
    case "display":
    case "credential":
      return []
    default: {
      const unhandled: never = view
      throw bugInRunbooksError(`no fields of ${JSON.stringify(unhandled)}`)
    }
  }
}

export function drawsChildrenWithErrors(kind: BlockClass): boolean {
  switch (kind) {
    case "display":
      return true
    case "form":
    case "task":
    case "credential":
      return false
    default: {
      const unhandled: never = kind
      throw bugInRunbooksError(`no drawing of a ${String(unhandled)} block with errors`)
    }
  }
}
