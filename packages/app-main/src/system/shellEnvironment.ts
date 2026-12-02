/**
 * The environment the app's scripts start from, as today's app makes it
 * (electron/main/shell-env.ts), and its PATH kept current.
 *
 * - Launched from Finder, the Dock or a desktop entry, the app inherits the
 *   GUI session's minimal environment, whose PATH has only the system's
 *   folders: no Homebrew, mise, asdf or nvm. So on macOS and Linux it runs
 *   the user's login and interactive shell once at start, dumps its
 *   environment, and merges it into process.env before the engine reads
 *   it (`populateShellEnv`).
 * - Launched from a terminal, it keeps the terminal's environment: a
 *   variable set for the launch (GITLAB_HOST=... runbooks) wins.
 * - Main reads PATH again from the login shell, however the app was
 *   launched, each time the window comes to the front, and before the run
 *   of a block that asks (`TaskBlock.freshPath`), which waits for it
 *   (`makeLivePath`). It adds the folders that PATH has and the app's
 *   doesn't to its end: for main's own processes and, through the engine's
 *   liveEnvironment, for every run's. No folder is removed or reordered,
 *   and no other variable changes.
 * - One read runs at a time, and one more waits for it, whoever asked. A
 *   read the shell doesn't finish within READ_PATH_TIMEOUT_MS is stopped.
 *   A read stopped or failed leaves PATH as it was: main's log says why,
 *   and so does the block whose run waited for it, and the window's notice
 *   (`LivePath.reads`), once for each failure, until a read ends well.
 *
 * Nothing on Windows, whose PATH is in the registry.
 */
import {
  type ChildProcess,
  spawn,
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process"
import nodePath from "node:path"
import { Effect, Option, type Stream, SubscriptionRef } from "effect"
import type { PathNotRead } from "@runbooks/blocks-core/contract"
import { errorMessage } from "@runbooks/core/errors/message"
import type { LoginPathState } from "@runbooks/core/protocol"
import { oneReadAtATime } from "./oneReadAtATime.ts"

/** Names never overwritten: the Electron and Node runtime keep them. */
const PROTECTED_KEYS = new Set<string>(["PWD", "OLDPWD", "SHLVL", "_"])

/** Marks the start of the env dump amid any rc-file noise. */
const MARKER = "__RUNBOOKS_SHELL_ENV_MARKER__"

// A known marker, then env(1)'s output. The marker skips whatever rc files
// print (Powerlevel10k's instant prompt, a motd). `env -0` is NUL-delimited,
// so values with newlines (keys, JSON) come back whole.
const ENV_DUMP_SCRIPT = `printf '%s\\0' '${MARKER}'; env -0`

/** How long the capture at start gives the login shell: it holds up the window. */
const CAPTURE_TIMEOUT_MS = 5_000

/**
 * How long a read of PATH gives the login shell: longer than at start, which
 * holds up the window. A run that asks for a read may wait for two: the one
 * running when it asks, then its own.
 */
const READ_PATH_TIMEOUT_MS = 10_000

/** How long a read of PATH waits for the shell's output after the shell exits. */
const EXIT_GRACE_MS = 500

/**
 * The most of the login shell's output either read takes: 1 MiB,
 * spawnSync's own default, named. An environment is a few kilobytes; a
 * shell that prints more than this is killed, and the read fails.
 */
const SHELL_OUTPUT_CAP_BYTES = 1024 * 1024

/** How long a read gives the login shell, and how much of its output it takes: tests give smaller ones. */
export interface ShellBounds {
  readonly timeoutMs?: number
  readonly outputCapBytes?: number
}

/**
 * How long after killing a shell's group it is killed again. A process the
 * shell was forking as the signal came can miss it (seen on macOS), and
 * stay in the group, which the group's signal then finds.
 */
const SECOND_KILL_MS = 100

/**
 * Kills the login shell and what its profile started: the shell runs
 * `detached`, so it leads a process group of its own, and the negative
 * pid signals the whole group, as platform-node's ChildProcessSpawner
 * kills a script's (`killGroup`). SIGKILL, because `-i` makes bash and
 * zsh ignore SIGTERM. The group again SECOND_KILL_MS later, for a process
 * the shell was forking as the first came. Where the group can't be
 * signalled, the shell alone, as there.
 */
function killShellGroup(pid: number | undefined, shell?: Pick<ChildProcess, "kill">): void {
  // spawnSync gives 0 for a shell it couldn't start, and -0 would be main's own group.
  if (pid === undefined || pid <= 0) return
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    // The group has gone, or can't be signalled: the shell alone. A
    // second failure means it has gone too.
    try {
      shell?.kill("SIGKILL")
    } catch {
      /* already exited: nothing to do */
    }
    return
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      /* the group has gone: nothing to do */
    }
  }, SECOND_KILL_MS).unref()
}

