/**
 * Go regular expressions, matched by RE2.
 *
 * Boilerplate compiles a `regex(...)` rule's pattern with Go's regexp
 * package (RE2 syntax). The form checks the same pattern with re2js, a port
 * of that package: the same syntax, the same limits on repeats and nesting,
 * and a value searched unanchored, as Go's `MatchString` does. A pattern
 * Go refuses is refused here in Go's words.
 *
 * A match takes time in proportion to the value and to the pattern's size
 * (`MAX_PROGRAM_SIZE`), where a backtracking engine's time can double with
 * each character of the value: no pattern stalls the engine, whatever value
 * it meets.
 */
import { Option, Result } from "effect"
import { RE2JS } from "re2js"
import { MAX_PATTERN_CHARS, RegexRule } from "@runbooks/blocks-core/form"

/**
 * The most instructions a pattern may compile to. A match takes time in
 * proportion to this as well as to the value, and a pattern of
 * `MAX_PATTERN_CHARS` characters can compile to over 500,000, which takes
 * seconds on a value of 10,000 characters. A pattern with no large repeat
 * compiles to about an instruction for each character, so twice
 * `MAX_PATTERN_CHARS` never refuses one. A repeat is an instruction for each
 * repetition: `x{1000}` is 1,000, and `^[a-z]{1,1000}$`, as large as one
 * repeat gets, is 2,003.
 */
export const MAX_PROGRAM_SIZE = 2 * MAX_PATTERN_CHARS

/** The most characters of what RE2 says is wrong with a pattern, which can quote the rest of it. */
const MAX_REASON_CHARS = 200

/** What RE2 says is wrong with a pattern, as Go says it, without the line that names the package. */
const reasonOf = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^error parsing regexp: /, "").slice(0, MAX_REASON_CHARS)
}

/**
 * The regex rule for `pattern`, in Go's syntax, its error `says` when a value
 * doesn't match it, or why it can't be one: a pattern over `MAX_PATTERN_CHARS`,
 * one RE2 refuses, or one that compiles to over `MAX_PROGRAM_SIZE` instructions.
 */
export function goRegexRule(pattern: string, says?: string): Result.Result<RegexRule, string> {
  if (pattern.length > MAX_PATTERN_CHARS)
    return Result.fail(
      `it is ${pattern.length} characters long, more than the ${MAX_PATTERN_CHARS} a pattern may have`,
    )
  let compiled: RE2JS
  try {
    compiled = RE2JS.compile(pattern)
  } catch (err) {
    return Result.fail(reasonOf(err))
  }
  const size = compiled.programSize()
  if (size > MAX_PROGRAM_SIZE)
    return Result.fail(
      `it is too large: it compiles to ${size} instructions, more than the ${MAX_PROGRAM_SIZE} a pattern may (a repeat such as x{1000} is 1,000)`,
    )
  return Option.match(
    RegexRule.makeOption({
      kind: "regex",
      syntax: "go",
      pattern,
      regexp: compiled,
      ...(says === undefined ? {} : { message: says }),
    }),
    {
      onNone: () => Result.fail("its compiled form isn't one the form can match with"),
      onSome: Result.succeed,
    },
  )
}
