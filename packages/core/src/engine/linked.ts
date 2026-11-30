/**
 * A form's linked defaults: a default that holds `{{ }}` (`Field.default`).
 * It reads the form's other fields by name, as boilerplate does
 * (`{{ .Name }}`, or `{{ .inputs.Name }}`), with the conditionals the fill
 * evaluates (fill.ts). While a field holds its default as written, it gives
 * what the default comes to now: a value, or why it can't. A default that
 * reads an output, or a field of another form, is not built yet.
 */
import { Result, Schema } from "effect"
import { type Field, FieldValue, templateText } from "@runbooks/blocks-core/form"
import { fillWithin, referencesIn, unfilledPart } from "../document/fill.ts"
import { valueAt } from "../document/valueTemplate.ts"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"
import { type Held, hold, reveal } from "./held.ts"
import { LIMITS } from "./protocol.ts"

/** What a linked default comes to now. */
export type Linked<A> =
  | { readonly _tag: "Ready"; readonly value: A }
  /** It never can as things stand: a value it reads is missing, or can't be filled in. */
  | { readonly _tag: "Failed"; readonly error: string }

/** What a linked default reads. */
export interface LinkLookup {
  /** A field of its form, by name, as a reference to it reads it. */
  readonly field: (name: string) => Linked<Held<FieldValue>> | undefined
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
 * order, one whose default the fill can't fill in; then each that reads an
 * output, or a name no field of the form has, which are not built yet;
 * then each that reads itself, by name or through the fields it reads.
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
  const notBuilt = Array.from(linked).flatMap(([name, value]) =>
    stringsIn(value)
      .flatMap((text) => referencesIn(text, "boilerplate"))
      .some((reference) => reference._tag === "Output" || !names.has(reference.path[0]!))
      ? [
          `The default of the field "${name}" reads other values with {{ }}, which is not built yet for an output or a field of another form: give it a plain value, or read only this form's fields.`,
        ]
      : [],
  )
  if (notBuilt.length > 0) return notBuilt
  const reads = new Map(
    Array.from(linked, ([name, value]) => [
      name,
      namesRead(value).filter((read) => linked.has(read)),
    ]),
  )
  return Array.from(linked.keys()).flatMap((name) => {
    const loop = loopFrom(name, reads)
    return loop === undefined
      ? []
      : [
          `The default of the field "${name}" reads ${loop.map((read) => `"${read}"`).join(", which reads ")}: a default can't read itself, or a field whose default reads it.`,
        ]
  })
}

/** The fields `name`'s default reads, one after another, back to `name`, or undefined if none leads back. */
function loopFrom(
  name: string,
  reads: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<string> | undefined {
  const seen = new Set<string>()
  const walk = (at: string, path: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
    for (const next of reads.get(at) ?? []) {
      if (next === name) return [...path, next]
      if (seen.has(next)) continue
      seen.add(next)
      const found = walk(next, [...path, next])
      if (found !== undefined) return found
    }
    return undefined
  }
  return walk(name, [])
}

/** A reference to a field as a message names it: `.Name`, `.Tags.env`. */
const written = (path: ReadonlyArray<string>): string => `.${path.join(".")}`

/**
 * What `field`'s linked default comes to now, from `lookup`: its strings
 * filled in, then made the field's type, held sensitive if the field is or
 * any value it read is. It fails while a field it reads fails, or doesn't
 * hold the key it reads, and when it would come to more than
 * `LIMITS.maxValuesChars` characters, its strings together. Each value it
 * reads is read once, however often it names it, and the fill stops at
 * that bound, so neither ever holds more. `linkProblems` refused a default
 * that reads an output, or a name no field of the form has.
 */
export function linkedValue(
  field: Field,
  value: FieldValue,
  lookup: LinkLookup,
): Linked<Held<FieldValue>> {
  /** What each reference reads, by its path: the field, and its value there as text. */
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
  let sensitive = field.sensitive
  const references = stringsIn(value).flatMap((text) => referencesIn(text, "boilerplate"))
  for (const reference of references) {
    if (reference._tag !== "Input") continue
    const { read, text } = readAt(reference.path)
    if (read === undefined) continue
    switch (read._tag) {
      case "Failed":
        return failed(`reads "${reference.path[0]}", whose default can't be filled in`)
      case "Ready":
        if (text === undefined)
          return failed(
            `reads ${written(reference.path)}, which "${reference.path[0]}" doesn't hold`,
          )
        sensitive ||= read.value.sensitive
    }
  }
  let left = LIMITS.maxValuesChars
  let over = false
  const text = (raw: string): string => {
    const filled = fillWithin(
      raw,
      { input: (path) => readAt(path).text, output: () => undefined },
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
