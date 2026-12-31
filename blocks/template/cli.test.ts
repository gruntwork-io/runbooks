import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { testReport, validateReport } from "@runbooks/core/test-utils/runbooksReport"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const LINKED_DEFAULTS = nodePath.resolve(import.meta.dirname, "testdata/linked-defaults")
const MODES = nodePath.resolve(import.meta.dirname, "testdata/modes")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-template-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

const writeFiles = (at: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(at, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(at, file), text)
  }
}

/** One `runbooks` over every runbook the file writes, with a HOME and a TMPDIR of its own. */
const runbooks = (command: "test" | "validate", paths: ReadonlyArray<string>) => {
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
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
      ...paths,
    ],
    { encoding: "utf8", timeout: 200_000, cwd: folder, maxBuffer: 64 * 1024 * 1024 },
  )
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, home, tmp }
}

const toValidate: Array<string> = []
const toTest: Array<string> = []

/** Writes a runbook for `runbooks validate`, and gives its folder's name. */
const validated = (name: string, files: Record<string, string>) => {
  writeFiles(nodePath.join(folder, name), files)
  toValidate.push(name)
  return name
}

/** Writes a runbook for `runbooks test`, or takes the one already there, and gives its path. */
const tested = (name: string, files: Record<string, string> = {}) => {
  writeFiles(nodePath.join(folder, name), files)
  const at = `${name}/runbook.mdx`
  toTest.push(at)
  return at
}

let validation: ReturnType<typeof runbooks>
let testing: ReturnType<typeof runbooks>
let validateSaid: ReturnType<typeof validateReport>
let testSaid: ReturnType<typeof testReport>

beforeAll(() => {
  validation = runbooks("validate", toValidate)
  validateSaid = validateReport(validation)
  testing = runbooks(
    "test",
    toTest.map((at) => nodePath.dirname(at)),
  )
  testSaid = testReport(testing)
}, 420_000)

describe("the one `runbooks validate` and the one `runbooks test` these tests read", () => {
  it("validate exits 1, says something of every runbook, and leaves HOME and TMPDIR empty", () => {
    expect(validation.status).toBe(1)
    expect(validateSaid.summary).toStartWith(`${toValidate.length} checked: `)
    for (const name of toValidate) validateSaid.of(name)
    expect(nodeFs.readdirSync(validation.home)).toEqual([])
    expect(nodeFs.readdirSync(validation.tmp)).toEqual([])
  })

  it("test exits 1, has a section for every runbook, and leaves HOME and TMPDIR empty", () => {
    expect(testing.status).toBe(1)
    expect(testSaid.runbooks).toEqual([...toTest].sort())
    expect(nodeFs.readdirSync(testing.home)).toEqual([])
    expect(nodeFs.readdirSync(testing.tmp)).toEqual([])
  })
})

const testFile = (steps: string, inputs = "") =>
  `version: 1\ntests:\n  - name: one\n${inputs}    steps:\n${steps}`

describe("runbooks test, on a template whose defaults are unquoted numbers", () => {
  const numbers = tested("numbers", {
    "runbook.mdx": '<Template id="t" path="t" />\n',
    "t/boilerplate.yml": [
      "variables:",
      "  - { name: E, type: enum, options: [010, 020], default: 010 }",
      "  - { name: N, default: 1_0 }",
      "  - { name: I, type: int, default: 010 }",
      "  - { name: M, type: map, default: { 1_0: 010 } }",
      "  - { name: L, type: list, default: [010] }",
      "",
    ].join("\n"),
    "t/a.txt": "{{ .E }} {{ .N }} {{ .I }} {{ .M }} {{ .L }}\n",
    "runbook_test.yml": testFile(
      [
        "      - block: t",
        "        expect: success",
        "        assertions:",
        "          - type: file_equals",
        "            path: a.txt",
        '            value: "8 10 8 map[10:8] [8]\\n"',
        "",
      ].join("\n"),
    ),
  })
  it("renders each as Boilerplate reads it, with no value given", () => {
    expect(testSaid.of(numbers).cases).toEqual(["✓ one"])
  })
})

