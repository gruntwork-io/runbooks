import { Redacted } from "effect"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import { maskOutput } from "../domain/exec/outputValues.ts"
import type { OutputView } from "./protocol.ts"

export type Held<A> =
  | { readonly sensitive: false; readonly value: A }
  | { readonly sensitive: true; readonly value: Redacted.Redacted<A> }

export const hold = <A>(sensitive: boolean, value: A): Held<A> =>
  sensitive ? { sensitive, value: Redacted.make(value) } : { sensitive, value }

export const visible = <A>(
  held: Held<A>,
): { readonly _tag: "Shown"; readonly value: A } | { readonly _tag: "Hidden" } =>
  held.sensitive ? { _tag: "Hidden" } : { _tag: "Shown", value: held.value }

export const outputsView = (
  outputs: ReadonlyMap<string, Held<string>>,
): Record<string, OutputView> =>
  Object.fromEntries(Array.from(outputs, ([key, output]) => [key, visible(output)]))

export const reveal = <A>(held: Held<A>): A =>
  held.sensitive ? Redacted.value(held.value) : held.value

export const sameOutput = (a: Held<string> | undefined, b: Held<string> | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.sensitive === b.sensitive && reveal(a) === reveal(b)

export const sameOutputs = (
  a: ReadonlyMap<string, Held<string>>,
  b: ReadonlyMap<string, Held<string>>,
): boolean =>
  a.size === b.size && Array.from(a).every(([key, output]) => sameOutput(output, b.get(key)))

export const redacted = <A>(held: Held<A>): Redacted.Redacted<A> =>
  held.sensitive ? held.value : Redacted.make(held.value)

export const shownValue = <A extends FieldValue>(held: Held<A>): A | string =>
  held.sensitive ? maskOutput(Redacted.make(templateText(reveal(held)))) : held.value
