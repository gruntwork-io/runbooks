/**
 * Boilerplate variable validation.
 *
 * Enforces a field's validation rules, as readBoilerplateForm reads them or
 * a block gives them. The engine's form checks each value with this module,
 * so a value the window refuses also fails a runbook test.
 */

import type { RegexRule, Validation } from "@runbooks/blocks-core/form"
import { MAX_MATCH_WORK } from "./goRegex.ts"

/** The parts of a boilerplate variable that validateVariableValue reads. */
export interface ValidatableVariable {
  name: string
  required?: boolean
  validations?: readonly Validation[]
}

/**
 * Validates an email address
 * Uses a reasonable regex that catches most invalid emails without being overly strict
 */
export const isValidEmail = (value: string): boolean => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  return emailRegex.test(value)
}

/**
 * Validates a URL
 * Accepts http and https protocols
 */
export const isValidUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * Validates that a string contains only letters (a-z, A-Z)
 */
export const isAlpha = (value: string): boolean => {
  return /^[a-zA-Z]+$/.test(value)
}

/**
 * Validates that a string contains only digits (0-9)
 */
export const isDigit = (value: string): boolean => {
  return /^[0-9]+$/.test(value)
}

/**
 * Validates that a string contains only letters and numbers
 */
export const isAlphanumeric = (value: string): boolean => {
  return /^[a-zA-Z0-9]+$/.test(value)
}

/**
 * Validates a semantic version string (e.g., 1.2.3, v1.2.3, 1.0.0-alpha, 2.1.0+build)
 * Follows semver spec: https://semver.org/
 * Optionally allows a "v" prefix (common in git tags)
 */
export const isSemver = (value: string): boolean => {
  // Semver regex from https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
  // Modified to allow optional "v" or "V" prefix
  const semverRegex =
    /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
  return semverRegex.test(value)
}

/**
 * Whether a length is within a `length(min, max)` rule's bounds, as Boilerplate
 * checks them: a bound of 0 or less sets no limit.
 */
const isWithinLength = (length: number, min: number, max: number): boolean =>
  !(min > 0 && length < min) && !(max > 0 && length > max)

const encoder = new TextEncoder()

/**
 * A string's length as Boilerplate counts it for `length(min, max)`: in UTF-8
 * bytes, so `é` counts as 2.
 */
const byteLength = (value: string): number => encoder.encode(value).length

/**
 * Validates string length is within specified range, counted as Boilerplate counts it
 * @param value - The string to validate
 * @param min - Minimum length (inclusive; 0 or less for none)
 * @param max - Maximum length (inclusive; 0 or less for none)
 */
export const isValidLength = (value: string, min: number, max: number): boolean =>
  isWithinLength(byteLength(value), min, max)

/** What a `length` rule counts: a text's bytes, a list's items, a map's entries. */
type LengthUnit = "character" | "item" | "entry"

/**
 * The message for a value outside a `length(min, max)` rule's bounds, such as
 * "Must be 1 to 64 characters long" or, for a list, "Must have 1 to 3 items".
 * A rule's `min` is at most its `max` (`LengthRule`), so a `max` of 0 or less
 * leaves the rule no bound to name.
 */
const lengthMessage = (min: number, max: number, unit: LengthUnit): string => {
  const count = (n: number) => `${n} ${n === 1 ? unit : unit === "entry" ? "entries" : `${unit}s`}`
  const bounds =
    min > 0
      ? min === max
        ? `exactly ${count(min)}`
        : `${min} to ${count(max)}`
      : `at most ${count(max)}`
  return unit === "character" ? `Must be ${bounds} long` : `Must have ${bounds}`
}

/**
 * Applies a `length` rule to a list or map, as Boilerplate does: it counts a
 * list's items or a map's entries. A `regex` rule checks only text, so it
 * checks neither, and an empty one is the required check's to judge.
 */
const applyCollectionRule = (
  value: readonly unknown[] | object,
  rule: Validation,
): string | undefined => {
  if (rule.kind !== "length") return undefined
  const isList = Array.isArray(value)
  const size = isList ? value.length : Object.keys(value).length
  if (size === 0 || isWithinLength(size, rule.min, rule.max)) return undefined
  return rule.message || lengthMessage(rule.min, rule.max, isList ? "item" : "entry")
}

/**
 * Validates a two-letter country code (ISO 3166-1 alpha-2)
 * This is a simplified check - just validates format, not actual country codes
 */
export const isCountryCode2 = (value: string): boolean => {
  return /^[A-Z]{2}$/.test(value.toUpperCase())
}

/**
 * The last value each regex rule matched, and whether it did. The engine
 * reads a form's errors for the status, the summary, the view, the change
 * a value makes and more, and each read checks every field again, so the
 * same value meets the same rule many times; a match costs time in
 * proportion to the value, so it is not made again for a value the rule
 * has just matched. One entry for each rule, held as long as the rule is.
 */
