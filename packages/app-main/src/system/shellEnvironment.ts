import {
  type ChildProcess,
  spawn,
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process"
import os from "node:os"
import nodePath from "node:path"
import { Effect, Option, type Stream, SubscriptionRef } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"
import type { PathNotRead } from "@runbooks/core/handlers"
import type { LoginPathState } from "@runbooks/core/protocol"
import { oneReadAtATime } from "./oneReadAtATime.ts"

const PROTECTED_KEYS = new Set<string>(["PWD", "OLDPWD", "SHLVL", "_"])

const MARKER = "__RUNBOOKS_SHELL_ENV_MARKER__"

// The marker skips what rc files print, and env -0's NUL ends keep a value's newlines whole.
const ENV_DUMP_SCRIPT = `printf '%s\\0' '${MARKER}'; env -0`

const CAPTURE_TIMEOUT_MS = 5_000

const READ_PATH_TIMEOUT_MS = 10_000

const EXIT_GRACE_MS = 500

const SHELL_OUTPUT_CAP_BYTES = 1024 * 1024

export interface ShellBounds {
  readonly timeoutMs?: number
  readonly outputCapBytes?: number
}

/** A process the shell was forking as the kill came can miss it, as seen on macOS. */
const SECOND_KILL_MS = 100

function killShellGroup(pid: number | undefined, shell?: Pick<ChildProcess, "kill">): void {
  // spawnSync gives pid 0 for a shell it couldn't start, and -0 would be main's own group.
  if (pid === undefined || pid <= 0) return
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    shell?.kill("SIGKILL")
    return
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      /* The group has gone (ESRCH). */
    }
  }, SECOND_KILL_MS).unref()
}

/** Not the folder the app was started in: a relative entry of PATH there can be a runbook author's. */
const loginShellFolder = () => os.homedir()

/** GUI launches set no TERM, but a desktop started from a TTY login hands its apps TERM=linux. */
export function isTerminalLaunch(env: NodeJS.ProcessEnv): boolean {
  const term = env.TERM === "linux" ? undefined : env.TERM
  return Boolean(term || env.TERM_PROGRAM || env.ITERM_SESSION_ID)
}

export function parseEnvDump(stdout: string): Array<[string, string]> {
  const markerIdx = stdout.indexOf(MARKER)
  if (markerIdx === -1) return []

  const envText = stdout.slice(markerIdx + MARKER.length + 1)

  const entries: Array<[string, string]> = []
  for (const entry of envText.split("\0")) {
    if (entry === "") continue
    const eq = entry.indexOf("=")
    if (eq === -1) continue
    entries.push([entry.slice(0, eq), entry.slice(eq + 1)])
  }
  return entries
}

export interface ShellHost {
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly log: (line: string) => void
}

export function populateShellEnv({
  platform,
  env,
  log: write,
  timeoutMs = CAPTURE_TIMEOUT_MS,
  outputCapBytes = SHELL_OUTPUT_CAP_BYTES,
}: ShellHost & ShellBounds): void {
  const log = (line: string) => write(`shell-env: ${line}`)
  if (platform === "win32") return

  if (isTerminalLaunch(env)) return

  const shell = env.SHELL
  if (!shell) {
    log("SHELL is not set; cannot capture user shell environment")
    return
  }

  const options: SpawnSyncOptionsWithStringEncoding & { readonly detached: boolean } = {
    encoding: "utf8",
    timeout: timeoutMs,
    // -i makes bash and zsh ignore SIGTERM, spawnSync's default kill signal.
    killSignal: "SIGKILL",
    maxBuffer: outputCapBytes,
    // spawnSync's types omit detached, but Node and Bun honor it, as spawn does.
    detached: true,
    windowsHide: true,
    cwd: loginShellFolder(),
    env,
  }
  let result
  try {
    result = spawnSync(shell, ["-ilc", ENV_DUMP_SCRIPT], options)
  } catch (error) {
    log(`Failed to spawn login shell to capture env: ${errorMessage(error)}`)
    return
  }

  if (result.status === null) killShellGroup(result.pid)

  if (result.error) {
    const { code } = result.error as NodeJS.ErrnoException
    log(
      code === "ETIMEDOUT"
        ? `Login shell's output didn't end within ${timeoutMs / 1000} seconds`
        : code === "ENOBUFS"
          ? `Login shell printed more than ${outputCapBytes} bytes, the most the capture takes`
          : `Login shell exited with error: ${errorMessage(result.error)}`,
    )
    return
  }

  const stdout = result.stdout ?? ""
  if (!stdout.includes(MARKER)) {
    log("Could not locate marker in shell env output")
    return
  }
  const entries = parseEnvDump(stdout)
  if (entries.length === 0) {
    log("Shell env output had the marker but no env entries (env -0 failed?)")
    return
  }

  let count = 0
  for (const [key, value] of entries) {
    if (PROTECTED_KEYS.has(key)) continue
    env[key] = value
    count++
  }
  log(`Populated process.env from ${shell} (${count} vars)`)
}

export async function readLoginShellPath({
  platform,
  env,
  timeoutMs = READ_PATH_TIMEOUT_MS,
  outputCapBytes = SHELL_OUTPUT_CAP_BYTES,
}: Pick<ShellHost, "platform" | "env"> & ShellBounds): Promise<{ shell: string; path: string }> {
  if (platform === "win32") {
    throw new Error(
      "Runbooks can't read PATH again on Windows yet. Restart Runbooks to pick up a changed PATH.",
    )
  }
  const shell = env.SHELL
  if (!shell) {
    throw new Error("SHELL isn't set, so there's no login shell to read PATH from.")
  }

  const stdout = await runLoginShell(shell, env, { timeoutMs, outputCapBytes })
  const path = new Map(parseEnvDump(stdout)).get("PATH")
  if (!path) {
    throw new Error(`${shell} printed no PATH.`)
  }
  return { shell, path }
}

