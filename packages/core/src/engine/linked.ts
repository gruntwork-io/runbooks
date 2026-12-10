/** A template renders as boilerplate renders it, with boilerplate's functions and `shell` off. */
import { Result, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import {
  type Field,
  FieldValue,
  type OptionsSource,
  templateText,
} from "@runbooks/blocks-core/form"
import { fillWithin, type Reference, referencesIn, unfilledPart } from "../document/fill.ts"
import { templateReferences } from "../document/templateReferences.ts"
import { actionSpans, blankConstants, templateActions, valueAt } from "../document/valueTemplate.ts"
import {
  describeOptionsSource,
  parseOutputOptions,
  type ShownOptions,
  shownOptions,
} from "../domain/boilerplate/options.ts"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"
import { type Held, hold, reveal, visible } from "./held.ts"
import { fieldLabel } from "./label.ts"
import { LIMITS, type PartState, type ValueLine, type ValuePart } from "./protocol.ts"

export const toBlockId = Schema.decodeSync(BlockId)

export type Linked<A> =
  | { readonly _tag: "Ready"; readonly value: A }
  | { readonly _tag: "Waiting"; readonly outputs: ReadonlyMap<BlockId, string> }
  | {
      readonly _tag: "Failed"
      readonly error: string
      readonly cause?: "unrendered" | "outOfTime"
    }
  | { readonly _tag: "Rendering" }

export type ValueRender =
  | { readonly _tag: "Rendered"; readonly text: string }
  | { readonly _tag: "Failed"; readonly error: string }
  | { readonly _tag: "OutOfTime"; readonly error: string }

export interface LinkLookup {
  readonly field: (name: string) => Linked<Held<FieldValue>> | undefined
  readonly output: (block: BlockId, key: string) => Held<string> | "notRun" | undefined
  readonly sensitive?: (source: ReadSource) => boolean
  readonly render: (
    template: string,
    variables: Readonly<Record<string, unknown>>,
    field: string,
  ) => ValueRender | undefined
}

export type ReadSource =
  | { readonly _tag: "Field"; readonly name: string }
  | { readonly _tag: "Output"; readonly block: BlockId; readonly key: string }

function stringsIn(value: FieldValue): ReadonlyArray<string> {
  if (typeof value === "string") return [value]
  if (typeof value !== "object") return []
  return Array.isArray(value)
    ? value.flatMap(stringsIn)
    : Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)])
}

export const isLinked = (value: FieldValue): boolean => stringsIn(value).some(isTemplateString)

export function outputsReadBy(value: FieldValue): ReadonlyMap<BlockId, ReadonlySet<string>> {
  const read = new Map<BlockId, Set<string>>()
  for (const text of stringsIn(value).filter(isTemplateString))
    for (const { block, key } of outputsIn(text))
      read.set(block, (read.get(block) ?? new Set()).add(key))
  return read
}

export const namesRead = (value: FieldValue): ReadonlyArray<string> =>
  Array.from(
    new Set(
      stringsIn(value)
        .filter(isTemplateString)
        .flatMap((text) => [
          ...referencesIn(text, "boilerplate").flatMap((reference) =>
            reference._tag === "Input" ? [reference.path[0]!] : [],
          ),
          ...namesBeyondFill(text),
        ]),
    ),
  )

export function tooManyParts(value: FieldValue): string | undefined {
  const count = partsIn(shapeOf(value)).length
  return count > LIMITS.maxValues
    ? `holds ${count} parts in {{ }}, more than the ${LIMITS.maxValues} a value may hold.`
    : undefined
}

const WHY = {
  unclosed: "a `{{` with no `}}` after it",
  unpaired: "an `if`, `range`, `with`, `else` or `end` that doesn't pair",
} as const

