import type {
  Approval,
  BlockSummary,
  BlockView,
  DocumentBlock,
  Instruction,
  LogPage,
  Page,
} from "@runbooks/core/protocol"

type Shown = BlockSummary | BlockView
type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

export function runNeedsInputOf(shown: Shown | undefined): boolean {
  if (shown === undefined) return false
  switch (shown.class) {
    case "form":
    case "task":
      return shown.runNeedsInput === true
    case "display":
    case "credential":
      return false
    default: {
      const unhandled: never = shown
      throw new Error(`The window has no runNeedsInput of ${JSON.stringify(unhandled)}.`)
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
      throw new Error(`The window has no log of ${JSON.stringify(unhandled)}.`)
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
      throw new Error(`The window has no instruction of ${JSON.stringify(unhandled)}.`)
    }
  }
}

export function approvalOf(view: BlockView | undefined): Approval | undefined {
  if (view === undefined) return undefined
  switch (view.class) {
    case "task":
    case "credential":
      return view.approval
    case "display":
    case "form":
      return undefined
    default: {
      const unhandled: never = view
      throw new Error(`The window has no approval of ${JSON.stringify(unhandled)}.`)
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
      throw new Error(`The window has no page of ${JSON.stringify(unhandled)}.`)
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
      throw new Error(`The window has no sections of ${JSON.stringify(unhandled)}.`)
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
      throw new Error(`The window has no view data of ${JSON.stringify(unhandled)}.`)
    }
  }
}
