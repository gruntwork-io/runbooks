import { describe, expect, it } from "bun:test"
import { lastAttempts } from "./e2e-parts.ts"
import { fileTimes, partProblems } from "./unit-parts.ts"

const LISTED = new Set(["a.test.ts", "b.test.ts", "c.test.ts"])

describe("partProblems", () => {
  it("finds none when each listed file ran in one part", () => {
    const parts = new Map([
      ["1", ["a.test.ts", "c.test.ts"]],
      ["2", ["b.test.ts"]],
    ])
    expect(partProblems(parts, LISTED)).toEqual([])
  })

  it("names a file that ran in no part, in two, or without being listed, and the parts it read", () => {
    const parts = new Map([
      ["2", ["b.test.ts", "d.test.ts"]],
      ["1", ["a.test.ts", "b.test.ts"]],
    ])
    expect(partProblems(parts, LISTED)).toEqual([
      "Ran in no part: c.test.ts",
      "Ran in parts 1 and 2: b.test.ts",
      "Ran, and isn't in the list: d.test.ts",
      "Read the reports of parts 1, 2.",
    ])
  })

  it("leaves a part with no report out of the parts it read, beside that part's files", () => {
    const parts = new Map([
      ["1", ["a.test.ts"]],
      ["3", ["c.test.ts"]],
    ])
    expect(partProblems(parts, LISTED)).toEqual([
      "Ran in no part: b.test.ts",
      "Read the reports of parts 1, 3.",
    ])
  })
})

describe("lastAttempts", () => {
  it("leaves aside the earlier reports of a part that ran again", () => {
    expect(
      lastAttempts(["unit-tests-1-9", "unit-tests-1-10", "unit-tests-1-1", "unit-tests-2-1"]),
    ).toEqual([
      { artifact: "unit-tests-1", name: "unit-tests-1-10" },
      { artifact: "unit-tests-2", name: "unit-tests-2-1" },
    ])
  })
})

describe("fileTimes", () => {
  it("reads a file's milliseconds from its own suite, not from a describe's in it", () => {
    const report = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="1" assertions="3" failures="0" skipped="0" time="197.338268223">
  <testsuite name="x/a.test.ts" file="x/a.test.ts" tests="1" assertions="3" failures="0" skipped="0" time="1.25" hostname="h">
    <testsuite name="a describe" file="x/a.test.ts" line="18" tests="1" assertions="3" failures="0" skipped="0" time="0.007" hostname="h">
      <testcase name="a test" classname="a describe" time="0.00363" file="x/a.test.ts" line="19" assertions="3" />
    </testsuite>
  </testsuite>
</testsuites>
`
    expect([...fileTimes(report)]).toEqual([["x/a.test.ts", 1250]])
  })
})
