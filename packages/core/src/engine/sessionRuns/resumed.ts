import type { RunEnv } from "@runbooks/blocks-core/contract"
import { Effect, Exit, Function, Option } from "effect"
import type { Run, Runner } from "../session.ts"
import type { RunsHost } from "../sessionRuns.ts"
import type { RunRecords } from "./records.ts"
import type { RunEnvs } from "./runEnv.ts"

interface ResumedRunsHost
  extends
    Pick<RunsHost, "scope" | "records" | "recordAt" | "update" | "repositoryFor">,
    Pick<RunRecords, "holderOf" | "postNotice">,
    Pick<RunEnvs, "runBase"> {}

export interface ResumedRuns {
  readonly checkResumed: (runner: Runner) => Effect.Effect<void>
}

export const makeResumedRuns = (host: ResumedRunsHost): ResumedRuns => {
  const { scope, records, recordAt, update, repositoryFor, holderOf, postNotice, runBase } = host

  const checkRun = (run: Run, runner: Runner, env: RunEnv) =>
    Effect.gen(function* () {
      const { slot, state } = run
      if (state._tag !== "Done" || Option.isNone(slot.runnable)) return
      const { block, props } = slot.runnable.value.node
      const answer = yield* Effect.exit(
        runner.checkResumed(block, props, {
          env,
          repository: Option.map(state.repository, (ref) => ({
            ...ref,
            branch: Option.orElse(state.checkedOut, () => ref.branch),
          })),
          ...(run.findings === undefined ? {} : { findings: run.findings }),
          ...Option.match(repositoryFor(run.slot), {
            onNone: () => ({}),
            onSome: (namedRepository) => ({ namedRepository }),
          }),
        }),
      )
      if (Exit.isFailure(answer) || Option.isNone(answer.value)) return
      const found = answer.value.value
      yield* update((emit) => {
        const holder = holderOf(run)
        if (holder === undefined) return
        switch (found._tag) {
          case "Gone":
            emit({ _tag: "OutputsWithdrawn", block: holder.id })
            recordAt(holder.index).run = undefined
            break
          case "Changed":
            break
          default:
            Function.absurd(found)
        }
        postNotice(holder, found.notice, emit)
      })
    })

  const checkResumed = (runner: Runner): Effect.Effect<void> =>
    Effect.suspend(() => {
      const runsToCheck = new Set(
        Array.from(records.values()).flatMap(({ run }) => (run?.awaitsCheck === true ? [run] : [])),
      )
      if (runsToCheck.size === 0) return Effect.void
      for (const run of runsToCheck) run.awaitsCheck = false
      return Effect.flatMap(runBase, (base) => {
        const env: RunEnv = Object.fromEntries(base)
        return Effect.forEach(
          runsToCheck,
          (run) => Effect.forkIn(checkRun(run, runner, env), scope),
          {
            discard: true,
          },
        )
      })
    })

  return { checkResumed }
}
