import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { Effect, Exit, Scope } from "effect"
import * as registry from "@runbooks/blocks"
import type { EngineClient, SettingsView } from "@runbooks/core/protocol"
import { MAX_ERRORS } from "@runbooks/core/document/configError"
import { DEFAULT_SETTINGS } from "@runbooks/core/settings"
import { ENDPOINT_FILE } from "@runbooks/platform-node/mcp/contract"
import { listen } from "@runbooks/platform-node/mcp/listener"
import { EXIT } from "./contract.ts"
import { runCliForTest, tempFolder } from "./test-utils/runCliForTest.ts"

const MAIN = path.join(import.meta.dirname, "main.ts")
const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/aws-auth/testdata/mcp")
/**
 * A proxy on 127.0.0.1 that notes the first line of each request it is sent
 * (a CONNECT names the host) and refuses it. Pointed at by HTTPS_PROXY and
 * HTTP_PROXY, which Bun's fetch goes through, it shows what would have gone
 * out while nothing does.
 */
const refusingProxy = async () => {
  const requests: string[] = []
  const server = createServer((socket) => {
    socket.once("data", (data) => {
      requests.push(data.toString().split("\r\n")[0] ?? "")
      socket.destroy()
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, requests, close: () => server.close() }
}

const OUT_OF_MEMORY_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/out-of-memory",
)

const PICKER_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/dir-picker/testdata/root-dir",
)

const LINKS_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/dir-picker/testdata/links")

const GIT_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/git-auth/testdata/prefixed")

const SIGNED_IN_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/google-auth/testdata/detect",
)

const STOP_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/stop")

const PRINCIPAL_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/azure-auth/testdata/service-principal-tenants",
)

const SOURCE_FILES_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/command/testdata/runbook-source-files",
)

const TENANTS_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/azure-auth/testdata/tenants/runbook.mdx",
)

const SECRET_DEFAULT = "s3cr3t-default-never-shown"
const SECRET_FIELD = "s3cr3t-typed-never-shown"
const SECRET_KEY = "fake-aws-secret-0001"

let folder: ReturnType<typeof tempFolder>
let runbook: string
let home: string

/** For a describe whose tests run one at a time, and so can share `folder`. */
const eachInItsFolder = () => {
  beforeEach(() => {
    folder = tempFolder()
    const root = realpathSync(folder.path)
    runbook = path.join(root, "headless")
    home = path.join(root, "home")
    cpSync(FIXTURE, runbook, { recursive: true })
    mkdirSync(home)
  })

  afterEach(() => {
    folder.remove()
  })
}

const ENV = (at = home) => ({
  PATH: process.env["PATH"] ?? "",
  HOME: at,
  TMPDIR: at,
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  RUNBOOKS_FAKE_CREDENTIALS: "1",
})

const serverFolders = () => readdirSync(home).filter((name) => name.startsWith("runbooks-mcp-"))

const mcpWith = (argv: ReadonlyArray<string>, input: string) =>
  spawnSync(process.execPath, [MAIN, "mcp", ...argv], {
    env: ENV(),
    cwd: folder.path,
    input,
    encoding: "utf8",
    timeout: 20_000,
  })

