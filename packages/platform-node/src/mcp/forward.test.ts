import { afterAll, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client"
import {
  type CallToolResult,
  createMcpHandler,
  fromJsonSchema,
  McpServer,
} from "@modelcontextprotocol/server"
import { Effect, Exit, Scope } from "effect"
import { type EngineClient, type SettingsView, UnknownSession } from "@runbooks/core/protocol"
import { DEFAULT_SETTINGS } from "@runbooks/core/settings"
import { ENDPOINT_FILE } from "./contract.ts"
import { appDataFolder } from "../layers/appDataFolder.ts"
import { makeForwardingServer } from "./forward.ts"
import { listen } from "./listener.ts"

const VIEW: SettingsView = { settings: DEFAULT_SETTINGS, file: "/settings.json", problems: [] }

const work = mkdtempSync(path.join(tmpdir(), "mcp-forward-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))
let folders = 0
const userDataFolder = () => mkdtempSync(path.join(work, `${folders++}-`))

function appClient() {
  const state = { started: false, stopped: false, suggested: 0 }
  const client = {
    GetSettings: () => Effect.succeed(VIEW),
    GetSession: ({ session }: { readonly session: string }) =>
      Effect.fail(new UnknownSession({ session })),
    WaitForBlock: () =>
      Effect.sync(() => (state.started = true)).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => (state.stopped = true))),
      ),
    Suggest: () => Effect.sync(() => (state.suggested += 1)),
  } as unknown as EngineClient
  return { client, state }
}

async function appListening(userData: string, token: string) {
  const scope = Effect.runSync(Scope.make())
  const { client, state } = appClient()
  const endpoint = await Effect.runPromise(
    Scope.provide(listen({ port: 0, token, client, version: "0.31.0", userData }), scope),
  )
  return { endpoint, state, stop: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

const answering = (structured: Record<string, unknown>, isError = false): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(structured) }],
  structuredContent: structured,
  ...(isError ? { isError } : {}),
})