export function linkProblems(fields: ReadonlyArray<Field>): ReadonlyArray<string> {
  const linked = new Map(
    fields.flatMap((field) =>
      field.default !== undefined && isLinked(field.default)
        ? [[field.name, field.default] as const]
        : [],
    ),
  )
  const unfillable = Array.from(linked).flatMap(([name, value]) => {
    const many = tooManyParts(value)
    if (many !== undefined) return [`The default of the field "${name}" ${many}`]
    for (const text of stringsIn(value)) {
      const part = unwrittenPart(text)
      if (part === undefined) continue
      const where = part.why === "unpaired" ? "" : ` at character ${part.at + 1}`
      return [`The default of the field "${name}" holds ${WHY[part.why]}${where}.`]
    }
    return []
  })
  if (unfillable.length > 0) return unfillable
  const names = new Set(fields.map((field) => field.name))
  const reads = new Map(
    fields.map((field): [string, ReadonlyArray<Step>] => [
      field.name,
      [
        ...namesRead(linked.get(field.name) ?? "").map((to): Step => ({ to, by: "default" })),
        ...Object.keys(field.showWhen ?? {}).map((to): Step => ({ to, by: "showWhen" })),
      ].filter(({ to }) => names.has(to)),
    ]),
  )
  return Array.from(linked.keys()).flatMap((name) => {
    const loop = loopFrom(name, reads)
    if (loop === undefined) return []
    const path = loop
      .map(({ to, by }, at) =>
        at === 0
          ? `"${to}"`
          : `${by === "default" ? "which reads" : "whose showWhen reads"} "${to}"`,
      )
      .join(", ")
    const why = loop.some(({ by }) => by === "showWhen")
      ? "a default can't read a field whose showWhen depends on it."
      : "a default can't read itself, or a field whose default reads it."
    return [`The default of the field "${name}" reads ${path}: ${why}`]
  })
}

function unwrittenPart(
  text: string,
): { readonly at: number; readonly why: keyof typeof WHY } | undefined {
  const open: string[] = []
  let paired = true
  for (const span of actionSpans(text)) {
    if (span._tag !== "Action") continue
    const word = CONTROL_WORD.exec(blankConstants(text.slice(span.codeStart, span.codeEnd)))?.[1]
    if (word === "else") paired &&= ["if", "range", "with"].includes(open.at(-1) ?? "")
    else if (word === "end") paired &&= open.pop() !== undefined
    else if (word !== undefined) open.push(word)
  }
  for (const action of templateActions(text, "boilerplate"))
    if (action._tag === "Unclosed") return { at: action.start, why: "unclosed" }
  return paired && open.length === 0 ? undefined : { at: 0, why: "unpaired" }
}

const CONTROL_WORD = /^\s*(if|range|with|define|block|else|end)\b/

interface Step {
  readonly to: string
  readonly by: "default" | "showWhen"
}

function loopFrom(
  name: string,
  reads: ReadonlyMap<string, ReadonlyArray<Step>>,
): ReadonlyArray<Step> | undefined {
  const seen = new Set<string>()
  const walk = (at: string, path: ReadonlyArray<Step>): ReadonlyArray<Step> | undefined => {
    for (const step of reads.get(at) ?? []) {
      if (at === name && step.by !== "default") continue
      if (step.to === name) return [...path, step]
      if (seen.has(step.to)) continue
      seen.add(step.to)
      const found = walk(step.to, [...path, step])
      if (found !== undefined) return found
    }
    return undefined
  }
  return walk(name, [])
}

export type PartSource =
  | { readonly _tag: "Field"; readonly path: ReadonlyArray<string> }
  | { readonly _tag: "Output"; readonly block: BlockId; readonly key: string }
  | { readonly _tag: "Computed"; readonly names: ReadonlyArray<string> }

export type Piece =
  | { readonly _tag: "Text"; readonly text: string }
  | {
      readonly _tag: "Part"
      readonly key: string
      readonly code: string
      readonly written: string
      readonly source: PartSource
    }

const CONTROL = /^(?:if|else|end|range|with|define|block|template|break|continue)\b/

