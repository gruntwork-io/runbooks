import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

// Prerequisites with a real bash, the real file system and the real engine,
// through the `runbooks test` entry point, as an author runs it: no window.
// The check runs with only PATH from this process's environment, a home and a
// temporary folder of its own, and no bun cache, so the test sees whether it
// wrote there.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const testdata = (name: string) => nodePath.join(import.meta.dirname, "testdata", name)
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-prerequisites-cli-"),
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

describe("runbooks test, on a runbook of Prerequisites", () => {
  it("runs end-to-end as its runbook_test.yml says: a tool not yet installed, then found on the PATH the install gave, a warning that gives its outputs, and a tool that doesn't run", () => {
    const { code, out, home } = runbooksTest(testdata("end-to-end"))
    expect(out).toContain("✓ end-to-end")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("fails a step that expects a pass of a check that only misses an optional tool", () => {
    const { code, out } = runbooksTest(
      runbookOf("warns", {
        "runbook.mdx": [
          '<Prerequisites id="tools" title="Tools">',
          "```yaml",
          "tools:",
          "  - bash",
          "  - name: runbooks-no-such-tool",
          "    optional: true",
          "```",
          "</Prerequisites>",
        ].join("\n"),
        "runbook_test.yml":
          "version: 1\ntests:\n  - name: one\n    steps:\n      - block: tools\n        expect: success\n",
      }),
    )
    expect(out).toContain("✗ tools: warn (expected success")
    expect(code).toBe(1)
  })

  it("refuses a runbook whose Prerequisites has no title", () => {
    const { code, out } = runbooksTest(
      runbookOf("untitled", {
        "runbook.mdx": [
          '<Prerequisites id="tools">',
          "```yaml",
          "tools: [bash]",
          "```",
          "</Prerequisites>",
        ].join("\n"),
        "runbook_test.yml":
          "version: 1\ntests:\n  - name: one\n    steps:\n      - block: tools\n        expect: success\n",
      }),
    )
    expect(out).toContain("<Prerequisites> needs the `title` prop.")
    expect(code).not.toBe(0)
  })
})
