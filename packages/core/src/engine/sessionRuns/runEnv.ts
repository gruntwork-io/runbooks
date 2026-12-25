import {
  type BlockId,
  type GitCredentialRef,
  ifClass,
  type TaskError,
  TaskFailed,
  type TaskInput,
  type TaskReads,
} from "@runbooks/blocks-core/contract"
import { Effect, Option, Result } from "effect"
import { ConfigWarning } from "../../document/configError.ts"
import type { RunbookDocument } from "../../document/document.ts"
import { saidBlock } from "../../domain/boilerplate/said.ts"
import { bugInRunbooks } from "../../errors/bug.ts"
import {
  type BaseEnvironment,
  buildRunEnv,
  credentialFailed,
  credentialSource,
  type EnvConflict,
  type EnvSource,
  ownEnv,
  taskSource,
  withoutNames,
} from "../env.ts"
import { sensitiveNames } from "../nextRun.ts"
import type { RunRoots } from "../roots.ts"
import type { Run, Runnable, Slot } from "../session.ts"
import type { RunsHost } from "../sessionRuns.ts"
import type { RunEvents } from "./events.ts"

export interface RunReadsTaken {
  readonly at: RunRoots
  readonly reads: TaskReads
  readonly refused: Result.Result<TaskFailed | undefined, unknown>
  readonly sensitive: ReadonlySet<string>
  readonly roleIds: ReadonlyMap<BlockId, ReadonlyMap<string, string>>
}

export type RunEnvBuilt = Pick<TaskInput, "env" | "envSources">

const signInNamesOf = (document: RunbookDocument): ReadonlySet<string> =>
  new Set(document.blocks.flatMap(({ block }) => ifClass(block, "credential")?.envNames ?? []))

interface RunEnvsHost
  extends
    Pick<RunsHost, "options" | "runbook" | "runAt" | "credentials" | "update">,
    Pick<RunsHost, "readsFor" | "repositoryFor" | "referenceReaderOf" | "sensitiveNameRefusal">,
    Pick<RunEvents, "sayPathNotRead"> {}

export interface RunEnvs {
  readonly runBase: Effect.Effect<BaseEnvironment>
  readonly runReadsOf: (slot: Slot, runnable: Runnable) => RunReadsTaken
  readonly envSourcesFor: (
    slot: Slot,
    roleIds: RunReadsTaken["roleIds"],
  ) => Effect.Effect<ReadonlyArray<EnvSource>>
  readonly gitCredentialFor: (
    slot: Slot,
  ) => Effect.Effect<Option.Option<GitCredentialRef>, TaskFailed>
  readonly runEnv: (
    run: Run,
    runnable: Runnable,
    sources: ReadonlyArray<EnvSource>,
    reads: TaskReads,
    sensitive: ReadonlySet<string>,
  ) => Effect.Effect<RunEnvBuilt, TaskError>
}

