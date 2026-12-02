import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Schema } from "effect"
import * as registry from "@runbooks/blocks"
import { appVersion } from "@runbooks/cli/appVersion"
import { TestReport, type TestCaseReport } from "@runbooks/cli/contract"
import { parseTestFile } from "@runbooks/cli/testFile"
import {
  repositorySkips,
  skipMessage,
  unwrittenSkipMessage,
  unwrittenSkips,
  writtenSkips,
} from "./skips.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
/** The version `runbooks test` opens a runbook as. */
const VERSION = appVersion()

/** A runbook with a sign-in block and a Command that reads it. */
const RUNBOOK = [
  "# Deploy",
  '<AwsAuth id="aws" title="Sign in to AWS" />',
  '<Command id="deploy" title="Deploy" envFrom={["aws"]} command="true" />',
].join("\n\n")

/** A test file whose one test skips each block it names. */
const skipping = (...blocks: ReadonlyArray<string>) =>
  [
    "version: 1",
    "tests:",
    "  - name: no login",
    "    steps:",
    ...blocks.flatMap((block) => [`      - block: ${block}`, "        expect: skip"]),
  ].join("\n")

describe("a test file's skips", () => {
  const check = (testFile: string, runbook = RUNBOOK) =>
    writtenSkips(registry, VERSION, "rb/runbook_test.yml", testFile, {
      path: "/rb/runbook.mdx",
      text: runbook,
    }).map(skipMessage)

  it("may skip a sign-in block", () => {
    expect(check(skipping("aws"))).toEqual([])
  })

  it("may not skip any other block, saying which and what to write instead", () => {
    expect(check(skipping("aws", "deploy"))).toEqual([
      'rb/runbook_test.yml: test "no login", step 2: expect: skip of <Command> "deploy", which isn\'t a sign-in block, doesn\'t run it and checks nothing. Run it with what it expects, giving it stand-ins for the tools it calls and fakes for what it reaches (https://runbooks.gruntwork.io/authoring/testing/#test-case-environment), leave it out of the steps, or, where it waits for a sign-in block that finds no login, expect blocked.',
    ])
  })

  it("checks each test case's steps, not only the first's", () => {
    const testFile = [
      skipping("aws"),
      "  - name: deployed",
      "    steps:",
      "      - block: deploy",
      "        expect: skip",
    ].join("\n")
    expect(check(testFile)).toEqual([
      expect.stringMatching(
        /^rb\/runbook_test\.yml: test "deployed", step 1: expect: skip of <Command> "deploy"/u,
      ),
    ])
  })

  it("may not skip a block a test never runs, saying to expect it ready or blocked", () => {
    const runbook = [
      "# Propose",
      '<GitHubAuth id="gh-auth" title="Sign in to GitHub" />',
      '<GitClone id="infra" title="Clone" prefilledUrl="https://github.com/acme/infra" />',
      '<GitHubPullRequest id="pr" title="Propose" repository="infra" gitAuthId="gh-auth" />',
    ].join("\n\n")
    expect(check(skipping("gh-auth", "pr"), runbook)).toEqual([
      'rb/runbook_test.yml: test "no login", step 2: expect: skip of <GitHubPullRequest> "pr", which a test never runs, checks nothing. Expect ready, which checks that it would run, or, where it waits, blocked.',
    ])
  })

  it("may not skip a block the runbook doesn't have, saying to name one it has", () => {
    expect(check(skipping("gone"))).toEqual([
      'rb/runbook_test.yml: test "no login", step 1: expect: skip of "gone", which the runbook doesn\'t have, checks nothing. Name a block the runbook has.',
    ])
  })

  it("finds a sign-in block by its alias, and by its id as written", () => {
    const runbook = [
      "# Ship",
      '<GitHubAuth id="gh-auth" title="Sign in to GitHub" />',
      '<Command id="ship" title="Ship" envFrom={["gh-auth"]} command="true" />',
    ].join("\n\n")
    expect(check(skipping("gh-auth", "ship"), runbook)).toEqual([
      expect.stringContaining('step 2: expect: skip of <Command> "ship"'),
    ])
    // Written as its id: the runner reads gh_auth as the block written gh-auth.
    expect(check(skipping("gh_auth", "ship"), runbook)).toEqual([
      expect.stringContaining('step 2: expect: skip of <Command> "ship"'),
    ])
  })

  it("reads a step of an id two blocks have as the first, as the runner runs it", () => {
    const runbook = [
      "# Ship",
      '<Command id="ship" title="Ship" command="true" />',
      '<GitHubAuth id="ship" title="Sign in to GitHub" />',
    ].join("\n\n")
    expect(check(skipping("ship"), runbook)).toEqual([
      expect.stringContaining('step 1: expect: skip of <Command> "ship"'),
    ])
  })

  it("can't be checked when the runbook doesn't open, and says so", () => {
    expect(check(skipping("aws"), "# Bad\n\n<Nope />\n")).toEqual([
      expect.stringMatching(
        /^rb\/runbook_test\.yml: its runbook doesn't open, so the check can't tell which blocks sign in: /u,
      ),
    ])
  })

  it("can't be checked when it doesn't decode, and says why, at its line", () => {
    expect(check("version: 1\ntests:\n  - name: a\n    step: []\n")).toEqual([
      expect.stringMatching(
        /^rb\/runbook_test\.yml:4:5: tests\[0\]\.step: there is no key step here/u,
      ),
    ])
  })
})

