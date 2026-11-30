/**
 * A form's linked defaults: a default that holds `{{ }}` (`Field.default`).
 * It reads the form's other fields by name, as boilerplate does
 * (`{{ .Name }}`, or `{{ .inputs.Name }}`), those of the forms its block
 * reads, and other blocks' outputs, with the conditionals the fill
 * evaluates (fill.ts). While a field holds its default as written, it gives
 * what the default comes to now: a value, a wait for a block that has not
 * run, or why it can't.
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
import { valueAt } from "../document/valueTemplate.ts"
import {
  describeOptionsSource,
  optionFields,
  parseOutputOptions,
} from "../domain/boilerplate/options.ts"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"
import { type Held, hold, reveal } from "./held.ts"
import { LIMITS } from "./protocol.ts"

/** A block id as the boilerplate reader wrote it (`OptionsSource.block`), as valueTemplate.ts reads one. */
export const toBlockId = Schema.decodeSync(BlockId)

/** What a linked default, or a field's options from an output, come to now. */
export type Linked<A> =
  | { readonly _tag: "Ready"; readonly value: A }
  /** It reads an output of each of these blocks, which have not run, by the key it reads first. */
  | { readonly _tag: "Waiting"; readonly outputs: ReadonlyMap<BlockId, string> }
  /** It never can as things stand: a reference names nothing, or an output its block did not give. */
  | { readonly _tag: "Failed"; readonly error: string }

/** What a linked default reads. */
export interface LinkLookup {
  /** A field, by name, as a reference to it reads it; undefined for a name no field has. */
  readonly field: (name: string) => Linked<Held<FieldValue>> | undefined
  /** An output its block gave; `notRun` while the block is not done; undefined once it is done without it. */
  readonly output: (block: BlockId, key: string) => Held<string> | "notRun" | undefined
}

/** Each string in a default: itself, a list's items, a map's keys and values, nested. */
function stringsIn(value: FieldValue): ReadonlyArray<string> {
  if (typeof value === "string") return [value]
  if (typeof value !== "object") return []
  return Array.isArray(value)
    ? value.flatMap(stringsIn)
    : Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)])
}

/** Whether a default is linked: a `{{ }}` in it, its items, or its keys or values. */
export const isLinked = (value: FieldValue): boolean => stringsIn(value).some(isTemplateString)

/** Each output a default reads, anywhere in it, by block. */
export function outputsReadBy(value: FieldValue): ReadonlyMap<BlockId, ReadonlySet<string>> {
  const read = new Map<BlockId, Set<string>>()
  for (const text of stringsIn(value))
    for (const reference of referencesIn(text, "boilerplate"))
      if (reference._tag === "Output")
        read.set(reference.block, (read.get(reference.block) ?? new Set()).add(reference.key))
  return read
}

/** The fields of its own form a default reads by name, each once, in order. */
const namesRead = (value: FieldValue): ReadonlyArray<string> =>
  Array.from(
    new Set(
      stringsIn(value).flatMap((text) =>
        referencesIn(text, "boilerplate").flatMap((reference) =>
          reference._tag === "Input" ? [reference.path[0]!] : [],
        ),
      ),
    ),
  )

const WHY = {
  unclosed: "a `{{` with no `}}` after it",
  action:
    "a `{{ }}` Runbooks can't fill in: a default may name a value, `{{ .Name }}`, `{{ .inputs.Name }}` or `{{ .outputs.<block>.<key> }}`, and use `if`, `else if`, `else` and `end`, with `eq` and `ne`; no other function or pipe",
  unpaired: "an `if`, `else` or `end` that doesn't pair",
} as const

/**
 * Why the form cannot hold its fields' linked defaults: for each field in
 * order, one whose default the fill can't fill in, then each that reads
 * itself, by name or through the fields it reads, their defaults or their
 * `showWhen`: a field's readers get its default while its `showWhen` hides
 * it (form.ts), so a default that reads it reads what decides that too.
 * Nothing is quoted of a default, which may be a secret, but the character
 * it goes wrong at.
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
    for (const text of stringsIn(value)) {
      const part = unfilledPart(text, "boilerplate")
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

/** A reference as a message names it: `.Name`, `.Tags.env`, or `.outputs.<block>.<key>`. */
const written = (reference: Reference): string =>
  reference._tag === "Input"
    ? `.${reference.path.join(".")}`
    : `.outputs.${reference.block}.${reference.key}`

/**
 * What `field`'s linked default comes to now, from `lookup`: its strings
 * filled in, then made the field's type, held sensitive if the field is or
 * any value it read is. It waits while an output it reads, anywhere in it,
 * is of a block that has not run, or a field it reads waits; it fails while
 * a reference names nothing, or an output its block did not give, and when
 * it would come to more than `LIMITS.maxValuesChars` characters, its
 * strings together. Each value it reads is read once, however often it
 * names it, and the fill stops at that bound, so neither ever holds more.
 */
