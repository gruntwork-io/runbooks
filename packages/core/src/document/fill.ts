/**
 * Filling, as the block contract names it: the text a block shows, and a
 * credential block's props, with the values they read put in. It reads the
 * actions as the value grammar does (valueTemplate.ts), and evaluates what
 * today's app evaluates in the text a block shows
 * (web/src/lib/templateUtils.ts, `resolveTemplateReferences`):
 *
 * - `{{ .inputs.<path> }}` and `{{ .outputs.<id>.<key> }}`: the value;
 * - `{{ if C }}`, `{{ else if C }}`, `{{ else }}` and `{{ end }}`, nested,
 *   C a reference, true as Go's `if` decides (`isTemplateTrue`), or `eq`
 *   or `ne` of two operands' text, a reference with no value empty in C;
 * - comments, string constants and the `{{-` and `-}}` trims.
 *
 * A sensitive value is `<redacted>`, an empty one empty (`maskOutput`), in
 * `eq` and `ne` too; a bare reference decides on the value itself, as the
 * template a block renders does. Anything else stays as written: a
 * reference with no value, any other action, and every conditional of a
 * text whose conditionals do not pair. An action left as written trims
 * nothing beside it.
 *
 * Markdown (`fillMarkdown`) is filled as the contract's Filling says: each
 * reference a hole, the author's text parsed, then each hole its value, as
 * text.
 */
import { Redacted, Result, Schema, SchemaIssue } from "effect"
import type { BlockId, ViewInput } from "@runbooks/blocks-core/contract"
import { type FieldValue, isTemplateTrue, templateText } from "@runbooks/blocks-core/form"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"
import { maskOutput, type OutputValue } from "../domain/exec/outputValues.ts"
import type { TreeNode } from "./tree.ts"
import { drawsAsMarkdown, markdownTree } from "./markdown.ts"
import {
  type ActionHolds,
  type Condition,
  type Operand,
  type TemplateAction,
  templateActions,
  valueAt,
  type ValueNames,
} from "./valueTemplate.ts"

/**
 * What a fill reads: the value a reference names, `Redacted` when it is
 * sensitive, or undefined where it has none. A form's value is as the form
 * holds it (a bool, a number, a list, a map or text), so an `if` decides
 * on it as a template does; an output is text.
 */
export interface FillSources {
  readonly input: (
    path: ReadonlyArray<string>,
  ) => FieldValue | Redacted.Redacted<FieldValue> | undefined
  readonly output: (block: BlockId, key: string) => OutputValue | undefined
}

/**
 * What a text a read of view data shows reads (`ViewInput`): its values and
 * outputs, each as every client may see it, a sensitive one `<redacted>`.
 */
export const viewFillSources = (input: Pick<ViewInput, "values" | "outputs">): FillSources => ({
  input: ([name, ...keys]) =>
    name === undefined ? undefined : valueAt(input.values.get(name), keys),
  output: (block, key) => input.outputs.get(block)?.get(key),
})

export interface Filled<A> {
  readonly value: A
  /** Each reference left as written for want of a value, as written, in the order met. */
  readonly missing: ReadonlyArray<string>
}

type Item =
  | { readonly _tag: "Text"; text: string }
  | { readonly _tag: "Action"; readonly action: TemplateAction }

/** `text` filled from `sources`, its values named as `names` says. */
export function fill(
  text: string,
  sources: FillSources,
  names: ValueNames = "inputs",
): Filled<string> {
  const { value, missing } = filledWith(
    text,
    sources,
    (part) => part,
    names,
    Number.POSITIVE_INFINITY,
  )
  return { value, missing }
}

/**
 * `text` filled as `fill` fills it, or undefined where that would come to
 * more than `limit` characters: the fill stops before it does, so it never
 * holds more.
 */
export function fillWithin(
  text: string,
  sources: FillSources,
  names: ValueNames,
  limit: number,
): Filled<string> | undefined {
  const { value, missing, over } = filledWith(text, sources, (part) => part, names, limit)
  return over ? undefined : { value, missing }
}

/**
 * The tree `fillMarkdown` made last of each text it was given, by the text
 * as written, and what it made it from: the text it parsed, which is the
 * written text with a hole for each reference, and each value put in. A
 * caller that fills the same texts again and again keeps one, so a text
 * that fills to the same is neither parsed nor put together again, and its
 * tree is the same one.
 */
export type FilledMarkdown = Map<
  string,
  {
    readonly source: string
    readonly values: ReadonlyArray<string>
    readonly tree: TreeNode | undefined
  }
