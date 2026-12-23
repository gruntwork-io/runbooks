import { Redacted } from "effect"

export type OutputValue = string | Redacted.Redacted<string>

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

export const MASK = "<redacted>"

export function maskOutput(value: OutputValue): string {
  if (!isSensitiveOutput(value)) return value
  return revealOutput(value) === "" ? "" : MASK
}
