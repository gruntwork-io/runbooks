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
  readonly port: number
  readonly token: string
  readonly client: EngineClient
  readonly version: string
  readonly userData: string
}

export class ListenFailed extends Data.TaggedError("ListenFailed")<{ readonly message: string }> {}

function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "")
  if (match === null) return false
  const given = Buffer.from(match[1]!.trim())
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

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

const saysTooLarge = (request: http.IncomingMessage) =>
  Number(request.headers["content-length"] ?? 0) > MCP_LIMITS.maxRequestBytes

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
  if (status === 413) headers.connection = "close"
  response.writeHead(status, headers).end(message)
}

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
    const gone = new AbortController()
    response.once("close", () => {
      if (!response.writableFinished) gone.abort()
    })
    const answered = await handler.fetch(
      new Request(`http://127.0.0.1:${port}${MCP_PATH}`, {
        method: request.method ?? "GET",
        headers,
        signal: gone.signal,
        ...(body.length > 0 ? { body } : {}),
      }),
    )
    response.writeHead(answered.status, Object.fromEntries(answered.headers.entries()))
    if (answered.body === null) response.end()
    else await pipeline(Readable.fromWeb(answered.body as NodeReadableStream), response)
  } catch (error: unknown) {
    if (response.headersSent) return void response.end()
    text(response, 500, error instanceof Error ? error.message : "Internal error")
  }
}

const LOOPBACK = "127.0.0.1"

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

export const removeEndpointFiles = (userData: string): Effect.Effect<void> =>
  Effect.forEach(
    [HEADERS_FILE, ENDPOINT_FILE],
    (file) =>
      Effect.ignore(Effect.tryPromise(() => fs.rm(path.join(userData, file), { force: true }))),
    { discard: true },
  )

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

export const listen = (
  options: ListenOptions,
): Effect.Effect<AgentEndpoint, ListenFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const { server } = yield* serve(options)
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
