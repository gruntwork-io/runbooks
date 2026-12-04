/**
 * The options of a dropdown (`enum` `options`) or multi-select picker (`list`
 * `x-options`).
 *
 * An option is a string, shown and stored as it is, or `{ value, label }`,
 * shown as its label and stored as its value. A list of them can be written in
 * the YAML, or come from a block's output: an output reference such as
 * `{{ fromJson .outputs.list_regions.regions }}` whose output is a JSON array
 * of options.
 *
 * The boilerplate reader reads options written in the YAML with this module,
 * and the engine's form reads them from an output with it.
 */
import { Array as Arr } from "effect"
import type { ListedOptions } from "@runbooks/blocks-core/form"

/** An option with the text it is shown as. */
export interface OptionItem {
  value: string
  label: string
}

/** The block output a variable's options come from, as the YAML references it. */
export interface OptionsReference {
  /** The reference as written, e.g. `{{ fromJson .outputs.list_regions.regions }}`. */
  expression: string
  /** The block id as written. */
  blockId: string
  outputName: string
}

/**
 * A whole value that is just `{{ fromJson .outputs.<block>.<output> }}` or
 * `{{ .outputs.<block>.<output> }}`. The output name is an identifier, as the
 * template-reference extractor reads it (see document/templateReferences.ts).
 */
const OPTIONS_REFERENCE_RE =
  /^\s*\{\{-?\s*(?:fromJson\s+)?\.outputs\.([a-zA-Z0-9_-]+)\.(\w+)\s*-?\}\}\s*$/

/** The output a string of options refers to, or undefined when it isn't one output reference. */
export function parseOptionsReference(expression: string): OptionsReference | undefined {
  const match = OPTIONS_REFERENCE_RE.exec(expression)
  if (!match) return undefined
  return { expression: expression.trim(), blockId: match[1]!, outputName: match[2]! }
}

/**
 * One option as written: a string, or `{ value, label? }`. With `scalars`, a
 * number or boolean (what YAML makes of `1` or `true`) is taken as its string.
 */
function optionItem(raw: unknown, scalars = false): OptionItem | undefined {
  if (typeof raw === "string") return { value: raw, label: raw }
  if (scalars && (typeof raw === "number" || typeof raw === "boolean")) {
    return { value: String(raw), label: String(raw) }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const { value, label } = raw as { value?: unknown; label?: unknown }
    if (typeof value !== "string") return undefined
    if (label === undefined) return { value, label: value }
    return typeof label === "string" ? { value, label } : undefined
  }
  return undefined
}

/**
 * The options in a list written in the YAML, and the index of each entry
 * that isn't a string or `{ value, label }`. An enum's `options` has always
 * taken numbers and booleans as their strings (`scalars`); a list's
 * `x-options` hasn't.
 */
export function optionItemsOf(
  raw: readonly unknown[],
  scalars: boolean,
): { readonly items: ReadonlyArray<OptionItem>; readonly invalid: ReadonlyArray<number> } {
  const items: OptionItem[] = []
  const invalid: number[] = []
  raw.forEach((entry, index) => {
    const item = optionItem(entry, scalars)
    if (item) items.push(item)
    else invalid.push(index)
  })
  return { items, invalid }
}

/** Options as a field's view shows them: their values, and their labels by value when any differs. */
export interface ShownOptions {
  readonly options: ReadonlyArray<string>
  readonly optionLabels?: Readonly<Record<string, string>>
}

/** The labels of `items` by value, when any differs from its value: else none, each shown as its value. */
const labelsOf = (items: ReadonlyArray<OptionItem>): Record<string, string> | undefined =>
  items.some((item) => item.label !== item.value)
    ? Object.fromEntries(items.map((item) => [item.value, item.label]))
    : undefined

/** How a field's view shows `items`. */
export function shownOptions(items: ReadonlyArray<OptionItem>): ShownOptions {
  const labels = labelsOf(items)
  return { options: items.map((item) => item.value), ...(labels && { optionLabels: labels }) }
}

/** The options a field lists, `items` written in the YAML. */
export function listedOptions(items: Arr.NonEmptyReadonlyArray<OptionItem>): ListedOptions {
  const labels = labelsOf(items)
  return {
    _tag: "Listed",
    values: Arr.map(items, (item) => item.value),
    ...(labels && { labels }),
  }
}

/** What an output reference reads: the options, or why the output can't be used as them. */
export type OutputOptions = { ok: true; items: OptionItem[] } | { ok: false; error: string }

/** How an error about a variable's options names where they come from. */
export function describeOptionsSource(reference: OptionsReference): string {
  return `output "${reference.outputName}" of block "${reference.blockId}"`
}

const OPTIONS_SHAPE = 'a JSON array of strings or { "value", "label" } objects'

/**
 * The options in an output's value: a JSON array whose entries are strings or
 * `{ value, label }` objects. `undefined` is an output the block hasn't
 * produced. An empty array is a valid, empty list.
 */
export function parseOutputOptions(
  reference: OptionsReference,
  outputValue: string | undefined,
): OutputOptions {
  const source = describeOptionsSource(reference)
  if (outputValue === undefined) {
    return { ok: false, error: `The options come from ${source}, which hasn't been produced.` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(outputValue)
  } catch {
    return {
      ok: false,
      error: `The options come from ${source}, which must be ${OPTIONS_SHAPE}, but it isn't valid JSON.`,
    }
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      error: `The options come from ${source}, which must be ${OPTIONS_SHAPE}, but it is ${describeJson(parsed)}.`,
    }
  }
  const items: OptionItem[] = []
  for (const [index, entry] of parsed.entries()) {
    const item = optionItem(entry)
    if (!item) {
      return {
        ok: false,
        error: `The options come from ${source}, which must be ${OPTIONS_SHAPE}, but entry ${index + 1} is ${describeJson(entry)}.`,
      }
    }
    items.push(item)
  }
  return { ok: true, items }
}

/** A JSON value as an error message names it. */
function describeJson(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "an array"
  if (typeof value === "object") return "an object without a string value"
  return `a ${typeof value}`
}
