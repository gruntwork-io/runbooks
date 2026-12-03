import { afterAll, describe, expect, it, spyOn } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import fs from "node:fs/promises"
import * as http from "node:http"
import * as net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Effect, Exit, Scope } from "effect"
import type { EngineClient, SettingsView } from "@runbooks/core/protocol"
import { DEFAULT_SETTINGS } from "@runbooks/core/settings"
import {
  type AgentEndpoint,
  ENDPOINT_FILE,
  HEADERS_FILE,
  MCP_LIMITS,
  MCP_PATH,
  TOOLS,
} from "./contract.ts"
import { listen, type ListenOptions } from "./listener.ts"

const TOKEN = "t0ken-for-this-launch"
const VIEW: SettingsView = { settings: DEFAULT_SETTINGS, file: "/settings.json", problems: [] }

const work = mkdtempSync(path.join(tmpdir(), "mcp-listener-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))
let folders = 0
const userDataFolder = () => mkdtempSync(path.join(work, `${folders++}-`))

/** An agent's client that answers GetSettings, and waits in WaitForBlock until interrupted. */
function stubClient() {
  const state = { stopped: false }
  const client = {
    GetSettings: () => Effect.succeed(VIEW),
    WaitForBlock: () =>
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (state.stopped = true)))),
  } as unknown as EngineClient
  return { client, state }
}

/** Listens in a scope of the test's own, which `stop` closes. */
async function started(options: Partial<ListenOptions> = {}) {
  const scope = Effect.runSync(Scope.make())
  const userData = options.userData ?? userDataFolder()
  const { client, state } = stubClient()
  const endpoint = await Effect.runPromise(
    Scope.provide(
      listen({ port: 0, token: TOKEN, client, version: "0.31.0", userData, ...options }),
      scope,
    ),
  )
  return {
    endpoint,
    userData,
    state,
    port: Number(new URL(endpoint.url).port),
    stop: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}

/** One raw request, with exactly the headers given (Node adds Host and Content-Length unless told). */
function request(
  port: number,
  options: {
    readonly path?: string
    readonly headers?: Record<string, string>
    readonly body?: string
    /** Sends only the headers, saying the body is this long, and ends once answered. */
    readonly declaring?: number
  },
): Promise<{
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly text: string
}> {
  return new Promise((resolve, reject) => {
    const sent = http.request(
      {
        host: "127.0.0.1",
        port,
        path: options.path ?? MCP_PATH,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...options.headers,
        },
      },
      (response) => {
        let text = ""
        response.on("data", (chunk: Buffer) => (text += chunk.toString()))
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text }),
        )
      },
    )
    sent.on("error", reject)
    if (options.declaring === undefined)
      sent.end(options.body ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))
    else {
      sent.setHeader("content-length", options.declaring)
      sent.flushHeaders()
    }
  })
}

const connected = async (endpoint: AgentEndpoint, era: "legacy" | "auto" = "legacy") => {
  const mcp = new Client({ name: "test", version: "0.0.0" }, { versionNegotiation: { mode: era } })
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: endpoint.headers },
    }),
  )
  return mcp
}

/** The listener's own answer to a body over the cap. */
const refusedAsTooLarge = {
  status: 413,
  type: "text/plain",
  text: `A request may be at most ${MCP_LIMITS.maxRequestBytes} bytes`,
}

const modeOf = (file: string) => statSync(file).mode & 0o777

