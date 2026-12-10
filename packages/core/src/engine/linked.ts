/**
 * A form's templates: a value that holds `{{ }}`, which a person or an
 * agent typed, or a default the runbook wrote (`Field.default`). It reads
 * the form's other fields by name, as boilerplate does (`{{ .Name }}`, or
 * `{{ .inputs.Name }}`), those of the forms its block reads, and other
 * blocks' outputs, and renders as boilerplate renders it: Go's templates
 * with boilerplate's functions, `shell` off. The fill renders what it
 * fills (fill.ts): a reference, and `if`, `else if`, `else` and `end` with
 * `eq` and `ne`. The boilerplate renderer renders the rest
 * (`LinkLookup.render`). While a field holds a template, it gives what the
 * template comes to now: a value, a wait for a block that has not run or
 * for the renderer, or why it can't.
 *
 * A template is in parts (`piecesOf`): its text, and each action that
 * reads a value, or, for one that calls a function or holds a
 * conditional, a loop or a variable, the whole of it, as today's app
 * splits it. A value entered in place of a part stands for it, and for
 * each other part of the field that reads the same (`Piece.key`), as
 * today's chips do (`TemplateRead`).
 */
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

/** A block id as the boilerplate reader wrote it (`OptionsSource.block`), as valueTemplate.ts reads one. */
export const toBlockId = Schema.decodeSync(BlockId)

/** What a template, or a field's options from an output, come to now. */
export type Linked<A> =
  | { readonly _tag: "Ready"; readonly value: A }
  /** It reads an output of each of these blocks, which have not run, by the key it reads first. */
  | { readonly _tag: "Waiting"; readonly outputs: ReadonlyMap<BlockId, string> }
  /**
   * It never can as things stand: a reference names nothing, or an output
   * its block did not give. `cause` "unrendered": the renderer could not
   * render a part, so the string that holds it is kept as written
   * (`combine`), a default's as a typed value's, as today's app keeps one;
   * its `error` reaches nobody. `cause` "outOfTime": the renderer was
   * stopped at the time the part had (`ValueRender`), and `error`, the
   * field's error whatever it holds, says so.
   */
  | {
      readonly _tag: "Failed"
      readonly error: string
      readonly cause?: "unrendered" | "outOfTime"
    }
  /** The boilerplate renderer renders a part of it, and has not answered yet. */
  | { readonly _tag: "Rendering" }

/**
 * What the boilerplate renderer made of a template: its text, or why it
 * could not render it; or that it was stopped at the time the template
 * had, `error` saying so in the engine's words, none of the renderer's.
 */
export type ValueRender =
  | { readonly _tag: "Rendered"; readonly text: string }
  | { readonly _tag: "Failed"; readonly error: string }
  | { readonly _tag: "OutOfTime"; readonly error: string }

/** What a template reads. */
export interface LinkLookup {
  /** A field, by name, as a reference to it reads it; undefined for a name no field has. */
  readonly field: (name: string) => Linked<Held<FieldValue>> | undefined
  /** An output its block gave; `notRun` while the block is not done; undefined once it is done without it. */
  readonly output: (block: BlockId, key: string) => Held<string> | "notRun" | undefined
  /**
   * Whether what `source` names is a secret whatever it holds now, waiting
   * or empty too: a sensitive field, or an output its block declares
   * sensitive. Absent, only what it holds says.
   */
  readonly sensitive?: (source: ReadSource) => boolean
  /**
   * What the boilerplate renderer made of `template` with `variables`, or
   * undefined while it renders: asking for one it has not rendered starts it.
   * `field` names the field whose value or default holds it, whose renders
   * share a preview's time between them. `secret`: `variables` hold a
   * sensitive value.
   */
  readonly render: (
    template: string,
    variables: Readonly<Record<string, unknown>>,
    field: string,
    secret?: boolean,
  ) => ValueRender | undefined
}

/** What a template may read: a field, by name, or a block's output. */
export type ReadSource =
  | { readonly _tag: "Field"; readonly name: string }
  | { readonly _tag: "Output"; readonly block: BlockId; readonly key: string }

/** Each string in a value: itself, a list's items, a map's keys and values, nested. */
function stringsIn(value: FieldValue): ReadonlyArray<string> {
  if (typeof value === "string") return [value]
  if (typeof value !== "object") return []
  return Array.isArray(value)
    ? value.flatMap(stringsIn)
    : Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)])
}

/** Whether a value is a template: a `{{ }}` in it, its items, or its keys or values. */
export const isLinked = (value: FieldValue): boolean => stringsIn(value).some(isTemplateString)

/**
 * Each output a template reads, anywhere in it, by block: the fill's
 * references, and those in an action only the boilerplate renderer renders.
 */
