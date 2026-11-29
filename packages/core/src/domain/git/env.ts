import { Effect } from "effect"
import { GitError, type SpawnError } from "../../errors/index.ts"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
import { withGitConfig } from "./url.ts"

/**
 * Config every git Runbooks spawns runs with, whatever the repository's own
 * config says. A repository's config comes with the directory: a checkout a
 * runbook points a <GitClone> block at, or a directory inside a clone, was
 * not written by the user, and git runs the commands some of its settings
 * name. Passed as command-scope config (withGitConfig), which outranks the
 * repository's. The settings that need the repository's config read first
 * are gitSpawnEnvIn's.
 *
 *  - `core.fsmonitor=false`: the setting can name a command, which
 *    `git status`, `git ls-files` and `git diff` run to ask which files
 *    changed. Runbooks runs those to look at a directory before the user has
 *    chosen it.
 *  - `safe.bareRepository=explicit`: git otherwise treats any directory with
 *    `HEAD`, `objects/` and `refs/` in it as a repository, so a clone can
 *    carry one, config included, as ordinary committed files. A `.git`
 *    directory, a linked worktree and a submodule still work.
 *  - `protocol.ext.allow=never`: an `ext::` remote URL is a command git runs.
 *    git refuses it by default, and a repository's config can allow it.
 *
 * An older git ignores some or all of this without a word, so code that points
 * git at a directory the user has not chosen yet checks the version first
 * (inspectLocalRepo), and does the bare-repository check itself on a git that
 * ignores `safe.bareRepository`.
 */
const UNTRUSTED_REPO_CONFIG = [
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
  ["protocol.ext.allow", "never"],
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
 * GIT_ASKPASS set empty stops git asking through a program instead: an
 * askpass a repository's config names (core.askPass), or the user's own.
 *
 * GIT_PROXY_COMMAND set empty keeps git from running a git:// proxy command,
 * which a repository's config can name (core.gitProxy).
 *
 * GIT_HTTP_LOW_SPEED_LIMIT=1 and GIT_HTTP_LOW_SPEED_TIME=STALL_SECONDS make
 * an http(s) transfer that receives nothing for STALL_SECONDS fail with
 * "Operation too slow", unless the app's environment sets its own. ssh gets
 * ConnectTimeout and ServerAlive options for the same bound. Connecting over
 * http waits as long as the system lets it (75 seconds on macOS): git has no
 * setting for curl's connect timeout.
 *
 * It also sets UNTRUSTED_REPO_CONFIG. A git that runs in a repository needs
 * gitSpawnEnvIn on top of this, which reads that repository's config.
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
  const env: Record<string, string | undefined> = {
    ...inherited,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_PROXY_COMMAND: "",
  }
  env.GIT_HTTP_LOW_SPEED_LIMIT ||= "1"
  env.GIT_HTTP_LOW_SPEED_TIME ||= String(STALL_SECONDS)
  const { GIT_SSH_COMMAND, GIT_SSH } = env
  const command = GIT_SSH_COMMAND || sshCommand || (GIT_SSH ? gitSshCommand(GIT_SSH) : "ssh")
  if (command) env.GIT_SSH_COMMAND = withSshOptions(command)
  else delete env.GIT_SSH_COMMAND
  return withGitConfig(env, UNTRUSTED_REPO_CONFIG)
}

/** One config entry as git reads it, with the scope of the file it came from. */
interface ScopedConfigEntry {
  readonly scope: string
  readonly key: string
  readonly value: string
}

/** The scopes of config that comes with the repository's directory, not from the user. */
const REPO_SCOPES: ReadonlySet<string> = new Set(["local", "worktree"])

/**
 * `git config --list --show-scope -z`: `<scope>\0<key>\n<value>\0` for each
 * entry, in the order git reads them, a key set with no value printed alone.
 */
const parseConfigList = (text: string): ScopedConfigEntry[] => {
  const fields = text.split("\0")
  const entries: ScopedConfigEntry[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i]!
    const entry = fields[i + 1]!
    const newline = entry.indexOf("\n")
    entries.push(
      newline === -1
        ? { scope, key: entry, value: "" }
        : { scope, key: entry.slice(0, newline), value: entry.slice(newline + 1) },
    )
  }
  return entries
}

/** The value the user's own config (any scope but the repository's) gives `key`: the last one git reads. */
const userValue = (entries: ReadonlyArray<ScopedConfigEntry>, key: string): string | undefined =>
  entries.filter((entry) => entry.key === key && !REPO_SCOPES.has(entry.scope)).at(-1)?.value

/**
 * Where git looks for hooks when the user's config names no core.hooksPath:
 * nowhere. git's default is the repository's own `hooks` directory, which
 * comes with it like its config.
 */
const NO_HOOKS = "/dev/null"

