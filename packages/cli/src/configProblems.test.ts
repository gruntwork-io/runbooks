import { describe, expect, it } from "bun:test"
import { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import { problemLines, shownPath } from "./configProblems.ts"

const location = {
  file: "/work/rb/runbook.mdx",
  span: { start: { line: 3, column: 7 }, end: { line: 3, column: 9 } },
}

describe("problemLines", () => {
  it("writes each hidden character in a problem's message, what was expected and received, and the fix, as its code point", () => {
    const error = new ConfigError({
      code: "badProp",
      message: "Bad prop \u202Em",
      location,
      expected: "one of: a\u200Bb",
      received: "text\u{E0041}",
      suggestion: "region\u2066",
    })
    expect(problemLines(error, "/work")).toEqual([
      "rb/runbook.mdx:3:7: error badProp: Bad prop [U+202E]m",
      "    expected: one of: a[U+200B]b",
      "    received: text[U+E0041]",
      "    did you mean: region[U+2066]",
    ])
  })

  it("writes a warning's the same way", () => {
    const warning = new ConfigWarning({
      code: "unknownProp",
      message: "Prop \u202Ex",
      location,
      suggestion: "y\u200B",
    })
    expect(problemLines(warning, "/work")).toEqual([
      "rb/runbook.mdx:3:7: warning unknownProp: Prop [U+202E]x",
      "    did you mean: y[U+200B]",
    ])
  })
})

describe("shownPath", () => {
  it("writes a line break or tab in a folder's name as its code point, so the path stays on one line", () => {
    expect(shownPath("/work/a\nb\rc\td/runbook.mdx", "/work")).toBe(
      "a[U+000A]b[U+000D]c[U+0009]d/runbook.mdx",
    )
  })
})
