import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { TestReport } from "@runbooks/cli/contract"
import { FAKE_CREDENTIALS } from "@runbooks/cli/credentialProviders"
import { parseTestFile } from "@runbooks/cli/testFile"
import { FIXTURES } from "../baseline.ts"
import { filesIn, patchFiles } from "../behaviour-changes.ts"
import {
  describeVerdict,
  FIXTURE_FOLDERS,
  fixturePatches,
  type CliExit,
  type CliRun,
  main,
  realEnvironment,
  refusalOutsideCi,
  selectedFixtures,
  skippedLineOutsideCi,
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

describe("the fixture gate's environment", () => {
  it("takes the CLI's fakes flag out, whatever the caller set", () => {
    const flag = FAKE_CREDENTIALS
    expect(realEnvironment({ PATH: "/bin", [flag]: "1" })).toEqual({ PATH: "/bin" })
    expect(realEnvironment({ PATH: "/bin" })).toEqual({ PATH: "/bin" })
  })
})

describe("the fixture gate outside CI", () => {
  const REAL = "RUNBOOKS_REAL_CREDENTIALS"
  const cases: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
    {},
    { GITHUB_ACTIONS: undefined },
    { GITHUB_ACTIONS: "" },
    { GITHUB_ACTIONS: "false" },
    { GITHUB_ACTIONS: "1" },
    { GITHUB_ACTIONS: "TRUE" },
    { CI: "true" },
    { CI: "1" },
    { [REAL]: "0" },
    { [REAL]: "true" },
    { GITHUB_ACTIONS: "true" },
    { [REAL]: "1" },
    { GITHUB_ACTIONS: "false", [REAL]: "1" },
    { GITHUB_ACTIONS: "true", [REAL]: "0" },
  ]

  it("goes on only when GITHUB_ACTIONS is true, as GitHub Actions sets it, or RUNBOOKS_REAL_CREDENTIALS is 1, and not for a CI set by hand", () => {
    expect(
      cases.map((env) => [
        JSON.stringify(env),
        refusalOutsideCi({ PATH: "/usr/bin:/bin", ...env }) === undefined ? "goes on" : "refuses",
      ]),
    ).toEqual([
      ["{}", "refuses"],
      ["{}", "refuses"],
      ['{"GITHUB_ACTIONS":""}', "refuses"],
      ['{"GITHUB_ACTIONS":"false"}', "refuses"],
      ['{"GITHUB_ACTIONS":"1"}', "refuses"],
      ['{"GITHUB_ACTIONS":"TRUE"}', "refuses"],
      ['{"CI":"true"}', "refuses"],
      ['{"CI":"1"}', "refuses"],
      [`{"${REAL}":"0"}`, "refuses"],
      [`{"${REAL}":"true"}`, "refuses"],
      ['{"GITHUB_ACTIONS":"true"}', "goes on"],
      [`{"${REAL}":"1"}`, "goes on"],
      [`{"GITHUB_ACTIONS":"false","${REAL}":"1"}`, "goes on"],
      [`{"GITHUB_ACTIONS":"true","${REAL}":"0"}`, "goes on"],
    ])
  })

  it("names GITHUB_ACTIONS, and says how to run the fixtures with fake sign-ins, and how to run them with the real logins on purpose", () => {
    const message = refusalOutsideCi({}) ?? ""
    expect(message).toContain("GITHUB_ACTIONS")
    expect(message).toContain("bun test baseline/step3Fixtures.test.ts")
    expect(message).toContain(`${REAL}=1`)
  })

  it("gives `just test` one line saying it skipped the fixtures and how to run them, where it refuses, and none where it goes on", () => {
    const skips = cases.filter((env) => skippedLineOutsideCi(env) !== undefined)
    expect(skips).toEqual(cases.filter((env) => refusalOutsideCi(env) !== undefined))
    expect(skips.length).toBeGreaterThan(0)
    const line = skippedLineOutsideCi({}) ?? ""
    expect(line).toContain("GITHUB_ACTIONS")
    expect(line).toContain(`${REAL}=1 just test-runbooks`)
    expect(line).not.toContain("\n")
  })

  const entry = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) => {
    const home = mkdtempSync(path.join(tmpdir(), "gate-home-"))
    const temp = mkdtempSync(path.join(tmpdir(), "gate-tmp-"))
    try {
      const ran = Bun.spawnSync(
        [process.execPath, path.join(import.meta.dir, "fixtures.ts"), ...args],
        {
          cwd: path.resolve(import.meta.dir, "../.."),
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, TMPDIR: temp, ...env },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60_000,
        },
      )
      return {
        exitCode: ran.exitCode,
        stdout: ran.stdout.toString(),
        stderr: ran.stderr.toString(),
        temp: readdirSync(temp),
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(temp, { recursive: true, force: true })
    }
  }

  it("stops its entry with exit 1 and that message, before it reads the fixtures it is asked for or runs `runbooks test`", () => {
    const ran = entry(["testdata/not-a-fixture"])
    expect({
      exitCode: ran.exitCode,
      stdout: ran.stdout,
      temp: ran.temp,
      selected: ran.stderr.includes("Not fixtures the baseline names"),
    }).toEqual({ exitCode: 1, stdout: "", temp: [], selected: false })
    expect(ran.stderr).toContain("bun test baseline/step3Fixtures.test.ts")
    expect(ran.stderr).toContain(`${REAL}=1`)
  })

  it("with --refuse-only, stops with exit 1 and that message where it refuses, and runs nothing and says nothing where it goes on", () => {
    const [refused, ...wentOn] = [
      entry(["--refuse-only"]),
      entry(["--refuse-only"], { GITHUB_ACTIONS: "true" }),
      entry(["--refuse-only"], { [REAL]: "1" }),
    ]
    expect({ exitCode: refused?.exitCode, stdout: refused?.stdout, temp: refused?.temp }).toEqual({
      exitCode: 1,
      stdout: "",
      temp: [],
    })
    expect(refused?.stderr).toContain(`${REAL}=1 just test-runbooks`)
    expect(wentOn).toEqual([
      { exitCode: 0, stdout: "", stderr: "", temp: [] },
      { exitCode: 0, stdout: "", stderr: "", temp: [] },
    ])
  })
})

