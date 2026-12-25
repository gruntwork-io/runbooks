import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import {
  DYNAMIC_SECRET,
  DYNAMIC_TEMPLATE,
  dynamicTemplateFolders,
} from "@runbooks/core/test-utils/dynamicTemplateFolders"
import { testReport, validateReport } from "@runbooks/core/test-utils/runbooksReport"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const LOAD = nodePath.resolve(import.meta.dirname, "testdata/sensitive-names")
const RUN = nodePath.resolve(import.meta.dirname, "testdata/sensitive-output-names")
const RUN_VALUE = "Run-s3cr3t-4"
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-sensitive-names-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

const fixtureFiles = (fixture: string): Record<string, string> =>
  Object.fromEntries(
    nodeFs
      .readdirSync(fixture, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = nodePath.join(entry.parentPath, entry.name)
        return [nodePath.relative(fixture, file), nodeFs.readFileSync(file, "utf8")]
      }),
  )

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

const writeRunbook = (name: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    const at = nodePath.join(folder, name, file)
    nodeFs.mkdirSync(nodePath.dirname(at), { recursive: true })
    nodeFs.writeFileSync(at, text)
  }
}

/** Writes a runbook for `runbooks validate`, and gives its folder's name. */
const validated = (name: string, files: Record<string, string>) => {
  writeRunbook(name, files)
  toValidate.push(name)
  return name
}

