import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Schema } from "effect"
import { TestReport } from "@runbooks/cli/contract"
import { parseTestFile } from "@runbooks/cli/testFile"
import { unwrittenSkipMessage, unwrittenSkips } from "./skips.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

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
