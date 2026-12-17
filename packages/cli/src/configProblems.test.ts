import { describe, expect, it } from "bun:test"
import { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import { groupIssues } from "@runbooks/core/document/issueGroups"
import { groupLines, problemLines, shownPath } from "./configProblems.ts"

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

describe("groupLines", () => {
  const RUNBOOK = "/work/rb/runbook.mdx"
  const at = (line: number, file = RUNBOOK) => ({
    file,
    span: { start: { line, column: 7 }, end: { line, column: 9 } },
  })
  const bad = (line: number, file?: string) =>
    new ConfigError({ code: "badProp", message: "Bad prop.", location: at(line, file) })

  it("writes a single place as problemLines does", () => {
    const [group] = groupIssues([bad(4)], RUNBOOK)
    expect(groupLines(group!, "/work")).toEqual(problemLines(bad(4), "/work"))
  })

  it("writes the first place, then the count and every line of the runbook's own file", () => {
    const groups = groupIssues([bad(9), bad(3), bad(5)], RUNBOOK)
    expect(groups.flatMap((group) => groupLines(group, "/work"))).toEqual([
      "rb/runbook.mdx:3:7: error badProp: Bad prop. (×3, lines 3, 5, 9)",
    ])
  })

  it("names each other file once with its lines, after the runbook's own", () => {
    const groups = groupIssues(
      [bad(30, "/work/rb/t/a.yml"), bad(2), bad(8, "/work/rb/t/a.yml"), bad(5, "/work/rb/t/b.yml")],
      RUNBOOK,
    )
    expect(groups.flatMap((group) => groupLines(group, "/work"))).toEqual([
      "rb/runbook.mdx:2:7: error badProp: Bad prop. (×4, line 2, rb/t/a.yml lines 8, 30, rb/t/b.yml line 5)",
    ])
  })

  it("starts at the first place in another file when the runbook has none, and names that file too", () => {
    const groups = groupIssues([bad(8, "/work/rb/t/a.yml"), bad(3, "/work/rb/t/a.yml")], RUNBOOK)
    expect(groups.flatMap((group) => groupLines(group, "/work"))).toEqual([
      "rb/t/a.yml:3:7: error badProp: Bad prop. (×2, lines 3, 8)",
    ])
  })

  it("keeps the expected, received and suggestion lines under the one line, each hidden character as its code point", () => {
    const hostile = (line: number) =>
      new ConfigError({
        code: "badProp",
        message: "Bad \u202Em",
        location: at(line),
        expected: "a\u200Bb",
        received: "text",
        suggestion: "fix",
      })
    const groups = groupIssues([hostile(1), hostile(2)], RUNBOOK)
    expect(groups.flatMap((group) => groupLines(group, "/work"))).toEqual([
      "rb/runbook.mdx:1:7: error badProp: Bad [U+202E]m (×2, lines 1, 2)",
      "    expected: a[U+200B]b",
      "    received: text",
      "    did you mean: fix",
    ])
  })
})