export function outputsReadBy(value: FieldValue): ReadonlyMap<BlockId, ReadonlySet<string>> {
  const read = new Map<BlockId, Set<string>>()
  for (const text of stringsIn(value).filter(isTemplateString))
    for (const { block, key } of outputsIn(text))
      read.set(block, (read.get(block) ?? new Set()).add(key))
  return read
}

/** The fields of its own form a template reads by name, each once, in order. */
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

/**
 * Why `value` holds too many parts for a value (`LIMITS.maxValues`, the
 * parts one SetValues may enter), or undefined when it does not: each part
 * is read, and may be rendered, on its own, and a view lists each.
 */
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

/**
 * Why the form cannot hold its fields' linked defaults: for each field in
 * order, one whose default never renders, as written: a `{{` left open,
 * or Go's control actions that don't pair (`unwrittenPart`); then each
 * that reads itself, by name or through the fields it reads, their
 * defaults or their `showWhen`: a field's readers get its default while
 * its `showWhen` hides it (form.ts), so a default that reads it reads what
 * decides that too. A function or a pipe is no problem: the boilerplate
 * renderer renders it, as it renders one typed. Nothing is quoted of a
 * default, which may be a secret, but the character it goes wrong at.
 */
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

/**
 * Why `text` never renders, whatever it reads, at the index of its `{{`:
 * a `{{` with no `}}`, or, at 0, Go's control actions that don't pair:
 * each `if`, `range`, `with`, `define` and `block` ended by its `end`,
 * and each `else` inside an `if`, `range` or `with`.
 */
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

/** The control word an action's code starts with, of those that open, go on or end a block. */
const CONTROL_WORD = /^\s*(if|range|with|define|block|else|end)\b/

/** A field a field reads: by its default, or by its `showWhen`. */
interface Step {
  readonly to: string
  readonly by: "default" | "showWhen"
}

/**
 * The fields `name` reads, one after another, back to `name`, its default
 * first, or undefined if none leads back. Each step names how the field
 * before reads the next (`by`).
 */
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

// ---------------------------------------------------------------------------
// A template's parts
// ---------------------------------------------------------------------------

/** What a part reads, which names it: a field, a block's output, or, for one that computes, the fields it uses. */
export type PartSource =
  /** `.Name`, `.inputs.Name`, or a map field's key: `.Tags.env`. */
  | { readonly _tag: "Field"; readonly path: ReadonlyArray<string> }
  | { readonly _tag: "Output"; readonly block: BlockId; readonly key: string }
  /** A function or a pipe, or a whole template with a conditional, a loop or a variable. */
  | { readonly _tag: "Computed"; readonly names: ReadonlyArray<string> }

/** One piece of a template string: text as it renders, or a part, which renders on its own. */
export type Piece =
  | { readonly _tag: "Text"; readonly text: string }
  | {
      readonly _tag: "Part"
      /**
       * What a value entered in its place is kept under, which each part
       * that reads the same shares: `inputs.<path>` for a field,
       * `outputs.<block>.<key>` for an output, `=<string>` for a whole
       * string, as today's chips key them (`chipKey`, `wholeValueKey`).
       */
      readonly key: string
      /** What renders the part alone: one action, or the whole string. */
      readonly code: string
      /** The part as written. */
      readonly written: string
      readonly source: PartSource
    }

/** The first word of an action that makes the actions around it one: Go's control actions. */
const CONTROL = /^(?:if|else|end|range|with|define|block|template|break|continue)\b/

/**
 * `text`, a template string, in pieces: the text between its actions, with
 * the white space a trim marker trims taken out, a constant's text, and a
 * part for each action that reads a value. A comment is nothing, and text
 * next to text is one piece. A string with a function or a pipe, a control
 * action (`if`, `range`, `with`, ...), a variable (`$x`), or a `{{` left
 * open is one part, the whole string, as today's app shows a "computed"
 * value as one chip (parseTemplateValue).
 */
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

/** What the window calls a part: its field's label, `<block>.<key>`, or what it is based on. */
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

/**
 * A field chain from the template's root in an action the fill does not
 * evaluate: `.Name.key`, not `$x.Name` or `(...).Name`, with Go's string
 * and character constants blanked so a name in one is not read.
 */
const ROOT_CHAIN = /(?<![\w$)\]])\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/g

/**
 * The fields by name each action the fill does not evaluate reads: the
 * first name of each root field chain, or the one after `.inputs`. One may
 * name no field, as `.Name` inside a `range` names an item's: the render
 * then decides.
 */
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

/** Each output `text` reads: the fill's references, and those any other action of it reads. */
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

// ---------------------------------------------------------------------------
// What a template comes to
// ---------------------------------------------------------------------------

