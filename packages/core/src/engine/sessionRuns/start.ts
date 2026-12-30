import { TaskFailed } from "@runbooks/blocks-core/contract"
import { Effect, Exit, Option, Result, Schema, Scope } from "effect"
import { bugInRunbooks } from "../../errors/bug.ts"
import { type EngineEvent, type Origin, RunId } from "../protocol.ts"
import type { Accepts, Run, Runnable, Slot, WaitingRun } from "../session.ts"
import { outputsOfRun } from "../sessionReads/outputs.ts"
import type { RunsHost } from "../sessionRuns.ts"
import { makeWindow } from "../window.ts"
import { RUN_LOG } from "./events.ts"
import { type RunRecords, wroteOf } from "./records.ts"
import type { RunEnvs, RunReadsTaken } from "./runEnv.ts"
import type { RunTask } from "./task.ts"

const outputsByOf = (run: Run | undefined): Origin | undefined => {
  switch (run?.state._tag) {
    case "Done":
      return run.origin
    case "Failed":
      return run.keptBy
    case "Running":
    case undefined:
      return undefined
  }
}
export const decodeRunId = Schema.decodeSync(RunId)

interface RunStartsHost
  extends
    Pick<RunsHost, "scope" | "recordAt" | "runAt" | "trustedRunner" | "update">,
    Pick<RunsHost, "settleFilesAtStart" | "overtakeWaits">,
    Pick<RunRecords, "wroteAt" | "clearNotices">,
    Pick<RunEnvs, "envSourcesFor">,
    RunTask {}

export interface RunStarts {
  readonly start: (
    slot: Slot,
    runnable: Runnable,
    answer: string | undefined,
    fails: TaskFailed | undefined,
    accepts: Accepts | undefined,
    origin: Origin,
    read: RunReadsTaken,
    wait?: WaitingRun | "byItself",
  ) => Effect.Effect<{ readonly _tag: "Started"; readonly run: RunId }>
  readonly stop: (slot: Slot, outputs: "keep" | "drop") => Effect.Effect<boolean>
  readonly dropRun: (slot: Slot, emit: (event: EngineEvent) => void) => void
}

export const makeRunStarts = (host: RunStartsHost): RunStarts => {
  const { scope, recordAt, runAt, trustedRunner, update, settleFilesAtStart, overtakeWaits } = host
  const { wroteAt, clearNotices, envSourcesFor, task } = host

  const start = (
    slot: Slot,
    runnable: Runnable,
    answer: string | undefined,
    fails: TaskFailed | undefined,
    accepts: Accepts | undefined,
    origin: Origin,
    read: RunReadsTaken,
    wait?: WaitingRun | "byItself",
  ) =>
    Effect.gen(function* () {
      const runner = trustedRunner()
      if (runner === undefined)
        return yield* bugInRunbooks("a block was ready in an untrusted session")
      const previous = runAt(slot.index)
      const wrote = wroteAt(slot.index)
      const { at, reads, sensitive, roleIds } = read
      const refused = fails ?? Result.getOrThrow(read.refused)
      const sources = yield* envSourcesFor(slot, roleIds)
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const runScope = yield* Scope.fork(scope)
          if (accepts !== undefined)
            yield* Scope.addFinalizer(runScope, Scope.close(accepts.kept.scope, Exit.void))
          const run: Run = {
            id: decodeRunId(crypto.randomUUID()),
            slot,
            log: makeWindow(RUN_LOG),
            flushed: 0,
            files: new Map(),
            filesTruncated: false,
            findings: undefined,
            plan: undefined,
            awaitsCheck: false,
            written: wrote?.written,
            origin,
            keptBy: outputsByOf(previous),
            fromEarlierRun: previous?.fromEarlierRun === true,
            byItself: wait === "byItself",
            state: {
              _tag: "Running",
              scope: runScope,
              outputs: new Map(),
              env: new Map(),
              warned: false,
              exitCode: undefined,
              repository: Option.none(),
              branch: Option.none(),
              kept: Option.fromUndefinedOr(outputsOfRun(previous)),
            },
          }
          yield* update((emit) => {
            if (outputsOfRun(previous) !== undefined)
              emit({ _tag: "OutputsWithdrawn", block: slot.id })
            const blockRecord = recordAt(slot.index)
            blockRecord.run = run
            blockRecord.wrote = undefined
            settleFilesAtStart(slot.index, accepts)
            clearNotices(slot, emit)
            overtakeWaits(slot, wait === "byItself" ? undefined : wait)
          })
          yield* Effect.forkIn(
            task(
              run,
              runnable,
              runScope,
              at,
              reads,
              sensitive,
              sources,
              runner,
              answer,
              refused,
              { written: wrote?.written, accepts },
              previous?.findings,
            ),
            runScope,
            {
              startImmediately: true,
            },
          )
          return { _tag: "Started", run: run.id } as const
        }),
      )
    })

  const stop = (slot: Slot, outputs: "keep" | "drop") => {
    const run = runAt(slot.index)
    if (run?.state._tag !== "Running") return Effect.succeed(false)
    if (outputs === "drop") run.state.kept = Option.none()
    return Effect.as(Scope.close(run.state.scope, Exit.void), true)
  }

  const dropRun = (slot: Slot, emit: (event: EngineEvent) => void) => {
    const blockRecord = recordAt(slot.index)
    const { run } = blockRecord
    if (run === undefined) return
    if (outputsOfRun(run) !== undefined) emit({ _tag: "OutputsWithdrawn", block: slot.id })
    if (Option.exists(slot.runnable, ({ node }) => node.block.renderOutput !== undefined))
      blockRecord.wrote = wroteOf(run)
    blockRecord.run = undefined
  }

  return { start, stop, dropRun }
}
