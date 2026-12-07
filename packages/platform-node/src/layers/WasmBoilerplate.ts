/**
 * BoilerplateRenderer implementation.
 *
 * Two concerns live here:
 *
 *  - `renderFile` / `renderFileStrict` / `renderPreview`: in-process Go text/template rendering
 *    via the boilerplate WASM runtime's `boilerplateRenderTemplate` export.
 *    The WASM bridge is already warm in the main process, so each call is a
 *    cheap JS→Go bounce with no subprocess startup.
 *
 *  - `renderTemplate`: shells out to the `boilerplate` CLI. This covers the
 *    full boilerplate feature surface (dependencies, skip_files, hooks,
 *    partials, every built-in function except `shell`) for the cold-render
 *    path.
 *
 * The WASM render hard-codes `OnMissingKey=ExitWithError`, and every
 * template-level failure (missing key, parse error, unknown function) comes
 * back as `WasmError(kind="internal")`. The single-string renders differ
 * in how they treat that:
 *
 *  - `renderFile` is lenient. It surfaces a single-line
 *    `[template error: ...]` marker as the rendered output, so a typo in a
 *    `<TemplateInline>` / View Source / instruction-mode preview shows the
 *    error rather than blanking the whole preview. Structural / load
 *    failures still propagate.
 *
 *  - `renderFileStrict` fails with `RenderError` on every failure. Command /
 *    Check execution uses it, so a broken template fails the block with the
 *    real error instead of the marker text being run as the script.
 *
 *  - `renderPreview` is `renderFileStrict` within a preview's bounds: the
 *    runtime stops it past its time limit, and gives back only as much of
 *    the text as the preview shows, with the whole length.
 */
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

// ---------------------------------------------------------------------------
// Subprocess-backed renderTemplate
// ---------------------------------------------------------------------------

/**
 * Write the rendered variables for `--var-file`.
 *
 * Written as JSON, which is valid YAML: every string is quoted, so boilerplate
 * (whose YAML parser follows YAML 1.1) reads each value back with the type it
 * had. Plain YAML leaves a string like `2026-11-01T00:00:00Z`, `yes` or `0123`
 * unquoted, and boilerplate then reads a timestamp, a bool or an octal number,
 * and rejects it for a string variable. The file is written to a unique path
 * under `os.tmpdir()` and is the caller's responsibility to rm.
 */
/**
 * The `--var-file` text for `variables`: JSON, so every string stays a
 * string, and each text in it literal (`literal`).
 */
export function varFileContent(variables: Record<string, unknown> | undefined): string {
  return `${JSON.stringify(literal(variables ?? {}), null, 2)}\n`
}

/**
 * `text` as the CLI reads it back unchanged. The CLI renders every var-file
 * value and map key as a template, and has no flag to stop it, so each `{{`
 * becomes `{{ "{{" }}`, an action that renders as `{{`. A value is data,
 * never a template: a value a script published could otherwise call `env`
 * or `include` any file.
 */
const literalText = (text: string): string => text.replaceAll("{{", '{{ "{{" }}')

/** `value` with each text in it, a map's keys too, at any depth, literal. */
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

/**
 * The vendored boilerplate CLI, as the entry point that names it gives it.
 * There is no fallback to a `boilerplate` on PATH, which could be any
 * version: the CLI must match the vendored WASM build or render output
 * silently diverges.
 */
export interface BoilerplateCli {
  readonly path: string
  /**
   * What the person can do when there is none at `path`, or it can't run,
   * a sentence. Only the entry point knows: a dev run fetches it into the
   * repository, an installed Runbooks has it beside it.
   */
  readonly whenMissing: string
}

/**
 * How much the CLI may print on standard output before Runbooks stops it:
 * 65,536 characters and 1,000 lines. It prints nothing when a render
 * succeeds, and nothing reads its stdout: 0 characters in each of the 30
 * renders `runbooks test testdata/...` makes.
 */
const CLI_STDOUT_BOUNDS: OutputBounds = { chars: 65_536, lines: 1_000 }

/** What to do about a render stopped for its memory: the CLI holds one file whole. */
const LESS_MEMORY =
  "Make the template render less, or split its largest file into several: the CLI holds a file whole while it renders it."

/** A memory limit as a message names it: `1 GiB`, or `512 MiB`. */
const memoryText = (bytes: number): string =>
  bytes % 1024 ** 3 === 0 ? `${bytes / 1024 ** 3} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`