/**
 * Config keys whose value is a command one of the git commands Runbooks runs
 * would run, each with what stands in for a repository's own value when the
 * user's config gives none: git's default program, or nothing. Keys are as
 * git lists them, the section and name lower-cased.
 *
 * Not here: `remote.<name>.receivepack` and `uploadpack`, of which git keeps
 * the first value it reads, the repository's before command-scope config.
 * A push names git's own receive-pack on its command line instead
 * (GitCliClient), and Runbooks fetches only in a clone it has just made.
 *
 * Nor diff and merge drivers (`diff.external`, `diff.<driver>.command` and
 * `textconv`, `merge.<driver>.driver`). Config has no "none" for them: an
 * empty value makes git try to run an empty command and fail the diff. So
 * the argv refuses them: GitCliClient's diff passes --no-ext-diff and
 * --no-textconv, and its blob read --no-textconv. Runbooks never merges.
 */
const COMMAND_KEYS: ReadonlyArray<readonly [RegExp, string]> = [
  // status, diff, add, commit and checkout run a file's filter.
  [/^filter\..+\.(?:clean|smudge|process)$/, ""],
  // A commit the repository's config asks to sign.
  [/^gpg\.(?:openpgp\.)?program$/, "gpg"],
  [/^gpg\.x509\.program$/, "gpgsm"],
  [/^gpg\.ssh\.program$/, "ssh-keygen"],
  [/^gpg\.ssh\.defaultkeycommand$/, ""],
  // A fetch from a repository with alternates; `true` lists no refs.
  [/^core\.alternaterefscommand$/, "true"],
]

const FILTER_COMMAND = /^filter\.(.+)\.(?:clean|smudge|process)$/
const CREDENTIAL_HELPER = /^credential\.(?:.+\.)?helper$/

/**
 * Command-scope config that keeps each command a repository's own config
 * names from running, and keeps the user's: for each such key the
 * repository sets, the user's own value or COMMAND_KEYS' stand-in.
 *
 *  - Hooks: core.hooksPath is always the user's own, or NO_HOOKS, so the
 *    repository's `hooks` directory and a hooksPath it names never run.
 *  - A filter the repository names gets no command, and `required`, so git
 *    refuses what would run it (staging, showing changes, a checkout)
 *    instead of handling the file without it. A file git-crypt or Git LFS
 *    set up through the repository's own config is then refused, not staged
 *    as plain contents.
 *  - Credential helpers: when the repository names one, the list is reset,
 *    then the user's own helpers go back in their order.
 *  - core.sshCommand: the user's own, or else `gitSsh` (GIT_SSH) quoted as a
 *    command, or plain ssh. gitSpawnEnv leaves a GIT_SSH that is not ssh or
 *    plink (a wrapper, TortoisePlink) for git to run, and git ranks
 *    core.sshCommand above GIT_SSH, so the repository's own would run in
 *    its place. Any other ssh gitSpawnEnv chooses is a GIT_SSH_COMMAND,
 *    which outranks both.
 */
const repoCommandOverrides = (
  entries: ReadonlyArray<ScopedConfigEntry>,
  gitSsh: string | undefined,
): Array<readonly [string, string]> => {
  const overrides: Array<readonly [string, string]> = [
    ["core.hooksPath", userValue(entries, "core.hookspath") ?? NO_HOOKS],
  ]
  const repoKeys = new Set(
    entries.filter((entry) => REPO_SCOPES.has(entry.scope)).map((entry) => entry.key),
  )
  const filters = new Set<string>()
  for (const key of repoKeys) {
    const standIn = COMMAND_KEYS.find(([pattern]) => pattern.test(key))?.[1]
    if (standIn === undefined) continue
    overrides.push([key, userValue(entries, key) ?? standIn])
    const filter = FILTER_COMMAND.exec(key)?.[1]
    if (filter !== undefined) filters.add(filter)
  }
  for (const filter of filters) {
    const usersOwn = ["clean", "smudge", "process"].some(
      (command) => userValue(entries, `filter.${filter}.${command}`) !== undefined,
    )
    if (!usersOwn) overrides.push([`filter.${filter}.required`, "true"])
  }
  if (repoKeys.has("core.sshcommand")) {
    const standIn = gitSsh ? shellQuote(gitSsh) : "ssh"
    overrides.push(["core.sshCommand", userValue(entries, "core.sshcommand") ?? standIn])
  }
  if ([...repoKeys].some((key) => CREDENTIAL_HELPER.test(key))) {
    overrides.push(["credential.helper", ""])
    for (const entry of entries) {
      if (CREDENTIAL_HELPER.test(entry.key) && !REPO_SCOPES.has(entry.scope))
        overrides.push([entry.key, entry.value])
    }
  }
  return overrides
}

/** How long Runbooks waits on git reading its config, or its submodules', before giving up. */
const CONFIG_READ_TIMEOUT_MS = 5_000

const LIST_CONFIG = ["config", "--list", "--show-scope", "-z"]

/**
 * What git prints for `args` in `cwd` (or the process's own cwd), as
 * config entries with their scopes. Fails as the git that runs there
 * would: a SpawnError when git can't start there, a GitError when it
 * exits non-zero, or not within CONFIG_READ_TIMEOUT_MS. `command` names
 * it in the error.
 */
