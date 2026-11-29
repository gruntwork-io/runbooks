import { Effect } from "effect"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
import { withGitConfig } from "./url.ts"

/**
 * Config every git Runbooks spawns runs with, whatever the repository's own
 * config says. A repository's config comes with the directory: a checkout a
 * runbook points a <GitClone> block at, or a directory inside a clone, was
 * not written by the user, and git runs the commands some of its settings
 * name. Passed as command-scope config (withGitConfig), which outranks the
 * repository's.
 *
 *  - `core.fsmonitor=false`: the setting can name a command, which
 *    `git status`, `git ls-files` and `git diff` run to ask which files
 *    changed. Runbooks runs those to look at a directory before the user has
 *    chosen it.
 *  - `safe.bareRepository=explicit`: git otherwise treats any directory with
 *    `HEAD`, `objects/` and `refs/` in it as a repository, so a clone can
 *    carry one, config included, as ordinary committed files. A `.git`
 *    directory, a linked worktree and a submodule still work.
 *
 * An older git ignores some or all of this without a word, so code that points
 * git at a directory the user has not chosen yet checks the version first
 * (inspectLocalRepo), and does the bare-repository check itself on a git that
 * ignores `safe.bareRepository`.
 */
const UNTRUSTED_REPO_CONFIG = [
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
] as const

/**
 * The oldest git that takes command-scope config from the environment
 * (GIT_CONFIG_COUNT), so it honours `core.fsmonitor=false`. A git older than
 * this can't be pointed at an untrusted directory at all.
 */
export const MIN_UNTRUSTED_REPO_GIT_VERSION = "2.31"

/**
 * The oldest git that honours `safe.bareRepository`. For a git between
 * MIN_UNTRUSTED_REPO_GIT_VERSION and this one, inspectLocalRepo does git's
 * bare-repository discovery check itself before running git in the directory.
 */
export const SAFE_BARE_REPOSITORY_GIT_VERSION = "2.38"

/**
 * How long a git that reaches a remote waits on it without receiving a byte
 * before it gives up (see gitSpawnEnv). A stall bound, not a cap on the whole
 * command, so a large clone that keeps receiving finishes however long it takes.
 */
const STALL_SECONDS = 30

/**
 * ssh options that make it fail instead of prompting (see gitSpawnEnv), or
 * instead of waiting on a host that doesn't connect, or stops answering, for
 * STALL_SECONDS.
 */
const SSH_OPTIONS = [
  "-o BatchMode=yes",
  "-o StrictHostKeyChecking=yes",
  `-o ConnectTimeout=${STALL_SECONDS}`,
  `-o ServerAliveInterval=${STALL_SECONDS / 2}`,
  "-o ServerAliveCountMax=2",
].join(" ")

/**
 * Lower-cased basename of a program path, without `.exe` — the name git
 * itself matches to tell OpenSSH from plink (its "ssh variant").
 */
const programName = (program: string) =>
  (program.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "")

/** The program (first word) of a shell command line, without its quotes. */
const commandProgram = (commandLine: string) => {
  const m = /^\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(commandLine)
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? ""
}

/** Quote a path for the shell git runs GIT_SSH_COMMAND through. */
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * GIT_SSH as a command line. It names a bare program that git runs without a
 * shell, hence the quoting. Only ssh and plink are taken over; undefined leaves
 * any other program (TortoisePlink, a wrapper script) for git to run as-is.
 */
const gitSshCommand = (program: string) =>
  ["ssh", "plink"].includes(programName(program)) ? shellQuote(program) : undefined

/**
 * `command` with the no-prompt flags its ssh client understands appended:
 * for plink only `-batch`, which has no stall options. TortoisePlink gets
 * nothing: git already passes it `-batch` on its own.
 */
const withSshOptions = (command: string) => {
  switch (programName(commandProgram(command))) {
    case "plink":
      return `${command} -batch`
    case "tortoiseplink":
      return command
    default:
      return `${command} ${SSH_OPTIONS}`
  }
}