const lastMatched = new WeakMap<RegexRule, { readonly value: string; readonly matched: boolean }>()

/** Whether `value` is too long for `rule`, which it is not asked to match: see `MAX_MATCH_WORK`. */
const tooLongFor = (rule: RegexRule, value: string): boolean =>
  rule.syntax === "go" && rule.regexp.programSize() * value.length > MAX_MATCH_WORK

/** Whether `rule`'s pattern matches somewhere in `value`. */
const matches = (rule: RegexRule, value: string): boolean => {
  const last = lastMatched.get(rule)
  if (last?.value === value) return last.matched
  const matched = rule.regexp.test(value)
  lastMatched.set(rule, { value, matched })
  return matched
}

/**
 * Applies a single validation rule to a value. A rule's kind carries the
 * arguments it needs, so none is skipped for lack of them: a length has its
 * two bounds, counted in UTF-8 bytes, and a regex its compiled pattern,
 * matched anywhere in the value unless it is anchored.
 * @param value - The string value to validate
 * @param rule - The validation rule to apply
 * @param label - How a message names the variable
 * @returns Error message if validation fails, undefined if passes
 */
export const applyValidationRule = (
  value: string,
  rule: Validation,
  label: string = "The value",
): string | undefined => {
  // Skip validation for empty values (required check handles that separately)
  if (value === "") return undefined
  const failed = (fallback: string) => rule.message || fallback

  switch (rule.kind) {
    case "email":
      return isValidEmail(value) ? undefined : failed("Must be a valid email address")
    case "url":
      return isValidUrl(value) ? undefined : failed("Must be a valid URL")
    case "alpha":
      return isAlpha(value) ? undefined : failed("Must contain only letters")
    case "digit":
      return isDigit(value) ? undefined : failed("Must contain only numbers")
    case "alphanumeric":
      return isAlphanumeric(value) ? undefined : failed("Must contain only letters and numbers")
    case "semver":
      return isSemver(value) ? undefined : failed("Must be a valid semantic version (e.g., 1.2.3)")
    case "countrycode2":
      return isCountryCode2(value) ? undefined : failed("Must be a valid two-letter country code")
    case "length":
      return isValidLength(value, rule.min, rule.max)
        ? undefined
        : failed(lengthMessage(rule.min, rule.max, "character"))
    case "regex":
      // Its own words, not the rule's message: the value isn't known to break the rule.
      if (tooLongFor(rule, value)) return `${label} is too long to check against ${rule.pattern}`
      return matches(rule, value) ? undefined : failed(`Must match ${rule.pattern}`)
    // Required is checked before the rules; a custom rule is never checked.
    case "required":
    case "custom":
      return undefined
  }
}

/** The error for a required value left empty, naming it by `label`. */
const requiredMessage = (label: string): string => `${label} is required`

/**
 * Validates a value against a variable's definition: the required check
 * first, then each validation rule against the value's string form.
 * @param variable - The variable definition (required flag and rules)
 * @param value - The value to validate
 * @param label - How the required message names the variable (defaults to its name)
 * @returns The first error message, or undefined if the value is valid
 */
export const validateVariableValue = (
  variable: ValidatableVariable,
  value: unknown,
  label: string = variable.name,
): string | undefined => {
  // Required field validation (checked first)
  if (variable.required) {
    const isBlank = (v: unknown) => v === "" || v === undefined || v === null
    const isEmpty =
      isBlank(value) ||
      // For arrays (list/tuple), check if empty or all elements are empty. A
      // tuple's bool element starts as false (what its select shows), so false
      // next to blank elements doesn't fill it (['', false]). A tuple of only
      // bools ([false, false]) holds a complete value, and a scalar false is a value.
      (Array.isArray(value) &&
        (value.length === 0 ||
          (value.some(isBlank) && value.every((v) => isBlank(v) || v === false)))) ||
      // For objects (map), check if no keys
      (typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0)
    if (isEmpty) {
      return requiredMessage(label)
    }
  }

  const stringValue = stringForm(value)
  const isCollection = typeof value === "object" && value !== null

  // Apply additional validation rules from the variable definition
  for (const rule of variable.validations ?? []) {
    const error =
      isCollection && (rule.kind === "length" || rule.kind === "regex")
        ? applyCollectionRule(value, rule)
        : applyValidationRule(stringValue, rule, label)
    if (error) {
      return error
    }
  }

  return undefined
}

/**
 * The string the validation rules check: empty for a missing value, a list
 * joined with commas (as `String()` joins it), a map as JSON rather than
 * "[object Object]".
 */
function stringForm(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (Array.isArray(value)) return value.join(",")
  if (typeof value === "object") return JSON.stringify(value)
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value)
  }
  return ""
}