describe("runbooks validate, on a template wrong in more than one place", () => {
  const WRONG_FILE = [
    "variables:",
    "  - name: Env",
    "    type: Enum",
    "    options: [dev, prod]",
    "  - name: Size",
    "    type: enum",
    "",
  ].join("\n")
  const template = (name: string, runbook: string, files: Record<string, string>) =>
    validated(name, { "runbook.mdx": runbook, "templates/t/a.txt": "a\n", ...files })
  const errorsOf = (name: string) =>
    validateSaid
      .of(name)
      .filter((line) => line.includes(": error "))
      .map((line) =>
        line.slice(`${name}/`.length).replace(/^([^:]+:\d+):\d+: error (\w+): .*$/, "$1 $2"),
      )

  const referenceAndFile = template(
    "reference-and-file",
    '<Template id="t" path="templates/t" title="{{ .outputs.gone.id }}" />\n',
    { "templates/t/boilerplate.yml": WRONG_FILE },
  )
  it("lists its boilerplate.yml's errors beside one of a reference", () => {
    expect(errorsOf(referenceAndFile)).toEqual([
      "runbook.mdx:1 missingReference",
      "templates/t/boilerplate.yml:3 badProp",
      "templates/t/boilerplate.yml:5 badProp",
    ])
  })

  const wrongProps = (
    [
      ['target="worktree"', "needs-another"],
      ["autoCollapse={5}", "wrong-type"],
    ] as const
  ).map(([prop, name]) =>
    template(name, `<Template id="t" path="templates/t" ${prop} />\n`, {
      "templates/t/boilerplate.yml": WRONG_FILE,
    }),
  )
  it("lists its boilerplate.yml's errors beside a prop another prop needs, and beside a prop of the wrong type", () => {
    for (const name of wrongProps)
      expect(errorsOf(name)).toEqual([
        "runbook.mdx:1 badProp",
        "templates/t/boilerplate.yml:3 badProp",
        "templates/t/boilerplate.yml:5 badProp",
      ])
  })

  const noFolder = template("no-folder", '<Template id="t" path="templates/gone" />\n', {})
  const noFile = template("no-file", '<Template id="t" path="templates/t" />\n', {})
  const noYaml = template("no-yaml", '<Template id="t" path="templates/t" />\n', {
    "templates/t/boilerplate.yml": "variables: [\n",
  })
  it("adds no error about a form it can't read: a folder or a boilerplate.yml that isn't there, or isn't YAML, is one error", () => {
    expect(errorsOf(noFolder)).toEqual(["runbook.mdx:1 badFile"])
    expect(errorsOf(noFile)).toHaveLength(1)
    expect(errorsOf(noYaml)).toHaveLength(1)
  })

  const rightFile = template(
    "right-file",
    '<Template id="t" path="templates/t" autoCollapse={5} />\n',
    { "templates/t/boilerplate.yml": "variables:\n  - name: Env\n    type: string\n" },
  )
  it("adds no error to a wrong prop when its boilerplate.yml is right", () => {
    expect(errorsOf(rightFile)).toEqual(["runbook.mdx:1 badProp"])
  })

  const variables = Array.from({ length: 130 }, (_, i) => `  - name: V${i}\n    type: Enum\n`)
  const manyErrors = template(
    "many-errors",
    '<Template id="t" path="templates/t" autoCollapse={5} />\n',
    { "templates/t/boilerplate.yml": `variables:\n${variables.join("")}` },
  )
  it("counts them all, and lists the first 100", () => {
    expect(validateSaid.of(manyErrors).join("\n")).toContain(
      "And 31 more errors from here on, not listed one by one.",
    )
  })
})

