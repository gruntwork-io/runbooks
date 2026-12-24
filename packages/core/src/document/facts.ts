import {
  BlockId,
  type Capability,
  ifClass,
  type IgnoredSetting,
  MAX_REACH_ROLE_NAME,
  MAX_REACH_ROLES,
  type RunbookPath,
  type RunbookTexts,
} from "@runbooks/blocks-core/contract"
import { type Field } from "@runbooks/blocks-core/form"
import {
  type AnyBlock,
  ownFieldsOf,
  type Registry,
  repositoryOutputOf,
} from "@runbooks/blocks-core/registry"
import { Cause, Effect, Exit, Option, Predicate, Result, Schema } from "effect"
import { posix } from "node:path"
import { type Document, type LineCounter } from "yaml"
import { cutText } from "../cut-text.ts"
import { said } from "../domain/boilerplate/said.ts"
import {
  credentialPropOf,
  takes,
  type TargetList,
  type TaskProp,
  wantsPageRepository,
} from "./blockProps.ts"
import { type Span } from "./configError.ts"
import { type Edge, type EnvFromEntry, type NodePlace, type ReadableProps } from "./document.ts"
import { type RunbookFolderRead } from "./files.ts"
import { blockName, type GraphBlock, provides, referenceCapabilities } from "./graph.ts"
import { ONE_LINE_CHARACTER } from "./invisible.ts"
import { type PropValue } from "./mdx.ts"
import { outputsRead } from "./templateReferences.ts"

export interface Written {
  readonly value: PropValue
  readonly span: Span
}

export type Where = { readonly tag: string; readonly id?: string }

export interface OlderProp {
  readonly prop: TaskProp
  readonly at: Written
}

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
  readonly byId: ReadonlyMap<BlockId, ReadBlock>
}

export interface NamedFile {
  readonly index: number
  readonly path: RunbookPath
  readonly where: Where
  readonly prop?: string
  readonly span: Span
  readonly noun?: string
  readonly holdsFields?: boolean
}

export interface RunbookFacts extends RunbookRead {
  readonly texts: ReadonlyMap<number, RunbookTexts>
  readonly scriptFiles: ReadonlyArray<{ readonly named: NamedFile; readonly texts: RunbookTexts }>
  readonly unread: ReadonlySet<number>
  readonly folder: RunbookFolderRead | undefined
  readonly ignored: ReadonlyMap<number, ReadonlyArray<IgnoredSetting>>
  readonly edges: ReadonlyArray<Edge>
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

const idSuggestion = (prop: string, id: string | undefined): string | undefined =>
  id === undefined || said(id) !== id ? undefined : `${prop}="${id}"`

export interface ScriptTexts {
  readonly named: NamedFile
  readonly texts: RunbookTexts
}

export function onlyProvider(
  read: RunbookRead,
  capability: Capability,
  except: number,
  prop: string,
): string | undefined {
  const [only, ...more] = suggested(read, capability, except)
  return more.length === 0 ? idSuggestion(prop, only?.idAsWritten) : undefined
}

function suggested(
  { blocks }: RunbookRead,
  capability: Capability,
  except: number,
): ReadonlyArray<Walked> {
  const providers = blocks.flatMap(({ node }) =>
    node.index !== except && provides(node.block, capability) ? [node] : [],
  )
  if (capability !== "repository") return providers
  const listed = providers.filter(
    ({ block, readable }) =>
      readable === undefined ||
      ifClass(block, "task")?.repository?.listed?.(readable.props) !== false,
  )
  return listed.length > 0 ? listed : providers
}

export function propNaming(
  read: RunbookRead,
  block: AnyBlock,
  written: ReadonlyMap<string, Written>,
  value: PropValue,
  except: number,
): readonly [prop: string, suggestion: string] | undefined {
  const id = typeof value === "string" ? blockIdOf(value) : Option.none<BlockId>()
  const named = Option.isSome(id)
    ? read.blocks.find(({ node }) => node.id === id.value && node.index !== except)?.node
    : undefined
  if (named === undefined) return undefined
  const props = referenceCapabilities(block).filter(([prop, capability]) => {
    if (written.has(prop) || !provides(named.block, capability)) return false
    if (capability !== "repository" || !wantsPageRepository(block)) return true
    const [first, ...others] = suggested(read, capability, except)
    return first === named && others.length === 0
  })
  const [only, ...more] = props
  if (only === undefined || more.length > 0) return undefined
  const suggestion = idSuggestion(only[0], named.idAsWritten)
  return suggestion === undefined ? undefined : [only[0], suggestion]
}

export const placeOf = (prop: string, span: Span): string =>
  `${prop} ${span.start.line}:${span.start.column}`

const UNSEEN = new RegExp(ONE_LINE_CHARACTER.source, "gu")

const escaped = (character: string): string =>
  character
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("")

/** A JavaScript string that reads back as the text, with each character a reader doesn't see as its escape. */
export const literalOf = (text: string): string => JSON.stringify(text).replace(UNSEEN, escaped)

/** An entry of an `envFrom` to write, from its id as it is quoted there. */
export const entryText = (id: string, needs: EnvFromEntry["needs"]): string =>
  needs === undefined
    ? id
    : `{ id: ${id}, ${said(needs.list)}: [${needs.names.map(literalOf).join(", ")}] }`

/** The names a warning quotes, cut as a message cuts the author's words. */
export const cutNames = (needs: EnvFromEntry["needs"]): EnvFromEntry["needs"] => {
  if (needs === undefined) return undefined
  const names = needs.names
    .slice(0, MAX_REACH_ROLES)
    .map((name) =>
      name.length <= MAX_REACH_ROLE_NAME ? name : `${cutText(name, MAX_REACH_ROLE_NAME)}…`,
    )
  return { list: needs.list, names: needs.names.length > names.length ? [...names, "…"] : names }
}

export const andList = (items: ReadonlyArray<string>): string =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "")

const MAX_LISTED_IDS = 10

export function repeatedIds(
  ids: ReadonlyArray<BlockId>,
  asWritten: ReadonlyMap<BlockId, string>,
): string {
  const shown = ids.slice(0, MAX_LISTED_IDS).map((id) => `"${said(asWritten.get(id) ?? id)}"`)
  const others = ids.length - shown.length
  return andList(others > 0 ? [...shown, `${others} others`] : shown)
}

export const LINE_ONE: Span = { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }

export function namedFileLocation(runbook: string, relative: string): string {
  return posix.join(posix.dirname(runbook), relative)
}

export function pointSpan(line: number, column: number): Span {
  return { start: { line, column }, end: { line: line + 1, column: 1 } }
}

export const outsideRunbook = (why: string, instead: string, where = ""): string =>
  `${why}. A block may use only the files that are in the runbook's folder when it opens, the ones a person trusts. Copy it into the runbook's folder, and ${instead}${where}.`

export const inRepository = (from: Walked, instead: string): string =>
  outsideRunbook(`which is in the repository ${blockName(from)} makes`, instead)
