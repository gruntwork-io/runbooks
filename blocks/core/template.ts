/**
 * What a Go template a block renders reads of a run, and a render's failure
 * with the run's values taken out. Template and TemplateInline both render
 * one, and a block may not import another block's folder, so the two share
 * these here.
 */
import { Predicate, Redacted } from "effect"
import type { BlockOutputs, TaskValues, ViewInput } from "./contract.ts"
import type { FieldValue } from "./form.ts"

/**
 * What the template reads: each value at the top level and under `inputs`,
 * and each output under `outputs`, by block and key, as today's app gives
 * them. A value named `inputs` or `outputs` is only under `inputs`, so it
 * cannot hide either. A template writes files, so it gets every value,
 * a sensitive one too; the renderer gives each to the CLI as text, never as
 * a template.
 */
export function templateVariables(
  values: TaskValues,
  outputs: BlockOutputs,
): Record<string, unknown> {
  const inputs: Record<string, FieldValue> = {}
  for (const [name, value] of values) inputs[name] = Redacted.value(value)
  const read: Record<string, Record<string, string>> = {}
  for (const [block, keys] of outputs)
    read[block] = Object.fromEntries(
      Array.from(keys, ([key, value]) => [key, Redacted.value(value)]),
    )
  // `inputs` and `outputs` last, so a value of either name is only under `inputs`.
  return { ...inputs, inputs, outputs: read }
}

/**
 * What a template a read of view data renders reads (`ViewInput`), in the
 * shape `templateVariables` gives a run's: each value and output as every
 * client may see it, a sensitive one `<redacted>`, as data, never as a
 * template.
 */
export function viewTemplateVariables(
  input: Pick<ViewInput, "values" | "outputs">,
): Record<string, unknown> {
  // Entries, not assignment: a field named `__proto__` is a key like any other.
  const inputs = Object.fromEntries(input.values)
  const read = Object.fromEntries(
    Array.from(input.outputs, ([block, keys]) => [block, Object.fromEntries(keys)]),
  )
  return { ...inputs, inputs, outputs: read }
}

/** Each text in `value` as the CLI prints it: a map's keys too, a number's and a bool's. */
const textsOf = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : typeof value === "number" || typeof value === "boolean"
      ? [String(value)]
      : Array.isArray(value)
        ? value.flatMap(textsOf)
        : Predicate.isObject(value)
          ? Object.entries(value).flatMap(([key, item]) => [key, ...textsOf(item)])
          : []

/** Go's escape for each rune strconv.Quote writes as one. */
const GO_ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\u0007": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
}

/** A rune Go's strconv.IsPrint says is not printable: other than a letter, mark, number, punctuation, symbol or ASCII space. */
const UNPRINTABLE = /^(?! )[\p{C}\p{Z}]$/u

/** `text` as Go's strconv.Quote writes it, inside the quotes: as strconv's errors quote a value (`parsing "…"`). */
const goQuoted = (text: string): string =>
  Array.from(text, (rune) => {
    const escape = GO_ESCAPES[rune]
    if (escape !== undefined) return escape
    if (!UNPRINTABLE.test(rune)) return rune
    const code = rune.codePointAt(0) ?? 0
    const [mark, width] = code < 0x80 ? ["x", 2] : code <= 0xffff ? ["u", 4] : ["U", 8]
    return `\\${mark}${code.toString(16).padStart(width, "0")}`
  }).join("")

/**
 * `message` with each text of each value and output the run gave the
 * renderer replaced by `<redacted>`, as written and as Go quotes it. Every
 * one, a sensitive one or not: the run's values don't say which is which.
 * Where two overlap, or one holds another, all of both is replaced.
 */
export function withoutValues(message: string, values: TaskValues, outputs: BlockOutputs): string {
  const given = [
    ...Array.from(values.values(), (value) => textsOf(Redacted.value(value))),
    ...Array.from(outputs.values(), (keys) => Array.from(keys.values(), Redacted.value)),
  ].flat()
  const covered = Array.from({ length: message.length }, () => false)
  for (const text of new Set(given.flatMap((value) => [value, goQuoted(value)])))
    if (text.length > 0)
      for (let at = message.indexOf(text); at >= 0; at = message.indexOf(text, at + 1))
        covered.fill(true, at, at + text.length)
  let redacted = ""
  for (let at = 0; at < message.length; at++)
    if (covered[at] !== true) redacted += message[at]
    else if (covered[at - 1] !== true) redacted += "<redacted>"
  return redacted
}
