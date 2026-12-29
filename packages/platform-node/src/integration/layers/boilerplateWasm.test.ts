import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, ManagedRuntime, Redacted, Result, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { type FieldValue, isTemplateTrue } from "@runbooks/blocks-core/form"
import { templateVariables, viewTemplateVariables } from "@runbooks/blocks-core/template"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { nodeWasmRuntime } from "../../layers/NodeWasmRuntime.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"
import { wasmBoilerplate } from "../../layers/WasmBoilerplate.ts"

const VENDORED = path.resolve(import.meta.dir, "../../../../../resources/wasm")
const FILES = ["wasm_exec.js", "boilerplate-full.wasm.br"]
const FETCH = "Run `just fetch-boilerplate` before these tests."
const WORKER = path.resolve(import.meta.dir, "../../layers/wasmWorker.ts")

const blockId = Schema.decodeSync(BlockId)

const rendererIn = (folder: string) =>
  wasmBoilerplate({ path: path.join(folder, "no-cli"), whenMissing: FETCH }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeFileSystemLive,
        ChildProcessSpawnerLive,
        nodeWasmRuntime({ folder, whenMissing: FETCH, worker: WORKER }),
      ),
    ),
  )

const renderWith = (template: string, variables: Record<string, unknown>) =>
  Effect.result(
    Effect.gen(function* () {
      const renderer = yield* BoilerplateRenderer
      return yield* renderer.renderFileStrict(template, variables)
    }),
  )

const vendored = ManagedRuntime.make(rendererIn(VENDORED))
afterAll(() => vendored.dispose())

const render = (template: string, variables: Record<string, unknown> = {}) => {
  if (!FILES.every((file) => existsSync(path.join(VENDORED, file))))
    throw new Error(`${VENDORED} is missing the WASM: ${FETCH}`)
  return vendored.runPromise(renderWith(template, variables))
}

const succeeds = async (template: string, variables: Record<string, unknown> = {}) => {
  const result = await render(template, variables)
  if (Result.isFailure(result)) throw new Error(result.failure.message)
  return result.success
}

