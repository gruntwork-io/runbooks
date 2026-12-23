import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import * as net from "node:net"
import os from "node:os"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Effect, Option, Schema, Stream } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type AgentListenerView, type EngineClient, PERSON_ONLY } from "@runbooks/core/protocol"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import {
  type AgentEndpoint,
  DEFAULT_PORT,
  ENDPOINT_FILE,
  HEADERS_FILE,
  TEST_PORT_VARIABLE,
} from "@runbooks/platform-node/mcp/contract"
import { agentPort, serveAgentAccess } from "./agentAccess.ts"
import { appEngine } from "./engine.ts"

const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/inputs/testdata/end-to-end")
const WAITS = path.resolve(import.meta.dirname, "../../../blocks/check/testdata/waits")
const WAITING = Schema.decodeSync(BlockId)("waits")

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-agent-access-")))
  mkdirSync(userData())
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const userData = () => path.join(folder, "user data")
const endpointFile = () => path.join(userData(), ENDPOINT_FILE)
const headersFile = () => path.join(userData(), HEADERS_FILE)

async function until(holds: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    if (holds()) return
    await Bun.sleep(10)
  }
  throw new Error(`Still not ${what} after two seconds`)
}

async function endpoint(): Promise<AgentEndpoint> {
  await until(() => existsSync(endpointFile()), "listening")
  return JSON.parse(readFileSync(endpointFile(), "utf8")) as AgentEndpoint
}

const connected = async ({ url, headers }: AgentEndpoint) => {
  const mcp = new Client({ name: "agent", version: "0.0.0" })
  await mcp.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  return mcp
}

const withApp = (
  use: (
    person: <A, E>(command: (client: EngineClient) => Effect.Effect<A, E>) => Promise<A>,
  ) => Promise<void>,
  options: {
    readonly port?: number
    readonly logs?: Array<string>
    readonly views?: Array<AgentListenerView>
  } = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const person = yield* makeInProcessClient("person")
      const { views } = options
      if (views !== undefined)
        yield* Effect.forkScoped(
          Stream.runForEach(person.WatchAgentListener(), ({ listener }) =>
            Effect.sync(() => {
              if (JSON.stringify(views.at(-1)) !== JSON.stringify(listener)) views.push(listener)
            }),
          ),
        )
      yield* serveAgentAccess({
        userData: userData(),
        version: "0.31.0",
        port: options.port ?? 0,
        log: (line) => options.logs?.push(line),
      })
      yield* Effect.tryPromise(() => use((command) => Effect.runPromise(command(person))))
    }).pipe(
      Effect.scoped,
      Effect.provide(
        appEngine({
          watch: "off",
          systemTrust: unchangedSystemTrust,
          boilerplate: {
            path: "/app/resources/bin/boilerplate",
            whenMissing: "Reinstall the test app.",
          },
          previewParserWorker: "/app/main/previewParserWorker.js",
          boilerplateWasm: {
            folder: "/app/resources/wasm",
            whenMissing: "Reinstall the test app.",
            worker: "/app/main/wasmWorker.js",
          },
          userData: userData(),
          legacySettings: userData(),
          appVersion: "0.31.0",
          processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
          packaged: true,
          plugins: {
            binDir: "/app/resources/bin",
            lockFile: "/app/resources/plugins.lock",
            whenMissing: "Reinstall.",
          },
          sessionCipher: testSessionCipher({ key: 1 }),
        }),
      ),
    ),
  )

const access = (on: boolean) => (client: EngineClient) =>
  client.ChangeSettings({ changes: { agentAccess: on } })

const openTrusted = (client: EngineClient) =>
  Effect.gen(function* () {
    const opened = yield* client.OpenSession({ path: path.join(WAITS, "runbook.mdx") })
    if (opened._tag !== "Opened") throw new Error("the runbook did not open")
    const { session, trust } = opened.session
    yield* client.TrustSession({ session, hash: trust.hash })
    return session
  })

const answered = async (mcp: Client, name: string, args: Record<string, unknown>) => {
  const { structuredContent } = await mcp.callTool({ name, arguments: args })
  return (structuredContent as { readonly result: any }).result
}

