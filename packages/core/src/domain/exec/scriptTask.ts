/**
 * A script task: a task that runs one script, written in its `command`
 * prop or in the file its `path` names, and ends by the script's exit code
 * (`endWithExitCode`). A block that runs a script declares its definition
 * from these pieces and adds its own name, words and messages. It lives
 * here, beside the exec helpers it puts together, because blocks may not
 * import each other and the block contract imports only `effect`.
 *
 * - The script is the text the runbook was trusted with: a file is the one
 *   the engine read and hashed when the runbook opened, never read again.
 * - It runs with the run's environment and nothing else: the base, then
 *   each `envFrom` source, then `env`, then the variables Runbooks sets.
 *   It starts in the run's folder, with nothing on standard input.
 * - Its outputs go to `$RUNBOOK_OUTPUT`, the variables it gives the blocks
 *   that name it in `envFrom` to `$RUNBOOK_ENV`. The engine reads both once
 *   it ends well. Only the outputs its `outputs` prop declares are kept.
 * - It runs as written (`scripts`): a value reaches it only through `env`,
 *   and a `{{ }}` in it is text, as another tool's is.
 * - A bash or sh script runs under bash with the `log_*` helpers, which
 *   write to `$RUNBOOK_LOG`. Each level has a file of its own as well
 *   (`$RUNBOOK_INFO_LOG` and so on). Runbooks shows their lines as it shows
 *   standard error.
 * - Of a line it prints, the run keeps no more than a log line holds
 *   (`LIMITS.maxLogLineLength`), and counts the rest, which the log says
 *   was cut.
 * - With `exclusive`, it runs alone: the engine starts no other block
 *   that runs commands while it runs, and does not start it while one runs.
 * - It is stopped, with every process it started, when it is cancelled or
 *   runs past `timeoutMs`. Its folder (the script, the helpers, the log
 *   files) goes once they have ended, so a TERM trap can still use it.
 */
import { Effect, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  endWithExitCode,
  type Instruction,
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
// The protocol, the core's wire contract, imports no domain module.
import { LIMITS } from "../../engine/protocol.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { type CutLine, linesCut, ProcessSpawner } from "../../services/ProcessSpawner.ts"
import { shellQuote } from "./blockEnv.ts"
import { LOG_CHANNELS, logChannelFiles, tagLogLine } from "./logChannels.ts"
import { LOGGING_FUNCTIONS, resolveScriptRunner } from "./script.ts"

/** How long a script may run when `timeoutMs` does not say: an hour. */
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000

/** An output's name, as `$RUNBOOK_OUTPUT` and a template reference take it. */
const OUTPUT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The props every script task takes. A block adds its own, and checks the struct with `oneScript`. */
export const scriptProps = {
  /** The script itself. */
  command: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The script itself. It runs under bash, unless its shebang names another interpreter. Write `command` or `path`, not both.",
    }),
  ),
  /** A script file in the runbook's folder. */
  path: Schema.optionalKey(
    RunbookPath.annotate({
      description:
        "A script file, relative to the runbook's folder, such as `scripts/deploy.sh`. A path that leaves the folder, such as `../deploy.sh`, is a configuration error. Write `command` or `path`, not both.",
    }),
  ),
  /** The outputs the script writes to `$RUNBOOK_OUTPUT`, the only ones the engine keeps. */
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
  /**
   * It runs alone (`TaskBlock.exclusive`): no other block that runs
   * commands starts while it runs, and it does not start while one runs.
   */
  exclusive: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the block runs alone: while it runs, no other block that runs commands can start, and it can't start while one is running.",
      default: false,
    }),
  ),
  /**
   * The block that makes the repository the script starts in, and that
   * `$REPO_FILES` names. A block that works in a repository names it.
   */
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a block that gives a repository, such as a GitClone. The script starts in that repository, and `$REPO_FILES` holds its path. The block can't run until that block is done, and if that block is done but made no repository, the block fails without running its script.",
    }),
  ),
}

/** The scope of the credential blocks that list the roles `azureTenants` names (`CredentialBlock.scope`). */
const AZURE_SCOPE = "azure"

/** The roles `azureTenants` names: one name or a list. */
const AzureTenants = Schema.Union([Schema.String, Schema.Array(Schema.String)]).check(
  Schema.makeFilter((names: string | ReadonlyArray<string>) => {
    const bad = (typeof names === "string" ? [names] : names).find((name) => roleKey(name) === "")
    return bad === undefined
      ? undefined
      : `"${bad}" names no role: a role is named by letters or digits, as in azureTenants={["landing zone"]}`
  }),
)

/**
 * The prop a script task takes to name the roles of the Azure tenants it
 * acts in. Command and Check add it to their props (`azureTenantsNeeds`);
 * the other script tasks take none.
 */
