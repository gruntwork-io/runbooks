import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { testReport, validateReport } from "@runbooks/core/test-utils/runbooksReport"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-inputs-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

/** One `runbooks` over several of the file's runbooks, with a HOME and a TMPDIR of its own. */
const runbooks = (command: "test" | "validate", output: "text" | "json") => {
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const names = read[`${command} ${output}`]
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$2" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$3" "$4" "${@:5}"',
      "-",
      home,
      tmp,
      MAIN,
      command,
      ...names,
      "--output",
      output,
    ],
    { cwd: folder, encoding: "utf8", timeout: 100_000 },
  )
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, home, tmp }
}

/** The runbooks each command reads, by folder. */
const read = {
  "validate text": ["twice", "unquoted", "rewritten", "key", "lacks"],
  "validate json": ["twice", "not-yaml", "fixed"],
  "test text": ["duplicate"],
  "test json": ["not-yaml", "fixed"],
} as const

const written = (name: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(folder, name, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(folder, name, file), text)
  }
}

interface Report {
  readonly outcome: string
  readonly runbooks: ReadonlyArray<{
    readonly path: string
    readonly errors: ReadonlyArray<{ readonly code: string }>
    readonly warnings: ReadonlyArray<unknown>
  }>
}

const inReport = (report: Report, name: string) => {
  const found = report.runbooks.find(({ path }) => path.endsWith(`${name}/runbook.mdx`))
  if (found === undefined) throw new Error(`The report says nothing of ${name}`)
  return found
}

const parsed = (command: "test" | "validate", ran: ReturnType<typeof runbooks>): Report => {
  try {
    return JSON.parse(ran.stdout) as Report
  } catch {
    throw new Error(
      `runbooks ${command} did not finish (exit ${ran.status}), so no test can read its report. It printed:\n${ran.stdout}\n${ran.stderr}`,
    )
  }
}

let validatedText: ReturnType<typeof runbooks>
let validatedJson: ReturnType<typeof runbooks>
let testedText: ReturnType<typeof runbooks>
let testedJson: ReturnType<typeof runbooks>
let textSaid: ReturnType<typeof validateReport>
let testSaid: ReturnType<typeof testReport>
let validateJson: Report
let testJson: Report

beforeAll(() => {
  validatedText = runbooks("validate", "text")
  textSaid = validateReport(validatedText)
  validatedJson = runbooks("validate", "json")
  validateJson = parsed("validate", validatedJson)
  testedText = runbooks("test", "text")
  testSaid = testReport(testedText)
  testedJson = runbooks("test", "json")
  testJson = parsed("test", testedJson)
}, 420_000)

describe("the two `runbooks validate` and the two `runbooks test` these tests read", () => {
  it("each exits 1, says something of every runbook, and leaves HOME and TMPDIR empty", () => {
    for (const ran of [validatedText, validatedJson, testedText, testedJson]) {
      expect(ran.status).toBe(1)
      expect(nodeFs.readdirSync(ran.home)).toEqual([])
      expect(nodeFs.readdirSync(ran.tmp)).toEqual([])
    }
    expect(textSaid.summary).toStartWith(`${read["validate text"].length} checked: `)
    for (const name of read["validate text"]) textSaid.of(name)
    expect(testSaid.runbooks).toEqual(read["test text"].map((name) => `${name}/runbook.mdx`))
    for (const name of read["validate json"]) inReport(validateJson, name)
    for (const name of read["test json"]) inReport(testJson, name)
  })
})

const FORM = "variables:\n  - name: Region\n    default: us-east-1\n"
const DUPLICATE = [
  "variables:",
  "  - name: Dup",
  "    type: string",
  "  - name: Dup",
  "    type: string",
  "",
].join("\n")
const OPENS_ONLY = "version: 1\ntests:\n  - name: opens\n    steps: []\n"

const twice = {
  "runbook.mdx": '# Twice\n\n<Inputs id="where" path="where/boilerplate.yml" />\n',
  "where/boilerplate.yml": `${FORM}  - name: Region\n    default: eu-west-1\n`,
}
written("twice", twice)

written("unquoted", {
  "runbook.mdx": '# Unquoted\n\n<Inputs id="where" path="where.yml" />\n',
  "where.yml": "variables:\n  - name: Region\n    default: {{ .N }}\n",
})

written("rewritten", {
  "runbook.mdx": '# Rewritten\n\n<Inputs id="where" path="where.yml" />\n',
  "where.yml": "variables:\n  - name: Version\n    default: 1.10\n",
})

