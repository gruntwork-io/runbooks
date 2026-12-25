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
  readonly liveWaits: (block: BlockId) => ReadonlyArray<Pick<WaitingRun, "unsubmitted">>
  readonly renderOfValue: (index: number) => LinkLookup["render"]
}
