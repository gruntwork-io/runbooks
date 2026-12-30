import { type Array as Arr, Effect, Option, Predicate, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  endWithExitCode,
  type Instruction,
  type RunbookFiles,
  RunbookPath,
  type RunbookTexts,
  type RunEnv,
  ONLY_MARKS_DONE,
  type ScriptSource,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
  type TaskReads,
} from "@runbooks/blocks-core/contract"
import { IDENTIFIER } from "../../document/envName.ts"
import { MAX_NAME_CHARS } from "../../document/nameLimit.ts"
import { LIMITS } from "../../limits.ts"
import { joinedPath } from "../boilerplate/formSpec.ts"
import type { SpawnError } from "../../errors/index.ts"
import { FileSystem, temporaryFolder } from "../../services/FileSystem.ts"
import { type CutLine, linesCut, ProcessSpawner } from "../../services/ProcessSpawner.ts"
import { shellQuote, unsafeShellWord } from "./blockEnv.ts"
import { LOG_CHANNELS, logChannelFiles, tagLogLine } from "./logChannels.ts"
import { isPwsh, LOGGING_FUNCTIONS, resolveScriptRunner, scriptExtension } from "./script.ts"

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000

export const scriptProps = {
  command: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The script itself. It runs under bash, unless its shebang names another interpreter. Write `command` or `path`, not both.",
    }),
  ),
  path: Schema.optionalKey(
    RunbookPath.annotate({
      description:
        "A script file, relative to the runbook's folder, such as `scripts/deploy.sh`. A path that leaves the folder, such as `../deploy.sh`, is a configuration error. Write `command` or `path`, not both.",
    }),
  ),
  outputs: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(
        Schema.isPattern(IDENTIFIER, {
          message: "an output's name is letters, digits and `_`, and does not start with a digit",
        }),
      ),
    ).annotate({
      description: `The names of the outputs the script writes to \`$RUNBOOK_OUTPUT\`, such as \`outputs={["account_id"]}\`. Runbooks keeps only these, and other blocks can read only these. A name is at most ${MAX_NAME_CHARS} letters, digits and \`_\`, and doesn't start with a digit.`,
    }),
  ),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description:
        "How long the script may run, in milliseconds, before it is stopped and the block fails. On macOS and Linux the processes it started are stopped with it, but for one in a process group of its own. A whole number greater than 0. Runbook tests ignore it: the test's `timeout` limits every script instead.",
      default: DEFAULT_TIMEOUT_MS,
    }),
  ),
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a block that gives a repository, such as a GitClone. The script starts in that repository, and `$REPO_FILES` holds its path. The block can't run until that block is done, and if that block is done but made no repository, the block fails without running its script.",
    }),
  ),
}

export interface ScriptProps {
  readonly command?: string
  readonly path?: RunbookPath
  readonly outputs?: ReadonlyArray<string>
  readonly timeoutMs?: number
  readonly repository?: BlockId
}

export const oneScript = Schema.makeFilter((p: ScriptProps) => {
  if (p.command !== undefined && p.path !== undefined)
    return { path: ["path"], issue: "set `command` or `path`, not both" }
  if (p.command === undefined && p.path === undefined)
    return {
      path: ["command"],
      issue: "set `command`, the script itself, or `path`, a script file in the runbook's folder",
    }
  return undefined
})

export const scriptLanguage = (script: string): string =>
  resolveScriptRunner(script, "").interpreter

export const scripts = {
  sources: (
    p: ScriptProps,
  ): Arr.NonEmptyReadonlyArray<ScriptSource<ScriptProps>> | typeof ONLY_MARKS_DONE =>
    p.command !== undefined
      ? [{ _tag: "Prop", prop: "command" }]
      : p.path !== undefined
        ? [{ _tag: "File", path: p.path }]
        : ONLY_MARKS_DONE,
  language: (_p: ScriptProps, script: string): string => scriptLanguage(script),
}

export const scriptTimeLimit = (p: ScriptProps): number => p.timeoutMs ?? DEFAULT_TIMEOUT_MS

export const declaredOutputs = (p: ScriptProps) =>
  Object.fromEntries((p.outputs ?? []).map((name) => [name, { sensitive: false }]))

const scriptOf = (p: ScriptProps, files: RunbookTexts): string | undefined =>
  p.command ?? (p.path === undefined ? undefined : files.get(p.path))

const revealed = (env: RunEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.value(value)]))

const toEvent = ({ line, source, cut }: CutLine): TaskEvent<string> => ({
  _tag: "Log",
  stream: source === "stdout" ? "stdout" : "stderr",
  line,
  cut,
})

const couldNot =
  (what: string) =>
  (error: { readonly _tag: string; readonly cause?: unknown; readonly reason?: string }) =>
    new TaskFailed({
      message: `Runbooks could not ${what}: ${error.reason ?? codeOf(error.cause) ?? error._tag}.`,
    })

const PWSH_MISSING =
  "Runbooks could not start pwsh: PowerShell 7 isn't installed, or isn't on PATH. Install it and try again: https://learn.microsoft.com/powershell/scripting/install/installing-powershell"

const couldNotStart = (interpreter: string) => (error: SpawnError) =>
  error.reason === undefined && isPwsh(interpreter) && codeOf(error.cause) === "ENOENT"
    ? new TaskFailed({ message: PWSH_MISSING })
    : couldNot(`start ${interpreter}`)(error)

const codeOf = (cause: unknown): string | undefined =>
  Predicate.isObjectOrArray(cause) && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined

const folderOf = (relative: string): string =>
  relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : ""

