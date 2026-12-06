/**
 * A validation written as Boilerplate writes one with arguments: `length(1, 64)`
 * or `regex("^[a-z]+$")`, as a string in `validations`, or as the object
 * form's `type`. Read as Boilerplate reads it: the rule is trimmed and its
 * name is case-sensitive; `min` and `max` are integers, with any spaces
 * around them; the pattern is quoted with backticks (taken as is) or double
 * quotes, inside which only `\"` and `\\` are escapes, so `\d` stays `\d`.
 */
import { Result } from "effect"
import { said } from "./said.ts"

/** A rule with arguments, read. */
export type RuleText =
  | { readonly kind: "length"; readonly min: number; readonly max: number }
  | { readonly kind: "regex"; readonly pattern: string }

/** Which rule `text` is, and what is wrong with how it is written. */
export interface RuleTextProblem {
  readonly kind: RuleText["kind"]
  /** A clause, with no closing period. */
  readonly problem: string
}

const INTEGER = /^[+-]?\d+$/

/** A bound of a `length` rule, or what is wrong with it. */
function bound(which: "min" | "max", text: string): Result.Result<number, string> {
  if (!INTEGER.test(text)) return Result.fail(`${which} "${said(text)}" isn't an integer`)
  const value = Number(text)
  return Number.isSafeInteger(value)
    ? Result.succeed(value)
    : Result.fail(`${which} "${said(text)}" is too large`)
}

/**
 * `text` as a `length(min, max)` or `regex(pattern)` rule: the rule, or what
 * is wrong with it; none for any other text, which is no rule with
 * arguments.
 */
export function parseRuleText(text: string): Result.Result<RuleText, RuleTextProblem> | undefined {
  const trimmed = text.trim()
  const argsOf = (name: string) =>
    trimmed.endsWith(")") ? trimmed.slice(name.length + 1, -1) : undefined

  if (trimmed.startsWith("length(")) {
    const wrong = (problem: string) => Result.fail({ kind: "length" as const, problem })
    const args = argsOf("length")
    const comma = args?.indexOf(",") ?? -1
    if (args === undefined || comma === -1) return wrong("expected length(min, max)")
    const min = bound("min", args.slice(0, comma).trim())
    if (Result.isFailure(min)) return wrong(min.failure)
    const max = bound("max", args.slice(comma + 1).trim())
    if (Result.isFailure(max)) return wrong(max.failure)
    if (min.success > max.success) return wrong("min is more than max")
    return Result.succeed({ kind: "length", min: min.success, max: max.success })
  }

  if (trimmed.startsWith("regex(")) {
    const wrong = (problem: string) => Result.fail({ kind: "regex" as const, problem })
    const quoted = argsOf("regex")
    const pattern = quoted === undefined ? undefined : unquote(quoted)
    if (pattern === undefined)
      return wrong('the pattern must be quoted, as in regex("pattern") or regex(`pattern`)')
    if (Result.isFailure(pattern)) return wrong(pattern.failure)
    return Result.succeed({ kind: "regex", pattern: pattern.success })
  }

  return undefined
}

/** Boilerplate's unquoting of a `regex(...)` pattern (`parseRuleText`), or none when it isn't quoted. */
function unquote(quoted: string): Result.Result<string, string> | undefined {
  if (quoted.length < 2) return undefined
  const opener = quoted[0]
  const closer = quoted[quoted.length - 1]
  const raw = quoted.slice(1, -1)
  if (opener === "`" && closer === "`") return Result.succeed(raw)
  if (opener !== '"' || closer !== '"') return undefined

  let pattern = ""
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!
    const next = raw[index + 1]
    if (char === "\\" && (next === '"' || next === "\\")) {
      pattern += next
      index++
    } else if (char === '"') {
      return Result.fail(
        'the pattern has an unescaped "; write \\" for a literal quote, or quote the pattern with backticks',
      )
    } else {
      pattern += char
    }
  }
  return Result.succeed(pattern)
}
