import { type ChildProcess, spawn } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import {
  LAUNCHER_MARKER,
  renderAppImageLauncher,
  renderUnixLauncher,
  renderWindowsLauncher,
} from "@runbooks/app-main/cliInstall"

const NAME = "runbooks"
const LIMIT_MILLIS = 30_000
const MAX_LAUNCHER_BYTES = 64 * 1024
const MAX_SHOWN = 2000
const WINDOWS = process.platform === "win32"
const LINUX = process.platform === "linux"
const PROGRAM = WINDOWS ? "runbooks-test.exe" : "runbooks-test"
const MOUNTED = new RegExp(`/\\.mount_[^/]+/resources/bin/${PROGRAM}`, "u")
const PASSING = path.resolve(import.meta.dir, "../../blocks/template/testdata/generate")

class Failed extends Error {}

const expected = (what: string, got: unknown) =>
  new Failed(`expected ${what}, got ${String(got).slice(-MAX_SHOWN) || "nothing"}`)

async function within<A>(promise: Promise<A>, what: string): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(expected(what, `no such thing in ${LIMIT_MILLIS / 1000} seconds`)),
      LIMIT_MILLIS,
    )
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

interface Installed {
  readonly launcher: { readonly text: string } | { readonly link: string }
  readonly owns: (args: string) => boolean
  readonly appImage: boolean
}

function launcherText(file: string): string | undefined {
  if (statSync(file).size > MAX_LAUNCHER_BYTES) return undefined
  const text = readFileSync(file, "utf8")
  return text.includes(LAUNCHER_MARKER) ? text : undefined
}

const holding =
  (...paths: ReadonlyArray<string>) =>
  (args: string) =>
    paths.some((part) => args.includes(part))

function installed(target: string): Installed {
  const text = launcherText(realpathSync(target))
  if (text !== undefined) {
    const named = [...text.matchAll(/^\s*runbooks_(?:app|program)='(.+)'$/gmu)].map(
      ([, value = ""]) => value,
    )
    if (named.length === 0) throw expected(`a runbooks_app or runbooks_program in ${target}`, "")
    return {
      launcher: { link: target },
      owns: holding(target, realpathSync(target), ...named),
      appImage: false,
    }
  }
  if (/\.appimage$/iu.test(target)) {
    const image = holding(target)
    return {
      launcher: { text: renderAppImageLauncher(target) },
      owns: (args) => image(args) || MOUNTED.test(args),
      appImage: true,
    }
  }
  const dir = path.dirname(target)
  const resources = dir.endsWith(".app/Contents/MacOS")
    ? path.join(dir, "../Resources")
    : path.join(dir, "resources")
  return {
    launcher: { text: WINDOWS ? renderWindowsLauncher(target) : renderUnixLauncher(target) },
    owns: holding(target, path.join(resources, "bin", PROGRAM)),
    appImage: false,
  }
}

function environment(bin: string, temporary: string): Record<string, string> {
  const env: Record<string, string> = {}
  let searched = ""
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const upper = name.toUpperCase()
    if (upper === "PATH") searched = value
    else if (upper !== "DISPLAY" && upper !== "WAYLAND_DISPLAY") env[name] = value
  }
  env.PATH = `${bin}${path.delimiter}${searched}`
  if (!WINDOWS) env.TMPDIR = temporary
  return env
}

interface Ran {
  readonly code: number | null
  readonly out: string
}

const exited = (child: ChildProcess) =>
  new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", resolve)
  })

function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

async function ran(
  command: string,
  args: ReadonlyArray<string>,
  env?: Record<string, string>,
  cwd?: string,
): Promise<Ran> {
  const child = spawn(command, args, {
    env,
    cwd,
    detached: !WINDOWS,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  let out = ""
  const collect = (chunk: Buffer) => {
    out += chunk.toString()
  }
  child.stdout.on("data", collect)
  child.stderr.on("data", collect)
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  try {
    return { code: await within(closed, `${command} ${args.join(" ")} to end`), out }
  } catch (error) {
    if (WINDOWS) child.kill()
    else signalGroup(child, "SIGKILL")
    throw error
  }
}

async function processes(): Promise<ReadonlyMap<number, string>> {
  const listed = WINDOWS
    ? await ran("tasklist", ["/FI", `IMAGENAME eq ${PROGRAM}`, "/NH", "/FO", "CSV"])
    : await ran("ps", ["-A", "-ww", "-o", "pid=,args="])
  if (listed.code !== 0) throw expected("the list of processes", listed.out)
  const line = WINDOWS ? /^"([^"]+)","(\d+)"/u : /^\s*(\d+)\s+(.*)$/u
  return new Map(
    listed.out.split("\n").flatMap((each) => {
      const found = line.exec(each)
      if (found === null) return []
      const [, first = "", second = ""] = found
      return [WINDOWS ? ([Number(second), first] as const) : ([Number(first), second] as const)]
    }),
  )
}