/**
 * Run the vendored boilerplate CLI with `args` and collect its output.
 *
 * Streams stdout/stderr into buffers so that, on non-zero exit, the `stderr`
 * text can be surfaced through the resulting `RenderError` (makes
 * configuration mistakes in templates readable in the UI rather than a bare
 * "exit code 1"). `label` names the command in that error. Nothing goes to
 * stdout, which `runbooks mcp` speaks JSON-RPC on.
 *
 * The CLI holds at most `LIMITS.maxRenderMemoryBytes` of memory: the spawner
 * stops it past that, and the render fails saying so. A template that
 * repeats its text takes the CLI to 3.7 GB before its folder is measured or
 * its time is up.
 *
 * Every boilerplate subprocess goes through here, with the CLI the entry
 * point names.
 */
function runBoilerplateCli(
  cli: BoilerplateCli,
  args: string[],
  label: string,
): Effect.Effect<{ stdout: string[]; stderr: string[] }, RenderError, ProcessSpawner> {
  return Effect.gen(function* () {
    const spawner = yield* ProcessSpawner

    // Wait for the subprocess to finish and map its exit code.
    const awaitExit = (proc: SpawnedProcess) =>
      Effect.gen(function* () {
        // Drain output: stdout, within CLI_STDOUT_BOUNDS, and stderr, the
        // error detail a failure quotes, as much of it as a failure keeps.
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

    // An interrupted render (a newer one superseded it, or the bundle
    // producer dropped a build) closes the scope, which kills the
    // subprocess, so a stale boilerplate run stops using CPU and network.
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

/**
 * Shell out to the boilerplate CLI to render a template tree.
 *
 * `--no-hooks` keeps the template's `hooks:` from running: a render writes
 * files and runs nothing. With `--non-interactive`, the CLI runs every
 * `before` and `after` hook without asking, and `--no-shell` does not stop
 * them.
 *
 * `--no-shell` turns the `shell` template helper off: it returns
 * `replace-me` instead of running its command, as it already does in the
 * WASM renders. The CLI renders every var-file value and map key as a
 * template, block outputs included, and `--non-interactive` runs a `shell`
 * call without asking. Without the flag, a value a script published, such as
 * a PR title, could run a command here.
 */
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

// ---------------------------------------------------------------------------
// Service implementation
// ---------------------------------------------------------------------------

/**
 * `renderFile`, `renderFileStrict` and `renderPreview` route through the WASM
 * `boilerplateRenderTemplate` export so inline previews and Command/Check
 * scripts share the same template engine (and helper-function surface) as the
 * bundle-backed renders. See the file header for the lenient/strict split.
 *
 * `renderTemplate` shells out to the real `boilerplate` binary for full
 * feature parity (dependencies, skip_files, partials, etc), hooks aside. `cli` is the
 * vendored copy (`just fetch-boilerplate`, resources/bin), which each entry
 * point names.
 */
export const wasmBoilerplate = (cli: BoilerplateCli) =>
  Layer.effect(
    BoilerplateRenderer,
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const spawner = yield* ProcessSpawner
      const wasm = yield* WasmRuntime

      const impl: BoilerplateRendererShape = {
        renderFile: (templateContent: string, variables: Record<string, unknown>) =>
          wasm.renderTemplate(templateContent, JSON.stringify(variables ?? {})).pipe(
            // The WASM build hard-codes `OnMissingKey=ExitWithError`. Surface
            // missing-key / parse-time failures inline rather than blanking
            // the whole preview — matches the permissive UX the hand-rolled
            // engine used to provide for previews. Never use this for
            // content that runs: see renderFileStrict.
            Effect.catchTag("WasmError", (err) =>
              err.kind === "internal"
                ? Effect.succeed(`[template error: ${err.message}]`)
                : Effect.fail(new RenderError({ message: err.message, cause: err })),
            ),
          ),

        renderFileStrict: (templateContent: string, variables: Record<string, unknown>) =>
          wasm.renderTemplate(templateContent, JSON.stringify(variables ?? {})).pipe(
            // No inline fallback: the caller executes the result, so a
            // template error must fail rather than become the script text.
            Effect.mapError((err) => new RenderError({ message: err.message, cause: err })),
          ),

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
            // Before anything is written: everything the CLI writes stays inside the output folder.
            yield* checkWrites(fs, templateDir, outputDir, variables, readRoot)
            // Ensure output root exists so boilerplate doesn't trip on it.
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
              // Best-effort cleanup — never let a cleanup failure mask a render error.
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
