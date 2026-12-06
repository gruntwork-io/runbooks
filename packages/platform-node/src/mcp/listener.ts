/**
 * The app's MCP endpoint while agent access is on: Streamable HTTP at
 * http://127.0.0.1:<port>/mcp (`MCP_PATH`), serving the tools over an
 * agent's engine client. Every request must, as today's:
 *
 * - arrive on the loopback address: it listens on 127.0.0.1 only;
 * - name that address in its Host header, so a web page can't reach it
 *   through DNS rebinding;
 * - carry no Origin header, so no web page in a browser can call it (MCP
 *   clients such as Claude Code send none);
 * - carry `Authorization: Bearer <token>`, the token the app made at launch;
 * - have a body of at most `MCP_LIMITS.maxRequestBytes`: a longer one is
 *   refused with 413, and the connection closed, once it says it is longer
 *   or grows past it.
 *
 * While it listens, `HEADERS_FILE` and `ENDPOINT_FILE` in the user data
 * folder hold the token, each readable by its owner only from the moment
 * it is created, and each whole whenever a reader finds it. They are
 * written once it listens, and removed before it stops. Stopping ends the
 * calls in flight.
 */
import { randomUUID, timingSafeEqual } from "node:crypto"
import fs from "node:fs/promises"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server"
import { Data, Effect, Schema, type Scope } from "effect"
import { neverRejects } from "@runbooks/core/errors/bug"
import type { EngineClient } from "@runbooks/core/protocol"
import { AgentEndpoint, ENDPOINT_FILE, HEADERS_FILE, MCP_LIMITS, MCP_PATH } from "./contract.ts"
import { makeMcpServer } from "./tools.ts"

export interface ListenOptions {
  /** The port to listen on: `DEFAULT_PORT`, or 0 for any free one. */
  readonly port: number
  /** The bearer token every request must carry. */
  readonly token: string
  /** Sends each call's command: an agent's client. */
  readonly client: EngineClient
  readonly version: string
  /** Where the endpoint's files go. */
  readonly userData: string
}

/** The port was taken, or the files could not be written. Nothing listens. */
export class ListenFailed extends Data.TaggedError("ListenFailed")<{ readonly message: string }> {}

function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "")
  if (match === null) return false
  const given = Buffer.from(match[1]!.trim())
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** Why a request is refused, as its status and message, or undefined to serve it. */
export function refusal(
  request: Pick<http.IncomingMessage, "headers" | "url">,
  port: number,
  token: string,
): readonly [number, string] | undefined {
  const target = URL.parse(request.url ?? "/", "http://127.0.0.1")
  if (target === null) return [400, "Bad request target"]
  if (target.pathname !== MCP_PATH) return [404, "Not found"]
  const host = request.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return [403, "Host not allowed"]
  if (request.headers.origin !== undefined) return [403, "Browser requests are not allowed"]
  if (!tokenMatches(request.headers.authorization, token))
    return [401, "Missing or wrong bearer token"]
  return undefined
}

/** Whether the body says it is longer than `MCP_LIMITS.maxRequestBytes`. */
const saysTooLarge = (request: http.IncomingMessage) =>
  Number(request.headers["content-length"] ?? 0) > MCP_LIMITS.maxRequestBytes

/** The body, or undefined once it grows past `MCP_LIMITS.maxRequestBytes`: then it reads no more. */
function readBody(request: http.IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const take = (chunk: Buffer) => {
      size += chunk.length
      if (size <= MCP_LIMITS.maxRequestBytes) return void chunks.push(chunk)
      request.off("data", take)
      request.pause()
      resolve(undefined)
    }
    request.on("data", take)
    request.once("end", () => resolve(Buffer.concat(chunks)))
    request.once("error", reject)
  })
}

const text = (response: http.ServerResponse, status: number, message: string) => {
  const headers: Record<string, string> = { "content-type": "text/plain" }
  if (status === 401) headers["www-authenticate"] = "Bearer"
  // The body it refused is not read.
  if (status === 413) headers.connection = "close"
  response.writeHead(status, headers).end(message)
}