describe("the app's agent access", () => {
  it("serves no command of the person's over its connection, by any name, nor to an agent that says it is the person", async () => {
    await withApp(async (person) => {
      const session = await person(openTrusted)
      await person(access(true))
      const mcp = await connected(await endpoint())
      const now = () =>
        person((client) => Effect.all([client.GetSession({ session }), client.GetSettings()]))
      const before = await now()
      const taken = async (name: string, args: Record<string, unknown>) =>
        await mcp.callTool({ name, arguments: args }).then(
          ({ isError }) => isError !== true,
          () => false,
        )
      try {
        const { tools } = await mcp.listTools()
        const served: string[] = []
        for (const command of PERSON_ONLY) {
          const snake = command.replace(/(?<=[a-z])(?=[A-Z])/g, "_").toLowerCase()
          for (const name of [command, snake]) if (await taken(name, { session })) served.push(name)
        }
        expect(served).toEqual([])
        const believed: string[] = []
        for (const { name } of tools)
          if (await taken(name, { session, block: WAITING, origin: "person" })) believed.push(name)
        expect(believed).toEqual([])
        expect(await now()).toEqual(before)
      } finally {
        await mcp.close()
      }
    })
  }, 20_000)

  it("keeps a run the person started going whichever agent asks to stop it, also one that connects again, until they approve", async () => {
    await withApp(async (person) => {
      const session = await person(openTrusted)
      await person(access(true))
      const at = await endpoint()
      const block = { session, block: WAITING }
      const shown = () =>
        person((client) =>
          Effect.map(client.GetSession({ session }), ({ blocks }) =>
            blocks.find(({ block: id }) => id === WAITING),
          ),
        )
      const first = await connected(at)
      const asked = await answered(first, "run_block", block)
      await person((client) =>
        client.ResolveApproval({ session, approval: asked.approval, approve: true }),
      )
      expect(await answered(first, "cancel_block", block)).toBe("cancelled")
      await person((client) => client.RunBlock({ session, block: WAITING }))
      const stop = await answered(first, "cancel_block", block)
      expect(stop._tag).toBe("AwaitingApproval")
      await first.close()
      const second = await connected(at)
      try {
        expect(await answered(second, "cancel_block", block)).toEqual(stop)
        expect(await shown()).toMatchObject({
          status: { _tag: "Running" },
          approval: { action: "cancel", approval: stop.approval },
        })
        await person((client) =>
          client.ResolveApproval({ session, approval: stop.approval, approve: true }),
        )
        const { block: ended } = await answered(second, "wait_for_block", block)
        expect(ended.status._tag).toBe("Failed")
      } finally {
        await second.close()
      }
    })
  }, 20_000)

  it("listens only while access is on, removing the files an earlier run left before it starts", async () => {
    writeFileSync(endpointFile(), '{"url":"http://127.0.0.1:1/mcp","headers":{}}\n')
    writeFileSync(headersFile(), '{"Authorization":"Bearer stale"}\n')
    const logs: Array<string> = []
    const views: Array<AgentListenerView> = []
    await withApp(
      async (person) => {
        expect([existsSync(endpointFile()), existsSync(headersFile())]).toEqual([false, false])
        await Bun.sleep(100)
        expect(existsSync(endpointFile())).toBe(false)
        expect(views).toEqual([{ _tag: "NotListening" }])
        const off = views.length

        await person(access(true))
        const first = await endpoint()
        expect(first.url).toStartWith("http://127.0.0.1:")
        await until(() => logs.length > 0, "logged")
        expect(logs).toEqual([`Agent access is on: agents reach the app at ${first.url}.`])
        await until(() => views.length > off, "told it listens")
        expect(views.slice(off)).toEqual([
          { _tag: "Listening", url: first.url, headersFile: headersFile() },
        ])
        const mcp = await connected(first)
        try {
          const settings = await mcp.callTool({ name: "get_settings", arguments: {} })
          expect(settings.structuredContent).toMatchObject({
            result: { settings: { agentAccess: true } },
          })
        } finally {
          await mcp.close()
        }
      },
      { logs, views },
    )
    expect([existsSync(endpointFile()), existsSync(headersFile())]).toEqual([false, false])
  })

  it("stops when access goes off, ending a call in flight, and listens again with the launch's token when it comes back on", async () => {
    const views: Array<AgentListenerView> = []
    await withApp(
      async (person) => {
        const opened = await person((client) =>
          client.OpenSession({ path: path.join(FIXTURE, "runbook.mdx") }),
        )
        if (opened._tag !== "Opened") throw new Error("the fixture did not open")
        const { session } = opened.session
        await person(access(true))
        const first = await endpoint()
        const mcp = await connected(first)
        try {
          await person((client) => client.ChangeSettings({ changes: { theme: "dark" } }))
          await Bun.sleep(100)
          const page = await mcp.callTool({ name: "read_events", arguments: { session } })
          const { next } = (page.structuredContent as { result: { next?: number } }).result
          const now = await person((client) => Stream.runHead(client.WatchAgentListener()))
          expect(Option.getOrThrow(now).agent).toEqual({ lastAction: null })
          const waiting = mcp
            .callTool(
              { name: "read_events", arguments: { session, after: next, timeoutMillis: 50_000 } },
              { timeout: 60_000 },
            )
            .then(
              () => "answered",
              () => "ended",
            )
          await Bun.sleep(100)
          await person(access(false))
          expect(await waiting).toBe("ended")
          await until(() => !existsSync(endpointFile()), "stopped")
          expect(existsSync(headersFile())).toBe(false)
          await until(() => views.at(-1)?._tag === "NotListening", "told it stopped")
          const refused = await fetch(first.url, { method: "POST", headers: first.headers }).catch(
            (error: { readonly code?: string }) => error.code,
          )
          expect(refused).toBe("ECONNREFUSED")
        } finally {
          await mcp.close()
        }

        await person(access(true))
        const again = await endpoint()
        expect(again.headers).toEqual(first.headers)
        expect(JSON.parse(readFileSync(headersFile(), "utf8"))).toEqual(first.headers)
        await until(() => views.at(-1)?._tag === "Listening", "told it listens again")
        expect(views.at(-1)).toEqual({
          _tag: "Listening",
          url: again.url,
          headersFile: headersFile(),
        })
      },
      { views },
    )
  }, 20_000)

  it("goes on without listening, saying why, when another server holds its port", async () => {
    const holder = net.createServer()
    await new Promise<void>((resolve) => {
      holder.listen(0, "127.0.0.1", resolve)
    })
    const port = (holder.address() as net.AddressInfo).port
    const logs: Array<string> = []
    const views: Array<AgentListenerView> = []
    try {
      await withApp(
        async (person) => {
          await person(access(true))
          await until(() => logs.length > 0, "logged")
          expect(logs[0]).toStartWith("Agent access is on, but no agent can reach the app:")
          expect(existsSync(endpointFile())).toBe(false)
          const settings = await person((client) => client.GetSettings())
          expect(settings.settings.agentAccess).toBe(true)
          await until(() => views.at(-1)?._tag === "CannotListen", "told it cannot listen")
          expect(views.at(-1)).toMatchObject({
            _tag: "CannotListen",
            // Node's and Bun's words differ, but each names the port.
            reason: expect.stringContaining(String(port)),
          })
          await person(access(false))
          await until(() => views.at(-1)?._tag === "NotListening", "told it is off")
        },
        { port, logs, views },
      )
    } finally {
      holder.close()
    }
  })
})

describe("agentPort", () => {
  it("is DEFAULT_PORT in a packaged app, whatever its environment names", () => {
    expect(agentPort(true, {})).toBe(DEFAULT_PORT)
    expect(agentPort(true, { [TEST_PORT_VARIABLE]: "0" })).toBe(DEFAULT_PORT)
  })

  it("is the port an unpackaged app's environment names, 0 for any free one, and DEFAULT_PORT for none or no port", () => {
    expect(agentPort(false, {})).toBe(DEFAULT_PORT)
    expect(agentPort(false, { [TEST_PORT_VARIABLE]: "0" })).toBe(0)
    expect(agentPort(false, { [TEST_PORT_VARIABLE]: "51234" })).toBe(51234)
    for (const notAPort of ["", "-1", "1.5", "65536", "abc", " 80"])
      expect(agentPort(false, { [TEST_PORT_VARIABLE]: notAPort })).toBe(DEFAULT_PORT)
  })
})
