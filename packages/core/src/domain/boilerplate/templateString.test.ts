import { describe, expect, it } from "bun:test"
import { allStrings } from "../../test-utils/allStrings.ts"
import { isTemplateString, templateExpressionAt } from "./templateString.ts"

/** What a template string is: a `{{`, and a `}}` after it, across lines too. */
const READING = /\{\{.*?\}\}/s

/** The two alphabets the tests below read every short text of. */
const BRACES_AND_QUOTES = ["{", "}", '"', "`", " ", "\n", "-"]
const BRACES = ["{", "}", "\n"]

describe("templateExpressionAt", () => {
  it("is the index of the first `{{` a `}}` follows, which may be on a later line, or -1", () => {
    expect(templateExpressionAt("a {{ .b }} c")).toBe(2)
    expect(templateExpressionAt("{{}}")).toBe(0)
    expect(templateExpressionAt("{{ .a\n.b }}")).toBe(0)
    expect(templateExpressionAt("{{ {{ }}")).toBe(0)
    expect(templateExpressionAt("}} {{ .a }}")).toBe(3)
    expect(templateExpressionAt("}} {{")).toBe(-1)
    expect(templateExpressionAt("{{}")).toBe(-1)
    expect(templateExpressionAt("")).toBe(-1)
  })

  it('answers as the pattern does for each text of up to 7 characters of `{ } " ` space, a line break and `-`', () => {
    const differing = [...allStrings(BRACES_AND_QUOTES, 7)].filter(
      (text) => templateExpressionAt(text) !== (READING.exec(text)?.index ?? -1),
    )
    expect(differing).toEqual([])
  })

  it("answers as the pattern does for each text of up to 12 characters of `{`, `}` and a line break", () => {
    const differing = [...allStrings(BRACES, 12)].filter(
      (text) => templateExpressionAt(text) !== (READING.exec(text)?.index ?? -1),
    )
    expect(differing).toEqual([])
  })
})

describe("isTemplateString", () => {
  it("is true of a text with a `}}` after a `{{`, across lines too, and of nothing else", () => {
    expect(isTemplateString("a {{ .b }} c")).toBe(true)
    expect(isTemplateString("{{}}")).toBe(true)
    expect(isTemplateString("{{ .a\n.b }}")).toBe(true)
    expect(isTemplateString("}} {{")).toBe(false)
    expect(isTemplateString("{{ .a }")).toBe(false)
    expect(isTemplateString("{{}")).toBe(false)
    expect(isTemplateString("")).toBe(false)
    expect(isTemplateString(3)).toBe(false)
    expect(isTemplateString(undefined)).toBe(false)
  })

  it('answers as the pattern `{{ ... }}` does for each text of up to 7 characters of `{ } " ` space, a line break and `-`', () => {
    const differing = [...allStrings(BRACES_AND_QUOTES, 7)].filter(
      (text) => isTemplateString(text) !== READING.test(text),
    )
    expect(differing).toEqual([])
  })

  it("answers as the pattern does for each text of up to 12 characters of `{`, `}` and a line break", () => {
    const differing = [...allStrings(BRACES, 12)].filter(
      (text) => isTemplateString(text) !== READING.test(text),
    )
    expect(differing).toEqual([])
  })

  it("reads 128 KB of `{{`, no `}}` after any, in one pass over it", () => {
    // Each `{{` was matched to a `}}` by a scan of the rest of the text, about 5 s.
    const text = "{{".repeat(65_536)
    const began = performance.now()
    const template = isTemplateString(text)
    const millis = performance.now() - began
    expect(template).toBe(false)
    // Far above what it takes, and far below what it took.
    expect(millis).toBeLessThan(2_000)
  })
})
