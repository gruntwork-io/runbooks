import { Redacted, Result, Schema, SchemaIssue } from "effect"
import type { BlockId, ViewInput } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"
import type { OutputValue } from "../domain/exec/outputValues.ts"
import type { TreeNode } from "./tree.ts"
import { drawsAsMarkdown, markdownTree } from "./markdown.ts"
import {
  type Decided,
  decidedRead,
  DEFAULT_POLICY,
  evaluate,
  type EvaluateMode,
  holdsReference,
  type Lookup,
  type Missing,
  type Reference,
  SHOWN_POLICY,
  templateOf,
  valueAt,
  type ValueNames,
  writtenOf,
} from "./valueTemplate.ts"

export const NOT_DONE: unique symbol = Symbol("NOT_DONE")

/**
 * `undefined` is a value that doesn't exist at all, and `NOT_DONE` one that isn't there yet: a field still rendering or with an error, an output a block hasn't published. Only a fill in "use" waits for it, and one in "show" reads it as missing. A read with `decides` true, one that picks a branch, gives `""` for a value that exists and has nothing: a field with nothing at the path, a block that published without the key.
 */
export interface FillSources {
  readonly input: (
    path: ReadonlyArray<string>,
    decides: boolean,
  ) => FieldValue | Redacted.Redacted<FieldValue> | typeof NOT_DONE | undefined
  readonly output: (
    block: BlockId,
    key: string,
    decides: boolean,
  ) => OutputValue | typeof NOT_DONE | undefined
}

export const filledRead = <A>(read: Decided<A>, empty: A): A | typeof NOT_DONE | undefined => {
  switch (read._tag) {
    case "Value":
      return read.value
    case "Empty":
      return empty
    case "Waiting":
      return NOT_DONE
    case "Missing":
      return undefined
  }
}

export const viewFillSources = (input: Pick<ViewInput, "values" | "outputs">): FillSources => ({
  input: ([name, ...keys], decides) => {
    if (name === undefined || !input.values.has(name)) return undefined
    return filledRead(decidedRead(valueAt(input.values.get(name), keys), "done", decides), "")
  },
  output: (block, key, decides) => {
    const published = input.outputs.get(block)
    return filledRead(
      decidedRead(published?.get(key), published === undefined ? "none" : "done", decides),
      "",
    )
  },
})

export interface Filled<A> {
  readonly value: A
  readonly missing: ReadonlyArray<string>
}

const lookupIn =
  (sources: FillSources, waited: Map<string, Missing>, mode: EvaluateMode): Lookup =>
  (reference, decides) => {
    const value =
      reference._tag === "Input"
        ? sources.input(reference.path, decides)
        : sources.output(reference.block, reference.key, decides)
    if (value === NOT_DONE) {
      if (mode === "show") return "missing"
      const written = writtenOf(reference)
      waited.set(written, { source: reference, written })
      return "waiting"
    }
    if (value === undefined) return "missing"
    return Redacted.isRedacted(value)
      ? { value: Redacted.value(value), sensitive: true }
      : { value, sensitive: false }
  }

/** Shown text never waits: a condition on what is not done reads as missing and takes `else`. In "use", what a fill waits for is listed in `waited`, and in `missing` beside what doesn't exist (`absent`), and its text leaves out the `if` that waits. */
const shownOf = (
  text: string,
  sources: FillSources,
  names: ValueNames,
  limit: number,
  mode: EvaluateMode = "show",
) => {
  const waited = new Map<string, Missing>()
  const evaluated = evaluate(
    templateOf(text, names === "boilerplate" ? DEFAULT_POLICY : SHOWN_POLICY),
    lookupIn(sources, waited, mode),
    mode,
    limit,
  )
  return {
    ...evaluated,
    absent: evaluated.missing,
    waited: [...waited.values()],
    missing: [...evaluated.missing, ...waited.values()],
  }
}

interface ReadsSensitive {
  /** It read a sensitive value: "show" masks it in `value`, "use" keeps it. */
  readonly sensitive: boolean
}

export interface FilledText extends Filled<string>, ReadsSensitive {
  /** What `missing` names that doesn't exist, as the references it reads. */
  readonly absent: ReadonlyArray<Reference>
  /** What `missing` names that is not done yet, as the references it reads. */
  readonly waited: ReadonlyArray<Reference>
}

