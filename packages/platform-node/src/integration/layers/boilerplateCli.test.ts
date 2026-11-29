/**
 * The cold render against the vendored boilerplate CLI itself
 * (`just fetch-boilerplate`, resources/bin): what a template may do, and
 * what it may not, is the CLI's behaviour, so only the real CLI can show it.
 * Each test renders in a temp folder of its own and removes it.
 */
import { afterEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, Result } from "effect"
import type { RenderError } from "@runbooks/core/errors"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { WasmRuntime, type WasmRuntimeShape } from "@runbooks/core/services/WasmRuntime"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"
import { wasmBoilerplate } from "../../layers/WasmBoilerplate.ts"

const BINARY = path.resolve(
  import.meta.dir,
  "../../../../../resources/bin",
  process.platform === "win32" ? "boilerplate.exe" : "boilerplate",
)

/** The cold render touches no WASM. */
const noWasm: WasmRuntimeShape = {
  renderTemplate: () => Effect.die("the cold render does not use WASM"),
  renderFiles: () => Effect.die("the cold render does not use WASM"),
  prepareBundle: () => Effect.die("the cold render does not use WASM"),
  renderFilesWithHandle: () => Effect.die("the cold render does not use WASM"),
  releaseBundle: () => Effect.void,
  isReady: Effect.succeed(false),
}

const renderer = wasmBoilerplate(BINARY).pipe(
  Layer.provide(
    Layer.mergeAll(NodeFileSystemLive, ChildProcessSpawnerLive, Layer.succeed(WasmRuntime, noWasm)),
  ),
)

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Each file under `folder`, by its path in it, with its text. */
const filesIn = (folder: string): Record<string, string> =>
  existsSync(folder)
    ? Object.fromEntries(
        readdirSync(folder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => {
            const file = path.join(entry.parentPath, entry.name)
            return [path.relative(folder, file), readFileSync(file, "utf8")]
          }),
      )
    : {}

interface Rendered {
  /** The temp folder that holds the template, the output folder and nothing else. */
  readonly root: string
  readonly out: string
  readonly result: Result.Result<void, RenderError>
}

/**
 * Renders a template of `files` (each by its path in the template's folder)
 * into an empty output folder, both in a temp folder of the test's own.
 */
async function render(
  files: Record<string, string>,
  variables: Record<string, unknown> = {},
): Promise<Rendered> {
  if (!existsSync(BINARY))
    throw new Error(`${BINARY} is missing: run \`just fetch-boilerplate\` before these tests.`)
  const root = mkdtempSync(path.join(os.tmpdir(), "boilerplate-cli-"))
  roots.push(root)
  const template = path.join(root, "template")
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(template, file)), { recursive: true })
    writeFileSync(path.join(template, file), text)
  }
  const out = path.join(root, "out")
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const r = yield* BoilerplateRenderer
        yield* r.renderTemplate(template, out, variables)
      }),
    ).pipe(Effect.provide(renderer)),
  )
  return { root, out, result }
}

describe("the cold render, against the vendored boilerplate CLI", () => {
  it("renders a template's files with the values it is given", async () => {
    const { out, result } = await render(
      { "boilerplate.yml": "variables:\n  - name: Name\n", "hello.txt": "Hello, {{ .Name }}!\n" },
      { Name: "world" },
    )
    expect(Result.isSuccess(result)).toBe(true)
    expect(filesIn(out)).toEqual({ "hello.txt": "Hello, world!\n" })
  })

  // Audit 2026-11-19, finding "Generate runs the template's hooks": the cold
  // path passed --no-shell but not --no-hooks, so a `hooks:` command ran.
  it("never runs a template's hooks, before or after", async () => {
    const config = [
      "variables: []",
      "hooks:",
      "  before:",
      "    - command: touch",
      '      args: ["{{ outputFolder }}/../before-hook"]',
      "  after:",
      "    - command: touch",
      '      args: ["{{ outputFolder }}/after-hook"]',
    ].join("\n")
    const { root, out, result } = await render({ "boilerplate.yml": config, "a.txt": "a\n" })
    expect(Result.isSuccess(result)).toBe(true)
    expect(filesIn(out)).toEqual({ "a.txt": "a\n" })
    expect(readdirSync(root).sort()).toEqual(["out", "template"])
  })
})
