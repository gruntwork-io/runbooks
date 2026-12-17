import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import {
  DYNAMIC_SECRET,
  DYNAMIC_TEMPLATE,
  dynamicTemplateFolders,
} from "@runbooks/core/test-utils/dynamicTemplateFolders"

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

const runbooks = (command: "test" | "validate", files: Record<string, string>, name: string) => {
  const at = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(at, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(at, file), text)
  }
  const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$5" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" "$3" "$4"',
      "-",
      home,
      MAIN,
      command,
      at,
      tmp,
    ],
    { encoding: "utf8", timeout: 100_000 },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr }
}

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

describe("a template whose written name reads a sensitive value, through runbooks test and validate", () => {
  it("passes its fixtures: a configuration error for each name a sensitive field fills, a failed run for each an output marked sensitive fills, and each plain value rendered", () => {
    const ran = [LOAD, RUN].map((fixture) => {
      const { code, out } = runbooks("test", fixtureFiles(fixture), nodePath.basename(fixture))
      return {
        fixture: nodePath.basename(fixture),
        passed: out.includes("Results: 1 passed, 0 failed"),
        code,
      }
    })
    expect(ran).toEqual([
      { fixture: "sensitive-names", passed: true, code: 0 },
      { fixture: "sensitive-output-names", passed: true, code: 0 },
    ])
  }, 120_000)

  it("writes nothing for a run it refuses, not even the template's files whose names read no value", () => {
    const files = fixtureFiles(RUN)
    files["runbook_test.yml"] = [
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
    const { code, out } = runbooks("test", files, "nothing-written")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  }, 120_000)

  it("says, for each, the name as written, its template folder, the value it reads and that it is sensitive, never the value", () => {
    const load = fixtureFiles(LOAD)
    const validated = runbooks("validate", load, "messages-load")
    const atLoad = errorsByBlock(validated.out, load["runbook.mdx"] ?? "")
    const files = fixtureFiles(RUN)
    files["runbook_test.yml"] = [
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
    const { out } = runbooks("test", files, "messages-run")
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
    expect(out).not.toContain(RUN_VALUE)
  }, 120_000)

  it("passes validate, and fails the run writing nothing, for a dependency folder that has only a boilerplate.yaml, which boilerplate won't render", () => {
    const value = `Yaml-s3cr3t-${3 + 4}`
    const files = {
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
        `    default: ${value}`,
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
    const validated = runbooks("validate", files, "yaml-validate")
    const tested = runbooks("test", files, "yaml-test")
    const { "templates/dep/boilerplate.yaml": config, ...rest } = files
    const yml = runbooks(
      "validate",
      { ...rest, "templates/dep/boilerplate.yml": config },
      "yml-validate",
    )
    expect({
      yml: yml.code,
      validated: validated.code,
      valid: validated.out.includes("1 checked: 1 valid"),
      tested: tested.code,
      passed: tested.out.includes("Results: 1 passed, 0 failed"),
      shown: [validated.out, tested.out].some((out) => out.includes(value)),
    }).toEqual({ yml: 1, validated: 0, valid: true, tested: 0, passed: true, shown: false })
  }, 120_000)

  it("validates with one configuration error, a bad prop, for each name a sensitive field fills, and none for the rest or for a name an output fills", () => {
    const load = fixtureFiles(LOAD)
    const loaded = runbooks("validate", load, "validate-load")
    const run = runbooks("validate", fixtureFiles(RUN), "validate-run")
    const atLoad = errorsByBlock(loaded.out, load["runbook.mdx"] ?? "")
    expect({
      errors: Object.fromEntries(
        [...atLoad].map(([id, listed]) => [id, listed.map(({ code }) => code)]),
      ),
      code: loaded.code,
      run: { code: run.code, errors: errorsByBlock(run.out, "").size },
    }).toEqual({
      errors: Object.fromEntries(Object.keys(AT_LOAD).map((id) => [id, ["badProp"]])),
      code: 1,
      run: { code: 0, errors: 0 },
    })
  }, 120_000)

  it("refuses at load a template whose dynamic template-urls could render more folders than Runbooks checks when a value it reads is sensitive, so its test can only expect that error, validates one where none is, and names the sensitive name when the folders are few", () => {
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
    const validated = runbooks("validate", many, "many-validate")
    const tested = runbooks("test", many, "many-test")
    const few = runbooks(
      "validate",
      { "runbook.mdx": runbook, ...dynamicTemplateFolders(10) },
      "few-validate",
    )
    const plain = runbooks(
      "validate",
      { "runbook.mdx": runbook, ...dynamicTemplateFolders(400, { sensitive: false }) },
      "plain-validate",
    )
    const atMany = errorsByBlock(validated.out, runbook).get("app") ?? []
    const atFew = errorsByBlock(few.out, runbook).get("app") ?? []
    expect({
      many: {
        code: validated.code,
        codes: atMany.map(({ code }) => code),
        says: atMany.map(({ message }) => message.includes(CHECKS_EVERY)),
        tested: tested.code,
        passed: tested.out.includes("Results: 1 passed, 0 failed"),
      },
      plain: { code: plain.code, valid: plain.out.includes("1 checked: 1 valid") },
      few: {
        code: few.code,
        codes: atFew.map(({ code }) => code),
        missing: missingFrom(atFew.map(({ message }) => message).join("\n"), [
          "{{ .__each__ }}.txt",
          `${DYNAMIC_TEMPLATE}/subs/zzzz`,
          "Secrets",
          "sensitive",
        ]),
      },
      shown: [validated.out, tested.out, few.out].some((out) => out.includes(DYNAMIC_SECRET)),
    }).toEqual({
      many: { code: 1, codes: ["badProp"], says: [true], tested: 0, passed: true },
      plain: { code: 0, valid: true },
      few: { code: 1, codes: ["badProp"], missing: [] },
      shown: false,
    })
  }, 120_000)
})
