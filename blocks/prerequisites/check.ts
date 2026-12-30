import { Clock, Effect, Option, Predicate, Redacted, Result, Stream } from "effect"
import {
  type RepositoryRef,
  type RunEnv,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { tagLogLine } from "@runbooks/core/domain/exec/logChannels"
import { withFullStop } from "@runbooks/core/cut-text"
import { LIMITS } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { type CutLine, linesCut, ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import {
  type CheckFindings,
  checkFindings,
  checkLog,
  checkOutcome,
  checkOutputs,
  checkTool,
  fittedResults,
  NOT_CHECKED,
  type ProbeOutcome,
  summary,
  VERSION_LINES,
} from "./results.ts"
import { allTools, type ToolList } from "./toolList.ts"

export const LOOKUP_SCRIPT =
  'for t; do p=$(type -P -- "$t"); [ -f "$p" ] && [ -x "$p" ] || p=; printf "%s\\t%s\\n" "$t" "$p"; done'

/** Some tools, such as `java -version`, print their version on standard error. */
export const PROBE_SCRIPT =
  // Without these, a version manager's shim installs a missing version when asked for its version.
  'export MISE_OFFLINE="${MISE_OFFLINE-1}" TFENV_AUTO_INSTALL="${TFENV_AUTO_INSTALL-false}" RUSTUP_AUTO_INSTALL="${RUSTUP_AUTO_INSTALL-0}"; "$@" 2>&1'

export const LOOKUP_TIMEOUT_MS = 10_000

export const PROBE_TIMEOUT_MS = 15_000

export const PROBE_CONCURRENCY = 4

export const PROBE_LINES_KEPT = 1_000

const CHARS_KEPT = VERSION_LINES * LIMITS.maxLogLineLength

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

const notStarted = ({
  _tag,
  cause,
  reason,
}: {
  readonly _tag: string
  readonly cause?: unknown
  readonly reason?: string
}): ProbeOutcome => {
  if (reason !== undefined) return { _tag: "Refused", sentence: reason }
  const code =
    Predicate.isObjectOrArray(cause) && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : _tag
  return { _tag: "CouldNotRun", code }
}

export interface Keep {
  readonly lines: number
  readonly stdoutOnly?: true
}

interface Kept {
  readonly lines: ReadonlyArray<CutLine>
  readonly chars: number
  readonly more?: true
}

export const runBash = (
  args: ReadonlyArray<string>,
  input: Pick<TaskInput, "cwd" | "env">,
  timeoutMs: number,
  keep: Keep,
): Effect.Effect<ProbeOutcome, never, ProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const spawned = yield* Effect.result(
        spawner.spawn("bash", [...args], { cwd: input.cwd, env: revealed(input.env) }),
      )
      if (Result.isFailure(spawned)) return notStarted(spawned.failure)
      const running = spawned.success
      const ran = Effect.gen(function* () {
        const { lines, more } = yield* Stream.runFold(
          linesCut(running.output, LIMITS.maxLogLineLength),
          (): Kept => ({ lines: [], chars: 0 }),
          (kept, line): Kept => {
            if (keep.stdoutOnly === true && line.source !== "stdout") return kept
            if (kept.lines.length < keep.lines && kept.chars < CHARS_KEPT)
              return { lines: [...kept.lines, line], chars: kept.chars + line.line.length }
            return line.line.trim() === "" ? kept : { ...kept, more: true }
          },
        )
        return {
          _tag: "Ran",
          lines,
          ...(more && { more }),
          exitCode: yield* running.exitCode,
        } as const
      })
      return yield* Effect.map(
        Effect.timeoutOption(ran, timeoutMs),
        Option.getOrElse((): ProbeOutcome => ({ _tag: "TimedOut", afterMillis: timeoutMs })),
      )
    }),
  )

function lookupFailed(run: Exclude<ProbeOutcome, { readonly _tag: "Ran" }>): TaskFailed {
  const none = "No tool was checked."
  switch (run._tag) {
    case "TimedOut":
      return new TaskFailed({
        message: `${NOT_CHECKED}: bash took more than ${run.afterMillis / 1000} seconds to look for them. ${none} Check again.`,
      })
    case "CouldNotRun":
      return new TaskFailed({
        message: `${NOT_CHECKED}, because it couldn't start bash (${run.code}). ${none}`,
      })
    case "Refused":
      return new TaskFailed({
        message: `${NOT_CHECKED}, because it couldn't start bash: ${withFullStop(run.sentence)} ${none}`,
      })
  }
}

type CheckInput = Pick<TaskInput, "cwd" | "env"> & { readonly repository?: RepositoryRef }

const lookupStopped = (
  run: Exclude<ProbeOutcome, { readonly _tag: "Ran" }>,
  { cwd, repository }: CheckInput,
): Effect.Effect<never, TaskFailed, FileSystem> =>
  Effect.gen(function* () {
    if (run._tag === "CouldNotRun" && repository !== undefined) {
      const fs = yield* FileSystem
      if (!(yield* fs.exists(cwd)))
        return yield* new TaskFailed({ message: "The repository's folder is no longer there." })
    }
    return yield* lookupFailed(run)
  })

export const runCheck = (
  list: ToolList,
  input: CheckInput,
): Stream.Stream<TaskEvent<string, CheckFindings>, TaskFailed, FileSystem | ProcessSpawner> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const tools = allTools(list)
      const lookup = yield* runBash(
        lookupArgs(tools.map(({ name }) => name)),
        input,
        LOOKUP_TIMEOUT_MS,
        { lines: tools.length, stdoutOnly: true },
      )
      if (lookup._tag !== "Ran") return yield* lookupStopped(lookup, input)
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
                (run) => checkTool(tool, path, run),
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
      const folder = input.repository === undefined ? undefined : input.cwd
      const fitted = fittedResults(results, folder)
      const outputs = checkOutputs(fitted).map(
        ([key, value]): TaskEvent<string, CheckFindings> => ({
          _tag: "Output",
          key,
          value,
        }),
      )
      const found = { _tag: "Findings", findings: checkFindings(fitted, folder) } as const
      return Stream.concat(
        Stream.fromIterable([...log, found]),
        outcome === "fail"
          ? Stream.fail(new TaskFailed({ message: summed, verdict: true }))
          : Stream.fromIterable(
              outcome === "warn"
                ? [...outputs, { _tag: "Warning", message: summed, optional: true } as const]
                : outputs,
            ),
      )
    }),
  )
