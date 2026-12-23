import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-inputs-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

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

const runbooksValidate = (
  name: string,
  files: Record<string, string>,
  output: "text" | "json" = "text",
) => {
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
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$1" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" validate "$3" --output "$4"',
      "-",
      home,
      MAIN,
      name,
      output,
    ],
    { cwd: folder, encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, stdout: ran.stdout, stderr: ran.stderr }
}

// What the parser alone can't see: the form a block builds from its file,
// and the fields another block's values read through it.
describe("runbooks validate, on an Inputs block whose problem only opening the runbook finds", () => {
  const FORM = "variables:\n  - name: Region\n    default: us-east-1\n"

  it("errs at a form file's second field of a name, at its line, and exits 1", () => {
    const files = {
      "runbook.mdx": '# Twice\n\n<Inputs id="where" path="where/boilerplate.yml" />\n',
      "where/boilerplate.yml": `${FORM}  - name: Region\n    default: eu-west-1\n`,
    }
    const text = runbooksValidate("twice", files)
    expect(text.code).toBe(1)
    expect(text.stdout.split("\n")).toEqual([
      'twice/where/boilerplate.yml:4:5: error badProp: The YAML in where/boilerplate.yml isn\'t valid: two fields are named "Region": each field needs a name of its own.',
      "1 checked: 0 valid, 1 invalid. 1 error, 0 warnings.",
      "",
    ])
    const json = runbooksValidate("twice", files, "json")
    expect(json.code).toBe(1)
    const report = JSON.parse(json.stdout) as {
      readonly outcome: string
      readonly runbooks: ReadonlyArray<{ readonly errors: ReadonlyArray<unknown> }>
    }
    expect(report.outcome).toBe("invalid")
    expect(report.runbooks[0]?.errors).toEqual([
      expect.objectContaining({
        code: "badProp",
        location: expect.objectContaining({
          file: nodePath.join(folder, "twice", "where", "boilerplate.yml"),
          span: expect.objectContaining({ start: { line: 4, column: 5 } }),
          block: { tag: "Inputs", id: "where" },
          prop: "path",
        }),
      }),
    ])
  })

  it("reports a `{{ }}` with no quotes in the file the block names, at its line", () => {
    const { code, stdout } = runbooksValidate("unquoted", {
      "runbook.mdx": '# Unquoted\n\n<Inputs id="where" path="where.yml" />\n',
      "where.yml": "variables:\n  - name: Region\n    default: {{ .N }}\n",
    })
    expect(code).toBe(1)
    expect(stdout).toContain(
      'unquoted/where.yml:3:14: error badProp: The YAML in where.yml isn\'t valid: The `default` of the field "Region" is `{{ .N }}` with no quotes, which YAML reads as a map: write it in quotes, as `default: "{{ .N }}"`.',
    )
  })

  it("warns of a number default not kept as written, and passes", () => {
    const { code, stdout } = runbooksValidate("rewritten", {
      "runbook.mdx": '# Rewritten\n\n<Inputs id="where" path="where.yml" />\n',
      "where.yml": "variables:\n  - name: Version\n    default: 1.10\n",
    })
    expect(code).toBe(0)
    expect(stdout).toContain(
      'rewritten/where.yml:3:5: warning numberDefault: The YAML in where.yml has a number to check: the default of the field "Version" is written `1.10`, which YAML reads as the number 1.1. Write "1.10" to keep it as written.',
    )
  })

  it("errs at a prefilled value that reads a key of a string field of the form it names", () => {
    const { code, stdout } = runbooksValidate("key", {
      "runbook.mdx": [
        "# Key",
        "",
        '<Inputs id="where" path="where.yml" />',
        "",
        '<Inputs id="next" inputsId="where" path="next.yml" prefilledVariables={{ Zone: "{{ .inputs.Region.name }}" }} />',
        "",
      ].join("\n"),
      "where.yml": FORM,
      "next.yml": "variables:\n  - name: Zone\n    default: a\n",
    })
    expect(code).toBe(1)
    expect(stdout).toContain(
      'key/runbook.mdx:5:52: error badProp: `prefilledVariables` on <Inputs id="next"> reads {{ .inputs.Region.name }}, but Region is a string field of <Inputs id="where">, and only a map field has keys.',
    )
    expect(stdout).toContain("1 checked: 0 valid, 1 invalid. 1 error, 0 warnings.")
  })

  it("errs at a prefilled value for a field its form lacks", () => {
    const { code, stdout } = runbooksValidate("lacks", {
      "runbook.mdx":
        '# Lacks\n\n<Inputs id="where" path="where.yml" prefilledVariables={{ Nope: "x" }} />\n',
      "where.yml": FORM,
    })
    expect(code).toBe(1)
    expect(stdout).toContain(
      'lacks/runbook.mdx:3:1: error badProp: the `prefilledVariables` prop of <Inputs>: "Nope" is no field of the form',
    )
    expect(stdout).toContain("1 checked: 0 valid, 1 invalid. 1 error, 0 warnings.")
  })
})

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