function runLoginShell(
  shell: string,
  env: NodeJS.ProcessEnv,
  { timeoutMs, outputCapBytes }: Required<ShellBounds>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ["-ilc", ENV_DUMP_SCRIPT], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      cwd: loginShellFolder(),
      env,
      detached: true,
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const timers = new Set<NodeJS.Timeout>()

    const onData = (chunk: Buffer): void => {
      bytes += chunk.length
      if (bytes > outputCapBytes)
        stop(`${shell} printed more than ${outputCapBytes} bytes, the most a read of PATH takes.`)
      else chunks.push(chunk)
    }
    const onClose = (): void => settle(() => resolve(Buffer.concat(chunks).toString("utf8")))
    // Something an rc file started in the background can hold stdout open after the shell exits.
    const onExit = (): void => {
      clearTimeout(bound)
      after(EXIT_GRACE_MS, onClose)
    }

    function settle(end: () => void): void {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      child.stdout.off("data", onData)
      child.off("close", onClose)
      child.off("exit", onExit)
      child.stdout.destroy()
      end()
    }
    function stop(why: string): void {
      if (settled) return
      killShellGroup(child.pid, child)
      settle(() => reject(new Error(why)))
    }
    function after(ms: number, run: () => void): NodeJS.Timeout {
      const timer = setTimeout(() => {
        timers.delete(timer)
        run()
      }, ms)
      timers.add(timer)
      return timer
    }

    child.stdout.on("data", onData)
    child.on("close", onClose)
    child.on("exit", onExit)
    child.on("error", (error) => {
      settle(() => reject(new Error(`Couldn't run ${shell}: ${error.message}`, { cause: error })))
    })
    const bound = after(timeoutMs, () =>
      stop(`${shell} didn't finish within ${timeoutMs / 1000} seconds.`),
    )
  })
}

export function appendPathEntries(
  path: string,
  entries: readonly string[],
  delimiter: string,
): { path: string; added: string[] } {
  const present = new Set(path.split(delimiter))
  const added: string[] = []
  for (const entry of entries) {
    if (entry === "" || present.has(entry)) continue
    present.add(entry)
    added.push(entry)
  }
  return { path: [path, ...added].filter((part) => part !== "").join(delimiter), added }
}

function joinLoginPath(
  fromTerminal: boolean,
  atStart: string,
  current: string,
  login: string,
): string {
  const [first, rest] = fromTerminal ? [current, login] : [login, atStart]
  return appendPathEntries(first, rest.split(nodePath.delimiter), nodePath.delimiter).path
}

/** A profile that starts an SSH agent only where there is none would start one more at each read. */
function withSshAgent(launched: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const shellEnv = { ...launched }
  for (const key of ["SSH_AUTH_SOCK", "SSH_AGENT_PID"]) if (env[key]) shellEnv[key] = env[key]
  return shellEnv
}

export interface LivePath {
  readonly refresh: () => void
  readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
  readonly runEnvironment: Effect.Effect<Readonly<Record<string, string | undefined>>>
  readonly reads: Stream.Stream<LoginPathState>
}

export function makeLivePath({
  platform,
  env,
  launched,
  log: write,
  read = readLoginShellPath,
}: ShellHost & {
  readonly launched: NodeJS.ProcessEnv
  readonly read?: typeof readLoginShellPath
}): LivePath {
  const log = (line: string) => write(`shell-env: ${line}`)
  const fromTerminal = isTerminalLaunch(launched)
  const atStart = env.PATH ?? ""
  let changed = false
  const reads = Effect.runSync(SubscriptionRef.make<LoginPathState>({ _tag: "Read" }))
  let latest: LoginPathState = { _tag: "Read" }
  let failures = 0
  const say = (next: LoginPathState) => {
    const same =
      next._tag === "Read"
        ? latest._tag === "Read"
        : latest._tag === "NotRead" &&
          latest.failure === next.failure &&
          latest.message === next.message
    if (same) return
    latest = next
    Effect.runSync(SubscriptionRef.set(reads, next))
  }

  const readOnce = (): Promise<Option.Option<PathNotRead>> =>
    read({ platform, env: withSshAgent(launched, env) }).then(
      (login) => {
        const current = env.PATH ?? ""
        const path = joinLoginPath(fromTerminal, atStart, current, login.path)
        if (path !== current) {
          env.PATH = path
          changed = true
          log(`PATH changed by a read from ${login.shell}: ${path}`)
        }
        say({ _tag: "Read" })
        return Option.none()
      },
      (error: unknown) => {
        log(`PATH was not read again: ${errorMessage(error)}`)
        const message = `Runbooks couldn't read PATH again from your login shell: ${errorMessage(error)}`
        say({
          _tag: "NotRead",
          failure: latest._tag === "NotRead" ? latest.failure : ++failures,
          message,
        })
        return Option.some({ message })
      },
    )

  const ask = oneReadAtATime(readOnce)

  return {
    refresh: () => {
      if (platform !== "win32") ask()
    },
    freshPath: platform === "win32" ? Effect.succeedNone : Effect.suspend(ask),
    runEnvironment: Effect.sync(() => (changed ? { PATH: env.PATH } : {})),
    reads: SubscriptionRef.changes(reads),
  }
}
