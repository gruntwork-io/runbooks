/**
 * What an agent's tools give of a result, where it differs from what a
 * window gets (`ViewDataView`):
 *
 * - A session's view (open_session, get_session) and its events
 *   (read_events) give each block's view data's state only, a `Read`
 *   without its `data` (`ViewDataState`): each carries every block's, and
 *   one block's data may be hundreds of KB, which a session of several
 *   would carry past MCP's bound on a result. get_block gives it whole.
 *   Their schemas alone say so: a tool encodes its result with its schema,
 *   which keeps only the keys the schema has.
 * - A session's view, its events and the document give each block's
 *   description as text, without the tree a window draws it from
 *   (`descriptionTree`): an agent reads the text, and the tree is up to 23
 *   times its size, which a few hundred descriptions would carry past MCP's
 *   bound on a result.
 * - Every tool gives each string of its result, and of its error, and each
 *   key, with the characters a reader doesn't see written as code points
 *   (`markedJson`): a runbook's own words, a log, a script, a field's name
 *   and pattern, as well as a block's view data. An agent reads a tag
 *   character (U+E0000 to U+E007F) that no person sees, and what it reads
 *   it may act on. Marks make a result longer, so a result marked is
 *   bounded after (`MCP_LIMITS.maxResultChars`), and view data past
 *   `LIMITS.maxViewDataChars` as JSON, marked, is `TooLarge`, as the
 *   engine keeps none past it.
 * - get_block and wait_for_block give a task's plan (`BlockView.plan`) marked
 *   as every result is, and cut to fit `LIMITS.maxPlanChars` again
 *   (`fitPlan`), its totals whole: its unit's folder, its addresses and its
 *   values are a script's text, and marks make it longer.
 * - get_block, wait_for_block and read_events (`CredentialChanged`) give a
 *   sign-in block's state with its provider's names as lines of a bounded
 *   length, and its warnings cut (`stateForAgent`). Every tool that gives a
 *   sign-in block's approval, and read_events' `ApprovalRequested`, gives
 *   what it asks to act on the same way (`approvalForAgent`).
 */
import { Schema, Struct } from "effect"
import { markedInvisible } from "@runbooks/core/document/invisible"
import { fitPlan } from "@runbooks/core/domain/plan/summary"
import {
  type BlockSummary,
  type BlockView,
  EngineEvent,
  EventEnvelope,
  EventPage,
  LIMITS,
  Opened,
  OpenResult,
  DocumentBlock,
  DocumentView,
  type PlanView,
  SessionView,
  ShownChanged,
  ShownView,
  ViewDataRead,
  ViewDataView,
} from "@runbooks/core/protocol"
import { approvalForAgent, credentialApprovalForAgent, stateForAgent } from "./agentCredential.ts"
import type { AgentCommand } from "./contract.ts"

/** `ViewDataView` as a session's view and its events give it to an agent: a `Read` says only that it read. */
const ViewDataState = ViewDataView.mapMembers((members) =>
  members.map((member) =>
    member === ViewDataRead
      ? /** Its latest read gave data, which get_block gives. */
        Schema.TaggedStruct("Read", {})
      : member,
  ),
).annotate({ identifier: "ViewDataState" })

/** `ShownView` with its view data's state only (`ViewDataState`), and no description tree. */
const AgentShownView = ShownView.mapFields(
  (fields) => ({
    ...Struct.omit(fields, ["descriptionTree"]),
    viewData: Schema.optionalKey(ViewDataState),
  }),
  // The same check: what it checks, the markdown and the props, is the same.
  { unsafePreserveChecks: true },
)

/** `DocumentView` with each block's description as text only. */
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

/**
 * `json`, a tool's result or error as it encodes, with each string in it
 * and each key marked (`markedInvisible`). A mark has no invisible
 * character, so marking twice changes nothing. Two keys that mark alike,
 * `a` with a zero-width space and `a[U+200B]` written out, stay two: the
 * later one's name ends in ` (2)`.
 */
