import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const GENERATE = nodePath.resolve(import.meta.dirname, "testdata/generate")
const LINKED_DEFAULTS = nodePath.resolve(import.meta.dirname, "testdata/linked-defaults")
const BITS = nodePath.resolve(import.meta.dirname, "testdata/bits")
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

const runbooksValidate = (files: Record<string, string>, name: string) => {
  writeFiles(nodePath.join(folder, name), files)
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" validate "$3"',
      "-",
      home,
      MAIN,
      name,
      tmp,
    ],
    { encoding: "utf8", timeout: 60_000, cwd: folder },
  )
  return { code: ran.status, stdout: ran.stdout }
}

const runbooksTest = (
  runbook: string | Record<string, string>,
  name = "runbook",
  tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-")),
) => {
  const at = typeof runbook === "string" ? runbook : nodePath.join(folder, name)
  if (typeof runbook !== "string") writeFiles(at, runbook)
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "$3"',
      "-",
      home,
      MAIN,
      at,
      tmp,
    ],
    { encoding: "utf8", timeout: 60_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr, home, tmp }
}

const testFile = (steps: string, inputs = "") =>
  `version: 1\ntests:\n  - name: one\n${inputs}    steps:\n${steps}`

describe("runbooks test, on a template whose defaults are unquoted numbers", () => {
  it("renders each as Boilerplate reads it, with no value given", () => {
    const { out } = runbooksTest(
      {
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
      },
      "numbers",
    )
    expect(out).toContain("Results: 1 passed, 0 failed")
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
  const errorsOf = (runbook: string, files: Record<string, string>, name: string) => {
    const { stdout } = runbooksValidate(
      { "runbook.mdx": runbook, "templates/t/a.txt": "a\n", ...files },
      name,
    )
    return stdout
      .split("\n")
      .filter((line) => line.includes(": error "))
      .map((line) =>
        line.slice(`${name}/`.length).replace(/^([^:]+:\d+):\d+: error (\w+): .*$/, "$1 $2"),
      )
  }

  it("lists its boilerplate.yml's errors beside one of a reference", () => {
    expect(
      errorsOf(
        '<Template id="t" path="templates/t" title="{{ .outputs.gone.id }}" />\n',
        { "templates/t/boilerplate.yml": WRONG_FILE },
        "reference-and-file",
      ),
    ).toEqual([
      "runbook.mdx:1 missingReference",
      "templates/t/boilerplate.yml:3 badProp",
      "templates/t/boilerplate.yml:5 badProp",
    ])
  })

  it("lists its boilerplate.yml's errors beside a prop another prop needs, and beside a prop of the wrong type", () => {
    for (const [prop, name] of [
      ['target="worktree"', "needs-another"],
      ["autoCollapse={5}", "wrong-type"],
    ] as const)
      expect(
        errorsOf(
          `<Template id="t" path="templates/t" ${prop} />\n`,
          { "templates/t/boilerplate.yml": WRONG_FILE },
          name,
        ),
      ).toEqual([
        "runbook.mdx:1 badProp",
        "templates/t/boilerplate.yml:3 badProp",
        "templates/t/boilerplate.yml:5 badProp",
      ])
  })

  it("adds no error about a form it can't read: a folder or a boilerplate.yml that isn't there, or isn't YAML, is one error", () => {
    expect(errorsOf('<Template id="t" path="templates/gone" />\n', {}, "no-folder")).toEqual([
      "runbook.mdx:1 badFile",
    ])
    expect(errorsOf('<Template id="t" path="templates/t" />\n', {}, "no-file")).toHaveLength(1)
    expect(
      errorsOf(
        '<Template id="t" path="templates/t" />\n',
        { "templates/t/boilerplate.yml": "variables: [\n" },
        "no-yaml",
      ),
    ).toHaveLength(1)
  })

  it("adds no error to a wrong prop when its boilerplate.yml is right", () => {
    expect(
      errorsOf(
        '<Template id="t" path="templates/t" autoCollapse={5} />\n',
        { "templates/t/boilerplate.yml": "variables:\n  - name: Env\n    type: string\n" },
        "right-file",
      ),
    ).toEqual(["runbook.mdx:1 badProp"])
  })

  it("counts them all, and lists the first 100", () => {
    const variables = Array.from({ length: 130 }, (_, i) => `  - name: V${i}\n    type: Enum\n`)
    const { stdout } = runbooksValidate(
      {
        "runbook.mdx": '<Template id="t" path="templates/t" autoCollapse={5} />\n',
        "templates/t/boilerplate.yml": `variables:\n${variables.join("")}`,
        "templates/t/a.txt": "a\n",
      },
      "many-errors",
    )
    expect(stdout).toContain("1 invalid. 131 errors, 0 warnings.")
  })
})

describe("runbooks test, on a runbook with a template", () => {
  it("generates the testdata's module with the values the test gives", () => {
    const { code, out, home } = runbooksTest(GENERATE)
    expect(out).toContain("✓ generate")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("never runs the template's hooks", () => {
    const hook = (when: string) =>
      [
        `  ${when}:`,
        "    - command: touch",
        `      args: ['{{ env "HOME" "none" }}/${when}-hook-ran']`,
      ].join("\n")
    const { code, out, home } = runbooksTest(
      {
        "runbook.mdx": '<Template id="t" path="templates/t" />',
        "templates/t/boilerplate.yml": [
          "variables: []",
          "hooks:",
          hook("before"),
          hook("after"),
        ].join("\n"),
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
      },
      "hooks",
    )
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("generates the testdata's script with its executable bit, and its binary files byte for byte", () => {
    const { code, out } = runbooksTest(BITS)
    expect(out).toContain("✓ bits")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  // Git holds only a file's executable bit, so the test sets the other permission bits on a copy of the testdata.
  it("generates each file with the permission bits its template file has", () => {
    const at = nodePath.join(folder, "modes")
    nodeFs.cpSync(MODES, at, { recursive: true })
    nodeFs.chmodSync(nodePath.join(at, "templates/app/secret.key"), 0o600)
    nodeFs.chmodSync(nodePath.join(at, "templates/app/read-only.txt"), 0o444)
    const { code, out } = runbooksTest(at)
    expect(out).toContain("✓ modes")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  it("fails a test's input for a Template variable a form its inputsId names has too, saying it is read-only", () => {
    const { code, out } = runbooksTest(
      {
        "runbook.mdx": [
          '<Template id="config" path="templates/config" />',
          '<Template id="net" path="templates/net" inputsId="config" />',
          "",
        ].join("\n\n"),
        "templates/config/boilerplate.yml":
          "variables:\n  - name: Env\n    type: string\n    default: prod\n",
        "templates/config/b.txt": "env={{ .Env }}\n",
        "templates/net/boilerplate.yml":
          "variables:\n  - name: Env\n    type: string\n    default: dev\n",
        "templates/net/a.txt": "env={{ .Env }}\n",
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
          "",
        ].join("\n"),
      },
      "inherited",
    )
    expect(out).toContain("✗ sets it on the template")
    expect(out).toContain('inputs net.Env: "Env" is read-only')
    expect(out).toContain("✓ sets it on the form")
    expect(out).toContain("Results: 1 passed, 1 failed")
    expect(code).toBe(1)
  })

  it("is misconfigured by a type Boilerplate refuses in its boilerplate.yml, at the type's line, which a config_error step expects", () => {
    const { code, out } = runbooksTest(
      {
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
      },
      "type-case",
    )
    expect(out).toMatch(/templates\/t\/boilerplate\.yml:3:\d+: error badProp: /m)
    expect(code).toBe(0)
  })

  it("refuses a template whose two dependencies share a name when the runbook opens, at the second's line", () => {
    const { code, out } = runbooksTest(
      {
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
      },
      "same-name",
    )
    expect(out).toContain(
      'templates/t/boilerplate.yml:6:5: error badProp: The YAML in templates/t/boilerplate.yml isn\'t valid: two dependencies are named "dep": each dependency needs a name of its own',
    )
    expect(code).toBe(0)
  })

  it("fails a template whose dependency would write outside the generated folder, writing nothing", () => {
    const { code, out } = runbooksTest(
      {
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
      },
      "escape",
    )
    expect(out).toContain("✗ t: fail (expected success")
    expect(out).toContain("outside the output folder")
    expect(code).toBe(1)
  })

  it("renders a value holding `{{ }}` as written, never as a template", () => {
    const value = '{{ env "HOME" "none" }} {{- x'
    const { code, out, home } = runbooksTest(
      {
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
            `            value: ${JSON.stringify(`${value}|${value}\n`)}`,
            "",
          ].join("\n"),
          `    inputs:\n      t.Name: ${JSON.stringify(value)}\n`,
        ),
      },
      "values",
    )
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("renders the testdata's config whose defaults use other values and whose options come from an output, or have labels", () => {
    const { code, out } = runbooksTest(LINKED_DEFAULTS)
    expect(out).toContain("Results: 5 passed, 0 failed")
    expect(code).toBe(0)
  })

  // Probed: the CLI's error quotes a value in 9 of 15 shapes, as given or as Go quotes it.
  it("fails with the CLI's reason, with the sensitive value it quotes redacted and a plain one in a path as it is", () => {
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
    const { code, out, tmp } = runbooksTest(files, "quoted")
    const failed = (id: string) =>
      `Error: ${id}: Expected success, got fail: The template could not be rendered: boilerplate exited with code 1: ERROR: template: a.txt:1:3: executing "a.txt" at <${shapes[id as keyof typeof shapes].slice(3, -3)}>: error calling ${id}: `
    expect(out).toContain(`${failed("fail")}<redacted>\n`)
    expect(out).toContain(
      `${failed("plus")}strconv.ParseFloat: parsing "<redacted>": invalid syntax\n`,
    )
    expect(out).toMatch(
      new RegExp(
        `${RegExp.escape(`${failed("snippet")}open ${tmp}/`)}runbooks-template-\\w+/templates/snippet/<redacted>: no such file or directory\\n`,
      ),
    )
    expect(out).toMatch(
      new RegExp(
        `${RegExp.escape(`Error: kept: Expected success, got fail: The template could not be rendered: boilerplate exited with code 1: ERROR: template: a.txt:1:3: executing "a.txt" at <snippet .Kind>: error calling snippet: open ${tmp}/`)}runbooks-template-\\w+/templates/kept/nocfg: no such file or directory\\n`,
      ),
    )
    expect(out).toContain("Results: 0 passed, 4 failed")
    expect(code).toBe(1)
    for (const part of ["w0rd", "s3cr3t", 'pa"ss', 'pa\\"ss']) expect(out).not.toContain(part)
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

  const ranIn = (path: (rb: string) => string, url: (rb: string) => string) => {
    const d = nodeFs.mkdtempSync(nodePath.join(folder, "place-"))
    const rb = nodePath.join(d, "outer", "rb")
    const tmp = nodePath.join(d, "tmp")
    nodeFs.mkdirSync(tmp)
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
    const before = bytesAndTimes(d)
    const { code, out } = runbooksTest(rb, "place", tmp)
    return { code, out, before, after: bytesAndTimes(d) }
  }

  const pastTheRoot = (at: string) => `${"../".repeat(30)}${at.slice(1)}`

  it.each<[string, (rb: string) => string]>([
    ["climbs past the root and back in", (rb) => pastTheRoot(`${rb}/templates/t`)],
    ["climbs two folders up and back in", () => "../../outer/rb/templates/t"],
    ["climbs out of the folder and back in", () => "../rb/templates/t"],
    ["is absolute", (rb) => `${rb}/templates/t`],
    ["has a `..` that stays inside", () => "./templates/../templates/t"],
    ["is plain", () => "templates/t"],
  ])(
    "renders the same files when its `path` %s, writing nothing in the runbook's folder and leaving nothing in the temporary one",
    (_what, path) => {
      const { code, out, before, after } = ranIn(path, () => "../shared")
      expect(out).toContain("Results: 1 passed, 0 failed")
      expect(code).toBe(0)
      expect(after).toEqual(before)
    },
  )

  it.each<[string, (rb: string) => string]>([
    ["climbs past the root and back in", (rb) => pastTheRoot(`${rb}/templates/shared`)],
    ["climbs two folders up and back in", () => "../../../../outer/rb/templates/shared"],
    ["climbs out of the folder and back in", () => "../../../rb/templates/shared"],
  ])(
    "refuses to render when a dependency's `template-url` %s, writing nothing in the runbook's folder and leaving nothing in the temporary one",
    (_what, url) => {
      const { code, out, before, after } = ranIn(() => "templates/t", url)
      expect(out).toContain("a folder outside the runbook's folder")
      expect(code).toBe(1)
      expect(after).toEqual(before)
    },
  )
})

describe("runbooks validate, on a template's dependencies", () => {
  const REGION_CASE = "variables:\n  - name: Region\n    type: String\n    default: x\n"
  const TYPE_CASE =
    'the `type` of the field "Region" is `String`, which Boilerplate reads only in lowercase: write it as `string`.'

  it("checks the config of a dependency its skip skips", () => {
    const { code, stdout } = runbooksValidate(
      {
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
      },
      "skipped",
    )
    expect(stdout.trimEnd().split("\n")).toEqual([
      `skipped/templates/t/dep/boilerplate.yml:3:5: error badProp: The YAML in templates/t/dep/boilerplate.yml isn't valid: ${TYPE_CASE}`,
      "1 checked: 0 valid, 1 invalid. 1 error, 0 warnings.",
    ])
    expect(code).toBe(1)
  })

  it("reports every problem of the config at once: both of a skip_files entry's, and two dependencies of one name beside another entry's problem", () => {
    const invalid = (line: number, problem: string) =>
      `every/templates/t/boilerplate.yml:${line}:5: error badProp: The YAML in templates/t/boilerplate.yml isn't valid: ${problem}`
    const { code, stdout } = runbooksValidate(
      {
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
      },
      "every",
    )
    expect(stdout.trimEnd().split("\n")).toEqual([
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
      "1 checked: 0 valid, 1 invalid. 6 errors, 0 warnings.",
    ])
    expect(code).toBe(1)
  })

  it("checks no config a template-url holding a value leads to, which fails the run when it renders", () => {
    const files = {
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
    const validated = runbooksValidate(files, "valued")
    expect(validated.stdout.trimEnd().split("\n")).toEqual([
      "valued/runbook.mdx: valid",
      "1 checked: 1 valid, 0 invalid. 0 errors, 0 warnings.",
    ])
    expect(validated.code).toBe(0)
    const { code, out } = runbooksTest(files, "valued-run")
    expect(out).toContain("✗ t: fail (expected success")
    expect(out).toContain(`/boilerplate.yml isn't valid at line 3: ${TYPE_CASE}`)
    expect(code).toBe(1)
  })
})