describe("runbooks mcp, headless", () => {
  eachInItsFolder()

  it("runs on a fixture with the sensitive default it names", () => {
    expect(readFileSync(path.join(FIXTURE, "runbook.mdx"), "utf8")).toContain(SECRET_DEFAULT)
  })

  it("opens and trusts each runbook it is given, as you, and ends with 0 when the agent closes stdin", () => {
    const ran = mcpWith(["headless"], "")
    expect(ran.stderr).toContain("Opened and trusted, as you: headless/runbook.mdx")
    expect(ran.stderr).toContain("Serving the Runbooks MCP tools on stdio.")
    expect(ran.stdout).toBe("")
    expect(ran.status).toBe(0)
    expect(ran.stderr).toMatch(/^Working folders: .+[/\\]runbooks-mcp-\w+[/\\]working$/mu)
    expect(serverFolders()).toEqual([])
  })

  it("closes the connection on a message over 4 MiB, saying so on stderr, and exits with messageTooLarge", () => {
    for (const argv of [["headless"], ["--app"]]) {
      const ran = mcpWith(argv, `${"x".repeat(4 * 1024 * 1024 + 1)}\n`)
      expect(ran.stderr).toContain(
        "MCP over stdio: ReadBuffer exceeded maximum size of 4194304 bytes",
      )
      expect(ran.stdout).toBe("")
      expect({ argv, status: ran.status }).toEqual({ argv, status: EXIT.messageTooLarge })
    }
  })

  it("with --app, ends with 0 when the agent closes stdin", () => {
    const ran = mcpWith(["--app"], "")
    expect(ran.stdout).toBe("")
    expect(ran.status).toBe(EXIT.success)
  })

  it("answers initialize, then ends with 0 when the agent closes stdin, headless and with --app", () => {
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    }
    for (const argv of [["headless"], ["--app"]]) {
      const ran = mcpWith(argv, `${JSON.stringify(initialize)}\n`)
      expect({ argv, answered: ran.stdout }).toEqual({
        argv,
        answered: expect.stringContaining('"serverInfo":{"name":"runbooks"'),
      })
      expect({ argv, status: ran.status }).toEqual({ argv, status: EXIT.success })
    }
  })

  it("tells the agent no window is open: nothing awaits approval, and it answers a folder's question itself", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "headless"],
      env: ENV(),
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    try {
      const { tools } = await mcp.listTools()
      const runBlock = tools.find((tool) => tool.name === "run_block")?.description
      expect(runBlock).toMatch(/no window is open/i)
      expect(runBlock).toContain("`answer: { choice, subject }`")
      expect(runBlock).not.toContain("wait_for_block")
      expect(mcp.getInstructions()).toMatch(/no window is open/i)
      expect(mcp.getInstructions()).toMatch(/nothing awaits the person's approval/i)
    } finally {
      await mcp.close()
    }
  }, 30_000)

  it("runs a script with the runbook's folder as it read it at start: an edit on disk since reaches no run until it starts again", async () => {
    const source = path.join(realpathSync(folder.path), "source")
    cpSync(SOURCE_FILES_FIXTURE, source, { recursive: true })
    const lib = path.join(source, "scripts", "lib.sh")
    const outcomes = async (runs: number, between: () => void = () => {}) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MAIN, "mcp", "source"],
        env: ENV(),
        cwd: folder.path,
        stderr: "pipe",
      })
      const mcp = new Client({ name: "test", version: "0.0.0" })
      await mcp.connect(transport)
      try {
        const call = async (name: string, args: Record<string, unknown>) =>
          ((await mcp.callTool({ name, arguments: args })).structuredContent as { result: any })
            .result
        const [listed] = await call("list_sessions", {})
        const session: string = listed.session
        const seen: unknown[] = []
        for (let run = 0; run < runs; run++) {
          if (run > 0) between()
          expect((await call("run_block", { session, block: "sibling" }))._tag).toBe("Started")
          const waited = await call("wait_for_block", {
            session,
            block: "sibling",
            timeoutMillis: 30_000,
          })
          expect(waited.block.status).toEqual({ _tag: "Done", outcome: "success" })
          seen.push(waited.block.outputs.message.value)
        }
        return seen
      } finally {
        await mcp.close()
      }
    }
    const edit = () => writeFileSync(lib, 'greeting() {\n  echo "edited"\n}\n')
    expect(await outcomes(2, edit)).toEqual(["hello from lib.sh", "hello from lib.sh"])
    expect(await outcomes(1)).toEqual(["edited"])
  }, 60_000)

  it("holds no secret in any tool's result: a sensitive field's default and value, and a key typed into AwsAuth", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "headless"],
      env: ENV(),
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    const stderr: string[] = []
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()))
    const seen: string[] = []
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await mcp.callTool({ name, arguments: args })
      seen.push(JSON.stringify(result))
      expect(result.isError ?? false).toBe(false)
      return (result.structuredContent as { result: any }).result
    }
    try {
      const [listed] = await call("list_sessions", {})
      const session: string = listed.session
      expect(listed.path).toBe(path.join(runbook, "runbook.mdx"))

      await call("set_inputs", { session, block: "config", values: { password: SECRET_FIELD } })
      await call("confirm_inputs", { session, block: "config" })
      expect((await call("run_block", { session, block: "config" }))._tag).toBe("Submitted")
      let keys = await call("get_block", { session, block: "keys" })
      for (let tries = 0; keys.credential?._tag !== "SignedOut" && tries < 200; tries++) {
        await Bun.sleep(25)
        keys = await call("get_block", { session, block: "keys" })
      }
      expect(keys.credentialActions).toEqual(["SignIn"])
      expect(
        await call("act_on_block", { session, block: "keys", action: { _tag: "CheckAgain" } }),
      ).toEqual({ _tag: "NotAllowed", state: "SignedOut" })
      expect(
        await call("act_on_block", {
          session,
          block: "keys",
          action: { _tag: "CheckAgain", targets: { account: "123456789012" } },
        }),
      ).toEqual({ _tag: "NotAllowed", state: "SignedOut" })
      await call("act_on_block", {
        session,
        block: "keys",
        action: {
          _tag: "SignIn",
          method: "credentials",
          fields: { accessKeyId: "AKIAFAKE", secretAccessKey: SECRET_KEY },
        },
      })
      for (const block of ["greet", "deploy"]) {
        expect((await call("run_block", { session, block }))._tag).toBe("Started")
        const waited = await call("wait_for_block", { session, block, timeoutMillis: 30_000 })
        expect(waited.block.status).toEqual({ _tag: "Done", outcome: "success" })
      }

      await call("get_session", { session })
      await call("get_document", { session })
      await call("get_outputs", { session })
      await call("get_settings", {})
      await call("read_events", { session, limit: 1000 })
      for (const block of ["config", "keys", "greet", "deploy"]) {
        await call("get_block", { session, block, logLimit: 100 })
        await call("get_script_files", { session, block })
      }

      const close = await mcp.callTool({ name: "close_session", arguments: { session } })
      expect(close.structuredContent).toMatchObject({
        error: { _tag: "Forbidden", command: "CloseSession", reason: "openedByPerson" },
      })
    } finally {
      await mcp.close()
    }
    expect(stderr.join("")).not.toContain("Stopped at once")
    expect(serverFolders()).toEqual([])
    const all = seen.join("\n")
    expect(all).toContain('"greeting"')
    for (const secret of [SECRET_DEFAULT, SECRET_FIELD, SECRET_KEY])
      expect(all).not.toContain(secret)
  }, 60_000)

  it("gives an agent a refused runbook's first 100 errors, and one that counts the rest", async () => {
    const many = path.join(folder.path, "many")
    mkdirSync(many)
    writeFileSync(
      path.join(many, "runbook.mdx"),
      Array.from({ length: MAX_ERRORS + 30 }, () => "<style>p {}</style>").join("\n\n"),
    )
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "headless"],
      env: ENV(),
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    try {
      const opened = (
        (
          await mcp.callTool({
            name: "open_session",
            arguments: { path: path.join(many, "runbook.mdx") },
          })
        ).structuredContent as { result: { _tag: string; errors: { message: string }[] } }
      ).result
      expect(opened._tag).toBe("Invalid")
      expect(opened.errors).toHaveLength(MAX_ERRORS + 1)
      expect(opened.errors.at(-1)?.message).toBe(
        "And 30 more errors from here on, not listed one by one.",
      )
    } finally {
      await mcp.close()
    }
  }, 60_000)

  it("writes only JSON-RPC to stdout while a default's render runs the WASM out of memory", async () => {
    cpSync(OUT_OF_MEMORY_FIXTURE, path.join(folder.path, "huge"), { recursive: true })
    const child = spawn(process.execPath, [MAIN, "mcp", "huge"], { env: ENV(), cwd: folder.path })
    const exited = new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code))
    })
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    const parsed = (line: string): { readonly id?: number; readonly jsonrpc?: string } => {
      try {
        return JSON.parse(line)
      } catch {
        return {}
      }
    }
    let stdout = ""
    const answers = new Map<number, (answer: any) => void>()
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString()
      for (const line of stdout.split("\n")) {
        const { id } = parsed(line)
        if (id !== undefined) answers.get(id)?.(parsed(line))
      }
    })
    const say = (message: object) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    const ask = (id: number, method: string, params: object) =>
      new Promise<any>((resolve) => {
        answers.set(id, resolve)
        say({ id, method, params })
      })
    const call = async (id: number, name: string, args: object) =>
      (await ask(id, "tools/call", { name, arguments: args })).result.structuredContent.result

    await ask(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    })
    say({ method: "notifications/initialized" })
    const [{ session }] = await call(2, "list_sessions", {})
    // RunBlock waits for the renders its form's values wait on: by its answer Go has stopped, so stderr holds all it wrote.
    expect((await call(3, "run_block", { session, block: "config" }))._tag).toBe("Refused")
    const { fields } = await call(4, "get_block", { session, block: "config" })
    child.stdin.end()
    expect(await exited).toBe(EXIT.success)

    expect(fields[0].value).toEqual({
      _tag: "Shown",
      value: "{{ range until 500000000 }}{{ end }}done",
    })
    const lines = stdout.split("\n").filter((line) => line !== "")
    expect(lines.filter((line) => parsed(line).jsonrpc !== "2.0")).toEqual([])
    expect(lines.length).toBe(4)
    expect(stderr).toContain("Serving the Runbooks MCP tools on stdio.")
    expect(stderr).not.toContain("exit code")
    expect(stderr).not.toContain("runtime:")
  }, 60_000)

  it("stops serving at the first SIGTERM, with 0", async () => {
    const child = spawn(process.execPath, [MAIN, "mcp", "headless"], {
      env: ENV(),
      cwd: folder.path,
    })
    let stderr = ""
    const serving = new Promise<void>((resolve) => {
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString()
        if (stderr.includes("Serving the Runbooks MCP tools on stdio.")) resolve()
      })
    })
    const exited = new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code))
    })
    await Promise.race([serving, exited])
    expect(stderr).toContain("Serving the Runbooks MCP tools on stdio.")
    child.kill("SIGTERM")
    expect(await exited).toBe(0)
    expect(stderr).not.toContain("Stopped at once")
    expect(serverFolders()).toEqual([])
  }, 60_000)

  for (const end of ["a closed input", "a second signal"] as const)
    it(`keeps a working folder a script made an empty file in, and not the state, after ${end}`, async () => {
      const at = path.join(folder.path, "touch")
      const holding = path.join(folder.path, "holding")
      cpSync(STOP_FIXTURE, at, { recursive: true })
      writeFileSync(
        path.join(at, "scripts", "sleeps.sh"),
        `touch made
[ -n "\${HOLDING:-}" ] || exit 0
trap "" INT TERM
: > "$HOLDING"
sleep 30
`,
      )
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MAIN, "mcp", "touch"],
        env: { ...ENV(), ...(end === "a second signal" ? { HOLDING: holding } : {}) },
        cwd: folder.path,
        stderr: "pipe",
      })
      const mcp = new Client({ name: "test", version: "0.0.0" })
      await mcp.connect(transport)
      let stderr = ""
      transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
      let ended = false
      const closed = new Promise<void>((resolve) => {
        mcp.onclose = () => {
          ended = true
          resolve()
        }
      })
      const call = async (name: string, args: Record<string, unknown>) =>
        ((await mcp.callTool({ name, arguments: args })).structuredContent as { result: any })
          .result
      let session = ""
      try {
        session = (await call("list_sessions", {}))[0].session
        expect((await call("run_block", { session, block: "sleeps" }))._tag).toBe("Started")
        if (end === "a closed input") {
          const waited = await call("wait_for_block", { session, block: "sleeps" })
          expect(waited.block.status).toEqual({ _tag: "Done", outcome: "success" })
        } else {
          for (let waits = 0; !existsSync(holding) && waits < 500; waits++) await Bun.sleep(20)
          const pid = transport.pid!
          process.kill(pid, "SIGINT")
          await Bun.sleep(100)
          if (!ended) process.kill(pid, "SIGTERM")
          await closed
          expect(stderr).toContain("Stopped at once")
        }
      } finally {
        await mcp.close()
      }
      const [made = ""] = serverFolders()
      expect(readdirSync(path.join(home, made))).toEqual(["working"])
      expect(existsSync(path.join(home, made, "working", session, "made"))).toBe(true)
    }, 60_000)

  for (const [script, env] of [
    ["ends at the stop", {}],
    ["ignores the stop", { SLEEPS_IGNORE_STOP: "1" }],
  ] as const)
    it(`leaves no script and no sign-in's key when it is stopped as Claude Code stops it, with a script that ${script}`, async () => {
      const key = "fake-google-key-0001"
      const tmp = path.join(folder.path, "tmp")
      const pidsFile = path.join(folder.path, "pids")
      mkdirSync(tmp)
      cpSync(SIGNED_IN_FIXTURE, path.join(folder.path, "signed-in"), { recursive: true })
      cpSync(STOP_FIXTURE, path.join(folder.path, "stop"), { recursive: true })
      const pids = () =>
        existsSync(pidsFile)
          ? readFileSync(pidsFile, "utf8").split("\n").filter(Boolean).map(Number)
          : []
      const holdingKey = () =>
        readdirSync(tmp, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => path.join(entry.parentPath, entry.name))
          .filter((file) => readFileSync(file, "utf8").includes(key))
      const kill = (pid: number, signal: NodeJS.Signals) => {
        try {
          process.kill(pid, signal)
        } catch {}
      }
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MAIN, "mcp", "signed-in", "stop"],
        env: {
          ...ENV(),
          TMPDIR: tmp,
          PROD_GOOGLE_CREDENTIALS: key,
          SLEEPS_PIDS_FILE: pidsFile,
          ...env,
        },
        cwd: folder.path,
        stderr: "pipe",
      })
      const mcp = new Client({ name: "test", version: "0.0.0" })
      await mcp.connect(transport)
      let ended = false
      const end = new Promise<void>((resolve) => {
        mcp.onclose = () => {
          ended = true
          resolve()
        }
      })
      const call = async (name: string, args: Record<string, unknown>) =>
        ((await mcp.callTool({ name, arguments: args })).structuredContent as { result: any })
          .result
      try {
        const listed = await call("list_sessions", {})
        const sessionOf = (name: string): string =>
          listed.find((entry: any) => path.basename(path.dirname(entry.path)) === name).session
        const prod = { session: sessionOf("signed-in"), block: "prod" }
        let credential: any
        for (let waited = 0; credential?._tag !== "Ready" && waited < 500; waited++) {
          await Bun.sleep(20)
          credential = (await call("get_block", prod)).credential
        }
        expect(credential?._tag).toBe("Ready")
        const sleeps = { session: sessionOf("stop"), block: "sleeps" }
        expect((await call("run_block", sleeps))._tag).toBe("Started")
        for (let waited = 0; pids().length < 3 && waited < 500; waited++) await Bun.sleep(20)
        expect(pids()).toHaveLength(3)
        expect(holdingKey()).not.toEqual([])

        const pid = transport.pid!
        kill(pid, "SIGINT")
        await Bun.sleep(100)
        if (!ended) kill(pid, "SIGTERM")
        await end
        expect({ left: readdirSync(tmp), holdingKey: holdingKey() }).toEqual({
          left: [],
          holdingKey: [],
        })
      } finally {
        for (const pid of pids()) kill(pid, "SIGKILL")
        await mcp.close()
      }
    }, 60_000)
})

