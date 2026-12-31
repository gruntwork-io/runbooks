import type { EarlierChanges, Roots } from "@runbooks/blocks-core/contract"
import type { DateTime, Effect, Option, Scope } from "effect"
import type { Credentials } from "./credentials.ts"
import type { BaseEnvironment, PathNotRead } from "./env.ts"
import type { EngineEvent, Origin } from "./protocol.ts"
import type { BlockRecord, HeldRunbook, Run, Runner, Slot } from "./session.ts"
import type { SessionNextFiles } from "./sessionNextFiles.ts"
import type { SessionReads } from "./sessionReads.ts"
import type { SessionRequests } from "./sessionRequests.ts"
import { makeRunEvents, type RunEvents } from "./sessionRuns/events.ts"
import { makeRunRecords, type RunRecords } from "./sessionRuns/records.ts"
import { makeRunResets, type RunResets } from "./sessionRuns/reset.ts"
import { makeResumedRuns, type ResumedRuns } from "./sessionRuns/resumed.ts"
import { makeRunEnvs, type RunEnvs } from "./sessionRuns/runEnv.ts"
import { makeRunStarts, type RunStarts } from "./sessionRuns/start.ts"
import { makeRunTask } from "./sessionRuns/task.ts"

export interface RunsHost
  extends
    Pick<
      SessionReads,
      | "readsFor"
      | "repositoryFor"
      | "repositoryRunOf"
      | "referenceReaderOf"
      | "sensitiveNameRefusal"
    >,
    Pick<SessionNextFiles, "settleFilesAtStart" | "settleKeptElsewhere">,
    Pick<SessionRequests, "overtakeWaits"> {
  readonly options: {
    readonly roots: Roots
    readonly baseEnvironment: Effect.Effect<BaseEnvironment>
    readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
  }
  readonly rendersFolder: string
  readonly earlierChangesOf: (folder: string) => EarlierChanges | undefined
  readonly keepEarlierChanges: (folder: string, recorded: EarlierChanges) => void
  readonly scope: Scope.Scope
  readonly runbook: () => Pick<
    HeldRunbook,
    "document" | "slots" | "slotAt" | "blockIndices" | "credentialSlotAt"
  >
  readonly records: ReadonlyMap<number, Pick<BlockRecord, "run" | "wrote">>
  readonly recordAt: (
    index: number,
  ) => Pick<
    BlockRecord,
    "run" | "wrote" | "notices" | "form" | "markedDone" | "viewData" | "held" | "wroteNothing"
  >
  readonly runAt: (index: number) => Run | undefined
  readonly credentials: Pick<Credentials, "handle" | "roleEnv">
  readonly trustedRunner: () => Runner | undefined
  readonly update: <A>(
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => A,
    by?: Origin,
  ) => Effect.Effect<A>
  readonly updateRunning: (
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => void,
  ) => Effect.Effect<void>
  readonly finishBy: (slot: Slot, at: DateTime.Utc) => void
}

export interface SessionRuns
  extends
    Pick<RunRecords, "wroteAt" | "setWritten" | "turnSeed">,
    Pick<RunEvents, "logRestored">,
    Pick<RunEnvs, "runReadsOf" | "gitCredentialFor">,
    ResumedRuns,
    RunResets,
    RunStarts {}

export const makeRuns = (host: RunsHost): SessionRuns => {
  const runRecords = makeRunRecords(host)
  const resets = makeRunResets({ ...host, ...runRecords })
  const events = makeRunEvents({ ...host, ...runRecords, ...resets })
  const envs = makeRunEnvs({ ...host, ...events })
  const resumed = makeResumedRuns({ ...host, ...runRecords, ...envs })
  const task = makeRunTask({ ...host, ...runRecords, ...events, ...envs })
  const starts = makeRunStarts({ ...host, ...runRecords, ...envs, ...task })
  return { ...runRecords, ...resets, ...events, ...envs, ...resumed, ...starts }
}