export function piecesOf(text: string): ReadonlyArray<Piece> {
  const whole: ReadonlyArray<Piece> = [
    { _tag: "Part", key: `=${text}`, code: text, written: text, source: computedSource(text) },
  ]
  const pieces: Piece[] = []
  let at = 0
  let trimNext = false
  const pushText = (piece: string) => {
    const last = pieces.at(-1)
    if (last?._tag === "Text") pieces[pieces.length - 1] = { _tag: "Text", text: last.text + piece }
    else if (piece !== "") pieces.push({ _tag: "Text", text: piece })
  }
  const addText = (raw: string, trimEnd: boolean) => {
    let piece = trimNext ? raw.replace(/^[ \t\r\n]+/, "") : raw
    if (trimEnd) piece = piece.replace(/[ \t\r\n]+$/, "")
    pushText(piece)
  }
  const spans = Array.from(actionSpans(text))
  for (const [index, action] of Array.from(templateActions(text, "boilerplate")).entries()) {
    const span = spans[index]
    if (action._tag === "Unclosed" || span?._tag !== "Action") return whole
    const code = text.slice(span.codeStart, span.codeEnd).trim()
    if (CONTROL.test(code) || blankConstants(code).includes("$")) return whole
    addText(text.slice(at, action.start), action.trimBefore)
    at = action.end
    trimNext = action.trimAfter
    const { holds } = action
    switch (holds._tag) {
      case "Comment":
        break
      case "Constant":
        pushText(holds.text)
        break
      case "Input":
        pieces.push({
          _tag: "Part",
          key: `inputs.${holds.path.join(".")}`,
          code: `{{ ${code} }}`,
          written: action.written,
          source: { _tag: "Field", path: holds.path },
        })
        break
      case "Output":
        pieces.push({
          _tag: "Part",
          key: `outputs.${holds.block}.${holds.key}`,
          code: `{{ ${code} }}`,
          written: action.written,
          source: { _tag: "Output", block: holds.block, key: holds.key },
        })
        break
      case "If":
      case "Else":
      case "End":
      case "Other":
        return whole
    }
  }
  addText(text.slice(at), false)
  return pieces
}

const computedSource = (text: string): PartSource => ({
  _tag: "Computed",
  names: Array.from(
    new Set([
      ...referencesIn(text, "boilerplate").flatMap((reference) =>
        reference._tag === "Input" ? [reference.path[0]!] : [],
      ),
      ...namesBeyondFill(text),
    ]),
  ),
})

export function partLabel(source: PartSource): string {
  switch (source._tag) {
    case "Field": {
      const [name, ...keys] = source.path
      return [fieldLabel(name!), ...keys].join(".")
    }
    case "Output":
      return `${source.block}.${source.key}`
    case "Computed":
      return source.names.length === 0
        ? "Set automatically"
        : `Based on ${source.names.map(fieldLabel).join(", ")}`
  }
}

const ROOT_CHAIN = /(?<![\w$)\]])\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/g

function namesBeyondFill(text: string): ReadonlyArray<string> {
  const names: string[] = []
  for (const span of actionSpans(text)) {
    if (span._tag !== "Action") continue
    const code = text.slice(span.codeStart, span.codeEnd)
    for (const [, chain] of blankConstants(code).matchAll(ROOT_CHAIN)) {
      const [first, second] = chain!.split(".")
      if (first === "outputs") continue
      const name = first === "inputs" ? second : first
      if (name !== undefined && name !== "inputs" && !name.startsWith("__")) names.push(name)
    }
  }
  return names
}

function outputsIn(
  text: string,
): ReadonlyArray<{ readonly block: BlockId; readonly key: string; readonly guarded: boolean }> {
  return [
    ...referencesIn(text, "boilerplate").flatMap((reference) =>
      reference._tag === "Output" ? [{ ...reference, guarded: false }] : [],
    ),
    ...templateReferences(text).flatMap((reference) =>
      reference._tag === "Output"
        ? [{ block: reference.block, key: reference.key, guarded: reference.guarded }]
        : [],
    ),
  ]
}