describe.concurrent("runbooks mcp, whose terminal closes while a script runs", () => {
  for (const first of ["stdin", "SIGHUP"] as const)
    it(`lets a script's processes clean up when its terminal closes, which closes stdin and sends SIGHUP, ${first} first`, async () => {
      const own = tempFolder()
      const pidsFile = path.join(own.path, "pids")
      const cleaned = path.join(own.path, "cleaned")
      const ownHome = path.join(own.path, "home")
      mkdirSync(ownHome)
      cpSync(STOP_FIXTURE, path.join(own.path, "stop"), { recursive: true })
      const child = spawn(process.execPath, [MAIN, "mcp", "stop"], {
        env: { ...ENV(ownHome), SLEEPS_PIDS_FILE: pidsFile, SLEEPS_CLEANED_FILE: cleaned },
        cwd: own.path,
      })
      const exited = new Promise<number | null>((resolve) => {
        child.on("close", resolve)
      })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
      const until = async <A>(what: string, found: () => A | undefined): Promise<A> => {
        for (const by = Date.now() + 30_000; Date.now() < by; await Bun.sleep(10)) {
          const value = found()
          if (value !== undefined) return value
        }
        throw new Error(`Gave up after 30 s waiting for ${what}. stderr: ${stderr}`)
      }
      const send = (message: object) =>
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
      const ask = async (id: number, method: string, params: object) => {
        send({ id, method, params })
        return until(`${method}'s answer`, () => {
          const answers = stdout
            .split("\n")
            .slice(0, -1)
            .map((line) => JSON.parse(line))
          return answers.find((answer) => answer.id === id)?.result
        })
      }
      const pids = () =>
        existsSync(pidsFile)
          ? readFileSync(pidsFile, "utf8").split("\n").filter(Boolean).map(Number)
          : []
      const alive = (pid: number) => {
        const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
        return /^[^Z\s]/u.test(stat.stdout)
      }
      try {
        await ask(1, "initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        })
        send({ method: "notifications/initialized" })
        const listed = await ask(2, "tools/call", { name: "list_sessions", arguments: {} })
        const { session } = listed.structuredContent.result[0]
        await ask(3, "tools/call", { name: "run_block", arguments: { session, block: "sleeps" } })
        const [script] = await until("the script", () => (pids().length === 4 ? pids() : undefined))

        const closes = [() => child.stdin.end(), () => child.kill("SIGHUP")]
        if (first === "SIGHUP") closes.reverse()
        closes[0]!()
        await until("the script to end", () => (alive(script!) ? undefined : true))
        closes[1]!()
        child.kill("SIGHUP")
        expect(await exited).toBe(EXIT.success)
        expect(stderr).not.toContain("Stopped at once")
        expect(readFileSync(cleaned, "utf8")).toBe("cleaned\n")
        expect(pids().filter(alive)).toEqual([])
      } finally {
        for (const pid of [...pids(), ...(child.exitCode === null ? [child.pid!] : [])])
          try {
            process.kill(pid, "SIGKILL")
          } catch {}
        own.remove()
      }
    }, 60_000)
})

describe("runbooks mcp, GitAuth", () => {
  eachInItsFolder()

  const detected = async (env: Record<string, string>) => {
    const proxy = await refusingProxy()
    cpSync(GIT_FIXTURE, path.join(folder.path, "git"), { recursive: true })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "git"],
      env: {
        ...env,
        APP_GITHUB_TOKEN: "fake-github-token-0001",
        HTTPS_PROXY: proxy.url,
        HTTP_PROXY: proxy.url,
      },
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    const call = async (name: string, args: Record<string, unknown>) =>
      ((await mcp.callTool({ name, arguments: args })).structuredContent as { result: any }).result
    try {
      const [listed] = await call("list_sessions", {})
      let credential: any
      do {
        await Bun.sleep(20)
        credential = (await call("get_block", { session: listed.session, block: "github" }))
          .credential
      } while (credential?._tag === "Detecting")
      return { credential, requests: proxy.requests }
    } finally {
      await mcp.close()
      proxy.close()
    }
  }

  it("takes a token at face value with the fake providers on, as runbooks test and the app's dev mode do", async () => {
    const { credential, requests } = await detected(ENV())
    expect(credential).toMatchObject({
      _tag: "Ready",
      source: "env",
      identity: { principal: "the token in APP_GITHUB_TOKEN" },
    })
    expect(requests).toEqual([])
  }, 60_000)

  it("checks a token with its host otherwise, as the app does", async () => {
    const { RUNBOOKS_FAKE_CREDENTIALS: _, ...plugins } = ENV()
    const { credential, requests } = await detected(plugins)
    expect(requests).toEqual(["CONNECT api.github.com:443 HTTP/1.1"])
    expect(credential).toMatchObject({ _tag: "SignedOut", lastError: { kind: "network" } })
  }, 60_000)
})

