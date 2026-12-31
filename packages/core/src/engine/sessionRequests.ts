import type { BlockId, Roots } from "@runbooks/blocks-core/contract"
import type { DateTime, Effect, PubSub, Scope, Semaphore } from "effect"
import type { ConfiguredNode } from "../document/document.ts"
import type { Credentials } from "./credentials.ts"
import type { Form } from "./form.ts"
import type {
  EditedFiles,
  EngineEvent,
  InstructionModeOn,
  InstructionModeRequest,
  Origin,
  UnknownBlock,
  UnknownSession,
  WrongClass,
} from "./protocol.ts"
import type { BlockRecord, HeldRunbook, Run, Runner, Slot } from "./session.ts"
import type { SessionNextFiles } from "./sessionNextFiles.ts"
import type { SessionReads } from "./sessionReads.ts"
import { type Asked, makeAsked } from "./sessionRequests/asked.ts"
import { makeAsks } from "./sessionRequests/asks.ts"
import { makeRequestChanges, type RequestChanges } from "./sessionRequests/changes.ts"
import { type Commands, makeCommands } from "./sessionRequests/commands.ts"
import type { EnterValues } from "./sessionRequests/enterValues.ts"
import { makeNewWaits } from "./sessionRequests/newWaits.ts"
import { makeRequestOrder, type RequestsInOrder } from "./sessionRequests/order.ts"
import { makePresses } from "./sessionRequests/presses.ts"
import { makeRefusals } from "./sessionRequests/refusals.ts"
import { makeOpenRequests, type OpenRequests } from "./sessionRequests/requests.ts"
import { type ApprovalCommands, makeApprovalCommands } from "./sessionRequests/resolveApproval.ts"
import { makeRunCommands, type RunCommands } from "./sessionRequests/runBlock.ts"
import { makeWaits, type Waits } from "./sessionRequests/waits.ts"
import type { RunsHost, SessionRuns } from "./sessionRuns.ts"

export interface RequestsHost
  extends
    Pick<SessionReads, "inOnePass" | "readingAs">,
    Pick<
      SessionReads,
      | "formNowAt"
      | "submitStateOf"
      | "readFormAt"
      | "signInFormAt"
      | "formSourcesOf"
      | "rolesOfCredential"
      | "rolesNeededBy"
      | "ignoresTargetsOf"
      | "outputsPublished"
      | "hiddenAt"
      | "renderingRead"
      | "stillRendering"
      | "unsubmittedReadBy"
      | "unsubmittedFor"
      | "reviewFor"
      | "blockersOf"
      | "usersRunning"
      | "asRefused"
      | "waitsOf"
      | "notReady"
      | "statusOf"
      | "canRunAs"
      | "repositoryFor"
      | "readsFor"
      | "readsOf"
      | "upstreamOf"
      | "formsReadThrough"
    >,
    Pick<SessionRuns, "runReadsOf" | "start" | "stop">,
    Pick<
      SessionNextFiles,
      "keptVersion" | "nextFilesFor" | "takeKept" | "acceptsOf" | "failedCheck"
    > {
  readonly options: {
    readonly opener: Origin
    readonly roots: Roots
    readonly agents: Effect.Effect<{ readonly access: boolean; readonly confirm: boolean }>
    readonly editedFiles: Effect.Effect<EditedFiles>
  }
  readonly scope: Scope.Scope
  readonly lock: Pick<Semaphore.Semaphore, "withPermit">
  readonly diskReads: Pick<Semaphore.Semaphore, "withPermit">
  readonly closing: () => boolean
  readonly earlierChangesOf: RunsHost["earlierChangesOf"]
  readonly notClosing: Effect.Effect<void, UnknownSession>
  readonly takenNow: (request: InstructionModeRequest) => Effect.Effect<void, InstructionModeOn>
  readonly runbook: () => Pick<
    HeldRunbook,
    "slots" | "blockIndices" | "credentialSlotAt" | "fileHashes" | "scriptBlocks" | "copy"
  >
  readonly documentsTaken: () => number
  readonly byId: (block: BlockId) => Effect.Effect<Slot, UnknownBlock>
  readonly taskSlot: (block: BlockId) => Effect.Effect<Slot, UnknownBlock | WrongClass>
  readonly formOrTaskSlot: (block: BlockId) => Effect.Effect<Slot, UnknownBlock | WrongClass>
  readonly records: ReadonlyMap<
    number,
    Pick<BlockRecord, "request"> &
      Readonly<Pick<BlockRecord, "form" | "nextRun" | "nextFiles" | "entered">>
  >
  readonly recordAt: (
    index: number,
  ) => Pick<BlockRecord, "request"> & Readonly<Pick<BlockRecord, "run" | "form" | "markedDone">>
  readonly runAt: (index: number) => Run | undefined
  readonly credentials: Pick<
    Credentials,
    "stateOf" | "shown" | "shownAction" | "refusal" | "act" | "recheck" | "waitingFor"
  >
  readonly startingOver: ReadonlySet<BlockId>
  readonly changed: PubSub.PubSub<void>
  readonly trustedRunner: () => Runner | undefined
  readonly update: <A>(
    change: (emit: (event: EngineEvent) => void, at: DateTime.Utc) => A,
    by?: Origin,
  ) => Effect.Effect<A>
  readonly rendersEnd: (rendering: () => boolean) => Effect.Effect<void>
  readonly readMissing: <A>(
    form: number,
    fields: ReadonlyArray<string>,
    read: (missing: ReadonlySet<string>) => A,
  ) => A
  readonly propsKeyOf: (node: ConfiguredNode) => string
  readonly submitForm: (index: number, last: Form, by: Origin | undefined) => void
  readonly reset: (slot: Slot) => Effect.Effect<Effect.Effect<void>>
  readonly enterValues: EnterValues
}

export interface SessionRequests
  extends
    Pick<OpenRequests, "requestOf" | "approvalOf" | "askingOf">,
    Pick<Waits, "liveWaits" | "letThroughWaits" | "checkingSignIns" | "pendingRunOf">,
    Pick<Asked, "overtakeWaits">,
    Pick<
      RequestChanges,
      "withdrawAtReload" | "approvalChanges" | "askingChanges" | "renewedApprovals" | "denyAll"
    >,
    RunCommands,
    ApprovalCommands,
    Commands,
    RequestsInOrder {}

export const makeRequests = (host: RequestsHost): SessionRequests => {
  const requests = makeOpenRequests(host)
  const waits = makeWaits({ ...host, ...requests })
  const presses = makePresses(host)
  const newWaits = makeNewWaits({ ...host, ...waits, ...presses })
  const asked = makeAsked({ ...host, ...waits })
  const asks = makeAsks({ ...host, ...requests, ...asked })
  const refusals = makeRefusals({ ...host, ...presses })
  const changes = makeRequestChanges({ ...host, ...requests, ...waits, ...asked })
  const made = { ...host, ...requests, ...waits, ...newWaits, ...asked, ...asks, ...refusals }
  const runs = makeRunCommands({ ...made, ...presses })
  const approvals = makeApprovalCommands({ ...made, ...changes })
  const commands = makeCommands({ ...made, ...changes })
  const inOrder = makeRequestOrder({ ...host, ...requests, ...newWaits })
  return {
    ...inOrder,
    ...requests,
    ...waits,
    ...asked,
    ...changes,
    ...runs,
    ...approvals,
    ...commands,
  }
}