export type Shape =
  | { readonly _tag: "Plain"; readonly value: FieldValue }
  | {
      readonly _tag: "Pieces"
      readonly index: number
      readonly text: string
      readonly pieces: ReadonlyArray<NumberedPiece>
    }
  | { readonly _tag: "List"; readonly items: ReadonlyArray<Shape> }
  | { readonly _tag: "Map"; readonly entries: ReadonlyArray<readonly [Shape, Shape]> }

export type NumberedPiece =
  | Extract<Piece, { readonly _tag: "Text" }>
  | (Extract<Piece, { readonly _tag: "Part" }> & { readonly at: number })

export function shapeOf(value: FieldValue): Shape {
  let next = 0
  let strings = 0
  const of = (at: FieldValue): Shape => {
    if (typeof at === "string")
      return isTemplateString(at)
        ? {
            _tag: "Pieces",
            index: strings++,
            text: at,
            pieces: piecesOf(at).map((piece): NumberedPiece =>
              piece._tag === "Text" ? piece : { ...piece, at: next++ },
            ),
          }
        : { _tag: "Plain", value: at }
    if (typeof at !== "object") return { _tag: "Plain", value: at }
    if (Array.isArray(at)) return { _tag: "List", items: at.map(of) }
    return {
      _tag: "Map",
      entries: Object.entries(at).map(([key, inner]) => [of(key), of(inner)] as const),
    }
  }
  return of(value)
}

export function partsIn(shape: Shape): ReadonlyArray<Extract<NumberedPiece, { _tag: "Part" }>> {
  switch (shape._tag) {
    case "Plain":
      return []
    case "Pieces":
      return shape.pieces.flatMap((piece) => (piece._tag === "Part" ? [piece] : []))
    case "List":
      return shape.items.flatMap(partsIn)
    case "Map":
      return shape.entries.flatMap(([key, inner]) => [...partsIn(key), ...partsIn(inner)])
  }
}

export type PartRead = {
  readonly at: number
  readonly key: string
  readonly written: string
  readonly source: PartSource
  readonly sensitive: boolean
} & (
  | {
      readonly comesTo: Linked<Held<string>>
      readonly entered?: undefined
    }
  | {
      readonly entered: Held<string>
      readonly comesTo?: undefined
    }
)

export interface TemplateRead {
  readonly value: Linked<Held<FieldValue>>
  readonly shape: Shape
  readonly parts: ReadonlyArray<PartRead>
  readonly kept: ReadonlySet<number>
  readonly rendered: boolean
}

export const NONE_ENTERED: ReadonlyMap<string, Held<string>> = new Map()

interface ReadOptions {
  readonly entered?: ReadonlyMap<string, Held<string>>
  readonly typed?: boolean
}

export function readTemplate(
  field: Field,
  value: FieldValue,
  lookup: LinkLookup,
  options: ReadOptions = {},
): TemplateRead {
  const shape = shapeOf(value)
  const many = tooManyParts(value)
  if (many !== undefined)
    return unread(
      value,
      options.typed === true
        ? { _tag: "Ready", value: hold(field.sensitive, shapeText(shape)) }
        : failed(many.replace(/\.$/, "")),
    )
  const reads = makeReads(lookup)
  let left = LIMITS.maxValuesChars
  let over = false
  const parts = partsIn(shape).map((part): PartRead => {
    const { at, key, written, source } = part
    const sensitive = readsSecret(part, reads)
    const own = options.entered?.get(part.key)
    if (own !== undefined)
      return { at, key, written, source, sensitive, entered: hold(sensitive, reveal(own)) }
    const comesTo = over ? TOO_LONG : partComesTo(field.name, part, reads, left)
    if (comesTo._tag === "Ready") left -= reveal(comesTo.value).length
    if (comesTo === TOO_LONG) over = true
    return { at, key, written, source, sensitive, comesTo }
  })
  const stands = new Map(parts.map((part) => [part.at, standsFor(part)]))
  const combined = combine(field, shape, stands, over, options.typed === true)
  const rendered = templatesIn(shape).length > combined.kept.size
  return { ...combined, rendered, shape, parts }
}

