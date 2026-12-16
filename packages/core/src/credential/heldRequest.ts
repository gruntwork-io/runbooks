import { Option, Predicate, Redacted } from "effect"
import type { CredentialRequest } from "@runbooks/blocks-core/contract"
import {
  isSensitiveOutput,
  maskOutput,
  type OutputValue,
  revealOutput,
  sensitiveOutput,
} from "../domain/exec/outputValues.ts"

/** The same shape as `A`, with each string a plain or a sensitive one. */
export type Holding<A> = A extends string
  ? OutputValue
  : A extends Option.Option<infer B>
    ? Option.Option<Holding<B>>
    : A extends object
      ? { readonly [K in keyof A]: Holding<A[K]> }
      : A

/** A request whose strings are sensitive where they read a sensitive value: a read picks `revealRequest` or `maskRequest`. */
export type HeldRequest = Holding<CredentialRequest>

const isLeaf = (value: unknown): value is OutputValue =>
  typeof value === "string" ||
  (Redacted.isRedacted(value) && typeof Redacted.value(value) === "string")

const mapLeaves = (value: unknown, leaf: (value: OutputValue) => OutputValue): unknown => {
  if (isLeaf(value)) return leaf(value)
  if (Option.isOption(value)) return Option.map(value, (inner) => mapLeaves(inner, leaf))
  if (Array.isArray(value)) return value.map((item) => mapLeaves(item, leaf))
  if (Predicate.isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, mapLeaves(inner, leaf)]),
    )
  return value
}

/** For a provider, a plugin and a comparison, never for what a person or an agent reads. */
export const revealRequest = (held: HeldRequest): CredentialRequest =>
  mapLeaves(held, revealOutput) as CredentialRequest

export const maskRequest = (held: HeldRequest): CredentialRequest =>
  mapLeaves(held, maskOutput) as CredentialRequest

export const sensitiveValuesOf = (held: HeldRequest): ReadonlyArray<string> => {
  const found: string[] = []
  mapLeaves(held, (leaf) => {
    if (isSensitiveOutput(leaf)) {
      const value = Redacted.value(leaf)
      if (value !== "") found.push(value)
    }
    return leaf
  })
  return found
}

const MISMATCH = Symbol("mismatch")

const pairLeaves = (use: unknown, shown: unknown): unknown => {
  if (typeof use === "string") {
    if (typeof shown !== "string") return MISMATCH
    return use === shown ? use : sensitiveOutput(use)
  }
  if (Option.isOption(use)) {
    if (!Option.isOption(shown) || Option.isSome(use) !== Option.isSome(shown)) return MISMATCH
    if (Option.isNone(use) || Option.isNone(shown)) return use
    const inner = pairLeaves(use.value, shown.value)
    return inner === MISMATCH ? MISMATCH : Option.some(inner)
  }
  if (Array.isArray(use)) {
    if (!Array.isArray(shown) || shown.length !== use.length) return MISMATCH
    const items = use.map((item, at) => pairLeaves(item, shown[at]))
    return items.includes(MISMATCH) ? MISMATCH : items
  }
  if (Predicate.isObject(use)) {
    if (!Predicate.isObject(shown) || Array.isArray(shown) || Option.isOption(shown))
      return MISMATCH
    const keys = Object.keys(use)
    if (keys.length !== Object.keys(shown).length) return MISMATCH
    const entries: Array<readonly [string, unknown]> = []
    for (const key of keys) {
      if (!Object.hasOwn(shown, key)) return MISMATCH
      const inner = pairLeaves(use[key], shown[key])
      if (inner === MISMATCH) return MISMATCH
      entries.push([key, inner])
    }
    return Object.fromEntries(entries)
  }
  return typeof shown === typeof use ? use : MISMATCH
}

/**
 * `use` is what a sign-in takes and `shown` what the same props give with each sensitive value masked: a string that differs is held as sensitive, and one that is equal stays plain. A value that is not a string and differs keeps `use`'s. It is undefined when the two differ in shape.
 */
export const holdDifferences = (
  use: CredentialRequest,
  shown: CredentialRequest,
): HeldRequest | undefined => {
  const held = pairLeaves(use, shown)
  return held === MISMATCH ? undefined : (held as HeldRequest)
}

/** Holds each string of `use` that holds one of `values`, whatever the case, as sensitive. */
export const holdContaining = (
  use: CredentialRequest,
  values: ReadonlyArray<string>,
): HeldRequest => {
  const wanted = values.map((value) => value.trim().toLowerCase()).filter((value) => value !== "")
  return mapLeaves(use, (leaf) => {
    const text = revealOutput(leaf)
    const lowered = text.trim().toLowerCase()
    return wanted.some((value) => lowered.includes(value)) ? sensitiveOutput(text) : text
  }) as HeldRequest
}