describe("runbooks mcp, AzureAuth", () => {
  eachInItsFolder()

  type Ask = (name: string, args: Record<string, unknown>) => Promise<any>

  const signedInAt = async (
    name: string,
    check: (ask: Ask, credential: any) => Promise<void>,
  ): Promise<void> => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", name],
      env: {
        ...ENV(),
        ARM_CLIENT_ID: "00000000-0000-0000-0000-0000000a9901",
        ARM_TENANT_ID: "00000000-0000-0000-0000-0000000c0501",
        ARM_CLIENT_SECRET: "fake-azure-secret-0001",
      },
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    const call = async (tool: string, args: Record<string, unknown>) =>
      ((await mcp.callTool({ name: tool, arguments: args })).structuredContent as { result: any })
        .result
    try {
      const [{ session }] = await call("list_sessions", {})
      const ask: Ask = (tool, args) => call(tool, { session, ...args })
      let credential: any
      for (let waited = 0; credential?._tag !== "Ready" && waited < 500; waited++) {
        await Bun.sleep(20)
        credential = (await ask("get_block", { block: "azure" })).credential
      }
      expect(credential?._tag).toBe("Ready")
      await check(ask, credential)
    } finally {
      await mcp.close()
    }
  }

  const ranWell = async (ask: Ask, block: string) => {
    expect((await ask("run_block", { block }))._tag).toBe("Started")
    const waited = await ask("wait_for_block", { block, timeoutMillis: 30_000 })
    expect(waited.block.status).toEqual({ _tag: "Done", outcome: "success" })
  }

  it("runs a step for a tenant a service principal can't reach, as runbooks test does and the app does not", async () => {
    cpSync(PRINCIPAL_FIXTURE, path.join(folder.path, "principal"), { recursive: true })
    await signedInAt("principal", async (ask, credential) => {
      expect(credential.reach.map((row: any) => [row.role, row.status])).toEqual([
        ["landing zone", "reachable"],
        ["billing", "noAccess"],
      ])
      await ranWell(ask, "billing_step")
    })
  }, 60_000)

  it("refuses a step whose tenant's ID an earlier step gives until that step has run", async () => {
    const at = path.join(folder.path, "later")
    mkdirSync(at)
    writeFileSync(
      path.join(at, "runbook.mdx"),
      readFileSync(TENANTS_FIXTURE, "utf8").replace(
        'detectCredentials={["cli"]}',
        'detectCredentials={["env"]}',
      ),
    )
    await signedInAt("later", async (ask) => {
      expect(await ask("run_block", { block: "billing_step" })).toEqual({
        _tag: "Refused",
        reason: {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: "pick", capability: "run" }],
        },
      })
      await ranWell(ask, "pick")
      await ranWell(ask, "billing_step")
    })
  }, 60_000)
})

