import { ifClass } from "@runbooks/blocks-core/contract"
import { BlockStatus } from "@runbooks/blocks-core/status"
import type { BlockNode, ConfiguredNode } from "../../document/document.ts"
import { blockName } from "../../document/graph.ts"
import {
  conditionHolds,
  type ConditionReads,
  describeHidden,
} from "../../document/showCondition.ts"
import { isWaiting } from "../linked.ts"
import type { Slot } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { FormReads } from "./forms.ts"
import type { OutputReads } from "./outputs.ts"

interface ConditionReadsHost
  extends
    Pick<ReadsHost, "runbook" | "runAt">,
    Pick<FormReads, "readFormAt">,
    Pick<OutputReads, "outputsAsRead"> {}

export interface ConditionsRead {
  readonly runStatusOf: (slot: Slot) => BlockStatus | undefined
  readonly mayHide: (node: BlockNode) => boolean
  readonly conditionOf: (node: BlockNode) => ConfiguredNode["showWhen"]
  readonly conditionMetAt: (index: number) => boolean
  readonly hiddenAt: (index: number) => boolean
  readonly hiddenByAt: (index: number) => string | undefined
}

export const makeConditionsRead = (host: ConditionReadsHost): ConditionsRead => {
  const { runbook, runAt, readFormAt, outputsAsRead } = host

  const mayHide = (node: BlockNode): boolean =>
    conditionOf(node) !== undefined || runbook().enclosing.has(node.index)

  const conditionOf = (node: BlockNode) =>
    node._tag === "Misconfigured" ? undefined : node.showWhen

  const conditionReads: ConditionReads = {
    status: ({ block }) => {
      const target = runbook().slotAt.get(runbook().blockIndices.get(block) ?? -1)
      return target === undefined ? undefined : runStatusOf(target)
    },
    output: ({ block, key }) => {
      const target = runbook().slotAt.get(runbook().blockIndices.get(block) ?? -1)
      if (target === undefined) return undefined
      const value = outputsAsRead(target, readFormAt)?.get(key)
      return value === "rendering" || isWaiting(value) ? undefined : value?.value
    },
  }

  const conditionMetAt = (index: number): boolean => {
    const node = runbook().document.blocks[index]
    const condition = node === undefined ? undefined : conditionOf(node)
    return condition === undefined || conditionHolds(condition, conditionReads)
  }

  const runsTaskAt = (index: number): boolean => {
    const slot = runbook().slotAt.get(index)
    if (slot === undefined || ifClass(slot.node, "task") === undefined) return false
    return runStatusOf(slot)?._tag === "Running"
  }

  const showsByOwn = (index: number): boolean => runsTaskAt(index) || conditionMetAt(index)

  const hiddenAt = (index: number): boolean =>
    !showsByOwn(index) || (runbook().enclosing.get(index) ?? []).some((outer) => !showsByOwn(outer))

  const hiddenByAt = (index: number): string | undefined => {
    const outer = (runbook().enclosing.get(index) ?? []).find((each) => !showsByOwn(each))
    const node = runbook().document.blocks[outer ?? index]
    const condition = node === undefined ? undefined : conditionOf(node)
    return node === undefined || condition === undefined
      ? undefined
      : describeHidden(condition, conditionReads, outer === undefined ? undefined : blockName(node))
  }

  const runStatusOf = (slot: Slot): BlockStatus | undefined => {
    const run = runAt(slot.index)
    switch (run?.state._tag) {
      case "Running":
        return { _tag: "Running" }
      case "Done": {
        const { outcome, exitCode, optional } = run.state
        return {
          _tag: "Done",
          outcome,
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(optional && { optional }),
        }
      }
      case "Failed":
        return { _tag: "Failed", error: run.state.error }
      case undefined:
        return undefined
    }
  }

  return { runStatusOf, mayHide, conditionOf, conditionMetAt, hiddenAt, hiddenByAt }
}