>

/**
 * `text`, the author's markdown, filled from `sources` as the tree the
 * window walks (`markdownTree`), each value text in it: a value is never
 * parsed. Undefined where the tree nests too deep to draw, the text is too
 * long to draw as markdown (`drawsAsMarkdown`), as written, or it holds more
 * references than there are holes.
 *
 * What is parsed is the text with a hole for each reference, which changes
 * only with the text the author's conditionals choose. With `kept`, a fill
 * of `text` that parses the same and has the same values gives the tree the
 * last one made.
 */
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
  const { value, missing } = filledWith(text, sources, hole, "inputs", Number.POSITIVE_INFINITY)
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

/**
 * The characters a hole may be: the Private Use Area, which no Unicode
 * text means anything by, each one UTF-16 unit, so the parser cannot split
 * one. A hole is one the author's text does not hold.
 */
const HOLE_FIRST = 0xe000
const HOLE_LAST = 0xf8ff
const HOLES = /[\ue000-\uf8ff]/g

/**
 * `text` filled from `sources`, each reference's text, or its written text
 * where it has no value, as `put` gives it; `over`, and no more of it, once
 * the next part would take it past `limit` characters.
 */
function filledWith(
  text: string,
  sources: FillSources,
  put: (value: string) => string,
  names: ValueNames,
  limit: number,
): Filled<string> & { readonly over: boolean } {
  const items = itemsOf(text, names)
  const conditionals = paired(items)
  trim(items, (holds) => {
    switch (holds._tag) {
      case "Comment":
      case "Constant":
        return true
      case "Input":
      case "Output":
        return textOf(holds, sources) !== undefined
      case "If":
      case "Else":
      case "End":
        return conditionals
      case "Other":
        return false
    }
  })

  let out = ""
  let over = false
  const add = (part: string) => {
    if (out.length + part.length > limit) over = true
    else out += part
  }
  const missing: string[] = []
  /** Each open `if`: whether its text shows, whether the `if` around it does, and whether a branch was taken. */
  const open: Array<{ shows: boolean; outer: boolean; taken: boolean }> = []
  const shows = () => open.at(-1)?.shows ?? true
  const branch = (holds: Extract<ActionHolds, { readonly _tag: "If" | "Else" | "End" }>) => {
    if (holds._tag === "If" && !holds.elseIf) {
      const outer = shows()
      const taken = outer && isTrue(holds.condition, sources)
      open.push({ shows: taken, outer, taken })
      return
    }
    // `paired` found every `else` and `end` inside an `if`.
    const at = open.at(-1)!
    if (holds._tag === "End") open.pop()
    else if (at.taken) at.shows = false
    else {
      const taken = at.outer && (holds._tag === "Else" || isTrue(holds.condition, sources))
      at.shows = taken
      at.taken = taken
    }
  }
  for (const item of items) {
    if (item._tag === "Text") {
      if (shows()) add(item.text)
      continue
    }
    const { holds, written } = item.action
    switch (holds._tag) {
      case "If":
      case "Else":
      case "End":
        if (conditionals) branch(holds)
        else if (shows()) add(written)
        break
      case "Comment":
        break
      case "Constant":
        if (shows()) add(holds.text)
        break
      case "Input":
      case "Output": {
        if (!shows()) break
        const value = textOf(holds, sources)
        if (value === undefined) missing.push(written)
        add(put(value ?? written))
        break
      }
      case "Other":
        if (shows()) add(written)
        break
    }
  }
  return { value: out, missing, over }
}

/** Every string in `value`, a JSON value, filled from `sources`. */
export function fillJson(value: Schema.Json, sources: FillSources): Filled<Schema.Json> {
  const missing: string[] = []
  const walk = (at: Schema.Json): Schema.Json => {
    if (typeof at === "string") {
      const filled = fill(at, sources)
      missing.push(...filled.missing)
      return filled.value
    }
    if (Array.isArray(at)) return at.map(walk)
    if (at !== null && typeof at === "object")
      return Object.fromEntries(Object.entries(at).map(([key, entry]) => [key, walk(entry)]))
    return at
  }
  return { value: walk(value), missing }
}

/** A reference a block's prop left as written for want of a value: the prop, and the reference as written. */
export interface MissingIn {
  readonly prop: string
  readonly written: string
}

/** A prop whose text still holds `{{ }}` once filled, and the first such text, filled. */
export interface TemplatedIn {
  readonly prop: string
  readonly text: string
}

