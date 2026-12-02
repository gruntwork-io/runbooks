import { describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import type { Verdict } from "./fixtures.ts"
import {
  cliPassed,
  fixturesIn,
  linesOutside,
  passedIn,
  registryLines,
  UNIT_TESTS,
  windowFaults,
} from "./toyBlock.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const PATCH = path.join(import.meta.dir, "toy-block.patch")

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })

describe("the toy block", () => {
  it("applies to this tree, so the gate can add it", () => {
    const check = git("apply", "--check", PATCH)
    // To remake it: `git apply` it, change it, `git add -N blocks/toy`, write
    // `git diff -- blocks/toy blocks/index.ts blocks/views.ts` over it, `git reset blocks/toy`
    // and `git apply --reverse` it.
    expect({ exit: check.exitCode, stderr: check.stderr.toString() }).toEqual({
      exit: 0,
      stderr: "",
    })
  })

  it("adds a block with a fixture in blocks/toy/, and lines only to the registry's two files", () => {
    const numstat = git("apply", "--numstat", PATCH).stdout.toString()
    expect(linesOutside(numstat, "blocks/toy/").map(({ file }) => file)).toEqual([
      "blocks/index.ts",
      "blocks/views.ts",
    ])
    expect(fixturesIn(numstat, "blocks/toy/")).toEqual(["blocks/toy/testdata/says"])
  })
})

describe("the toy block gate", () => {
  it("runs, with the toy in, the seven unit tests known to read every block, its docs page or the frozen tags, each of which exists, and not itself", () => {
    const runs = (file: string) =>
      UNIT_TESTS.some((named) => file === named || file.startsWith(`${named}/`))
    expect(
      [
        "blocks/index.test.ts",
        "blocks/views.test.ts",
        "scripts/docs/coverage.test.ts",
        "scripts/docs/site-pages.test.ts",
        "scripts/import-graph.test.ts",
        "scripts/test-files/skips.test.ts",
        "baseline/baseline.test.ts",
      ].filter((file) => !runs(file)),
    ).toEqual([])
    expect(UNIT_TESTS.filter((named) => !existsSync(path.join(ROOT, named)))).toEqual([])
    expect(runs("baseline/gate/toyBlock.test.ts")).toBe(false)
  })

  it("counts the lines a patch adds outside the folder, and no line it only removes", () => {
    const numstat = [
      "1\t0\tblocks/index.ts",
      "10\t0\tblocks/toy/View.tsx",
      "0\t3\tdocs/old.md",
      "3\t0\tblocks/toyish/block.ts",
      "2\t1\tblocks/views.ts",
      "",
    ].join("\n")
    expect(linesOutside(numstat, "blocks/toy/")).toEqual([
      { file: "blocks/index.ts", added: 1 },
      { file: "blocks/toyish/block.ts", added: 3 },
      { file: "blocks/views.ts", added: 2 },
    ])
  })

  it("lets a block add a line to each of the registry's two files, or one, and no more", () => {
    const index = { file: "blocks/index.ts", added: 1 }
    const views = { file: "blocks/views.ts", added: 1 }
    expect(registryLines([index, views])).toEqual({ total: 2, fits: true })
    expect(registryLines([index])).toEqual({ total: 1, fits: true })
    expect(registryLines([index, { ...views, added: 2 }])).toEqual({ total: 3, fits: false })
  })

  it("refuses a binary file's count, which is no line count", () => {
    expect(() => linesOutside("-\t-\tblocks/toy/icon.png\n", "blocks/toy/")).toThrow(
      "Not a line count",
    )
  })

  it("finds the fixtures the patch adds, each a folder with a runbook_test.yml", () => {
    const numstat = [
      "5\t0\tblocks/toy/testdata/says/runbook.mdx",
      "16\t0\tblocks/toy/testdata/says/runbook_test.yml",
      "16\t0\tblocks/toy/testdata/again/runbook_test.yml",
      "4\t0\tblocks/toy/testdata/notes.yml",
      "16\t0\tblocks/other/testdata/says/runbook_test.yml",
    ].join("\n")
    expect(fixturesIn(numstat, "blocks/toy/")).toEqual([
      "blocks/toy/testdata/says",
      "blocks/toy/testdata/again",
    ])
  })

  it("passes over MCP only a fixture whose own test case passed, not one that failed, was skipped or is missing", () => {
    const junit = `<testsuites>
      <testcase name="passes every test case of blocks/toy/testdata/a, but one" time="1" />
      <testcase name="passes every test case of blocks/toy/testdata/b, but one" time="1">
        <failure message="expected passed" />
      </testcase>
      <testcase name="passes every test case of blocks/toy/testdata/c, but one" time="0">
        <skipped />
      </testcase>
      <testcase name="passes every test case of blocks/toy/testdata/bc, but one" time="1" />
    </testsuites>`
    expect(
      passedIn(junit, [
        "blocks/toy/testdata/a",
        "blocks/toy/testdata/b",
        "blocks/toy/testdata/c",
        "blocks/toy/testdata/d",
      ]),
    ).toEqual(["blocks/toy/testdata/a"])
  })
})

