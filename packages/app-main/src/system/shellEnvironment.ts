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
 * - Each time the window comes to the front, main reads PATH again from the
 *   login shell, however the app was launched, and adds the folders that
 *   PATH has and the app's doesn't to its end (`makeLivePath`): for main's
 *   own processes and, through the engine's liveEnvironment, for every
 *   run's. No folder is removed or reordered, and no other variable
 *   changes. Today's app read it again when a Prerequisites block found a
 *   tool missing; the rebuilt block doesn't, so the base environment does.
 *
 * Nothing on Windows, whose PATH is in the registry.
 */
import { spawn, spawnSync } from "node:child_process"
import nodePath from "node:path"
import { Effect } from "effect"
import { errorMessage } from "@runbooks/core/errors/message"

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

/** How long a read of PATH gives the login shell: longer than at start, which waits on it. */
const READ_PATH_TIMEOUT_MS = 10_000

/** How long a read of PATH waits for the shell's output after the shell exits. */
const EXIT_GRACE_MS = 500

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
export function populateShellEnv({ platform, env, log: write }: ShellHost): void {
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

  let result
  try {
    result = spawnSync(shell, ["-ilc", ENV_DUMP_SCRIPT], {
      encoding: "utf8",
      timeout: CAPTURE_TIMEOUT_MS,
      windowsHide: true,
      env,
    })
  } catch (error) {
    log(`Failed to spawn login shell to capture env: ${errorMessage(error)}`)
    return
  }

  if (result.error) {
    log(`Login shell exited with error: ${errorMessage(result.error)}`)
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
 * Rejects, saying why, on Windows, and when the shell can't be run or
 * prints no PATH.
 */
export async function readLoginShellPath({
  platform,
  env,
}: Pick<ShellHost, "platform" | "env">): Promise<{ shell: string; path: string }> {
  if (platform === "win32") {
    throw new Error(
      "Runbooks can't read PATH again on Windows yet. Restart Runbooks to pick up a changed PATH.",
    )
  }
  const shell = env.SHELL
  if (!shell) {
    throw new Error("SHELL isn't set, so there's no login shell to read PATH from.")
  }

  const stdout = await runLoginShell(shell, env)
  const path = new Map(parseEnvDump(stdout)).get("PATH")
  if (!path) {
    throw new Error(`${shell} printed no PATH.`)
  }
  return { shell, path }
}

/**
 * What the login shell printed for ENV_DUMP_SCRIPT. Its stdin is empty, so an
 * rc file that reads it can't hang.
 */
function runLoginShell(shell: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ["-ilc", ENV_DUMP_SCRIPT], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env,
    })
    let stdout = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })

    const timers: NodeJS.Timeout[] = []
    const settle = (settleWith: () => void) => {
      for (const timer of timers) clearTimeout(timer)
      settleWith()
    }
    timers.push(
      setTimeout(() => {
        child.kill()
        settle(() =>
          reject(
            new Error(`${shell} didn't finish within ${READ_PATH_TIMEOUT_MS / 1000} seconds.`),
          ),
        )
      }, READ_PATH_TIMEOUT_MS),
    )
    child.on("error", (error) => {
      settle(() => reject(new Error(`Couldn't run ${shell}: ${error.message}`, { cause: error })))
    })
    child.on("close", () => settle(() => resolve(stdout)))
    // Something an rc file started in the background (an ssh-agent, say) can
    // hold stdout open after the shell exits, which would hold off "close".
    // Everything the shell printed has arrived soon after it exits.
    child.on("exit", () => {
      timers.push(setTimeout(() => settle(() => resolve(stdout)), EXIT_GRACE_MS))
    })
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
  /**
   * Reads PATH again from the login shell, and adds its new folders to the
   * end of `env`'s PATH. Asked for while a read runs, it reads once more
   * after that one, so a read always starts after the ask. A failure is
   * logged, and changes nothing.
   */
  readonly refresh: () => void
  /** PATH as a run's environment gets it now: given once a read has added to it. */
  readonly runEnvironment: Effect.Effect<Readonly<Record<string, string | undefined>>>
}

/**
 * Keeps `env`'s PATH current with the login shell's, as each `refresh`
 * reads it (`readLoginShellPath`, unless a test gives `read`).
 */
export function makeLivePath({
  platform,
  env,
  log: write,
  read = readLoginShellPath,
}: ShellHost & { readonly read?: typeof readLoginShellPath }): LivePath {
  const log = (line: string) => write(`shell-env: ${line}`)
  let reading = false
  let again = false
  let added = false
  const refresh = (): void => {
    if (platform === "win32") return
    if (reading) {
      again = true
      return
    }
    reading = true
    void read({ platform, env })
      .then((login) => {
        const appended = appendPathEntries(
          env.PATH ?? "",
          login.path.split(nodePath.delimiter),
          nodePath.delimiter,
        )
        if (appended.added.length === 0) return
        env.PATH = appended.path
        added = true
        log(`Added to PATH from ${login.shell}: ${appended.added.join(", ")}`)
      })
      .catch((error: unknown) => log(`PATH was not read again: ${errorMessage(error)}`))
      .finally(() => {
        reading = false
        if (!again) return
        again = false
        refresh()
      })
  }
  return {
    refresh,
    runEnvironment: Effect.sync(() => (added ? { PATH: env.PATH } : {})),
  }
}