export const makeRunEnvs = (host: RunEnvsHost): RunEnvs => {
  const { roots, baseEnvironment, freshPath } = host.options
  const { runbook, runAt, credentials, update, readsFor, repositoryFor } = host
  const { referenceReaderOf, sensitiveNameRefusal, sayPathNotRead } = host

  const runBase = Effect.map(baseEnvironment, (base) =>
    withoutNames(base, signInNamesOf(runbook().document)),
  )

  const envSourcesFor = (
    slot: Slot,
    roleIds: ReadonlyMap<BlockId, ReadonlyMap<string, string>>,
  ): Effect.Effect<ReadonlyArray<EnvSource>> =>
    Effect.forEach(slot.node.shared.envFrom ?? [], ({ id: block }) => {
      const target = runbook().slots.find((candidate) => candidate.id === block)
      const credential =
        target === undefined ? undefined : runbook().credentialSlotAt.get(target.index)
      const roles = roleIds.get(block)
      if (target !== undefined && credential !== undefined && roles !== undefined)
        return Effect.succeed(
          credentialSource(block, credential.block, credentials.handle(target.index), roles),
        )
      const state = target === undefined ? undefined : runAt(target.index)?.state
      return state?._tag === "Done"
        ? Effect.succeed(taskSource(block, state.env))
        : bugInRunbooks(`the envFrom source ${block} was not done when a run started`)
    })

  const gitCredentialFor = (
    slot: Slot,
  ): Effect.Effect<Option.Option<GitCredentialRef>, TaskFailed> => {
    const wait = slot.waits.find(({ blocker }) => blocker.capability === "git-credential")
    const credential = wait === undefined ? undefined : runbook().credentialSlotAt.get(wait.target)
    const map = credential?.block.gitCredential
    if (wait === undefined || credential === undefined || map === undefined)
      return Effect.succeed(Option.none())
    const block = credential.id
    return credentials.handle(wait.target).env.pipe(
      Effect.mapError((error) => credentialFailed(block, error, "its git credential")),
      Effect.map(({ values }) => {
        const given = values.filter(({ to }) => to.includes("env"))
        return Option.map(map(new Map(given.map(({ name, value }) => [name, value]))), (ref) => ({
          block,
          ...ref,
        }))
      }),
    )
  }

  const conflictWarning = (slot: Slot, { name, earlier, later, removed }: EnvConflict) =>
    new ConfigWarning({
      code: "envConflict",
      message: removed
        ? `${name} from ${earlier} is left out, as ${later}, later in envFrom, sets its own login and gives no ${name}.`
        : `${name} is set by both ${earlier} and ${later} in envFrom. The run gets ${later}'s, the later one.`,
      location: {
        file: runbook().document.file,
        span: slot.node.span,
        block: saidBlock({
          tag: slot.node.tag,
          ...(slot.node.idAsWritten === undefined ? {} : { id: slot.node.idAsWritten }),
        }),
        prop: "envFrom",
      },
    })

  const runEnv = (
    run: Run,
    runnable: Runnable,
    sources: ReadonlyArray<EnvSource>,
    reads: TaskReads,
    sensitive: ReadonlySet<string>,
  ) =>
    runnable.node.block.effects.includes("process")
      ? Effect.gen(function* () {
          const notRead = yield* runnable.node.block.freshPath === true
            ? freshPath
            : Effect.succeedNone
          if (Option.isSome(notRead)) yield* sayPathNotRead(run, notRead.value)
          const own = yield* ownEnv(run.slot.node.shared.env ?? {}, reads)
          const base = yield* runBase
          const { env, givenBy, conflicts } = yield* buildRunEnv({ base, sources, own, sensitive })
          if (conflicts.length > 0)
            yield* update((emit) => {
              for (const conflict of conflicts)
                emit({ _tag: "Warning", warning: conflictWarning(run.slot, conflict) })
            })
          return { env, envSources: givenBy }
        })
      : Effect.succeed<RunEnvBuilt>({ env: {}, envSources: new Map() })

  const runReadsOf = (slot: Slot, runnable: Runnable): RunReadsTaken => {
    const at: RunRoots = { roots, repository: repositoryFor(slot) }
    const reads = readsFor(slot)
    return {
      at,
      reads,
      // A throw from the block is raised in `start`, where the taken render is let go.
      refused: Result.try(() =>
        sensitiveNameRefusal(slot, runnable.node.block, runnable.node.props, reads),
      ),
      sensitive: sensitiveNames(slot.node.shared.env ?? {}, referenceReaderOf(slot)),
      roleIds: new Map(
        (slot.node.shared.envFrom ?? []).flatMap(({ id: block }) => {
          const index = runbook().blockIndices.get(block)
          return index !== undefined && runbook().credentialSlotAt.has(index)
            ? [[block, credentials.roleEnv(index)] as const]
            : []
        }),
      ),
    }
  }

  return { runBase, runReadsOf, envSourcesFor, gitCredentialFor, runEnv }
}
