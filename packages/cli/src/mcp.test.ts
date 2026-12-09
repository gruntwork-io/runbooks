import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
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

// `runbooks mcp` as an agent's host starts it: the binary, over the
// registry it ships with and the Node layers, speaking MCP on its stdin and
// stdout. It gets PATH from this process's environment, a home and a
// temporary folder of its own, and RUNBOOKS_FAKE_CREDENTIALS=1, so AwsAuth
// signs in against the fake credential provider, which knows its key.
//
// The runbook is a copy of AwsAuth's `mcp` testdata: a form with a
// sensitive field, an AwsAuth, and two Commands, one reading its keys.

const MAIN = path.join(import.meta.dirname, "main.ts")
const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/aws-auth/testdata/mcp")
/**
 * A proxy on 127.0.0.1 that notes the first line of each request it is sent
 * (a CONNECT names the host) and refuses it. Pointed at by HTTPS_PROXY and
 * HTTP_PROXY, which Bun's fetch goes through, it shows what would have gone
 * out while nothing does. GitAuth's CLI test and the app engine's test have
 * the same: the core, which all three may import, does no I/O.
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

/** Inputs' testdata whose default runs the boilerplate WASM out of memory as it renders. */
const OUT_OF_MEMORY_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/out-of-memory",
)

/** DirPicker's testdata: `target` picks a folder in the runbook's folder, which holds `production` and `staging`. */
const PICKER_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/dir-picker/testdata/root-dir",
)

/** DirPicker's testdata whose blocks pick in the links its runbook says this file's test makes. */
const LINKS_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/dir-picker/testdata/links")

/** GitAuth's testdata whose `github` looks only in the APP_ variables, so no CLI runs. */
const GIT_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/git-auth/testdata/prefixed")

/** AzureAuth's testdata whose service principal can't reach its billing tenant, and whose `billing_step` needs it. */
const PRINCIPAL_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/azure-auth/testdata/service-principal-tenants",
)

/** The fixture's sensitive default, the value an agent types into it, and the fake AWS provider's secret key. */
const SECRET_DEFAULT = "s3cr3t-default-never-shown"
const SECRET_FIELD = "s3cr3t-typed-never-shown"
const SECRET_KEY = "fake-aws-secret-0001"

let folder: ReturnType<typeof tempFolder>
let runbook: string
let home: string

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

const ENV = () => ({
  PATH: process.env["PATH"] ?? "",
  HOME: home,
  TMPDIR: home,
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  RUNBOOKS_FAKE_CREDENTIALS: "1",
})

/** `runbooks mcp <argv>`, its stdin `input`, then closed. */
const mcpWith = (argv: ReadonlyArray<string>, input: string) =>
  spawnSync(process.execPath, [MAIN, "mcp", ...argv], {
    env: ENV(),
    cwd: folder.path,
    input,
    encoding: "utf8",
    timeout: 20_000,
  })

describe("runbooks mcp, headless", () => {
  it("runs on a fixture with the sensitive default it names", () => {
    expect(readFileSync(path.join(FIXTURE, "runbook.mdx"), "utf8")).toContain(SECRET_DEFAULT)
  })

  it("opens and trusts each runbook it is given, as you, and ends with 0 when the agent closes stdin", () => {
    const ran = mcpWith(["headless"], "")
    expect(ran.stderr).toContain("Opened and trusted, as you: headless/runbook.mdx")
    expect(ran.stderr).toContain("Serving the Runbooks MCP tools on stdio.")
    expect(ran.stdout).toBe("")
    expect(ran.status).toBe(0)
    const [made] = readdirSync(home).filter((name) => name.startsWith("runbooks-mcp-"))
    expect(made).toBeDefined()
    expect(ran.stderr).toContain(`Working folders, kept: ${path.join(home, made ?? "", "working")}`)
  })

  // Before the fix, the command ended with 0 here, as on a closed stdin.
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

  // Every test above that ends with 0 sent nothing first.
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

  // Headless, no person is there to confirm, so it asks none, and says so.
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

      // The agent types a secret into the form, and another into AwsAuth.
      await call("set_inputs", { session, block: "config", values: { password: SECRET_FIELD } })
      await call("confirm_inputs", { session, block: "config" })
      expect((await call("run_block", { session, block: "config" }))._tag).toBe("Submitted")
      // Looking in no source, the signed-out block takes SignIn alone, and refuses CheckAgain.
      let keys = await call("get_block", { session, block: "keys" })
      for (let tries = 0; keys.credential?._tag !== "SignedOut" && tries < 200; tries++) {
        await Bun.sleep(25)
        keys = await call("get_block", { session, block: "keys" })
      }
      expect(keys.credentialActions).toEqual(["SignIn"])
      expect(
        await call("act_on_block", { session, block: "keys", action: { _tag: "CheckAgain" } }),
      ).toEqual({ _tag: "NotAllowed", state: "SignedOut" })
      // Nor one that looks at a target: the tool takes `targets`, and the block, looking nowhere, refuses it.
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
      // No approval is asked headless: each run starts, and a key of the secret's length reaches deploy's script.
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

      // Every call is the agent's: the session the command line opened is the person's to close.
      const close = await mcp.callTool({ name: "close_session", arguments: { session } })
      expect(close.structuredContent).toMatchObject({
        error: { _tag: "Forbidden", command: "CloseSession", reason: "openedByPerson" },
      })
    } finally {
      await mcp.close()
    }
    // Closing stdin ended it, and took the credential state with it; the working folders stay.
    expect(stderr.join("")).not.toContain("Stopped at once")
    const [made] = readdirSync(home).filter((name) => name.startsWith("runbooks-mcp-"))
    expect(readdirSync(path.join(home, made ?? ""))).toEqual(["working"])
    const all = seen.join("\n")
    expect(all).toContain('"greeting"')
    for (const secret of [SECRET_DEFAULT, SECRET_FIELD, SECRET_KEY])
      expect(all).not.toContain(secret)
  }, 60_000)

  // An agent that opens a runbook the engine refuses gets its errors in the result.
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
    // A run waits for the renders its form's values wait on: by its answer, Go has stopped.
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
    // Nor does stderr get Go's last words, or wasm_exec.js's "exit code: 2".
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
  }, 60_000)
})