describe("runbooks test, on a runbook with a template", () => {
  const hook = (when: string) =>
    [
      `  ${when}:`,
      "    - command: touch",
      `      args: ['{{ env "HOME" "none" }}/${when}-hook-ran']`,
    ].join("\n")
  const hooks = tested("hooks", {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": ["variables: []", "hooks:", hook("before"), hook("after")].join(
      "\n",
    ),
    "templates/t/a.txt": "a\n",
    "runbook_test.yml": testFile(
      [
        "      - block: t",
        "        expect: success",
        "        assertions:",
        "          - type: file_equals",
        "            path: a.txt",
        '            value: "a\\n"',
        "",
      ].join("\n"),
    ),
  })
  it("never runs the template's hooks", () => {
    expect(testSaid.of(hooks).cases).toEqual(["✓ one"])
    expect(nodeFs.readdirSync(testing.home)).toEqual([])
  })

  // Git holds only a file's executable bit, so the test sets the other permission bits on a copy of the testdata.
  const modesAt = nodePath.join(folder, "modes")
  nodeFs.cpSync(MODES, modesAt, { recursive: true })
  nodeFs.chmodSync(nodePath.join(modesAt, "templates/app/secret.key"), 0o600)
  nodeFs.chmodSync(nodePath.join(modesAt, "templates/app/read-only.txt"), 0o444)
  const modes = tested("modes")
  it("generates each file with the permission bits its template file has", () => {
    expect(testSaid.of(modes).cases).toEqual(["✓ modes"])
  })

  const inherited = tested("inherited", {
    "runbook.mdx": [
      '<Template id="config" path="templates/config" />',
      '<Template id="net" path="templates/net" inputsId="config" />',
      "",
    ].join("\n\n"),
    "templates/config/boilerplate.yml":
      "variables:\n  - name: Env\n    type: string\n    default: prod\n",
    "templates/config/b.txt": "env={{ .Env }}\n",
    "templates/net/boilerplate.yml": [
      "variables:",
      "  - name: Env",
      "    type: string",
      "    default: dev",
      "  - name: Accounts",
      "    type: map",
      '    default: { dev-account: { email: dev@example.com, id: "111222333444" } }',
      "",
    ].join("\n"),
    "templates/net/a.txt": "env={{ .Env }}\n",
    "templates/net/.gitignore": "{{ .Env }}.tfstate\n",
    "templates/net/accounts.yml":
      '{{ range $name, $account := .Accounts }}{{ $name }}:\n{{ range $key, $value := $account }}  {{ $key }}: "{{ $value }}"\n{{ end }}{{ end }}',
    "runbook_test.yml": [
      "version: 1",
      "tests:",
      "  - name: sets it on the template",
      "    inputs:",
      "      net.Env: staging",
      "    steps:",
      "      - block: config",
      "        expect: success",
      "      - block: net",
      "        expect: success",
      "  - name: sets it on the form",
      "    inputs:",
      "      config.Env: staging",
      "    steps:",
      "      - block: config",
      "        expect: success",
      "      - block: net",
      "        expect: success",
      "        assertions:",
      "          - type: file_equals",
      "            path: a.txt",
      '            value: "env=staging\\n"',
      "          - type: file_equals",
      "            path: .gitignore",
      '            value: "staging.tfstate\\n"',
      "          - type: file_equals",
      "            path: accounts.yml",
      `            value: ${JSON.stringify('dev-account:\n  email: "dev@example.com"\n  id: "111222333444"\n')}`,
      "",
    ].join("\n"),
  })
  it("fails a test's input for a Template variable a form its inputsId names has too, saying it is read-only, and renders a dotfile and a range over a map of maps with the form's value", () => {
    const { out, cases } = testSaid.of(inherited)
    expect(cases).toEqual(["✗ sets it on the template", "✓ sets it on the form"])
    expect(out).toContain('inputs net.Env: "Env" is read-only')
  })

  const typeCase = tested("type-case", {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": [
      "variables:",
      "  - name: Env",
      "    type: Enum",
      "    options: [dev, prod]",
      "    default: dev",
      "",
    ].join("\n"),
    "templates/t/a.txt": "{{ .Env }}\n",
    "runbook_test.yml": testFile("      - block: t\n        expect: config_error\n"),
  })
  it("is misconfigured by a type Boilerplate refuses in its boilerplate.yml, at the type's line, which a config_error step expects", () => {
    const { out, cases } = testSaid.of(typeCase)
    expect(out).toMatch(/templates\/t\/boilerplate\.yml:3:\d+: error badProp: /m)
    expect(cases).toEqual(["✓ one"])
  })

  const sameName = tested("same-name", {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": [
      "variables: []",
      "dependencies:",
      "  - name: dep",
      '    template-url: "{{ templateFolder }}/dep"',
      "    output-folder: one",
      "  - name: dep",
      '    template-url: "{{ templateFolder }}/dep"',
      "    output-folder: two",
      "",
    ].join("\n"),
    "templates/t/a.txt": "a\n",
    "templates/t/dep/boilerplate.yml": "variables: []\n",
    "templates/t/dep/d.txt": "d\n",
    "runbook_test.yml": testFile("      - block: t\n        expect: config_error\n"),
  })
  it("refuses a template whose two dependencies share a name when the runbook opens, at the second's line", () => {
    const { out, cases } = testSaid.of(sameName)
    expect(out).toContain(
      'templates/t/boilerplate.yml:6:5: error badProp: The YAML in templates/t/boilerplate.yml isn\'t valid: two dependencies are named "dep": each dependency needs a name of its own',
    )
    expect(cases).toEqual(["✓ one"])
  })

  const escape = tested("escape", {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": [
      "variables: []",
      "dependencies:",
      "  - name: dep",
      '    template-url: "{{ templateFolder }}/dep"',
      '    output-folder: "../escaped"',
    ].join("\n"),
    "templates/t/a.txt": "a\n",
    "templates/t/dep/boilerplate.yml": "variables: []\n",
    "templates/t/dep/d.txt": "d\n",
    "runbook_test.yml": testFile(
      [
        "      - block: t",
        "        expect: success",
        "        assertions:",
        "          - type: file_not_exists",
        "            path: ../escaped",
        "          - type: file_not_exists",
        "            path: a.txt",
        "",
      ].join("\n"),
    ),
  })
  it("fails a template whose dependency would write outside the generated folder, writing nothing", () => {
    const { out, cases } = testSaid.of(escape)
    expect(out).toContain("✗ t: fail (expected success")
    expect(out).toContain("outside the output folder")
    expect(cases).toEqual(["✗ one"])
  })

  const held = '{{ env "HOME" "none" }} {{- x'
  const values = tested("values", {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": "variables:\n  - name: Name\n",
    "templates/t/out.txt": "{{ .Name }}|{{ .inputs.Name }}\n",
    "runbook_test.yml": testFile(
      [
        "      - block: t",
        "        expect: success",
        "        assertions:",
        "          - type: file_equals",
        "            path: out.txt",
        `            value: ${JSON.stringify(`${held}|${held}\n`)}`,
        "",
      ].join("\n"),
      `    inputs:\n      t.Name: ${JSON.stringify(held)}\n`,
    ),
  })
  it("renders a value holding `{{ }}` as written, never as a template", () => {
    expect(testSaid.of(values).cases).toEqual(["✓ one"])
  })

  // Probed: the CLI's error quotes a value in 9 of 15 shapes, as given or as Go quotes it.
  describe("a value the CLI quotes", () => {
    const value = 'pa"ss\\w0rd-s3cr3t'
    const shapes = {
      fail: "{{ fail .Token }}",
      plus: "{{ plus .Token 1 }}",
      snippet: "{{ snippet .Token }}",
    }
    const files: Record<string, string> = {
      "runbook.mdx": [...Object.keys(shapes), "kept"]
        .map((id) => `<Template id="${id}" path="templates/${id}" />`)
        .join("\n\n"),
      "runbook_test.yml": [
        "version: 1",
        "tests:",
        ...Object.keys(shapes).flatMap((id) => [
          `  - name: ${id}`,
          "    inputs:",
          `      ${id}.Token: ${JSON.stringify(value)}`,
          "    steps:",
          `      - block: ${id}`,
          "        expect: success",
        ]),
        "  - name: kept",
        "    steps:",
        "      - block: kept",
        "        expect: success",
        "",
      ].join("\n"),
      "templates/kept/boilerplate.yml": "variables:\n  - name: Kind\n    default: nocfg\n",
      "templates/kept/a.txt": "{{ snippet .Kind }}",
    }
    for (const [id, text] of Object.entries(shapes)) {
      files[`templates/${id}/boilerplate.yml`] =
        "variables:\n  - name: Token\n    sensitive: true\n"
      files[`templates/${id}/a.txt`] = text
    }
    const quoted = tested("quoted", files)

    it("fails with the CLI's reason, with the sensitive value it quotes redacted and a plain one in a path as it is", () => {
      const { out, cases } = testSaid.of(quoted)
      const failed = (id: string) =>
        `Error: ${id}: Expected success, got fail: The template could not be rendered: boilerplate exited with code 1: ERROR: template: a.txt:1:3: executing "a.txt" at <${shapes[id as keyof typeof shapes].slice(3, -3)}>: error calling ${id}: `
      expect(out).toContain(`${failed("fail")}<redacted>\n`)
      expect(out).toContain(
        `${failed("plus")}strconv.ParseFloat: parsing "<redacted>": invalid syntax\n`,
      )
      expect(out).toMatch(
        new RegExp(
          `${RegExp.escape(`${failed("snippet")}open ${testing.tmp}/`)}runbooks-template-\\w+/templates/snippet/<redacted>: no such file or directory\\n`,
        ),
      )
      expect(out).toMatch(
        new RegExp(
          `${RegExp.escape(`Error: kept: Expected success, got fail: The template could not be rendered: boilerplate exited with code 1: ERROR: template: a.txt:1:3: executing "a.txt" at <snippet .Kind>: error calling snippet: open ${testing.tmp}/`)}runbooks-template-\\w+/templates/kept/nocfg: no such file or directory\\n`,
        ),
      )
      expect(cases).toEqual(["✗ fail", "✗ plus", "✗ snippet", "✗ kept"])
      for (const part of ["w0rd", "s3cr3t", 'pa"ss', 'pa\\"ss'])
        expect(testing.stdout + testing.stderr).not.toContain(part)
    })
  })
})

