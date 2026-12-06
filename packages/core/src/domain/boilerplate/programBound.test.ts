import { describe, expect, it } from "bun:test"
import { RE2JS } from "re2js"
import { programBound } from "./programBound.ts"

/** What RE2 compiles `pattern` to, in instructions. */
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
]

describe("programBound", () => {
  it("is never fewer instructions than RE2 compiles a pattern to, and not by a repeat count more", () => {
    for (const pattern of PATTERNS) {
      const size = compiled(pattern)
      const bound = programBound(pattern)
      expect({ pattern, enough: bound >= size }).toEqual({ pattern, enough: true })
      // Loose by a fixed number of instructions and a factor, not by a repeat's count: most
      // are within twice, and an alternation of characters, which RE2 makes one class, within five.
      expect({ pattern, near: bound <= 5 * size + 16 }).toEqual({ pattern, near: true })
    }
  })

  it("is never fewer than RE2 compiles, for patterns made of its parts in many arrangements", () => {
    const parts = [
      "a",
      "b",
      ".",
      "\\d",
      "\\pL",
      "[a-c]",
      "[^x]",
      "(?:a|b)",
      "(a|bc)",
      "(?i:x)",
      "\\Qq.\\E",
      "^",
      "$",
    ]
    const repeats = ["", "*", "+", "?", "*?", "{2}", "{0,3}", "{2,}", "{1,10}", "{0,40}", "{20}"]
    // A fixed generator, so the same patterns are made each time.
    let seed = 20_261_205
    const next = (upTo: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed % upTo
    }
    const made = Array.from({ length: 400 }, () => {
      const write = (depth: number): string => {
        const count = 1 + next(4)
        return Array.from({ length: count }, () => {
          const wrapped = depth < 2 && next(4) === 0
          const part = wrapped
            ? `(${write(depth + 1)}|${write(depth + 1)})`
            : parts[next(parts.length)]!
          return part + repeats[next(repeats.length)]!
        }).join("")
      }
      return write(0)
    })
    let compared = 0
    for (const pattern of made) {
      let size: number
      try {
        size = compiled(pattern)
      } catch {
        // RE2 refuses it: nothing is compiled, and nothing to bound.
        continue
      }
      compared++
      expect({ pattern, enough: programBound(pattern) >= size }).toEqual({ pattern, enough: true })
    }
    expect(compared).toBeGreaterThan(200)
  })

  it("multiplies the repeats of a pattern as they nest, as RE2's size does", () => {
    expect(programBound("x{1000}")).toBeGreaterThan(1000)
    expect(programBound("(?:x{100}){10}")).toBeGreaterThan(1000)
    expect(programBound("(a|b){0,1000}".repeat(315))).toBeGreaterThan(1_260_002)
  })

  it("reads the text in a time in proportion to its length, whatever the repeats say", () => {
    const start = performance.now()
    for (let i = 0; i < 100; i++) programBound("(a|b){0,1000}".repeat(315))
    expect(performance.now() - start).toBeLessThan(500)
  })
})
