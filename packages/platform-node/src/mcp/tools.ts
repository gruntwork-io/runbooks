import {
  type CallToolResult,
  McpServer,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server"
import { Cause, Effect, Exit, Predicate, Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { bugInRunbooksError } from "@runbooks/core/errors/bug"
import { type EngineClient, EngineProtocol, InstructionModeOn } from "@runbooks/core/protocol"
import {
  AGENT_PAYLOADS,
  AGENT_RESULTS,
  type AgentResult,
  markedJson,
  type SuccessOf,
} from "./agentViews.ts"
import {
  type AgentCommand,
  instructionModeWords,
  MCP_LIMITS,
  type McpFault,
  TOOLS,
  type ToolsServed,
  toolsFor,
} from "./contract.ts"
import { refusedMarks } from "./markedInput.ts"

const ANSWERS: { readonly [S in ToolsServed]: string } = {
  window:
    "Work in a session the person opened (`openedBy`): the window doesn't show one you open, so the person can approve nothing there. A run, or a stop or reset of what the person started, may await the person's approval: take get_session's `sequence` before you ask, tell them to answer in the Runbooks window, then wait_for_block, then read_events from that `sequence`. ApprovalResolved there says whether it went ahead, which the block's status alone doesn't show.",
  headless:
    "No window is open: nothing awaits the person's approval, and you answer a block's question yourself.",
}

const instructionsFor = (served: ToolsServed) =>
  [
    "Runbooks runs a runbook's blocks on the person's machine: forms, tasks that run scripts, and sign-in blocks.",
    "list_sessions shows the open sessions; open_session opens a runbook. get_session lists a session's blocks, each with its class and the `actions` it takes now, and each form, task and credential block with its status.",
    "Fill a form with set_inputs or confirm_inputs, then run_block submits it. run_block runs a task.",
    ANSWERS[served],
    "read_events follows a session from get_session's `sequence`. Sensitive values are Hidden, except in a task's log, which is its script's output as printed.",
    "Each character a reader doesn't see in any string of a result, such as U+202E, is written as its code point, `[U+202E]`: a runbook's own words may hold text the person can't see and you can read. A tool refuses what you send that holds a mark, a name or option too: send the character itself, not the text `[U+202E]`.",
  ].join(" ")

interface Schemas {
  readonly payloadSchema: Schema.Codec<unknown, unknown>
  readonly successSchema: Schema.Codec<unknown, unknown>
  readonly errorSchema: Schema.Codec<unknown, unknown>
}

const PARSE_OPTIONS = { errors: "all", onExcessProperty: "error" } as const

/** Effect's JSON Schema leaves a struct open to keys it doesn't name, which the decoder refuses. */
const closed = (document: unknown): unknown => {
  if (Array.isArray(document)) return document.map(closed)
  if (!Predicate.isObjectOrArray(document)) return document
  const entries = Object.entries(document).map(([key, value]) => [key, closed(value)] as const)
  const node = Object.fromEntries(entries)
  return node.type === "object" &&
    node.properties !== undefined &&
    node.additionalProperties === true
    ? { ...node, additionalProperties: false }
    : node
}

function standardOf(
  schema: Schema.Codec<unknown, unknown>,
  input: boolean,
): StandardSchemaWithJSON {
  const codec = Schema.toCodecJson(schema)
  const validate = Schema.toStandardSchemaV1(codec, { parseOptions: PARSE_OPTIONS })["~standard"]
  const { jsonSchema } = Schema.toStandardJSONSchemaV1(codec)["~standard"]
  const close = (document: Record<string, unknown>) =>
    input ? (closed(document) as Record<string, unknown>) : document
  return {
    "~standard": {
      ...validate,
      validate: input
        ? async (value, options) => {
            const result = await validate.validate(value, options)
            const marked = refusedMarks(value)
            return marked.length === 0 ? result : { issues: [...(result.issues ?? []), ...marked] }
          }
        : validate.validate,
      jsonSchema: {
        input: (options) => close(jsonSchema.input(options)),
        output: (options) => close(jsonSchema.output(options)),
      },
    },
  }
}

const payloadOf = (rpc: Schemas): Schema.Codec<unknown, unknown> =>
  rpc.payloadSchema.ast._tag === "Void"
    ? Schema.Record(Schema.String, Schema.Never)
    : rpc.payloadSchema

const answer = (structured: Record<string, unknown>, isError: boolean): CallToolResult => {
  const text = JSON.stringify(structured)
  if (text.length > MCP_LIMITS.maxResultChars) {
    const fault: McpFault = {
      _tag: "ResultTooLarge",
      chars: text.length,
      limit: MCP_LIMITS.maxResultChars,
    }
    return answer({ error: fault }, true)
  }
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  }
}

export const faultAnswer = (fault: McpFault): CallToolResult => answer({ error: fault }, true)

const isInstructionModeOn = Schema.is(InstructionModeOn)

const withWords = (error: unknown, encoded: unknown): unknown =>
  isInstructionModeOn(error) && Predicate.isObject(encoded)
    ? { ...encoded, message: instructionModeWords(error.command) }
    : encoded

export type ToolCall = (
  tag: AgentCommand,
  args: unknown,
  signal: AbortSignal,
) => Promise<CallToolResult>

const COMMANDS = (Object.keys(TOOLS) as Array<AgentCommand>).map((tag) => {
  const rpc: Schemas | undefined = EngineProtocol.requests.get(tag)
  if (rpc === undefined || RpcSchema.isStreamSchema(rpc.successSchema))
    throw bugInRunbooksError(`TOOLS names ${tag}, which is not a unary command of EngineProtocol`)
  return [tag, rpc] as const
})

const inputSchemaOf = (tag: AgentCommand, rpc: Schemas): Schema.Codec<unknown, unknown> =>
  AGENT_PAYLOADS[tag] ?? payloadOf(rpc)

const resultSchemaOf = (tag: AgentCommand, rpc: Schemas): Schema.Codec<unknown, unknown> =>
  AGENT_RESULTS[tag]?.schema ?? rpc.successSchema

function callOf<C extends AgentCommand>(client: EngineClient, rpc: Schemas, tag: C) {
  const send = client[tag] as (payload: unknown) => Effect.Effect<SuccessOf<C>, unknown>
  const result: AgentResult<SuccessOf<C>> = AGENT_RESULTS[tag] ?? {}
  const noPayload = rpc.payloadSchema.ast._tag === "Void"
  const project = result.project ?? ((success) => success)
  const encodeSuccess =
    result.encode ?? Schema.encodeUnknownEffect(Schema.toCodecJson(rpc.successSchema))
  const encodeError = Schema.encodeUnknownEffect(Schema.toCodecJson(rpc.errorSchema))
  const isTypedError = Schema.is(rpc.errorSchema)
  return (args: unknown, signal: AbortSignal): Promise<CallToolResult> =>
    Effect.runPromise(
      Effect.exit(send(noPayload ? undefined : args)).pipe(
        Effect.flatMap((exit) => {
          if (Exit.isSuccess(exit))
            return Effect.map(encodeSuccess(project(exit.value)), (encoded) =>
              answer({ result: markedJson(encoded) }, false),
            )
          const error = Cause.findErrorOption(exit.cause)
          if (error._tag === "Some" && isTypedError(error.value))
            return Effect.map(encodeError(error.value), (encoded) =>
              answer({ error: markedJson(withWords(error.value, encoded)) }, true),
            )
          return Effect.failCause(exit.cause)
        }),
      ),
      { signal },
    )
}

export function makeMcpServer(
  client: EngineClient,
  version: string,
  served: ToolsServed,
): McpServer {
  const calls = new Map(COMMANDS.map(([tag, rpc]) => [tag, callOf(client, rpc, tag)]))
  return makeToolServer(
    (tag, args, signal) => calls.get(tag)!(args, signal),
    version,
    served,
    "checked",
  )
}

export function makeToolServer(
  call: ToolCall,
  version: string,
  served: ToolsServed,
  answers: "checked" | "asGiven",
): McpServer {
  const server = new McpServer(
    { name: "runbooks", version },
    {
      capabilities: { tools: {} },
      instructions: instructionsFor(served),
      maxToolInputElements: MCP_LIMITS.maxArgumentElements,
    },
  )
  const tools = toolsFor(served)
  for (const [tag, rpc] of COMMANDS) {
    const { name, title, description, hints } = tools[tag]
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: standardOf(inputSchemaOf(tag, rpc), true),
        ...(answers === "checked"
          ? { outputSchema: standardOf(Schema.Struct({ result: resultSchemaOf(tag, rpc) }), false) }
          : {}),
        annotations: { title, ...hints },
      },
      (args, ctx) => call(tag, args, ctx.mcpReq.signal),
    )
  }
  return server
}
