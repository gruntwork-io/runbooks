import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { TestReport } from "@runbooks/cli/contract"
import { FAKE_CREDENTIALS } from "@runbooks/cli/credentialProviders"
import { parseTestFile } from "@runbooks/cli/testFile"
import { FIXTURES } from "../baseline.ts"
import { filesIn, patchFiles } from "../behaviour-changes.ts"
import {
  combinedVerdict,
  describeGate,
  describeVerdict,
  FIXTURE_FOLDERS,
  fixturePatches,
  passEnvironment,
  type CliExit,
  type CliRun,
  main,
  passesOf,
  selectedFixtures,
  SIGNS_IN_WITH_FAKES,
  testFilesOf,
  type Verdict,
  verdictOf,
  verdictPassed,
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

/** A test file with one test, `name`, and no steps, as `testFilesOf` would read it. */
const testFile = (name: string) =>
  Effect.runSync(parseTestFile("runbook_test.yml", `version: 1\ntests:\n  - name: ${name}\n`))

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
      new Map([
        ["/w/a/runbook.mdx", testFile("one")],
        ["/w/b/runbook.mdx", testFile("three")],
      ]),
    )
    expect(verdict).toEqual({
      missing: [],
      unexpected: [],
      failures: [],
      unwrittenSkips: [],
      noTestFile: [],
      passed: 3,
    })
    expect(verdictPassed(verdict)).toBe(true)
  })

  // Without its test file the gate can't tell a written skip from an
  // unwritten one, so a lookup that misses would turn that check off.
  it("fails a runbook of the report whose test file it has not read, and says so", () => {
    const verdict = verdictOf(
      expected,
      reportOf([
        runbook("/w/a/runbook.mdx", [passed("one")]),
        runbook("/w/b/runbook.mdx", [passed("three")]),
      ]),
      new Map([["/w/a/runbook.mdx", testFile("one")]]),
    )
    expect(verdict.noTestFile).toEqual(["/w/b/runbook.mdx"])
    expect(verdictPassed(verdict)).toBe(false)
    const text = describeVerdict(verdict, "/w", 2)
    expect(text).toContain("NO TEST FILE b: the gate could not read its runbook_test.yml")
    expect(text).toContain("; 1 had no test file the gate could read.")
  })

  it("passes only a verdict with nothing missing, unexpected, failed, skipped unwritten or unread", () => {
    const clean: Verdict = {
      missing: [],
      unexpected: [],
      failures: [],
      unwrittenSkips: [],
      noTestFile: [],
      passed: 1,
    }
    const failure = { runbook: "/w/a/runbook.mdx", test: "one", message: undefined, steps: [] }
    const skip = {
      runbook: "/w/a/runbook.mdx",
      skip: { kind: "leftAsItIs", test: "one", block: "pick", message: undefined },
    } as const
    expect(verdictPassed(clean)).toBe(true)
    expect(
      [
        { missing: ["/w/a/runbook.mdx"] },
        { unexpected: ["/w/c/runbook.mdx"] },
        { failures: [failure] },
        { unwrittenSkips: [skip] },
        { noTestFile: ["/w/a/runbook.mdx"] },
      ].map((one) => [Object.keys(one)[0], verdictPassed({ ...clean, ...one })]),
    ).toEqual([
      ["missing", false],
      ["unexpected", false],
      ["failures", false],
      ["unwrittenSkips", false],
      ["noTestFile", false],
    ])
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
      new Map([
        ["/w/a/runbook.mdx", testFile("one")],
        ["/w/c/runbook.mdx", testFile("four")],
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

  // A test with no steps whose run left a DirPicker as it is: the step
  // passed, skipped, though no step of the test file says skip.
  it("names a step a test with no steps skipped, though the test case passed", () => {
    const skipped = {
      name: "every block",
      outcome: "passed",
      durationMillis: 1,
      steps: [
        {
          block: "pick",
          expected: "success",
          actual: "skip",
          passed: true,
          durationMillis: 1,
          message: "Left as it is: the test's inputs don't name it, and it needs path.",
          outputs: {},
          assertions: [],
        },
      ],
      assertions: [],
    } as const
    const report = reportOf([
      runbook("/w/a/runbook.mdx", [skipped]),
      runbook("/w/b/runbook.mdx", [{ ...skipped, name: "its steps" }]),
    ])
    const testFiles = new Map([
      [
        "/w/a/runbook.mdx",
        Effect.runSync(parseTestFile("a.yml", "version: 1\ntests:\n  - name: every block\n")),
      ],
      [
        "/w/b/runbook.mdx",
        Effect.runSync(
          parseTestFile(
            "b.yml",
            "version: 1\ntests:\n  - name: its steps\n    steps:\n      - block: pick\n",
          ),
        ),
      ],
    ])
    const verdict = verdictOf(expected, report, testFiles)
    expect(verdict.failures).toEqual([])
    expect(verdict.unwrittenSkips.map(({ runbook: file, skip }) => [file, skip.block])).toEqual([
      ["/w/a/runbook.mdx", "pick"],
    ])
    const text = describeVerdict(verdict, "/w", 2)
    expect(text).toContain(
      'SKIPPED a > test "every block" has no steps, and its run skipped "pick"',
    )
    expect(text).toContain(
      "2 test cases passed, 0 did not; 1 skipped a block no step says to skip.",
    )
  })
})

describe("the fixture gate's fakes pass", () => {
  const folders = ["testdata/a", "testdata/b", "testdata/c"]
  const onFakes = { "testdata/b": "its AwsAuth block signs in with the fake's secret key" }

  it("runs each selected fixture the list names on the fakes, and every other in the real pass", () => {
    expect(passesOf(folders, folders, onFakes)).toEqual({
      real: ["testdata/a", "testdata/c"],
      fakes: ["testdata/b"],
      unknown: [],
    })
    expect(passesOf(folders, ["testdata/a"], onFakes)).toEqual({
      real: ["testdata/a"],
      fakes: [],
      unknown: [],
    })
  })

  // One that names no folder, and one spelled so that its fixture would
  // run in the real pass as well as on the fakes.
  it("names each entry of the list that is not a fixture's folder", () => {
    const passes = passesOf(folders, folders, { "testdata/x": "gone", "testdata/a/": "spelled" })
    expect(passes.unknown).toEqual(["testdata/x", "testdata/a/"])
    expect(passes.real).toEqual(folders)
  })

  it("lists only fixtures' folders, each with why", () => {
    expect(passesOf(FIXTURE_FOLDERS, FIXTURE_FOLDERS, SIGNS_IN_WITH_FAKES).unknown).toEqual([])
    expect(Object.values(SIGNS_IN_WITH_FAKES).filter((why) => why.trim() === "")).toEqual([])
  })

  it("sets the CLI's fakes flag on the fakes pass, and takes it out of the real pass", () => {
    const flag = FAKE_CREDENTIALS
    expect(passEnvironment({ PATH: "/bin", [flag]: "1" }, false)).toEqual({ PATH: "/bin" })
    expect(passEnvironment({ PATH: "/bin" }, true)).toEqual({ PATH: "/bin", [flag]: "1" })
    expect(passEnvironment({ [flag]: "true" }, true)).toEqual({ [flag]: "1" })
  })

  const clean: Verdict = {
    missing: [],
    unexpected: [],
    failures: [],
    unwrittenSkips: [],
    noTestFile: [],
    passed: 1,
  }

  it("counts both passes in one verdict, and says how many fixtures ran on the fakes", () => {
    const real: Verdict = { ...clean, missing: ["/w/a/runbook.mdx"], passed: 2 }
    const fakes: Verdict = {
      ...clean,
      unexpected: ["/w/d/runbook.mdx"],
      failures: [{ runbook: "/w/c/runbook.mdx", test: "one", message: undefined, steps: [] }],
      passed: 3,
    }
    const verdict = combinedVerdict(
      ["/w/a/runbook.mdx", "/w/b/runbook.mdx", "/w/c/runbook.mdx"],
      [
        { runbooks: ["/w/a/runbook.mdx", "/w/b/runbook.mdx"], verdict: real },
        { runbooks: ["/w/c/runbook.mdx"], verdict: fakes },
      ],
    )
    expect(verdict).toEqual({
      missing: ["/w/a/runbook.mdx"],
      unexpected: ["/w/d/runbook.mdx"],
      failures: fakes.failures,
      unwrittenSkips: [],
      noTestFile: [],
      passed: 5,
    })
    expect(describeVerdict(verdict, "/w", 3, 1)).toContain(
      "3 fixtures: 1 passed every test case, 1 failed, 1 missing; 1 of them ran on the fake credentials; 5 test cases passed, 1 did not.",
    )
    expect(describeVerdict(verdict, "/w", 3, 0)).toContain(
      "1 missing; 0 of them ran on the fake credentials; 5 test cases",
    )
    expect(describeVerdict(verdict, "/w", 3)).not.toContain("fake credentials")
    expect(
      describeGate(verdict, "/w", { real: ["testdata/a", "testdata/b"], fakes: ["testdata/c"] }),
    ).toContain("3 fixtures: 1 passed every test case, 1 failed, 1 missing; 1 of them ran on")
  })

  it("keeps what the fakes pass's report lacks, skipped unwritten, or has no test file of", () => {
    const skip = {
      runbook: "/w/b/runbook.mdx",
      skip: { kind: "neverRuns", test: "every block", block: "pr" },
    } as const
    const verdict = combinedVerdict(
      ["/w/a/runbook.mdx", "/w/b/runbook.mdx", "/w/c/runbook.mdx"],
      [
        { runbooks: ["/w/a/runbook.mdx"], verdict: clean },
        {
          runbooks: ["/w/b/runbook.mdx", "/w/c/runbook.mdx"],
          verdict: {
            ...clean,
            missing: ["/w/c/runbook.mdx"],
            unwrittenSkips: [skip],
            noTestFile: ["/w/b/runbook.mdx"],
          },
        },
      ],
    )
    expect({
      missing: verdict.missing,
      unwrittenSkips: verdict.unwrittenSkips,
      noTestFile: verdict.noTestFile,
    }).toEqual({
      missing: ["/w/c/runbook.mdx"],
      unwrittenSkips: [skip],
      noTestFile: ["/w/b/runbook.mdx"],
    })
  })

  // A fixture on the fakes whose pass didn't run is in no pass's report:
  // it is missing, not passed.
  it("counts a selected fixture no pass ran as missing", () => {
    const verdict = combinedVerdict(
      ["/w/a/runbook.mdx", "/w/b/runbook.mdx"],
      [{ runbooks: ["/w/a/runbook.mdx"], verdict: clean }],
    )
    expect(verdict.missing).toEqual(["/w/b/runbook.mdx"])
    expect(verdictPassed(verdict)).toBe(false)
    expect(describeGate(verdict, "/w", { real: ["testdata/a"], fakes: ["testdata/b"] })).toContain(
      "2 fixtures: 1 passed every test case, 0 failed, 1 missing",
    )
  })
})

describe("the fixture gate's run", () => {
  const REAL = "testdata/sample-runbooks/demo1"
  const FAKES = "testdata/sample-runbooks/lambda"
  const ON_FAKES = { [FAKES]: "its AwsAuth block signs in with the fake's secret key" }

  /** What a run of `runbooks test` reports: each of its runbooks with one test case that passed, or failed. */
  type Outcome = "passed" | "failed" | "no report"

  /**
   * A `runbooks test` that writes the report `outcomes` gives the nth run,
   * exits as `exits` gives it, and records each run's fixture folders and
   * its value of the fakes flag.
   */
  const gate = (outcomes: ReadonlyArray<Outcome>, exits: ReadonlyArray<number> = []) => {
    const runs: Array<{ folders: ReadonlyArray<string>; flag: string | undefined }> = []
    const runCli = (run: CliRun): CliExit => {
      const index = runs.length
      runs.push({
        folders: run.runbooks.map((folder) => path.relative(run.cwd, folder)),
        flag: run.env[FAKE_CREDENTIALS],
      })
      const outcome = outcomes[index] ?? "passed"
      if (outcome !== "no report") {
        const test = {
          name: "one",
          outcome,
          durationMillis: 1,
          ...(outcome === "failed" ? { message: "deploy: Expected success, got fail" } : {}),
          steps: [],
          assertions: [],
        } as const
        writeFileSync(
          run.reportFile,
          JSON.stringify(
            reportOf(
              run.runbooks.map((folder) => runbook(path.join(folder, "runbook.mdx"), [test])),
            ),
          ),
        )
      }
      return { exitCode: exits[index] ?? 0, signalCode: null }
    }
    return { runs, runCli }
  }
  const env = { PATH: "/usr/bin:/bin", [FAKE_CREDENTIALS]: "1" }

  it("runs the fixtures on the fakes with the flag, the rest without it, and passes when both pass", () => {
    const { runs, runCli } = gate(["passed", "passed"])
    const { code, summary } = main([REAL, FAKES], { onFakes: ON_FAKES, env, runCli })
    expect(runs).toEqual([
      { folders: [REAL], flag: undefined },
      { folders: [FAKES], flag: "1" },
    ])
    expect(summary).toContain(
      "2 fixtures: 2 passed every test case, 0 failed, 0 missing; 1 of them ran on the fake credentials; 2 test cases passed, 0 did not.",
    )
    expect(code).toBe(0)
  })

  it("fails when the fakes pass's test case fails, though both runs exited 0", () => {
    const { runCli } = gate(["passed", "failed"])
    const { code, summary } = main([REAL, FAKES], { onFakes: ON_FAKES, env, runCli })
    expect(summary).toContain("2 fixtures: 1 passed every test case, 1 failed, 0 missing")
    expect(code).toBe(1)
  })

  it("fails when a pass's run exited non-zero, though its report passed", () => {
    const { runCli } = gate(["passed", "passed"], [0, 1])
    expect(main([REAL, FAKES], { onFakes: ON_FAKES, env, runCli }).code).toBe(1)
  })

  it("fails with no verdict when a pass wrote no report", () => {
    const { runCli } = gate(["passed", "no report"])
    expect(main([REAL, FAKES], { onFakes: ON_FAKES, env, runCli })).toEqual({
      code: 1,
      summary: undefined,
    })
  })

  it("fails, running nothing, when the fakes list names a folder that is not a fixture", () => {
    const { runs, runCli } = gate([])
    const onFakes = { ...ON_FAKES, "testdata/sample-runbooks/nope": "gone" }
    expect(main([REAL, FAKES], { onFakes, env, runCli }).code).toBe(1)
    expect(runs).toEqual([])
  })
})

describe("the fixture gate's test files", () => {
  it("are each fixture folder's runbook_test.yml, by its runbook's path, and leave out one that doesn't decode", () => {
    const root = mkdtempSync(path.join(tmpdir(), "gate-test-files-"))
    try {
      for (const [folder, text] of [
        ["good", "version: 1\ntests:\n  - name: one\n"],
        ["bad", "version: 1\ntests:\n  - name: one\n    step: []\n"],
      ] as const) {
        mkdirSync(path.join(root, folder))
        writeFileSync(path.join(root, folder, "runbook_test.yml"), text)
      }
      const files = testFilesOf([path.join(root, "good"), path.join(root, "bad")])
      expect([...files.keys()]).toEqual([path.join(root, "good", "runbook.mdx")])
      expect(files.get(path.join(root, "good", "runbook.mdx"))?.tests.map((t) => t.name)).toEqual([
        "one",
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
