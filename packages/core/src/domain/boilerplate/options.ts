import { Array as Arr } from "effect"
import { actionSpans, outputNamed } from "../../document/valueTemplate.ts"
import { said } from "./said.ts"
import type { ListedOptions } from "@runbooks/blocks-core/form"

export interface OptionItem {
  value: string
  label: string
}

export interface OptionsReference {
  expression: string
  blockId: string
  outputName: string
}

export function parseOptionsReference(expression: string): OptionsReference | undefined {
  const written = expression.trim()
  const [span] = actionSpans(written)
  if (span?._tag !== "Action" || span.start !== 0 || span.end !== written.length) return undefined
  const code = written
    .slice(2, -2)
    .replace(/^-|-$/gu, "")
    .trim()
    .replace(/^fromJson\s+/u, "")
  const output = outputNamed(code)
  return output && { expression: written, blockId: output.block, outputName: output.key }
}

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

export interface ShownOptions {
  readonly options: ReadonlyArray<string>
  readonly optionLabels?: Readonly<Record<string, string>>
}

const labelsOf = (items: ReadonlyArray<OptionItem>): Record<string, string> | undefined =>
  items.some((item) => item.label !== item.value)
    ? Object.fromEntries(items.map((item) => [item.value, item.label]))
    : undefined

export function shownOptions(items: ReadonlyArray<OptionItem>): ShownOptions {
  const labels = labelsOf(items)
  return { options: items.map((item) => item.value), ...(labels && { optionLabels: labels }) }
}

export function listedOptions(items: Arr.NonEmptyReadonlyArray<OptionItem>): ListedOptions {
  const labels = labelsOf(items)
  return {
    _tag: "Listed",
    values: Arr.map(items, (item) => item.value),
    ...(labels && { labels }),
  }
}

export type OutputOptions = { ok: true; items: OptionItem[] } | { ok: false; error: string }

export function describeOptionsSource(reference: OptionsReference): string {
  return `output "${said(reference.outputName)}" of block "${said(reference.blockId)}"`
}

const OPTIONS_SHAPE = 'a JSON array of strings or { "value", "label" } objects'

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

function describeJson(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "an array"
  if (typeof value === "object") return "an object without a string value"
  return `a ${typeof value}`
}