describe("the repository's test files", () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "skips-"))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /** Writes `folder`'s runbook, unless it is null, and test file under the temporary root. */
  const fixture = (folder: string, testFile: string, runbook: string | null = RUNBOOK) => {
    mkdirSync(path.join(root, folder), { recursive: true })
    if (runbook !== null) writeFileSync(path.join(root, folder, "runbook.mdx"), runbook)
    writeFileSync(path.join(root, folder, "runbook_test.yml"), testFile)
  }

  it("are those under testdata/ and each block's testdata/, and nothing else", () => {
    fixture("testdata/feature-demos/deploy", skipping("deploy"))
    fixture("blocks/command/testdata/deploy", skipping("aws", "deploy"))
    fixture("blocks/command/examples/deploy", skipping("deploy"))
    fixture("docs/deploy", skipping("deploy"))
    expect(
      repositorySkips(registry, VERSION, root).map((problem) =>
        problem.kind === "notSignIn" ? [problem.file, problem.test, problem.step] : problem,
      ),
    ).toEqual([
      ["testdata/feature-demos/deploy/runbook_test.yml", "no login", 1],
      ["blocks/command/testdata/deploy/runbook_test.yml", "no login", 2],
    ])
  })

  it("can't be checked without a runbook next to each", () => {
    fixture("testdata/alone", skipping("deploy"), null)
    mkdirSync(path.join(root, "blocks"))
    expect(repositorySkips(registry, VERSION, root).map(skipMessage)).toEqual([
      "testdata/alone/runbook_test.yml: it has no runbook.mdx next to it.",
    ])
  })

  it("can't be checked when its runbook can't be read, and says why, not that it has none", () => {
    fixture("testdata/folder", skipping("deploy"), null)
    mkdirSync(path.join(root, "testdata/folder/runbook.mdx"))
    mkdirSync(path.join(root, "blocks"))
    expect(repositorySkips(registry, VERSION, root).map(skipMessage)).toEqual([
      expect.stringMatching(
        /^testdata\/folder\/runbook_test\.yml: its runbook\.mdx can't be read: .*EISDIR/u,
      ),
    ])
  })

  it("are empty in an empty tree", () => {
    mkdirSync(path.join(root, "testdata"))
    mkdirSync(path.join(root, "blocks"))
    expect(repositorySkips(registry, VERSION, root)).toEqual([])
  })
})

