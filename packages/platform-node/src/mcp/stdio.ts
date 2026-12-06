/**
 * The MCP tools over a pair of streams: `runbooks mcp` serves them on its
 * stdin and stdout, headless or forwarding to the app (`forward.ts`). The
 * entry point passes the streams in, so a test can give its own.
 */
import type { Readable, Writable } from "node:stream"
import type { McpServer } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { Effect } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"
import type { EngineClient } from "@runbooks/core/protocol"
import { MCP_LIMITS, type ToolsServed } from "./contract.ts"
import { makeMcpServer } from "./tools.ts"

export interface StdioStreams {
  /** What the agent writes: its requests, one JSON-RPC message a line. */
  readonly input: Readable
  /** What the agent reads. Nothing else may write to it. */
  readonly output: Writable
}

/**
 * How serving on stdio ended: `inputClosed`, the agent closed its end of
 * `input` (or a stream failed), or `messageTooLarge`, the transport closed
 * the connection on a message over `MCP_LIMITS.maxRequestBytes`.
 */
export type StdioEnd = "inputClosed" | "messageTooLarge"

/**
 * Stdio refusing a message over `MCP_LIMITS.maxRequestBytes`, and telling
 * `ended` how it closed. Every way the transport closes goes through `close`.
 */
class EndingTransport extends StdioServerTransport {
  readonly #ended: (end: StdioEnd) => void
  /** Whether the SDK's handler of a chunk of `input` is running. */
  #reading = false

  constructor(streams: StdioStreams, ended: (end: StdioEnd) => void) {
    super(streams.input, streams.output, { maxBufferSize: MCP_LIMITS.maxRequestBytes })
    this.#ended = ended
    // A workaround: @modelcontextprotocol/server 2.4.0 gives no reason when
    // its transport closes. Its StdioServerTransport._ondata refuses a chunk
    // that takes what it holds unread past the limit with a plain Error,
    // then closes from inside that handler, where nothing else closes. On
    // an upgrade, look for a typed reason, or check that this still holds.
    const ondata = this._ondata
    this._ondata = (chunk) => {
      this.#reading = true
      try {
        ondata(chunk)
      } finally {
        this.#reading = false
      }
    }
  }

  override async close(): Promise<void> {
    const end = this.#reading ? "messageTooLarge" : "inputClosed"
    await super.close()
    this.#ended(end)
  }
}

/**
 * Serves the tools, each call sent with `client`, their words for where
 * they are `served`, on `streams` until the agent closes `input`, or until
 * interrupted, and gives how it ended. A
 * problem the transport reports out of band is logged, never written to
 * `output`: a message over `MCP_LIMITS.maxRequestBytes` is one, and
 * closes the connection.
 */
export const serveOnStdio = (
  client: EngineClient,
  version: string,
  served: ToolsServed,
  streams: StdioStreams,
): Effect.Effect<StdioEnd> =>
  serveServerOnStdio(() => makeMcpServer(client, version, served), streams)

/** Serves the tools `server` makes on `streams`, as `serveOnStdio` does. */
export const serveServerOnStdio = (
  server: () => McpServer,
  streams: StdioStreams,
): Effect.Effect<StdioEnd> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    const report = (error: Error) => {
      Effect.runForkWith(context)(Effect.logWarning(`MCP over stdio: ${error.message}`))
    }
    return yield* Effect.callback<StdioEnd>((resume) => {
      const transport = new EndingTransport(streams, (end) => resume(Effect.succeed(end)))
      const served = serveStdio(server, { transport, onerror: report })
      // A server that fails to close leaves nothing a person can act on: it is logged.
      return Effect.tryPromise({ try: () => served.close(), catch: errorMessage }).pipe(
        Effect.catch((message) => Effect.logWarning(`MCP over stdio did not close: ${message}`)),
      )
    })
  })
