/**
 * When a progress step counts as done: while its block is Done, and for a
 * task whose run finishes the session (`DocumentBlock.finishesSession`)
 * only after a clean success, so one that warned is not, as today's
 * Finish is not. The frame's step mark and Contents' count both read it.
 */
import type { BlockView, DocumentBlock } from "@runbooks/core/protocol"

export function stepDone(block: DocumentBlock, status: BlockView["status"] | undefined): boolean {
  if (status?._tag !== "Done") return false
  return (
    block._tag !== "Configured" || block.finishesSession !== true || status.outcome === "success"
  )
}