export const markedJson = (json: unknown): unknown => {
  if (typeof json === "string") return markedInvisible(json)
  if (Array.isArray(json)) return json.map(markedJson)
  if (typeof json !== "object" || json === null) return json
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

/** `value`, JSON, with each string in it marked: a string stays a string, so the type holds. */
const markedAs = <A>(value: A): A => markedJson(value) as A

/** `plan` with each string in its summary marked, and the summary cut to fit once more, as marks lengthen it. */
const planForAgent = (plan: PlanView): PlanView => ({
  ...plan,
  summary: fitPlan(markedAs(plan.summary), LIMITS.maxPlanChars),
})

/** `viewData` with each string of its data marked, or `TooLarge` once marks take it past the bound. */
const viewDataForAgent = (viewData: ViewDataView): ViewDataView => {
  if (viewData._tag !== "Read") return viewData
  const data = markedJson(viewData.data) as Schema.Json
  return JSON.stringify(data).length <= LIMITS.maxViewDataChars
    ? { _tag: "Read", data }
    : { _tag: "TooLarge" }
}

/**
 * `block` with its view data marked (`viewDataForAgent`), and a task's plan
 * (`planForAgent`); a credential block's state with its provider's text
 * given as an agent reads it (`stateForAgent`).
 */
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

/** `summary` with a sign-in block's approval given as an agent reads it (`credentialApprovalForAgent`). */
const summaryForAgent = (summary: BlockSummary): BlockSummary =>
  summary.class === "credential" && summary.approval !== undefined
    ? { ...summary, approval: credentialApprovalForAgent(summary.approval) }
    : summary

/** `session` with each block's approval given as an agent reads it (`summaryForAgent`). */
const sessionForAgent = (session: SessionView): SessionView => ({
  ...session,
  blocks: session.blocks.map(summaryForAgent),
})

/** `result` with an opened session's blocks given as `sessionForAgent` gives them. */
const openResultForAgent = (result: OpenResult): OpenResult =>
  result._tag === "Opened" ? { ...result, session: sessionForAgent(result.session) } : result

/**
 * `event` with a credential block's state, and what an approval asks to act
 * on, given as an agent reads them (`stateForAgent`, `approvalForAgent`).
 */
const eventForAgent = (event: EngineEvent): EngineEvent =>
  event._tag === "CredentialChanged"
    ? { ...event, state: stateForAgent(event.state) }
    : event._tag === "ApprovalRequested"
      ? { ...event, approval: approvalForAgent(event.approval) }
      : event

/** `page` with each event as `eventForAgent` gives it. */
const eventPageForAgent = (page: EventPage): EventPage => ({
  ...page,
  events: page.events.map((envelope) => ({ ...envelope, event: eventForAgent(envelope.event) })),
})

/**
 * What a tool gives of its command's success, where it differs: `project`
 * of it, or the success itself, encoded with `schema`, or the command's.
 */
interface AgentResult {
  readonly schema?: Schema.Codec<unknown, unknown>
  readonly project?: (success: unknown) => unknown
}

/** A tool's result encoded with its own schema, which keeps only what that schema has. */
const encodedAs = (schema: Schema.Top): AgentResult => ({
  // Each schema is its command's success's, with fewer keys.
  schema: schema as Schema.Codec<unknown, unknown>,
})

/** A tool's result as `project` gives it. */
const projected = <A>(project: (success: A) => unknown): AgentResult => ({
  // Each tool's success is its command's, as EngineProtocol has it.
  project: project as (success: unknown) => unknown,
})

/** Each tool whose result differs from its command's success, as the module's comment says. */
export const AGENT_RESULTS: Partial<Record<AgentCommand, AgentResult>> = {
  OpenSession: { ...encodedAs(AgentOpenResult), ...projected(openResultForAgent) },
  GetSession: { ...encodedAs(AgentSessionView), ...projected(sessionForAgent) },
  GetDocument: encodedAs(AgentDocumentView),
  ReadEvents: { ...encodedAs(AgentEventPage), ...projected(eventPageForAgent) },
  GetBlock: projected(blockForAgent),
  WaitForBlock: projected((waited: { readonly block: BlockView; readonly timedOut: boolean }) => ({
    ...waited,
    block: blockForAgent(waited.block),
  })),
}
