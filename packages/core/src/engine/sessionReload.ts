import type { BlockId } from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { Effect, PubSub, Semaphore } from "effect"
import type { BlockNode, DocumentHash } from "../document/document.ts"
import type { RunbookFolderRead } from "../document/files.ts"
import type { Credentials } from "./credentials.ts"
import type { CredentialStore } from "./credentialStore.ts"
import type { Form } from "./form.ts"
import type {
  EngineEvent,
  FieldView,
  TrustState,
  UnknownBlock,
  UnknownSession,
  ViewDataView,
} from "./protocol.ts"
import type { Saving } from "./saving.ts"
import type {
  BlockRecord,
  HeldRunbook,
  ParsedRunbook,
  ReloadBy,
  Run,
  SessionWorkShape,
  Slot,
} from "./session.ts"
import type { SessionNextFiles } from "./sessionNextFiles.ts"
import type { SessionReads } from "./sessionReads.ts"
import type { SessionRequests } from "./sessionRequests.ts"
import { type HeldReload, makeHeldReload } from "./sessionReload/held.ts"
import { makeNamedFiles } from "./sessionReload/namedFiles.ts"
import { makeRereading, type Rereading } from "./sessionReload/read.ts"
import { makeTaking, type Taking } from "./sessionReload/take.ts"

export interface ReloadHost
  extends
    Pick<SessionReads, "inOnePass" | "statusOf" | "formNowAt" | "formSourcesOf">,
    Pick<SessionNextFiles, "unkeep">,
    Pick<SessionRequests, "withdrawAtReload"> {
  readonly options: {
    readonly registry: Registry
    readonly appVersion: string
    readonly reloadsOnSave: boolean
  }
  readonly lock: Pick<Semaphore.Semaphore, "withPermit">
  readonly diskReads: Pick<Semaphore.Semaphore, "withPermit">
  readonly closing: () => boolean
  readonly notClosing: Effect.Effect<void, UnknownSession>
  readonly runbook: () => HeldRunbook
  readonly setRunbook: (next: HeldRunbook) => void
  readonly copyAfter: (read: RunbookFolderRead | undefined) => HeldRunbook["copy"]
  readonly readNext: (next: ParsedRunbook) => Effect.Effect<{
    readonly taken: HeldRunbook
    readonly forms: ReadonlyMap<number, Form>
  }>
  readonly byId: (block: BlockId) => Effect.Effect<Slot, UnknownBlock>
  readonly records: Map<number, BlockRecord>
  readonly recordAt: (index: number) => Pick<BlockRecord, "onDisk" | "viewData" | "viewDataStarted">
  readonly runAt: (index: number) => Run | undefined
  readonly startingOver: Pick<ReadonlySet<BlockId>, "size">
  readonly credentials: Pick<Credentials, "reload" | "storeSizes">
  readonly store: Pick<CredentialStore, "useBlocks">
  readonly saving: Pick<Saving, "startOver" | "storeSizes">
  readonly trustState: () => TrustState
  readonly trustAfterReload: (
    takenFor: ReloadBy | "person",
    hashChanged: boolean,
    next: DocumentHash,
  ) => void
  readonly viewDataAskOf: (
    node: BlockNode,
  ) => ViewDataView | { readonly _tag: "Ask"; readonly key: string } | "rendering" | undefined
  readonly logFields: (
    slot: Slot,
    fields: ReadonlyArray<FieldView>,
    emit: (event: EngineEvent) => void,
  ) => void
  readonly update: <A>(change: (emit: (event: EngineEvent) => void) => A) => Effect.Effect<A>
  readonly changed: PubSub.PubSub<void>
  readonly tally: Pick<SessionWorkShape, "reloaded">
}

export interface SessionReload
  extends
    Pick<HeldReload, "heldChanges" | "runbookOnDiskChanges" | "reloadView">,
    Pick<Taking, "documentsTaken" | "isReloading">,
    Rereading {}

export const makeReload = (host: ReloadHost): SessionReload => {
  const named = makeNamedFiles(host)
  const held = makeHeldReload(host)
  const taking = makeTaking({ ...host, ...named, ...held })
  const rereading = makeRereading({ ...host, ...named, ...held, ...taking })
  return { ...held, ...taking, ...rereading }
}