const previews = (template: string, variables: Record<string, unknown>) =>
  vendored.runPromise(
    Effect.flatMap(BoilerplateRenderer, (renderer) =>
      renderer.renderPreview(template, variables, { timeLimitMillis: 10_000, maxChars: 10_000 }),
    ).pipe(Effect.map(({ text }) => text)),
  )

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("the boilerplate WASM in the folder it is given", () => {
  it("renders a template, with boilerplate's functions", async () => {
    expect(
      await succeeds(
        "{{ .name }} {{ snakeCase .title }} {{ range $i := until 3 }}{{ $i }}{{ end }}",
        {
          name: "vpc",
          title: "Hello World",
        },
      ),
    ).toBe("vpc hello_world 012")
  })

  it("gives a template every value as data, never as a template", async () => {
    const VALUES = [
      '{{ env "HOME" "none" }}',
      '{{ shell "echo" "ran" }}',
      "{{ .other }}",
      "a {{- b",
    ]
    const variables = {
      ...Object.fromEntries(VALUES.map((value, i) => [`A${i}`, value])),
      other: "other",
      inputs: { list: VALUES },
      outputs: { step: Object.fromEntries(VALUES.map((value, i) => [`k${i}`, value])) },
    }
    const template = [
      ...VALUES.map((_, i) => `{{ .A${i} }}`),
      ...VALUES.map((_, i) => `{{ index .outputs.step "k${i}" }}`),
      "{{ range .inputs.list }}{{ . }}{{ end }}",
    ].join("|")
    expect(await succeeds(template, variables)).toBe(
      [...VALUES, ...VALUES, VALUES.join("")].join("|"),
    )
  })

  it("reads a field, a block and an output by a name JavaScript's objects have", async () => {
    const names = ["__proto__", "constructor", "toString", "hasOwnProperty"]
    const values = new Map(names.map((name) => [name, `field ${name}`]))
    const outputs = new Map(
      names.map((name) => [blockId(name), new Map([[name, `output ${name}`]])] as const),
    )
    const run = templateVariables(
      new Map(Array.from(values, ([name, value]) => [name, Redacted.make(value)])),
      new Map(
        Array.from(outputs, ([block, keys]) => [
          block,
          new Map(Array.from(keys, ([key, value]) => [key, Redacted.make(value)])),
        ]),
      ),
    )
    const template = names
      .map((name) => `{{ .${name} }}|{{ .inputs.${name} }}|{{ .outputs.${name}.${name} }}`)
      .join("\n")
    const expected = names.map((name) => `field ${name}|field ${name}|output ${name}`).join("\n")
    for (const variables of [run, viewTemplateVariables({ values, outputs })])
      expect(await succeeds(template, variables)).toBe(expected)
  })

  it("goes through a list and a map an output gives as JSON text, keys in order and indented", async () => {
    const outputs = new Map([
      [
        blockId("data"),
        new Map([
          ["users", '["alice","bob"]'],
          [
            "teams",
            '{"product":{"lead":"diana","members":["eve"]},"engineering":{"lead":"alice","members":["bob","charlie"]}}',
          ],
        ]),
      ],
    ])
    const variables = viewTemplateVariables({ values: new Map(), outputs })
    const users = "users:\n{{- range fromJson .outputs.data.users }}\n- {{ . }}\n{{- end }}\n"
    expect(await previews(users, variables)).toBe("users:\n- alice\n- bob\n")
    const teams = [
      "teams:",
      "{{- range $name, $team := (fromJson .outputs.data.teams) }}",
      "  {{ $name }}:",
      "    lead: {{ $team.lead }}",
      "    members:",
      "    {{- range $team.members }}",
      "      - {{ . }}",
      "    {{- end }}",
      "{{- end }}",
      "",
    ].join("\n")
    expect(await previews(teams, variables)).toBe(
      [
        "teams:",
        "  engineering:",
        "    lead: alice",
        "    members:",
        "      - bob",
        "      - charlie",
        "  product:",
        "    lead: diana",
        "    members:",
        "      - eve",
        "",
      ].join("\n"),
    )
  })

  it("decides an `if` on each value as isTemplateTrue does", async () => {
    const values: ReadonlyArray<FieldValue> = [
      false,
      true,
      0,
      -0,
      1,
      -1,
      0.5,
      "",
      " ",
      "\u00a0",
      "\u200b",
      "false",
      "0",
      [],
      [""],
      [false],
      {},
      { a: "" },
    ]
    const decided: Array<readonly [FieldValue, string]> = []
    for (const value of values)
      decided.push([value, await succeeds("{{ if .v }}true{{ else }}false{{ end }}", { v: value })])
    expect(decided).toEqual(values.map((value) => [value, String(isTemplateTrue(value))]))
  })

  it("runs no shell, reads no environment variable and opens no file", async () => {
    const marker = path.join(os.tmpdir(), `runbooks-wasm-shell-${process.pid}`)
    try {
      expect(await succeeds(`{{ shell "touch" "${marker}" }}`)).toBe("replace-me")
      expect(existsSync(marker)).toBe(false)
    } finally {
      rmSync(marker, { force: true })
    }
    expect(process.env["PATH"]).toBeDefined()
    expect(await succeeds('{{ env "PATH" "none" }}')).toBe("none")
    const included = await render('{{ include "/etc/hosts" . }}')
    expect(Result.isFailure(included)).toBe(true)
    if (Result.isFailure(included)) expect(included.failure.message).toContain("not implemented")
  })

  it("fails a render, naming the folder and what to do, while the folder lacks it, and loads once it is there", async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "boilerplate.wasm-"))
    roots.push(folder)
    const runtime = ManagedRuntime.make(rendererIn(folder))
    const once = () => runtime.runPromise(renderWith("{{ .a }}", { a: "b" }))
    try {
      const missing = await once()
      expect(Result.isFailure(missing)).toBe(true)
      if (Result.isFailure(missing)) {
        expect(missing.failure.message).toContain(`"${folder}"`)
        expect(missing.failure.message).toContain(FETCH)
      }
      for (const file of FILES) copyFileSync(path.join(VENDORED, file), path.join(folder, file))
      expect(await once()).toEqual(Result.succeed("b"))
    } finally {
      await runtime.dispose()
    }
  })
})