export function unread(value: FieldValue, comesTo: Linked<Held<FieldValue>>): TemplateRead {
  const shape = shapeOf(value)
  const all = new Set(templatesIn(shape).map((template) => template.index))
  return { value: comesTo, kept: all, rendered: false, shape, parts: [] }
}

function readsSecret(part: Extract<NumberedPiece, { _tag: "Part" }>, reads: Reads): boolean {
  const { sensitive: declared } = reads.lookup
  const { source } = part
  const fields =
    source._tag === "Field" ? [source.path[0]!] : source._tag === "Computed" ? source.names : []
  const outputs =
    source._tag === "Output" ? [source] : source._tag === "Computed" ? outputsIn(part.code) : []
  return (
    fields.some((name) => {
      if (declared?.({ _tag: "Field", name }) === true) return true
      const { read } = reads.field([name])
      return (
        read !== undefined &&
        (read._tag === "Waiting" ||
          read._tag === "Rendering" ||
          (read._tag === "Ready" && read.value.sensitive))
      )
    }) ||
    outputs.some(({ block, key }) => {
      if (declared?.({ _tag: "Output", block, key }) === true) return true
      const given = reads.output(block, key)
      return given === "notRun" || (given !== undefined && given.sensitive)
    })
  )
}

const standsFor = (part: PartRead): Linked<Held<string>> =>
  part.entered === undefined ? part.comesTo : { _tag: "Ready", value: part.entered }

interface Reads {
  readonly lookup: LinkLookup
  readonly field: (path: ReadonlyArray<string>) => {
    readonly read: Linked<Held<FieldValue>> | undefined
    readonly value?: FieldValue
  }
  readonly output: (block: BlockId, key: string) => Held<string> | "notRun" | undefined
}

function makeReads(lookup: LinkLookup): Reads {
  const fields = new Map<
    string,
    { read: Linked<Held<FieldValue>> | undefined; value?: FieldValue }
  >()
  const outputs = new Map<string, Held<string> | "notRun" | undefined>()
  return {
    lookup,
    field: (path) => {
      const key = JSON.stringify(path)
      const known = fields.get(key)
      if (known !== undefined) return known
      const [name, ...keys] = path
      const read = lookup.field(name!)
      const at = read?._tag === "Ready" ? valueAt(reveal(read.value), keys) : undefined
      const found = at === undefined ? { read } : { read, value: at }
      fields.set(key, found)
      return found
    },
    output: (block, key) => {
      const at = JSON.stringify([block, key])
      if (outputs.has(at)) return outputs.get(at)
      const given = lookup.output(block, key)
      outputs.set(at, given)
      return given
    },
  }
}

const failed = (why: string): Extract<Linked<never>, { _tag: "Failed" }> => ({
  _tag: "Failed",
  error: `The default ${why}.`,
})

/** A part the renderer could not render comes to none of its words, which may quote a secret. */
const UNRENDERED: Extract<Linked<never>, { _tag: "Failed" }> = {
  ...failed("could not be rendered"),
  cause: "unrendered",
}

const TOO_LONG = failed(
  `would come to more than ${LIMITS.maxValuesChars} characters, the most a form's values may hold`,
)

