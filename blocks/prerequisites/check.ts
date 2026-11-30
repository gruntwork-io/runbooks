/**
 * A <Prerequisites> check's run. It runs no script of the runbook's: bash
 * looks the tools up on PATH with Runbooks' own one-line script, the tool
 * names its arguments, then runs each tool whose version the check reads,
 * at the path it found, with the tool list's `versionArgs` as arguments.
 * Both run in the run's environment and folder, as a script does, so a
 * tool counts as installed exactly when a script could run it.
 *
 * Going through bash, rather than searching PATH here, means bash's rules
 * apply: on Windows, for one, Git Bash finds `tofu.exe` for `tofu`. Only an
 * executable file on PATH counts. A function or alias from an rc file does
 * not: a script cannot use it either. Ported from today's
 * src/domain/prerequisites/{check,lookup}.ts. Today's check read PATH
 * again only when a tool was missing; the engine now reads it before every
 * check (`TaskBlock.freshPath`), and the run's input says when it couldn't.
 */
import { Clock, Effect, Option, Redacted, Result, Stream } from "effect"
import {
  type RunEnv,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { tagLogLine } from "@runbooks/core/domain/exec/logChannels"
import { LIMITS } from "@runbooks/core/protocol"
import { type CutLine, linesCut, ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import {
  type CheckFindings,
  checkFindings,
  checkLog,
  checkOutcome,
  checkOutputs,
  checkTool,
  pathNotReadText,
  type ProbeOutcome,
  summary,
} from "./results.ts"
import { allTools, type ToolList } from "./toolList.ts"

/**
 * Prints "<name>\t<path>" for each tool name given, with an empty path for
 * one that isn't on PATH. `type -P` skips builtins, functions and aliases,
 * and finds an executable file before one that isn't; the `-x` test drops
 * a file it found that isn't, which would only fail with "Permission
 * denied". The names are its arguments, never its text.
 */
export const LOOKUP_SCRIPT =
  'for t; do p=$(type -P -- "$t"); [ -f "$p" ] && [ -x "$p" ] || p=; printf "%s\\t%s\\n" "$t" "$p"; done'

/**
 * Runs its arguments, the tool's path and its `versionArgs`, with standard
 * error in standard output, since some tools, such as `java -version`,
 * print their version there.
 */
export const PROBE_SCRIPT = '"$@" 2>&1'

/** How long bash gets to look for the tools. */
export const LOOKUP_TIMEOUT_MS = 10_000

/** How long a tool gets to print its version. */
export const PROBE_TIMEOUT_MS = 15_000

/** How many version commands run at once, as today. */
export const PROBE_CONCURRENCY = 4

/**
 * How many lines of a version command's output the check keeps: its
 * version is near the start, and an error quotes its first lines. The rest
 * is read and dropped, so the command can finish.
 */
export const PROBE_LINES_KEPT = 100

/** The arguments to `bash` that look for `names` on PATH. */
export const lookupArgs = (names: ReadonlyArray<string>): string[] => [
  "-c",
  LOOKUP_SCRIPT,
  "runbooks",
  ...names,
]

/** The arguments to `bash` that run the tool at `path` with `versionArgs`. */
export const probeArgs = (path: string, versionArgs: ReadonlyArray<string>): string[] => [
  "-c",
  PROBE_SCRIPT,
  "runbooks",
  path,
  ...versionArgs,
]

/** Each looked-up tool's path, from the lookup's lines. A tool that isn't on PATH has none. */
export function parseLookupOutput(lines: ReadonlyArray<string>): ReadonlyMap<string, string> {
  return new Map(
    lines.flatMap((line) => {
      const tab = line.indexOf("\t")
      const path = tab <= 0 ? "" : line.slice(tab + 1).trim()
      return path === "" ? [] : [[line.slice(0, tab), path] as const]
    }),
  )
}

const revealed = (env: RunEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.value(value)]))

/** The error's code (ENOENT, EACCES), never its message, which can quote the environment. */
const codeOf = (error: { readonly _tag: string; readonly cause?: unknown }): string => {
  const { cause } = error
  return typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string"
    ? cause.code
    : error._tag
}

/** How a bash run went: the first `keep` lines it printed, each cut to the log's length, and its exit code. */
type BashRun =
  | { readonly _tag: "Ran"; readonly lines: ReadonlyArray<CutLine>; readonly exitCode: number }
  | { readonly _tag: "TimedOut"; readonly afterMillis: number }
  | { readonly _tag: "CouldNotRun"; readonly code: string }

/** Which lines of a bash run the check keeps: the first `lines`, of standard output alone when `stdoutOnly`. */
export interface Keep {
  readonly lines: number
  readonly stdoutOnly?: true
}

/**
 * Runs bash with `args` in the run's folder and environment, for no longer
 * than `timeoutMs`, and stops it and what it started when it is done or
 * out of time. It reads every line, and keeps those `keep` says.
 */
