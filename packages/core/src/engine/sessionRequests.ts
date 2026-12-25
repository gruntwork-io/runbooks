import type { BlockId, Roots, TaskFailed } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { DateTime, Effect, Scope, Semaphore } from "effect"
import type { ConfiguredNode } from "../document/document.ts"
import type { Credentials } from "./credentials.ts"
import type { Form } from "./form.ts"
import type {
  EditedFiles,
  EngineEvent,
  InstructionModeOn,
  InstructionModeRequest,
  NextFilesVersion,
  Origin,
  UnknownBlock,
  UnknownSession,
  WrongClass,
} from "./protocol.ts"
import type { Accepts, BlockRecord, HeldRunbook, KeptRender, Run, Runner, Slot } from "./session.ts"
import type { SessionReads } from "./sessionReads.ts"
import type { SessionRuns } from "./sessionRuns.ts"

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
      | "waitsOf"
      | "notReady"
      | "statusOf"
      | "repositoryFor"
      | "readsFor"
      | "readsOf"
      | "upstreamOf"
      | "formsReadThrough"
    >,
    Pick<SessionRuns, "runReadsOf" | "start" | "stop"> {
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
  readonly credentials: Pick<Credentials, "stateOf" | "shown" | "refusal" | "act" | "recheck">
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
  readonly keptDone: (slot: Slot, status: BlockStatus | undefined) => boolean
  readonly submitForm: (index: number, last: Form, by: Origin | undefined) => void
  readonly reset: (slot: Slot) => Effect.Effect<void>
  readonly keptVersion: (slot: Slot) => NextFilesVersion | undefined
  readonly nextFilesFor: (
    slot: Slot,
    origin: Origin,
    version: NextFilesVersion | undefined,
  ) => Effect.Effect<
    { readonly _tag: "Changed" } | { readonly _tag: "Same"; readonly kept: KeptRender } | undefined
  >
  readonly takeKept: (index: number, render: KeptRender) => boolean
  readonly acceptsOf: (
    index: number,
    render: KeptRender,
    policy: EditedFiles,
    only?: ReadonlySet<string>,
  ) => Accepts
  readonly failedCheck: (slot: Slot) => TaskFailed | undefined
}
