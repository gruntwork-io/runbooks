/**
 * When a progress step counts as done: while its block is Done, and for a
 * task whose run finishes the session (`DocumentBlock.finishesSession`)
 * only after a clean success, so one that warned is not, as today's
 * Finish is not. The frame's step mark and Contents' count both read it.
 */
import type { DocumentBlock } from "@runbooks/core/protocol"
import type { BlockStatus } from "@runbooks/core/protocol"

export function stepDone(block: DocumentBlock, status: BlockStatus | undefined): boolean {
  if (status?._tag !== "Done") return false
  const finishes =
    block._tag === "Configured" && block.class === "task" && block.finishesSession === true
  return !finishes || status.outcome === "success"
}