describe("runbooks test, on a template whose files' names leave the runbook's folder and come back in", () => {
  const bytesAndTimes = (root: string): ReadonlyArray<string> =>
    nodeFs
      .readdirSync(root, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => {
        const stat = nodeFs.lstatSync(nodePath.join(root, name))
        return stat.isFile()
          ? `${name} ${stat.mtimeMs} ${nodeFs.readFileSync(nodePath.join(root, name), "base64")}`
          : name
      })

  const placed = (path: (rb: string) => string, url: (rb: string) => string) => {
    const d = nodeFs.mkdtempSync(nodePath.join(folder, "place-"))
    const rb = nodePath.join(d, "outer", "rb")
    const equals = (file: string, value: string) => [
      "          - type: file_equals",
      `            path: ${file}`,
      `            value: ${JSON.stringify(value)}`,
    ]
    writeFiles(rb, {
      "runbook.mdx": `<Template id="t" path="${path(rb)}" />`,
      "runbook_test.yml": testFile(
        [
          "      - block: t",
          "        expect: success",
          "        assertions:",
          ...equals("a.txt", "one\n"),
          ...equals("dep/d.txt", "d\n"),
          "",
        ].join("\n"),
      ),
      "templates/t/boilerplate.yaml": [
        "variables:",
        "  - name: Name",
        "    default: one",
        "dependencies:",
        "  - name: dep",
        `    template-url: ${JSON.stringify(url(rb))}`,
        "    output-folder: dep",
        "",
      ].join("\n"),
      "templates/t/a.txt": "{{ .Name }}\n",
      "templates/shared/boilerplate.yml": "variables: []\n",
      "templates/shared/d.txt": "d\n",
    })
    const at = tested(nodePath.relative(folder, rb))
    const before = bytesAndTimes(d)
    return () => ({ ...testSaid.of(at), before, after: bytesAndTimes(d) })
  }

  const pastTheRoot = (at: string) => `${"../".repeat(30)}${at.slice(1)}`

  const byPath = (
    [
      ["climbs past the root and back in", (rb) => pastTheRoot(`${rb}/templates/t`)],
      ["climbs two folders up and back in", () => "../../outer/rb/templates/t"],
      ["climbs out of the folder and back in", () => "../rb/templates/t"],
      ["is absolute", (rb) => `${rb}/templates/t`],
      ["has a `..` that stays inside", () => "./templates/../templates/t"],
      ["is plain", () => "templates/t"],
    ] satisfies ReadonlyArray<[string, (rb: string) => string]>
  ).map(([what, place]) => [what, placed(place, () => "../shared")] as const)
  it.each(byPath)(
    "renders the same files when its `path` %s, writing nothing in the runbook's folder and leaving nothing in the temporary one",
    (_what, said) => {
      const { cases, before, after } = said()
      expect(cases).toEqual(["✓ one"])
      expect(after).toEqual(before)
      expect(nodeFs.readdirSync(testing.tmp)).toEqual([])
    },
  )

  const byUrl = (
    [
      ["climbs past the root and back in", (rb) => pastTheRoot(`${rb}/templates/shared`)],
      ["climbs two folders up and back in", () => "../../../../outer/rb/templates/shared"],
      ["climbs out of the folder and back in", () => "../../../rb/templates/shared"],
    ] satisfies ReadonlyArray<[string, (rb: string) => string]>
  ).map(([what, place]) => [what, placed(() => "templates/t", place)] as const)
  it.each(byUrl)(
    "refuses to render when a dependency's `template-url` %s, writing nothing in the runbook's folder and leaving nothing in the temporary one",
    (_what, said) => {
      const { out, cases, before, after } = said()
      expect(out).toContain("a folder outside the runbook's folder")
      expect(cases).toEqual(["✗ one"])
      expect(after).toEqual(before)
      expect(nodeFs.readdirSync(testing.tmp)).toEqual([])
    },
  )
})