function partComesTo(
  field: string,
  part: Extract<NumberedPiece, { _tag: "Part" }>,
  reads: Reads,
  left: number,
): Linked<Held<string>> {
  const { code } = part
  const fills = unfilledPart(code, "boilerplate") === undefined
  const waiting = new Map<BlockId, string>()
  let sensitive = false
  const variables = new Map<string, FieldValue>()
  const given = new Map<BlockId, Map<string, string>>()
  for (const reference of referencesIn(code, "boilerplate")) {
    const read = readReference(reference, reads)
    if (read._tag === "Failed") return read
    if (read._tag === "Waiting") {
      for (const [block, key] of read.outputs) if (!waiting.has(block)) waiting.set(block, key)
      continue
    }
    if (read._tag === "Rendering") return read
    sensitive ||= read.sensitive
    if (reference._tag === "Input") variables.set(reference.path[0]!, read.root)
    else
      given.set(
        reference.block,
        (given.get(reference.block) ?? new Map()).set(reference.key, read.text),
      )
  }
  if (!fills) {
    for (const name of namesBeyondFill(code)) {
      if (variables.has(name)) continue
      const { read } = reads.field([name])
      // A name no field has may name what a loop or a `with` sets: the render decides.
      if (read === undefined) continue
      if (read._tag === "Failed") return failed(`reads "${name}", which has an error`)
      if (read._tag === "Rendering") return read
      if (read._tag === "Waiting") {
        for (const [block, key] of read.outputs) if (!waiting.has(block)) waiting.set(block, key)
        continue
      }
      sensitive ||= read.value.sensitive
      variables.set(name, reveal(read.value))
    }
    for (const { block, key, guarded } of outputsIn(code)) {
      if (given.get(block)?.has(key)) continue
      const output = reads.output(block, key)
      if (output === "notRun") {
        if (!waiting.has(block)) waiting.set(block, key)
        continue
      }
      if (output === undefined) {
        if (guarded) continue
        return failed(`reads .outputs.${block}.${key}, which ${block} did not give`)
      }
      sensitive ||= output.sensitive
      given.set(block, (given.get(block) ?? new Map()).set(key, reveal(output)))
    }
  }
  if (waiting.size > 0) return { _tag: "Waiting", outputs: waiting }
  if (fills) {
    const filled = fillWithin(
      code,
      {
        input: (path) => reads.field(path).value,
        output: (block, key) => {
          const output = reads.output(block, key)
          return output === undefined || output === "notRun" ? undefined : reveal(output)
        },
      },
      "boilerplate",
      left,
    )
    if (filled === undefined) return TOO_LONG
    return { _tag: "Ready", value: hold(sensitive, filled.value) }
  }
  const named = Object.fromEntries(variables)
  const rendered = reads.lookup.render(
    code,
    {
      ...named,
      inputs: named,
      outputs: Object.fromEntries(
        Array.from(given, ([block, keys]) => [block, Object.fromEntries(keys)]),
      ),
    },
    field,
  )
  if (rendered === undefined) return { _tag: "Rendering" }
  if (rendered._tag === "OutOfTime")
    return { _tag: "Failed", error: rendered.error, cause: "outOfTime" }
  if (rendered._tag === "Failed") return UNRENDERED
  if (rendered.text.length > left) return TOO_LONG
  return { _tag: "Ready", value: hold(sensitive, rendered.text) }
}

function readReference(
  reference: Reference,
  reads: Reads,
):
  | Extract<Linked<never>, { _tag: "Failed" | "Waiting" | "Rendering" }>
  | {
      readonly _tag: "Read"
      readonly sensitive: boolean
      readonly root: FieldValue
      readonly text: string
    } {
  if (reference._tag === "Output") {
    const given = reads.output(reference.block, reference.key)
    if (given === "notRun")
      return { _tag: "Waiting", outputs: new Map([[reference.block, reference.key]]) }
    if (given === undefined)
      return failed(`reads ${written(reference)}, which ${reference.block} did not give`)
    const text = reveal(given)
    return { _tag: "Read", sensitive: given.sensitive, root: text, text }
  }
  const name = reference.path[0]!
  const { read, value } = reads.field(reference.path)
  if (read === undefined)
    return failed(
      `reads ${written(reference)}, but no field of this form, or of the forms it reads, is named "${name}"`,
    )
  switch (read._tag) {
    case "Failed":
      return failed(`reads "${name}", which has an error`)
    case "Waiting":
    case "Rendering":
      return read
    case "Ready":
      if (value === undefined)
        return failed(`reads ${written(reference)}, which "${name}" doesn't hold`)
      return {
        _tag: "Read",
        sensitive: read.value.sensitive,
        root: reveal(read.value),
        text: templateText(value),
      }
  }
}