const freePs1Name = (place: string, files: RunbookFiles): string => {
  const folded = (path: string) => path.normalize("NFC").toLowerCase()
  const held = [...files.keys()].map(folded)
  const taken = (name: string) =>
    held.some((path) => path === folded(name) || path.startsWith(`${folded(name)}/`))
  let name = `${place}.ps1`
  for (let n = 2; taken(name); n++) name = `${place}-${n}.ps1`
  return name
}

const COPY_WRITES = 16

const writeCopy = (into: string, files: RunbookFiles, except: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const folders = new Set([into])
    for (const relative of except === undefined ? files.keys() : [...files.keys(), except])
      folders.add(joinedPath(into, folderOf(relative)))
    for (const folder of folders) yield* fs.mkdir(folder, { recursive: true })
    yield* Effect.forEach(
      [...files].filter(([relative]) => relative !== except),
      ([relative, { bytes, mode }]) =>
        fs.writeFile(
          joinedPath(into, relative),
          Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          { mode },
        ),
      { concurrency: COPY_WRITES, discard: true },
    )
  })

export const runScript = (
  p: ScriptProps,
  input: TaskInput,
): Stream.Stream<TaskEvent<string>, TaskFailed, FileSystem | ProcessSpawner> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const script = scriptOf(p, input.files)
      const source = p.path ?? "The command"
      if (script === undefined)
        return yield* new TaskFailed({
          message: `${source} was not read when the runbook opened, so it cannot run.`,
        })
      const runner = resolveScriptRunner(script, "")

      const fs = yield* FileSystem
      const folder = yield* temporaryFolder("runbooks-command-").pipe(
        Effect.mapError(couldNot("make a folder for the script")),
      )
      const runbook = input.runbookFolder
      const copy = Option.getOrUndefined(runbook?.files ?? Option.none())
      const sourceFolder = `${folder}/source`
      const place = p.path === undefined ? undefined : runbook?.placeOf(p.path)
      const inCopy = copy === undefined || place === undefined ? undefined : { copy, path: place }
      const renamed =
        inCopy !== undefined && isPwsh(runner.interpreter) && !/\.ps1$/i.test(inCopy.path)
          ? freePs1Name(inCopy.path, inCopy.copy)
          : undefined
      const scriptFile =
        inCopy === undefined
          ? `${folder}/script${scriptExtension(runner.interpreter)}`
          : `${sourceFolder}/${renamed ?? inCopy.path}`
      const logs = logChannelFiles(folder, LOG_CHANNELS)
      const helpers = `${folder}/helpers.sh`
      // Sourced on the script's first line, so its line numbers stay its own.
      const text = runner.wrap ? `. ${shellQuote(helpers)}; ${script}` : script
      if (copy !== undefined)
        yield* writeCopy(sourceFolder, copy, renamed === undefined ? inCopy?.path : undefined).pipe(
          Effect.mapError(couldNot("copy the runbook's folder")),
        )
      const held = inCopy?.copy.get(inCopy.path)
      // Where case or Unicode form is ignored, the copy may hold the file read-only under another spelling.
      if (inCopy !== undefined)
        yield* fs
          .rm(scriptFile, { force: true })
          .pipe(Effect.mapError(couldNot("write the script")))
      yield* Effect.all(
        [
          fs.writeFile(scriptFile, text, held === undefined ? undefined : { mode: held.mode }),
          ...(runner.wrap ? [fs.writeFile(helpers, LOGGING_FUNCTIONS)] : []),
          ...logs.map((log) => fs.writeFile(log.path, "")),
        ],
        { discard: true },
      ).pipe(Effect.mapError(couldNot("write the script")))

      const spawner = yield* ProcessSpawner
      const running = yield* spawner
        .spawn(runner.interpreter, [...runner.args, scriptFile], {
          cwd: input.cwd,
          env: {
            ...revealed(input.env),
            ...Object.fromEntries(logs.map((log) => [log.envVar, log.path])),
            ...(copy === undefined ? {} : { RUNBOOK_SOURCE_FILES: sourceFolder }),
          },
          logChannels: logs.map((log) => ({
            path: log.path,
            formatLine:
              log.level === null ? undefined : (line) => tagLogLine(line, log.level!, new Date()),
          })),
        })
        .pipe(Effect.mapError(couldNotStart(runner.interpreter)))

      return Stream.concat(
        Stream.map(linesCut(running.output, LIMITS.maxLogLineLength), toEvent),
        Stream.unwrap(Effect.map(running.exitCode, endWithExitCode)),
      )
    }),
  )

export interface ScriptWords {
  readonly inline: string
  readonly file: string
}

const sourceFolderSteps = (folder: string): Instruction => {
  const why = unsafeShellWord(folder)
  return [
    {
      kind: "text",
      markdown:
        "This script reads `$RUNBOOK_SOURCE_FILES`, which a run sets to a copy of the runbook's folder. Run by hand, set it to the folder itself first.",
    },
    {
      kind: "code",
      language: "bash",
      code: `export RUNBOOK_SOURCE_FILES=${shellQuote(why === undefined ? folder : "<the folder runbook.mdx is in>")}`,
    },
    ...(why === undefined
      ? []
      : [
          {
            kind: "text" as const,
            markdown: `The command leaves out the folder's path, as it can't be pasted: ${why}.`,
          },
        ]),
  ]
}

export const scriptInstruction = (
  p: ScriptProps,
  reads: TaskReads,
  words: ScriptWords,
): Instruction => {
  const script = scriptOf(p, reads.files) ?? ""
  return [
    ...(reads.runbookFolder === undefined || !script.includes("RUNBOOK_SOURCE_FILES")
      ? []
      : sourceFolderSteps(reads.runbookFolder.path)),
    { kind: "text", markdown: p.command === undefined ? words.file : words.inline },
    { kind: "code", language: scriptLanguage(script), code: script },
  ]
}
