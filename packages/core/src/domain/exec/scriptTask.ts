import path from "node:path"
import { Effect, Option, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  endWithExitCode,
  type Instruction,
  type RunbookFiles,
  RunbookPath,
  type RunbookTexts,
  type RoleNeeds,
  roleKey,
  type RunEnv,
  type ScriptSource,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
  type TaskReads,
} from "@runbooks/blocks-core/contract"
import { LIMITS } from "../../engine/protocol.ts"
import { isContainedIn } from "../../path-validation.ts"
import { joinedPath } from "../boilerplate/formSpec.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { type CutLine, linesCut, ProcessSpawner } from "../../services/ProcessSpawner.ts"
import { shellQuote, unsafeShellWord } from "./blockEnv.ts"
import { LOG_CHANNELS, logChannelFiles, tagLogLine } from "./logChannels.ts"
import { LOGGING_FUNCTIONS, resolveScriptRunner } from "./script.ts"

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000

/** An output's name: a copy of NAME in engine/runFiles.ts, the names $RUNBOOK_OUTPUT takes. */
const OUTPUT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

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
        Schema.isPattern(OUTPUT_NAME, {
          message: "an output's name is letters, digits and `_`, and does not start with a digit",
        }),
      ),
    ).annotate({
      description:
        'The names of the outputs the script writes to `$RUNBOOK_OUTPUT`, such as `outputs={["account_id"]}`. Runbooks keeps only these, and other blocks can read only these. A name is letters, digits and `_`, and doesn\'t start with a digit.',
    }),
  ),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description:
        "How long the script may run, in milliseconds, before it is stopped, with every process it started, and the block fails. A whole number greater than 0. Runbook tests ignore it: the test's `timeout` limits every script instead.",
      default: DEFAULT_TIMEOUT_MS,
    }),
  ),
  exclusive: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the block runs alone: while it runs, no other block that runs commands can start, and it can't start while one is running.",
      default: false,
    }),
  ),
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a block that gives a repository, such as a GitClone. The script starts in that repository, and `$REPO_FILES` holds its path. The block can't run until that block is done, and if that block is done but made no repository, the block fails without running its script.",
    }),
  ),
}

const AZURE_SCOPE = "azure"

const AzureTenants = Schema.Union([Schema.String, Schema.Array(Schema.String)]).check(
  Schema.makeFilter((names: string | ReadonlyArray<string>) => {
    const bad = (typeof names === "string" ? [names] : names).find((name) => roleKey(name) === "")
    return bad === undefined
      ? undefined
      : `"${bad}" names no role: a role is named by letters or digits, as in azureTenants={["landing zone"]}`
  }),
)

export const azureTenantsProp = {
  azureTenants: Schema.optionalKey(
    AzureTenants.annotate({
      description:
        "The roles of the Azure tenants the script acts in, as an AzureAuth block's `tenants` names them: `azureTenants={[\"landing zone\", \"billing\"]}`, or one name as text. The AzureAuth block must be the one in `envFrom`, and must list each role. The script waits for what each role's `id` reads, does not start if the sign-in can't get a token in that tenant, and gets each role's tenant ID in `AZURE_TENANT_<ROLE>`.",
    }),
  ),
}

export interface AzureTenantsProps {
  readonly azureTenants?: string | ReadonlyArray<string>
}

export const azureTenantsNeeds: RoleNeeds<AzureTenantsProps> = {
  prop: "azureTenants",
  scope: AZURE_SCOPE,
  roles: ({ azureTenants }) =>
    azureTenants === undefined
      ? []
      : typeof azureTenants === "string"
        ? [azureTenants]
        : azureTenants,
}

export interface ScriptProps {
  readonly command?: string
  readonly path?: RunbookPath
  readonly outputs?: ReadonlyArray<string>
  readonly timeoutMs?: number
  readonly exclusive?: boolean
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

export const SCRIPT_FILE_NOUN = "script file"

export const scriptSources = (p: ScriptProps): ReadonlyArray<ScriptSource<ScriptProps>> =>
  p.command !== undefined
    ? [{ _tag: "Prop", prop: "command" }]
    : p.path !== undefined
      ? [{ _tag: "File", path: p.path }]
      : []

export const scriptLanguage = (script: string): string =>
  resolveScriptRunner(script, "").interpreter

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

const couldNot = (what: string) => (error: { readonly _tag: string; readonly cause?: unknown }) =>
  new TaskFailed({ message: `Runbooks could not ${what}: ${codeOf(error.cause) ?? error._tag}.` })

const codeOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined

const folderOf = (relative: string): string =>
  relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : ""

/** A file's place in the runbook's folder, `/` separated, if it is strictly inside it. */
const placeIn = (runbook: string, file: string): string | undefined => {
  const at = path.resolve(runbook, file)
  return at !== path.resolve(runbook) && isContainedIn(at, runbook)
    ? path.relative(runbook, at).split(path.sep).join("/")
    : undefined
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
      const folder = yield* Effect.acquireRelease(fs.mkdtemp("runbooks-command-"), (made) =>
        // A script can make its copy of the folder read-only.
        Effect.ignore(fs.rm(made, { recursive: true, force: true, evenReadOnly: true })),
      ).pipe(Effect.mapError(couldNot("make a folder for the script")))
      const runbook = input.runbookFolder
      const copy = Option.getOrUndefined(runbook?.files ?? Option.none())
      const sourceFolder = `${folder}/source`
      const place = runbook && p.path !== undefined ? placeIn(runbook.path, p.path) : undefined
      const inCopy = copy === undefined || place === undefined ? undefined : { copy, path: place }
      const scriptFile =
        inCopy === undefined ? `${folder}/script` : `${sourceFolder}/${inCopy.path}`
      const logs = logChannelFiles(folder, LOG_CHANNELS)
      const helpers = `${folder}/helpers.sh`
      // Sourced on the script's first line, so its line numbers stay its own.
      const text = runner.wrap ? `. ${shellQuote(helpers)}; ${script}` : script
      if (copy !== undefined)
        yield* writeCopy(sourceFolder, copy, inCopy?.path).pipe(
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
        .pipe(Effect.mapError(couldNot(`start ${runner.interpreter}`)))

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
