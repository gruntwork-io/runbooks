import { Clock, Effect, Option, Redacted, Stream } from "effect"
import {
  type RepositoryRef,
  type RunEnv,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { tagLogLine } from "@runbooks/core/domain/exec/logChannels"
import { withFullStop } from "@runbooks/core/cut-text"
import { neverStartedOf, type SpawnError, startFailureCode } from "@runbooks/core/errors"
import { LIMITS } from "@runbooks/core/protocol"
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

type BashRun = Extract<ProbeOutcome, { readonly _tag: "Ran" | "TimedOut" }>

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
): Effect.Effect<BashRun, SpawnError, ProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ProcessSpawner
      const running = yield* spawner.spawn("bash", [...args], {
        cwd: input.cwd,
        env: revealed(input.env),
      })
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
        Option.getOrElse((): BashRun => ({ _tag: "TimedOut", afterMillis: timeoutMs })),
      )
    }),
  )

type CheckInput = Pick<TaskInput, "cwd" | "env"> & { readonly repository?: RepositoryRef }

const NO_TOOL = "No tool was checked."

function whyNotStarted(error: SpawnError, { repository }: CheckInput): string {
  if (error.failure.why === "folderMissing") {
    const folder = `${repository === undefined ? "session" : "repository"}'s folder`
    return error.failure.fileInItsPlace
      ? `A file is in the place of the ${folder}.`
      : `The ${folder} is no longer there.`
  }
  const why =
    error.reason === undefined
      ? ` (${startFailureCode(error)}).`
      : `: ${withFullStop(error.reason)}`
  return `${NOT_CHECKED}, because it couldn't start bash${why} ${NO_TOOL}`
}

const neverStarted = (error: SpawnError, input: CheckInput): TaskFailed =>
  new TaskFailed({
    message: whyNotStarted(error, input),
    neverStarted: neverStartedOf(error),
  })

const probeTool = (
  path: string,
  versionArgs: ReadonlyArray<string>,
  input: CheckInput,
): Effect.Effect<ProbeOutcome, TaskFailed, ProcessSpawner> =>
  Effect.catch(
    runBash(probeArgs(path, versionArgs), input, PROBE_TIMEOUT_MS, { lines: PROBE_LINES_KEPT }),
    (error): Effect.Effect<ProbeOutcome, TaskFailed> => {
      if (error.failure.why === "folderMissing") return Effect.fail(neverStarted(error, input))
      return Effect.succeed(
        error.reason === undefined
          ? { _tag: "CouldNotRun", code: startFailureCode(error) }
          : { _tag: "Refused", sentence: error.reason },
      )
    },
  )

export const runCheck = (
  list: ToolList,
  input: CheckInput,
): Stream.Stream<TaskEvent<string, CheckFindings>, TaskFailed, ProcessSpawner> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const tools = allTools(list)
      const lookup = yield* runBash(
        lookupArgs(tools.map(({ name }) => name)),
        input,
        LOOKUP_TIMEOUT_MS,
        { lines: tools.length, stdoutOnly: true },
      ).pipe(Effect.mapError((error) => neverStarted(error, input)))
      if (lookup._tag === "TimedOut")
        return yield* new TaskFailed({
          message: `${NOT_CHECKED}: bash took more than ${lookup.afterMillis / 1000} seconds to look for them. ${NO_TOOL} Check again.`,
        })
      const paths = parseLookupOutput(lookup.lines.map(({ line }) => line))
      const checked = yield* Effect.forEach(
        tools,
        (tool) => {
          const path = paths.get(tool.name)
          return path === undefined || tool.versionArgs === undefined
            ? Effect.succeed(checkTool(tool, path, undefined))
            : Effect.map(probeTool(path, tool.versionArgs, input), (run) =>
                checkTool(tool, path, run),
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
