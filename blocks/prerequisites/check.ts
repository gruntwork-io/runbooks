import { Clock, Effect, Option, Predicate, Redacted, Result, Stream } from "effect"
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
  type ProbeOutcome,
  summary,
} from "./results.ts"
import { allTools, type ToolList } from "./toolList.ts"

export const LOOKUP_SCRIPT =
  'for t; do p=$(type -P -- "$t"); [ -f "$p" ] && [ -x "$p" ] || p=; printf "%s\\t%s\\n" "$t" "$p"; done'

/** Some tools, such as `java -version`, print their version on standard error. */
export const PROBE_SCRIPT = '"$@" 2>&1'

export const LOOKUP_TIMEOUT_MS = 10_000

export const PROBE_TIMEOUT_MS = 15_000

export const PROBE_CONCURRENCY = 4

export const PROBE_LINES_KEPT = 100

export const lookupArgs = (names: ReadonlyArray<string>): string[] => [
  "-c",
  LOOKUP_SCRIPT,
  "runbooks",
  ...names,
]

export const probeArgs = (path: string, versionArgs: ReadonlyArray<string>): string[] => [
  "-c",
  PROBE_SCRIPT,
  "runbooks",
  path,
  ...versionArgs,
]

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

const codeOf = (error: {
  readonly _tag: string
  readonly cause?: unknown
  readonly reason?: string
}): string => {
  const { cause, reason } = error
  if (reason !== undefined) return reason
  return Predicate.isObjectOrArray(cause) && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : error._tag
}

type BashRun =
  | { readonly _tag: "Ran"; readonly lines: ReadonlyArray<CutLine>; readonly exitCode: number }
  | { readonly _tag: "TimedOut"; readonly afterMillis: number }
  | { readonly _tag: "CouldNotRun"; readonly code: string }

export interface Keep {
  readonly lines: number
  readonly stdoutOnly?: true
}

export const runBash = (
  args: ReadonlyArray<string>,
  input: Pick<TaskInput, "cwd" | "env">,
  timeoutMs: number,
  keep: Keep,
): Effect.Effect<BashRun, never, ProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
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

const probeOutcome = (run: BashRun): ProbeOutcome =>
  run._tag === "Ran" ? { ...run, lines: run.lines.map(({ line }) => line) } : run

function lookupFailed(run: Exclude<BashRun, { readonly _tag: "Ran" }>): TaskFailed {
  return new TaskFailed({
    message:
      run._tag === "TimedOut"
        ? `Runbooks could not look for the tools on PATH: bash didn't finish within ${run.afterMillis / 1000} seconds.`
        : `Runbooks could not look for the tools on PATH: bash couldn't run: ${run.code}.`,
  })
}

export const runCheck = (
  list: ToolList,
  input: Pick<TaskInput, "cwd" | "env">,
): Stream.Stream<TaskEvent<string, CheckFindings>, TaskFailed, ProcessSpawner> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const tools = allTools(list)
      const lookup = yield* runBash(
        lookupArgs(tools.map(({ name }) => name)),
        input,
        LOOKUP_TIMEOUT_MS,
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
      const entries = checkLog(list, checked)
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
      const found = { _tag: "Findings", findings: checkFindings(results) } as const
      return Stream.concat(
        Stream.fromIterable([...log, found]),
        outcome === "fail"
          ? Stream.fail(new TaskFailed({ message: summed, verdict: true }))
          : Stream.fromIterable(
              outcome === "warn"
                ? [...outputs, { _tag: "Warning", message: summed } as const]
                : outputs,
            ),
      )
    }),
  )
