import { describe, expect, it, spyOn } from "bun:test"
import { Result } from "effect"
import { RE2JS } from "re2js"
import { MAX_PATTERN_CHARS } from "@runbooks/blocks-core/form"
import {
  goRegexRule,
  MAX_DOCUMENT_PROGRAM,
  MAX_PROGRAM_SIZE,
  PatternScope,
  withPatternScope,
} from "./goRegex.ts"

/** Whether the value matches `pattern`, somewhere in it, as the form checks it. */
function matches(pattern: string, value: string): boolean {
  return Result.getOrThrow(goRegexRule(pattern)).regexp.test(value)
}

/** Why `pattern` can't be a rule, or undefined when it can. */
function problem(pattern: string): string | undefined {
  const rule = goRegexRule(pattern)
  return Result.isFailure(rule) ? rule.failure : undefined
}

describe("goRegexRule, matching", () => {
  it("checks a typical pattern as Go does, searching the whole value unanchored", () => {
    expect(matches("^[a-z0-9][a-z0-9-]{0,62}$", "my-storage-1")).toBe(true)
    expect(matches("^[a-z0-9][a-z0-9-]{0,62}$", "-leading-dash")).toBe(false)
    expect(matches("[0-9]", "abc1")).toBe(true)
  })

  it("matches one character per code point, as Go does per rune", () => {
    expect(matches("^.$", "é")).toBe(true)
    expect(matches("^.$", "😀")).toBe(true)
    expect(matches("^\\x{1F600}$", "😀")).toBe(true)
  })

  it("takes Go's flags, at the start of the pattern or after it", () => {
    expect(matches("(?i)^abc$", "ABC")).toBe(true)
    expect(matches("(?s)^a.b$", "a\nb")).toBe(true)
    expect(matches("^a.b$", "a\nb")).toBe(false)
    expect(matches("(?m)^b$", "a\nb\nc")).toBe(true)
    expect(matches("^b$", "a\nb\nc")).toBe(false)
    expect(matches("^(?i)abc$", "ABC")).toBe(true)
    expect(matches("^a(?i:b)c$", "aBc")).toBe(true)
    expect(matches("^a(?i:b)c$", "aBC")).toBe(false)
    expect(matches("(?i-s)^a.$", "A\n")).toBe(false)
    expect(matches("(?U)^a+?$", "aaa")).toBe(true)
  })

  it("matches what is Go's to match, where JavaScript's differs", () => {
    // `.` matches everything but a newline, a carriage return included
    expect(matches("^.$", "\r")).toBe(true)
    expect(matches("^.$", "\u2028")).toBe(true)
    // `\s` is the ASCII spaces: no non-breaking space, no vertical tab
    expect(matches("^\\s$", "\f")).toBe(true)
    expect(matches("^\\s$", " ")).toBe(false)
    expect(matches("^\\s$", "\v")).toBe(false)
    // `\w`, `\d` and `\b` are ASCII
    expect(matches("^\\w$", "é")).toBe(false)
    expect(matches("^\\d$", "٣")).toBe(false)
    // `$` is the end of the text, not before a final newline
    expect(matches("^ab$", "ab\n")).toBe(false)
    expect(matches("\\Aab\\z", "ab\n")).toBe(false)
    expect(matches("\\Aab\\z", "ab")).toBe(true)
  })

  it("takes Go's spellings of escapes, classes and groups", () => {
    expect(matches("^\\a$", "\x07")).toBe(true)
    expect(matches("^\\12$", "\n")).toBe(true)
    expect(matches("^\\d+\\-\\d+$", "12-34")).toBe(true)
    expect(matches("^[\\@\\-]+$", "@-@")).toBe(true)
    expect(matches("^a\\_b\\:c$", "a_b:c")).toBe(true)
    expect(matches("^[[:alpha:]_]+$", "ab_C")).toBe(true)
    expect(matches("^[[:alpha:]_]+$", "ab1")).toBe(false)
    expect(matches("^[]a]+$", "a]a")).toBe(true)
    expect(matches("^\\Qa.b\\E$", "a.b")).toBe(true)
    expect(matches("^\\Qa.b\\E$", "axb")).toBe(false)
    expect(matches("^\\pL+$", "héllo")).toBe(true)
    expect(matches("^\\p{Greek}+$", "αβγ")).toBe(true)
    expect(matches("^\\PL+$", "123")).toBe(true)
    expect(matches("^\\p{^L}+$", "123")).toBe(true)
    expect(matches("^(?P<word>x)$", "x")).toBe(true)
    expect(matches("^(?<word>x)$", "x")).toBe(true)
    expect(matches("^a{$", "a{")).toBe(true)
    expect(matches("^a{2,3}$", "aa")).toBe(true)
    expect(matches("^a{2,}$", "aaaa")).toBe(true)
    expect(matches("^a}$", "a}")).toBe(true)
  })

  it("matches a value with an unpaired surrogate as a character, as Go matches an invalid byte", () => {
    expect(matches("^.$", "\ud800")).toBe(true)
    expect(matches("^a.$", "a\udc00")).toBe(true)
  })

  it("makes a rule that keeps the pattern as written, and its message when it has one", () => {
    const rule = Result.getOrThrow(goRegexRule("(?i)^[[:alpha:]]+$", "Letters."))
    expect([rule.kind, rule.syntax, rule.pattern, rule.message]).toEqual([
      "regex",
      "go",
      "(?i)^[[:alpha:]]+$",
      "Letters.",
    ])
    expect(Result.getOrThrow(goRegexRule("a"))).not.toHaveProperty("message")
  })
})

