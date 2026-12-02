/**
 * The in-process render against the vendored boilerplate WASM itself
 * (`just fetch-boilerplate`, resources/wasm), loaded from the folder it is
 * given: what a template may do there is the WASM build's behaviour, so only
 * the real build can show it.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, ManagedRuntime, Result } from "effect"
import { type FieldValue, isTemplateTrue } from "@runbooks/blocks-core/form"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import { nodeWasmRuntime } from "../../layers/NodeWasmRuntime.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"
import { wasmBoilerplate } from "../../layers/WasmBoilerplate.ts"

const VENDORED = path.resolve(import.meta.dir, "../../../../../resources/wasm")
const FILES = ["wasm_exec.js", "boilerplate-full.wasm.br"]
const FETCH = "Run `just fetch-boilerplate` before these tests."
/** The worker's script, which Bun runs as written. */
const WORKER = path.resolve(import.meta.dir, "../../layers/wasmWorker.ts")

/** The renderer over the WASM in `folder`, and that runtime; the CLI is never run here. */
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

/** The strict render of `template` with `variables`, as its result. */
const renderWith = (template: string, variables: Record<string, unknown>) =>
  Effect.result(
    Effect.gen(function* () {
      const renderer = yield* BoilerplateRenderer
      return yield* renderer.renderFileStrict(template, variables)
    }),
  )

/** One runtime over the vendored folder, so the WASM loads once for this file. */
const vendored = ManagedRuntime.make(rendererIn(VENDORED))
afterAll(() => vendored.dispose())

/** `template` rendered with the vendored WASM. */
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

  // A value is data, never a template: today's app rendered each input's
  // value as a template first (resolveInputTemplates).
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

  // The fill decides the `if` in a block's text with isTemplateTrue, so a
  // title takes the branch a <Template> takes on the same value.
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
      const ready = () =>
        runtime.runPromise(
          Effect.gen(function* () {
            const wasm = yield* WasmRuntime
            return yield* wasm.isReady
          }),
        )
      const missing = await once()
      expect(await ready()).toBe(false)
      expect(Result.isFailure(missing)).toBe(true)
      if (Result.isFailure(missing)) {
        expect(missing.failure.message).toContain(`"${folder}"`)
        expect(missing.failure.message).toContain(FETCH)
      }
      for (const file of FILES) copyFileSync(path.join(VENDORED, file), path.join(folder, file))
      expect(await once()).toEqual(Result.succeed("b"))
      // That render ran in a worker: this thread's runtime, which the bundle
      // renders use, loads on their first call, from the same folder.
      expect(await ready()).toBe(false)
      await runtime.runPromise(
        Effect.gen(function* () {
          const wasm = yield* WasmRuntime
          return yield* Effect.result(wasm.prepareBundle("{}"))
        }),
      )
      expect(await ready()).toBe(true)
    } finally {
      await runtime.dispose()
    }
  })
})