/**
 * A value with each template string in it as its pieces, each part with
 * its place (`at`), counted through the value in order: a string, a list's
 * items, a map's keys and values, nested.
 */
export type Shape =
  | { readonly _tag: "Plain"; readonly value: FieldValue }
  | {
      readonly _tag: "Pieces"
      /** Its place among the value's template strings, from 0. */
      readonly index: number
      /** The string as written. */
      readonly text: string
      readonly pieces: ReadonlyArray<NumberedPiece>
    }
  | { readonly _tag: "List"; readonly items: ReadonlyArray<Shape> }
  | { readonly _tag: "Map"; readonly entries: ReadonlyArray<readonly [Shape, Shape]> }

export type NumberedPiece =
  | Extract<Piece, { readonly _tag: "Text" }>
  | (Extract<Piece, { readonly _tag: "Part" }> & { readonly at: number })

/** `value` as its shape, its parts numbered from 0. */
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

/** Each part of a shape, in order. */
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

/** A part of a template, as `readTemplate` read it. */
export type PartRead = {
  readonly at: number
  /** What a value entered in its place is kept under (`Piece.key`). */
  readonly key: string
  readonly written: string
  readonly source: PartSource
  /** It may read a secret (`readsSecret`). */
  readonly sensitive: boolean
} & (
  | {
      /** What it links to comes to now. */
      readonly comesTo: Linked<Held<string>>
      readonly entered?: undefined
    }
  | {
      /**
       * The value entered in its place, which it stands for: a secret when
       * the part may read one. The part is not read for it, nor rendered.
       */
      readonly entered: Held<string>
      readonly comesTo?: undefined
    }
)

/** A template as a field holds it, read. */
export interface TemplateRead {
  /** What it comes to: each part as it comes to, or as entered, made the field's type. */
  readonly value: Linked<Held<FieldValue>>
  readonly shape: Shape
  /** Each part, by `at`. */
  readonly parts: ReadonlyArray<PartRead>
  /**
   * The template strings a typed value keeps as typed (`ReadOptions.typed`),
   * by their `index`: each with a part that can't render, or that comes to
   * text still holding a `{{ }}`.
   */
  readonly kept: ReadonlySet<number>
  /** Some template string of it renders: one a typed value does not keep as typed. */
  readonly rendered: boolean
}

/** No part has a value entered in its place. */
export const NONE_ENTERED: ReadonlyMap<string, Held<string>> = new Map()

/** How `readTemplate` reads a template. */
interface ReadOptions {
  /** The value entered in place of the parts, by their `key`, which each stands for. */
  readonly entered?: ReadonlyMap<string, Held<string>>
  /**
   * A value a person or agent typed, not a default: a string of it that
   * can't render, or comes to text that still holds a `{{ }}`, stays as
   * typed, as today's app keeps it (`resolveInputTemplates`).
   */
  readonly typed?: boolean
}

/**
 * What `value`, a template `field` holds, comes to now, from `lookup`, each
 * part that has a value entered in its place (`entered`, by `key`) standing
 * for that: its parts rendered, then made the field's type, held sensitive
 * if the field is or any value it read is. It waits while a part reads an
 * output of a block that has not run, or a field it reads waits, and while
 * the renderer renders a part; it fails while a reference names nothing,
 * or an output its block did not give, and when it would come to more
 * than `LIMITS.maxValuesChars` characters, its strings together. A string
 * with a part the renderer can't render is kept as written (`combine`). Each value it reads is read once, however often it
 * names it, and it stops at that bound, so neither ever holds more.
 */