const listConfig = (
  inherited: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>,
  command: string,
  cwd?: string,
): Effect.Effect<ScopedConfigEntry[], GitError | SpawnError, ProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const proc = yield* spawner.spawn("git", [...args], { cwd, env: gitSpawnEnv(inherited) })
    const { exitCode, lines } = yield* collectOutput(proc, CONFIG_READ_TIMEOUT_MS)
    const stdout = lines.filter((l) => l.source === "stdout").map((l) => l.line)
    if (exitCode !== 0) {
      const stderr = lines.filter((l) => l.source === "stderr").map((l) => l.line)
      return yield* new GitError({ command, stderr: stderr.join("\n"), exitCode })
    }
    return parseConfigList(stdout.join("\n"))
  }).pipe(
    Effect.scoped,
    Effect.catchTag("TimeoutError", () =>
      Effect.fail(
        new GitError({
          command,
          stderr: `${command} did not finish within ${CONFIG_READ_TIMEOUT_MS / 1000} seconds.`,
          exitCode: 1,
        }),
      ),
    ),
  )

/** Every config entry git reads in `cwd` (or the process's own cwd), with its scope. Fails as listConfig does. */
const readConfig = (inherited: Readonly<Record<string, string | undefined>>, cwd?: string) =>
  listConfig(inherited, LIST_CONFIG, "git config --list", cwd)

/**
 * Whether `cwd` is in a work tree, as git finds it: false outside a
 * repository, or in a `.git` directory or a bare one. Fails when git can't
 * start there or doesn't answer within CONFIG_READ_TIMEOUT_MS.
 */
const insideWorkTree = (inherited: Readonly<Record<string, string | undefined>>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const proc = yield* spawner.spawn("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      env: gitSpawnEnv(inherited),
    })
    const { exitCode, lines } = yield* collectOutput(proc, CONFIG_READ_TIMEOUT_MS)
    return exitCode === 0 && lines.some((l) => l.source === "stdout" && l.line.trim() === "true")
  }).pipe(Effect.scoped)

/**
 * The repository's own config (local and worktree scopes) of each
 * initialized submodule of the work tree `cwd` is in, nested ones too, as
 * `git submodule foreach` lists them. git runs status, diff and add again
 * inside each one, and that git reads the submodule's own config, so the
 * overrides must cover its keys too. None outside a work tree, where git
 * enters no submodule. In one, a list git can't give fails, as readConfig
 * does: a submodule's path that .gitmodules does not name is one. It fails
 * the same way when git can't say whether `cwd` is in a work tree.
 */
const readSubmoduleConfig = (
  inherited: Readonly<Record<string, string | undefined>>,
  cwd: string,
) =>
  listConfig(
    inherited,
    ["submodule", "foreach", "--quiet", "--recursive", "git", ...LIST_CONFIG],
    "git submodule foreach",
    cwd,
  ).pipe(
    Effect.map((entries) => entries.filter((entry) => REPO_SCOPES.has(entry.scope))),
    Effect.catchTag("GitError", (error) =>
      insideWorkTree(inherited, cwd).pipe(
        Effect.mapError(() => error),
        Effect.flatMap((inside) => (inside ? Effect.fail(error) : Effect.succeed([]))),
      ),
    ),
  )

/**
 * The user's core.sshCommand as git resolves it in `cwd`, includeIf rules
 * included, from every scope but the repository's own: a checkout's config
 * can't choose the command Runbooks starts ssh with. Undefined when it is
 * unset or cannot be read. Without `cwd` the lookup runs in the process's own
 * cwd, like a git spawned without one.
 *
 * For a git that runs in a repository, gitSpawnEnvIn reads it. A caller with
 * no repository (ls-remote of a URL) passes this to gitSpawnEnv.
 */
export const resolveSshCommand = (
  inherited: Readonly<Record<string, string | undefined>>,
  cwd?: string,
) =>
  readConfig(inherited, cwd).pipe(
    Effect.map((entries) => userValue(entries, "core.sshcommand")),
    Effect.orElseSucceed(() => undefined),
  )

/**
 * The environment for a git that runs in `cwd`: gitSpawnEnv, with the user's
 * core.sshCommand, plus repoCommandOverrides of the config git reads there
 * and of each initialized submodule's own config. Every git Runbooks runs in
 * a repository (or in a directory a clone lands under) is spawned with it,
 * so none runs a command the repository's own config, or a submodule's,
 * names, or a hook either keeps. Command-scope config reaches the git that
 * runs inside a submodule, so one set of overrides covers them all. Fails as
 * readConfig does, since which commands they name is then unknown.
 */
export const gitSpawnEnvIn = (
  cwd: string,
  inherited: Readonly<Record<string, string | undefined>>,
): Effect.Effect<Record<string, string | undefined>, GitError | SpawnError, ProcessSpawner> =>
  Effect.map(
    Effect.all([readConfig(inherited, cwd), readSubmoduleConfig(inherited, cwd)]),
    ([entries, submodules]) =>
      withGitConfig(
        gitSpawnEnv(inherited, userValue(entries, "core.sshcommand")),
        repoCommandOverrides([...entries, ...submodules], inherited.GIT_SSH),
      ),
  )