/**
 * Environment for spawning `git` so it can never block on an interactive
 * prompt. Shared by the GitClient layer, the Electron IPC clone handler, and
 * the remote-source resolver — every place that shells out to git.
 *
 * Without these, a clone/push/ls-remote can hang forever:
 *
 *  - A remote that takes the connection and never answers, or stops
 *    answering mid-transfer: a dropped network, or a proxy that holds the
 *    connection.
 *  - SSH host-key verification. The first time we connect to a host that isn't
 *    in known_hosts, ssh asks "Are you sure you want to continue connecting?"
 *    and reads the answer from the controlling terminal — which a spawned git
 *    process has no way to answer, so it blocks indefinitely.
 *  - SSH passphrase / password prompts.
 *  - git's own HTTPS credential prompt.
 *
 * GIT_SSH_COMMAND forces ssh into batch mode (BatchMode=yes → never prompt;
 * fail instead) and keeps strict host-key checking on: an unknown host fails
 * fast with "Host key verification failed" rather than hanging or silently
 * trusting it. To clone such a host, add its key to known_hosts first
 * (e.g. `ssh-keyscan <host> >> ~/.ssh/known_hosts`). ssh still reads
 * ~/.ssh/config, so per-host IdentityFile settings are honored.
 *
 * GIT_SSH_COMMAND outranks every other way of choosing the ssh client, so it
 * wraps the one the user's own git would run rather than replacing it. In
 * git's order of precedence:
 *
 *  1. an inherited GIT_SSH_COMMAND;
 *  2. `sshCommand`, the core.sshCommand that resolveSshCommand looked up for
 *     the repo (multi-account `ssh -i ~/.ssh/id_work`, Windows OpenSSH);
 *  3. GIT_SSH, a bare program path. An ssh or plink one is quoted into the
 *     command; any other (e.g. TortoisePlink, which git runs with `-batch`
 *     itself, or a wrapper script) is left for git to run as-is;
 *  4. plain `ssh`.
 *
 * The flags are appended in the chosen client's own syntax: `-batch` for
 * plink, the `-o` options above for everything else. ssh keeps the first value
 * it sees for an option, so any the user's command sets explicitly still win.
 * A wrapper script that rejects ssh options belongs in GIT_SSH, which is left
 * alone.
 *
 * GIT_TERMINAL_PROMPT=0 makes git itself fail instead of prompting for
 * credentials on the terminal (the HTTPS equivalent of the SSH hang).
 *
 * GIT_HTTP_LOW_SPEED_LIMIT=1 and GIT_HTTP_LOW_SPEED_TIME=STALL_SECONDS make
 * an http(s) transfer that receives nothing for STALL_SECONDS fail with
 * "Operation too slow", unless the app's environment sets its own. ssh gets
 * ConnectTimeout and ServerAlive options for the same bound. Connecting over
 * http waits as long as the system lets it (75 seconds on macOS): git has no
 * setting for curl's connect timeout.
 *
 * It also sets UNTRUSTED_REPO_CONFIG, so no git spawned here runs a command
 * that a repository's own config names.
 *
 * `inherited`, the app's environment, is spread first so PATH, HOME, and
 * SSH_AUTH_SOCK (the ssh-agent socket) are preserved: passing an explicit env
 * to spawn() replaces the inherited one wholesale, so omitting these would
 * break git and ssh entirely. The core reads it from Environment.
 */
export const gitSpawnEnv = (
  inherited: Readonly<Record<string, string | undefined>>,
  sshCommand?: string,
): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = { ...inherited, GIT_TERMINAL_PROMPT: "0" }
  env.GIT_HTTP_LOW_SPEED_LIMIT ||= "1"
  env.GIT_HTTP_LOW_SPEED_TIME ||= String(STALL_SECONDS)
  const { GIT_SSH_COMMAND, GIT_SSH } = env
  const command = GIT_SSH_COMMAND || sshCommand || (GIT_SSH ? gitSshCommand(GIT_SSH) : "ssh")
  if (command) env.GIT_SSH_COMMAND = withSshOptions(command)
  else delete env.GIT_SSH_COMMAND
  return withGitConfig(env, UNTRUSTED_REPO_CONFIG)
}

/** How long resolveSshCommand waits on `git config` before giving up. */
const SSH_COMMAND_LOOKUP_TIMEOUT_MS = 5_000

/**
 * The user's core.sshCommand as git resolves it in `cwd` (repo-local,
 * includeIf, global and system config), or undefined when it is unset or
 * cannot be read, including when git doesn't answer within
 * SSH_COMMAND_LOOKUP_TIMEOUT_MS. Without `cwd` the lookup runs in the
 * process's own cwd, like a git spawned without one.
 *
 * Only commands that reach a remote (clone, push, ls-remote) start ssh, so
 * only those look this up and pass it to gitSpawnEnv; local commands leave
 * the ssh command out. `inherited` is the app's environment, as gitSpawnEnv
 * takes it. A clone has no repo yet, so its callers look up from
 * an existing directory the clone lands under. There git reads the same global
 * and system config as the clone; inside another checkout it also reads that
 * checkout's config and matches `includeIf "gitdir:..."` rules against it, a
 * close stand-in for the new repo's own.
 */
export const resolveSshCommand = (
  inherited: Readonly<Record<string, string | undefined>>,
  cwd?: string,
) =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const args = ["config", "--get", "core.sshCommand"]
    const proc = yield* spawner.spawn("git", cwd ? ["-C", cwd, ...args] : args, {
      env: gitSpawnEnv(inherited),
    })

    const { exitCode, lines } = yield* collectOutput(proc, SSH_COMMAND_LOOKUP_TIMEOUT_MS)
    const value = lines
      .filter((l) => l.source === "stdout")
      .map((l) => l.line)
      .join("\n")
      .trim()
    return exitCode === 0 && value ? value : undefined
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  )
