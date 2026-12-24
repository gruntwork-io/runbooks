import { Cause, Effect, Exit, Option, Predicate, Result, Schema } from "effect"
import type { Document, LineCounter } from "yaml"
import {
  BlockId,
  type IgnoredSetting,
  type RunbookPath,
  type RunbookTexts,
} from "@runbooks/blocks-core/contract"
import type { Field } from "@runbooks/blocks-core/form"
import { ownFieldsOf, type Registry, repositoryOutputOf } from "@runbooks/blocks-core/registry"
import { credentialPropOf, takes, type TargetList, type TaskProp } from "./blockProps.ts"
import type { Span } from "./configError.ts"
import type { Edge, NodePlace, ReadableProps } from "./document.ts"
import type { RunbookFolderRead } from "./files.ts"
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

/** A file a block names, in the order the runbook named it. */
export interface NamedFile {
  readonly index: number
  readonly path: RunbookPath
  readonly where: Where
  readonly prop?: string
  readonly span: Span
  readonly noun?: string
  readonly holdsFields?: boolean
}

/** What a check reads: nothing here changes once the files and the graph are read. */
export interface RunbookFacts extends RunbookRead {
  readonly texts: ReadonlyMap<number, RunbookTexts>
  readonly scriptFiles: ReadonlyArray<{ readonly named: NamedFile; readonly texts: RunbookTexts }>
  /** The blocks with a file left unread. */
  readonly unread: ReadonlySet<number>
  readonly folder: RunbookFolderRead | undefined
  readonly ignored: ReadonlyMap<number, ReadonlyArray<IgnoredSetting>>
  readonly edges: ReadonlyArray<Edge>
  /** The older props the graph refused, so no warning says they still work. */
  readonly refusedOlder: ReadonlySet<string>
  /** Asks a block for its fields the first time only, and no sooner: its patterns count against the runbook's budget. */
  readonly fieldsOf: (block: ReadBlock) => ReadonlyArray<Field> | undefined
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

export function formReader(
  texts: ReadonlyMap<number, RunbookTexts>,
  unread: ReadonlySet<number>,
): RunbookFacts["fieldsOf"] {
  const read = new Map<number, ReadonlyArray<Field> | undefined>()
  return ({ node }) => {
    if (!read.has(node.index)) read.set(node.index, readFormFields(node, texts, unread))
    return read.get(node.index)
  }
}

function readFormFields(
  { block, readable, index }: Walked,
  texts: ReadonlyMap<number, RunbookTexts>,
  unread: ReadonlySet<number>,
): ReadonlyArray<Field> | undefined {
  if (readable === undefined || unread.has(index)) return undefined
  const fields = ownFieldsOf(block)
  if (fields === undefined) return []
  const read = Effect.runSyncExit(
    Effect.suspend(() => fields(readable.props, texts.get(index) ?? new Map())),
  )
  if (Exit.isSuccess(read)) return read.value.fields
  // runSyncExit leaves a fiber that waits running, and nothing reads it later: interrupt it.
  const defect = Cause.findDefect(read.cause)
  if (Result.isSuccess(defect) && Cause.isAsyncFiberError(defect.success))
    defect.success.fiber.interruptUnsafe()
  return undefined
}
