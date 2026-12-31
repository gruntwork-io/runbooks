import { Predicate } from "effect"
import type { BlockId, NameRead } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"
import { templateReferences } from "./templateReferences.ts"
import {
  actionSpans,
  blankConstants,
  DEFAULT_POLICY,
  type Reference,
  references,
  templateOf,
} from "./valueTemplate.ts"

export const fillReferences = (text: string): ReadonlyArray<Reference> =>
  references(templateOf(text, DEFAULT_POLICY)).flatMap(({ reference, asWritten }) =>
    asWritten ? [] : [reference],
  )

export function stringsIn(value: FieldValue): ReadonlyArray<string> {
  if (typeof value === "string") return [value]
  if (!Predicate.isObjectOrArray(value)) return []
  return Array.isArray(value)
    ? value.flatMap(stringsIn)
    : Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)])
}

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
          ...fillReferences(text).flatMap((reference) =>
            reference._tag === "Input" ? [reference.path[0]!] : [],
          ),
          ...namesBeyondFill(text),
        ]),
    ),
  )

export const nameReadsOf = (text: string): ReadonlyArray<NameRead> => [
  ...namesRead(text).map((name): NameRead => ({
    written: `.inputs.${name}`,
    source: { _tag: "Input", name },
  })),
  ...Array.from(outputsReadBy(text)).flatMap(([block, keys]) =>
    Array.from(keys, (key): NameRead => ({
      written: `.outputs.${block}.${key}`,
      source: { _tag: "Output", block, key },
    })),
  ),
]

const ROOT_CHAIN = /(?<![\w$)\]])\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/g

export function namesBeyondFill(text: string): ReadonlyArray<string> {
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

export function outputsIn(
  text: string,
): ReadonlyArray<{ readonly block: BlockId; readonly key: string; readonly guarded: boolean }> {
  return [
    ...fillReferences(text).flatMap((reference) =>
      reference._tag === "Output" ? [{ ...reference, guarded: false }] : [],
    ),
    ...templateReferences(text).flatMap((reference) =>
      reference._tag === "Output"
        ? [{ block: reference.block, key: reference.key, guarded: reference.guarded }]
        : [],
    ),
  ]
}
