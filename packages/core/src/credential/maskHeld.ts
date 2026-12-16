import { maskOutput, sensitiveOutput } from "../domain/exec/outputValues.ts"

/** A held value of this many characters or more is masked inside a longer text, one of fewer only as the whole text. */
export const MIN_SUBSTRING_LENGTH = 8

const REDACTED = maskOutput(sensitiveOutput("."))

const WHOLE = /^(\s*)[\s\S]*?(\s*)$/

/**
 * Masks a text, whatever its case: each occurrence of a value of `MIN_SUBSTRING_LENGTH` characters or more, and the whole text, less the space around it, when it is a shorter value, becomes `<redacted>`. A value is taken after its own trim.
 */
export const heldMasker = (values: ReadonlyArray<string>): ((text: string) => string) => {
  const wanted = Array.from(new Set(values.map((value) => value.trim()).filter((v) => v !== "")))
  const whole = new Set(
    wanted.filter((value) => value.length < MIN_SUBSTRING_LENGTH).map((v) => v.toLowerCase()),
  )
  const inside = wanted
    .filter((value) => value.length >= MIN_SUBSTRING_LENGTH)
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  const found = inside.length === 0 ? undefined : new RegExp(inside.join("|"), "giu")
  return (text) => {
    if (whole.has(text.trim().toLowerCase())) {
      const [, before = "", after = ""] = WHOLE.exec(text) ?? []
      return `${before}${REDACTED}${after}`
    }
    return found === undefined ? text : text.replace(found, () => REDACTED)
  }
}
