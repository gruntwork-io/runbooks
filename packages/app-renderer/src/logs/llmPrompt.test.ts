import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockView } from "@runbooks/core/protocol"
import { llmPrompt } from "./llmPrompt.ts"

// The prompt behind a log's Copy prompt for LLM (llmPrompt.ts), as today's
// tests (web/src/components/mdx/_shared/lib/llmPrompt.test.ts) have it for a
// log the prompt holds: the rebuild has no log file to point at.

const RUNBOOK = "/work/runbooks/setup/runbook.mdx"
// A task's status, as its view (`BlockView`) has it: the window's tests import the protocol only.
const decodeStatus = Schema.decodeUnknownSync(BlockView.members[2].fields.status)
/** A block's status as the engine sends it; absent for none. */
const status = (shown: unknown) => (shown === undefined ? undefined : decodeStatus(shown))

const FAILED =
  "The step has failed. Analyze the failure and suggest steps for remediation to address the errors shown."
const PENDING = "Analyze the logs and point out any errors or warnings, with steps to address them."

describe("a log's prompt for an LLM", () => {
  it("holds the log in a code fence, naming the block and the runbook", () => {
    expect(
      llmPrompt({
        block: "clone_repo",
        runbook: RUNBOOK,
        status: status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "exit 128" } }),
        lines: ["Cloning into 'repo'...", "fatal: repository not found"],
        total: 2,
      }),
    ).toBe(
      `Here are the logs for step \`clone_repo\` of the Gruntwork Runbook ${RUNBOOK}:\n` +
        "\n" +
        "```\n" +
        "Cloning into 'repo'...\n" +
        "fatal: repository not found\n" +
        "```\n" +
        "\n" +
        FAILED,
    )
  })

  it.each([
    [{ _tag: "Failed", error: { _tag: "TaskFailed", message: "exit 1" } }, FAILED],
    [
      { _tag: "Done", outcome: "warning" },
      "The step finished with warnings. Explain the warnings and suggest steps to address them.",
    ],
    [
      { _tag: "Done", outcome: "success" },
      "The step succeeded. Summarize what it did and point out anything in the logs that needs attention.",
    ],
    [
      { _tag: "Running" },
      "The step is still running. Summarize its progress so far and point out any errors or warnings in the logs.",
    ],
    // No final status: today's pending.
    [{ _tag: "Failed", error: { _tag: "TaskCancelled" } }, PENDING],
    [{ _tag: "Idle" }, PENDING],
    [{ _tag: "NeedsInput", fields: ["region"] }, PENDING],
    [{ _tag: "Misconfigured" }, PENDING],
    [undefined, PENDING],
  ])("asks what a block with status %o asks", (shown, instruction) => {
    const prompt = llmPrompt({
      block: "deploy",
      runbook: RUNBOOK,
      status: status(shown),
      lines: ["done"],
      total: 1,
    })
    expect(prompt.endsWith(`\`\`\`\n\n${instruction}`)).toBe(true)
  })

  it("holds only the last 200 lines, and says so", () => {
    const lines = Array.from({ length: 250 }, (_, n) => `line ${n + 1}`)
    const prompt = llmPrompt({
      block: "deploy",
      runbook: RUNBOOK,
      status: undefined,
      lines,
      total: 250,
    })
    expect(prompt).toContain(":\n\n(Only the last 200 of 250 lines are shown.)\n\n```\nline 51\n")
    expect(prompt).not.toMatch(/^line 50$/m)
    expect(prompt).toContain("\nline 250\n```\n")
  })

  it("counts the lines the run wrote, when the session kept fewer", () => {
    // The session dropped the first 10,000 of 10,150.
    const lines = Array.from({ length: 150 }, (_, n) => `line ${n + 10_001}`)
    const prompt = llmPrompt({
      block: "deploy",
      runbook: RUNBOOK,
      status: undefined,
      lines,
      total: 10_150,
    })
    expect(prompt).toContain(
      ":\n\n(Only the last 150 of 10150 lines are shown.)\n\n```\nline 10001\n",
    )
  })

  it("says nothing of a cut when every line fits", () => {
    const lines = Array.from({ length: 200 }, (_, n) => `line ${n + 1}`)
    const prompt = llmPrompt({
      block: "deploy",
      runbook: RUNBOOK,
      status: undefined,
      lines,
      total: 200,
    })
    expect(prompt).not.toContain("Only the last")
    expect(prompt).toContain("```\nline 1\n")
  })

  it("fences a log with runs of backticks with a longer fence", () => {
    const prompt = llmPrompt({
      block: "deploy",
      runbook: RUNBOOK,
      status: undefined,
      lines: ["before", "````", "inside", "````", "after"],
      total: 5,
    })
    expect(prompt).toContain("\n\n`````\nbefore\n````\ninside\n````\nafter\n`````\n\n")
  })
})