describe("goRegexRule, refusing", () => {
  it("says what is wrong with a pattern Go refuses, in Go's words, instead of throwing", () => {
    expect(problem("[a-z")).toBe("missing closing ]: `[a-z`")
    expect(problem("(")).toBe("missing closing ): `(`")
    expect(problem("(?=x)")).toBe("invalid or unsupported Perl syntax: `(?=`")
    expect(problem("(?<!x)y")).toBe("invalid named capture: `(?<!x)y`")
    expect(problem("(\\w)\\1")).toBe("invalid escape sequence: `\\1`")
    expect(problem("abc\\")).toBe("trailing backslash at end of expression")
    expect(problem("a{2,1}")).toBe("invalid repeat count: `{2,1}`")
  })

  it("refuses a repeat of more than 1,000, and nested repeats that multiply to more, as Go does", () => {
    expect(matches("^a{1000}$", "a".repeat(1_000))).toBe(true)
    expect(problem("a{1001}")).toBe("invalid repeat count: `{1001}`")
    expect(problem("a{2,1001}")).toContain("invalid repeat count")
    expect(problem("(a{1000}){2}")).toContain("invalid repeat count")
    expect(matches("^(a{10}){100}$", "a".repeat(1_000))).toBe(true)
  })

  it("writes an escape or a bidirectional override in what RE2 quotes of the pattern as its code point, not as the character", () => {
    // RE2 quotes the pattern's own text: `runbooks validate` prints it to a terminal.
    const reason = problem("[\u001b[31m\u202e")
    expect(reason).toBe("missing closing ]: `[<U+001B>[31m<U+202E>`")
  })

  it("says only the start of what is wrong when the pattern it quotes is long", () => {
    const refused = problem(`${"x".repeat(1_000)}[`)
    expect(refused).toBeDefined()
    expect(refused!.length).toBeLessThanOrEqual(200)
  })

  it(`refuses a pattern of more than ${MAX_PATTERN_CHARS} characters, naming the limit and its length`, () => {
    expect(Result.isSuccess(goRegexRule("a".repeat(MAX_PATTERN_CHARS)))).toBe(true)
    expect(problem("a".repeat(MAX_PATTERN_CHARS + 1))).toBe(
      `it is ${MAX_PATTERN_CHARS + 1} characters long, more than the ${MAX_PATTERN_CHARS} a pattern may have`,
    )
  })

  it(`refuses a pattern that compiles to more than ${MAX_PROGRAM_SIZE} instructions, naming the limit and its size`, () => {
    // Each x{1000} is a little over 1,000 instructions.
    expect(Result.isSuccess(goRegexRule("x{1000}".repeat(8)))).toBe(true)
    expect(problem("x{1000}".repeat(9))).toBe(
      `it is too large: it compiles to 9002 instructions, more than the ${MAX_PROGRAM_SIZE} a pattern may (a repeat such as x{1000} is 1,000)`,
    )
    // Under 100 characters, so the length limit isn't what refuses it.
    expect(problem("\\pL{1000}".repeat(9))).toContain("it is too large")
  })

  it("refuses a pattern whose repeats make it far too large, without compiling it", () => {
    // 315 times (a|b){0,1000}: 4,095 characters, under the length cap, and 1,260,002
    // instructions, which take 600 to 800 ms and 900 MB to compile.
    const huge = "(a|b){0,1000}".repeat(315)
    expect(huge.length).toBeLessThan(MAX_PATTERN_CHARS)
    const compile = spyOn(RE2JS, "compile")
    try {
      const start = performance.now()
      expect(problem(huge)).toContain("it is too large")
      expect(compile).not.toHaveBeenCalled()
      expect(performance.now() - start).toBeLessThan(100)
    } finally {
      compile.mockRestore()
    }
  })

  it("takes a pattern of the greatest length with no large repeat in it", () => {
    expect(Result.isSuccess(goRegexRule("a".repeat(MAX_PATTERN_CHARS)))).toBe(true)
    expect(Result.isSuccess(goRegexRule("(?:a|b)".repeat((MAX_PATTERN_CHARS / 7) | 0)))).toBe(true)
  })
})

