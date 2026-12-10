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

export interface FillSources {
  readonly input: (
    path: ReadonlyArray<string>,
  ) => FieldValue | Redacted.Redacted<FieldValue> | undefined
  readonly output: (block: BlockId, key: string) => OutputValue | undefined
}

export const viewFillSources = (input: Pick<ViewInput, "values" | "outputs">): FillSources => ({
  input: ([name, ...keys]) =>
    name === undefined ? undefined : valueAt(input.values.get(name), keys),
  output: (block, key) => input.outputs.get(block)?.get(key),
})

export interface Filled<A> {
  readonly value: A
  readonly missing: ReadonlyArray<string>
}

type Item =
  | { readonly _tag: "Text"; text: string }
  | { readonly _tag: "Action"; readonly action: TemplateAction }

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

export function fillWithin(
  text: string,
  sources: FillSources,
  names: ValueNames,
  limit: number,
): Filled<string> | undefined {
  const { value, missing, over } = filledWith(text, sources, (part) => part, names, limit)
  return over ? undefined : { value, missing }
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

/** Private Use Area: markdown gives it no meaning, and each is one UTF-16 unit it can't split. */
const HOLE_FIRST = 0xe000
const HOLE_LAST = 0xf8ff
const HOLES = /[\ue000-\uf8ff]/g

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
  const open: Array<{ shows: boolean; outer: boolean; taken: boolean }> = []
  const shows = () => open.at(-1)?.shows ?? true
  const branch = (holds: Extract<ActionHolds, { readonly _tag: "If" | "Else" | "End" }>) => {
    if (holds._tag === "If" && !holds.elseIf) {
      const outer = shows()
      const taken = outer && isTrue(holds.condition, sources)
      open.push({ shows: taken, outer, taken })
      return
    }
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

export interface MissingIn {
  readonly prop: string
  readonly written: string
}

export interface TemplatedIn {
  readonly prop: string
  readonly text: string
}

export interface FilledProps<P> {
  readonly value: P
  readonly missing: ReadonlyArray<MissingIn>
  readonly templated: ReadonlyArray<TemplatedIn>
}

export interface RefusedProp {
  readonly prop: string
  readonly message: string
}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

export function fillProps<P>(
  props: Schema.Codec<P, unknown>,
  value: P,
  sources: FillSources,
  asWritten: ReadonlyArray<string> = [],
): Result.Result<FilledProps<P>, RefusedProp> {
  const encoded = Result.flatMap(Schema.encodeUnknownResult(props)(value), (written) =>
    Schema.decodeUnknownResult(Schema.Json)(written),
  )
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

function templateIn(value: Schema.Json): string | undefined {
  if (typeof value === "string") return isTemplateString(value) ? value : undefined
  if (value === null || typeof value !== "object") return undefined
  for (const entry of Object.values(value)) {
    const text = templateIn(entry)
    if (text !== undefined) return text
  }
  return undefined
}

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

export function jsonHoldsReference(value: Schema.Json): boolean {
  if (typeof value === "string") return holdsReference(value)
  if (Array.isArray(value)) return value.some(jsonHoldsReference)
  if (value !== null && typeof value === "object")
    return Object.values(value).some(jsonHoldsReference)
  return false
}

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

function paired(items: ReadonlyArray<Item>): boolean {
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

export type Reference = Extract<ActionHolds, { readonly _tag: "Input" | "Output" }>

function lookup(
  reference: Reference,
  sources: FillSources,
): FieldValue | Redacted.Redacted<FieldValue> | undefined {
  return reference._tag === "Input"
    ? sources.input(reference.path)
    : sources.output(reference.block, reference.key)
}

function textOf(reference: Reference, sources: FillSources): string | undefined {
  const value = lookup(reference, sources)
  if (value === undefined) return undefined
  return Redacted.isRedacted(value)
    ? maskOutput(Redacted.make(templateText(Redacted.value(value))))
    : templateText(value)
}

function operandText(operand: Operand, sources: FillSources): string {
  return operand._tag === "Constant" ? operand.text : (textOf(operand, sources) ?? "")
}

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