export function fillText(
  text: string,
  sources: FillSources,
  names: ValueNames = "inputs",
  mode: EvaluateMode = "show",
): FilledText {
  const {
    text: value,
    missing,
    absent,
    waited,
    sensitive,
  } = shownOf(text, sources, names, Number.POSITIVE_INFINITY, mode)
  return {
    value,
    missing: missing.map(({ written }) => written),
    absent: absent.map(({ source }) => source),
    waited: waited.map(({ source }) => source),
    sensitive,
  }
}

export function fill(
  text: string,
  sources: FillSources,
  names: ValueNames = "inputs",
): Filled<string> {
  const { value, missing } = fillText(text, sources, names)
  return { value, missing }
}

export function fillWithin(
  text: string,
  sources: FillSources,
  names: ValueNames,
  limit: number,
): Filled<string> | undefined {
  const { text: value, missing, over } = shownOf(text, sources, names, limit)
  return over ? undefined : { value, missing: missing.map(({ written }) => written) }
}

export type FilledMarkdown = Map<
  string,
  {
    readonly source: string
    readonly values: ReadonlyArray<string>
    readonly tree: TreeNode | undefined
  }
>

export function fillMarkdown(
  text: string,
  sources: FillSources,
  kept?: FilledMarkdown,
): Filled<TreeNode | undefined> {
  const taken = new Set(Array.from(text.matchAll(HOLES), ([hole]) => hole))
  const values = new Map<string, string>()
  let next = HOLE_FIRST
  let short = false
  const hole = (value: string) => {
    while (next <= HOLE_LAST && taken.has(String.fromCharCode(next))) next++
    if (next > HOLE_LAST) {
      short = true
      return value
    }
    const at = String.fromCharCode(next++)
    values.set(at, value)
    return at
  }
  const filled = shownOf(text, sources, "inputs", Number.POSITIVE_INFINITY)
  const value = filled.pieces
    .map((piece) => (piece._tag === "Ref" ? hole(piece.text) : piece.text))
    .join("")
  const missing = filled.missing.map(({ written }) => written)
  if (short || !drawsAsMarkdown(text)) return { value: undefined, missing }
  const put = (node: TreeNode): TreeNode =>
    Object.fromEntries(
      Object.entries(node).map(([key, at]) => [
        key,
        key === "children" && Array.isArray(at)
          ? at.map((child: TreeNode) => put(child))
          : typeof at === "string"
            ? at.replace(HOLES, (found) => values.get(found) ?? found)
            : at,
      ]),
    ) as TreeNode
  const held = Array.from(values.values())
  const last = kept?.get(text)
  if (
    last?.source === value &&
    last.values.length === held.length &&
    last.values.every((one, at) => one === held[at])
  )
    return { value: last.tree, missing }
  const parsed = markdownTree(value)
  const tree = parsed === undefined ? undefined : put(parsed)
  kept?.set(text, { source: value, values: held, tree })
  return { value: tree, missing }
}

/** Private Use Area: markdown gives it no meaning, and each is one UTF-16 unit it can't split. */
const HOLE_FIRST = 0xe000
const HOLE_LAST = 0xf8ff
const HOLES = /[\ue000-\uf8ff]/g

export function fillJson(
  value: Schema.Json,
  sources: FillSources,
  mode: EvaluateMode = "show",
): Filled<Schema.Json> & ReadsSensitive & { readonly waited: ReadonlyArray<Reference> } {
  const missing: string[] = []
  const waited: Reference[] = []
  let sensitive = false
  const walk = (at: Schema.Json): Schema.Json => {
    if (typeof at === "string") {
      const filled = fillText(at, sources, "inputs", mode)
      missing.push(...filled.missing)
      waited.push(...filled.waited)
      sensitive ||= filled.sensitive
      return filled.value
    }
    if (Array.isArray(at)) return at.map(walk)
    if (at !== null && typeof at === "object")
      return Object.fromEntries(Object.entries(at).map(([key, entry]) => [key, walk(entry)]))
    return at
  }
  const filled = walk(value)
  return { value: filled, missing, waited, sensitive }
}

export interface MissingIn {
  readonly prop: string
  readonly written: string
  /** What the read waits for, where it is not done yet rather than absent. */
  readonly waits?: Reference
}

export interface TemplatedIn {
  readonly prop: string
  readonly text: string
}

export interface FilledProps<P> {
  readonly value: P
  readonly missing: ReadonlyArray<MissingIn>
  readonly templated: ReadonlyArray<TemplatedIn>
  /** The props that read a sensitive value; left out when none did. */
  readonly sensitive?: ReadonlyArray<string>
}

export interface RefusedProp {
  readonly prop: string
  readonly message: string
}