describe("runbooks mcp, a block's view data", () => {
  eachInItsFolder()

  type Call = (
    name: string,
    args: Record<string, unknown>,
    refused?: boolean,
  ) => Promise<{ readonly result: any; readonly text: string }>

  const withFixture = async (
    fixture: string,
    make: (at: string) => void,
    open: string,
    blocks: ReadonlyArray<string>,
    check: (call: Call, session: string) => Promise<void>,
  ) => {
    const at = path.join(folder.path, "picker")
    cpSync(fixture, at, { recursive: true })
    make(at)
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", open],
      env: ENV(),
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    const call: Call = async (name, args, refused = false) => {
      const answer = await mcp.callTool({ name, arguments: args })
      expect(answer.isError ?? false).toBe(refused)
      const [content] = answer.content as ReadonlyArray<{ readonly text: string }>
      return {
        result: (answer.structuredContent as { result: any } | undefined)?.result,
        text: content?.text ?? "",
      }
    }
    try {
      const [listed] = (await call("list_sessions", {})).result
      const session: string = listed.session
      for (const block of blocks)
        for (let tries = 0; tries < 500; tries++) {
          const { viewData } = (await call("get_block", { session, block })).result
          if (viewData?._tag !== "Reading" && viewData !== undefined) break
          await Bun.sleep(20)
        }
      await check(call, session)
    } finally {
      await mcp.close()
    }
  }

  const withPicker = (
    names: ReadonlyArray<string>,
    check: (call: Call, session: string) => Promise<void>,
  ) =>
    withFixture(
      PICKER_FIXTURE,
      (at) => {
        for (const name of names) mkdirSync(path.join(at, name))
      },
      "picker",
      ["target"],
      check,
    )

  it("gives get_block each folder name with each character a reader doesn't see marked, and get_session and read_events the read's state only", async () => {
    await withPicker(["a\u202eb", "c\u200bd", "e\u{E0041}f"], async (call, session) => {
      const { viewData } = (await call("get_block", { session, block: "target" })).result
      expect(viewData).toEqual({
        _tag: "Read",
        data: {
          _tag: "Folders",
          path: "",
          levels: [
            {
              _tag: "Listed",
              folders: ["a[U+202E]b", "c[U+200B]d", "e[U+E0041]f", "production", "staging"],
            },
          ],
        },
      })
      const shown = (await call("get_session", { session })).result.shown
      expect(shown.map((each: { viewData?: unknown }) => each.viewData)).toEqual([
        { _tag: "Read" },
        undefined,
      ])
      const { events } = (await call("read_events", { session, limit: 1000 })).result
      const read = events.flatMap(({ event }: { event: any }) =>
        event._tag === "ShownChanged" && event.shown.viewData?._tag === "Read"
          ? [event.shown.viewData]
          : [],
      )
      expect(read.length).toBeGreaterThan(0)
      for (const each of read) expect(each).toEqual({ _tag: "Read" })
    })
  }, 30_000)

  it("refuses in set_inputs a folder name get_block gave with a mark, saying to send the character itself, so no run takes the mark", async () => {
    await withPicker(["prod\u202efdp.txt"], async (call, session) => {
      const { viewData } = (await call("get_block", { session, block: "target" })).result
      const folders: ReadonlyArray<string> = viewData.data.levels[0].folders
      expect(folders).toContain("prod[U+202E]fdp.txt")
      const set = await call(
        "set_inputs",
        { session, block: "target", values: { path: "prod[U+202E]fdp.txt" } },
        true,
      )
      expect(set.text).toContain("values.path: Holds the mark [U+202E]")
      expect(set.text).toContain("send U+202E itself, not the text [U+202E]")
      expect((await call("run_block", { session, block: "target" })).result).toEqual({
        _tag: "Refused",
        reason: { _tag: "NeedsInput", fields: ["path"] },
      })
      expect((await call("get_block", { session, block: "target" })).result.outputs).toEqual({})
    })
  }, 30_000)

  it("keeps get_session and read_events small beside a DirPicker of 900 folders with 200-character names, which get_block gives", async () => {
    const names = Array.from(
      { length: 900 },
      (_, i) => `${String(i).padStart(3, "0")}${"n".repeat(197)}`,
    )
    await withPicker(names, async (call, session) => {
      const block = await call("get_block", { session, block: "target" })
      expect(block.result.viewData.data.levels[0].folders).toEqual([
        ...names,
        "production",
        "staging",
      ])
      expect(block.text.length).toBeGreaterThan(900 * 200)
      expect((await call("get_session", { session })).text.length).toBeLessThan(2_000)
      expect((await call("read_events", { session, limit: 1000 })).text.length).toBeLessThan(20_000)
    })
  }, 30_000)

  it("lists folders on the real file system through links: none listed, none walked, a root that leads out or loops refused, and why each other root can't be listed", async () => {
    const real = realpathSync(folder.path)
    const outside = path.join(real, "outside")
    mkdirSync(path.join(outside, "Documents"), { recursive: true })
    symlinkSync(real, path.join(real, "alias"))
    const locked = path.join(real, "picker", "envs", "locked")
    const asRoot = process.getuid?.() === 0
    const blocks = ["envs", "linked_root", "away", "loop", "file", "dangling", "locked"]
    try {
      await withFixture(
        LINKS_FIXTURE,
        (at) => {
          const envs = path.join(at, "envs")
          symlinkSync(envs, path.join(at, "envs-link"))
          symlinkSync(outside, path.join(envs, "away"))
          symlinkSync(path.join(envs, "loop"), path.join(envs, "loop"))
          symlinkSync(path.join(envs, "prod", "terragrunt.hcl"), path.join(envs, "file-link"))
          symlinkSync(path.join(envs, "nothing"), path.join(envs, "dangling"))
          mkdirSync(locked)
          chmodSync(locked, 0o000)
        },
        "alias/picker",
        blocks,
        async (call, session) => {
          const levelsOf = async (block: string) => {
            const { viewData } = (await call("get_block", { session, block })).result
            return viewData?._tag === "Read" ? viewData.data.levels : viewData
          }
          const base = path.join(real, "alias", "picker")
          const listed = { _tag: "Listed", folders: ["locked", "prod", "staging"] }
          expect(await levelsOf("envs")).toEqual([listed])
          expect(await levelsOf("linked_root")).toEqual([listed])
          expect(await levelsOf("away")).toEqual([
            { _tag: "Outside", message: `envs/away leads outside ${base}.` },
          ])
          expect(await levelsOf("loop")).toEqual([
            { _tag: "Outside", message: `envs/loop leads outside ${base}.` },
          ])
          expect(await levelsOf("file")).toEqual([
            { _tag: "Unreadable", message: "envs/file-link could not be read." },
          ])
          expect(await levelsOf("dangling")).toEqual([
            { _tag: "Unreadable", message: "envs/dangling could not be read." },
          ])
          if (!asRoot)
            expect(await levelsOf("locked")).toEqual([
              { _tag: "Unreadable", message: "envs/locked could not be read." },
            ])
          await call("set_inputs", { session, block: "envs", values: { path: "away/Documents" } })
          let walked: unknown
          for (let tries = 0; tries < 500 && walked === undefined; tries++) {
            const { viewData } = (await call("get_block", { session, block: "envs" })).result
            if (viewData?._tag === "Read" && viewData.data.path === "away/Documents")
              walked = viewData.data.levels
            else await Bun.sleep(20)
          }
          expect(walked).toEqual([listed])
        },
      )
    } finally {
      chmodSync(locked, 0o755)
    }
  }, 30_000)
})

