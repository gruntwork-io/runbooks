import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

// GitClone with a real git, the real file system and the real engine,
// through the `runbooks test` entry point, as an author runs it: no window
// and no network. Each run has only PATH from this process's environment,
// and a home and a temporary folder of its own, so no git reads the
// person's own config, and the test sees whether anything wrote to the
// home. The repositories are made in the run's working folder by the
// runbook's own Commands.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const testdata = (name: string) => nodePath.join(import.meta.dirname, "testdata", name)
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-git-clone-cli-"),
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
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" GIT_CONFIG_NOSYSTEM=1 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "$3"',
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

describe("runbooks test, on a runbook of clones", () => {
  it("runs end-to-end as its runbook_test.yml says: a clone, a block in it, a sparse clone, a local checkout and a failed clone", () => {
    const { code, out, home } = runbooksTest(testdata("end-to-end"))
    expect(out).toContain("✓ end-to-end")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("runs untrusted-folders: a checkout's own fsmonitor command doesn't run, and a folder of repository files isn't taken for one", () => {
    const { code, out } = runbooksTest(testdata("untrusted-folders"))
    expect(out).toContain("✓ untrusted-folders")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  it("refuses a GitClone that names a checkout outside the working folder, as a configuration error", () => {
    const { code, out } = runbooksTest(
      runbookOf("outside", {
        "runbook.mdx":
          '<GitClone id="repo" title="Use my checkout" prefilledRepoDir="/Users/you/dev/infra-live" />\n',
        "runbook_test.yml": [
          "version: 1",
          "tests:",
          "  - name: one",
          "    steps:",
          "      - block: repo",
          "        expect: config_error",
          "        error_contains: it is an absolute path",
          "",
        ].join("\n"),
      }),
    )
    expect(out).toContain("✓ one")
    expect(code).toBe(0)
  })
})