describe("the app's MCP listener", () => {
  it("serves the tools on loopback to a client with the token, which its files name for their owner alone", async () => {
    const app = await started()
    try {
      expect(app.endpoint.url).toBe(`http://127.0.0.1:${app.port}${MCP_PATH}`)
      const headers = path.join(app.userData, HEADERS_FILE)
      const endpoint = path.join(app.userData, ENDPOINT_FILE)
      expect(JSON.parse(readFileSync(headers, "utf8"))).toEqual({
        Authorization: `Bearer ${TOKEN}`,
      })
      expect(JSON.parse(readFileSync(endpoint, "utf8"))).toEqual(app.endpoint)
      expect([modeOf(headers), modeOf(endpoint)]).toEqual([0o600, 0o600])

      const mcp = await connected(app.endpoint)
      try {
        const { tools } = await mcp.listTools()
        expect(tools.map((tool) => tool.name).sort()).toEqual(
          Object.values(TOOLS)
            .map((tool) => tool.name)
            .sort(),
        )
        // Beside the app's window: the person answers there.
        const runBlock = tools.find((tool) => tool.name === "run_block")?.description
        expect(runBlock).toMatch(/in the window/)
        expect(runBlock).not.toMatch(/no window is open/i)
        const settings = await mcp.callTool({ name: "get_settings", arguments: {} })
        expect(settings.structuredContent).toEqual({ result: VIEW })
      } finally {
        await mcp.close()
      }
    } finally {
      await app.stop()
    }
  })

  it("refuses a request with no token or another, another Host, an Origin, another path, a bad target, or a body over 4 MiB", async () => {
    const app = await started()
    const bearer = { authorization: `Bearer ${TOKEN}` }
    try {
      const none = await request(app.port, {})
      expect(none.status).toBe(401)
      expect(none.headers["www-authenticate"]).toBe("Bearer")
      // Another token, a strict prefix of this one, and this one with a character changed.
      for (const wrong of ["nope", TOKEN.slice(0, -1), `${TOKEN.slice(0, -1)}x`])
        expect(
          (await request(app.port, { headers: { authorization: `Bearer ${wrong}` } })).status,
        ).toBe(401)
      expect((await request(app.port, { headers: { authorization: TOKEN } })).status).toBe(401)
      // A page that reached the port through DNS rebinding names its own host.
      for (const host of [`evil.example:${app.port}`, `127.0.0.1:${app.port + 1}`, "127.0.0.1"])
        expect((await request(app.port, { headers: { ...bearer, host } })).status).toBe(403)
      const fromPage = { ...bearer, origin: "https://evil.example" }
      expect((await request(app.port, { headers: fromPage })).status).toBe(403)
      expect((await request(app.port, { path: "/other", headers: bearer })).status).toBe(404)
      expect((await request(app.port, { path: "//[", headers: bearer })).status).toBe(400)
      const large = await request(app.port, {
        headers: bearer,
        declaring: MCP_LIMITS.maxRequestBytes + 1,
      })
      expect(large.status).toBe(413)
      // A body that does not say its length is read until it grows past the cap.
      const growing = await request(app.port, {
        headers: { ...bearer, "transfer-encoding": "chunked" },
        body: "x".repeat(MCP_LIMITS.maxRequestBytes + 1),
      }).then(
        ({ status, headers, text }) => ({
          status,
          type: headers["content-type"],
          connection: headers.connection,
          text,
        }),
        () => "reset",
      )
      // Refused by the listener, or reset while the client still writes what is
      // not read. The MCP handler's own 413, a JSON-RPC error, would mean the
      // listener had read all of it.
      const allowed: ReadonlyArray<unknown> = [
        "reset",
        { ...refusedAsTooLarge, connection: "close" },
      ]
      expect(allowed).toContainEqual(growing)

      // Still serving, by either loopback name.
      for (const host of [`127.0.0.1:${app.port}`, `localhost:${app.port}`])
        expect((await request(app.port, { headers: { ...bearer, host } })).status).toBe(200)
    } finally {
      await app.stop()
    }
  })

  it("stops when its scope closes: the call in flight ends and its command stops, its files go, and nothing listens", async () => {
    const app = await started()
    const mcp = await connected(app.endpoint)
    try {
      const waiting = mcp
        .callTool({ name: "wait_for_block", arguments: { session: "s", block: "b" } })
        .then(
          () => "answered",
          () => "ended",
        )
      await Bun.sleep(50)
      await app.stop()
      expect(await waiting).toBe("ended")
      for (let i = 0; i < 100 && !app.state.stopped; i++) await Bun.sleep(10)
      expect(app.state.stopped).toBe(true)
      expect(() => statSync(path.join(app.userData, HEADERS_FILE))).toThrow()
      expect(() => statSync(path.join(app.userData, ENDPOINT_FILE))).toThrow()
      expect(await request(app.port, {}).catch((error: NodeJS.ErrnoException) => error.code)).toBe(
        "ECONNREFUSED",
      )
    } finally {
      await mcp.close()
    }
  })

  it("stops a call's command when its client cancels it on the 2026 protocol, or goes away", async () => {
    const app = await started()
    try {
      // The 2026 protocol cancels by ending the call's request.
      const modern = await connected(app.endpoint, "auto")
      const cancel = new AbortController()
      const waiting = modern
        .callTool(
          { name: "wait_for_block", arguments: { session: "s", block: "b" } },
          { signal: cancel.signal },
        )
        .catch(() => "cancelled")
      await Bun.sleep(100)
      cancel.abort()
      expect(await waiting).toBe("cancelled")
      for (let i = 0; i < 100 && !app.state.stopped; i++) await Bun.sleep(10)
      expect(app.state.stopped).toBe(true)
      await modern.close()

      // The 2025 protocol's cancel is a request of its own; the client going away ends the call.
      app.state.stopped = false
      const legacy = await connected(app.endpoint)
      const left = legacy
        .callTool({ name: "wait_for_block", arguments: { session: "s", block: "b" } })
        .catch(() => "ended")
      await Bun.sleep(100)
      await legacy.close()
      expect(await left).toBe("ended")
      for (let i = 0; i < 100 && !app.state.stopped; i++) await Bun.sleep(10)
      expect(app.state.stopped).toBe(true)
    } finally {
      await app.stop()
    }
  })

  it("replaces the files an earlier run left, readable by anyone, with its own", async () => {
    const userData = userDataFolder()
    for (const file of [HEADERS_FILE, ENDPOINT_FILE]) {
      writeFileSync(path.join(userData, file), '{"Authorization":"Bearer stale"}\n')
      chmodSync(path.join(userData, file), 0o644)
    }
    const app = await started({ userData })
    try {
      expect(readFileSync(path.join(userData, HEADERS_FILE), "utf8")).toContain(TOKEN)
      expect(JSON.parse(readFileSync(path.join(userData, ENDPOINT_FILE), "utf8"))).toEqual(
        app.endpoint,
      )
      expect(modeOf(path.join(userData, HEADERS_FILE))).toBe(0o600)
      expect(modeOf(path.join(userData, ENDPOINT_FILE))).toBe(0o600)
    } finally {
      await app.stop()
    }
  })

  // Review of rebuild/main at ea085423, finding 35: `runbooks mcp --app`
  // reads ENDPOINT_FILE on each call, so it may read while the app writes.
  it("shows a reader each of its files whole or not at all while it writes them", async () => {
    const partial: Array<{ readonly earlier: boolean; readonly text: string }> = []
    let reads = 0
    for (const earlier of [false, true]) {
      const userData = userDataFolder()
      if (earlier)
        for (const file of [HEADERS_FILE, ENDPOINT_FILE])
          writeFileSync(path.join(userData, file), '{"Authorization":"Bearer stale"}\n')
      // writeFile in its two steps, as fs takes them: the file made, then
      // filled. Between them, a reader reads each endpoint file there is.
      const writeFile = spyOn(fs, "writeFile").mockImplementation((async (
        file: string,
        data: string,
        options: { readonly mode: number; readonly flag: string },
      ) => {
        const handle = await fs.open(file, options.flag, options.mode)
        try {
          for (const name of [HEADERS_FILE, ENDPOINT_FILE]) {
            const text = await fs.readFile(path.join(userData, name), "utf8").catch(() => undefined)
            if (text === undefined) continue
            reads++
            try {
              JSON.parse(text)
            } catch {
              partial.push({ earlier, text })
            }
          }
          await handle.writeFile(data)
        } finally {
          await handle.close()
        }
      }) as unknown as typeof fs.writeFile)
      try {
        const app = await started({ userData })
        await app.stop()
      } finally {
        writeFile.mockRestore()
      }
    }
    expect(partial).toEqual([])
    expect(reads).toBeGreaterThan(0)
  })

  it("fails when it cannot write its files, leaving none, and stops listening", async () => {
    const free = net.createServer()
    await new Promise<void>((resolve) => {
      free.listen(0, "127.0.0.1", resolve)
    })
    const port = (free.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => {
      free.close(() => resolve())
    })
    const userData = userDataFolder()
    // Where the endpoint file goes, a folder: the headers file is written first.
    mkdirSync(path.join(userData, ENDPOINT_FILE))
    const { client } = stubClient()
    const exit = await Effect.runPromiseExit(
      Effect.scoped(listen({ port, token: TOKEN, client, version: "0.31.0", userData })),
    )
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("could not be written")
    // Nothing else is left: not the headers file, nor the file it wrote to go where the folder is.
    expect(readdirSync(userData)).toEqual([ENDPOINT_FILE])
    expect(await request(port, {}).catch((error: NodeJS.ErrnoException) => error.code)).toBe(
      "ECONNREFUSED",
    )
  })

  it("fails on a port another server holds, and writes no file", async () => {
    const holder = net.createServer()
    await new Promise<void>((resolve) => {
      holder.listen(0, "127.0.0.1", resolve)
    })
    const port = (holder.address() as net.AddressInfo).port
    const userData = userDataFolder()
    const { client } = stubClient()
    try {
      const exit = await Effect.runPromiseExit(
        Effect.scoped(listen({ port, token: TOKEN, client, version: "0.31.0", userData })),
      )
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("ListenFailed")
      expect(() => statSync(path.join(userData, HEADERS_FILE))).toThrow()
      expect(() => statSync(path.join(userData, ENDPOINT_FILE))).toThrow()
    } finally {
      holder.close()
    }
  })
})