describe("runbooks validate, on a template's dependencies", () => {
  const REGION_CASE = "variables:\n  - name: Region\n    type: String\n    default: x\n"
  const TYPE_CASE =
    'the `type` of the field "Region" is `String`, which Boilerplate reads only in lowercase: write it as `string`.'

  const skipped = validated("skipped", {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": [
      "variables: []",
      "dependencies:",
      "  - name: dep",
      '    template-url: "{{ templateFolder }}/dep"',
      "    output-folder: out",
      '    skip: "true"',
      "",
    ].join("\n"),
    "templates/t/a.txt": "a\n",
    "templates/t/dep/boilerplate.yml": REGION_CASE,
    "templates/t/dep/d.txt": "d\n",
  })
  it("checks the config of a dependency its skip skips", () => {
    expect(validateSaid.of(skipped)).toEqual([
      `skipped/templates/t/dep/boilerplate.yml:3:5: error badProp: The YAML in templates/t/dep/boilerplate.yml isn't valid: ${TYPE_CASE}`,
    ])
  })

  const every = validated("every", {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": [
      "variables: []",
      "dependencies:",
      "  - name: dep",
      '    template-url: "{{ templateFolder }}/dep"',
      "    output-folder: one",
      "  - name: dep",
      '    template-url: "{{ templateFolder }}/dep"',
      "    output-folder: two",
      "  - name: other",
      '    template-url: "{{ templateFolder }}/dep"',
      "    output-folder: three",
      "    skip: true",
      "skip_files:",
      "  - path: 7",
      "    not_path: x",
      "  - if: true",
      "",
    ].join("\n"),
    "templates/t/a.txt": "a\n",
    "templates/t/dep/boilerplate.yml": "variables: []\n",
    "templates/t/dep/d.txt": "d\n",
  })
  it("reports every problem of the config at once: both of a skip_files entry's, and two dependencies of one name beside another entry's problem", () => {
    const invalid = (line: number, problem: string) =>
      `every/templates/t/boilerplate.yml:${line}:5: error badProp: The YAML in templates/t/boilerplate.yml isn't valid: ${problem}`
    expect(validateSaid.of(every)).toEqual([
      invalid(6, 'two dependencies are named "dep": each dependency needs a name of its own.'),
      invalid(
        12,
        'the `skip` of the dependency "other" must be text, not `true`: write it in quotes, as "true".',
      ),
      invalid(
        14,
        'the `path` of a `skip_files` entry must be text, not `7`: write it in quotes, as "7".',
      ),
      invalid(
        14,
        "each entry in `skip_files` takes a `path` or a `not_path`, not both: use two entries.",
      ),
      invalid(
        16,
        'the `if` of a `skip_files` entry must be text, not `true`: write it in quotes, as "true".',
      ),
      invalid(16, "each entry in `skip_files` needs a `path` or a `not_path`, its text."),
    ])
  })

  const valuedFiles = {
    "runbook.mdx": '<Template id="t" path="templates/t" />',
    "templates/t/boilerplate.yml": [
      "variables:",
      "  - name: Sub",
      "    default: sub",
      "dependencies:",
      "  - name: dep",
      '    template-url: "{{ templateFolder }}/{{ .Sub }}"',
      "    output-folder: out",
      "",
    ].join("\n"),
    "templates/t/a.txt": "a\n",
    "templates/t/sub/boilerplate.yml": REGION_CASE,
    "templates/t/sub/d.txt": "d\n",
    "runbook_test.yml": testFile("      - block: t\n        expect: success\n"),
  }
  const valued = validated("valued", valuedFiles)
  const valuedRun = tested("valued-run", valuedFiles)
  it("checks no config a template-url holding a value leads to, which fails the run when it renders", () => {
    expect(validateSaid.of(valued)).toEqual(["valued/runbook.mdx: valid"])
    const { out, cases } = testSaid.of(valuedRun)
    expect(out).toContain("✗ t: fail (expected success")
    expect(out).toContain(`/boilerplate.yml isn't valid at line 3: ${TYPE_CASE}`)
    expect(cases).toEqual(["✗ one"])
  })
})

