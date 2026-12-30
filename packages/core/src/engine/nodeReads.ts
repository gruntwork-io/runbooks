import { type BlockId, ifClass, nestedMarkdownKey } from "@runbooks/blocks-core/contract"
import { type AnyBlock, cosmeticPropsOf, markdownPropsOf } from "@runbooks/blocks-core/registry"
import { Order, Predicate, Result, Schema } from "effect"
import type { BlockNode } from "../document/document.ts"
import { isJsonObject } from "../document/fill.ts"
import { isShownShared } from "../document/parse.ts"
import { tickedTree } from "../document/ticks.ts"
import type { TreeNode } from "../document/tree.ts"
import type { MarkdownTrees } from "./protocol.ts"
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

export const sentProps = (block: AnyBlock, props: unknown) =>
  Result.flatMap(Schema.encodeUnknownResult(block.props)(props), (encoded) =>
    Schema.decodeUnknownResult(Schema.Json)(encoded),
  )

export type EncodedProps = { readonly [name: string]: Schema.Json }

export const propsIn = (props: Schema.Json): EncodedProps =>
  isJsonObject(props) ? Object.fromEntries(Object.entries(props)) : {}

export const pickedProps = (props: Schema.Json, names: ReadonlyArray<string>): EncodedProps =>
  Object.fromEntries(Object.entries(propsIn(props)).filter(([name]) => names.includes(name)))

export const ownerOf = (node: {
  readonly id?: BlockId
  readonly tag: string
  readonly index: number
}): string => node.id ?? `${node.tag}@${node.index}`

export function markdownOf(
  owner: string,
  block: AnyBlock,
  props: Schema.Json | undefined,
  decoded: unknown,
  tree: (text: string) => TreeNode | undefined,
): MarkdownTrees | undefined {
  if (!Predicate.isObjectOrArray(props)) return undefined
  const entries = new Map(Object.entries(props))
  const trees = markdownPropsOf(block).flatMap((name) => {
    const text = entries.get(name)
    const made = typeof text === "string" ? tree(text) : undefined
    return made === undefined ? [] : [[name, made] as const]
  })
  const all = [...trees, ...nestedMarkdownOf(block, decoded, tree)]
  return all.length === 0
    ? undefined
    : Object.fromEntries(
        all.map(([name, made]) => [name, tickedTree(made, { block: owner, prop: name })]),
      )
}

function nestedMarkdownOf(
  block: AnyBlock,
  decoded: unknown,
  tree: (text: string) => TreeNode | undefined,
): ReadonlyArray<readonly [string, TreeNode]> {
  switch (block.class) {
    case "form":
    case "task":
      break
    case "display":
    case "credential":
      return []
  }
  const nested = block.shown?.nestedMarkdown
  if (nested === undefined || !Predicate.isObjectOrArray(decoded)) return []
  const values = new Map(Object.entries(decoded))
  return Object.entries(nested).flatMap(([prop, textsOf]) => {
    const value = values.get(prop)
    if (textsOf === undefined || value === undefined || value === null) return []
    return Object.entries(textsOf(value)).flatMap(([key, text]) => {
      const made = tree(text)
      return made === undefined
        ? []
        : [[nestedMarkdownKey<Readonly<Record<string, unknown>>>(prop, key), made] as const]
    })
  })
}

const tickedAt = (tree: TreeNode | undefined, block: string, prop: string): TreeNode | undefined =>
  tree === undefined ? undefined : tickedTree(tree, { block, prop })

function drawsOwnDescription(kind: BlockNode["class"]): boolean {
  switch (kind) {
    case "display":
      return true
    case "form":
    case "task":
    case "credential":
      return false
  }
}

export const descriptionTreeOf = (
  node: BlockNode,
  description: string | undefined,
  tree: (description: string) => TreeNode | undefined,
): TreeNode | undefined =>
  description === undefined || (node._tag === "Configured" && drawsOwnDescription(node.class))
    ? undefined
    : tickedAt(tree(description), ownerOf(node), "description")
