import { describe, it, expect, spyOn } from "bun:test"
import { Deferred, Effect, Result, Fiber, Layer, Option } from "effect"
import { FileWriteError, RenderError, WasmError } from "@runbooks/core/errors"
import { LIMITS } from "@runbooks/core/protocol"
import {
  BoilerplateRenderer,
  type BoilerplateRendererShape,
} from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import { WasmRuntime, type WasmRuntimeShape } from "@runbooks/core/services/WasmRuntime"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { ERROR_TEXT_BOUNDS, type OutputLine } from "@runbooks/core/services/ProcessSpawner"
import { makeControlledSpawner, makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { varFileContent, wasmBoilerplate } from "./WasmBoilerplate.ts"

const BINARY = "/app/resources/bin/boilerplate"
const CLI = { path: BINARY, whenMissing: "Reinstall the test app." }

async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
  }
}

describe("wasmBoilerplate's renderTemplate", () => {
  function makeRenderer(files: Record<string, string> = {}, opts: { deferSpawn?: boolean } = {}) {
    const spawner = makeControlledSpawner(opts)
    const layer = Layer.provide(
      wasmBoilerplate(CLI),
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

    const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", { Name: "a" }))
    await until(() => spawner.processes.length === 1)
    const interrupted = Effect.runPromise(Fiber.interrupt(render))
    spawner.processes[0]!.completeSpawn()
    await interrupted

    expect(spawner.processes[0]!.killed()).toBe(true)
  })

  describe("the folder that holds the variables' values", () => {
    const NAME = "boilerplate-vars-"

    const rendererOver = async (over: (files: FileSystemShape) => Partial<FileSystemShape>) => {
      const files = await Effect.runPromise(Effect.provide(FileSystem, makeTestFileSystem()))
      const made: string[] = []
      const recording = FileSystem.of({
        ...files,
        mkdtemp: (prefix) =>
          Effect.tap(files.mkdtemp(prefix), (folder) => Effect.sync(() => made.push(folder))),
      })
      const layer = Layer.provide(
        wasmBoilerplate(CLI),
        Layer.mergeAll(
          Layer.succeed(FileSystem, { ...recording, ...over(recording) }),
          makeControlledSpawner().layer,
          Layer.succeed(WasmRuntime, {} as WasmRuntimeShape),
        ),
      )
      const renderer = await Effect.runPromise(Effect.provide(BoilerplateRenderer, layer))
      const left = () => Effect.runPromise(Effect.filter(made, (folder) => files.exists(folder)))
      return { made, renderer, left }
    }

    it("goes when the render is stopped before the folder's own making has ended", async () => {
      const slow = Deferred.makeUnsafe<void>()
      const { made, renderer, left } = await rendererOver(({ mkdtemp }) => ({
        mkdtemp: (prefix) => Effect.tap(mkdtemp(prefix), () => Deferred.await(slow)),
      }))
      const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", { Name: "a" }))
      await until(() => made.length === 1)
      const stopped = Effect.runPromise(Fiber.interrupt(render))
      Effect.runSync(Deferred.succeed(slow, undefined))
      await stopped
      expect(made).toEqual([expect.stringContaining(NAME)])
      expect(await left()).toEqual([])
    })

    it("holds the values in a file only its owner can read", async () => {
      const modes: Option.Option<number>[] = []
      const { renderer } = await rendererOver(({ writeFile, stat }) => ({
        writeFile: (path, content, options) =>
          writeFile(path, content, options).pipe(
            Effect.andThen(Effect.orDie(stat(path))),
            Effect.andThen(({ mode }) => Effect.sync(() => void modes.push(mode))),
          ),
      }))
      const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", { Name: "a" }))
      await until(() => modes.length === 1)
      await Effect.runPromise(Fiber.interrupt(render))
      expect(modes).toEqual([Option.some(0o600)])
    })

    it("goes when the values can't be written", async () => {
      const { made, renderer, left } = await rendererOver(() => ({
        writeFile: (path) => Effect.fail(new FileWriteError({ path, cause: "the disk is full" })),
      }))
      const render = await Effect.runPromise(
        Effect.result(renderer.renderTemplate("/tpl", "/out", { Name: "a" })),
      )
      expect(Result.isFailure(render)).toBe(true)
      expect(made).toEqual([expect.stringContaining(NAME)])
      expect(await left()).toEqual([])
    })
  })

  it("spawns the vendored CLI the entry point names, never a boilerplate on PATH", async () => {
    const { spawner, renderer } = makeRenderer()
    const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", {}))
    await until(() => spawner.processes.length === 1)
    expect(spawner.processes[0]!.command).toBe(BINARY)
    await Effect.runPromise(Fiber.interrupt(render))
  })

  it("turns the CLI's shell helper off", async () => {
    const { spawner, renderer } = makeRenderer()
    const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", {}))
    await until(() => spawner.processes.length === 1)
    expect(spawner.processes[0]!.args).toContain("--no-shell")
    await Effect.runPromise(Fiber.interrupt(render))
  })

  it("fails naming the CLI's path, and saying what the entry point says to do, when it can't run it", async () => {
    const layer = Layer.provide(
      wasmBoilerplate(CLI),
      Layer.mergeAll(
        makeTestFileSystem(),
        makeTestSpawner(),
        Layer.succeed(WasmRuntime, {} as WasmRuntimeShape),
      ),
    )
    const result = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(BoilerplateRenderer, (r) => r.renderTemplate("/tpl", "/out", {})),
      ).pipe(Effect.provide(layer)),
    )
    const message = Result.isFailure(result) ? result.failure.message : "rendered"
    expect(message).toContain(`"${BINARY}"`)
    expect(message).toContain("Reinstall the test app.")
    expect(message).not.toContain("just fetch-boilerplate")
  })

  // A template that repeats its text takes the CLI to 3.7 GB in under a second.
  it("gives the CLI the memory limit of a render", async () => {
    const { spawner, renderer } = makeRenderer()
    const render = Effect.runFork(renderer.renderTemplate("/tpl", "/out", {}))
    await until(() => spawner.processes.length === 1)
    expect(spawner.processes[0]!.options?.maxMemoryBytes).toBe(LIMITS.maxRenderMemoryBytes)
    await Effect.runPromise(Fiber.interrupt(render))
  })

  it("fails saying the CLI used more memory than a render may, not with the exit code the stop gives it", async () => {
    const { spawner, renderer } = makeRenderer()

    const render = Effect.runPromise(Effect.result(renderer.renderTemplate("/tpl", "/out", {})))
    await until(() => spawner.processes.length === 1)
    spawner.processes[0]!.finish(137, [{ line: "a line of stderr", source: "stderr" }], true)

    const result = await render
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.message).toBe(
        "boilerplate used more than 1 GiB of memory, so Runbooks stopped it. Make the template render less, or split its largest file into several: the CLI holds a file whole while it renders it.",
      )
    }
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

  it("stops a CLI that prints more than 65,536 characters on standard output, and fails the render saying so", async () => {
    const { spawner, renderer } = makeRenderer()

    const render = Effect.runPromise(Effect.result(renderer.renderTemplate("/tpl", "/out", {})))
    await until(() => spawner.processes.length === 1)
    spawner.processes[0]!.finish(0, [{ line: "x".repeat(65_537), source: "stdout" }])

    const result = await render
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(RenderError)
      expect(result.failure.message).toBe(
        "Runbooks stopped boilerplate: it printed more than 65,536 characters.",
      )
    }
  })

  it("stops a CLI that prints more than 1,000 lines on standard output, and takes one that prints 1,000", async () => {
    const rendering = async (count: number) => {
      const { spawner, renderer } = makeRenderer()
      const render = Effect.runPromise(Effect.result(renderer.renderTemplate("/tpl", "/out", {})))
      await until(() => spawner.processes.length === 1)
      spawner.processes[0]!.finish(
        0,
        Array.from({ length: count }, (): OutputLine => ({ line: "", source: "stdout" })),
      )
      return render
    }
    expect(Result.isSuccess(await rendering(1_000))).toBe(true)
    const stopped = await rendering(1_001)
    expect(Result.isFailure(stopped)).toBe(true)
    if (Result.isFailure(stopped))
      expect(stopped.failure.message).toBe(
        "Runbooks stopped boilerplate: it printed more than 1,000 lines.",
      )
  })

  it("takes a CLI that prints 65,536 characters, as a render that succeeds", async () => {
    const { spawner, renderer } = makeRenderer()

    const render = Effect.runPromise(Effect.result(renderer.renderTemplate("/tpl", "/out", {})))
    await until(() => spawner.processes.length === 1)
    spawner.processes[0]!.finish(0, [{ line: "x".repeat(65_535), source: "stdout" }])

    expect(Result.isSuccess(await render)).toBe(true)
  })

  it("writes nothing to stdout, a value least of all: the MCP server's transport is stdout", async () => {
    const files: Record<string, string> = {}
    const { spawner, renderer } = makeRenderer(files)
    const log = spyOn(console, "log")
    try {
      const render = Effect.runPromise(
        renderer.renderTemplate("/tpl", "/out", { DbPassword: "hunter2-s3cret" }),
      )
      await until(() => spawner.processes.length === 1)

      const args = spawner.processes[0]!.args
      const varFile = args[args.indexOf("--var-file") + 1]
      expect(varFile).toBeDefined()
      expect(files[varFile!]).toContain("hunter2-s3cret")

      spawner.processes[0]!.finish(0)
      await render

      expect(JSON.stringify(log.mock.calls)).not.toContain("hunter2-s3cret")
      expect(log.mock.calls).toEqual([])
    } finally {
      log.mockRestore()
    }
  })
})

