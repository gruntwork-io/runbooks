import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const FIXTURE = nodePath.resolve(import.meta.dirname, "testdata/sensitive-names")
const RUN_VALUE = "Run-s3cr3t-4"
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-sensitive-names-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

const fixtureFiles = (): Record<string, string> =>
  Object.fromEntries(
    nodeFs
      .readdirSync(FIXTURE, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = nodePath.join(entry.parentPath, entry.name)
        return [nodePath.relative(FIXTURE, file), nodeFs.readFileSync(file, "utf8")]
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

const AT_LOAD: Readonly<Record<string, { readonly written: string; readonly lookup: string }>> = {
  own_file: { written: "{{ .Token }}.txt", lookup: ".Token" },
  field_folder: { written: "{{ .Token }}/inner.txt", lookup: ".Token" },
  derived_part: { written: "app-{{ .Shout }}.txt", lookup: ".Shout" },
  field_nested: { written: "keys/deep/{{ .Token }}/a.txt", lookup: ".Token" },
  own_output_folder: { written: "{{ .Token }}", lookup: ".Token" },
  own_each: { written: "{{ .__each__ }}", lookup: ".__each__" },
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

describe("a template whose written name reads a sensitive value, through runbooks test and validate", () => {
  it("passes its fixture: a configuration error for a sensitive field, a failed run that writes nothing for an output marked sensitive, and each plain value rendered", () => {
    const { code, out } = runbooks("test", fixtureFiles(), "fixture")
    expect(out).toContain("Results: 3 passed, 0 failed")
    expect(code).toBe(0)
  }, 120_000)

  it("says, for each, the name as written, its template folder, the value it reads and that it is sensitive, never the value", () => {
    const files = fixtureFiles()
    files["runbook_test.yml"] = [
      "version: 1",
      "tests:",
      ...Object.keys(AT_LOAD).flatMap((id) => [
        `  - name: ${id}`,
        "    steps:",
        `      - block: ${id}`,
        "        expect: success",
      ]),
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
    const { out } = runbooks("test", files, "messages")
    const said = (id: string, got: string) =>
      out
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith(`Error: ${id}: Expected success, got ${got}: `)) ?? ""
    const seen = [
      ...Object.entries(AT_LOAD).map(([id, { written, lookup }]) => ({
        id,
        missing: missingFrom(said(id, "config_error"), [
          written,
          `templates/${id}`,
          lookup,
          "sensitive",
        ]),
      })),
      ...Object.entries(AT_RUN).map(([id, written]) => ({
        id,
        missing: missingFrom(said(id, "fail"), [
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

  it("validates the fixture with one configuration error for each name a sensitive field fills, and none for the rest", () => {
    const { code, out } = runbooks("validate", fixtureFiles(), "validate")
    const named = (id: string) => out.includes(`templates/${id}`)
    expect({
      errors: Object.keys(AT_LOAD).filter((id) => !named(id)),
      clean: [...Object.keys(AT_RUN), "plain_file", "plain_derived", "plain_output"].filter(named),
      code,
    }).toEqual({ errors: [], clean: [], code: 1 })
  }, 120_000)
})