/**
 * Whether the app was launched from a terminal, whose env it has inherited.
 * Every terminal emulator (and ssh session) sets TERM; GUI launches via
 * launchd (macOS) or a display manager's desktop session (Linux) do not.
 *
 * TERM=linux is the exception. It is the Linux virtual console's value, and
 * no Electron window opens on a bare console, so seeing it means a desktop
 * session started from a TTY login (startx, `exec sway` in ~/.zprofile)
 * handed it down to the apps its launcher starts. That login shell may have
 * exec'd the desktop before reading ~/.zshrc or ~/.bashrc, so the capture
 * still has to run.
 *
 * TERM_PROGRAM and ITERM_SESSION_ID count too: an e2e test sets
 * TERM_PROGRAM for a terminal launch.
 */
export function isTerminalLaunch(env: NodeJS.ProcessEnv): boolean {
  const term = env.TERM === "linux" ? undefined : env.TERM
  return Boolean(term || env.TERM_PROGRAM || env.ITERM_SESSION_ID)
}

/**
 * Parses the login shell's output: rc-file noise, then the marker, then the
 * NUL-delimited `env -0` dump. [] when the marker is missing. Values may
 * hold '=' and newlines; an entry without '=' is skipped.
 */
export function parseEnvDump(stdout: string): Array<[string, string]> {
  const markerIdx = stdout.indexOf(MARKER)
  if (markerIdx === -1) return []

  // Past the marker and the NUL that printf wrote after it.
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

/** Where the shell environment runs: main.ts gives `process`'s. */
export interface ShellHost {
  readonly platform: NodeJS.Platform
  /** `process.env`, which `populateShellEnv` and a read of PATH change. */
  readonly env: NodeJS.ProcessEnv
  /** Main's log, one line at a time. */
  readonly log: (line: string) => void
}

/**
 * Merges the login shell's environment into `env`, on a desktop launch on
 * macOS or Linux, before the engine reads it. Every failure is logged, and
 * leaves `env` as it was.
 */
export function populateShellEnv({
  platform,
  env,
  log: write,
  timeoutMs = CAPTURE_TIMEOUT_MS,
  outputCapBytes = SHELL_OUTPUT_CAP_BYTES,
}: ShellHost & ShellBounds): void {
  const log = (line: string) => write(`shell-env: ${line}`)
  if (platform === "win32") return

  // From a terminal, the user's env is already inherited: a login shell
  // would be wasted work, and merging its output would clobber the values
  // set for this launch (GITLAB_HOST=... runbooks).
  if (isTerminalLaunch(env)) return

  const shell = env.SHELL
  if (!shell) {
    log("SHELL is not set; cannot capture user shell environment")
    return
  }

  const options: SpawnSyncOptionsWithStringEncoding & { readonly detached: boolean } = {
    encoding: "utf8",
    timeout: timeoutMs,
    // `-i` makes bash and zsh ignore SIGTERM, spawnSync's default, which
    // would leave it waiting on the shell however long its profile takes.
    killSignal: "SIGKILL",
    maxBuffer: outputCapBytes,
    // The leader of a group of its own, for killShellGroup. spawnSync's
    // types and docs leave `detached` out, but Node and Bun both honor it,
    // as spawn does; the capture's group test fails should one stop.
    detached: true,
    windowsHide: true,
    env,
  }
  let result
  try {
    result = spawnSync(shell, ["-ilc", ENV_DUMP_SCRIPT], options)
  } catch (error) {
    log(`Failed to spawn login shell to capture env: ${errorMessage(error)}`)
    return
  }

  // A shell that didn't exit by itself was killed, at the bound or the
  // cap: what its profile started goes with it.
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

/**
 * The PATH of the user's login shell, read as `populateShellEnv` reads its
 * env, but without blocking main, and whether or not the app was launched
 * from a terminal: a terminal's env is as old as the terminal, and misses
 * what an installer has added to an rc file since.
 *
 * Rejects, saying why, on Windows, and when the shell can't be run,
 * prints no PATH, doesn't finish within its bound, or prints more than its
 * cap: the last two kill it, and what its profile started.
 */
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

/**
 * What the login shell printed for ENV_DUMP_SCRIPT. Its stdin is empty, so an
 * rc file that reads it can't hang. However the read ends, it lets go of its
 * timers, its listeners and the pipe.
 */
function runLoginShell(
  shell: string,
  env: NodeJS.ProcessEnv,
  { timeoutMs, outputCapBytes }: Required<ShellBounds>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ["-ilc", ENV_DUMP_SCRIPT], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env,
      // The leader of a group of its own, for killShellGroup.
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
    // Something an rc file started in the background (an ssh-agent, say) can
    // hold stdout open after the shell exits, which would hold off "close".
    // Everything the shell printed has arrived soon after it exits, and the
    // shell has finished within its bound.
    const onExit = (): void => {
      clearTimeout(bound)
      after(EXIT_GRACE_MS, onClose)
    }

    /** Settles once, letting go of the timers, the listeners and the pipe. */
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
    /** Ends the read before the shell has ended: kills its group, and says why. */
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
    // Kept once settled, so that a later error (a kill that failed) is
    // dropped rather than thrown.
    child.on("error", (error) => {
      settle(() => reject(new Error(`Couldn't run ${shell}: ${error.message}`, { cause: error })))
    })
    const bound = after(timeoutMs, () =>
      stop(`${shell} didn't finish within ${timeoutMs / 1000} seconds.`),
    )
  })
}

