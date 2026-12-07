/**
 * Show conditions (the block contract's `ShowCondition`), as the engine
 * and the test CLI read them: whether one holds now, which blocks each
 * block is written inside, and the sentence a window and the test CLI say
 * it in.
 */
import type { RunEnding, ShowCondition } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { maskOutput, type OutputValue } from "../domain/exec/outputValues.ts"
import type { RunbookDocument } from "./document.ts"
import type { TreeNode } from "./tree.ts"

/**
 * How a task's latest run ended, as a `Result` condition reads it: Done
 * with success or a warning, or Failed, a time limit included. Undefined
 * while it has not run or is running, and after a run that was stopped.
 */
export function endingOf(status: BlockStatus | undefined): RunEnding | undefined {
  switch (status?._tag) {
    case "Done":
      return status.outcome === "success" ? "success" : "warn"
    case "Failed":
      return status.error._tag === "TaskCancelled" ? undefined : "fail"
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Running":
    case "Misconfigured":
    case undefined:
      return undefined
  }
}

/** What a condition reads of the block it names, now. */
export interface ConditionReads {
  /** The status of the block, if it has one. */
  readonly status: (
    condition: Extract<ShowCondition, { _tag: "Result" }>,
  ) => BlockStatus | undefined
  /** The output's value, a sensitive one redacted, or undefined while the block has not published it. */
  readonly output: (
    condition: Extract<ShowCondition, { _tag: "Output" }>,
  ) => OutputValue | undefined
}

/**
 * Whether `condition` holds now. An output compares as text, exactly, and
 * a sensitive one as `<redacted>` (`maskOutput`), as Filling compares it,
 * so nothing secret decides what shows.
 */
export function conditionHolds(condition: ShowCondition, reads: ConditionReads): boolean {
  switch (condition._tag) {
    case "Result": {
      const ending = endingOf(reads.status(condition))
      return ending !== undefined && condition.endings.includes(ending)
    }
    case "Output": {
      const value = reads.output(condition)
      if (value === undefined) return condition.whenUnknown === "show"
      return condition.values.includes(maskOutput(value)) !== condition.negate
    }
  }
}

/**
 * For each block written inside blocks that have a show condition, those
 * blocks' places, outermost first. A block that is in none is not in it.
 */
export function enclosingConditions(
  document: RunbookDocument,
): ReadonlyMap<number, ReadonlyArray<number>> {
  const conditioned = new Set(
    document.blocks.flatMap((node) => (node.showWhen === undefined ? [] : [node.index])),
  )
  const enclosing = new Map<number, ReadonlyArray<number>>()
  const walk = (node: TreeNode, around: ReadonlyArray<number>): void => {
    let inside = around
    const index = node["index"]
    if (node.type === "block" && typeof index === "number") {
      if (around.length > 0) enclosing.set(index, around)
      if (conditioned.has(index)) inside = [...around, index]
    }
    for (const child of node.children ?? []) walk(child, inside)
  }
  if (conditioned.size > 0) walk(document.tree, [])
  return enclosing
}

const VERBS: Record<RunEnding, string> = {
  success: "succeeds",
  warn: "ends with a warning",
  fail: "fails",
}

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
const either = (values: ReadonlyArray<string>, quote: boolean): string => {
  const words = quote ? values.map((value) => JSON.stringify(value)) : [...values]
  const last = words.pop() ?? ""
  return words.length === 0 ? last : `${words.join(", ")} or ${last}`
}

/**
 * The condition as words, after "Only when": `git_auth.GIT_PROVIDER is
 * "gitlab"`, `git_auth.GIT_PROVIDER is not "github"`, `check_plan fails`,
 * `check_plan succeeds or ends with a warning`.
 */
export function describeShowCondition(condition: ShowCondition): string {
  switch (condition._tag) {
    case "Result":
      return `${condition.block} ${either(
        condition.endings.map((ending) => VERBS[ending]),
        false,
      )}`
    case "Output":
      return `${condition.block}.${condition.key} is ${condition.negate ? "not " : ""}${either(condition.values, true)}`
  }
}
