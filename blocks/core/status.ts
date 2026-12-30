import { Schema } from "effect"
import { BlockId, Capability, CredentialError, TaskError } from "./contract.ts"

export const Blocker = Schema.Union([
  Schema.TaggedStruct("WaitingFor", { block: BlockId, capability: Capability }),
  Schema.TaggedStruct("Unsubmitted", { block: BlockId }),
  Schema.TaggedStruct("Untrusted", {}),
  Schema.TaggedStruct("EmptyInput", { block: BlockId, input: Schema.String }),
  Schema.TaggedStruct("Exclusive", {
    block: BlockId,
    runsAlone: Schema.Literals(["running", "waiting"]),
  }),
  Schema.TaggedStruct("TargetUnreachable", {
    block: BlockId,
    role: Schema.String,
    label: Schema.optionalKey(Schema.String),
    noun: Schema.optionalKey(Schema.String),
    why: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  }),
]).annotate({ identifier: "Blocker" })
export type Blocker = typeof Blocker.Type

export const Outcome = Schema.Literals(["success", "warning"])
export type Outcome = typeof Outcome.Type

export const BlockStatus = Schema.Union([
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Blocked", { by: Schema.NonEmptyArray(Blocker) }),
  Schema.TaggedStruct("NeedsInput", { fields: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Running", {}),
  Schema.TaggedStruct("Done", {
    outcome: Outcome,
    exitCode: Schema.optionalKey(Schema.Int),
    optional: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("Failed", { error: Schema.Union([TaskError, CredentialError]) }),
  Schema.TaggedStruct("Misconfigured", {}),
]).annotate({ identifier: "BlockStatus" })
export type BlockStatus = typeof BlockStatus.Type

export const finishesSessionWith = (outcome: Outcome): boolean => outcome === "success"

export const foldedFindings = <F>(
  status: BlockStatus | undefined,
  findings: F | undefined,
): F | undefined =>
  (status?._tag === "Done" && status.outcome === "success") || status?._tag === "Running"
    ? findings
    : undefined