describe("the toy block gate's window step", () => {
  const SPEC = "step-3-fixtures.spec.ts"
  const REGISTRY =
    "drives each block's fixtures, or names each in NOT_DRIVEN, opened by a spec or with why not"
  const SAYS = "blocks/toy/testdata/says"

  /** A spec in Playwright's JSON report: one test, run once, that ended `status`. */
  const spec = (title: string, status: "passed" | "failed" | "skipped") => ({
    title,
    ok: status !== "failed",
    tags: [],
    tests: [
      {
        timeout: 60_000,
        annotations: [],
        expectedStatus: status === "skipped" ? "skipped" : "passed",
        projectId: "",
        projectName: "",
        results: [{ workerIndex: 0, status, duration: 1, errors: [], retry: 0 }],
        status: status === "passed" ? "expected" : status === "failed" ? "unexpected" : "skipped",
      },
    ],
    id: title,
    file: SPEC,
    line: 1,
    column: 1,
  })

  /**
   * Playwright's JSON report of the window step's run, as
   * e2e/step-3-fixtures.spec.ts lays it out: the registry's test, which
   * passed, then a describe for each of `describes`, by title, with a test
   * that ended so.
   */
  const reportOf = (describes: Readonly<Record<string, "passed" | "failed" | "skipped">>) =>
    JSON.stringify({
      config: {},
      suites: [
        {
          title: SPEC,
          file: SPEC,
          line: 0,
          column: 0,
          specs: [spec(REGISTRY, "passed")],
          suites: Object.entries(describes).map(([title, status]) => ({
            title,
            file: SPEC,
            line: 547,
            column: 3,
            specs: [spec("says", status)],
          })),
        },
      ],
      errors: [],
      stats: {},
    })

  it("passes a fixture whose test passed", () => {
    expect(windowFaults(reportOf({ [SAYS]: "passed" }), [SAYS])).toEqual([])
  })

  it("fails a run of the registry's test alone, which Playwright exits 0 on, naming the fixture no test ran", () => {
    expect(windowFaults(reportOf({}), [SAYS])).toEqual([
      `${SAYS}: no test in the window's run has it for a title`,
    ])
  })

  it("fails a fixture whose test failed or was skipped, naming the test and how it ended", () => {
    expect(windowFaults(reportOf({ [SAYS]: "failed" }), [SAYS])).toEqual([
      `${SPEC} › ${SAYS} › says: failed`,
    ])
    expect(windowFaults(reportOf({ [SAYS]: "skipped" }), [SAYS])).toEqual([
      `${SPEC} › ${SAYS} › says: skipped`,
    ])
  })

  it("takes a describe only by its whole title, not one that holds the folder or starts with it", () => {
    const report = reportOf({ [`${SAYS}-again`]: "passed", [`the toy's ${SAYS}`]: "passed" })
    expect(windowFaults(report, [SAYS])).toEqual([
      `${SAYS}: no test in the window's run has it for a title`,
    ])
  })
})

describe("the toy block gate's runbooks test step", () => {
  const clean: Verdict = {
    missing: [],
    unexpected: [],
    failures: [],
    unwrittenSkips: [],
    noTestFile: [],
    passed: 1,
  }

  it("passes a run that exited 0 with a clean verdict and a test case that passed", () => {
    expect(cliPassed(true, clean)).toBe(true)
  })

  it("fails a run that exited non-zero, a verdict the gate fails, such as an unwritten skip, or no test case", () => {
    const skip = {
      runbook: "/w/a/runbook.mdx",
      skip: { kind: "neverRuns", test: "every block", block: "pr" },
    } as const
    expect([
      cliPassed(false, clean),
      cliPassed(true, { ...clean, unwrittenSkips: [skip] }),
      cliPassed(true, { ...clean, passed: 0 }),
    ]).toEqual([false, false, false])
  })
})