describe("the fixture gate's run", () => {
  const DEMO = "testdata/sample-runbooks/demo1"
  const LAMBDA = "testdata/sample-runbooks/lambda"

  type Outcome = "passed" | "failed" | "no report"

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

  it("runs every selected fixture in one run, without the fakes flag, and passes when it passes", () => {
    const { runs, runCli } = gate(["passed"])
    const { code, summary } = main([DEMO, LAMBDA], { env, runCli })
    expect(runs).toEqual([{ folders: [DEMO, LAMBDA], flag: undefined }])
    expect(summary).toContain(
      "2 fixtures: 2 passed every test case, 0 failed, 0 missing; 2 test cases passed, 0 did not.",
    )
    expect(code).toBe(0)
  })

  it("fails when a test case fails, though the run exited 0", () => {
    const { runCli } = gate(["failed"])
    const { code, summary } = main([DEMO, LAMBDA], { env, runCli })
    expect(summary).toContain("2 fixtures: 0 passed every test case, 2 failed, 0 missing")
    expect(code).toBe(1)
  })

  it("fails when the run exited non-zero, though its report passed", () => {
    const { runCli } = gate(["passed"], [1])
    expect(main([DEMO, LAMBDA], { env, runCli }).code).toBe(1)
  })

  it("fails with no verdict when the run wrote no report", () => {
    const { runCli } = gate(["no report"])
    expect(main([DEMO, LAMBDA], { env, runCli })).toEqual({ code: 1, summary: undefined })
  })

  it("fails, running nothing, when it is asked for a folder that is not a fixture", () => {
    const { runs, runCli } = gate([])
    expect(main([DEMO, "testdata/sample-runbooks/nope"], { env, runCli }).code).toBe(1)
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