describe("withPatternScope", () => {
  const rule = (pattern: string) => Result.getOrThrow(goRegexRule(pattern)).regexp

  it("gives each read of a pattern in a scope the one matcher, where reads outside it compile again", () => {
    const scope = new PatternScope()
    const [first, second] = withPatternScope(scope, () => [rule("^[a-z]+$"), rule("^[a-z]+$")])
    expect(second).toBe(first)
    expect(rule("^[a-z]+$")).not.toBe(first)
    // Each scope has its own, and one that ends restores the outer.
    withPatternScope(scope, () => {
      const inner = withPatternScope(new PatternScope(), () => rule("^[a-z]+$"))
      expect(inner).not.toBe(first)
      expect(rule("^[a-z]+$")).toBe(first)
    })
  })

  it("answers a pattern the same each time once the budget has refused it, and refuses new ones uncompiled", () => {
    const scope = new PatternScope()
    const outcomes = withPatternScope(scope, () => {
      const eight = Array.from({ length: 8 }, (_, i) =>
        `${String.fromCharCode(97 + i)}{1000}`.repeat(8),
      )
      const within = eight.map((pattern) => Result.isSuccess(goRegexRule(pattern)))
      const over = goRegexRule("i{1000}".repeat(8))
      const after = goRegexRule("j{1000}")
      return { within, over, after, again: goRegexRule("i{1000}".repeat(8)) }
    })
    expect(outcomes.within).toEqual(Array.from({ length: 8 }, () => true))
    expect(outcomes.over).toEqual(
      Result.fail(
        expect.stringContaining(`over the ${MAX_DOCUMENT_PROGRAM} instructions it may compile`),
      ),
    )
    expect(outcomes.after).toEqual(
      Result.fail(
        expect.stringContaining(
          `came to the ${MAX_DOCUMENT_PROGRAM} instructions a runbook may compile`,
        ),
      ),
    )
    expect(outcomes.again).toEqual(outcomes.over)
    // Outside any scope there is no budget.
    expect(Result.isSuccess(goRegexRule("j{1000}"))).toBe(true)
  })

  it("charges the budget with a pattern it refuses, as the work of compiling it was done", () => {
    const scope = new PatternScope()
    withPatternScope(scope, () => {
      // Each is 9,002 instructions, over the most a pattern may be, so each is refused for its size;
      // together they are over the document's budget, which is spent on what was refused.
      for (let i = 0; i < 8; i++) {
        const refused = goRegexRule(`${String.fromCharCode(97 + i)}{1000}`.repeat(9))
        expect(Result.isFailure(refused) && refused.failure).toContain("it is too large")
      }
      const small = goRegexRule("^[a-z]+$")
      expect(Result.isFailure(small) && small.failure).toContain(
        `came to the ${MAX_DOCUMENT_PROGRAM} instructions a runbook may compile`,
      )
    })
  })
})
