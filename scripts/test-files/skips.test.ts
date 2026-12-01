import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Schema } from "effect"
import * as registry from "@runbooks/blocks"
import { TestReport } from "@runbooks/cli/contract"
import { parseTestFile } from "@runbooks/cli/testFile"
import {
  repositorySkips,
  skipMessage,
  unwrittenSkipMessage,
  unwrittenSkips,
  writtenSkips,
} from "./skips.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const VERSION: string = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version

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
      'rb/runbook_test.yml: test "no login", step 2: expect: skip of <Command> "deploy", which isn\'t a sign-in block, doesn\'t run it and checks nothing. Run it with what it expects, leave it out of the steps, or, where it waits for a sign-in block that finds no login, expect blocked.',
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

  it("may not skip a block the runbook doesn't have", () => {
    expect(check(skipping("gone"))).toEqual([
      'rb/runbook_test.yml: test "no login", step 1: expect: skip of "gone", which the runbook doesn\'t have, doesn\'t run it and checks nothing. Run it with what it expects, leave it out of the steps, or, where it waits for a sign-in block that finds no login, expect blocked.',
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
  })

  it("can't be checked when the runbook doesn't open, and says so", () => {
    expect(check(skipping("aws"), "# Bad\n\n<Nope />\n")).toEqual([
      expect.stringMatching(
        /^rb\/runbook_test\.yml: its runbook doesn't open, so the check can't tell which blocks sign in: /u,
      ),
    ])
  })

  it("can't be checked when it doesn't decode, and says why", () => {
    expect(check("version: 1\ntests:\n  - name: a\n    step: []\n")).toEqual([
      expect.stringContaining("tests[0].step: there is no key step here"),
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
    expect(unwrittenSkips(testFile, runbook?.tests ?? []).map(unwrittenSkipMessage)).toEqual([
      "test \"no steps\" has no steps, and its run skipped \"pick\" (Left as it is: the test's inputs don't name it, and it needs path. A block that reads it waits for it.): give the block its values in the test's inputs, or list the test's steps.",
    ])
  }, 60_000)
})

// The rule itself: the repository's own runbook tests skip only sign-in blocks.
describe("this repository's runbook tests", () => {
  it("skip only sign-in blocks", () => {
    expect(repositorySkips(registry, VERSION, ROOT).map(skipMessage)).toEqual([])
  })
})
