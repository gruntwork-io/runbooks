import type { BlockId, Roots } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { Effect, Scope, Semaphore } from "effect"
import type { Credentials } from "./credentials.ts"
import type {
  EditedFiles,
  SessionId,
  UnknownBlock,
  UnknownSession,
  WrongClass,
} from "./protocol.ts"
import type { BlockRecord, HeldRunbook, Run, Runner, Slot } from "./session.ts"
import { type Accepting, makeAccepting } from "./sessionNextFiles/autoAccept.ts"
import { makeNextFilesCommands, type NextFilesCommands } from "./sessionNextFiles/commands.ts"
import { makeNextFilesFacts, type NextFilesFacts } from "./sessionNextFiles/facts.ts"
import { type KeptRenders, makeKeptRenders } from "./sessionNextFiles/kept.ts"
import { type ChangedReads, makeChangedReads } from "./sessionNextFiles/readsChanged.ts"
import { makeNextRenders, type NextRenders } from "./sessionNextFiles/render.ts"
import type { SessionReads } from "./sessionReads.ts"
import type { SessionRuns } from "./sessionRuns.ts"

type NextFilesRecord = Pick<
  BlockRecord,
  "nextFiles" | "nextFilesStarted" | "readsChanged" | "held" | "wroteNothing" | "keptElsewhere"
> &
  Readonly<Pick<BlockRecord, "run" | "wrote">>

export interface NextFilesHost
  extends
    Pick<
      SessionReads,
      | "inOnePass"
      | "hiddenAt"
      | "stillRendering"
      | "notReady"
      | "statusOf"
      | "repositoryFor"
      | "readsFor"
      | "walkReads"
      | "readsOf"
      | "sensitiveNameRefusal"
    >,
    Pick<SessionRuns, "wroteAt" | "setWritten" | "turnSeed" | "runReadsOf" | "start"> {
  readonly options: {
    readonly id: SessionId
    readonly roots: Roots
    readonly instructionMode: Effect.Effect<boolean>
    readonly autoAccept: Effect.Effect<boolean>
    readonly editedFiles: Effect.Effect<EditedFiles>
  }
  readonly rendersFolder: string
  readonly scope: Scope.Scope
  readonly lock: Pick<Semaphore.Semaphore, "withPermit">
  readonly closing: () => boolean
  readonly notClosing: Effect.Effect<void, UnknownSession>
  readonly runbook: () => Pick<HeldRunbook, "document" | "slots" | "slotAt" | "credentialSlotAt">
  readonly taskSlot: (block: BlockId) => Effect.Effect<Slot, UnknownBlock | WrongClass>
  readonly records: ReadonlyMap<number, NextFilesRecord>
  readonly recordAt: (index: number) => NextFilesRecord
  readonly runAt: (index: number) => Run | undefined
  readonly credentials: Pick<Credentials, "outputs">
  readonly trusted: () => boolean
  readonly trustedRunner: () => Runner | undefined
  readonly instructionMode: () => boolean
  readonly editedPolicy: () => EditedFiles
  readonly autoAccepting: () => boolean
  readonly update: <A>(change: () => A) => Effect.Effect<A>
  readonly keptDone: (slot: Slot, status: BlockStatus | undefined) => boolean
  readonly readsAny: (index: number, places: ReadonlySet<number>) => boolean
  readonly movedPlaces: ReadonlySet<number>
  readonly nextRenders: Iterable<readonly [number, unknown]>
}

export interface SessionNextFiles
  extends
    Pick<NextFilesFacts, "rendersOutput" | "keptVersion" | "failedCheck">,
    Pick<KeptRenders, "unkeep" | "takeUnkept" | "acceptsOf" | "nextFilesFor" | "takeKept">,
    Pick<KeptRenders, "settleFilesAtStart" | "settleKeptElsewhere">,
    ChangedReads,
    Pick<Accepting, "acceptingChanged">,
    NextRenders,
    NextFilesCommands {}

export const makeNextFiles = (host: NextFilesHost): SessionNextFiles => {
  const facts = makeNextFilesFacts(host)
  const kept = makeKeptRenders({ ...host, ...facts })
  const changed = makeChangedReads({ ...host, ...facts })
  const accepting = makeAccepting({ ...host, ...facts, ...kept })
  const renders = makeNextRenders({ ...host, ...facts, ...kept, ...accepting })
  const commands = makeNextFilesCommands({ ...host, ...facts, ...kept })
  return { ...facts, ...kept, ...changed, ...accepting, ...renders, ...commands }
}
