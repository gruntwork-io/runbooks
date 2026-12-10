import path from "node:path"
import { Effect, Layer } from "effect"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { BoilerplateRendererShape } from "@runbooks/core/services/BoilerplateRenderer"
import { LIMITS } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { drainOutput, ProcessSpawner, stdoutWithin } from "@runbooks/core/services/ProcessSpawner"
import type { OutputBounds, SpawnedProcess } from "@runbooks/core/services/ProcessSpawner"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import { RenderError } from "@runbooks/core/errors"
import { checkWrites } from "./boilerplateWrites.ts"

/** JSON quotes every string, so boilerplate's YAML 1.1 parser keeps yes, 0123 or a date as text. */
export function varFileContent(variables: Record<string, unknown> | undefined): string {
  return `${JSON.stringify(literal(variables ?? {}), null, 2)}\n`
}

const literalText = (text: string): string => text.replaceAll("{{", '{{ "{{" }}')

function literal(value: unknown): unknown {
  if (typeof value === "string") return literalText(value)
  if (Array.isArray(value)) return value.map(literal)
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [literalText(key), literal(item)]),
    )
  return value
}

function writeVarFile(variables: Record<string, unknown>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem
    const yamlText = varFileContent(variables)
    const tmpDir = yield* fs.mkdtemp("boilerplate-vars-").pipe(
      Effect.mapError(
        (err) =>
          new RenderError({
            message: "Failed to create temp directory for variables file",
            cause: err,
          }),
      ),
    )
    const varFilePath = path.join(tmpDir, "vars.yml")
    yield* fs.writeFile(varFilePath, yamlText).pipe(
      Effect.mapError(
        (err) =>
          new RenderError({
            message: `Failed to write variables file: ${varFilePath}`,
            cause: err,
          }),
      ),
    )
    return { varFilePath, varFileDir: tmpDir }
  })
}

export interface BoilerplateCli {
  readonly path: string
  readonly whenMissing: string
}

const CLI_STDOUT_BOUNDS: OutputBounds = { chars: 65_536, lines: 1_000 }

const LESS_MEMORY =
  "Make the template render less, or split its largest file into several: the CLI holds a file whole while it renders it."

const memoryText = (bytes: number): string =>
  bytes % 1024 ** 3 === 0 ? `${bytes / 1024 ** 3} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`

/** Nothing goes to stdout, which runbooks mcp speaks JSON-RPC on. */
function runBoilerplateCli(
  cli: BoilerplateCli,
  args: string[],
  label: string,
): Effect.Effect<{ stdout: string[]; stderr: string[] }, RenderError, ProcessSpawner> {
  return Effect.gen(function* () {
    const spawner = yield* ProcessSpawner

    const awaitExit = (proc: SpawnedProcess) =>
      Effect.gen(function* () {
        const { stdout, stderr } = yield* drainOutput(
          stdoutWithin(proc.output, CLI_STDOUT_BOUNDS),
        ).pipe(
          Effect.catchTag("OutputTooLarge", (error) =>
            Effect.fail(
              new RenderError({
                message: `Runbooks stopped ${label}: ${error.message}.`,
                cause: error,
              }),
            ),
          ),
        )

        const code = yield* proc.exitCode
        if (yield* proc.overMemoryLimit)
          return yield* new RenderError({
            message: `${label} used more than ${memoryText(LIMITS.maxRenderMemoryBytes)} of memory, so Runbooks stopped it. ${LESS_MEMORY}`,
          })
        if (code !== 0) {
          const stderrText = stderr.join("\n").trim()
          return yield* new RenderError({
            message:
              stderrText.length > 0
                ? `${label} exited with code ${code}: ${stderrText}`
                : `${label} exited with code ${code}`,
          })
        }
        return { stdout, stderr }
      })

    return yield* spawner
      .spawn(cli.path, args, { maxMemoryBytes: LIMITS.maxRenderMemoryBytes })
      .pipe(
        Effect.mapError(
          (err) =>
            new RenderError({
              message: `Runbooks could not run the boilerplate CLI at "${cli.path}": it is missing or not executable. ${cli.whenMissing}`,
              cause: err,
            }),
        ),
        Effect.flatMap((proc) => awaitExit(proc)),
        Effect.scoped,
      )
  })
}

function runBoilerplate(
  cli: BoilerplateCli,
  templateDir: string,
  outputDir: string,
  varFilePath: string,
) {
  return runBoilerplateCli(
    cli,
    [
      "--template-url",
      templateDir,
      "--output-folder",
      outputDir,
      "--var-file",
      varFilePath,
      "--non-interactive",
      "--disable-dependency-prompt",
      "--no-hooks",
      "--no-shell",
    ],
    "boilerplate",
  )
}

export const wasmBoilerplate = (cli: BoilerplateCli) =>
  Layer.effect(
    BoilerplateRenderer,
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const spawner = yield* ProcessSpawner
      const wasm = yield* WasmRuntime

      const impl: BoilerplateRendererShape = {
        renderFile: (templateContent: string, variables: Record<string, unknown>) =>
          wasm
            .renderTemplate(templateContent, JSON.stringify(variables ?? {}))
            .pipe(
              Effect.catchTag("WasmError", (err) =>
                err.kind === "internal"
                  ? Effect.succeed(`[template error: ${err.message}]`)
                  : Effect.fail(new RenderError({ message: err.message, cause: err })),
              ),
            ),

        renderFileStrict: (templateContent: string, variables: Record<string, unknown>) =>
          wasm
            .renderTemplate(templateContent, JSON.stringify(variables ?? {}))
            .pipe(Effect.mapError((err) => new RenderError({ message: err.message, cause: err }))),

        renderPreview: (templateContent, variables, bounds) =>
          wasm.renderPreview(templateContent, JSON.stringify(variables ?? {}), bounds).pipe(
            Effect.mapError(
              (err) =>
                new RenderError({
                  message: err.message,
                  cause: err,
                  ...(err.kind === "tookTooLong" ? { tookTooLong: true as const } : {}),
                  ...(err.millis === undefined ? {} : { millis: err.millis }),
                }),
            ),
          ),

        renderTemplate: (
          templateDir: string,
          outputDir: string,
          variables: Record<string, unknown>,
          readRoot?: string,
        ) =>
          Effect.gen(function* () {
            yield* checkWrites(fs, templateDir, outputDir, variables, readRoot)
            yield* fs.mkdir(outputDir, { recursive: true }).pipe(
              Effect.mapError(
                (err) =>
                  new RenderError({
                    message: `Failed to create output directory: ${outputDir}`,
                    cause: err,
                  }),
              ),
            )
            const { varFilePath, varFileDir } = yield* writeVarFile(variables)
            yield* runBoilerplate(cli, templateDir, outputDir, varFilePath).pipe(
              Effect.ensuring(
                fs.rm(varFileDir, { recursive: true, force: true }).pipe(Effect.ignore),
              ),
            )
          }).pipe(
            Effect.provideService(FileSystem, fs),
            Effect.provideService(ProcessSpawner, spawner),
          ),
      }

      return impl
    }),
  )
