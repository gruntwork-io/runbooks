/**
 * What a block's summary, view or place in the document holds by its class.
 * Each is a union on its class that holds only that class's keys
 * (`BlockSummary`, `BlockView`, `DocumentBlock`): a display block has no
 * lifecycle, so no status; only a task runs, so only a task has a log; an
 * agent's request waits on a task's run or a credential block's action;
 * only a display block may be a page; and a credential block reads no
 * view data.
 *
 * Each switch names every class, so a new one fails the build here.
 */
import type {
  Approval,
  BlockStatus,
  BlockSummary,
  BlockView,
  DocumentBlock,
  Instruction,
  LogPage,
  Page,
} from "@runbooks/core/protocol"

type Shown = BlockSummary | BlockView
type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

/**
 * The status of the block `shown` is of. None for a display block, which
 * has no lifecycle, and none before the window has its view.
 */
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
      throw new Error(`The window has no status of ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * Whether only the block's own fields hold its run, or a form's submit
 * (`runNeedsInput`): a form's or a task's, as no other class has fields
 * of its own.
 */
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

/** The page of the latest run's log the window holds: a task's, as only a task runs. */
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

/**
 * What instruction mode shows in place of running the block: a task's or
 * a credential block's instruction, once the engine built it. A display
 * block and a form run nothing.
 */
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

/**
 * What an agent asked of the block that waits for the person to approve it:
 * a task's run, or a credential block's action. A display block and a form
 * start nothing on the machine, so neither has one.
 */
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

/** The page `block` starts, as its props name one: only a display block may, misconfigured or not. */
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

/**
 * What a read of a block's view data may do, in the trust prompt's words:
 * a display, form or task block's that declares view data. A credential
 * block reads none.
 */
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
