import { Predicate, Redacted } from "effect"
import type { BlockOutputs, TaskReads, TaskValues, ViewInput } from "./contract.ts"
import type { FieldValue } from "./form.ts"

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
  return { ...inputs, inputs, outputs: read }
}

export function viewTemplateVariables(
  input: Pick<ViewInput, "values" | "outputs">,
): Record<string, unknown> {
  // Entries, not assignment: assigning to `__proto__` makes no key of that name.
  const inputs = Object.fromEntries(input.values)
  const read = Object.fromEntries(
    Array.from(input.outputs, ([block, keys]) => [block, Object.fromEntries(keys)]),
  )
  return { ...inputs, inputs, outputs: read }
}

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

export function withoutSensitiveValues(
  message: string,
  reads: Pick<TaskReads, "values" | "outputs" | "sensitive">,
): string {
  const { values, outputs, sensitive } = reads
  return withoutValues(
    message,
    new Map(Array.from(values).filter(([name]) => sensitive.values.has(name))),
    new Map(
      Array.from(outputs, ([block, keys]) => {
        const marked = sensitive.outputs.get(block)
        return [
          block,
          new Map(Array.from(keys).filter(([key]) => marked?.has(key) === true)),
        ] as const
      }),
    ),
  )
}