describe("runbooks mcp, open_session", () => {
  eachInItsFolder()

  const COMMAND_FIXTURE = path.resolve(
    import.meta.dirname,
    "../../../blocks/command/testdata/messages",
  )

  const withNamed = async (
    check: (call: (name: string, args?: Record<string, unknown>) => Promise<any>) => Promise<void>,
    fixture = COMMAND_FIXTURE,
  ) => {
    cpSync(fixture, path.join(folder.path, "named"), { recursive: true })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "named"],
      env: ENV(),
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    try {
      await check(
        async (name, args = {}) =>
          ((await mcp.callTool({ name, arguments: args })).structuredContent as { result: any })
            .result,
      )
    } finally {
      await mcp.close()
    }
  }

  const sessionsOf = (listed: ReadonlyArray<{ readonly session: string }>) =>
    listed.map(({ session }) => session)

  it("answers a runbook it was given with its open, trusted session, and opens no other", async () => {
    await withNamed(async (call) => {
      const [listed] = await call("list_sessions")
      const opened = await call("open_session", { path: listed.path })
      expect(opened.session.session).toBe(listed.session)
      expect(opened.session.trust.trusted).toBe(true)
      expect(sessionsOf(await call("list_sessions"))).toEqual([listed.session])
    })
  }, 30_000)

  it("gives one untrusted session for another runbook, and another for a given one that changed", async () => {
    cpSync(OUT_OF_MEMORY_FIXTURE, path.join(folder.path, "other"), { recursive: true })
    await withNamed(async (call) => {
      const [listed] = await call("list_sessions")
      const openTwice = async (file: string) => {
        const first = (await call("open_session", { path: file })).session
        const again = (await call("open_session", { path: file })).session
        expect(first.trust.trusted).toBe(false)
        expect(again.session).toBe(first.session)
        return first.session as string
      }
      const other = await openTwice(
        path.join(path.dirname(path.dirname(listed.path)), "other", "runbook.mdx"),
      )
      appendFileSync(listed.path, "\nChanged on disk.\n")
      const changed = await openTwice(listed.path)
      expect(sessionsOf(await call("list_sessions"))).toEqual([listed.session, other, changed])
    })
  }, 30_000)

  it("runs a block in the session it answers with", async () => {
    await withNamed(async (call) => {
      const [{ path: file }] = await call("list_sessions")
      const { session } = (await call("open_session", { path: file })).session
      const values = { Name: "Ada", Token: "none" }
      await call("set_inputs", { session, block: "who", values })
      expect(await call("run_block", { session, block: "who" })).toEqual({ _tag: "Submitted" })
      expect(await call("run_block", { session, block: "greet" })).toMatchObject({
        _tag: "Started",
      })
      const waited = await call("wait_for_block", { session, block: "greet" })
      expect(waited.block.status).toEqual({ _tag: "Done", outcome: "success" })
    })
  }, 30_000)

  it("runs no block on a value set_inputs set until its form is submitted", async () => {
    const fixture = path.resolve(import.meta.dirname, "../../../blocks/inputs/testdata/merge")
    await withNamed(async (call) => {
      const [{ path: file }] = await call("list_sessions")
      const { session } = (await call("open_session", { path: file })).session
      const picked = () => call("run_block", { session, block: "merged" })
      await call("set_inputs", { session, block: "defaults", values: { color: "red" } })
      await call("set_inputs", { session, block: "overrides", values: { size: "small" } })
      const forms = ["defaults", "overrides"]
      for (const block of forms) await call("confirm_inputs", { session, block })
      expect(await picked()).toMatchObject({ _tag: "Refused", reason: { _tag: "Blocked" } })
      for (const block of forms)
        expect(await call("run_block", { session, block })).toEqual({ _tag: "Submitted" })
      expect(await picked()).toMatchObject({ _tag: "Started" })
    }, fixture)
  }, 30_000)

  it("gives an untrusted session, which runs nothing, once a script the runbook names changed, and the trusted one again when it is put back", async () => {
    await withNamed(async (call) => {
      const [listed] = await call("list_sessions")
      const openAgain = async () => (await call("open_session", { path: listed.path })).session
      const script = path.join(path.dirname(listed.path), "scripts/sleeps.sh")
      const trusted = readFileSync(script)
      appendFileSync(script, "\necho changed\n")
      const changed = await openAgain()
      expect(changed.session).not.toBe(listed.session)
      expect(changed.trust.trusted).toBe(false)
      expect(await call("run_block", { session: changed.session, block: "sleeps" })).toEqual({
        _tag: "Refused",
        reason: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
      })
      writeFileSync(script, trusted)
      const back = await openAgain()
      expect(back.session).toBe(listed.session)
      expect(back.trust.trusted).toBe(true)
    }, STOP_FIXTURE)
  }, 30_000)
})

