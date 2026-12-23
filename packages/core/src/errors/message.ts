import { Predicate } from "effect"

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (Predicate.isObjectOrArray(err)) {
    try {
      return JSON.stringify(err)
    } catch {
      return "unserializable error"
    }
  }
  return String(err)
}