const mounts = (): ReadonlyArray<string> =>
  LINUX
    ? readFileSync("/proc/mounts", "utf8")
        .split("\n")
        .filter((line) => line.includes("/.mount_"))
    : []

async function nothingLeft(
  command: Installed,
  before: {
    readonly processes: ReadonlyMap<number, string>
    readonly mounts: ReadonlyArray<string>
  },
  temporary: string,
) {
  const end = Date.now() + LIMIT_MILLIS
  for (;;) {
    const left = [
      ...[...(await processes())]
        .filter(
          ([pid, args]) =>
            !before.processes.has(pid) && (WINDOWS ? args === PROGRAM : command.owns(args)),
        )
        .map(([pid, args]) => `process ${pid} ${args}`),
      ...mounts()
        .filter((line) => !before.mounts.includes(line))
        .map((line) => `mount ${line}`),
      ...readdirSync(temporary)
        .filter((entry) => entry.startsWith(".mount_") || entry.startsWith("runbooks."))
        .map((entry) => `entry ${path.join(temporary, entry)}`),
    ]
    if (left.length === 0) return
    if (Date.now() > end) throw expected("nothing left over", left.join("; "))
    await Bun.sleep(100)
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function served(
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  cwd: string,
  during: (client: Client) => Promise<void>,
) {
  const transport = new StdioClientTransport({
    command: NAME,
    args: [...args],
    env,
    cwd,
    stderr: "pipe",
  })
  let stderr = ""
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-MAX_SHOWN)
  })
  const client = new Client({ name: "installed-command-check", version: "0.0.0" })
  const command = `runbooks ${args.join(" ")}`
  let pid: number | null = null
  try {
    await within(client.connect(transport), `${command} to answer initialize`)
    pid = transport.pid
    await during(client)
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    throw new Failed(`${command}: ${why}${stderr === "" ? "" : `\nIts errors:\n${stderr}`}`)
  } finally {
    await within(client.close(), `${command} to close`)
  }
  if (pid !== null && alive(pid)) throw expected(`${command} gone once closed`, `process ${pid}`)
}

