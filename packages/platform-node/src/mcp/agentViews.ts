import { Effect, Predicate, Schema, Struct } from "effect"
import type { Rpc } from "effect/rpc"
import { markedInvisible } from "@runbooks/core/document/invisible"
import { fitPlan } from "@runbooks/core/domain/plan/summary"
import {
  type BlockSummary,
  BlockedRun,
  type BlockView,
  type EngineCommand,
  EngineEvent,
  EventEnvelope,
  EventPage,
  ifClass,
  LIMITS,
  Opened,
  OpenResult,
  DocumentBlock,
  DocumentView,
  type PlanView,
  Refusal,
  RefusedRun,
  RunBlock,
  RunResult,
  SessionView,
  ShownChanged,
  ShownView,
  viewDataFits,
  ViewDataRead,
  ViewDataView,
} from "@runbooks/core/protocol"
import { approvalForAgent, credentialApprovalForAgent, stateForAgent } from "./agentCredential.ts"
import type { AgentCommand } from "./contract.ts"

const ViewDataState = ViewDataView.mapMembers((members) =>
  members.map((member) => (member === ViewDataRead ? Schema.TaggedStruct("Read", {}) : member)),
).annotate({ identifier: "ViewDataState" })

const AgentShownView = ShownView.mapFields(
  (fields) => ({
    ...Struct.omit(fields, ["descriptionTree"]),
    viewData: Schema.optionalKey(ViewDataState),
  }),
  { unsafePreserveChecks: true },
)

const AgentDocumentView = DocumentView.mapFields((fields) => ({
  ...fields,
  blocks: Schema.Array(
    DocumentBlock.mapMembers((members) =>
      members.map((member) =>
        member.mapFields((block) => Struct.omit(block, ["descriptionTree"]), {
          unsafePreserveChecks: true,
        }),
      ),
    ),
  ),
}))

const AgentSessionView = SessionView.mapFields((fields) => ({
  ...fields,
  shown: Schema.Array(AgentShownView),
}))

const AgentOpenResult = OpenResult.mapMembers((members) =>
  members.map((member) =>
    member === Opened ? Schema.TaggedStruct("Opened", { session: AgentSessionView }) : member,
  ),
)

const AgentRefusal = Refusal.mapMembers((members) =>
  members.map((member) =>
    member === BlockedRun ? Schema.TaggedStruct("Blocked", { by: BlockedRun.fields.by }) : member,
  ),
)

const AgentRunResult = RunResult.mapMembers((members) =>
  members.map((member) =>
    member === RefusedRun ? Schema.TaggedStruct("Refused", { reason: AgentRefusal }) : member,
  ),
)

const AgentEventPage = EventPage.mapFields((fields) => ({
  ...fields,
  events: Schema.Array(
    EventEnvelope.mapFields((envelope) => ({
      ...envelope,
      event: EngineEvent.mapMembers((members) =>
        members.map((member) =>
          member === ShownChanged
            ? Schema.TaggedStruct("ShownChanged", { shown: AgentShownView })
            : member,
        ),
      ),
    })),
  ).check(Schema.isMaxLength(LIMITS.maxEventPage)),
}))

export const markedJson = (json: unknown): unknown => {
  if (typeof json === "string") return markedInvisible(json)
  if (Array.isArray(json)) return json.map(markedJson)
  if (!Predicate.isObjectOrArray(json)) return json
  const taken = new Set<string>()
  return Object.fromEntries(
    Object.entries(json).map(([key, value]) => {
      const mark = markedInvisible(key)
      let name = mark
      for (let n = 2; taken.has(name); n++) name = `${mark} (${n})`
      taken.add(name)
      return [name, markedJson(value)]
    }),
  )
}

const markedAs = <A>(value: A): A => markedJson(value) as A

const planForAgent = (plan: PlanView): PlanView => ({
  ...plan,
  summary: fitPlan(markedAs(plan.summary), LIMITS.maxPlanChars),
})

const viewDataForAgent = (viewData: ViewDataView): ViewDataView => {
  if (viewData._tag !== "Read") return viewData
  const marked = { ...viewData, data: markedJson(viewData.data) as Schema.Json }
  return viewDataFits(marked) ? marked : { _tag: "TooLarge" }
}

const blockForAgent = (block: BlockView): BlockView => {
  switch (block.class) {
    case "credential":
      return {
        ...block,
        ...(block.credential === undefined ? {} : { credential: stateForAgent(block.credential) }),
        ...(block.approval === undefined
          ? {}
          : { approval: credentialApprovalForAgent(block.approval) }),
      }
    case "display":
    case "form":
      return block.viewData === undefined
        ? block
        : { ...block, viewData: viewDataForAgent(block.viewData) }
    case "task":
      return {
        ...block,
        ...(block.viewData === undefined ? {} : { viewData: viewDataForAgent(block.viewData) }),
        ...(block.plan === undefined ? {} : { plan: planForAgent(block.plan) }),
      }
  }
}

function summaryForAgent(summary: BlockSummary): BlockSummary {
  const credential = ifClass(summary, "credential")
  return credential?.approval === undefined
    ? summary
    : { ...credential, approval: credentialApprovalForAgent(credential.approval) }
}

const sessionForAgent = (session: SessionView): SessionView => ({
  ...session,
  blocks: session.blocks.map(summaryForAgent),
})

const openResultForAgent = (result: OpenResult): OpenResult =>
  result._tag === "Opened" ? { ...result, session: sessionForAgent(result.session) } : result

const eventForAgent = (event: EngineEvent): EngineEvent =>
  event._tag === "CredentialChanged"
    ? { ...event, state: stateForAgent(event.state) }
    : event._tag === "ApprovalRequested"
      ? { ...event, approval: approvalForAgent(event.approval) }
      : event

const eventPageForAgent = (page: EventPage): EventPage => ({
  ...page,
  events: page.events.map((envelope) => ({ ...envelope, event: eventForAgent(envelope.event) })),
})

export type SuccessOf<C extends AgentCommand> = Rpc.Success<
  Extract<EngineCommand, { readonly _tag: C }>
>

/** `encode` takes the command's own success, so a schema that requires a key the success hasn't fails the typecheck. */
export interface AgentResult<Success> {
  readonly schema?: Schema.Codec<any, unknown>
  readonly encode?: (success: Success) => Effect.Effect<unknown, Schema.SchemaError>
  readonly project?: (success: Success) => Success
}

const encodedAs = <A>(schema: Schema.Codec<A, unknown>) => ({
  schema,
  encode: (success: A) => Schema.encodeEffect(Schema.toCodecJson(schema))(success),
})

export const AGENT_PAYLOADS: { readonly [C in AgentCommand]?: Schema.Codec<unknown, unknown> } = {
  RunBlock: RunBlock.payloadSchema.mapFields(Struct.omit(["submit", "follows", "values"])),
}

export const AGENT_RESULTS: { readonly [C in AgentCommand]?: AgentResult<SuccessOf<C>> } = {
  OpenSession: { ...encodedAs(AgentOpenResult), project: openResultForAgent },
  GetSession: { ...encodedAs(AgentSessionView), project: sessionForAgent },
  GetDocument: encodedAs(AgentDocumentView),
  RunBlock: encodedAs(AgentRunResult),
  ReadEvents: { ...encodedAs(AgentEventPage), project: eventPageForAgent },
  GetBlock: { project: blockForAgent },
  WaitForBlock: { project: (waited) => ({ ...waited, block: blockForAgent(waited.block) }) },
}
