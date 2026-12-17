import type { Readable, Writable } from "node:stream"
import type { McpServer } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { Effect } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"
import type { EngineClient } from "@runbooks/core/protocol"
import { MCP_LIMITS, type ToolsServed } from "./contract.ts"
import { makeMcpServer } from "./tools.ts"

export interface StdioStreams {
  readonly input: Readable
  /** What the agent reads. Nothing else may write to it. */
  readonly output: Writable
}

export type StdioEnd = "inputClosed" | "messageTooLarge"

class EndingTransport extends StdioServerTransport {
  readonly #ended: (end: StdioEnd) => void
  #reading = false

  constructor(streams: StdioStreams, ended: (end: StdioEnd) => void) {
    super(streams.input, streams.output, { maxBufferSize: MCP_LIMITS.maxRequestBytes })
    this.#ended = ended
    // Workaround: @modelcontextprotocol/server 2.4.0 closes on an oversized chunk with no reason (https://github.com/modelcontextprotocol/typescript-sdk/blob/951fe5603a7ec0b2dcb6a0b95d92cd86f93ad9e5/packages/server/src/server/stdio.ts#L65-L67).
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

export const serveOnStdio = (
  client: EngineClient,
  version: string,
  served: ToolsServed,
  streams: StdioStreams,
): Effect.Effect<StdioEnd> =>
  serveServerOnStdio(() => makeMcpServer(client, version, served), streams)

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
      return Effect.tryPromise({ try: () => served.close(), catch: errorMessage }).pipe(
        Effect.catch((message) => Effect.logWarning(`MCP over stdio did not close: ${message}`)),
      )
    })
  })