/** Writes a runbook for `runbooks test`, and gives its path as the report shows it. */
const tested = (name: string, files: Record<string, string>) => {
  writeRunbook(name, files)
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

const saidOf = (name: string) => validateSaid.of(name).join("\n")
const validLine = (name: string) => [`${name}/runbook.mdx: valid`]
const everything = () =>
  [validation.stdout, validation.stderr, testing.stdout, testing.stderr].join("\n")

const AT_LOAD: Readonly<
  Record<
    string,
    {
      readonly written: string
      readonly lookup: string
      readonly within?: string
      readonly url?: string
    }
  >
> = {
  own_file: { written: "{{ .Token }}.txt", lookup: ".Token" },
  field_folder: { written: "{{ .Token }}/inner.txt", lookup: ".Token" },
  derived_part: { written: "app-{{ .Shout }}.txt", lookup: ".Shout" },
  field_nested: { written: "keys/deep/{{ .Token }}/a.txt", lookup: ".Token" },
  own_output_folder: { written: "{{ .Token }}", lookup: ".Token" },
  own_each: { written: "{{ .__each__ }}", lookup: "Keys" },
  dyn_url: {
    written: "{{ .Token }}.txt",
    lookup: ".Token",
    within: "shared",
    url: "{{ templateFolder }}/../../{{ .Kind }}",
  },
}

const READ = "{{ .outputs.mint.key }}"
const AT_RUN: Readonly<Record<string, string>> = {
  run_file: `${READ}.txt`,
  run_part: `app-${READ}.txt`,
  run_folder: `${READ}/inner.txt`,
  run_nested: `keys/deep/${READ}/a.txt`,
  run_output_folder: READ,
}

const missingFrom = (message: string, parts: ReadonlyArray<string>) =>
  parts.filter((part) => !message.includes(part))

const errorsByBlock = (out: string, runbook: string) => {
  const lines = runbook.split("\n")
  const idAt = (line: number) =>
    /<Template id="([a-z_]+)"/.exec(lines[line - 1] ?? "")?.[1] ?? `line ${line}`
  const found = new Map<string, Array<{ readonly code: string; readonly message: string }>>()
  for (const [, line, code, message] of out.matchAll(
    /runbook\.mdx:(\d+):\d+: error (\w+): (.*)/g,
  )) {
    const id = idAt(Number(line))
    found.set(id, [...(found.get(id) ?? []), { code: code ?? "", message: message ?? "" }])
  }
  return found
}

const refusedFiles = fixtureFiles(RUN)
refusedFiles["runbook_test.yml"] = [
  "version: 1",
  "tests:",
  "  - name: refused",
  "    steps:",
  "      - block: mint",
  "        expect: success",
  ...Object.keys(AT_RUN).flatMap((id) => [
    `      - block: ${id}`,
    "        expect: fail",
    "        assertions:",
    "          - type: file_not_exists",
    `            path: a-${id}.txt`,
    "          - type: file_not_exists",
    "            path: keys",
  ]),
  "",
].join("\n")
const refused = tested("nothing-written", refusedFiles)
const askedFiles = fixtureFiles(RUN)
askedFiles["runbook_test.yml"] = [
  "version: 1",
  "tests:",
  ...Object.keys(AT_RUN).flatMap((id) => [
    `  - name: ${id}`,
    "    steps:",
    "      - block: mint",
    "        expect: success",
    `      - block: ${id}`,
    "        expect: success",
  ]),
  "",
].join("\n")
const asked = tested("messages-run", askedFiles)
const yamlValue = `Yaml-s3cr3t-${3 + 4}`
const yamlFiles = {
  "runbook.mdx": '# Only a boilerplate.yaml\n\n<Template id="app" path="templates/app" />\n',
  "runbook_test.yml": [
    "version: 1",
    "settings:",
    "  use_temp_working_dir: true",
    "tests:",
    "  - name: a dependency boilerplate won't render",
    "    steps:",
    "      - block: app",
    "        expect: fail",
    "        assertions:",
    "          - type: file_not_exists",
    "            path: a-app.txt",
    "          - type: file_not_exists",
    "            path: dep",
    "",
  ].join("\n"),
  "templates/app/boilerplate.yml": [
    "variables:",
    "  - name: Token",
    "    type: string",
    `    default: ${yamlValue}`,
    "    sensitive: true",
    "dependencies:",
    "  - name: dep",
    '    template-url: "{{ templateFolder }}/../dep"',
    "    output-folder: dep",
    "",
  ].join("\n"),
  "templates/app/a-app.txt": "plain\n",
  "templates/dep/boilerplate.yaml": "variables: []\n",
  "templates/dep/{{ .Token }}.txt": "named\n",
}
const onlyYaml = validated("yaml-validate", yamlFiles)
const onlyYamlRun = tested("yaml-test", yamlFiles)
const { "templates/dep/boilerplate.yaml": config, ...rest } = yamlFiles
const yml = validated("yml-validate", { ...rest, "templates/dep/boilerplate.yml": config ?? "" })
const CHECKS_EVERY = "can't check every name"
const runbook = `# Many folders\n\n<Template id="app" path="${DYNAMIC_TEMPLATE}" />\n`
const many = {
  "runbook.mdx": runbook,
  "runbook_test.yml": [
    "version: 1",
    "settings:",
    "  use_temp_working_dir: true",
    "tests:",
    "  - name: more folders than Runbooks checks",
    "    steps:",
    "      - block: app",
    "        expect: config_error",
    `        error_contains: "${CHECKS_EVERY}"`,
    "",
  ].join("\n"),
  ...dynamicTemplateFolders(400),
}
const manyValidate = validated("many-validate", many)
const manyTest = tested("many-test", many)
const few = validated("few-validate", { "runbook.mdx": runbook, ...dynamicTemplateFolders(10) })
const plain = validated("plain-validate", {
  "runbook.mdx": runbook,
  ...dynamicTemplateFolders(400, { sensitive: false }),
})

const load = fixtureFiles(LOAD)
const atLoadRunbook = validated("load", load)
const atRunRunbook = validated("run", fixtureFiles(RUN))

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

describe("a template whose written name reads a sensitive value, through runbooks test and validate", () => {
  it("writes nothing for a run it refuses, not even the template's files whose names read no value", () => {
    expect(testSaid.of(refused).cases).toEqual(["✓ refused"])
  })

  it("says, for each, the name as written, its template folder, the value it reads and that it is sensitive, never the value", () => {
    const atLoad = errorsByBlock(saidOf(atLoadRunbook), load["runbook.mdx"] ?? "")
    const { out } = testSaid.of(asked)
    const failed = (id: string) =>
      out
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith(`Error: ${id}: Expected success, got fail: `)) ?? ""
    const seen = [
      ...Object.entries(AT_LOAD).map(([id, { written, lookup, within, url }]) => ({
        id,
        missing: missingFrom((atLoad.get(id) ?? []).map(({ message }) => message).join("\n"), [
          written,
          within ?? `templates/${id}`,
          lookup,
          "sensitive",
          ...(url === undefined ? [] : [url]),
        ]),
      })),
      ...Object.entries(AT_RUN).map(([id, written]) => ({
        id,
        missing: missingFrom(failed(id), [
          written,
          `templates/${id}`,
          ".outputs.mint.key",
          "sensitive",
        ]),
      })),
    ]
    expect(seen).toEqual(
      [...Object.keys(AT_LOAD), ...Object.keys(AT_RUN)].map((id) => ({ id, missing: [] })),
    )
    expect(everything()).not.toContain(RUN_VALUE)
  })

  it("passes validate, and fails the run writing nothing, for a dependency folder that has only a boilerplate.yaml, which boilerplate won't render", () => {
    expect({
      yml: saidOf(yml).includes(": error "),
      valid: validateSaid.of(onlyYaml),
      passed: testSaid.of(onlyYamlRun).cases,
      shown: everything().includes(yamlValue),
    }).toEqual({
      yml: true,
      valid: validLine(onlyYaml),
      passed: ["✓ a dependency boilerplate won't render"],
      shown: false,
    })
  })

  it("validates with one configuration error, a bad prop, for each name a sensitive field fills, and none for the rest or for a name an output fills", () => {
    const atLoad = errorsByBlock(saidOf(atLoadRunbook), load["runbook.mdx"] ?? "")
    expect({
      errors: Object.fromEntries(
        [...atLoad].map(([id, listed]) => [id, listed.map(({ code }) => code)]),
      ),
      run: validateSaid.of(atRunRunbook),
    }).toEqual({
      errors: Object.fromEntries(Object.keys(AT_LOAD).map((id) => [id, ["badProp"]])),
      run: validLine(atRunRunbook),
    })
  })

  it("refuses at load a template whose dynamic template-urls could render more folders than Runbooks checks when a value it reads is sensitive, so its test can only expect that error, validates one where none is, and names the sensitive name when the folders are few", () => {
    const atMany = errorsByBlock(saidOf(manyValidate), runbook).get("app") ?? []
    const atFew = errorsByBlock(saidOf(few), runbook).get("app") ?? []
    expect({
      many: {
        codes: atMany.map(({ code }) => code),
        says: atMany.map(({ message }) => message.includes(CHECKS_EVERY)),
        passed: testSaid.of(manyTest).cases,
      },
      plain: validateSaid.of(plain),
      few: {
        codes: atFew.map(({ code }) => code),
        missing: missingFrom(atFew.map(({ message }) => message).join("\n"), [
          "{{ .__each__ }}.txt",
          `${DYNAMIC_TEMPLATE}/subs/zzzz`,
          "Secrets",
          "sensitive",
        ]),
      },
      shown: everything().includes(DYNAMIC_SECRET),
    }).toEqual({
      many: {
        codes: ["badProp"],
        says: [true],
        passed: ["✓ more folders than Runbooks checks"],
      },
      plain: validLine(plain),
      few: { codes: ["badProp"], missing: [] },
      shown: false,
    })
  })
})
