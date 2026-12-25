import { describe, expect, it } from "bun:test"
import { Arbitrary } from "effect"
import { RE2JS } from "re2js"
import { anyOf, holds, oneOf, textOf } from "../../test-utils/holds.ts"
import { programBound } from "./programBound.ts"

const compiled = (pattern: string): number => RE2JS.compile(pattern).programSize()

const PATTERNS = [
  "",
  "a",
  "abc",
  "^[a-z0-9][a-z0-9-]{0,62}$",
  "^[a-z]{1,1000}$",
  "x{1000}",
  "x{1000}x{1000}x{1000}",
  "(a|b){0,1000}",
  "(?:a|b){0,1000}",
  "(a|b)*",
  "(a|aa)+$",
  "^(a+)+$",
  "^(\\w+\\s?)*$",
  "(.*a){20}",
  "(?i)abc",
  "(?i)^[a-z]+$",
  "(?s).*?x",
  "(?i-s:a.b)",
  "a{3,}",
  "a{3,}?b",
  "(?P<name>x){2,4}",
  "(?<name>x){2,4}",
  "((a{10}){10}){10}",
  "(?:(?:a|b|c){1,10}d){1,10}",
  "\\pL{1000}",
  "\\p{Greek}+",
  "\\PL{3}",
  "\\x{1F600}{5}",
  "\\Qa.b\\E{3}",
  "\\Q(a|b)*\\E",
  "[[:alpha:]]{5,}",
  "[^]a]{10}",
  "[a-z\\]]{10}",
  "[\\pL\\pN]{1000}",
  "\\d+\\.\\d+\\.\\d+",
  "a{",
  "a{,2}",
  "(a|b|c|d|e|f|g|h)+",
  "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$",
  "^[\\w.+-]+@[\\w-]+\\.[\\w.-]+$",
  "\\Aab\\z",
  "\\b\\w+\\b",
  "(?m)^b$",
  "a(?i){1000}",
  "\\b+(?i){10}",
  "a(?i)(?s){10}",
  "(){0,40}",
  "(|a){0,40}",
  "|\\d{,2}|",
]

describe("programBound", () => {
  it("is never fewer instructions than RE2 compiles a pattern to, and not by a repeat count more", () => {
    for (const pattern of PATTERNS) {
      const size = compiled(pattern)
      const bound = programBound(pattern)
      expect({ pattern, enough: bound >= size }).toEqual({ pattern, enough: true })
      // Most are within twice, and an alternation of characters, which RE2 makes one class, within five.
      expect({ pattern, near: bound <= 5 * size + 16 }).toEqual({ pattern, near: true })
    }
  })

  describe("is never fewer than RE2 compiles", () => {
    const enough = (pattern: string) => {
      const bound = programBound(pattern)
      if (bound > 100_000) return undefined
      let size: number
      try {
        size = compiled(pattern)
      } catch {
        return undefined
      }
      expect(bound).toBeGreaterThanOrEqual(size)
      return "compiled"
    }

    it("for patterns made of its parts, repeated and nested", () => {
      const parts = [
        "a",
        ".",
        "\\d",
        "\\pL",
        "[a-c]",
        "[^x]",
        "(?:a|b)",
        "(a|bc)",
        "(?i:x)",
        "(?i)",
        "(?s)",
        "|",
        "\\Qq.\\E",
        "^",
        "$",
        "\\b",
      ]
      const repeats = ["", "*", "+", "?", "*?", "{2}", "{0,3}", "{2,}", "{1,10}", "{0,40}", "{20}"]
      const made = (depth: number): Arbitrary.Arbitrary<string> => {
        const part = oneOf(parts)
        const group = () => Arbitrary.map(made(depth - 1), (inside) => `(${inside})`)
        const pieces = Arbitrary.all([
          depth === 0 ? part : anyOf(part, part, part, group()),
          oneOf(repeats),
        ])
        return Arbitrary.map(Arbitrary.array(pieces, { maxLength: 4 }), (all) =>
          all.map(([piece, repeat]) => piece + repeat).join(""),
        )
      }
      return holds(made(2), { runs: 4_000, size: 40, least: { compiled: 3_000 } }, enough)
    })

    it("for texts made of the signs a pattern is written with", () => {
      const signs = [
        ..."ab.()[]{}|*+?^$,-1".split(""),
        "(?:",
        "(?i)",
        "(?i:",
        "(?P<n>",
        "{2}",
        "{0,3}",
        "{3,}",
        "{,2}",
        "{0}",
        "{1000}",
        "[^",
        "[[:alpha:]]",
        "\\d",
        "\\pN",
        "\\p{Greek}",
        "\\x41",
        "\\Q",
        "\\E",
        "\\C",
        "\u017f",
      ]
      return holds(textOf(signs, 9), { runs: 4_000, size: 40, least: { compiled: 800 } }, enough)
    })
  })

  it("multiplies the repeats of a pattern as they nest, as RE2's size does", () => {
    expect(programBound("x{1000}")).toBeGreaterThan(1000)
    expect(programBound("(?:x{100}){10}")).toBeGreaterThan(1000)
    expect(programBound("(a|b){0,1000}".repeat(315))).toBeGreaterThan(1_260_002)
  })

  it("multiplies what stands before a group of flags by the repeat after it, however long the group", () => {
    for (const flags of ["i", "i".repeat(60)])
      expect(programBound(`(?:${"a".repeat(900)})(?${flags}){1000}`)).toBeGreaterThan(900_000)
  })

  it("reads the text in a time in proportion to its length, whatever the repeats say", () => {
    const start = performance.now()
    for (let i = 0; i < 100; i++) programBound("(a|b){0,1000}".repeat(315))
    expect(performance.now() - start).toBeLessThan(500)
  })
})
