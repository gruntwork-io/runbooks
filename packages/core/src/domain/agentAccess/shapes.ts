import { Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"

export const AgentListenerView = Schema.Union([
  Schema.TaggedStruct("NotListening", {}),
  Schema.TaggedStruct("Listening", { url: Schema.String, headersFile: Schema.String }),
  Schema.TaggedStruct("CannotListen", { reason: Schema.String }),
])
export type AgentListenerView = typeof AgentListenerView.Type

export const AGENT_ACTIONS = [
  "OpenSession",
  "CloseSession",
  "SetValues",
  "ConfirmValues",
  "RunBlock",
  "CancelBlock",
  "ResetBlock",
  "ActOnCredential",
] as const

export const AgentAction = Schema.Struct({
  command: Schema.Literals(AGENT_ACTIONS),
  block: Schema.NullOr(BlockId),
})
export type AgentAction = typeof AgentAction.Type

export const AgentAccessState = Schema.Struct({
  listener: AgentListenerView,
  agent: Schema.NullOr(Schema.Struct({ lastAction: Schema.NullOr(AgentAction) })),
})
export type AgentAccessState = typeof AgentAccessState.Type