/**
 * `path` (a PATH value, entries separated by `delimiter`) with each of
 * `entries` it doesn't have added to its end, in order, and the entries
 * that were added. Entries already on it keep their place, so the tools a
 * PATH finds stay the ones it found. (Today's src/domain/session/manager.ts.)
 */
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

export interface LivePath {
  /** Asks for a read, as `freshPath` does, without waiting for it: each time the window comes to the front. */
  readonly refresh: () => void
  /**
   * Reads PATH again from the login shell, and ends once a read that
   * started after the ask has ended: the engine's
   * `LiveEnvironment.freshPath` (`TaskBlock.freshPath` says what a run is
   * promised).
   *
   * - One read runs at a time. An ask while one runs waits for the read
   *   queued after it, queueing it if no ask has yet: one waits, however
   *   many ask.
   * - The read is `readLoginShellPath`'s, which stops a shell that doesn't
   *   finish within its time limit.
   * - A read that ends well adds its new folders to the end of `env`'s
   *   PATH, and gives none. One that fails or is stopped leaves PATH as it
   *   was, is logged, and gives every asker why (`PathNotRead`).
   * - Every ask is read for: there is no rate limit.
   *
   * On Windows it reads nothing, and gives none at once.
   */
  readonly freshPath: Effect.Effect<Option.Option<PathNotRead>>
  /** PATH as a run's environment gets it now: given once a read has added to it. */
  readonly runEnvironment: Effect.Effect<Readonly<Record<string, string | undefined>>>
  /**
   * Whether the reads fail, now and then at each change: the engine's
   * `LiveEnvironment.reads`, which the window's notice shows.
   *
   * - `Read` until a read fails, and again once one ends well.
   * - A read that fails after one that ended well, or as the first, starts
   *   a failure, numbered from 1. Each read that fails after it is the same
   *   failure: it says nothing new, unless its why differs, which it says
   *   under the same number. So the window shows one notice for each
   *   failure, not one for each switch back to the app while it lasts.
   *
   * On Windows, `Read` only.
   */
  readonly reads: Stream.Stream<LoginPathState>
}

/**
 * Keeps `env`'s PATH current with the login shell's, as each ask reads it
 * (`readLoginShellPath`, unless a test gives `read`).
 */
export function makeLivePath({
  platform,
  env,
  log: write,
  read = readLoginShellPath,
}: ShellHost & { readonly read?: typeof readLoginShellPath }): LivePath {
  const log = (line: string) => write(`shell-env: ${line}`)
  let added = false
  const reads = Effect.runSync(SubscriptionRef.make<LoginPathState>({ _tag: "Read" }))
  let latest: LoginPathState = { _tag: "Read" }
  let failures = 0
  /** Says `next`, unless it is what the reads said last. */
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

  /** One read: adds the folders it found to the end of `env`'s PATH, or keeps PATH and says why. */
  const readOnce = (): Promise<Option.Option<PathNotRead>> =>
    read({ platform, env }).then(
      (login) => {
        const appended = appendPathEntries(
          env.PATH ?? "",
          login.path.split(nodePath.delimiter),
          nodePath.delimiter,
        )
        if (appended.added.length > 0) {
          env.PATH = appended.path
          added = true
          log(`Added to PATH from ${login.shell}: ${appended.added.join(", ")}`)
        }
        say({ _tag: "Read" })
        return Option.none()
      },
      (error: unknown) => {
        log(`PATH was not read again: ${errorMessage(error)}`)
        const message = `Runbooks couldn't read PATH again from your login shell: ${errorMessage(error)}`
        // A read that fails while the reads fail is the same failure.
        say({
          _tag: "NotRead",
          failure: latest._tag === "NotRead" ? latest.failure : ++failures,
          message,
        })
        return Option.some({ message })
      },
    )

  // readOnce never rejects: a failed read is an answer.
  const ask = oneReadAtATime(readOnce)

  return {
    refresh: () => {
      if (platform !== "win32") ask()
    },
    freshPath: platform === "win32" ? Effect.succeedNone : Effect.suspend(ask),
    runEnvironment: Effect.sync(() => (added ? { PATH: env.PATH } : {})),
    reads: SubscriptionRef.changes(reads),
  }
}
