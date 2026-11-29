import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import { Effect, Result, Fiber, Layer } from "effect"
import { RenderError, WasmError } from "@runbooks/core/errors"
import {
  BoilerplateRenderer,
  type BoilerplateRendererShape,
} from "@runbooks/core/services/BoilerplateRenderer"
import { WasmRuntime, type WasmRuntimeShape } from "@runbooks/core/services/WasmRuntime"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { ERROR_TEXT_BOUNDS, type OutputLine } from "@runbooks/core/services/ProcessSpawner"
import { makeControlledSpawner, makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { resolveBoilerplateBinary, varFileContent, WasmBoilerplateLive } from "./WasmBoilerplate.ts"

// The main process always points BOILERPLATE_BIN at the vendored copy before
// any render. An unset var is a wiring bug and must fail — never fall back to
// a `boilerplate` on PATH, which could be any version.
describe("resolveBoilerplateBinary", () => {
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env.BOILERPLATE_BIN
  })

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.BOILERPLATE_BIN
    } else {
      process.env.BOILERPLATE_BIN = saved
    }
  })

  it("returns BOILERPLATE_BIN when set", async () => {
    process.env.BOILERPLATE_BIN = "/app/resources/bin/boilerplate"
    const bin = await Effect.runPromise(resolveBoilerplateBinary())
    expect(bin).toBe("/app/resources/bin/boilerplate")
  })

  it("fails with RenderError instead of falling back to PATH when unset", async () => {
    delete process.env.BOILERPLATE_BIN
    const result = await Effect.runPromise(Effect.result(resolveBoilerplateBinary()))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(RenderError)
      expect(result.failure.message).toContain("BOILERPLATE_BIN is not set")
    }
  })

  it("treats an empty BOILERPLATE_BIN as unset", async () => {
    process.env.BOILERPLATE_BIN = ""
    const result = await Effect.runPromise(Effect.result(resolveBoilerplateBinary()))
    expect(Result.isFailure(result)).toBe(true)
  })
})

async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
  }
}

// renderTemplate is the cold path: it writes a var file and shells out to
// the boilerplate CLI. WASM is never touched.
describe("WasmBoilerplateLive.renderTemplate", () => {
  let savedBin: string | undefined

  beforeEach(() => {
    savedBin = process.env.BOILERPLATE_BIN
    process.env.BOILERPLATE_BIN = "/app/resources/bin/boilerplate"
  })

  afterEach(() => {
    if (savedBin === undefined) {
      delete process.env.BOILERPLATE_BIN
    } else {
      process.env.BOILERPLATE_BIN = savedBin
    }
  })

  function makeRenderer(files: Record<string, string> = {}, opts: { deferSpawn?: boolean } = {}) {
    const spawner = makeControlledSpawner(opts)
    const layer = Layer.provide(
      WasmBoilerplateLive,
      Layer.mergeAll(
        makeTestFileSystem(files),
        spawner.layer,
        Layer.succeed(WasmRuntime, {} as WasmRuntimeShape),
      ),
    )
    const renderer = Effect.runSync(Effect.provide(BoilerplateRenderer, layer))
    return { spawner, renderer }
  }

  it("kills the boilerplate subprocess when a newer render supersedes it", async () => {
    const { spawner, renderer } = makeRenderer()

    const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", { Name: "a" }))
    await until(() => spawner.processes.length === 1)
    await Effect.runPromise(Fiber.interrupt(render))

    expect(spawner.processes[0]!.killed()).toBe(true)
  })

  it("kills the subprocess when the render is interrupted while the spawn is completing", async () => {
    const { spawner, renderer } = makeRenderer({}, { deferSpawn: true })

    // The child already exists, but `spawn` has not handed it back yet. The
    // interrupt must wait for it and then kill it, not abandon it.
    const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", { Name: "a" }))
    await until(() => spawner.processes.length === 1)
    const interrupted = Effect.runPromise(Fiber.interrupt(render))
    spawner.processes[0]!.completeSpawn()
    await interrupted

    expect(spawner.processes[0]!.killed()).toBe(true)
  })

  it("turns the CLI's shell helper off for a var file with a shell call in it", async () => {
    // The CLI renders every var-file value as a template, block outputs
    // included, and auto-confirms `shell` in --non-interactive mode. Only
    // --no-shell stops this published output from running `touch`.
    const files: Record<string, string> = {}
    const { spawner, renderer } = makeRenderer(files)
    const title = 'Fix typo {{ shell "touch" "/tmp/runbooks-pwned" }}'

    const render = Effect.runPromise(
      renderer.renderTemplate("/tpl", "/out", { outputs: { fetch_pr: { TITLE: title } } }),
    )
    await until(() => spawner.processes.length === 1)
    const args = spawner.processes[0]!.args
    const varFile = JSON.parse(files[args[args.indexOf("--var-file") + 1]!]!)
    expect(varFile.outputs.fetch_pr.TITLE).toBe(title)
    expect(args).toContain("--no-shell")

    spawner.processes[0]!.finish(0)
    await render
  })

  it("fails with the CLI's stderr when boilerplate exits non-zero", async () => {
    const { spawner, renderer } = makeRenderer()

    const render = Effect.runPromise(Effect.result(renderer.renderTemplate("/tpl", "/out", {})))
    await until(() => spawner.processes.length === 1)
    spawner.processes[0]!.finish(1, [{ line: "missing required variable Name", source: "stderr" }])

    const result = await render
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.message).toBe(
        "boilerplate exited with code 1: missing required variable Name",
      )
    }
  })

  it("quotes the first and last lines of a flood of stderr, and how many it left out", async () => {
    const { spawner, renderer } = makeRenderer()
    const { headLines, tailLines } = ERROR_TEXT_BOUNDS
    const lines = Array.from({ length: 400_000 }, (_, i): OutputLine => ({
      line: `template error ${i + 1}`,
      source: "stderr",
    }))

    const render = Effect.runPromise(Effect.result(renderer.renderTemplate("/tpl", "/out", {})))
    await until(() => spawner.processes.length === 1)
    spawner.processes[0]!.finish(1, lines)

    const result = await render
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      const kept = [
        ...lines.slice(0, headLines).map(({ line }) => line),
        `[${lines.length - headLines - tailLines} lines left out]`,
        ...lines.slice(-tailLines).map(({ line }) => line),
      ]
      expect(result.failure.message).toBe(`boilerplate exited with code 1: ${kept.join("\n")}`)
    }
  })

  it("never logs variable values", async () => {
    const files: Record<string, string> = {}
    const { spawner, renderer } = makeRenderer(files)
    const log = spyOn(console, "log")
    try {
      const render = Effect.runPromise(
        renderer.renderTemplate("/tpl", "/out", { DbPassword: "hunter2-s3cret" }),
      )
      await until(() => spawner.processes.length === 1)

      // The value really does reach the CLI through the var file...
      const args = spawner.processes[0]!.args
      const varFile = args[args.indexOf("--var-file") + 1]
      expect(varFile).toBeDefined()
      expect(files[varFile!]).toContain("hunter2-s3cret")

      spawner.processes[0]!.finish(0)
      await render

      // ...but never main-process stdout, where a sensitive input would leak.
      const logged = JSON.stringify(log.mock.calls)
      expect(logged).not.toContain("hunter2-s3cret")
    } finally {
      log.mockRestore()
    }
  })
})

