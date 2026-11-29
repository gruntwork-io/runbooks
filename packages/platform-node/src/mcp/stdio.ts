/**
 * The MCP tools over a pair of streams: `runbooks mcp` serves them on its
 * stdin and stdout, headless or forwarding to the app (`forward.ts`). The
 * entry point passes the streams in, so a test can give its own.
 */
import type { Readable, Writable } from "node:stream"
import type { McpServer } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { Effect } from "effect"
import type { EngineClient } from "@runbooks/core/protocol"
import { MCP_LIMITS } from "./contract.ts"
import { makeMcpServer } from "./tools.ts"

export interface StdioStreams {
  /** What the agent writes: its requests, one JSON-RPC message a line. */
  readonly input: Readable
  /** What the agent reads. Nothing else may write to it. */
  readonly output: Writable
}

/**
 * Stdio refusing a message over `MCP_LIMITS.maxRequestBytes`, and telling
 * `ended` when it closes: the agent closed its end of `input`, or a stream
 * failed. Every way the transport closes goes through `close`.
 */
class EndingTransport extends StdioServerTransport {
  readonly #ended: () => void

  constructor(streams: StdioStreams, ended: () => void) {
    super(streams.input, streams.output, { maxBufferSize: MCP_LIMITS.maxRequestBytes })
    this.#ended = ended
  }

  override async close(): Promise<void> {
    await super.close()
    this.#ended()
  }
}

/**
 * Serves the tools, each call sent with `client`, on `streams` until the
 * agent closes `input`, or until interrupted. A problem the transport
 * reports out of band is logged, never written to `output`: a message
 * over `MCP_LIMITS.maxRequestBytes` is one, and closes the connection.
 */
export const serveOnStdio = (
  client: EngineClient,
  version: string,
  streams: StdioStreams,
): Effect.Effect<void> => serveServerOnStdio(() => makeMcpServer(client, version), streams)

/** Serves the tools `server` makes on `streams`, as `serveOnStdio` does. */
export const serveServerOnStdio = (
  server: () => McpServer,
  streams: StdioStreams,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    const report = (error: Error) => {
      Effect.runForkWith(context)(Effect.logWarning(`MCP over stdio: ${error.message}`))
    }
    yield* Effect.callback<void>((resume) => {
      const transport = new EndingTransport(streams, () => resume(Effect.void))
      const served = serveStdio(server, { transport, onerror: report })
      return Effect.promise(() => served.close())
    })
  })
