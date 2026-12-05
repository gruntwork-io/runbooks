import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { MAX_PATTERN_CHARS } from "@runbooks/blocks-core/form"
import { compileGoRegex, goRegexRule, MAX_REPEAT } from "./goRegex.ts"

function matches(pattern: string, value: string): boolean {
  const compiled = compileGoRegex(pattern)
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  return compiled.success.test(value)
}

function problem(pattern: string): string | undefined {
  const compiled = compileGoRegex(pattern)
  return Result.isFailure(compiled) ? compiled.failure : undefined
}

describe("compileGoRegex", () => {
  it("checks a typical pattern as Go does, searching the whole value unanchored", () => {
    expect(matches("^[a-z0-9][a-z0-9-]{0,62}$", "my-storage-1")).toBe(true)
    expect(matches("^[a-z0-9][a-z0-9-]{0,62}$", "-leading-dash")).toBe(false)
    expect(matches("[0-9]", "abc1")).toBe(true)
  })

  it("matches one character per code point, as Go does per rune", () => {
    expect(matches("^.$", "é")).toBe(true)
    expect(matches("^.$", "😀")).toBe(true)
  })

  it("takes Go's leading flags", () => {
    expect(matches("(?i)^abc$", "ABC")).toBe(true)
    expect(matches("(?s)^a.b$", "a\nb")).toBe(true)
    expect(matches("^a.b$", "a\nb")).toBe(false)
    expect(matches("(?m)^b$", "a\nb\nc")).toBe(true)
  })

  it("takes punctuation escapes JavaScript rejects in unicode mode", () => {
    expect(matches("^\\d+\\-\\d+$", "12-34")).toBe(true)
    expect(matches("^[\\@\\-]+$", "@-@")).toBe(true)
    expect(matches("^a\\_b\\:c$", "a_b:c")).toBe(true)
  })

  it("takes Go's spellings of classes, escapes and groups", () => {
    expect(matches("^[[:alpha:]_]+$", "ab_C")).toBe(true)
    expect(matches("^[[:alpha:]_]+$", "ab1")).toBe(false)
    expect(matches("^[]a]+$", "a]a")).toBe(true)
    expect(matches("^\\Qa.b\\E$", "a.b")).toBe(true)
    expect(matches("^\\Qa.b\\E$", "axb")).toBe(false)
    expect(matches("\\Aab\\z", "ab")).toBe(true)
    expect(matches("\\Aab\\z", "ab\n")).toBe(false)
    expect(matches("^\\pL+$", "héllo")).toBe(true)
    expect(matches("^\\p{Greek}+$", "αβγ")).toBe(true)
    expect(matches("^\\PL+$", "123")).toBe(true)
    expect(matches("^(?P<word>x)$", "x")).toBe(true)
    expect(matches("^\\x{1F600}$", "😀")).toBe(true)
    expect(matches("^a{$", "a{")).toBe(true)
    expect(matches("^a{2,3}$", "aa")).toBe(true)
    expect(matches("^a{2,}$", "aaaa")).toBe(true)
    expect(matches("^a}$", "a}")).toBe(true)
  })

  it("explains a pattern it can't check instead of throwing", () => {
    expect(problem("[a-z")).toBeDefined()
    expect(problem("(?=x)")).toBe("Go doesn't support lookahead or lookbehind")
    expect(problem("(?<!x)y")).toBe("Go doesn't support lookahead or lookbehind")
    expect(problem("(\\w)\\1")).toBe("Go doesn't support backreferences such as \\1")
    expect(problem("(?U)a+")).toBe("the U (ungreedy) flag has no JavaScript equivalent")
    expect(problem("abc\\")).toBe("trailing backslash at end of expression")
    expect(problem("\\x{41")).toBe("missing } after \\x{")
    expect(problem("\\p{L")).toBe("missing } after \\p{")
  })

  it("says only what is wrong when the engine refuses a pattern, not the pattern it quotes", () => {
    const refused = problem(`${"x".repeat(1_000)}[`)
    expect(refused).toBeDefined()
    expect(refused!.length).toBeLessThan(200)
    expect(refused).not.toContain("xxxxxxxxxx")
  })

  it(`refuses a repeat of more than ${MAX_REPEAT}, as Go does`, () => {
    expect(matches(`^a{${MAX_REPEAT}}$`, "a".repeat(MAX_REPEAT))).toBe(true)
    expect(problem(`a{${MAX_REPEAT + 1}}`)).toBe(
      `the repeat count ${MAX_REPEAT + 1} is more than the ${MAX_REPEAT} Go allows`,
    )
    expect(problem(`a{2,${MAX_REPEAT + 1}}`)).toContain(`${MAX_REPEAT + 1}`)
    expect(problem("a{2,1}")).toBeDefined()
  })
})

describe("goRegexRule", () => {
  it("makes a rule that keeps the pattern as written and matches it as Go does", () => {
    const rule = Result.getOrThrow(goRegexRule("(?i)^[[:alpha:]]+$", "Letters."))
    expect([rule.kind, rule.syntax, rule.pattern, rule.message]).toEqual([
      "regex",
      "go",
      "(?i)^[[:alpha:]]+$",
      "Letters.",
    ])
    expect("ABC".search(rule.regexp)).toBe(0)
    expect("a1".search(rule.regexp)).toBe(-1)
    expect(Result.getOrThrow(goRegexRule("a"))).not.toHaveProperty("message")
  })

  it(`refuses a pattern of more than ${MAX_PATTERN_CHARS} characters, naming the limit and its length`, () => {
    expect(Result.isSuccess(goRegexRule("a".repeat(MAX_PATTERN_CHARS)))).toBe(true)
    const refused = goRegexRule("a".repeat(MAX_PATTERN_CHARS + 1))
    expect(Result.isFailure(refused) && refused.failure).toBe(
      `it is ${MAX_PATTERN_CHARS + 1} characters long, more than the ${MAX_PATTERN_CHARS} a pattern may have`,
    )
  })

  it("refuses what the compile refuses, with its reason", () => {
    const refused = goRegexRule("(?=a)")
    expect(Result.isFailure(refused) && refused.failure).toBe(
      "Go doesn't support lookahead or lookbehind",
    )
  })
})
