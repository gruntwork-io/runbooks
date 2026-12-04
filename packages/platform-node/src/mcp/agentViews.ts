/**
 * What an agent's tools give of a block's view data, where it differs from
 * what a window gets (`ViewDataView`):
 *
 * - A session's view (open_session, get_session) and its events
 *   (read_events) give each block's view data's state only, a `Read`
 *   without its `data` (`ViewDataState`): each carries every block's, and
 *   one block's data may be hundreds of KB, which a session of several
 *   would carry past MCP's bound on a result. get_block gives it whole.
 * - get_block and wait_for_block give it with each string in its data
 *   marked (`markedInvisible`): a block's data holds what it read as it
 *   is, such as a folder's name on disk, and a window marks it where it
 *   draws it. Marks make data longer: marked data past
 *   `LIMITS.maxViewDataChars` as JSON is `TooLarge`, as the engine keeps
 *   none past it.
 */
import { Schema } from "effect"
import { markedInvisible } from "@runbooks/core/document/invisible"
import {
  type BlockView,
  EngineEvent,
  EventEnvelope,
  EventPage,
  LIMITS,
  Opened,
  OpenResult,
  SessionView,
  ShownChanged,
  ShownView,
  ViewDataRead,
  ViewDataView,
} from "@runbooks/core/protocol"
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

/** `ShownView` with its view data's state only (`ViewDataState`). */
const AgentShownView = ShownView.mapFields(
  (fields) => ({ ...fields, viewData: Schema.optionalKey(ViewDataState) }),
  // The same check: what it checks, the markdown and the props, is the same.
  { unsafePreserveChecks: true },
)
type AgentShownView = typeof AgentShownView.Type

const AgentSessionView = SessionView.mapFields((fields) => ({
  ...fields,
  shown: Schema.Array(AgentShownView),
}))
type AgentSessionView = typeof AgentSessionView.Type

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

/** `shown` with its view data's state only. */
const shownForAgent = ({ viewData, ...shown }: ShownView): AgentShownView =>
  viewData === undefined
    ? shown
    : { ...shown, viewData: viewData._tag === "Read" ? { _tag: "Read" } : viewData }

const sessionForAgent = (session: SessionView): AgentSessionView => ({
  ...session,
  shown: session.shown.map(shownForAgent),
})

/** `data` with each string in it marked. Its keys are its block's schema's field names. */
const markedData = (data: unknown): unknown => {
  if (typeof data === "string") return markedInvisible(data)
  if (Array.isArray(data)) return data.map(markedData)
  if (typeof data === "object" && data !== null)
    return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, markedData(value)]))
  return data
}

/** `viewData` with each string of its data marked, or `TooLarge` once marks take it past the bound. */
const viewDataForAgent = (viewData: ViewDataView): ViewDataView => {
  if (viewData._tag !== "Read") return viewData
  const data = markedData(viewData.data) as Schema.Json
  return JSON.stringify(data).length <= LIMITS.maxViewDataChars
    ? { _tag: "Read", data }
    : { _tag: "TooLarge" }
}

/** `block` with its view data marked (`viewDataForAgent`). A credential block reads none. */
const blockForAgent = (block: BlockView): BlockView => {
  switch (block.class) {
    case "credential":
      return block
    case "display":
    case "form":
    case "task":
      return block.viewData === undefined
        ? block
        : { ...block, viewData: viewDataForAgent(block.viewData) }
  }
}

/** What a tool gives of its command's success: `project` of it, encoded with `schema` when the tool's differs. */
interface AgentResult {
  readonly schema?: Schema.Codec<unknown, unknown>
  readonly project: (success: unknown) => unknown
}

const resultOf = <A>(
  project: (success: A) => unknown,
  schema?: Schema.Codec<unknown, unknown>,
): AgentResult => ({
  // Each tool's success is its command's, as EngineProtocol has it.
  project: project as (success: unknown) => unknown,
  ...(schema === undefined ? {} : { schema }),
})

/** Each tool whose result differs from its command's success, as the module's comment says. */
export const AGENT_RESULTS: Partial<Record<AgentCommand, AgentResult>> = {
  OpenSession: resultOf(
    (result: OpenResult) =>
      result._tag === "Opened" ? { ...result, session: sessionForAgent(result.session) } : result,
    AgentOpenResult as Schema.Codec<unknown, unknown>,
  ),
  GetSession: resultOf(sessionForAgent, AgentSessionView as Schema.Codec<unknown, unknown>),
  ReadEvents: resultOf(
    (page: EventPage) => ({
      ...page,
      events: page.events.map((envelope) =>
        envelope.event._tag === "ShownChanged"
          ? {
              ...envelope,
              event: { ...envelope.event, shown: shownForAgent(envelope.event.shown) },
            }
          : envelope,
      ),
    }),
    AgentEventPage as Schema.Codec<unknown, unknown>,
  ),
  GetBlock: resultOf(blockForAgent),
  WaitForBlock: resultOf((waited: { readonly block: BlockView; readonly timedOut: boolean }) => ({
    ...waited,
    block: blockForAgent(waited.block),
  })),
}