export interface FilledProps<P> {
  readonly value: P
  /** Each reference left as written for want of a value, in the order met. */
  readonly missing: ReadonlyArray<MissingIn>
  /**
   * Each prop whose references all have values, and whose text still holds
   * `{{ }}` once filled (`isTemplateString`): an action the fill leaves as
   * written, a constant's `{{`, or a value that holds one, which the fill
   * puts in as text and never fills.
   */
  readonly templated: ReadonlyArray<TemplatedIn>
}

/** The prop a block's schema refused once filled, and why, as the schema says of that prop. */
export interface RefusedProp {
  readonly prop: string
  readonly message: string
}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

/**
 * A block's props, decoded with its schema `props`, filled: encoded, each
 * string filled but those of the props `asWritten` names, and decoded
 * again. Fails naming the first prop the schema refuses filled.
 */
export function fillProps<P>(
  props: Schema.Codec<P, unknown>,
  value: P,
  sources: FillSources,
  asWritten: ReadonlyArray<string> = [],
): Result.Result<FilledProps<P>, RefusedProp> {
  const encoded = Result.flatMap(Schema.encodeUnknownResult(props)(value), (written) =>
    Schema.decodeUnknownResult(Schema.Json)(written),
  )
  // The props decoded with this schema, so they encode with it.
  if (Result.isFailure(encoded)) return Result.fail({ prop: "", message: encoded.failure.message })
  const missing: MissingIn[] = []
  const templated: TemplatedIn[] = []
  const filled = (at: Schema.Json, prop: string) => {
    if (asWritten.includes(prop)) return at
    const done = fillJson(at, sources)
    missing.push(...done.missing.map((written) => ({ prop, written })))
    const text = done.missing.length === 0 ? templateIn(done.value) : undefined
    if (text !== undefined) templated.push({ prop, text })
    return done.value
  }
  const written = encoded.success
  const entries =
    written !== null && typeof written === "object" && !Array.isArray(written)
      ? Object.fromEntries(Object.entries(written).map(([prop, at]) => [prop, filled(at, prop)]))
      : filled(written, "")
  return Result.match(Schema.decodeUnknownResult(props)(entries), {
    onSuccess: (decoded) => Result.succeed({ value: decoded, missing, templated }),
    onFailure: (error) => {
      const [first] = formatIssue(error.issue).issues
      const [head] = first?.path ?? []
      const prop = typeof head === "object" ? head.key : head
      return Result.fail({
        prop: prop === undefined ? "" : String(prop),
        message: first?.message ?? error.message,
      })
    },
  })
}

/** The first string in `value`, a JSON value, that holds `{{ }}`. */
function templateIn(value: Schema.Json): string | undefined {
  if (typeof value === "string") return isTemplateString(value) ? value : undefined
  if (value === null || typeof value !== "object") return undefined
  for (const entry of Object.values(value)) {
    const text = templateIn(entry)
    if (text !== undefined) return text
  }
  return undefined
}

/** Whether `text` reads a value: a reference in an action, or in a condition the fill evaluates. */
export function holdsReference(text: string): boolean {
  for (const action of templateActions(text)) {
    if (action._tag === "Unclosed") continue
    const { holds } = action
    if (holds._tag === "Input" || holds._tag === "Output") return true
    if (holds._tag === "If" && operandsOf(holds.condition).some((o) => o._tag !== "Constant"))
      return true
  }
  return false
}

/** Whether a string in `value`, a JSON value, reads a value. */
export function jsonHoldsReference(value: Schema.Json): boolean {
  if (typeof value === "string") return holdsReference(value)
  if (Array.isArray(value)) return value.some(jsonHoldsReference)
  if (value !== null && typeof value === "object")
    return Object.values(value).some(jsonHoldsReference)
  return false
}

/**
 * Why the fill would leave part of `text` as written whatever its values,
 * at the index of its `{{`: an unclosed `{{`, an action it does not
 * evaluate (`Other`: a function, a pipe, another condition), or, at 0,
 * conditionals that do not pair. Undefined when it fills every part.
 */
export function unfilledPart(
  text: string,
  names: ValueNames,
): { readonly at: number; readonly why: "unclosed" | "action" | "unpaired" } | undefined {
  for (const action of templateActions(text, names)) {
    if (action._tag === "Unclosed") return { at: action.start, why: "unclosed" }
    if (action.holds._tag === "Other") return { at: action.start, why: "action" }
  }
  return paired(itemsOf(text, names)) ? undefined : { at: 0, why: "unpaired" }
}

