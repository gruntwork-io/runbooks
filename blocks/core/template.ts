import { Predicate, Redacted } from "effect"
import type { BlockOutputs, TaskReads, TaskValues, ViewInput } from "./contract.ts"

type Named = readonly (readonly [string, unknown])[]

/** Entries, not assignment: assigning to `__proto__` makes no key of that name. */
const variablesOf = (values: Named, outputs: Named): Record<string, unknown> => {
  const inputs = Object.fromEntries(values)
  return { ...inputs, inputs, outputs: Object.fromEntries(outputs) }
}

export const templateVariables = (
  values: TaskValues,
  outputs: BlockOutputs,
): Record<string, unknown> =>
  variablesOf(
    Array.from(values, ([name, value]) => [name, Redacted.value(value)]),
    Array.from(outputs, ([block, keys]) => [
      block,
      Object.fromEntries(Array.from(keys, ([key, value]) => [key, Redacted.value(value)])),
    ]),
  )

export const viewTemplateVariables = (
  input: Pick<ViewInput, "values" | "outputs">,
): Record<string, unknown> =>
  variablesOf(
    Array.from(input.values),
    Array.from(input.outputs, ([block, keys]) => [block, Object.fromEntries(keys)]),
  )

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

const UNPRINTABLE = /^(?! )[\p{C}\p{Z}]$/u

const goQuoted = (text: string): string =>
  Array.from(text, (rune) => {
    const escape = GO_ESCAPES[rune]
    if (escape !== undefined) return escape
    if (!UNPRINTABLE.test(rune)) return rune
    const code = rune.codePointAt(0) ?? 0
    const [mark, width] = code < 0x80 ? ["x", 2] : code <= 0xffff ? ["u", 4] : ["U", 8]
    return `\\${mark}${code.toString(16).padStart(width, "0")}`
  }).join("")

export function withoutSensitiveValues(
  message: string,
  { values, outputs, sensitive }: Pick<TaskReads, "values" | "outputs" | "sensitive">,
): string {
  const given = [
    ...Array.from(values, ([name, value]) =>
      sensitive.values.has(name) ? textsOf(Redacted.value(value)) : [],
    ),
    ...Array.from(outputs, ([block, keys]) =>
      Array.from(keys)
        .filter(([key]) => sensitive.outputs.get(block)?.has(key) === true)
        .map(([, value]) => Redacted.value(value)),
    ),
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