const written = (reference: Reference): string =>
  reference._tag === "Input"
    ? `.${reference.path.join(".")}`
    : `.outputs.${reference.block}.${reference.key}`

function combine(
  field: Field,
  shape: Shape,
  stands: ReadonlyMap<number, Linked<Held<string>>>,
  over: boolean,
  typed: boolean,
): Pick<TemplateRead, "value" | "kept"> {
  const kept = new Set<number>()
  if (over && !typed) return { value: TOO_LONG, kept }
  const waiting = new Map<BlockId, string>()
  let rendering = false
  let sensitive = field.sensitive
  for (const { index, pieces } of templatesIn(shape)) {
    const states = pieces.flatMap((piece) => (piece._tag === "Part" ? [stands.get(piece.at)!] : []))
    const fails = states.filter((state) => state._tag === "Failed")
    if (fails.length > 0) {
      const late = fails.find((state) => state.cause === "outOfTime")
      if (late !== undefined) return { value: late, kept }
      const read = fails.find((state) => state.cause === undefined)
      if (!typed && read !== undefined) return { value: read, kept }
      kept.add(index)
      continue
    }
    for (const state of states) {
      if (state._tag === "Waiting")
        for (const [block, key] of state.outputs) if (!waiting.has(block)) waiting.set(block, key)
      if (state._tag === "Rendering") rendering = true
    }
  }
  if (waiting.size > 0) return { value: { _tag: "Waiting", outputs: waiting }, kept }
  if (rendering) return { value: { _tag: "Rendering" }, kept }
  const textOf = (pieces: ReadonlyArray<NumberedPiece>): string =>
    pieces
      .map((piece) => {
        if (piece._tag === "Text") return piece.text
        const state = stands.get(piece.at)!
        if (state._tag !== "Ready") return ""
        sensitive ||= state.value.sensitive
        return reveal(state.value)
      })
      .join("")
  const made = (at: Shape): FieldValue => {
    switch (at._tag) {
      case "Plain":
        return at.value
      case "Pieces": {
        if (kept.has(at.index)) return at.text
        const text = textOf(at.pieces)
        if (!typed || !isTemplateString(text)) return text
        kept.add(at.index)
        return at.text
      }
      case "List":
        return at.items.map(made)
      case "Map":
        return Object.fromEntries(
          at.entries.map(([key, inner]) => [templateText(made(key)), made(inner)]),
        )
    }
  }
  const result = made(shape)
  if (stringsIn(result).reduce((chars, text) => chars + text.length, 0) > LIMITS.maxValuesChars) {
    if (!typed) return { value: TOO_LONG, kept }
    const all = new Set(templatesIn(shape).map((template) => template.index))
    return { value: { _tag: "Ready", value: hold(field.sensitive, shapeText(shape)) }, kept: all }
  }
  return {
    value: {
      _tag: "Ready",
      value: hold(sensitive, typeof result === "string" ? asType(field, result) : result),
    },
    kept,
  }
}

function shapeText(shape: Shape): FieldValue {
  switch (shape._tag) {
    case "Plain":
      return shape.value
    case "Pieces":
      return shape.text
    case "List":
      return shape.items.map(shapeText)
    case "Map":
      return Object.fromEntries(
        shape.entries.map(([key, inner]) => [templateText(shapeText(key)), shapeText(inner)]),
      )
  }
}

function templatesIn(shape: Shape): ReadonlyArray<Extract<Shape, { _tag: "Pieces" }>> {
  switch (shape._tag) {
    case "Plain":
      return []
    case "Pieces":
      return [shape]
    case "List":
      return shape.items.flatMap(templatesIn)
    case "Map":
      return shape.entries.flatMap(([key, inner]) => [...templatesIn(key), ...templatesIn(inner)])
  }
}