export const runBash = (
  args: ReadonlyArray<string>,
  input: Pick<TaskInput, "cwd" | "env">,
  timeoutMs: number,
  keep: Keep,
): Effect.Effect<BashRun, never, ProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      // The scope closing stops bash and what it started, unless it has ended.
      const spawned = yield* Effect.result(
        spawner.spawn("bash", [...args], { cwd: input.cwd, env: revealed(input.env) }),
      )
      if (Result.isFailure(spawned))
        return { _tag: "CouldNotRun", code: codeOf(spawned.failure) } as const
      const running = spawned.success
      const ran = Effect.gen(function* () {
        const lines = yield* Stream.runFold(
          linesCut(running.output, LIMITS.maxLogLineLength),
          (): ReadonlyArray<CutLine> => [],
          (kept, line) =>
            kept.length < keep.lines && (keep.stdoutOnly !== true || line.source === "stdout")
              ? [...kept, line]
              : kept,
        )
        return { _tag: "Ran", lines, exitCode: yield* running.exitCode } as const
      })
      return yield* Effect.map(
        Effect.timeoutOption(ran, timeoutMs),
        Option.getOrElse((): BashRun => ({ _tag: "TimedOut", afterMillis: timeoutMs })),
      )
    }),
  )

/** What a version command's run says of the tool. */
const probeOutcome = (run: BashRun): ProbeOutcome =>
  run._tag === "Ran" ? { ...run, lines: run.lines.map(({ line }) => line) } : run

/** Why the check could not look for the tools: it fails the run. */
function lookupFailed(run: Exclude<BashRun, { readonly _tag: "Ran" }>): TaskFailed {
  return new TaskFailed({
    message:
      run._tag === "TimedOut"
        ? `Runbooks could not look for the tools on PATH: bash didn't finish within ${run.afterMillis / 1000} seconds.`
        : `Runbooks could not look for the tools on PATH: bash couldn't run: ${run.code}.`,
  })
}

/**
 * Checks `list`'s tools: looks them up, runs each version command, at most
 * `PROBE_CONCURRENCY` at once, then logs each result and the summary.
 * Every requirement met passes; only optional ones unmet is a warning;
 * a required one unmet fails, with the summary as its message. A check
 * that passes or warns gives each output it declares. Whatever its end, it
 * gives what it found of each tool, for its view (`checkFindings`). When
 * PATH couldn't be read again before it (`TaskInput.pathNotRead`), it
 * says so first in its log, as a warning, and in what it found: the tools
 * decide how it ends, as they would have on that PATH.
 */
export const runCheck = (
  list: ToolList,
  input: Pick<TaskInput, "cwd" | "env" | "pathNotRead">,
): Stream.Stream<TaskEvent<string, CheckFindings>, TaskFailed, ProcessSpawner> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const tools = allTools(list)
      const lookup = yield* runBash(
        lookupArgs(tools.map(({ name }) => name)),
        input,
        LOOKUP_TIMEOUT_MS,
        // One line for each tool. What bash writes to standard error, a warning of its own, is no path.
        { lines: tools.length, stdoutOnly: true },
      )
      if (lookup._tag !== "Ran") return yield* lookupFailed(lookup)
      const paths = parseLookupOutput(lookup.lines.map(({ line }) => line))
      const checked = yield* Effect.forEach(
        tools,
        (tool) => {
          const path = paths.get(tool.name)
          return path === undefined || tool.versionArgs === undefined
            ? Effect.succeed(checkTool(tool, path, undefined))
            : Effect.map(
                runBash(probeArgs(path, tool.versionArgs), input, PROBE_TIMEOUT_MS, {
                  lines: PROBE_LINES_KEPT,
                }),
                (run) => checkTool(tool, path, probeOutcome(run)),
              )
        },
        { concurrency: PROBE_CONCURRENCY },
      )
      const results = checked.map(({ result }) => result)
      const outcome = checkOutcome(list, results)
      const summed = summary(list, results).text
      const at = new Date(yield* Clock.currentTimeMillis)
      const notRead = Option.map(input.pathNotRead, pathNotReadText)
      // A warning's summary is the Warning's message, which the engine writes to the log itself.
      const entries = [
        ...Option.match(notRead, {
          onNone: () => [],
          onSome: (text) => [{ level: "WARN", text } as const],
        }),
        ...checkLog(list, checked),
      ]
      const log = (outcome === "warn" ? entries.slice(0, -1) : entries).map(
        ({ level, text }): TaskEvent<string, CheckFindings> => ({
          _tag: "Log",
          stream: level === "INFO" ? "stdout" : "stderr",
          line: tagLogLine(text, level, at),
        }),
      )
      const outputs = checkOutputs(results).map(
        ([key, value]): TaskEvent<string, CheckFindings> => ({
          _tag: "Output",
          key,
          value,
        }),
      )
      // What it found of each tool, for its view, which the engine sends however the check ends.
      const found = {
        _tag: "Findings",
        findings: Option.match(notRead, {
          onNone: () => checkFindings(results),
          onSome: (text) => ({ ...checkFindings(results), pathNotRead: text }),
        }),
      } as const
      return Stream.concat(
        Stream.fromIterable([...log, found]),
        outcome === "fail"
          ? Stream.fail(new TaskFailed({ message: summed }))
          : Stream.fromIterable(
              outcome === "warn"
                ? [...outputs, { _tag: "Warning", message: summed } as const]
                : outputs,
            ),
      )
    }),
  )
