/**
 * BoilerplateRenderer implementation.
 *
 * Two concerns live here:
 *
 *  - `renderFile` / `renderFileStrict`: in-process Go text/template rendering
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
 * back as `WasmError(kind="internal")`. The two single-string renders differ
 * only in how they treat that:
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
 */
import path from "node:path"
import { Effect, Layer } from "effect"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { BoilerplateRendererShape } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { drainOutput, ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import type { SpawnedProcess } from "@runbooks/core/services/ProcessSpawner"
import { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import { RenderError } from "@runbooks/core/errors"
import { checkDependencies } from "./boilerplateDependencies.ts"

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
 * or `include` any file (audit 2026-11-19).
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
 * Run the vendored boilerplate CLI with `args` and collect its output.
 *
 * Streams stdout/stderr into buffers so that, on non-zero exit, the `stderr`
 * text can be surfaced through the resulting `RenderError` (makes
 * configuration mistakes in templates readable in the UI rather than a bare
 * "exit code 1"). `label` names the command in that error and in the timing
 * log.
 *
 * Every boilerplate subprocess goes through here: the cold render below and
 * the bundle build in NodeBundleProducer. `binary` is the vendored CLI, which
 * the entry point names (`wasmBoilerplate`): there is no fallback to a
 * `boilerplate` on PATH, which could be any version, and the CLI must match
 * the vendored WASM build or render output silently diverges.
 */
export function runBoilerplateCli(
  binary: string,
  args: string[],
  label: string,
): Effect.Effect<{ stdout: string[]; stderr: string[] }, RenderError, ProcessSpawner> {
  return Effect.gen(function* () {
    const spawner = yield* ProcessSpawner

    // Wait for the subprocess to finish and map its exit code.
    const awaitExit = (proc: SpawnedProcess, dSpawn: number) =>
      Effect.gen(function* () {
        const tExec = Date.now()
        // Drain output: stdout is the data asked for, stderr the error
        // detail a failure quotes, as much of it as a failure keeps.
        const { stdout, stderr } = yield* drainOutput(proc.output)

        const code = yield* proc.exitCode
        const dExec = Date.now() - tExec
        console.log("[boilerplate subprocess] timing(ms)", {
          command: label,
          binary,
          spawn: dSpawn,
          exec: dExec,
          exitCode: code,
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
    const tSpawn = Date.now()
    return yield* spawner.spawn(binary, args).pipe(
      Effect.mapError(
        (err) =>
          new RenderError({
            message: `Failed to spawn vendored boilerplate binary "${binary}". The bundled copy is missing or not executable; run \`just fetch-boilerplate\`.`,
            cause: err,
          }),
      ),
      Effect.flatMap((proc) => awaitExit(proc, Date.now() - tSpawn)),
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
 * them (audit 2026-11-19, "Generate runs the template's hooks").
 *
 * `--no-shell` turns the `shell` template helper off: it returns
 * `replace-me` instead of running its command, as it already does in the
 * WASM renders. The CLI renders every var-file value and map key as a
 * template, block outputs included, and `--non-interactive` runs a `shell`
 * call without asking. Without the flag, a value a script published, such as
 * a PR title, could run a command here.
 */
function runBoilerplate(
  binary: string,
  templateDir: string,
  outputDir: string,
  varFilePath: string,
) {
  return runBoilerplateCli(
    binary,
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
 * `renderFile` and `renderFileStrict` route through the WASM
 * `boilerplateRenderTemplate` export so inline previews and Command/Check
 * scripts share the same template engine (and helper-function surface) as the
 * bundle-backed renders. See the file header for the lenient/strict split.
 *
 * `renderTemplate` shells out to the real `boilerplate` binary for full
 * feature parity (dependencies, skip_files, partials, etc), hooks aside. `binary` is the
 * vendored copy (`just fetch-boilerplate`, resources/bin), which each entry
 * point names.
 */
export const wasmBoilerplate = (binary: string) =>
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

        renderTemplate: (
          templateDir: string,
          outputDir: string,
          variables: Record<string, unknown>,
        ) =>
          Effect.gen(function* () {
            const tStart = Date.now()
            // Before anything is written: every dependency writes inside the output folder.
            yield* checkDependencies(fs, templateDir, outputDir, variables)
            // Ensure output root exists so boilerplate doesn't trip on it.
            const tMkdir = Date.now()
            yield* fs.mkdir(outputDir, { recursive: true }).pipe(
              Effect.mapError(
                (err) =>
                  new RenderError({
                    message: `Failed to create output directory: ${outputDir}`,
                    cause: err,
                  }),
              ),
            )
            const dMkdir = Date.now() - tMkdir

            const tVarFile = Date.now()
            const { varFilePath, varFileDir } = yield* writeVarFile(variables)
            const dVarFile = Date.now() - tVarFile

            const tSub = Date.now()
            yield* runBoilerplate(binary, templateDir, outputDir, varFilePath).pipe(
              // Best-effort cleanup — never let a cleanup failure mask a render error.
              Effect.ensuring(
                fs.rm(varFileDir, { recursive: true, force: true }).pipe(Effect.ignore),
              ),
            )
            const dSub = Date.now() - tSub
            console.log("[boilerplate renderTemplate] timing(ms)", {
              templateDir,
              outputDir,
              mkdirOutput: dMkdir,
              varFile: dVarFile,
              subprocess: dSub,
              total: Date.now() - tStart,
            })
          }).pipe(
            Effect.provideService(FileSystem, fs),
            Effect.provideService(ProcessSpawner, spawner),
          ),
      }

      return impl
    }),
  )
