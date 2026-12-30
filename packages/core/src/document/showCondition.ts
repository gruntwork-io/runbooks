import type { RunEnding, ShowCondition } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { said } from "../domain/boilerplate/said.ts"
import {
  isSensitiveOutput,
  MASK,
  maskOutput,
  type OutputValue,
} from "../domain/exec/outputValues.ts"
import type { TreeNode } from "./tree.ts"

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

export interface ConditionReads {
  readonly status: (
    condition: Extract<ShowCondition, { _tag: "Result" }>,
  ) => BlockStatus | undefined
  readonly output: (
    condition: Extract<ShowCondition, { _tag: "Output" }>,
  ) => OutputValue | undefined
}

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

interface ConditionedDocument {
  readonly tree: TreeNode
  readonly blocks: ReadonlyArray<{ readonly index: number; readonly showWhen?: ShowCondition }>
}

export function enclosingConditions(
  document: ConditionedDocument,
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

const either = (values: ReadonlyArray<string>, quote: boolean): string => {
  const words = quote ? values.map((value) => JSON.stringify(value)) : [...values]
  const last = words.pop() ?? ""
  return words.length === 0 ? last : `${words.join(", ")} or ${last}`
}

export function describeShowCondition(
  condition: ShowCondition,
  nameOf: (block: string) => string = (block) => block,
): string {
  switch (condition._tag) {
    case "Result":
      return `${nameOf(condition.block)} ${either(
        condition.endings.map((ending) => VERBS[ending]),
        false,
      )}`
    case "Output":
      return `${condition.block}.${condition.key} is ${condition.negate ? "not " : ""}${either(condition.values, true)}`
  }
}

function conditionNow(condition: ShowCondition, reads: ConditionReads): string {
  switch (condition._tag) {
    case "Result": {
      const status = reads.status(condition)
      const ending = endingOf(status)
      if (ending !== undefined) return `${condition.block} ended in ${ending}`
      if (status?._tag === "Running") return `${condition.block} is running`
      return status?._tag === "Failed"
        ? `${condition.block}'s run was stopped`
        : `${condition.block} has not run`
    }
    case "Output": {
      const value = reads.output(condition)
      if (value === undefined) return `${condition.block} has not output ${condition.key}`
      return `it is ${isSensitiveOutput(value) ? MASK : JSON.stringify(said(value))}`
    }
  }
}

export const describeHidden = (
  condition: ShowCondition,
  reads: ConditionReads,
  inside?: string,
): string =>
  `It ${inside === undefined ? "" : `is inside ${inside}, which `}shows only when ${describeShowCondition(condition)}, and ${conditionNow(condition, reads)}.`