export interface EncodedFill {
  /** Each prop as the schema encodes it, filled, not yet decoded. */
  readonly entries: Schema.Json
  readonly missing: ReadonlyArray<MissingIn>
  readonly templated: ReadonlyArray<TemplatedIn>
  readonly sensitive: ReadonlyArray<string>
}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

export function fillEncodedProps<P>(
  props: Schema.Codec<P, unknown>,
  value: P,
  sources: FillSources,
  asWritten: ReadonlyArray<string> = [],
  mode: EvaluateMode = "show",
): Result.Result<EncodedFill, RefusedProp> {
  const encoded = Result.flatMap(Schema.encodeUnknownResult(props)(value), (written) =>
    Schema.decodeUnknownResult(Schema.Json)(written),
  )
  if (Result.isFailure(encoded)) return Result.fail({ prop: "", message: encoded.failure.message })
  const missing: MissingIn[] = []
  const templated: TemplatedIn[] = []
  const sensitive: string[] = []
  const filled = (at: Schema.Json, prop: string) => {
    if (asWritten.includes(prop)) return at
    const done = fillJson(at, sources, mode)
    const waits = new Map(done.waited.map((reference) => [writtenOf(reference), reference]))
    missing.push(
      ...done.missing.map((written) => {
        const reference = waits.get(written)
        return reference === undefined ? { prop, written } : { prop, written, waits: reference }
      }),
    )
    if (done.sensitive) sensitive.push(prop)
    const text = done.missing.length === 0 ? templateIn(done.value) : undefined
    if (text !== undefined) templated.push({ prop, text })
    return done.value
  }
  const written = encoded.success
  const entries =
    written !== null && typeof written === "object" && !Array.isArray(written)
      ? Object.fromEntries(Object.entries(written).map(([prop, at]) => [prop, filled(at, prop)]))
      : filled(written, "")
  return Result.succeed({ entries, missing, templated, sensitive })
}

const refusedBy = (error: Schema.SchemaError): RefusedProp => {
  const [first] = formatIssue(error.issue).issues
  const [head] = first?.path ?? []
  const prop = typeof head === "object" ? head.key : head
  return { prop: prop === undefined ? "" : String(prop), message: first?.message ?? error.message }
}

const SENSITIVE_REFUSED = "the value it reads is not one it takes"

export function fillProps<P>(
  props: Schema.Codec<P, unknown>,
  value: P,
  sources: FillSources,
  asWritten: ReadonlyArray<string> = [],
  mode: EvaluateMode = "show",
): Result.Result<FilledProps<P>, RefusedProp> {
  return Result.flatMap(
    fillEncodedProps(props, value, sources, asWritten, mode),
    ({ entries, missing, templated, sensitive }) =>
      Result.match(Schema.decodeUnknownResult(props)(entries), {
        onSuccess: (decoded) =>
          Result.succeed({
            value: decoded,
            missing,
            templated,
            ...(sensitive.length === 0 ? {} : { sensitive }),
          }),
        onFailure: (error) => {
          const refused = refusedBy(error)
          const reads =
            refused.prop === "" ? sensitive.length > 0 : sensitive.includes(refused.prop)
          return Result.fail(
            mode === "use" && reads
              ? {
                  prop: refused.prop,
                  message: refusalWithoutValue(props, value, sources, asWritten, refused.prop),
                }
              : refused,
          )
        },
      }),
  )
}

function refusalWithoutValue<P>(
  props: Schema.Codec<P, unknown>,
  value: P,
  sources: FillSources,
  asWritten: ReadonlyArray<string>,
  prop: string,
): string {
  const shown = fillEncodedProps(props, value, sources, asWritten, "show")
  if (Result.isFailure(shown)) return SENSITIVE_REFUSED
  const again = Schema.decodeUnknownResult(props)(shown.success.entries)
  if (Result.isSuccess(again)) return SENSITIVE_REFUSED
  const refused = refusedBy(again.failure)
  return refused.prop === prop ? refused.message : SENSITIVE_REFUSED
}

function templateIn(value: Schema.Json): string | undefined {
  if (typeof value === "string") return isTemplateString(value) ? value : undefined
  if (value === null || typeof value !== "object") return undefined
  for (const entry of Object.values(value)) {
    const text = templateIn(entry)
    if (text !== undefined) return text
  }
  return undefined
}

export function jsonHoldsReference(value: Schema.Json): boolean {
  if (typeof value === "string") return holdsReference(value)
  if (Array.isArray(value)) return value.some(jsonHoldsReference)
  if (value !== null && typeof value === "object")
    return Object.values(value).some(jsonHoldsReference)
  return false
}