export function linesOf(read: TemplateRead): ReadonlyArray<ValueLine> {
  const parts = new Map(read.parts.map((part) => [part.at, part]))
  const lineParts = (shape: Shape): ReadonlyArray<ValuePart> => {
    switch (shape._tag) {
      case "Plain":
        return [{ _tag: "Text", text: templateText(shape.value) }]
      case "Pieces":
        if (read.kept.has(shape.index)) return [{ _tag: "Text", text: shape.text }]
        return shape.pieces.map((piece): ValuePart => {
          if (piece._tag === "Text") return piece
          const part = parts.get(piece.at)!
          return {
            _tag: "Part",
            key: piece.key,
            label: partLabel(piece.source),
            written: piece.written,
            sensitive: part.sensitive,
            state: partState(part),
          }
        })
      case "List":
      case "Map":
        return [{ _tag: "Text", text: templateText(shapeText(shape)) }]
    }
  }
  const { shape } = read
  switch (shape._tag) {
    case "List":
      return shape.items.map((item) => ({ value: lineParts(item) }))
    case "Map":
      return shape.entries.map(([key, inner]) => ({ key: lineParts(key), value: lineParts(inner) }))
    case "Plain":
    case "Pieces":
      return [{ value: lineParts(shape) }]
  }
}

function partState(part: PartRead): PartState {
  if (part.entered !== undefined) return { _tag: "Entered", value: visible(part.entered) }
  const { comesTo } = part
  switch (comesTo._tag) {
    case "Ready":
      return { _tag: "Ready", value: visible(comesTo.value) }
    case "Waiting": {
      const [block, key] = comesTo.outputs.entries().next().value!
      return { _tag: "Waiting", block, key }
    }
    case "Rendering":
      return { _tag: "Rendering" }
    case "Failed":
      return { _tag: "Failed" }
  }
}

export const linkedValue = (
  field: Field,
  value: FieldValue,
  lookup: LinkLookup,
): Linked<Held<FieldValue>> => readTemplate(field, value, lookup).value

function asType(field: Field, text: string): FieldValue {
  switch (field.type) {
    case "string":
    case "enum":
      return text
    case "int":
      return /^-?\d+$/.test(text) ? Number(text) : text
    case "float": {
      const number = text.trim() === "" ? Number.NaN : Number(text)
      return Number.isFinite(number) ? number : text
    }
    case "bool":
      return text === "true" ? true : text === "false" ? false : text
    case "list":
    case "map":
      return Result.getOrElse(decodeValue(text), () => text)
  }
}

const decodeValue = Schema.decodeUnknownResult(Schema.fromJsonString(FieldValue))

export const waitMessages = (
  outputs: ReadonlyMap<BlockId, string>,
  what: "default" | "value" | "options",
): ReadonlyArray<string> =>
  Array.from(outputs, ([block, key]) =>
    what === "options"
      ? `Waits for ${block} to run: the options are its output ${key}.`
      : `Waits for ${block} to run: the ${what} reads its output ${key}.`,
  )

export function linkedOptions(
  source: OptionsSource,
  output: LinkLookup["output"],
): Linked<ShownOptions> {
  const reference = { expression: "", blockId: source.block, outputName: source.output }
  const named = describeOptionsSource(reference)
  const block = toBlockId(source.block)
  const given = output(block, source.output)
  if (given === "notRun") return { _tag: "Waiting", outputs: new Map([[block, source.output]]) }
  if (given === undefined)
    return {
      _tag: "Failed",
      error: `The options come from ${named}, which the block did not give when it ran.`,
    }
  if (given.sensitive)
    return {
      _tag: "Failed",
      error: `The options come from ${named}, which is sensitive: a form shows its options, so they can't be a secret.`,
    }
  if (given.value.length > LIMITS.maxValuesChars)
    return {
      _tag: "Failed",
      error: `The options come from ${named}, which holds more than ${LIMITS.maxValuesChars} characters, more than a form's values may hold.`,
    }
  const parsed = parseOutputOptions(reference, given.value)
  return parsed.ok
    ? { _tag: "Ready", value: shownOptions(parsed.items) }
    : { _tag: "Failed", error: parsed.error }
}