describe("runbooks mcp, GitAuth", () => {
  /**
   * The fixture's `github` block once it has detected its token, over
   * `runbooks mcp` with `env`, and the requests it sent: each goes to a
   * proxy here that notes it and refuses it.
   */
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
  it("runs a step for a tenant a service principal can't reach, as runbooks test does and the app does not", async () => {
    cpSync(PRINCIPAL_FIXTURE, path.join(folder.path, "principal"), { recursive: true })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN, "mcp", "principal"],
      env: { ...ENV(), ARM_CLIENT_SECRET: "fake-azure-secret-0001" },
      cwd: folder.path,
      stderr: "pipe",
    })
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(transport)
    const call = async (name: string, args: Record<string, unknown>) =>
      ((await mcp.callTool({ name, arguments: args })).structuredContent as { result: any }).result
    try {
      const [listed] = await call("list_sessions", {})
      const session: string = listed.session
      let credential: any
      for (let waited = 0; credential?._tag !== "Ready" && waited < 500; waited++) {
        await Bun.sleep(20)
        credential = (await call("get_block", { session, block: "azure" })).credential
      }
      // The billing tenant is one the sign-in has no access to, and says so.
      expect(credential?._tag).toBe("Ready")
      expect(credential.reach.map((row: any) => [row.role, row.status])).toEqual([
        ["landing zone", "reachable"],
        ["billing", "noAccess"],
      ])
      expect((await call("run_block", { session, block: "billing_step" }))._tag).toBe("Started")
      const waited = await call("wait_for_block", {
        session,
        block: "billing_step",
        timeoutMillis: 30_000,
      })
      expect(waited.block.status).toEqual({ _tag: "Done", outcome: "success" })
    } finally {
      await mcp.close()
    }
  }, 60_000)
})

describe("runbooks mcp, a block's view data", () => {
  type Call = (
    name: string,
    args: Record<string, unknown>,
    /** Whether the tool refuses the call as an error: its text says why, and there is no result. */
    refused?: boolean,
  ) => Promise<{ readonly result: any; readonly text: string }>

  /**
   * `check` with `call`, which answers a tool's call with its text, over
   * `runbooks mcp` on a copy of `fixture` at `picker`, once `make` made what
   * it adds to the copy, and once each of `blocks` read its view data. The
   * command opens it as `open`, relative to its working folder.
   */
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

  /**
   * `check` over DirPicker's root-dir testdata, its folder holding a
   * folder of each of `names` too, once `target`'s view data is read.
   */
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
      // Each carried the whole listing: 180,126 characters for get_session.
      expect((await call("get_session", { session })).text.length).toBeLessThan(2_000)
      expect((await call("read_events", { session, limit: 1000 })).text.length).toBeLessThan(20_000)
    })
  }, 30_000)

  it("lists folders on the real file system through links: none listed, none walked, a root that leads out or loops refused, and why each other root can't be listed", async () => {
    const real = realpathSync(folder.path)
    const outside = path.join(real, "outside")
    mkdirSync(path.join(outside, "Documents"), { recursive: true })
    // The runbook's folder is opened through a link too.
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
          // Root reads a folder of mode 000.
          if (!asRoot)
            expect(await levelsOf("locked")).toEqual([
              { _tag: "Unreadable", message: "envs/locked could not be read." },
            ])
          // A typed path through a link is no path through a listed folder: the walk stops there.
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

describe("runbooks mcp --app", () => {
  /** An MCP client of `runbooks mcp` started with `args` and `env`, and what it writes to stderr. */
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
      // The app's tools: the person answers in its window.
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
    // Nothing ran, so nothing is kept.
    expect(readdirSync(home)).toEqual([])
  })
})
