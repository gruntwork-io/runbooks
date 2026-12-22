import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const MAIN = path.resolve(import.meta.dir, "../../packages/cli/src/main.ts")
const work = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-template-changes-")))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const runbooksTest = (files: Record<string, string>) => {
  const runbook = path.join(work, "runbook")
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(runbook, file)), { recursive: true })
    writeFileSync(path.join(runbook, file), text)
  }
  const home = mkdtempSync(path.join(work, "home-"))
  const tmp = mkdtempSync(path.join(work, "tmp-"))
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
  return { code: ran.status, out: ran.stdout + ran.stderr }
}

const wrote = (value: string) =>
  ["out.txt", "readme.md"].flatMap((file) => [
    "          - type: file_equals",
    `            path: ${file}`,
    `            value: ${JSON.stringify(`${value}\n`)}`,
  ])

describe("runbooks test, on a Template whose values change after it generated", () => {
  it("writes nothing until a step runs the Template, which starts and writes the new value", () => {
    const { code, out } = runbooksTest({
      "runbook.mdx": [
        '<Iframe id="page" src="./assets/page.html" outputs={["name"]} />',
        "",
        '<Template id="t" path="templates/t" />',
        "",
        '<Command id="later" command="sleep 2" />',
        "",
      ].join("\n"),
      "assets/page.html": "<!DOCTYPE html><title>Page</title>\n",
      "templates/t/boilerplate.yml": "variables: []\n",
      "templates/t/out.txt": "{{ .outputs.page.name }}\n",
      "templates/t/readme.md": "{{ .outputs.page.name }}\n",
      "runbook_test.yml": [
        "version: 1",
        "tests:",
        "  - name: changed",
        "    steps:",
        "      - block: page",
        "        set_outputs:",
        "          name: first",
        "      - block: t",
        "        expect: success",
        "        assertions:",
        ...wrote("first"),
        "      - block: page",
        "        set_outputs:",
        "          name: second",
        "      - block: later",
        "        expect: success",
        "        assertions:",
        ...wrote("first"),
        "      - block: t",
        "        expect: success",
        "        assertions:",
        ...wrote("second"),
        "          - type: files_generated",
        "            block: t",
        "            min_count: 2",
        "",
      ].join("\n"),
    })
    expect(out).not.toContain("already running")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })
})
