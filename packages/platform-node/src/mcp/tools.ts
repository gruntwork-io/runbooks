/**
 * The MCP tools, as contract.ts says: each in `TOOLS`, with its command's
 * payload as its input schema and its command's success as its result.
 * `makeMcpServer` answers each call with an engine client, whose origin
 * is the caller's: nothing here chooses one. `makeToolServer` answers them
 * another way, as `runbooks mcp --app` does with the app's answers.
 */
import {
  type CallToolResult,
  McpServer,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server"
import { Cause, Effect, Exit, Predicate, Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { bugInRunbooksError } from "@runbooks/core/errors/bug"
import { type EngineClient, EngineProtocol, InstructionModeOn } from "@runbooks/core/protocol"
import { AGENT_RESULTS, markedJson } from "./agentViews.ts"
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

/** Who answers what a call asks, in the instructions, where the tools are `served`. */
const ANSWERS: { readonly [S in ToolsServed]: string } = {
  window:
    "A run may await the person's approval: tell them to answer in the Runbooks window, then wait_for_block.",
  headless:
    "No window is open: nothing awaits the person's approval, and you answer a block's question yourself.",
}

/** What an agent reads first: how the tools fit together, where they are `served`. */
const instructionsFor = (served: ToolsServed) =>
  [
    "Runbooks runs a runbook's blocks on the person's machine: forms, tasks that run scripts, and sign-in blocks.",
    "list_sessions shows the open sessions; open_session opens a runbook. get_session lists a session's blocks, each with its class and the `actions` it takes now, and each form, task and credential block with its status.",
    "Fill a form with set_inputs or confirm_inputs, then run_block submits it. run_block runs a task.",
    ANSWERS[served],
    "read_events follows a session from get_session's `sequence`. Sensitive values are Hidden, except in a task's log, which is its script's output as printed.",
    "Each character a reader doesn't see in any string of a result, such as U+202E, is written as its code point, `[U+202E]`: a runbook's own words may hold text the person can't see and you can read. A tool refuses what you send that holds a mark, a name or option too: send the character itself, not the text `[U+202E]`.",
  ].join(" ")

/** What a tool reads of its command: its schemas, none of which needs a service. */
interface Schemas {
  readonly payloadSchema: Schema.Codec<unknown, unknown>
  readonly successSchema: Schema.Codec<unknown, unknown>
  readonly errorSchema: Schema.Codec<unknown, unknown>
}

/** Every problem at its path, and a key the payload does not have refused by name. */
const PARSE_OPTIONS = { errors: "all", onExcessProperty: "error" } as const

/**
 * `document` with every struct closed: Effect's JSON Schema lets a struct
 * have any key it does not name, and the decoder refuses one. A record's
 * `additionalProperties` is its values' schema, and stays.
 */
const closed = (document: unknown): unknown => {
  if (Array.isArray(document)) return document.map(closed)
  if (typeof document !== "object" || document === null) return document
  const entries = Object.entries(document).map(([key, value]) => [key, closed(value)] as const)
  const node = Object.fromEntries(entries)
  return node.type === "object" &&
    node.properties !== undefined &&
    node.additionalProperties === true
    ? { ...node, additionalProperties: false }
    : node
}

/**
 * A schema's JSON codec as the SDK takes one: its validation and its JSON
 * Schema. An input also refuses each text that holds a mark
 * (`refusedMarks`), whatever else it refuses, so every tool does.
 */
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

/** A command with no payload, as `ListSessions`, takes `{}` and nothing else: an empty struct takes anything. */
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

/** The tool error for `fault`. */
export const faultAnswer = (fault: McpFault): CallToolResult => answer({ error: fault }, true)

const isInstructionModeOn = Schema.is(InstructionModeOn)

/** `encoded`, the protocol's encoding of `error`, with the words an agent reads where the protocol has none. */
const withWords = (error: unknown, encoded: unknown): unknown =>
  isInstructionModeOn(error) && Predicate.isObject(encoded)
    ? { ...encoded, message: instructionModeWords(error.command) }
    : encoded

/** How a server answers a tool's call, by the command it names. */
export type ToolCall = (
  tag: AgentCommand,
  args: unknown,
  signal: AbortSignal,
) => Promise<CallToolResult>

/** Each tool's command and schemas, from EngineProtocol. */
const COMMANDS = (Object.keys(TOOLS) as Array<AgentCommand>).map((tag) => {
  const rpc: Schemas | undefined = EngineProtocol.requests.get(tag)
  if (rpc === undefined || RpcSchema.isStreamSchema(rpc.successSchema))
    throw bugInRunbooksError(`TOOLS names ${tag}, which is not a unary command of EngineProtocol`)
  return [tag, rpc] as const
})

/** The schema of a tool's result: its command's success, or what the tool gives of it (`AGENT_RESULTS`). */
const resultSchemaOf = (tag: AgentCommand, rpc: Schemas): Schema.Codec<unknown, unknown> =>
  AGENT_RESULTS[tag]?.schema ?? rpc.successSchema

/**
 * One tool's call: the command, sent by `client`, its success encoded as
 * the protocol encodes it, and its typed error as a tool error. Anything
 * else is a defect, which the SDK answers as a tool error with its text.
 */
function callOf(client: EngineClient, rpc: Schemas, tag: AgentCommand) {
  // Each method of the client is the command of its name, as RpcClient makes them.
  const send = client[tag] as (payload: unknown) => Effect.Effect<unknown, unknown>
  const noPayload = rpc.payloadSchema.ast._tag === "Void"
  const project = AGENT_RESULTS[tag]?.project ?? ((success: unknown) => success)
  const encodeSuccess = Schema.encodeUnknownEffect(Schema.toCodecJson(resultSchemaOf(tag, rpc)))
  const encodeError = Schema.encodeUnknownEffect(Schema.toCodecJson(rpc.errorSchema))
  const isTypedError = Schema.is(rpc.errorSchema)
  return (args: unknown, signal: AbortSignal): Promise<CallToolResult> =>
    Effect.runPromise(
      Effect.exit(send(noPayload ? undefined : args)).pipe(
        Effect.flatMap((exit) => {
          if (Exit.isSuccess(exit))
            return Effect.map(encodeSuccess(project(exit.value)), (result) =>
              answer({ result: markedJson(result) }, false),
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

/**
 * An MCP server with every tool, each sending its command with `client`,
 * its words for where it is `served`. Connect it to one transport.
 */
export function makeMcpServer(
  client: EngineClient,
  version: string,
  served: ToolsServed,
): McpServer {
  const calls = new Map(COMMANDS.map(([tag, rpc]) => [tag, callOf(client, rpc, tag)]))
  return makeToolServer((tag, args, signal) => calls.get(tag)!(args, signal), version, served)
}

/**
 * An MCP server with every tool, each call answered by `call` once its
 * arguments decode, its words for where it is `served`. Connect it to one
 * transport.
 */
export function makeToolServer(call: ToolCall, version: string, served: ToolsServed): McpServer {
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
        inputSchema: standardOf(payloadOf(rpc), true),
        outputSchema: standardOf(Schema.Struct({ result: resultSchemaOf(tag, rpc) }), false),
        annotations: { title, ...hints },
      },
      (args, ctx) => call(tag, args, ctx.mcpReq.signal),
    )
  }
  return server
}