describe("a run's skips that no step wrote", () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "skips-run-"))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // A DirPicker needs a path, and a test with no steps that doesn't give
  // one leaves it as it is: the run reports its step skipped.
  const RUNBOOK_WITH_PICKER = [
    "# Pick",
    '<DirPicker title="Pick the folder" id="pick" rootDir="." />',
    '<Command id="hello" title="Hello" command="true" />',
  ].join("\n\n")
  const TESTS = [
    "version: 1",
    "tests:",
    "  - name: no steps",
    "  - name: no steps, its path given",
    "    inputs:",
    "      pick.path: here",
    "  - name: steps",
    "    steps:",
    "      - block: hello",
    "        expect: skip",
  ].join("\n")

  /** `runbooks test --output json` over the runbook, from source, as CI runs it. */
  const run = () => {
    mkdirSync(path.join(root, "rb"))
    writeFileSync(path.join(root, "rb", "runbook.mdx"), RUNBOOK_WITH_PICKER)
    writeFileSync(path.join(root, "rb", "runbook_test.yml"), TESTS)
    const ran = spawnSync(
      process.execPath,
      [path.join(ROOT, "packages/cli/src/main.ts"), "test", "--output", "json", "rb"],
      {
        cwd: root,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: root,
          TMPDIR: root,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    )
    return Schema.decodeUnknownSync(Schema.fromJsonString(TestReport))(ran.stdout)
  }

  it("are those of a test with no steps, and not one written in a test's steps", () => {
    const report = run()
    const [runbook] = report.runbooks
    const testFile = Effect.runSync(parseTestFile("rb/runbook_test.yml", TESTS))
    // Every test case passed: the skips are what the run reports, not failures.
    expect(runbook?.tests.map((test) => [test.name, test.outcome])).toEqual([
      ["no steps", "passed"],
      ["no steps, its path given", "passed"],
      ["steps", "passed"],
    ])
    const skips = unwrittenSkips(testFile, runbook?.tests ?? [])
    expect(skips.map(({ kind, test, block }) => [kind, test, block])).toEqual([
      ["leftAsItIs", "no steps", "pick"],
    ])
    // The message names the test and block, gives the runner's reason, and says what to change.
    const said = runbook?.tests[0]?.steps.find((step) => step.block === "pick")?.message
    expect(said).toBeDefined()
    const [message] = skips.map(unwrittenSkipMessage)
    expect(message).toStartWith('test "no steps" has no steps, and its run skipped "pick"')
    expect(message).toContain(`(${said})`)
    expect(message).toEndWith(
      ": give the block its values in the test's inputs, or list the test's steps.",
    )
  }, 60_000)

  /** A step of a report: `expected` as the runner expected it, and skipped. */
  const skipped = (block: string, expected: "success" | "skip", message?: string) => ({
    block,
    expected,
    actual: "skip",
    passed: true,
    durationMillis: 1,
    ...(message === undefined ? {} : { message }),
    outputs: {},
    assertions: [],
  })
  const reported = (name: string, steps: TestCaseReport["steps"]): TestCaseReport => ({
    name,
    outcome: "passed",
    durationMillis: 1,
    steps,
    assertions: [],
  })
  const LEFT = "Left as it is: it needs path."

  // In a test with no steps the runner expects a block a test never runs
  // to skip, and says nothing of it; a form it leaves as it is succeeds
  // skipped, with why.
  it("are each skip of a test with no steps, a block a test never runs as well as a form left as it is", () => {
    const testFile = Effect.runSync(
      parseTestFile("rb/runbook_test.yml", "version: 1\ntests:\n  - name: every block\n"),
    )
    const skips = unwrittenSkips(testFile, [
      reported("every block", [
        skipped("pick", "success", LEFT),
        skipped("other", "success", LEFT),
        skipped("pr", "skip"),
      ]),
    ])
    expect(skips).toEqual([
      { kind: "leftAsItIs", test: "every block", block: "pick", message: LEFT },
      { kind: "leftAsItIs", test: "every block", block: "other", message: LEFT },
      { kind: "neverRuns", test: "every block", block: "pr" },
    ])
  })

  it("count `steps: []` as no steps, and judge no test whose steps are written", () => {
    const testFile = Effect.runSync(
      parseTestFile(
        "rb/runbook_test.yml",
        [
          "version: 1",
          "tests:",
          "  - name: empty",
          "    steps: []",
          "  - name: written",
          "    steps:",
          "      - block: pick",
          "        expect: skip",
        ].join("\n"),
      ),
    )
    const skips = unwrittenSkips(testFile, [
      reported("empty", [skipped("pick", "success", LEFT)]),
      reported("written", [skipped("pick", "skip")]),
    ])
    expect(skips.map(({ test, block }) => [test, block])).toEqual([["empty", "pick"]])
  })

  // Inputs can't run a block a test never runs, and a written skip of one is
  // refused: its step expects it ready, or blocked.
  it("tell a block a test never runs to be expected ready or blocked, not given values", () => {
    const message = unwrittenSkipMessage({ kind: "neverRuns", test: "every block", block: "pr" })
    expect(message).toStartWith('test "every block" has no steps, and its run skipped "pr"')
    expect(message).toContain("list the test's steps")
    expect(message).toContain("expects it ready")
    expect(message).toContain("blocked")
    expect(message).not.toContain("give the block its values")
  })
})

// The rule itself: the repository's own runbook tests skip only sign-in blocks.
describe("this repository's runbook tests", () => {
  it("skip only sign-in blocks", () => {
    expect(repositorySkips(registry, VERSION, ROOT).map(skipMessage)).toEqual([])
  })
})