/** Each reference `text` reads, in an action or a condition the fill evaluates, in order. */
export function referencesIn(text: string, names: ValueNames): ReadonlyArray<Reference> {
  return Array.from(templateActions(text, names)).flatMap((action): ReadonlyArray<Reference> => {
    if (action._tag === "Unclosed") return []
    const { holds } = action
    if (holds._tag === "Input" || holds._tag === "Output") return [holds]
    if (holds._tag === "If")
      return operandsOf(holds.condition).flatMap((o) => (o._tag === "Constant" ? [] : [o]))
    return []
  })
}

/** The text between actions, and each action, in order. An unclosed `{{` is text. */
function itemsOf(text: string, names: ValueNames): Item[] {
  const items: Item[] = []
  let at = 0
  for (const action of templateActions(text, names)) {
    if (action._tag === "Unclosed") continue
    items.push({ _tag: "Text", text: text.slice(at, action.start) }, { _tag: "Action", action })
    at = action.end
  }
  items.push({ _tag: "Text", text: text.slice(at) })
  return items
}

/** Whether the text's `if`, `else if`, `else` and `end` nest, each `else` last in its `if`. */
function paired(items: ReadonlyArray<Item>): boolean {
  /** For each open `if`, whether it has had its `else`. */
  const open: boolean[] = []
  for (const item of items) {
    if (item._tag !== "Action") continue
    const { holds } = item.action
    switch (holds._tag) {
      case "If":
        if (!holds.elseIf) open.push(false)
        else if (open.length === 0 || open.at(-1)) return false
        break
      case "Else":
        if (open.length === 0 || open.at(-1)) return false
        open[open.length - 1] = true
        break
      case "End":
        if (open.pop() === undefined) return false
        break
      case "Comment":
      case "Constant":
      case "Input":
      case "Output":
      case "Other":
        break
    }
  }
  return open.length === 0
}

/** Drops the white space beside each action evaluated that trims it, as Go does. */
function trim(items: Item[], evaluated: (holds: ActionHolds) => boolean): void {
  for (const [i, item] of items.entries()) {
    if (item._tag !== "Action" || !evaluated(item.action.holds)) continue
    const before = items[i - 1]
    const after = items[i + 1]
    if (item.action.trimBefore && before?._tag === "Text")
      before.text = before.text.replace(/[ \t\r\n]+$/, "")
    if (item.action.trimAfter && after?._tag === "Text")
      after.text = after.text.replace(/^[ \t\r\n]+/, "")
  }
}

/** A value a template reads: `.inputs.<path>` (or a name, as `boilerplate` reads one), or `.outputs.<block>.<key>`. */
export type Reference = Extract<ActionHolds, { readonly _tag: "Input" | "Output" }>

function lookup(
  reference: Reference,
  sources: FillSources,
): FieldValue | Redacted.Redacted<FieldValue> | undefined {
  return reference._tag === "Input"
    ? sources.input(reference.path)
    : sources.output(reference.block, reference.key)
}

/** A reference's value as a template prints it, a sensitive one `<redacted>`, or undefined where it has none. */
function textOf(reference: Reference, sources: FillSources): string | undefined {
  const value = lookup(reference, sources)
  if (value === undefined) return undefined
  return Redacted.isRedacted(value)
    ? maskOutput(Redacted.make(templateText(Redacted.value(value))))
    : templateText(value)
}

/** An operand's text: a reference with no value is empty, a sensitive one `<redacted>`. */
function operandText(operand: Operand, sources: FillSources): string {
  return operand._tag === "Constant" ? operand.text : (textOf(operand, sources) ?? "")
}

/** Whether an operand is true in an `if`, from its value in clear: a reference with no value is false. */
function operandTrue(operand: Operand, sources: FillSources): boolean {
  if (operand._tag === "Constant") return isTemplateTrue(operand.text)
  const value = lookup(operand, sources)
  if (value === undefined) return false
  return isTemplateTrue(Redacted.isRedacted(value) ? Redacted.value(value) : value)
}

function isTrue(condition: Condition, sources: FillSources): boolean {
  switch (condition._tag) {
    case "Set":
      return operandTrue(condition.operand, sources)
    case "Compare":
      return (
        (operandText(condition.left, sources) === operandText(condition.right, sources)) ===
        condition.equal
      )
  }
}

const operandsOf = (condition: Condition): ReadonlyArray<Operand> =>
  condition._tag === "Set" ? [condition.operand] : [condition.left, condition.right]
