import { describe, expect, it } from "bun:test"
import type { TestReport } from "@runbooks/cli/contract"
import { FIXTURES } from "../baseline.ts"
import { filesIn, patchFiles } from "../behaviour-changes.ts"
import {
  describeVerdict,
  FIXTURE_FOLDERS,
  fixturePatches,
  selectedFixtures,
  verdictOf,
} from "./fixtures.ts"

const PATCHES = patchFiles().map((name) => ({ name, files: filesIn(name) }))

const passed = (name: string) =>
  ({ name, outcome: "passed", durationMillis: 1, steps: [], assertions: [] }) as const

const reportOf = (runbooks: TestReport["runbooks"]): TestReport => ({
  version: 1,
  outcome: "failed",
  runbooks,
  summary: { runbooks: runbooks.length, passed: 0, failed: 0, skipped: 0, warnings: 0 },
})

const runbook = (file: string, tests: TestReport["runbooks"][number]["tests"]) => ({
  path: file,
  durationMillis: 1,
  errors: [],
  warnings: [],
  tests,
})

describe("the fixture gate's patches", () => {
  it("are every patch that changes a fixture, each changing only fixtures", () => {
    const { apply, mixed } = fixturePatches(FIXTURE_FOLDERS, PATCHES)
    expect(mixed).toEqual([])
    expect(apply.length).toBeGreaterThan(0)
    const changesAFixture = PATCHES.filter(({ files }) =>
      files.some((file) => FIXTURE_FOLDERS.some((folder) => file.startsWith(`${folder}/`))),
    ).map(({ name }) => name)
    expect(apply).toEqual(changesAFixture)
  })

  it("refuse a patch that changes a fixture and a file outside the fixtures", () => {
    const { apply, mixed } = fixturePatches(
      ["testdata/sample-runbooks/demo1"],
      [
        { name: "both.patch", files: ["testdata/sample-runbooks/demo1/runbook.mdx", "e2e/x.ts"] },
        { name: "spec.patch", files: ["e2e/x.ts"] },
        { name: "near.patch", files: ["testdata/sample-runbooks/demo10/runbook.mdx"] },
      ],
    )
    expect({ apply, mixed }).toEqual({ apply: [], mixed: ["both.patch"] })
  })

  it("run from each fixture's folder, one per fixture", () => {
    expect(FIXTURE_FOLDERS).toHaveLength(FIXTURES.length)
    expect(new Set(FIXTURE_FOLDERS).size).toBe(FIXTURES.length)
  })
})

describe("the fixture gate's selection", () => {
  const folders = ["testdata/a", "testdata/b"]

  it("runs every fixture when it names none, and only those it names otherwise", () => {
    expect(selectedFixtures(folders, [])).toEqual({ run: folders, unknown: [] })
    expect(selectedFixtures(folders, ["testdata/b/"])).toEqual({ run: ["testdata/b"], unknown: [] })
  })

  it("names a folder that is not a fixture", () => {
    expect(selectedFixtures(folders, ["testdata/c", "testdata/a"])).toEqual({
      run: ["testdata/a"],
      unknown: ["testdata/c"],
    })
  })
})

describe("the fixture gate's verdict", () => {
  const expected = ["/w/a/runbook.mdx", "/w/b/runbook.mdx"]

  it("passes a report whose every expected runbook passed every test case", () => {
    const verdict = verdictOf(
      expected,
      reportOf([
        runbook("/w/a/runbook.mdx", [passed("one"), passed("two")]),
        runbook("/w/b/runbook.mdx", [passed("three")]),
      ]),
    )
    expect(verdict).toEqual({ missing: [], unexpected: [], failures: [], passed: 3 })
  })

  it("names a fixture the report lacks, a runbook that isn't one, and each test case that did not pass", () => {
    const verdict = verdictOf(
      expected,
      reportOf([
        runbook("/w/a/runbook.mdx", [
          passed("one"),
          {
            name: "two",
            outcome: "failed",
            durationMillis: 1,
            message: "deploy: Expected success, got fail",
            steps: [
              {
                block: "plan",
                expected: "success",
                actual: "success",
                passed: true,
                durationMillis: 1,
                outputs: {},
                assertions: [],
              },
              {
                block: "deploy",
                expected: "success",
                actual: "fail",
                passed: false,
                durationMillis: 1,
                message: "The script exited with code 1.",
                outputs: {},
                log: "line 1\nno such bucket\n",
                assertions: [],
              },
            ],
            assertions: [],
          },
          { name: "three", outcome: "skipped", durationMillis: 1, steps: [], assertions: [] },
        ]),
        runbook("/w/c/runbook.mdx", [passed("four")]),
      ]),
    )
    expect(verdict.missing).toEqual(["/w/b/runbook.mdx"])
    expect(verdict.unexpected).toEqual(["/w/c/runbook.mdx"])
    expect(
      verdict.failures.map(({ test, steps }) => ({ test, steps: steps.map((s) => s.block) })),
    ).toEqual([
      { test: "two", steps: ["deploy"] },
      { test: "three", steps: [] },
    ])

    const text = describeVerdict(verdict, "/w", 2)
    expect(text).toContain("MISSING b")
    expect(text).toContain("UNEXPECTED c")
    expect(text).toContain("FAIL a > two: deploy: Expected success, got fail")
    expect(text).toContain("  deploy: The script exited with code 1.")
    expect(text).toContain("    no such bucket")
    expect(text).toContain("2 fixtures: 0 passed every test case, 1 failed, 1 missing")
  })
})