/** An app with no list_sessions, whose get_session takes only a `runbook`. */
async function otherAppListening(
  userData: string,
  version: string,
  getSettings: () => CallToolResult = () => answering({ result: VIEW }),
) {
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: "runbooks", version }, { capabilities: { tools: {} } })
    mcp.registerTool("get_settings", {}, getSettings)
    mcp.registerTool(
      "get_session",
      {
        inputSchema: fromJsonSchema({
          type: "object",
          properties: { runbook: { type: "string" } },
          required: ["runbook"],
          additionalProperties: false,
        }),
      },
      () => answering({ result: {} }),
    )
    return mcp
  })
  const server = http.createServer((request, response) => {
    void (async () => {
      const chunks: Array<Buffer> = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const answered = await handler.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: request.method ?? "GET",
          headers: request.headers as Record<string, string>,
          ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
        }),
      )
      response.writeHead(answered.status, Object.fromEntries(answered.headers))
      response.end(Buffer.from(await answered.arrayBuffer()))
    })()
  })
  await new Promise<void>((listening) => {
    server.listen(0, "127.0.0.1", listening)
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  const headers = { Authorization: "Bearer token" }
  writeFileSync(path.join(userData, ENDPOINT_FILE), JSON.stringify({ url, headers }))
  return {
    stop: async () => {
      await handler.close()
      server.closeAllConnections()
      await new Promise<void>((closed) => {
        server.close(() => closed())
      })
    },
  }
}

async function forwarding(userData: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await makeForwardingServer(userData, "0.31.0").connect(serverSide)
  const mcp = new Client({ name: "agent", version: "0.0.0" })
  await mcp.connect(clientSide)
  return { mcp, close: () => mcp.close() }
}

const errorOf = (result: { readonly structuredContent?: unknown }) =>
  (result.structuredContent as { readonly error?: Record<string, string> } | undefined)?.error

describe("runbooks mcp --app's forwarding", () => {
  it("answers each call AppUnavailable while no app serves agents, naming the file it looked for", async () => {
    const userData = userDataFolder()
    const agent = await forwarding(userData)
    try {
      const missing = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
      expect(missing.isError).toBe(true)
      expect(errorOf(missing)?._tag).toBe("AppUnavailable")
      expect(errorOf(missing)?.message).toContain(path.join(userData, ENDPOINT_FILE))

      writeFileSync(path.join(userData, ENDPOINT_FILE), '{"url":"http://127.0.0.1:1/mcp"}\n')
      const unnamed = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
      expect(errorOf(unnamed)).toEqual({
        _tag: "AppUnavailable",
        message: `${path.join(userData, ENDPOINT_FILE)} does not say where the app listens.`,
      })
    } finally {
      await agent.close()
    }
  })

  it("answers AppUnavailable for a file that names any URL but the loopback address and the MCP path, and sends nothing there", async () => {
    const userData = userDataFolder()
    let received = 0
    const elsewhere = http.createServer((_, response) => {
      received++
      response.writeHead(200).end()
    })
    await new Promise<void>((listening) => {
      elsewhere.listen(0, "127.0.0.1", listening)
    })
    const { port } = elsewhere.address() as AddressInfo
    const agent = await forwarding(userData)
    try {
      for (const url of [
        `http://127.0.0.1:${port}/elsewhere`,
        `http://localhost:${port}/mcp`,
        `https://127.0.0.1:${port}/mcp`,
        "http://evil.example/mcp",
      ]) {
        const headers = { Authorization: "Bearer planted" }
        writeFileSync(path.join(userData, ENDPOINT_FILE), `${JSON.stringify({ url, headers })}\n`)
        const planted = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
        expect(errorOf(planted)).toEqual({
          _tag: "AppUnavailable",
          message: `${path.join(userData, ENDPOINT_FILE)} does not say where the app listens.`,
        })
      }
      expect(received).toBe(0)
    } finally {
      await agent.close()
      await new Promise<void>((closed) => {
        elsewhere.close(() => closed())
      })
    }
  })

  it("forwards each call to the app, and answers as the app did, results and errors alike", async () => {
    const userData = userDataFolder()
    const app = await appListening(userData, "token-1")
    const agent = await forwarding(userData)
    try {
      const settings = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
      expect(settings.isError ?? false).toBe(false)
      expect(settings.structuredContent).toEqual({ result: VIEW })
      const unknown = await agent.mcp.callTool({
        name: "get_session",
        arguments: { session: "00000000-0000-7000-8000-000000000001" },
      })
      expect(unknown.isError).toBe(true)
      expect(errorOf(unknown)).toEqual({
        _tag: "UnknownSession",
        session: "00000000-0000-7000-8000-000000000001",
      })
      const extra = await agent.mcp.callTool({
        name: "get_settings",
        arguments: { origin: "person" },
      })
      expect(extra.isError).toBe(true)
      expect(JSON.stringify(extra.content)).toContain("Input validation error")
    } finally {
      await agent.close()
      await app.stop()
    }
  })

  it("has no call that asks for what a field suggests, forwarded or sent to the app itself", async () => {
    const userData = userDataFolder()
    const app = await appListening(userData, "token-1")
    const agent = await forwarding(userData)
    const direct = new Client({ name: "agent", version: "0.0.0" })
    await direct.connect(
      new StreamableHTTPClientTransport(new URL(app.endpoint.url), {
        requestInit: { headers: app.endpoint.headers },
      }),
    )
    const ask = { session: "s", block: "form", field: "Account", query: "" }
    try {
      for (const mcp of [agent.mcp, direct]) {
        const { tools } = await mcp.listTools()
        expect(tools.filter(({ name }) => /suggest/i.test(name))).toEqual([])
        for (const name of ["suggest", "Suggest", "get_suggestions"]) {
          const answer = await mcp.callTool({ name, arguments: ask }).catch((error: Error) => error)
          expect(answer).toBeInstanceOf(Error)
        }
        const settings = await mcp.callTool({ name: "get_settings", arguments: {} })
        expect(settings.structuredContent).toEqual({ result: VIEW })
      }
      expect(app.state.suggested).toBe(0)
    } finally {
      await direct.close()
      await agent.close()
      await app.stop()
    }
  })

  it("follows the app: unavailable once it stops, and forwarding again once it starts on another port and token", async () => {
    const userData = userDataFolder()
    const first = await appListening(userData, "token-1")
    const agent = await forwarding(userData)
    try {
      const before = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
      expect(before.structuredContent).toEqual({ result: VIEW })
      await first.stop()
      const stopped = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
      expect(errorOf(stopped)?._tag).toBe("AppUnavailable")

      writeFileSync(path.join(userData, ENDPOINT_FILE), `${JSON.stringify(first.endpoint)}\n`)
      const crashed = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
      expect(errorOf(crashed)?._tag).toBe("AppUnavailable")
      expect(errorOf(crashed)?.message).toContain(`The app at ${first.endpoint.url} did not answer`)

      const second = await appListening(userData, "token-2")
      try {
        expect(second.endpoint.url).not.toBe(first.endpoint.url)
        const after = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
        expect(after.structuredContent).toEqual({ result: VIEW })
      } finally {
        await second.stop()
      }
    } finally {
      await agent.close()
    }
  })

  it("cancels in the app a call the agent cancels", async () => {
    const userData = userDataFolder()
    const app = await appListening(userData, "token-1")
    const agent = await forwarding(userData)
    try {
      const cancel = new AbortController()
      const waiting = agent.mcp
        .callTool(
          {
            name: "wait_for_block",
            arguments: { session: "00000000-0000-7000-8000-000000000001", block: "b" },
          },
          { signal: cancel.signal },
        )
        .then(
          () => "answered",
          () => "cancelled",
        )
      for (let i = 0; i < 200 && !app.state.started; i++) await Bun.sleep(10)
      expect(app.state.started).toBe(true)
      cancel.abort()
      expect(await waiting).toBe("cancelled")
      for (let i = 0; i < 200 && !app.state.stopped; i++) await Bun.sleep(10)
      expect(app.state.stopped).toBe(true)
    } finally {
      await agent.close()
      await app.stop()
    }
  })

  it("lists no output schema, which an app of another version need not keep to", async () => {
    const agent = await forwarding(userDataFolder())
    try {
      const { tools } = await agent.mcp.listTools()
      expect(tools).not.toBeEmpty()
      const withSchema = tools.filter((tool) => tool.outputSchema !== undefined)
      expect(withSchema.map(({ name }) => name)).toEqual([])
    } finally {
      await agent.close()
    }
  })

  const { file, ...withoutFile } = VIEW
  it.each([
    ["of the shape this server expects", VIEW],
    ["with a key this server doesn't know", { ...VIEW, brandNew: true }],
    ["without a key this server expects", withoutFile],
    ["with another type for a key", { ...VIEW, file: { path: file } }],
  ])("hands on the app's answer %s, to a client that has listed the tools", async (_, result) => {
    const userData = userDataFolder()
    const sent = answering({ result })
    const app = await otherAppListening(userData, "9.9.9", () => sent)
    const agent = await forwarding(userData)
    try {
      await agent.mcp.listTools()
      expect(await agent.mcp.callTool({ name: "get_settings", arguments: {} })).toEqual(sent)
    } finally {
      await agent.close()
      await app.stop()
    }
  })

  const REFUSED_BY_THE_APP = [
    ["has no such tool", { name: "list_sessions", arguments: {} }],
    [
      "takes another input",
      { name: "get_session", arguments: { session: "00000000-0000-7000-8000-000000000001" } },
    ],
  ] as const

  it.each(REFUSED_BY_THE_APP)(
    "names both versions and says what to restart when an app of another version %s",
    async (_, call) => {
      const userData = userDataFolder()
      const app = await otherAppListening(userData, "9.9.9")
      const agent = await forwarding(userData)
      try {
        const refused = await agent.mcp.callTool(call)
        expect(refused.isError).toBe(true)
        expect(errorOf(refused)?._tag).toBe("VersionsDiffer")
        const message = errorOf(refused)?.message
        expect(message).toContain("This MCP server is Runbooks 0.31.0")
        expect(message).toContain("the app is Runbooks 9.9.9")
        expect(message).toContain("Restart this MCP server")
        expect(message).toContain(call.name)
      } finally {
        await agent.close()
        await app.stop()
      }
    },
  )

  it.each(REFUSED_BY_THE_APP)(
    "says nothing about versions when an app of its own version %s",
    async (_, call) => {
      const userData = userDataFolder()
      const app = await otherAppListening(userData, "0.31.0")
      const agent = await forwarding(userData)
      try {
        const refused = await agent.mcp.callTool(call)
        expect(refused.isError).toBe(true)
        expect(JSON.stringify(refused)).toContain(call.name)
        expect(JSON.stringify(refused)).not.toMatch(/VersionsDiffer|0\.31\.0/)
      } finally {
        await agent.close()
        await app.stop()
      }
    },
  )

  it("hands on what the engine of an app of another version refuses, and a bug in it, as the app sent them", async () => {
    const userData = userDataFolder()
    const refusal = answering({ error: { _tag: "Forbidden", reason: "NotAllowed" } }, true)
    const bug = { content: [{ type: "text" as const, text: "a bug" }], isError: true }
    for (const sent of [refusal, bug]) {
      const app = await otherAppListening(userData, "9.9.9", () => sent)
      const agent = await forwarding(userData)
      try {
        expect(await agent.mcp.callTool({ name: "get_settings", arguments: {} })).toEqual(sent)
      } finally {
        await agent.close()
        await app.stop()
      }
    }
  })

  it("looks for the app's folder where Electron keeps its app data", () => {
    const home = "/home/me"
    expect(appDataFolder("darwin", {}, home)).toBe(
      path.join(home, "Library", "Application Support"),
    )
    expect(appDataFolder("win32", { APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, home)).toBe(
      "C:\\Users\\me\\AppData\\Roaming",
    )
    expect(appDataFolder("linux", {}, home)).toBe(path.join(home, ".config"))
    expect(appDataFolder("linux", { XDG_CONFIG_HOME: "/xdg" }, home)).toBe("/xdg")
    expect(appDataFolder("linux", { XDG_CONFIG_HOME: "relative" }, home)).toBe(
      path.join(home, ".config"),
    )
    expect(appDataFolder("linux", {}, "")).toBe(path.join(userInfo().homedir, ".config"))
  })
})
