/**
 * What an agent's tools give of a block's view data, where it differs from
 * what a window gets (`ViewDataView`):
 *
 * - A session's view (open_session, get_session) and its events
 *   (read_events) give each block's view data's state only, a `Read`
 *   without its `data` (`ViewDataState`): each carries every block's, and
 *   one block's data may be hundreds of KB, which a session of several
 *   would carry past MCP's bound on a result. get_block gives it whole.
 *   Their schemas alone say so: a tool encodes its result with its schema,
 *   which keeps only the keys the schema has.
 * - get_block and wait_for_block give it with each string in its data
 *   marked (`markedInvisible`): a block's data holds what it read as it
 *   is, such as a folder's name on disk, and a window marks it where it
 *   draws it. Marks make data longer: marked data past
 *   `LIMITS.maxViewDataChars` as JSON is `TooLarge`, as the engine keeps
 *   none past it.
 * - get_block and wait_for_block give a task's plan (`BlockView.plan`) with
 *   each string in it marked the same way: its unit's folder, its
 *   addresses and its values are a script's text. Marks make it longer, so
 *   it is cut to fit `LIMITS.maxPlanChars` again (`fitPlan`), its totals
 *   whole. A task's log and the paths of the files its run touched are
 *   given as they are: the log is the script's output as printed, which
 *   its tool says.
 */
import { Schema } from "effect"
import { markedInvisible } from "@runbooks/core/document/invisible"
import { fitPlan } from "@runbooks/core/domain/plan/summary"
import {
  type BlockView,
  EngineEvent,
  EventEnvelope,
  EventPage,
  LIMITS,
  Opened,
  OpenResult,
  type PlanView,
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

/** `data` with each string in it marked. Its keys are its block's schema's field names. */
const markedData = (data: unknown): unknown => {
  if (typeof data === "string") return markedInvisible(data)
  if (Array.isArray(data)) return data.map(markedData)
  if (typeof data === "object" && data !== null)
    return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, markedData(value)]))
  return data
}

/** `value`, JSON, with each string in it marked: a string stays a string, so the type holds. */
const markedAs = <A>(value: A): A => markedData(value) as A

/** `plan` with each string in its summary marked, and the summary cut to fit once more, as marks lengthen it. */
const planForAgent = (plan: PlanView): PlanView => ({
  ...plan,
  summary: fitPlan(markedAs(plan.summary), LIMITS.maxPlanChars),
})

/** `viewData` with each string of its data marked, or `TooLarge` once marks take it past the bound. */
const viewDataForAgent = (viewData: ViewDataView): ViewDataView => {
  if (viewData._tag !== "Read") return viewData
  const data = markedData(viewData.data) as Schema.Json
  return JSON.stringify(data).length <= LIMITS.maxViewDataChars
    ? { _tag: "Read", data }
    : { _tag: "TooLarge" }
}

/**
 * `block` with its view data marked (`viewDataForAgent`), and a task's plan
 * (`planForAgent`). A credential block has neither.
 */
const blockForAgent = (block: BlockView): BlockView => {
  switch (block.class) {
    case "credential":
      return block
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
  OpenSession: encodedAs(AgentOpenResult),
  GetSession: encodedAs(AgentSessionView),
  ReadEvents: encodedAs(AgentEventPage),
  GetBlock: projected(blockForAgent),
  WaitForBlock: projected((waited: { readonly block: BlockView; readonly timedOut: boolean }) => ({
    ...waited,
    block: blockForAgent(waited.block),
  })),
}