written("key", {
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

written("lacks", {
  "runbook.mdx":
    '# Lacks\n\n<Inputs id="where" path="where.yml" prefilledVariables={{ Nope: "x" }} />\n',
  "where.yml": FORM,
})

written("duplicate", {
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

written("not-yaml", {
  "runbook.mdx": '# Probe\n\n<Inputs id="form1" path="cfg" />\n',
  "cfg/boilerplate.yml": "variables:\n  - name: Foo\n    type: nonsense_type\n  - : : bad\n",
  "runbook_test.yml": OPENS_ONLY,
})

written("fixed", {
  "runbook.mdx": '# Probe\n\n<Inputs id="form1" path="cfg" />\n',
  "cfg/boilerplate.yml": "variables:\n  - name: Foo\n    type: string\n",
  "runbook_test.yml": OPENS_ONLY,
})

// What the parser alone can't see: the form a block builds from its file,
// and the fields another block's values read through it.
describe("runbooks validate, on an Inputs block whose problem only opening the runbook finds", () => {
  it("errs at a form file's second field of a name, at its line, and exits 1", () => {
    expect(textSaid.of("twice")).toEqual([
      'twice/where/boilerplate.yml:4:5: error badProp: The YAML in where/boilerplate.yml isn\'t valid: two fields are named "Region": each field needs a name of its own.',
    ])
    expect(validateJson.outcome).toBe("invalid")
    expect(inReport(validateJson, "twice").errors).toEqual([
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
    expect(textSaid.of("unquoted").join("\n")).toContain(
      'unquoted/where.yml:3:14: error badProp: The YAML in where.yml isn\'t valid: The `default` of the field "Region" is `{{ .N }}` with no quotes, which YAML reads as a map: write it in quotes, as `default: "{{ .N }}"`.',
    )
  })

  it("warns of a number default not kept as written, and passes", () => {
    expect(textSaid.of("rewritten").join("\n")).toContain(
      'rewritten/where.yml:3:5: warning numberDefault: The YAML in where.yml has a number to check: the default of the field "Version" is written `1.10`, which YAML reads as the number 1.1. Write "1.10" to keep it as written.',
    )
    expect(textSaid.of("rewritten").join("\n")).not.toContain(": error ")
  })

  it("errs at a prefilled value that reads a key of a string field of the form it names", () => {
    expect(textSaid.of("key").join("\n")).toContain(
      'key/runbook.mdx:5:52: error badProp: `prefilledVariables` on <Inputs id="next"> reads {{ .inputs.Region.name }}, but Region is a string field of <Inputs id="where">, and only a map field has keys.',
    )
    expect(textSaid.of("key")).toHaveLength(1)
  })

  it("errs at a prefilled value for a field its form lacks", () => {
    expect(textSaid.of("lacks").join("\n")).toContain(
      'lacks/runbook.mdx:3:1: error badProp: the `prefilledVariables` prop of <Inputs>: "Nope" is no field of the form',
    )
    expect(textSaid.of("lacks")).toHaveLength(1)
  })
})

describe("runbooks test, on an Inputs block whose form file has an error", () => {
  it("lists the error with its file, under the runbook's name and in the first test case that fails on it, and a case that expects it passes", () => {
    const { out, cases } = testSaid.of("duplicate/runbook.mdx")
    const error = `The YAML in vars/boilerplate.yml isn't valid: two fields are named "Dup"`
    expect(out).toMatch(
      new RegExp(`^ {2}\\S*vars/boilerplate\\.yml:4:5: error badProp: ${error}`, "m"),
    )
    expect(out).toContain(`\n    [Inputs] vars/boilerplate.yml, line 4: ${error}`)
    expect(cases).toEqual(["✗ fine only", "✓ expects it"])
  })
})

describe("runbooks validate, on an Inputs block whose form file isn't YAML", () => {
  it("lists the error runbooks test lists, and fails", () => {
    const opened = inReport(testJson, "not-yaml")
    expect(opened.errors.map(({ code }) => code)).toContain("badProp")
    const checked = inReport(validateJson, "not-yaml")
    expect(checked.errors).toEqual(opened.errors)
    expect(checked.warnings).toEqual(opened.warnings)
    expect(validateJson.outcome).toBe("invalid")
  })

  it("passes the same runbook once its form file is fixed, as runbooks test opens it", () => {
    expect(inReport(testJson, "fixed").errors).toEqual([])
    expect(inReport(validateJson, "fixed").errors).toEqual([])
  })
})