describe("runbooks mcp --app", () => {
  eachInItsFolder()

  const agentOf = async (args: ReadonlyArray<string>, env: Record<string, string> = {}) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", ...args],
      env: { ...ENV(), ...env },
      cwd: folder.path,
      stderr: "pipe",
    })
    const stderr: string[] = []
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()))
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    return { mcp, stderr: () => stderr.join("") }
  }

  it("serves the tools with no app serving agents, each call saying so", async () => {
    const appFolder = path.join(realpathSync(folder.path), "app data")
    mkdirSync(appFolder)
    const agent = await agentOf([], { RUNBOOKS_APP: "1", RUNBOOKS_USER_DATA_DIR: appFolder })
    try {
      const { tools } = await agent.mcp.listTools()
      expect(tools.map((tool) => tool.name)).toContain("run_block")
      const runBlock = tools.find((tool) => tool.name === "run_block")?.description
      expect(runBlock).toMatch(/in the window/)
      expect(runBlock).not.toMatch(/no window is open/i)
      expect(agent.mcp.getInstructions()).toContain("wait_for_block")
      const settings = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
      expect(settings.isError).toBe(true)
      expect(settings.structuredContent).toMatchObject({ error: { _tag: "AppUnavailable" } })
      expect(JSON.stringify(settings.structuredContent)).toContain(
        path.join(appFolder, ENDPOINT_FILE),
      )
      expect(agent.stderr()).toContain(
        `Serving the Runbooks MCP tools on stdio, for the app in ${appFolder}.`,
      )
    } finally {
      await agent.mcp.close()
    }
  }, 30_000)

  it("forwards each call to the app whose folder --user-data-dir names", async () => {
    const appFolder = path.join(realpathSync(folder.path), "app data")
    mkdirSync(appFolder)
    const view: SettingsView = { settings: DEFAULT_SETTINGS, file: "/settings.json", problems: [] }
    const app = { GetSettings: () => Effect.succeed(view) } as unknown as EngineClient
    const scope = Effect.runSync(Scope.make())
    await Effect.runPromise(
      Scope.provide(
        listen({ port: 0, token: "t0ken", client: app, version: "0.31.0", userData: appFolder }),
        scope,
      ),
    )
    try {
      const agent = await agentOf(["--app", "--user-data-dir", "app data"])
      try {
        const settings = await agent.mcp.callTool({ name: "get_settings", arguments: {} })
        expect(settings.isError ?? false).toBe(false)
        expect(settings.structuredContent).toEqual({ result: view })
        expect(agent.stderr()).toContain(`for the app in ${appFolder}.`)
      } finally {
        await agent.mcp.close()
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  }, 30_000)
})

