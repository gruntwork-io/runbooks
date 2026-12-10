import type { RegexRule, Validation } from "@runbooks/blocks-core/form"
import { MAX_MATCH_WORK } from "./goRegex.ts"

export interface ValidatableVariable {
  name: string
  required?: boolean
  validations?: readonly Validation[]
}

export const isValidEmail = (value: string): boolean => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  return emailRegex.test(value)
}

export const isValidUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

export const isAlpha = (value: string): boolean => {
  return /^[a-zA-Z]+$/.test(value)
}

export const isDigit = (value: string): boolean => {
  return /^[0-9]+$/.test(value)
}

export const isAlphanumeric = (value: string): boolean => {
  return /^[a-zA-Z0-9]+$/.test(value)
}

export const isSemver = (value: string): boolean => {
  // semver.org's suggested regex, with an optional v or V: https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
  const semverRegex =
    /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
  return semverRegex.test(value)
}

const isWithinLength = (length: number, min: number, max: number): boolean =>
  !(min > 0 && length < min) && !(max > 0 && length > max)

const encoder = new TextEncoder()

const byteLength = (value: string): number => encoder.encode(value).length

export const isValidLength = (value: string, min: number, max: number): boolean =>
  isWithinLength(byteLength(value), min, max)

type LengthUnit = "character" | "item" | "entry"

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

export const isCountryCode2 = (value: string): boolean => {
  return /^[A-Z]{2}$/.test(value.toUpperCase())
}

const lastMatched = new WeakMap<RegexRule, { readonly value: string; readonly matched: boolean }>()

const tooLongFor = (rule: RegexRule, value: string): boolean =>
  rule.syntax === "go" && rule.regexp.programSize() * value.length > MAX_MATCH_WORK

const matches = (rule: RegexRule, value: string): boolean => {
  const last = lastMatched.get(rule)
  if (last?.value === value) return last.matched
  const matched = rule.regexp.test(value)
  lastMatched.set(rule, { value, matched })
  return matched
}

export const applyValidationRule = (
  value: string,
  rule: Validation,
  label: string = "The value",
): string | undefined => {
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
      if (tooLongFor(rule, value)) return `${label} is too long to check against ${rule.pattern}`
      return matches(rule, value) ? undefined : failed(`Must match ${rule.pattern}`)
    case "required":
    case "custom":
      return undefined
  }
}

const requiredMessage = (label: string): string => `${label} is required`

export const validateVariableValue = (
  variable: ValidatableVariable,
  value: unknown,
  label: string = variable.name,
): string | undefined => {
  if (variable.required) {
    const isBlank = (v: unknown) => v === "" || v === undefined || v === null
    const isEmpty =
      isBlank(value) ||
      (Array.isArray(value) &&
        (value.length === 0 ||
          (value.some(isBlank) && value.every((v) => isBlank(v) || v === false)))) ||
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