// renderFile is the lenient preview render; renderFileStrict backs Command/
// Check execution and must never hand back a `[template error: ...]` marker
// as if it were the rendered script.
describe("WasmBoilerplateLive single-string renders", () => {
  function rendererOver(renderTemplate: WasmRuntimeShape["renderTemplate"]) {
    const notImplemented = (name: string) =>
      Effect.die(`fake WasmRuntime: ${name} not implemented in WasmBoilerplate.test`)
    const wasm: WasmRuntimeShape = {
      renderTemplate,
      renderFiles: () => notImplemented("renderFiles") as never,
      prepareBundle: () => notImplemented("prepareBundle") as never,
      renderFilesWithHandle: () => notImplemented("renderFilesWithHandle") as never,
      releaseBundle: () => Effect.void,
      isReady: Effect.succeed(true),
    }
    return Layer.provide(
      WasmBoilerplateLive,
      Layer.mergeAll(makeTestFileSystem(), makeTestSpawner(), Layer.succeed(WasmRuntime, wasm)),
    )
  }

  const templateError = new WasmError({
    message:
      'template: template:1:22: executing "template" at <.Names>: map has no entry for key "Names"',
    kind: "internal",
  })

  function run<A>(
    layer: Layer.Layer<BoilerplateRenderer>,
    f: (r: BoilerplateRendererShape) => Effect.Effect<A, RenderError>,
  ) {
    return Effect.runPromise(
      Effect.result(Effect.flatMap(BoilerplateRenderer, f)).pipe(Effect.provide(layer)),
    )
  }

  it("renderFileStrict fails with RenderError on a template error", async () => {
    const layer = rendererOver(() => Effect.fail(templateError))
    const result = await run(layer, (r) =>
      r.renderFileStrict("docker ps --format '{{.Names}}'", {}),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(RenderError)
      expect(result.failure.message).toBe(templateError.message)
      expect(result.failure.cause).toBe(templateError)
    }
  })

  it("renderFile still renders a template error as an inline marker for previews", async () => {
    const layer = rendererOver(() => Effect.fail(templateError))
    const result = await run(layer, (r) => r.renderFile("docker ps --format '{{.Names}}'", {}))
    expect(result).toEqual(Result.succeed(`[template error: ${templateError.message}]`))
  })

  it("both fail with RenderError when the WASM runtime cannot load", async () => {
    const layer = rendererOver(() =>
      Effect.fail(new WasmError({ message: "BOILERPLATE_WASM_DIR is not set", kind: "load" })),
    )
    for (const method of ["renderFile", "renderFileStrict"] as const) {
      const result = await run(layer, (r) => r[method]("{{ .inputs.X }}", {}))
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(RenderError)
    }
  })

  it("renderFileStrict passes the variables through as JSON unchanged", async () => {
    let seenVars = ""
    const layer = rendererOver((_template, varsJSON) => {
      seenVars = varsJSON
      return Effect.succeed("rendered")
    })
    const vars = { inputs: { A: "it's here" }, outputs: { b: { K: "v" } } }
    const result = await run(layer, (r) => r.renderFileStrict("X", vars))
    expect(result).toEqual(Result.succeed("rendered"))
    expect(JSON.parse(seenVars)).toEqual(vars)
  })
})

// boilerplate reads --var-file with a YAML 1.1 parser, which turns an unquoted
// ISO date into a timestamp, `yes` into a bool and `0123` into an octal number.
describe("varFileContent", () => {
  it("quotes every string, so a YAML 1.1 reader keeps each value's type", async () => {
    const YAML = await import("yaml")
    const variables = {
      BudgetStartDate: "2026-11-01T00:00:00Z",
      Answer: "yes",
      Code: "0123",
      AllowedLocations: ["eastus", "eastus2"],
      MonthlyBudgetAmount: 100,
      Enabled: true,
      Tags: { Team: "platform" },
    }
    const parsed = YAML.parse(varFileContent(variables), { version: "1.1" })
    expect(parsed).toEqual(variables)
  })

  it("writes an empty map for no variables", () => {
    expect(varFileContent(undefined)).toBe("{}\n")
  })
})
