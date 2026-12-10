/**
 * Block output values.
 *
 * An output the script marked `sensitive:`, and the secret credentials an auth
 * block publishes (AwsAuth's secret key and session token, GitAuth's token),
 * are carried as an Effect `Redacted` rather than a string. `String()`, template literals, `JSON.stringify` and
 * Node's inspect all print it as `<redacted>`, and the type checker rejects
 * using it where a string is expected. So a consumer that forgets about
 * sensitive outputs shows `<redacted>`, not the secret.
 *
 *  - `revealOutput` returns the real value.
 *  - `maskOutput` returns what to show: the value, or `<redacted>` for a
 *    sensitive one (unless it's empty).
 */

import { Redacted } from "effect"

/** A block output's value: a plain string, or a `Redacted` if the script marked it sensitive. */
export type OutputValue = string | Redacted.Redacted<string>

/** A block's outputs by key. */
export type OutputValues = Record<string, OutputValue>

/** Wrap a sensitive value: one the script marked `sensitive:`, or an auth block's secret credential. */
export function sensitiveOutput(value: string): Redacted.Redacted<string> {
  return Redacted.make(value)
}

/** Whether the script marked this output `sensitive:`. */
export function isSensitiveOutput(value: OutputValue): value is Redacted.Redacted<string> {
  return Redacted.isRedacted(value)
}

/**
 * The real value, for a consumer that uses it rather than shows it (template
 * rendering, credential detection, copying one value, comparing it). Never
 * pass the result to anything that displays or logs it. A missing output
 * (`undefined`) passes through.
 */
export function revealOutput(value: OutputValue): string
export function revealOutput(value: OutputValue | undefined): string | undefined
export function revealOutput(value: OutputValue | undefined): string | undefined {
  return value !== undefined && isSensitiveOutput(value) ? Redacted.value(value) : value
}

/**
 * The text to show for an output: its value, or `<redacted>` if it's
 * sensitive. An empty sensitive value shows as empty. That reveals nothing,
 * and it keeps what a display render decides the same as the real render:
 * `{{ if .outputs.a.token }}` takes the same branch with either.
 */
export function maskOutput(value: OutputValue): string {
  if (!isSensitiveOutput(value)) return value
  return revealOutput(value) === "" ? "" : "<redacted>"
}

/** `revealOutput` for each of a block's outputs. */
export function revealOutputs(values: OutputValues): Record<string, string> {
  return mapValues(values, (value) => revealOutput(value))
}

/** `maskOutput` for each of a block's outputs. */
export function maskOutputs(values: OutputValues): Record<string, string> {
  return mapValues(values, maskOutput)
}

/** One output in a form structured clone copies: a `Redacted` sent as is arrives as `{}`. */
export interface EncodedOutputValue {
  value: string
  sensitive: boolean
}

/** A block's outputs as they cross IPC (see EncodedOutputValue). */
export type EncodedOutputValues = Record<string, EncodedOutputValue>

/** Flatten outputs to send over IPC. */
export function encodeOutputs(values: OutputValues): EncodedOutputValues {
  return mapValues(values, (value) => ({
    value: revealOutput(value),
    sensitive: isSensitiveOutput(value),
  }))
}

/** Rebuild outputs received over IPC, wrapping the sensitive ones again. */
export function decodeOutputs(encoded: EncodedOutputValues): OutputValues {
  return mapValues(encoded, ({ value, sensitive }) => (sensitive ? sensitiveOutput(value) : value))
}

function mapValues<A, B>(record: Record<string, A>, f: (value: A) => B): Record<string, B> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, f(value)]))
}
