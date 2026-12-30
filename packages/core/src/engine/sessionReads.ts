import type { BlockId } from "@runbooks/blocks-core/contract"
import type { EnvPrefix } from "@runbooks/blocks-core/given"
import type { Credentials } from "./credentials.ts"
import type { LinkLookup } from "./linked.ts"
import type {
  BlockRecord,
  FormValues,
  HeldRunbook,
  Run,
  SessionWorkShape,
  WaitingRun,
} from "./session.ts"
import { type BlockerReads, makeBlockerReads } from "./sessionReads/blockers.ts"
import { type ConditionsRead, makeConditionsRead } from "./sessionReads/conditions.ts"
import { type FormReads, makeFormReads } from "./sessionReads/forms.ts"
import { type InputReads, makeInputReads } from "./sessionReads/inputs.ts"
import { makeOutputReads, type OutputReads } from "./sessionReads/outputs.ts"
import { makePass, type ReadPass } from "./sessionReads/pass.ts"
import { makeRunReads, type RunReads } from "./sessionReads/runReads.ts"
import { makeSignInReads, type SignInReads } from "./sessionReads/signIns.ts"
import { makeStatusReads, type StatusReads } from "./sessionReads/status.ts"

export interface ReadsHost {
  readonly options: {
    readonly formValues: FormValues
    readonly machineLoginTargets: "check" | "ignore"
    readonly envPrefixes: ReadonlyMap<BlockId, EnvPrefix>
  }
  readonly tally: Omit<SessionWorkShape, "reloaded">
  readonly runbook: () => Pick<
    HeldRunbook,
    | "document"
    | "slots"
    | "slotAt"
    | "blockIndices"
    | "credentialSlotAt"
    | "enclosing"
    | "reachingPrefill"
    | "texts"
    | "fileBytes"
    | "copy"
  >
  readonly records: ReadonlyMap<
    number,
    Readonly<Pick<BlockRecord, "run" | "form" | "published" | "entered">>
  >
  readonly runAt: (index: number) => Run | undefined
  readonly credentials: Pick<
    Credentials,
    "stateOf" | "comesBack" | "waitingFor" | "shown" | "outputs" | "savedOutputs" | "roleEnv"
  >
  readonly trusted: () => boolean
  readonly instructionMode: () => boolean
  readonly liveWaits: (
    block: BlockId,
  ) => ReadonlyArray<Pick<WaitingRun, "startsItself" | "unsubmitted">>
  readonly renderOfValue: (index: number) => LinkLookup["render"]
}

export interface SessionReads
  extends
    Pick<ReadPass, "inOnePass" | "readingAs" | "readsAPress" | "outputsMoved">,
    Pick<
      FormReads,
      | "formNowAt"
      | "submitStateOf"
      | "readFormAt"
      | "signInFormAt"
      | "readsLive"
      | "valueSourcesOf"
      | "formSourcesOf"
      | "fillSourcesOf"
    >,
    Pick<
      SignInReads,
      | "rolesOfCredential"
      | "rolesNeededBy"
      | "ignoresTargetsOf"
      | "credentialRequestOf"
      | "credentialSecretsOf"
      | "credentialInstructionOf"
    >,
    Pick<
      OutputReads,
      | "outputsPublished"
      | "outputsAsRead"
      | "outputRead"
      | "referenceReaderOf"
      | "derivedOutputs"
      | "readsAsSubmitted"
      | "earlierRunOf"
      | "keptAt"
    >,
    Pick<ConditionsRead, "mayHide" | "conditionMetAt" | "hiddenAt" | "hiddenByAt">,
    Pick<
      InputReads,
      | "emptyInputsIn"
      | "renderingRead"
      | "stillRendering"
      | "unsubmittedReadBy"
      | "unsubmittedFor"
      | "unsubmittedHolding"
      | "reviewFor"
    >,
    BlockerReads,
    Pick<StatusReads, "waitsOf" | "notReady" | "statusOf" | "lifecycleStatusOf">,
    Pick<StatusReads, "canRunAs" | "keptDone">,
    RunReads {}

export const makeReads = (host: ReadsHost): SessionReads => {
  const pass = makePass(host)
  const forms = makeFormReads({
    ...host,
    ...pass,
    outputsAsRead: (slot, formAt) => outputs.outputsAsRead(slot, formAt),
    earlierRunOf: (slot) => outputs.earlierRunOf(slot),
    declaresSensitive: (slot, key) => outputs.declaresSensitive(slot, key),
  })
  const signIns = makeSignInReads({ ...host, ...forms })
  const outputs = makeOutputReads({
    ...host,
    ...pass,
    ...forms,
    ...signIns,
    statusOf: (slot) => status.statusOf(slot),
    notReady: (slot) => status.notReady(slot),
  })
  const conditions = makeConditionsRead({ ...host, ...forms, ...outputs })
  const inputs = makeInputReads({
    ...host,
    ...pass,
    ...forms,
    ...signIns,
    ...outputs,
    ...conditions,
  })
  const blockers = makeBlockerReads({
    ...host,
    ...pass,
    ...forms,
    ...signIns,
    ...outputs,
    ...inputs,
    isDone: (index) => status.isDone(index),
  })
  const status = makeStatusReads({
    ...host,
    ...pass,
    ...forms,
    ...signIns,
    ...conditions,
    ...inputs,
    ...blockers,
  })
  const runReads = makeRunReads({ ...host, ...forms, ...outputs, ...conditions })
  return {
    ...pass,
    ...forms,
    ...signIns,
    ...outputs,
    ...conditions,
    ...inputs,
    ...blockers,
    ...status,
    ...runReads,
  }
}
