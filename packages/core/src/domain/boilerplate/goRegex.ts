import { Option, Result } from "effect"
import { RE2JS } from "re2js"
import { MAX_PATTERN_CHARS, RegexRule } from "@runbooks/blocks-core/form"
import { programBound } from "./programBound.ts"
import { said } from "./said.ts"

export const MAX_PROGRAM_SIZE = 2 * MAX_PATTERN_CHARS

export const MAX_DOCUMENT_PROGRAM = 8 * MAX_PROGRAM_SIZE

export const MAX_MATCH_WORK = 4_000_000

export class PatternScope {
  spent = 0
  readonly compiled = new Map<string, Result.Result<RE2JS, string>>()
}

let current: PatternScope | undefined

export function withPatternScope<A>(scope: PatternScope, run: () => A): A {
  const outer = current
  current = scope
  try {
    return run()
  } finally {
    current = outer
  }
}

const reasonOf = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err)
  return said(message.replace(/^error parsing regexp: /, ""))
}

function compile(pattern: string, scope: PatternScope | undefined): Result.Result<RE2JS, string> {
  const known = scope?.compiled.get(pattern)
  if (known !== undefined) return known
  const bound = programBound(pattern)
  const result =
    scope !== undefined && scope.spent >= MAX_DOCUMENT_PROGRAM
      ? Result.fail(
          `it isn't compiled: the patterns read before it came to the ${MAX_DOCUMENT_PROGRAM} instructions a runbook may compile`,
        )
      : bound > MAX_DOCUMENT_PROGRAM
        ? Result.fail(
            `it is too large: it could compile to as many as ${bound} instructions, more than the ${MAX_PROGRAM_SIZE} a pattern may (a repeat such as x{1000} is 1,000)`,
          )
        : compileCharging(pattern, scope)
  scope?.compiled.set(pattern, result)
  return result
}

function compileCharging(
  pattern: string,
  scope: PatternScope | undefined,
): Result.Result<RE2JS, string> {
  let compiled: RE2JS
  try {
    compiled = RE2JS.compile(pattern)
  } catch (err) {
    return Result.fail(reasonOf(err))
  }
  const size = compiled.programSize()
  const before = scope?.spent ?? 0
  if (scope !== undefined) scope.spent += size
  if (size > MAX_PROGRAM_SIZE)
    return Result.fail(
      `it is too large: it compiles to ${size} instructions, more than the ${MAX_PROGRAM_SIZE} a pattern may (a repeat such as x{1000} is 1,000)`,
    )
  if (scope !== undefined && before + size > MAX_DOCUMENT_PROGRAM)
    return Result.fail(
      `it takes the runbook's patterns over the ${MAX_DOCUMENT_PROGRAM} instructions it may compile: it is ${size}, after the ${before} of those read before it`,
    )
  return Result.succeed(compiled)
}

export function goRegexRule(pattern: string, says?: string): Result.Result<RegexRule, string> {
  if (pattern.length > MAX_PATTERN_CHARS)
    return Result.fail(
      `it is ${pattern.length} characters long, more than the ${MAX_PATTERN_CHARS} a pattern may have`,
    )
  const compiled = compile(pattern, current)
  if (Result.isFailure(compiled)) return Result.fail(compiled.failure)
  return Option.match(
    RegexRule.makeOption({
      kind: "regex",
      syntax: "go",
      pattern,
      regexp: compiled.success,
      ...(says === undefined ? {} : { message: says }),
    }),
    {
      onNone: () => Result.fail("its compiled form isn't one the form can match with"),
      onSome: Result.succeed,
    },
  )
}