/** Answers one request that passed `refusal` with the MCP handler's answer. */
async function answer(
  handler: McpHttpHandler,
  port: number,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const tooLarge = () =>
    text(response, 413, `A request may be at most ${MCP_LIMITS.maxRequestBytes} bytes`)
  if (saysTooLarge(request)) return tooLarge()
  try {
    const body = await readBody(request)
    if (body === undefined) return tooLarge()
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) for (const one of value) headers.append(name, one)
      else if (value !== undefined) headers.set(name, value)
    }
    // A client that goes away before its answer, as one that cancels a call
    // does, ends the call.
    const gone = new AbortController()
    response.once("close", () => {
      if (!response.writableFinished) gone.abort()
    })
    // `refusal` allows only MCP_PATH on this host and port.
    const answered = await handler.fetch(
      new Request(`http://127.0.0.1:${port}${MCP_PATH}`, {
        method: request.method ?? "GET",
        headers,
        signal: gone.signal,
        ...(body.length > 0 ? { body } : {}),
      }),
    )
    response.writeHead(answered.status, Object.fromEntries(answered.headers.entries()))
    // Pauses while the client is slow to read, and cancels the body if it goes away.
    if (answered.body === null) response.end()
    else await pipeline(Readable.fromWeb(answered.body as NodeReadableStream), response)
  } catch (error: unknown) {
    if (response.headersSent) return void response.end()
    text(response, 500, error instanceof Error ? error.message : "Internal error")
  }
}

/** The address the listener binds: loopback, which nothing off this machine reaches. */
const LOOPBACK = "127.0.0.1"

/** Listens on LOOPBACK until the scope closes, which ends every call in flight. */
const serve = (options: ListenOptions) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly server: http.Server; readonly close: () => Promise<void> },
      ListenFailed
    >((resume) => {
      const handler = createMcpHandler(() =>
        makeMcpServer(options.client, options.version, "window"),
      )
      const server = http.createServer((request, response) => {
        const port = (server.address() as AddressInfo).port
        const refused = refusal(request, port, options.token)
        if (refused !== undefined) return text(response, ...refused)
        void answer(handler, port, request, response)
      })
      const close = () =>
        new Promise<void>((done) => {
          void handler.close()
          server.closeAllConnections()
          server.close(() => done())
        })
      server.once("error", (error) =>
        resume(Effect.fail(new ListenFailed({ message: error.message }))),
      )
      server.listen(options.port, LOOPBACK, () => resume(Effect.succeed({ server, close })))
    }),
    ({ close }) => neverRejects("closing the MCP listener", () => close()),
  )

/** Each endpoint file, removed. */
export const removeEndpointFiles = (userData: string): Effect.Effect<void> =>
  Effect.forEach(
    [HEADERS_FILE, ENDPOINT_FILE],
    (file) =>
      Effect.ignore(Effect.tryPromise(() => fs.rm(path.join(userData, file), { force: true }))),
    { discard: true },
  )

/**
 * Writes `contents` to `file` whole: first to a new file beside it, its
 * owner's alone from the moment it exists, then renamed over `file`. A
 * reader finds the file that was there, or none, or this one, never part
 * of it.
 */
const writePrivate = (file: string, contents: string) =>
  Effect.tryPromise({
    try: async () => {
      const written = `${file}.${randomUUID()}.tmp`
      try {
        await fs.writeFile(written, contents, { mode: 0o600, flag: "wx" })
        await fs.rename(written, file)
      } catch (error) {
        await fs.rm(written, { force: true })
        throw error
      }
    },
    catch: (error) =>
      new ListenFailed({ message: `${file} could not be written: ${String(error)}` }),
  })

const encodeEndpoint = Schema.encodeSync(Schema.toCodecJson(AgentEndpoint))

/**
 * Listens, then writes the endpoint's files, until the scope closes: then
 * the files go, and the listener stops. Gives where it listens.
 */
export const listen = (
  options: ListenOptions,
): Effect.Effect<AgentEndpoint, ListenFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const { server } = yield* serve(options)
    // The address the server is bound to, not the one it was asked for, so
    // the files name where it listens.
    const { address, port } = server.address() as AddressInfo
    const headers = { Authorization: `Bearer ${options.token}` }
    const endpoint: AgentEndpoint = { url: `http://${address}:${port}${MCP_PATH}`, headers }
    yield* Effect.acquireRelease(
      Effect.andThen(
        writePrivate(path.join(options.userData, HEADERS_FILE), `${JSON.stringify(headers)}\n`),
        writePrivate(
          path.join(options.userData, ENDPOINT_FILE),
          `${JSON.stringify(encodeEndpoint(endpoint))}\n`,
        ),
      ).pipe(Effect.tapError(() => removeEndpointFiles(options.userData))),
      () => removeEndpointFiles(options.userData),
    )
    return endpoint
  })