const INITIALIZE = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "installed-command-check", version: "0.0.0" },
  },
})}\n`

const ENDINGS: ReadonlyArray<{
  readonly when: string
  readonly end: (server: ChildProcess, typed: string) => void | Promise<void>
  readonly code?: number
  readonly on?: "windows" | "every system"
}> = [
  {
    when: "its input closes",
    end: (server) => void server.stdin?.end(),
    code: 0,
    on: "every system",
  },
  { when: "it gets SIGTERM", end: (server) => void server.kill("SIGTERM") },
  { when: "its group gets SIGINT", end: (server) => signalGroup(server, "SIGINT") },
  { when: "its group gets SIGKILL", end: (server) => signalGroup(server, "SIGKILL") },
  {
    when: "it gets SIGINT, then SIGTERM, then SIGKILL, as from Claude Code",
    end: async (server) => {
      server.kill("SIGINT")
      await Bun.sleep(100)
      server.kill("SIGTERM")
      await Bun.sleep(400)
      server.kill("SIGKILL")
    },
  },
  {
    when: "its input closes after an update replaced the command's file",
    end: (server, typed) => {
      writeFileSync(typed, "@exit /b 99\r\n".repeat(1000))
      server.stdin?.end()
    },
    code: 0,
    on: "windows",
  },
]

const COMMAND: readonly [string, ...string[]] = WINDOWS
  ? ["cmd.exe", "/d", "/s", "/c", NAME]
  : [NAME]

async function ends(
  ending: (typeof ENDINGS)[number],
  typed: string,
  env: Record<string, string>,
  cwd: string,
) {
  const [command, ...args] = COMMAND
  const server = spawn(command, [...args, "mcp"], {
    env,
    cwd,
    detached: !WINDOWS,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  const ended = exited(server)
  let stderr = ""
  server.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-MAX_SHOWN)
  })
  server.stdin.on("error", () => {})
  try {
    let out = ""
    const answered = new Promise<void>((resolve, reject) => {
      server.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString()
        if (/"id":1[,}]/u.test(out) && out.includes('"result"')) resolve()
      })
      void ended.then((code) => reject(expected("an answer to initialize", `exit ${code}`)), reject)
    })
    server.stdin.write(INITIALIZE)
    await within(answered, "an answer to initialize")
    await ending.end(server, typed)
    const code = await within(ended, `runbooks mcp to end when ${ending.when}`)
    if (ending.code !== undefined && code !== ending.code)
      throw expected(`exit code ${ending.code} when ${ending.when}`, code)
  } catch (error) {
    if (WINDOWS) server.kill()
    else signalGroup(server, "SIGKILL")
    const why = error instanceof Error ? error.message : String(error)
    throw new Failed(stderr === "" ? why : `${why}\nIts errors:\n${stderr}`)
  }
}

function failingRunbook(folder: string): string {
  mkdirSync(folder)
  writeFileSync(
    path.join(folder, "runbook.mdx"),
    '# Fails\n\n<Command id="fails" command="exit 1" />\n',
  )
  writeFileSync(
    path.join(folder, "runbook_test.yml"),
    "version: 1\ntests:\n  - name: fails\n    steps:\n      - block: fails\n        expect: success\n",
  )
  return folder
}

async function check(target: string, scratch: string) {
  const command = installed(target)
  const bin = path.join(scratch, "bin")
  const data = path.join(scratch, "data")
  mkdirSync(bin)
  mkdirSync(data)
  const temporary = path.join(scratch, "tmp")
  mkdirSync(temporary)
  const typed = path.join(bin, WINDOWS ? `${NAME}.cmd` : NAME)
  if ("link" in command.launcher) symlinkSync(command.launcher.link, typed)
  else {
    writeFileSync(typed, command.launcher.text)
    chmodSync(typed, 0o755)
  }
  const env = environment(bin, temporary)
  const before = { processes: await processes(), mounts: mounts() }
  const passed = async (line: string) => {
    await nothingLeft(command, before, temporary)
    console.log(`ok: ${line}`)
  }

  await served(["mcp"], env, scratch, async (client) => {
    const { tools } = await within(client.listTools(), "an answer to tools/list")
    const names = tools.map((tool) => tool.name)
    if (!names.includes("run_block")) throw expected("run_block in tools/list", names.join(", "))
    if (LINUX && command.appImage && mounts().every((line) => before.mounts.includes(line)))
      throw expected("the image's mount in /proc/mounts while the server runs", "no new one")
  })
  await passed("runbooks mcp answers initialize and tools/list, and ends when closed")

  await served(["mcp", "--app", "--user-data-dir", data], env, scratch, async (client) => {
    const answer = await within(
      client.callTool({ name: "get_settings", arguments: {} }),
      "an answer to get_settings",
    )
    const tag = (answer.structuredContent as { error?: { _tag?: unknown } } | undefined)?.error
      ?._tag
    if (answer.isError !== true || tag !== "AppUnavailable")
      throw expected("the error AppUnavailable from get_settings", JSON.stringify(answer))
  })
  await passed("runbooks mcp --app says AppUnavailable with no app running")

  const failing = failingRunbook(path.join(scratch, "failing"))
  const marked = failingRunbook(path.join(scratch, "marked!"))
  for (const { verb, runbook, code, summary, delayed = false } of [
    { verb: "test", runbook: PASSING, code: 0, summary: "1 passed, 0 failed" },
    { verb: "test", runbook: failing, code: 1, summary: "1 failed" },
    { verb: "validate", runbook: PASSING, code: 0, summary: "1 checked: 1 valid, 0 invalid" },
    {
      verb: "validate",
      runbook: marked,
      code: 0,
      summary: "1 checked: 1 valid, 0 invalid",
      delayed: WINDOWS,
    },
  ]) {
    const [starts, ...args] = COMMAND
    const run = delayed
      ? await ran(
          starts,
          ["/v:on", ...args, verb, "!MARKED!"],
          { ...env, MARKED: runbook },
          scratch,
        )
      : await ran(starts, [...args, verb, runbook], env, scratch)
    if (run.code !== code || !run.out.includes(summary))
      throw expected(
        `exit code ${code} and "${summary}" from runbooks ${verb} ${runbook}`,
        `exit code ${run.code} and:\n${run.out}`,
      )
    await passed(`runbooks ${verb} ends with ${code} and prints "${summary}"`)
  }

  for (const ending of ENDINGS) {
    const { on = "all but windows" } = ending
    if (on !== "every system" && WINDOWS !== (on === "windows")) continue
    await ends(ending, typed, env, scratch)
    await passed(`runbooks mcp ends when ${ending.when}`)
  }
}

const [target, ...rest] = process.argv.slice(2)
if (target === undefined || rest.length > 0) {
  console.error("Usage: bun scripts/cli/installedCommand.ts <target>")
  process.exit(2)
}
const scratch = mkdtempSync(path.join(tmpdir(), "installed-command-"))
let code = 0
try {
  await check(path.resolve(target), scratch)
} catch (error) {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  code = 1
} finally {
  const under = `${realpathSync(scratch)}/`
  const mounted = mounts().filter((line) => line.split(" ")[1]?.startsWith(under))
  if (mounted.length === 0) rmSync(scratch, { recursive: true, force: true })
  else {
    console.error(`FAILED: left ${scratch}, which still has a mount: ${mounted.join("; ")}`)
    code = 1
  }
}
process.exit(code)
