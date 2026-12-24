import { Option, Predicate, Schema } from "effect"
import type { Document, LineCounter } from "yaml"
import { BlockId } from "@runbooks/blocks-core/contract"
import { type Registry, repositoryOutputOf } from "@runbooks/blocks-core/registry"
import { credentialPropOf, takes, type TargetList, type TaskProp } from "./blockProps.ts"
import type { Span } from "./configError.ts"
import type { NodePlace, ReadableProps } from "./document.ts"
import type { GraphBlock } from "./graph.ts"
import type { PropValue } from "./mdx.ts"
import { outputsRead } from "./templateReferences.ts"

export interface Written {
  readonly value: PropValue
  readonly span: Span
}

export type Where = { readonly tag: string; readonly id?: string }

/** A prop written by an older name. */
export interface OlderProp {
  readonly prop: TaskProp
  readonly at: Written
}

/** What the reading made of a written prop. */
export type PropUse =
  | { readonly _tag: "Own" }
  | { readonly _tag: "Shared"; readonly own: boolean }
  | { readonly _tag: "BothNames"; readonly readAs: string }
  | { readonly _tag: "OlderCredential"; readonly prop: TaskProp }
  | { readonly _tag: "OlderSource"; readonly prop: TaskProp }
  | { readonly _tag: "OfChildren" }
  | { readonly _tag: "MovedList" }
  | { readonly _tag: "Unknown"; readonly near: string | undefined }

export interface YamlRead {
  readonly doc: Document.Parsed
  readonly lines: LineCounter
  readonly start: Span["start"]
}

export type Walked = Omit<NodePlace, "files"> & GraphBlock & { readonly readable?: ReadableProps }

export interface ScriptProp {
  readonly prop: string
  readonly text: string
  readonly span: Span
}

export interface ReadBlock {
  readonly node: Walked
  readonly written: ReadonlyMap<string, Written>
  readonly uses: ReadonlyMap<string, PropUse>
  /** The props whose values the block couldn't take, so they aren't written. */
  readonly leftOut: ReadonlySet<string>
  readonly wrongShared: ReadonlySet<string>
  readonly input: Readonly<Record<string, unknown>>
  readonly scriptProps: ReadonlyArray<ScriptProp>
  readonly scriptFiles: ReadonlySet<string>
  readonly yaml?: YamlRead
}

export interface RunbookRead {
  readonly file: string
  readonly registry: Registry
  readonly taskProps: ReadonlyMap<string, TaskProp>
  readonly targetLists: ReadonlyArray<TargetList>
  readonly blocks: ReadonlyArray<ReadBlock>
  /** The first block of each id. */
  readonly byId: ReadonlyMap<BlockId, ReadBlock>
}

export const blockIdOf = (written: unknown): Option.Option<BlockId> =>
  Schema.decodeUnknownOption(BlockId)(written)

export const whereOf = (walked: Walked): Where => ({
  tag: walked.tag,
  ...(walked.idAsWritten === undefined ? {} : { id: walked.idAsWritten }),
})

export function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (Predicate.isObjectOrArray(value)) return Object.values(value).flatMap(strings)
  return []
}

export function idTexts(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) return value.flatMap(idTexts)
  return Predicate.hasProperty(value, "id") && typeof value.id === "string"
    ? [value.id]
    : strings(value)
}

export function idsAsWritten(at: Written | undefined): ReadonlyMap<BlockId, string> {
  const asWritten = new Map<BlockId, string>()
  for (const text of at === undefined ? [] : idTexts(at.value)) {
    const id = Option.getOrUndefined(blockIdOf(text))
    if (id !== undefined && !asWritten.has(id)) asWritten.set(id, text)
  }
  return asWritten
}

export const suggestFromOf = ({ node, written }: ReadBlock): Written | undefined =>
  takes(node.block, "suggestFrom") ? written.get("suggestFrom") : undefined

/** The ids the block's props name as sources of its environment. */
export function envFromIdsOf(
  { node, written }: ReadBlock,
  taskProps: ReadonlyMap<string, TaskProp>,
): ReadonlyArray<BlockId> {
  const credentialProp = credentialPropOf(node.block)
  return [...written].flatMap(([key, prop]) =>
    key !== "id" && (key === "envFrom" || key === credentialProp || taskProps.has(key))
      ? [...idsAsWritten(prop).keys()]
      : [],
  )
}

/** The ids of a prop that looks like a misspelt `envFrom`, in a block that has none. */
export function envFromSuggestedBy({ written, uses }: ReadBlock): ReadonlySet<BlockId> {
  if (written.has("envFrom")) return new Set()
  return new Set(
    [...uses].flatMap(([key, use]) =>
      use._tag === "Unknown" && use.near === "envFrom"
        ? [...idsAsWritten(written.get(key)).keys()]
        : [],
    ),
  )
}

/** The block that makes the repository a path is read in. */
export function repositoryRead(
  blocks: ReadonlyArray<ReadBlock | undefined>,
  path: string,
): Walked | undefined {
  for (const { block, key } of outputsRead(path)) {
    const from = blocks.find((each) => each?.node.id === block)?.node
    if (from !== undefined && repositoryOutputOf(from.block) === key) return from
  }
  return undefined
}
