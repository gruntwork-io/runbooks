import { Redacted } from "effect"

export type OutputValue = string | Redacted.Redacted<string>

export type OutputValues = Record<string, OutputValue>

export function sensitiveOutput(value: string): Redacted.Redacted<string> {
  return Redacted.make(value)
}

export function isSensitiveOutput(value: OutputValue): value is Redacted.Redacted<string> {
  return Redacted.isRedacted(value)
}

/** Never pass what this returns to anything that displays or logs it. */
export function revealOutput(value: OutputValue): string
export function revealOutput(value: OutputValue | undefined): string | undefined
export function revealOutput(value: OutputValue | undefined): string | undefined {
  return value !== undefined && isSensitiveOutput(value) ? Redacted.value(value) : value
}

/** What a client reads in place of a sensitive value. */
export const MASK = "<redacted>"

export function maskOutput(value: OutputValue): string {
  if (!isSensitiveOutput(value)) return value
  return revealOutput(value) === "" ? "" : MASK
}

export function revealOutputs(values: OutputValues): Record<string, string> {
  return mapValues(values, (value) => revealOutput(value))
}

export function maskOutputs(values: OutputValues): Record<string, string> {
  return mapValues(values, maskOutput)
}

export interface EncodedOutputValue {
  value: string
  sensitive: boolean
}

export type EncodedOutputValues = Record<string, EncodedOutputValue>

export function encodeOutputs(values: OutputValues): EncodedOutputValues {
  return mapValues(values, (value) => ({
    value: revealOutput(value),
    sensitive: isSensitiveOutput(value),
  }))
}

export function decodeOutputs(encoded: EncodedOutputValues): OutputValues {
  return mapValues(encoded, ({ value, sensitive }) => (sensitive ? sensitiveOutput(value) : value))
}

function mapValues<A, B>(record: Record<string, A>, f: (value: A) => B): Record<string, B> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, f(value)]))
}