export function linkedValue(
  field: Field,
  value: FieldValue,
  lookup: LinkLookup,
): Linked<Held<FieldValue>> {
  /** What each reference to a field reads, by its path: the field, and its value there as text. */
  const reads = new Map<string, { read: Linked<Held<FieldValue>> | undefined; text?: string }>()
  const readAt = (path: ReadonlyArray<string>) => {
    const key = JSON.stringify(path)
    const known = reads.get(key)
    if (known !== undefined) return known
    const [name, ...keys] = path
    const read = lookup.field(name!)
    const at = read?._tag === "Ready" ? valueAt(reveal(read.value), keys) : undefined
    const found = at === undefined ? { read } : { read, text: templateText(at) }
    reads.set(key, found)
    return found
  }
  /** What each output it reads gave, by its block and key. */
  const outputs = new Map<string, Held<string> | "notRun" | undefined>()
  const givenBy = (block: BlockId, key: string) => {
    const at = JSON.stringify([block, key])
    if (outputs.has(at)) return outputs.get(at)
    const given = lookup.output(block, key)
    outputs.set(at, given)
    return given
  }
  const waiting = new Map<BlockId, string>()
  let sensitive = field.sensitive
  const references = stringsIn(value).flatMap((text) => referencesIn(text, "boilerplate"))
  for (const reference of references) {
    if (reference._tag === "Output") {
      const given = givenBy(reference.block, reference.key)
      if (given === "notRun") {
        if (!waiting.has(reference.block)) waiting.set(reference.block, reference.key)
        continue
      }
      if (given === undefined)
        return failed(`reads ${written(reference)}, which ${reference.block} did not give`)
      sensitive ||= given.sensitive
      continue
    }
    const name = reference.path[0]!
    const { read, text } = readAt(reference.path)
    if (read === undefined)
      return failed(
        `reads ${written(reference)}, but no field of this form, or of the forms it reads, is named "${name}"`,
      )
    switch (read._tag) {
      case "Failed":
        return failed(`reads "${name}", which has an error`)
      case "Waiting":
        for (const [block, key] of read.outputs) if (!waiting.has(block)) waiting.set(block, key)
        continue
      case "Ready":
        if (text === undefined)
          return failed(`reads ${written(reference)}, which "${name}" doesn't hold`)
        sensitive ||= read.value.sensitive
    }
  }
  if (waiting.size > 0) return { _tag: "Waiting", outputs: waiting }
  let left = LIMITS.maxValuesChars
  let over = false
  const text = (raw: string): string => {
    const filled = fillWithin(
      raw,
      {
        input: (path) => readAt(path).text,
        output: (block, key) => {
          const given = givenBy(block, key)
          return given === undefined || given === "notRun" ? undefined : reveal(given)
        },
      },
      "boilerplate",
      left,
    )
    if (filled === undefined) {
      over = true
      return ""
    }
    left -= filled.value.length
    return filled.value
  }
  const filled = (at: FieldValue): FieldValue => {
    if (typeof at === "string") return text(at)
    if (typeof at !== "object") return at
    return Array.isArray(at)
      ? at.map(filled)
      : Object.fromEntries(Object.entries(at).map(([key, inner]) => [text(key), filled(inner)]))
  }
  const result = filled(value)
  if (over)
    return failed(
      `would come to more than ${LIMITS.maxValuesChars} characters, the most a form's values may hold`,
    )
  return {
    _tag: "Ready",
    value: hold(sensitive, typeof result === "string" ? asType(field, result) : result),
  }
}

const failed = (why: string): Linked<never> => ({ _tag: "Failed", error: `The default ${why}.` })

/**
 * `text`, what a default written as one string came to, as the field's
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
  what: "default" | "options",
): ReadonlyArray<string> =>
  Array.from(outputs, ([block, key]) =>
    what === "default"
      ? `Waits for ${block} to run: the default reads its output ${key}.`
      : `Waits for ${block} to run: the options are its output ${key}.`,
  )

/**
 * What a field's options from an output (`Field.optionsFrom`) come to, from
 * what its block gave (`LinkLookup.output`). The boilerplate reader took
 * the block's id from a `{{ .outputs.<block>.<key> }}`, so it is one.
 */
export function linkedOptions(
  source: OptionsSource,
  output: LinkLookup["output"],
): Linked<Pick<Field, "options" | "optionLabels">> {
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
    ? { _tag: "Ready", value: optionFields(parsed.items) }
    : { _tag: "Failed", error: parsed.error }
}
