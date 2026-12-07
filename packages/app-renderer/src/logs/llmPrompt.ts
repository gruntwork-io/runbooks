/**
 * The text behind a log's Copy prompt for LLM, as today's
 * (web/src/components/mdx/_shared/lib/llmPrompt.ts): a prompt to paste into
 * an assistant that names the block and the runbook file the log comes
 * from, holds the log's last lines, and asks what the block's status asks.
 */
import type { BlockStatus } from "@runbooks/core/protocol"

/** How many of the log's last lines the prompt holds: errors are usually near the end. */
const INLINE_LINES = 200

/** Today's instructions, by today's statuses. */
const INSTRUCTIONS = {
  fail: "The step has failed. Analyze the failure and suggest steps for remediation to address the errors shown.",
  warn: "The step finished with warnings. Explain the warnings and suggest steps to address them.",
  success:
    "The step succeeded. Summarize what it did and point out anything in the logs that needs attention.",
  running:
    "The step is still running. Summarize its progress so far and point out any errors or warnings in the logs.",
  // No final status, as a cancelled run's log, or one the block has since reset past.
  pending: "Analyze the logs and point out any errors or warnings, with steps to address them.",
} as const

/** What the prompt asks of a block with `status`. */
function instructionFor(status: BlockStatus | undefined): string {
  switch (status?._tag) {
    case "Failed":
      return status.error._tag === "TaskCancelled" ? INSTRUCTIONS.pending : INSTRUCTIONS.fail
    case "Done":
      return status.outcome === "warning" ? INSTRUCTIONS.warn : INSTRUCTIONS.success
    case "Running":
      return INSTRUCTIONS.running
    case undefined:
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return INSTRUCTIONS.pending
  }
}

/** A Markdown code fence longer than any run of backticks in `text`, and three at least. */
function fenceFor(text: string): string {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  return "`".repeat(Math.max(3, longest + 1))
}

/**
 * The prompt for the log of `block`, in `runbook`, whose lines are `lines`
 * as plain text: the last the run wrote, of `total`.
 */
export function llmPrompt({
  block,
  runbook,
  status,
  lines,
  total,
}: {
  readonly block: string
  /** The runbook file. */
  readonly runbook: string
  readonly status: BlockStatus | undefined
  readonly lines: ReadonlyArray<string>
  /** How many lines the run wrote, which the session may not all keep (`LogPage.total`). */
  readonly total: number
}): string {
  const last = lines.slice(-INLINE_LINES)
  const kept = last.join("\n")
  const note =
    total > last.length ? `(Only the last ${last.length} of ${total} lines are shown.)\n\n` : ""
  const fence = fenceFor(kept)
  return `Here are the logs for step \`${block}\` of the Gruntwork Runbook ${runbook}:\n\n${note}${fence}\n${kept}\n${fence}\n\n${instructionFor(status)}`
}
