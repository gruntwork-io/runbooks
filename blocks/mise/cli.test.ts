import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodePath.join(nodeFs.realpathSync(os.tmpdir()), "runbooks-mise-cli-")),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

const FILES = {
  "project/mise.toml": [
    "[tools]",
    'zig = "path:./tools/zig"',
    "[hooks]",
    "postinstall = \"echo ran >> '{{config_root}}/hook.txt'\"",
    "",
  ].join("\n"),
  "project/tools/zig/bin/zig": "#!/bin/sh\necho zig\n",
  "project/runbooks/runbook.mdx": '<Mise id="tools" title="Install the tools" />\n',
}

const project = (name: string) => {
  const root = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(FILES)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(root, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(root, file), text)
  }
  nodeFs.chmodSync(nodePath.join(root, "project/tools/zig/bin/zig"), 0o755)
  return root
}

const runbooksTest = (root: string, steps: ReadonlyArray<string>) => {
  const runbook = nodePath.join(root, "project/runbooks")
  nodeFs.writeFileSync(
    nodePath.join(runbook, "runbook_test.yml"),
    ["version: 1", "tests:", "  - name: one", "    steps:", ...steps, ""].join("\n"),
  )
  // With CI in its environment, mise trusts every configuration.
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$1" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "$3"',
      "-",
      root,
      MAIN,
      runbook,
    ],
    { encoding: "utf8", timeout: 25_000 },
  )
  return { code: ran.status, said: ran.stdout + ran.stderr }
}

const hookRan = (root: string) => nodeFs.existsSync(nodePath.join(root, "project/hook.txt"))

describe("runbooks test, with a real mise and a configuration it doesn't trust", () => {
  it("fails a step that doesn't answer, naming the folder and the answer, and runs none of the configuration", () => {
    const root = project("unanswered")
    const { code, said } = runbooksTest(root, ["      - block: tools"])
    expect(said).toContain("mise doesn't trust this configuration yet: ~/project.")
    expect(said).toContain("give it answer: trust.")
    expect(code).toBe(1)
    expect(hookRan(root)).toBe(false)
  })

  it("trusts it for a step that answers, runs its hook, and then needs no answer", () => {
    const root = project("answered")
    const first = runbooksTest(root, ["      - block: tools", "        answer: trust"])
    expect(first.said).toContain("1 passed")
    expect(first.code).toBe(0)
    expect(hookRan(root)).toBe(true)
    expect(runbooksTest(root, ["      - block: tools"]).code).toBe(0)
  })

  it("trusts nothing when the block's env adds a folder that the question didn't name", () => {
    const root = project("staging")
    const runbooks = nodePath.join(root, "project/runbooks")
    nodeFs.writeFileSync(nodePath.join(runbooks, "mise.staging.toml"), '[env]\nSTAGE = "staging"\n')
    nodeFs.writeFileSync(
      nodePath.join(runbooks, "runbook.mdx"),
      '<Mise id="tools" title="Install the tools" env={{ MISE_ENV: "staging" }} />\n',
    )
    const answered = ["      - block: tools", "        answer: trust"]
    const { code, said } = runbooksTest(root, answered)
    expect(said).toContain(`Run \`mise trust "${runbooks}"\` in a terminal`)
    expect(code).toBe(1)
    expect(hookRan(root)).toBe(false)
  })
})
