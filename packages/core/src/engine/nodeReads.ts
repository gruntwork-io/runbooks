import { type BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { type AnyBlock, cosmeticPropsOf } from "@runbooks/blocks-core/registry"
import { Order, Predicate, Result, Schema } from "effect"
import type { BlockNode } from "../document/document.ts"
import { isShownShared } from "../document/parse.ts"
import type { Slot, TaskOf } from "./session.ts"

export const configuredAs = <C extends BlockNode["class"]>(node: BlockNode, only: C) =>
  node._tag === "Configured" ? ifClass(node, only) : undefined

export const inheritsFields = (node: BlockNode): boolean =>
  configuredAs(node, "task")?.block.inheritsFields === true

export const repositoryPathOf = (block: TaskOf<AnyBlock>): string | undefined => {
  const named: unknown = block.repository?.path
  return Predicate.isString(named) ? named : undefined
}

export function keepKeyOf(node: BlockNode): string | undefined {
  if (node._tag === "Misconfigured") return undefined
  const { block } = node
  const cosmetic = new Set(cosmeticPropsOf(block))
  const shared = Object.entries(node.shared)
    // `suggestFrom` decides what prefilled fields start with, compared apart, and lists.
    .filter(([prop]) => !isShownShared(prop) && prop !== "suggestFrom")
    .sort(Order.mapInput(Order.String, ([prop]) => prop))
  const encoded = Result.flatMap(Schema.encodeUnknownResult(block.props)(node.props), (props) =>
    Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Json))(props),
  )
  if (Result.isFailure(encoded)) return undefined
  const own = Object.entries(encoded.success).filter(([prop]) => !cosmetic.has(prop))
  return JSON.stringify([block.name, own, shared])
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
