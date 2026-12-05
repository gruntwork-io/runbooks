import { describe, expect, it } from "bun:test"
import { place } from "./place.ts"

const RUNBOOK = "/work/demo/runbook.mdx"
const at = (file: string, line = 2) => ({
  file,
  span: { start: { line, column: 1 }, end: { line, column: 9 } },
})

describe("where a problem is, as the window says it", () => {
  it("is the line alone for the runbook's own file", () => {
    expect(place(at(RUNBOOK, 7), RUNBOOK)).toBe("Line 7")
  })

  it("is the file from the runbook's folder, then the line, for another file", () => {
    expect(place(at("/work/demo/vars/dev.yml"), RUNBOOK)).toBe("vars/dev.yml, line 2")
    expect(place(at("/elsewhere/dev.yml"), RUNBOOK)).toBe("/elsewhere/dev.yml, line 2")
    expect(place(at("C:\\work\\demo\\vars\\dev.yml"), "C:\\work\\demo\\runbook.mdx")).toBe(
      "vars\\dev.yml, line 2",
    )
  })

  // A block's path prop names the file, so its name is the runbook's own text.
  it("marks each invisible character, tab and line break in a file's name, so the name can't read as another", () => {
    expect(place(at("/work/demo/vars/v\u202E.yml"), RUNBOOK)).toBe("vars/v[U+202E].yml, line 2")
    expect(place(at("/other/a\u200Bb\tc.yml"), RUNBOOK)).toBe(
      "/other/a[U+200B]b[U+0009]c.yml, line 2",
    )
  })
})
