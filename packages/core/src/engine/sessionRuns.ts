import type { Roots } from "@runbooks/blocks-core/contract"
import type { DateTime, Effect, Option, Scope } from "effect"
import type { Credentials } from "./credentials.ts"
import type { BaseEnvironment, PathNotRead } from "./env.ts"
import type { Written } from "./nextFiles.ts"
import type { EngineEvent, Origin } from "./protocol.ts"
import type { Accepts, BlockRecord, HeldRunbook, Run, Runner, Slot, WaitingRun } from "./session.ts"
import type { SessionReads } from "./sessionReads.ts"

export interface RunsHost extends Pick<
  SessionReads,
  "readsFor" | "repositoryFor" | "repositoryRunOf" | "referenceReaderOf" | "sensitiveNameRefusal"
> {
  readonly options: {
    readonly roots: Roots
    readonly baseEnvironment: Effect.Effect<BaseEnvironment>
    readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
  }
  readonly rendersFolder: string
  readonly scope: Scope.Scope
  readonly runbook: () => Pick<
    HeldRunbook,
    "document" | "slots" | "slotAt" | "blockIndices" | "credentialSlotAt"
  >
  readonly records: ReadonlyMap<number, Pick<BlockRecord, "run" | "wrote">>
  readonly recordAt: (index: number) => Pick<BlockRecord, "run" | "wrote" | "notices">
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
  readonly settleFilesAtStart: (index: number, accepts: Accepts | undefined) => void
  readonly settleKeptElsewhere: (index: number, before: Written | undefined, output: string) => void
  readonly overtakeWaits: (slot: Slot, wait: WaitingRun | undefined) => void
}
