/**
 * Go regular expressions, matched by RE2.
 *
 * Boilerplate compiles a `regex(...)` rule's pattern with Go's regexp
 * package (RE2 syntax). The form checks the same pattern with re2js, a port
 * of that package: the same syntax, the same limits on repeats and nesting,
 * and a value searched unanchored, as Go's `MatchString` does. A pattern
 * Go refuses is refused here in Go's words.
 *
 * A match takes time in proportion to the value, where a backtracking
 * engine's can double with each character of it. It grows with the
 * pattern's size too (`MAX_PROGRAM_SIZE`), so a value too long for its
 * pattern isn't matched (`MAX_MATCH_WORK`). Compiling takes time in
 * proportion to the size, so the patterns of one document share a budget
 * (`MAX_DOCUMENT_PROGRAM`).
 */
import { Option, Result } from "effect"
import { RE2JS } from "re2js"
import { MAX_PATTERN_CHARS, RegexRule } from "@runbooks/blocks-core/form"
import { programBound } from "./programBound.ts"
import { said } from "./said.ts"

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

/**
 * The most instructions the patterns of one document may compile to
 * together, eight of the largest a pattern may be, charged in the order the
 * parse reads them: a form written in the runbook as it decodes the block's
 * props, then a form in a file as it reads the block's files. Compiling costs time and
 * memory in proportion to the size: 70 to 200 ms and up to about 200 MB for
 * the largest RE2 takes, which a document of a hundred such patterns would
 * pay a hundred times. The patterns of this repository's runbooks and docs
 * come to 80 instructions at the most for a document. A pattern that takes the total over is compiled, since
 * only that shows its size, and refused; so is each one after it, without
 * being compiled.
 */
export const MAX_DOCUMENT_PROGRAM = 8 * MAX_PROGRAM_SIZE

/**
 * The most a regex rule may be asked to match: the compiled pattern's size
 * in instructions times the value's length in characters. A match takes
 * time in proportion to the product, and for the slowest shapes measured,
 * `[ab]{1,1000}` four times and then `[bc]` against a value of one letter,
 * 4,000,000 took 68 to 122 ms in V8 over five runs, the slowest of the
 * shapes measured, and 800 million took seconds on the way to a minute. A pattern of 100 instructions checks a
 * value of 40,000 characters, one of the largest 8,192 only 488.
 */
export const MAX_MATCH_WORK = 4_000_000

/**
 * The patterns one document compiles: each distinct pattern once, whichever
 * block reads it and however many times, with what it came to, and how much
 * of the document's budget they have used. A parse makes one and the session
 * reads the document through it, so the parser's reads of a form and a
 * block's `fields` get the same answers.
 */
export class PatternScope {
  /** The instructions of every pattern compiled so far, those refused included. */
  spent = 0
  readonly compiled = new Map<string, Result.Result<RE2JS, string>>()
}

/** The scope a form's patterns are read through, set by `withPatternScope`. */
let current: PatternScope | undefined

/**
 * Runs `run`, which reads forms, with each pattern it compiles taken from
 * `scope` and charged to it. A block's props and hooks take no argument for
 * the document, and their reads are synchronous, so the scope is set for the
 * length of the call. A pattern read outside any scope is compiled each time
 * and charged to none.
 */
export function withPatternScope<A>(scope: PatternScope, run: () => A): A {
  const outer = current
  current = scope
  try {
    return run()
  } finally {
    current = outer
  }
}

/**
 * What RE2 says is wrong with a pattern, as Go says it, without the line that
 * names the package. It quotes a piece of the pattern, up to all of it, so it
 * is cut and each control or invisible character in it written as its code
 * point (`said`), as the rest of the message about the pattern is.
 */
const reasonOf = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err)
  return said(message.replace(/^error parsing regexp: /, ""))
}

/**
 * `pattern` compiled, or why it can't be: its text bounds it over
 * `MAX_DOCUMENT_PROGRAM` instructions (`programBound`), so it isn't compiled,
 * RE2 refuses it, it is over `MAX_PROGRAM_SIZE`, or it takes the document over
 * `MAX_DOCUMENT_PROGRAM`. Within a scope, the answer is remembered, so a later
 * read gets the same.
 */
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
        ? // What compiling it would cost is the budget of a whole document, and more: not charged, as not done.
          Result.fail(
            `it is too large: it could compile to as many as ${bound} instructions, more than the ${MAX_PROGRAM_SIZE} a pattern may (a repeat such as x{1000} is 1,000)`,
          )
        : compileCharging(pattern, scope)
  scope?.compiled.set(pattern, result)
  return result
}

/** Compiles `pattern` and charges its size to `scope`, refused or not: the work is done. */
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

/**
 * The regex rule for `pattern`, in Go's syntax, its error `says` when a value
 * doesn't match it, or why it can't be one: a pattern over `MAX_PATTERN_CHARS`,
 * one RE2 refuses, one that compiles to over `MAX_PROGRAM_SIZE` instructions,
 * or one that takes the document over `MAX_DOCUMENT_PROGRAM`.
 */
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