describe("wasmBoilerplate's single-string renders", () => {
  function rendererOver(renderTemplate: WasmRuntimeShape["renderTemplate"]) {
    const notImplemented = (name: string) =>
      Effect.die(`fake WasmRuntime: ${name} not implemented in WasmBoilerplate.test`)
    const wasm: WasmRuntimeShape = {
      renderTemplate,
      renderPreview: () => notImplemented("renderPreview") as never,
    }
    return Layer.provide(
      wasmBoilerplate(CLI),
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

  it("renderFileStrict fails with RenderError when the WASM runtime cannot load", async () => {
    const layer = rendererOver(() =>
      Effect.fail(
        new WasmError({ message: "Runbooks could not load the boilerplate WASM", kind: "load" }),
      ),
    )
    const result = await run(layer, (r) => r.renderFileStrict("{{ .inputs.X }}", {}))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(RenderError)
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

// boilerplate reads --var-file as YAML 1.1: an unquoted ISO date is a timestamp, `yes` a bool, `0123` octal.
describe("varFileContent", () => {
  it("quotes every string, so a YAML 1.1 reader keeps each value's type", async () => {
    const YAML = await import("yaml")
    const variables = {
      BudgetStartDate: "2026-11-01T00:00:00Z",
      Answer: "yes",
      Code: "0123",
      AccountId: "111222333444",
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

describe("wasmBoilerplate's renderPreview", () => {
  it("fails a preview that took too long with the time it was given, when the runtime doesn't say", async () => {
    const wasm: WasmRuntimeShape = {
      renderTemplate: () => Effect.succeed(""),
      renderPreview: () => Effect.fail(new WasmError({ message: "stopped", kind: "tookTooLong" })),
    }
    const layer = Layer.provide(
      wasmBoilerplate(CLI),
      Layer.mergeAll(
        makeTestFileSystem({}),
        makeControlledSpawner().layer,
        Layer.succeed(WasmRuntime, wasm),
      ),
    )
    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const renderer = yield* BoilerplateRenderer
        return yield* renderer.renderPreview("{{ .a }}", {}, { timeLimitMillis: 400, maxChars: 10 })
      }).pipe(Effect.flip, Effect.provide(layer)),
    )
    expect(failure).toMatchObject({ tookTooLong: true, millis: 400 })
  })
})
