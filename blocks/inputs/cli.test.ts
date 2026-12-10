import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

// Inputs with the real file system and the real engine, through the
// `runbooks test` entry point, as an author runs it: a runbook whose form
// file has an error, which the report lists with the file's name.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-inputs-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

/** `runbooks test` on a runbook folder holding `files`. */
const runbooksTest = (name: string, files: Record<string, string>) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$1" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "$3"',
      "-",
      home,
      MAIN,
      runbook,
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr }
}

describe("runbooks test, on an Inputs block whose form file has an error", () => {
  const DUPLICATE = [
    "variables:",
    "  - name: Dup",
    "    type: string",
    "  - name: Dup",
    "    type: string",
    "",
  ].join("\n")

  it("lists the error with its file, under the runbook's name and in the first test case that fails on it, and a case that expects it passes", () => {
    const { code, out } = runbooksTest("duplicate", {
      "runbook.mdx": [
        "# Form",
        '<Inputs id="vars" path="vars" title="Variables" />',
        '<Inputs id="fine" title="Fine">\n```yaml\nvariables:\n  - name: Name\n    type: string\n```\n</Inputs>',
        "",
      ].join("\n\n"),
      "vars/boilerplate.yml": DUPLICATE,
      "runbook_test.yml": [
        "version: 1",
        "tests:",
        "  - name: fine only",
        "    steps:",
        "      - block: fine",
        "  - name: expects it",
        "    steps:",
        "      - block: vars",
        "        expect: config_error",
        "        error_contains: two fields",
        "",
      ].join("\n"),
    })
    const error = `The YAML in vars/boilerplate.yml isn't valid: two fields are named "Dup"`
    expect(out).toMatch(
      new RegExp(`^ {2}\\S*vars/boilerplate\\.yml:4:5: error badProp: ${error}`, "m"),
    )
    expect(out).toContain(`\n    [Inputs] vars/boilerplate.yml, line 4: ${error}`)
    expect(out).toContain("✗ fine only")
    expect(out).toContain("✓ expects it")
    expect(code).toBe(1)
  }, 60_000)
})

/** `runbooks <command> <runbook> --output json` on a runbook folder written by `runbooksTest`, as a script reads it. */
const runbooksJson = (command: "test" | "validate", name: string) => {
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$1" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" "$3" "$4" --output json',
      "-",
      home,
      MAIN,
      command,
      nodePath.join(folder, name),
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  const report = JSON.parse(ran.stdout) as {
    readonly outcome: string
    readonly runbooks: ReadonlyArray<{
      readonly errors: ReadonlyArray<{ readonly code: string }>
      readonly warnings: ReadonlyArray<unknown>
    }>
  }
  return { code: ran.status, report }
}

// `runbooks validate` reports what `runbooks test` reports once it opens the
// runbook, so a runbook validate passes opens with no error.
describe("runbooks validate, on an Inputs block whose form file isn't YAML", () => {
  const OPENS_ONLY = "version: 1\ntests:\n  - name: opens\n    steps: []\n"

  it("lists the error runbooks test lists, and fails", () => {
    runbooksTest("not-yaml", {
      "runbook.mdx": '# Probe\n\n<Inputs id="form1" path="cfg" />\n',
      "cfg/boilerplate.yml": "variables:\n  - name: Foo\n    type: nonsense_type\n  - : : bad\n",
      "runbook_test.yml": OPENS_ONLY,
    })
    const tested = runbooksJson("test", "not-yaml")
    const validated = runbooksJson("validate", "not-yaml")
    const [opened] = tested.report.runbooks
    expect(opened?.errors.map(({ code }) => code)).toContain("badProp")
    expect(tested.code).toBe(1)
    const [checked] = validated.report.runbooks
    expect(checked?.errors).toEqual(opened?.errors ?? [])
    expect(checked?.warnings).toEqual(opened?.warnings ?? [])
    expect(validated.report.outcome).toBe("invalid")
    expect(validated.code).toBe(1)
  }, 60_000)

  it("passes the same runbook once its form file is fixed, as runbooks test opens it", () => {
    runbooksTest("fixed", {
      "runbook.mdx": '# Probe\n\n<Inputs id="form1" path="cfg" />\n',
      "cfg/boilerplate.yml": "variables:\n  - name: Foo\n    type: string\n",
      "runbook_test.yml": OPENS_ONLY,
    })
    expect(runbooksJson("test", "fixed").report.runbooks[0]?.errors).toEqual([])
    const validated = runbooksJson("validate", "fixed")
    expect(validated.report.outcome).toBe("valid")
    expect(validated.code).toBe(0)
  }, 60_000)
})