describe("runbooks mcp, refused", () => {
  eachInItsFolder()

  it("refuses runbooks with --app: the app's sessions are the person's", async () => {
    const ran = await runCliForTest(["mcp", "--app", runbook], { registry, cwd: folder.path })
    expect(ran.stderr).toContain(
      "runbooks mcp --app serves the app's own sessions and opens no runbook",
    )
    expect(ran.code).toBe(1)
  })

  it("refuses --user-data-dir without --app: it names the app's folder", async () => {
    const ran = await runCliForTest(["mcp", "--user-data-dir", "elsewhere"], {
      registry,
      cwd: folder.path,
    })
    expect(ran.stderr).toContain("runbooks mcp --user-data-dir names the app's folder")
    expect(ran.code).toBe(1)
  })

  it("serves nothing when a runbook it is given does not open, saying why, with exit 1", async () => {
    writeFileSync(path.join(runbook, "runbook.mdx"), '<Nope id="x" />\n')
    const missing = await runCliForTest(["mcp", "elsewhere"], { registry, cwd: folder.path })
    expect(missing.stderr).toContain("elsewhere")
    expect(missing.code).toBe(1)
    const invalid = mcpWith(["headless"], "")
    expect(invalid.stderr).toContain("headless/runbook.mdx did not open:")
    expect(invalid.stderr).toContain("headless/runbook.mdx:1:1: error")
    expect(invalid.stderr).not.toContain("Serving")
    expect(invalid.status).toBe(1)
    expect(readdirSync(home)).toEqual([])
  })
})
