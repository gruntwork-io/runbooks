import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

// GitPullRequest and GitLabMergeRequest through the `runbooks test` entry
// point, as an author runs it, with a real git and no network: a test checks that the block would
// run, and never runs it, as it pushes. Each run has only PATH from this process's environment, and a
// home and a temporary folder of its own, so no git reads the person's own
// config, and the test sees whether anything wrote to the home.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const testdata = (name: string) => nodePath.join(import.meta.dirname, "testdata", name)
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-git-pull-request-cli-"),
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

/** A copy of the end-to-end runbook whose test file is `test`. */
const endToEndWith = (name: string, test: string) => {
  const runbook = nodePath.join(folder, name)
  nodeFs.mkdirSync(runbook)
  nodeFs.copyFileSync(
    nodePath.join(testdata("end-to-end"), "runbook.mdx"),
    nodePath.join(runbook, "runbook.mdx"),
  )
  nodeFs.writeFileSync(nodePath.join(runbook, "runbook_test.yml"), test)
  return runbook
}

describe("runbooks test, on a runbook that opens a pull request", () => {
  it("runs end-to-end as its runbook_test.yml says: the clone and the change run, and the pull request is ready, then waits without the change", () => {
    const { code, out, home } = runbooksTest(testdata("end-to-end"))
    expect(out).toContain("✓ end-to-end")
    expect(out).toContain("✓ waits-for-the-change")
    expect(out).toContain("Results: 2 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("runs gitlab-merge-request as its runbook_test.yml says: GitLabMergeRequest is ready with GitLab's login, and waits for it with none", () => {
    const { code, out, home } = runbooksTest(testdata("gitlab-merge-request"))
    expect(out).toContain("✓ ready")
    expect(out).toContain("✓ no-login")
    expect(out).toContain("Results: 2 passed, 0 failed")
    expect(out).not.toContain("fake-gitlab-token-0001")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("refuses a test that expects the pull request to run: it pushes, so a test never runs it", () => {
    const { code, out } = runbooksTest(
      endToEndWith(
        "expects-success",
        [
          "version: 1",
          "tests:",
          "  - name: one",
          "    steps:",
          "      - block: pr",
          "        expect: success",
          "",
        ].join("\n"),
      ),
    )
    expect(out).toContain(
      'tests[0].steps[0].expect: <GitPullRequest> "pr" declares push, so a test never runs it: say expect: ready',
    )
    expect(code).not.toBe(0)
  })
})