const BOILERPLATE = nodePath.resolve(import.meta.dirname, "../../resources/bin/boilerplate")

const shown = (...names: ReadonlyArray<string>) =>
  names.map((name) => `{{ .${name} }} {{ printf "%T" .${name} }}\n`).join("")

const field = (name: string, type?: string, def?: string) =>
  `  - { name: ${name}${type === undefined ? "" : `, type: ${type}`}${def === undefined ? "" : `, default: ${def}`} }`

const config = (...fields: ReadonlyArray<string>) => `variables:\n${fields.join("\n")}\n`

/** What Boilerplate itself renders for the defaults a config writes. */
const boilerplateRenders = (configText: string, template: string, name: string) => {
  const at = nodePath.join(folder, name)
  writeFiles(at, { "t/boilerplate.yml": configText, "t/a.txt": template })
  const ran = spawnSync(
    BOILERPLATE,
    [
      "--template-url",
      nodePath.join(at, "t"),
      "--output-folder",
      nodePath.join(at, "out"),
      "--non-interactive",
      "--no-hooks",
      "--no-shell",
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  expect(ran.status).toBe(0)
  return nodeFs.readFileSync(nodePath.join(at, "out/a.txt"), "utf8")
}

const equalFiles = (block: string, files: Record<string, string>) =>
  [
    `      - block: ${block}`,
    "        expect: success",
    "        assertions:",
    ...Object.entries(files).flatMap(([path, value]) => [
      "          - type: file_equals",
      `            path: ${path}`,
      `            value: ${JSON.stringify(value)}`,
    ]),
    "",
  ].join("\n")

const step = (block: string) => `      - block: ${block}\n        expect: success\n`

describe("runbooks test, on a template with a `float` field given a whole number", () => {
  const written = ["2.0", "0.0", "-3.0", "1.5", "1e16", "1e21", "1e-7"]
  const names = written.map((_, at) => `D${at}`)
  const defaults = config(...written.map((def, at) => field(`D${at}`, "float", def)))
  const given = config(field("Five", "float", "5.0"), field("Minus", "float", "-3.0"))
  const floats = tested("floats", {
    "runbook.mdx": '<Template id="t" path="t" />\n',
    "t/boilerplate.yaml": config(
      ...written.map((def, at) => field(`D${at}`, "float", def)),
      field("Five", "float"),
      field("Minus", "float"),
      field("I", "int", "2"),
      field("N", undefined, "2"),
    ),
    "t/a.txt": shown(...names),
    "t/b.txt": shown("Five", "Minus"),
    "t/c.txt": shown("I", "N"),
    "runbook_test.yml": testFile(
      equalFiles("t", {
        "a.txt": boilerplateRenders(defaults, shown(...names), "float-defaults"),
        "b.txt": boilerplateRenders(given, shown("Five", "Minus"), "float-given"),
        "c.txt": "2 int\n2 string\n",
      }),
      "    inputs:\n      t.Five: 5\n      t.Minus: -3\n",
    ),
  })
  it("renders each default, and each value given, as Boilerplate renders that default", () => {
    expect(testSaid.of(floats).cases).toEqual(["✓ one"])
  })

  const rendered = boilerplateRenders(
    config(field("D", "float", "9007199254740993.0")),
    shown("D"),
    "float-large",
  )
  const large = tested("float-large-default", {
    "runbook.mdx": '<Template id="t" path="t" />\n',
    "t/boilerplate.yml": config(field("D", "float", "9007199254740993")),
    "t/a.txt": shown("D"),
    "runbook_test.yml": testFile(equalFiles("t", { "a.txt": rendered })),
  })
  it("renders a default too large to keep exactly as Boilerplate renders it with a point", () => {
    expect(rendered).toBe("9.007199254740992e+15 float64\n")
    expect(testSaid.of(large).cases).toEqual(["✓ one"])
  })

  const undeclared = tested("float-undeclared", {
    "runbook.mdx": [
      '<Template id="f" path="f" />',
      '<Template id="t" path="t" inputsId="f" />',
      "",
    ].join("\n\n"),
    "f/boilerplate.yml": config(field("N", "float", "2.0")),
    "t/a.txt": "{{ if gt .N 1 }}more{{ end }}\n",
    "t/boilerplate.yml": "variables: []\n",
    "runbook_test.yml": testFile(step("f") + equalFiles("t", { "a.txt": "more\n" })),
  })
  it("hands a number the template doesn't declare on as a number", () => {
    expect(testSaid.of(undeclared).cases).toEqual(["✓ one"])
  })

  const dependency = tested("float-dependency", {
    "runbook.mdx": [
      '<Template id="f" path="f" />',
      '<Template id="t" path="t" inputsId="f" />',
      "",
    ].join("\n\n"),
    "t/boilerplate.yml": [
      config(
        field("Both", "float", "2.0"),
        field("FloatInt", "float", "2.0"),
        field("IntFloat", "int", "2"),
        field("BareFloat", undefined, "2"),
      ),
      "dependencies:",
      "  - { name: dep, template-url: ../dep, output-folder: dep }",
      "",
    ].join("\n"),
    "f/boilerplate.yml": config(field("Only", "float", "2.0")),
    "dep/boilerplate.yml": config(
      field("Both", "float", "2.0"),
      field("FloatInt", "int", "2"),
      field("IntFloat", "float", "2.0"),
      field("BareFloat", "float", "2.0"),
      field("Only", "float", "2.0"),
    ),
    "t/a.txt": shown("Both", "FloatInt", "IntFloat", "BareFloat"),
    "dep/b.txt": shown("Both", "FloatInt", "IntFloat", "BareFloat", "Only"),
    "runbook_test.yml": testFile(
      step("f") +
        equalFiles("t", {
          "a.txt": "2 float64\n2 float64\n2 int\n2 string\n",
          "dep/b.txt": "2 float64\n2 int\n2 float64\n2 float64\n2 float64\n",
        }),
    ),
  })
  it("renders so a field that a dependency declares, whatever type the other file gives it", () => {
    expect(testSaid.of(dependency).cases).toEqual(["✓ one"])
  })
})

describe("runbooks test, on a template with a map whose entries have an `x-schema`", () => {
  const rendersEntries = (ids: Readonly<Record<string, number>>) => {
    const entries = Object.entries(ids)
    const blocks = entries.map(
      ([name, id]) =>
        `${name} {\n  id = ${id}\n  deletion_protection = false\n  # can be deleted\n}\n`,
    )
    const json = entries.map(([name, id]) => `"${name}":{"deletion_protection":false,"id":${id}}`)
    return equalFiles("t", { "main.tf": blocks.join(""), "a.json": `{${json.join(",")}}\n` })
  }
  const databases = tested("map-elements", {
    "runbook.mdx": '<Template id="t" path="t" />\n',
    "t/boilerplate.yml": [
      "variables:",
      "  - name: Databases",
      "    type: map",
      "    x-schema: { id: int, deletion_protection: bool }",
      '    default: { dev: { id: "443", deletion_protection: "false" } }',
      "",
    ].join("\n"),
    "t/main.tf": [
      "{{ range $name, $database := .Databases }}{{ $name }} {",
      "  id = {{ $database.id }}",
      "  deletion_protection = {{ $database.deletion_protection }}",
      "  # {{ if $database.deletion_protection }}is protected{{ else }}can be deleted{{ end }}",
      "}",
      "{{ end }}",
    ].join("\n"),
    "t/a.json": "{{ toJson .Databases }}\n",
    "runbook_test.yml": [
      "version: 1",
      "tests:",
      "  - name: default",
      "    steps:",
      rendersEntries({ dev: 443 }),
      "  - name: given",
      "    inputs:",
      "      t.Databases:",
      "        dev: { id: 1, deletion_protection: false }",
      "        prod: { id: 2, deletion_protection: false }",
      "    steps:",
      rendersEntries({ dev: 1, prod: 2 }),
      "  - name: wrong",
      "    inputs:",
      "      t.Databases:",
      "        dev: { id: 1, deletion_protection: false }",
      "        prod: { id: abc, deletion_protection: false }",
      "    steps:",
      step("t"),
    ].join("\n"),
  })
  it("renders each element as its type, from a quoted default and from the test's inputs, and fails on one that doesn't fit", () => {
    const { out, cases } = testSaid.of(databases)
    expect(cases).toEqual(["✓ default", "✓ given", "✗ wrong"])
    expect(out).toContain('Expected a whole number for "id" in "prod" of "Databases".')
  })
})

describe("runbooks test, on a template given a value that uses an output", () => {
  // The testdata's runbook, whose `whoami` gives `account_id`, with a second template after it.
  const run = (steps: string, name: string) => {
    const at = nodePath.join(folder, name)
    nodeFs.cpSync(LINKED_DEFAULTS, at, { recursive: true })
    const runbook = nodeFs.readFileSync(nodePath.join(at, "runbook.mdx"), "utf8")
    return tested(name, {
      "runbook.mdx": `${runbook}\n<Template id="t" path="templates/t" />\n`,
      "templates/t/boilerplate.yml": "variables:\n  - name: Bucket\n    default: plain\n",
      "templates/t/a.txt": "{{ .Bucket }}",
      "runbook_test.yml": testFile(
        steps,
        '    inputs:\n      t.Bucket: "x-{{ .outputs.whoami.account_id }}"\n',
      ),
    })
  }

  const early = run("      - block: t\n        expect: success\n", "early")
  const after = run(
    [
      "      - block: whoami",
      "        expect: success",
      "      - block: t",
      "        expect: success",
      "        assertions:",
      "          - type: file_equals",
      "            path: a.txt",
      "            value: x-123456789012",
      "",
    ].join("\n"),
    "after",
  )
  it("fails a step that runs before the output's block, saying why, and fills the value in after it", () => {
    const before = testSaid.of(early)
    expect(before.out).toContain("Waiting for whoami")
    expect(before.cases).toEqual(["✗ one"])
    expect(testSaid.of(after).cases).toEqual(["✓ one"])
  })
})
