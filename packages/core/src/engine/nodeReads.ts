import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import { Predicate } from "effect"
import type { BlockNode } from "../document/document.ts"
import type { Slot, TaskOf } from "./session.ts"

export const configuredAs = <C extends BlockNode["class"]>(node: BlockNode, only: C) =>
  node._tag === "Configured" ? ifClass(node, only) : undefined

export const inheritsFields = (node: BlockNode): boolean =>
  configuredAs(node, "task")?.block.inheritsFields === true

export const repositoryPathOf = (block: TaskOf<AnyBlock>): string | undefined => {
  const named: unknown = block.repository?.path
  return Predicate.isString(named) ? named : undefined
}

export const lookupOrder = <A>(
  node: BlockNode,
  own: A,
  named: ReadonlyArray<A>,
): ReadonlyArray<A> => (inheritsFields(node) ? [own, ...named] : [...named, own])

export function inputsReadBy(
  node: BlockNode,
  indices: ReadonlyMap<BlockId, number>,
): Slot["reads"] {
  return Array.from(new Set(node.shared.inputsId)).flatMap((id) => {
    const index = indices.get(id)
    return index === undefined ? [] : [{ index, id }]
  })
}
