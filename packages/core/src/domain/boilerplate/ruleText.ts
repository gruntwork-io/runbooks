import { Result } from "effect"
import { said } from "./said.ts"

export type RuleText =
  | { readonly kind: "length"; readonly min: number; readonly max: number }
  | { readonly kind: "regex"; readonly pattern: string }

export interface RuleTextProblem {
  readonly kind: RuleText["kind"]
  /** A clause, with no closing period. */
  readonly problem: string
}

const INTEGER = /^[+-]?\d+$/

function bound(which: "min" | "max", text: string): Result.Result<number, string> {
  if (!INTEGER.test(text)) return Result.fail(`${which} "${said(text)}" isn't an integer`)
  const value = Number(text)
  return Number.isSafeInteger(value)
    ? Result.succeed(value)
    : Result.fail(`${which} "${said(text)}" is too large`)
}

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