export const azureTenantsProp = {
  azureTenants: Schema.optionalKey(
    AzureTenants.annotate({
      description:
        "The roles of the Azure tenants the script acts in, as an AzureAuth block's `tenants` names them: `azureTenants={[\"landing zone\", \"billing\"]}`, or one name as text. The AzureAuth block must be the one in `envFrom` (or `azureAuthId`), and must list each role. The script waits for what each role's `id` reads, does not start if the sign-in can't get a token in that tenant, and gets each role's tenant ID in `AZURE_TENANT_<ROLE>`.",
    }),
  ),
}

/** A task's props, of those `azureTenantsProp` gives. */
export interface AzureTenantsProps {
  readonly azureTenants?: string | ReadonlyArray<string>
}

/** What a task that takes `azureTenantsProp` needs of the AzureAuth block in its `envFrom` (`TaskBlock.reaches`). */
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

/** A script task's props, of those `scriptProps` gives. */
export interface ScriptProps {
  readonly command?: string
  readonly path?: RunbookPath
  readonly outputs?: ReadonlyArray<string>
  readonly timeoutMs?: number
  readonly exclusive?: boolean
  readonly repository?: BlockId
}

/** Exactly one of `command` and `path`. */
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

/** What its `path` names is (`runbookFileNoun`): today's app said "Script file not found". */
export const SCRIPT_FILE_NOUN = "script file"

/** Where its script is (`scripts`): its `path`, a file the engine reads, hashes and watches as one of its files. */
export const scriptSources = (p: ScriptProps): ReadonlyArray<ScriptSource<ScriptProps>> =>
  p.command !== undefined
    ? [{ _tag: "Prop", prop: "command" }]
    : p.path !== undefined
      ? [{ _tag: "File", path: p.path }]
      : []

/** What a script is written in: the interpreter it runs with, which its shebang names, bash when it names none. */
export const scriptLanguage = (script: string): string =>
  resolveScriptRunner(script, "").interpreter

export const scriptTimeLimit = (p: ScriptProps): number => p.timeoutMs ?? DEFAULT_TIMEOUT_MS

export const declaredOutputs = (p: ScriptProps) =>
  Object.fromEntries((p.outputs ?? []).map((name) => [name, { sensitive: false }]))

/** The script as the runbook was trusted with it. */
const scriptOf = (p: ScriptProps, files: RunbookTexts): string | undefined =>
  p.command ?? (p.path === undefined ? undefined : files.get(p.path))

const revealed = (env: RunEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.value(value)]))

const toEvent = ({ line, source, cut }: CutLine): TaskEvent<string> => ({
  _tag: "Log",
  // A log file's lines are the helpers', which write to standard error when it is unset.
  stream: source === "stdout" ? "stdout" : "stderr",
  line,
  cut,
})

/**
 * A failure in Runbooks' own work before the script starts, said as what
 * could not be done and the error's code (ENOENT, E2BIG), never its message:
 * a spawn error's message can quote the environment, which holds the
 * script's values.
 */
const couldNot = (what: string) => (error: { readonly _tag: string; readonly cause?: unknown }) =>
  new TaskFailed({ message: `Runbooks could not ${what}: ${codeOf(error.cause) ?? error._tag}.` })

const codeOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined

/** Runs its script, and ends by the script's exit code (`endWithExitCode`). */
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
        Effect.ignore(fs.rm(made, { recursive: true, force: true })),
      ).pipe(Effect.mapError(couldNot("make a folder for the script")))
      const scriptFile = `${folder}/script`
      const logs = logChannelFiles(folder, LOG_CHANNELS)
      const helpers = `${folder}/helpers.sh`
      // Sourced on the script's first line, so its line numbers stay its own.
      const text = runner.wrap ? `. ${shellQuote(helpers)}; ${script}` : script
      yield* Effect.all(
        [
          fs.writeFile(scriptFile, text),
          ...(runner.wrap ? [fs.writeFile(helpers, LOGGING_FUNCTIONS)] : []),
          ...logs.map((log) => fs.writeFile(log.path, "")),
        ],
        { discard: true },
      ).pipe(Effect.mapError(couldNot("write the script")))

      const spawner = yield* ProcessSpawner
      // The stream's scope closing stops the script and every process it
      // started, unless it has ended, before the folder goes.
      const running = yield* spawner
        .spawn(runner.interpreter, [...runner.args, scriptFile], {
          cwd: input.cwd,
          env: {
            ...revealed(input.env),
            ...Object.fromEntries(logs.map((log) => [log.envVar, log.path])),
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

/** How a block's instruction says to run its script: one line for an inline script, one for a file. */
export interface ScriptWords {
  readonly inline: string
  readonly file: string
}

/** Instruction mode: the block's words, then the script as the runbook was trusted with it. */
export const scriptInstruction = (
  p: ScriptProps,
  reads: TaskReads,
  words: ScriptWords,
): Instruction => {
  const script = scriptOf(p, reads.files) ?? ""
  return [
    { kind: "text", markdown: p.command === undefined ? words.file : words.inline },
    { kind: "code", language: scriptLanguage(script), code: script },
  ]
}