export function readTemplate(
  field: Field,
  value: FieldValue,
  lookup: LinkLookup,
  options: ReadOptions = {},
): TemplateRead {
  const shape = shapeOf(value)
  const many = tooManyParts(value)
  if (many !== undefined)
    // Not one read: a typed value is as typed, a default fails (`linkProblems` refuses it first).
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
    // What is typed in place of a secret is one too, from a person, an agent or a saved session.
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

/** `value`, a template, read as nothing: it comes to `comesTo`, each string of it as written. */
export function unread(value: FieldValue, comesTo: Linked<Held<FieldValue>>): TemplateRead {
  const shape = shapeOf(value)
  const all = new Set(templatesIn(shape).map((template) => template.index))
  return { value: comesTo, kept: all, rendered: false, shape, parts: [] }
}

/**
 * Whether `part` may read a secret: a field or an output it reads is
 * declared one (`LinkLookup.sensitive`), holds one, or is not known yet,
 * as one that waits for its block or renders may come to one. A field it
 * reads that has an error holds nothing, so only its declaration counts.
 */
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

/** The part as it stands in the value: what was entered in its place, else what it comes to. */
const standsFor = (part: PartRead): Linked<Held<string>> =>
  part.entered === undefined ? part.comesTo : { _tag: "Ready", value: part.entered }

/** What a part of `field` reads, once each: the field it names at each path, and each output. */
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

/** What a part the renderer could not render comes to: nothing of the renderer's words, which may quote a secret. */
const UNRENDERED: Extract<Linked<never>, { _tag: "Failed" }> = {
  ...failed("could not be rendered"),
  cause: "unrendered",
}

/** What a template that would come to more than the most a form's values may hold comes to. */
const TOO_LONG = failed(
  `would come to more than ${LIMITS.maxValuesChars} characters, the most a form's values may hold`,
)

/**
 * What one part of `field`'s template comes to, from `reads`, at most
 * `left` characters: each value it reads first, then the fill's text of
 * it, or the renderer's.
 */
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
  /** The fields the renderer gets, by name: each one the part reads that holds a value. */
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
    sensitive,
  )
  if (rendered === undefined) return { _tag: "Rendering" }
  if (rendered._tag === "OutOfTime")
    return { _tag: "Failed", error: rendered.error, cause: "outOfTime" }
  if (rendered._tag === "Failed") return UNRENDERED
  if (rendered.text.length > left) return TOO_LONG
  return { _tag: "Ready", value: hold(sensitive, rendered.text) }
}

/** What a reference the fill evaluates reads, as `partComesTo` takes it. */
function readReference(
  reference: Reference,
  reads: Reads,
):
  | Extract<Linked<never>, { _tag: "Failed" | "Waiting" | "Rendering" }>
  | {
      readonly _tag: "Read"
      readonly sensitive: boolean
      /** The field it names, whole, as the renderer gets it. */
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

/** A reference as a message names it: `.Name`, `.Tags.env`, or `.outputs.<block>.<key>`. */
const written = (reference: Reference): string =>
  reference._tag === "Input"
    ? `.${reference.path.join(".")}`
    : `.outputs.${reference.block}.${reference.key}`

/**
 * The value `shape` makes with each part as it stands (`stands`): a
 * failure first, in order, then the blocks its parts wait for, then the
 * renderer, then the value, made the field's type, held sensitive if the
 * field is or any part is. A string with a part the renderer could not
 * render (`unrendered`) is as written instead (`kept`), a default's as a
 * typed value's, as today's app keeps one. For a `typed` value, a string
 * with a part that failed otherwise, or that comes to text still holding
 * a `{{ }}`, is as typed too, and fails nothing. A part the renderer was
 * stopped for at its time (`outOfTime`) fails the value, typed or not.
 */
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
      // Typed or a default: never as written, which would look like a part that can't render.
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
  // Its parts stopped at the bound; its text, its items, keys and values together may not pass it either.
  if (stringsIn(result).reduce((chars, text) => chars + text.length, 0) > LIMITS.maxValuesChars) {
    if (!typed) return { value: TOO_LONG, kept }
    // A typed value is within it as typed: the whole of it stays so.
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

/** The value a shape is of, as written. */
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

/** Each template string of a shape, in order. */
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

/**
 * `read`, a field's template, in lines of parts as a view shows it
 * (`FieldView.parts`): one for a string, each of a list's items, or each
 * of a map's entries. A string a typed value keeps as typed is its text,
 * and so is a list's or map's within an item.
 */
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

/** Where a part is, as a view shows it: the value entered in its place, else what it comes to. */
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

/**
 * What `field`'s template comes to now (`readTemplate`), with no part
 * entered.
 */
export const linkedValue = (
  field: Field,
  value: FieldValue,
  lookup: LinkLookup,
): Linked<Held<FieldValue>> => readTemplate(field, value, lookup).value

/**
 * `text`, what a template written as one string came to, as the field's
 * type takes it, as today's Template made it: a whole number, a number,
 * true or false, or a list or map as JSON. Text it doesn't read as one stays
 * text, which the field's check then refuses for its type.
 */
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

/** A list's or map's JSON as a form value, its depth checked (`FieldValue`). */
const decodeValue = Schema.decodeUnknownResult(Schema.fromJsonString(FieldValue))

/** Each output a field waits for, as one message for each block. */
export const waitMessages = (
  outputs: ReadonlyMap<BlockId, string>,
  what: "default" | "value" | "options",
): ReadonlyArray<string> =>
  Array.from(outputs, ([block, key]) =>
    what === "options"
      ? `Waits for ${block} to run: the options are its output ${key}.`
      : `Waits for ${block} to run: the ${what} reads its output ${key}.`,
  )

/**
 * What a field's options from an output (`OptionsSource`) come to, from
 * what its block gave (`LinkLookup.output`). The boilerplate reader took
 * the block's id from a `{{ .outputs.<block>.<key> }}`, so it is one.
 */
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
