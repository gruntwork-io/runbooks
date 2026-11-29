import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

// Finish with a real bash, the real file system and the real engine,
// through the `runbooks test` entry point, as an author runs it: no window.
// The final check runs with only PATH from this process's environment, a
// home and a temporary folder of its own, and no bun cache, so the test
// sees whether it wrote there.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const testdata = (name: string) => nodePath.join(import.meta.dirname, "testdata", name)
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-finish-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

/** `runbooks test` on the runbook folder `runbook`. */
const runbooksTest = (runbook: string) => {
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "$3"',
      "-",
      home,
      MAIN,
      runbook,
      tmp,
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr, home }
}

/** A runbook folder holding `files`, under the test's folder. */
const runbookOf = (name: string, files: Record<string, string>) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  return runbook
}

describe("runbooks test, on a runbook of finishes", () => {
  it("runs end-to-end as its runbook_test.yml says: no final check, a pass that gives its output, a warning and a fail", () => {
    const { code, out, home } = runbooksTest(testdata("end-to-end"))
    expect(out).toContain("✓ end-to-end")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("runs waits, whose final check passes once the file it waits for is there", () => {
    const { code, out } = runbooksTest(testdata("waits"))
    expect(out).toContain("✓ waits")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  it("fails a step that expects a finish whose final check ends in a warning to pass", () => {
    const { code, out } = runbooksTest(
      runbookOf("warns", {
        "runbook.mdx": '<Finish title="Finish" id="finish" command="exit 2" />',
        "runbook_test.yml":
          "version: 1\ntests:\n  - name: one\n    steps:\n      - block: finish\n        expect: success\n",
      }),
    )
    expect(out).toContain("✗ finish: warn (expected success")
    expect(code).toBe(1)
  })
})
