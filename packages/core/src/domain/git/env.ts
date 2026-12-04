import { Effect, Result, Stream } from "effect"
import type { Cause } from "effect"
import { GitError, OutputTooLarge, type SpawnError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import {
  MAX_WHOLE_LINE_CHARS,
  type OutputLine,
  ProcessSpawner,
  type SpawnedProcess,
  collectOutput,
  drainOutput,
} from "../../services/ProcessSpawner.ts"
import { namedWord, shellQuote } from "../exec/blockEnv.ts"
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
 * git at a directory the user has not chosen yet checks the version first,
 * and refuses a git older than SAFE_BARE_REPOSITORY_GIT_VERSION.
 */
const UNTRUSTED_REPO_CONFIG = [
  ["core.fsmonitor", "false"],
  ["safe.bareRepository", "explicit"],
  ["protocol.ext.allow", "never"],
] as const

/**
 * The oldest git that honours `safe.bareRepository`, and so the oldest that
 * may look at a directory the user has not chosen yet. It also takes
 * command-scope config from the environment (GIT_CONFIG_COUNT, since 2.31),
 * so it honours `core.fsmonitor=false`.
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

/** How long Runbooks waits on each git that reads config or gitlinks before giving up. */
const CONFIG_READ_TIMEOUT_MS = 5_000

/**
 * The most gitlinks gitSpawnEnvIn looks at under one work tree, nested
 * ones included, each costing up to three gits. Past it gitSpawnEnvIn fails,
 * since what the rest name is unknown. A work tree with hundreds of
 * submodules is rare.
 */
export const MAX_GITLINKS = 1_000

/**
 * How deep gitSpawnEnvIn follows populated gitlinks inside populated
 * gitlinks. Past it gitSpawnEnvIn fails, as past MAX_GITLINKS.
 */
export const MAX_GITLINK_DEPTH = 8

/**
 * How many gitlinks gitSpawnEnvIn reads at once, so how many gits one
 * call runs at once: each gitlink's run one after another. Such a git
 * spends most of its time in ChildProcessSpawner's 50 ms wait for output,
 * not on a CPU, so up to 16 the time halves as the pool doubles (50
 * populated gitlinks: 1.2 s at 8, 0.73 s at 16). At 32 it took 0.59 s,
 * where spawning itself starts to cost, for twice the gits at once.
 */
export const GITLINK_CONCURRENCY = 16

const LIST_CONFIG = ["config", "--list", "--show-scope", "-z"]

/**
 * Every entry of the index of the work tree git finds in a folder, `:/`
 * from its top, each path from the folder: `<mode> <object> <stage>\t<path>`,
 * a line each, run with QUOTED_PATHS. Only the index is read: no filter or
 * hook runs, and gitSpawnEnv turns off the fsmonitor a repository's config
 * could name.
 */
const LIST_INDEX = ["ls-files", "--stage", "--", ":/"]

/**
 * Has git print every byte of a path that isn't printable ASCII as an
 * escape (gitlinkPath), whatever the repository's config says: it then
 * prints only printable ASCII, which the spawner hands over exactly. `-z`
 * prints a path's bytes as they are, and the spawner ends a line at a
 * carriage return too and decodes UTF-8, so a path read back from it can
 * be another path.
 */
const QUOTED_PATHS = [["core.quotePath", "true"]] as const

/**
 * An index entry as git lists it: its mode in octal, as the index holds
 * it (32 bits, at most 11 digits), its object and its stage.
 */
const ENTRY = /^([0-7]{1,11}) [0-9a-f]+ \d\t/

/** The bits of a mode that give an entry's type (S_IFMT). */
const TYPE_BITS = 0o170000

/**
 * A gitlink's type, a commit of another repository, as a submodule is:
 * git enters any entry whose type bits are these (S_ISGITLINK), whatever
 * its other bits. git writes 160000, and a crafted index can hold others.
 */
const GITLINK_TYPE = 0o160000

/** Whether `mode`, octal as git lists it, is a gitlink's. */
const isGitlinkMode = (mode: string) => (Number.parseInt(mode, 8) & TYPE_BITS) === GITLINK_TYPE

/**
 * Whether `start`, the start of an entry, may be a gitlink's: its mode
 * isn't over and may still be one, or it is over and is one.
 */
const mayBeGitlink = (start: string) => {
  const end = start.indexOf(" ")
  if (end === -1) return /^[0-7]{0,11}$/.test(start)
  const mode = start.slice(0, end)
  return /^[0-7]{1,11}$/.test(mode) && isGitlinkMode(mode)
}

/** A path git prints as it is with core.quotePath on: printable ASCII but `"` and `\`. */
const UNQUOTED_PATH = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/

/**
 * What git prints for one of a path's bytes inside its quotes: three
 * octal digits, an escape (ESCAPED_BYTES), or the byte itself.
 */
const QUOTED_BYTE = /\\([0-3][0-7]{2})|\\(.)|([\x20\x21\x23-\x5b\x5d-\x7e])/gs

/** The bytes git's C-style escapes stand for (quote.c, cq_lookup). */
const ESCAPED_BYTES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
}

/** Keeps a byte order mark that starts a path, which is part of its name. */
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true })
const UTF8_ENCODER = new TextEncoder()

/** Why gitlinkPath can't read a path git printed. */
type Unreadable = "not UTF-8" | "unknown"

/**
 * The path git printed as `printed` with QUOTED_PATHS, as UTF-8 text: as
 * it is (UNQUOTED_PATH), or the bytes of its quoted form (QUOTED_BYTE).
 * Fails with "not UTF-8" where those bytes aren't UTF-8 text, which a
 * string can't name, so the text they decode to would be another path's,
 * and with "unknown" for any other form.
 */
const gitlinkPath = (printed: string): Result.Result<string, Unreadable> => {
  if (UNQUOTED_PATH.test(printed)) return Result.succeed(printed)
  if (printed.length < 3 || !printed.startsWith('"') || !printed.endsWith('"'))
    return Result.fail("unknown")
  const inside = printed.slice(1, -1)
  const bytes: number[] = []
  let read = 0
  for (const [whole, octal, escape, byte] of inside.matchAll(QUOTED_BYTE)) {
    read += whole.length
    const value =
      octal !== undefined
        ? Number.parseInt(octal, 8)
        : escape !== undefined
          ? ESCAPED_BYTES[escape]
          : byte?.charCodeAt(0)
    if (value === undefined) return Result.fail("unknown")
    bytes.push(value)
  }
  if (read !== inside.length) return Result.fail("unknown")
  const text = UTF8_DECODER.decode(Uint8Array.from(bytes))
  const back = UTF8_ENCODER.encode(text)
  return back.length === bytes.length && back.every((b, i) => b === bytes[i])
    ? Result.succeed(text)
    : Result.fail("not UTF-8")
}

/** How much of a path a failure names: a checkout's or a gitlink's fits, a longer one is cut. */
const NAMED_PATH_CHARS = 200

/** A GitError for where gitSpawnEnvIn stops `command` on its own, saying why in `stderr`. */
const stopped = (command: string, stderr: string) =>
  new GitError({ command, stderr, exitCode: 1, stoppedByRunbooks: true })

/** A GitError for where gitSpawnEnvIn stops reading gitlinks: past a bound, or at a path it can't read. */
const stoppedReading = (stderr: string) => stopped("git ls-files", stderr)

/** The failure past MAX_GITLINKS gitlinks under the work tree, or in `folder` alone. */
const pastMaxGitlinks = (folder: string) =>
  stoppedReading(
    `Runbooks reads the config of at most ${MAX_GITLINKS} gitlinks in a work tree, nested ones included, and ${namedWord(folder, NAMED_PATH_CHARS)} holds more.`,
  )

/**
 * The failure where the index of `folder` lists a gitlink at `printed`,
 * as git prints it, whose path gitlinkPath can't read (`why`): its folder
 * can't be looked in for the commands its config names.
 */
const unreadableGitlink = (folder: string, printed: string, why: Unreadable) => {
  const at = `${namedWord(printed, NAMED_PATH_CHARS)} (as git ls-files prints it)`
  const where = namedWord(folder, NAMED_PATH_CHARS)
  return stoppedReading(
    why === "not UTF-8"
      ? `The index of ${where} lists a submodule at ${at}, a path that isn't UTF-8 text. Runbooks can't look in its folder for commands the submodule's config names, so it runs no git there. Rename the submodule to a UTF-8 path, or use a checkout without it.`
      : `The index of ${where} lists a submodule at ${at}, a form of path Runbooks doesn't know, so it can't look in its folder for commands the submodule's config names, and runs no git there.`,
  )
}

/** Where gitlinksIn is in a listing: the entry it holds, whether it drops the rest of it, and the gitlinks it found. */
interface IndexRead {
  readonly entry: string
  readonly dropping: boolean
  readonly found: ReadonlySet<string>
}

/**
 * `output`, git's listing of LIST_INDEX in `folder`, with its stdout cut to
 * the gitlinks' paths (gitlinkPath), a line each and each once (a conflict
 * lists one at each stage), as their entries end. Every other entry is
 * dropped as it comes, once its mode shows it is no gitlink, so an index
 * of any size costs one gitlink's entry at a time. Fails past MAX_GITLINKS
 * gitlinks, where a gitlink's path can't be read (unreadableGitlink), and
 * with OutputTooLarge for a gitlink's entry longer than
 * MAX_WHOLE_LINE_CHARS: no path is that long.
 */
const gitlinksIn = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
  folder: string,
): Stream.Stream<OutputLine, E | OutputTooLarge | GitError, R> =>
  output.pipe(
    Stream.mapAccumEffect(
      (): IndexRead => ({ entry: "", dropping: false, found: new Set() }),
      (
        read,
        piece,
      ): Effect.Effect<
        readonly [IndexRead, ReadonlyArray<OutputLine>],
        OutputTooLarge | GitError
      > => {
        if (piece.source !== "stdout") return Effect.succeed([read, [piece]] as const)
        let { entry, dropping, found } = read
        if (!dropping) entry += piece.line
        if (!dropping && !mayBeGitlink(entry)) {
          entry = ""
          dropping = true
        }
        if (!dropping && entry.length > MAX_WHOLE_LINE_CHARS)
          return Effect.fail(
            new OutputTooLarge({
              message: `it listed a gitlink of more than ${MAX_WHOLE_LINE_CHARS.toLocaleString("en-US")} characters`,
            }),
          )
        if (piece.continues) return Effect.succeed([{ entry, dropping, found }, []] as const)
        const gitlink = dropping ? null : ENTRY.exec(entry)
        const lines: OutputLine[] = []
        if (gitlink !== null && isGitlinkMode(gitlink[1] ?? "")) {
          const printed = entry.slice(gitlink[0].length)
          const at = gitlinkPath(printed)
          if (Result.isFailure(at))
            return Effect.fail(unreadableGitlink(folder, printed, at.failure))
          if (!found.has(at.success)) {
            found = new Set(found).add(at.success)
            if (found.size > MAX_GITLINKS) return Effect.fail(pastMaxGitlinks(folder))
            lines.push({ line: at.success, source: "stdout" })
          }
        }
        return Effect.succeed([{ entry: "", dropping: false, found }, lines] as const)
      },
    ),
  )

/**
 * git with `args` in `cwd` (or the process's own cwd), run with `env`
 * and read by `read`. A SpawnError when git can't start there,
 * a GitError when `read` runs past its deadline or past a bound. `command`
 * names it in the error. git is stopped as the scope `read` runs in
 * closes.
 */
const withGit = <A>(
  env: Record<string, string | undefined>,
  args: ReadonlyArray<string>,
  command: string,
  cwd: string | undefined,
  read: (proc: SpawnedProcess) => Effect.Effect<A, GitError | Cause.TimeoutError | OutputTooLarge>,
): Effect.Effect<A, GitError | SpawnError, ProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    return yield* read(yield* spawner.spawn("git", [...args], { cwd, env }))
  }).pipe(
    Effect.scoped,
    Effect.catchTag("TimeoutError", () =>
      Effect.fail(
        stopped(
          command,
          `${command} did not finish within ${CONFIG_READ_TIMEOUT_MS / 1000} seconds.`,
        ),
      ),
    ),
    Effect.catchTag("OutputTooLarge", (error) =>
      Effect.fail(stopped(command, `Runbooks stopped ${command}: ${error.message}.`)),
    ),
  )

/**
 * The exit code and output of git with `args` in `cwd` (or the process's
 * own cwd), as withGit runs it with gitSpawnEnv: its stdout, within COLLECTED_OUTPUT_BOUNDS,
 * and its stderr as a failure quotes it (collectOutput). Fails as withGit
 * does, past CONFIG_READ_TIMEOUT_MS.
 */
const runGit = (
  inherited: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>,
  command: string,
  cwd?: string,
) =>
  withGit(gitSpawnEnv(inherited), args, command, cwd, (proc) =>
    Effect.map(collectOutput(proc, CONFIG_READ_TIMEOUT_MS), ({ exitCode, stdout, stderr }) => ({
      exitCode,
      stdout: stdout.join("\n"),
      stderr: stderr.join("\n"),
    })),
  )

/**
 * The gitlinks of the index git finds in `folder` (LIST_INDEX, run with
 * gitSpawnEnv and QUOTED_PATHS), each a path from `folder`, as gitlinksIn
 * reads them: any size of index git lists within CONFIG_READ_TIMEOUT_MS.
 * On an Apple M4 Max with Git 2.54, an index of 4 million files (480 MB
 * listed) took 1.60 to 1.69 seconds over 6 runs, git alone 0.85 to 0.89,
 * and one of 1 million 0.46 to 0.47. A GitError when git exits non-zero,
 * and as withGit and gitlinksIn fail.
 */
const listGitlinks = (inherited: Readonly<Record<string, string | undefined>>, folder: string) =>
  withGit(
    withGitConfig(gitSpawnEnv(inherited), QUOTED_PATHS),
    LIST_INDEX,
    "git ls-files",
    folder,
    (proc) =>
      Effect.gen(function* () {
        const { stdout, stderr } = yield* drainOutput(gitlinksIn(proc.output, folder))
        const exitCode = yield* proc.exitCode
        return exitCode === 0
          ? stdout
          : yield* new GitError({ command: "git ls-files", stderr: stderr.join("\n"), exitCode })
      }).pipe(Effect.timeout(CONFIG_READ_TIMEOUT_MS)),
  )

/** What git prints for `args`, as runGit runs it, or a GitError when it exits non-zero. */
const gitStdout = (
  inherited: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>,
  command: string,
  cwd?: string,
) =>
  Effect.flatMap(runGit(inherited, args, command, cwd), ({ exitCode, stdout, stderr }) =>
    exitCode === 0
      ? Effect.succeed(stdout)
      : Effect.fail(new GitError({ command, stderr, exitCode })),
  )

/** Every config entry git reads in `cwd` (or the process's own cwd), with its scope. Fails as gitStdout does. */
const readConfig = (inherited: Readonly<Record<string, string | undefined>>, cwd?: string) =>
  Effect.map(gitStdout(inherited, LIST_CONFIG, "git config --list", cwd), parseConfigList)

/**
 * Whether `cwd` is in a work tree, as git finds it: false outside a
 * repository, or in a `.git` directory or a bare one. Fails when git can't
 * start there or doesn't answer within CONFIG_READ_TIMEOUT_MS.
 */
const insideWorkTree = (inherited: Readonly<Record<string, string | undefined>>, cwd: string) =>
  Effect.map(
    runGit(inherited, ["rev-parse", "--is-inside-work-tree"], "git rev-parse", cwd),
    ({ exitCode, stdout }) => exitCode === 0 && stdout.trim() === "true",
  )

/**
 * `gitlink`, a path git lists with `/` between its parts, in `folder`. Not
 * node:path, which a block's code may not load (this module is a block's).
 */
const inFolder = (folder: string, gitlink: string) =>
  folder.endsWith("/") ? `${folder}${gitlink}` : `${folder}/${gitlink}`

/**
 * Whether git enters the gitlink at `gitlink`, a path from `cwd`: whether
 * its `.git` is a repository, or a file naming one. With no `.git` there
 * (the empty folder a fresh clone leaves, or no folder) git enters nothing,
 * and no git runs to ask. Where there is one, git's own test answers
 * (is_submodule_populated_gently): git enters no `.git` folder or file
 * that names no repository either.
 */
const populated = (
  inherited: Readonly<Record<string, string | undefined>>,
  cwd: string,
  gitlink: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    // A `.git` that can't be read counts as not there. That is safe here:
    // git runs as the same user, so it can't enter one either.
    if (!(yield* fs.exists(`${inFolder(cwd, gitlink)}/.git`))) return false
    const { exitCode } = yield* runGit(
      inherited,
      ["rev-parse", "--resolve-git-dir", `${gitlink}/.git`],
      "git rev-parse",
      cwd,
    )
    return exitCode === 0
  })

/**
 * What readSubmoduleConfig reads of the gitlink at `gitlink`, a path from
 * `parent`, `depth` gitlinks below the work tree: its folder, config and
 * own gitlinks, or undefined where git does not enter it. Fails where its
 * config or index can't be read, and past MAX_GITLINK_DEPTH.
 */
const readGitlink = (
  inherited: Readonly<Record<string, string | undefined>>,
  parent: string,
  gitlink: string,
  depth: number,
) =>
  Effect.gen(function* () {
    if (!(yield* populated(inherited, parent, gitlink))) return undefined
    const folder = inFolder(parent, gitlink)
    if (depth > MAX_GITLINK_DEPTH)
      return yield* stoppedReading(
        `Runbooks follows gitlinks at most ${MAX_GITLINK_DEPTH} deep, and ${namedWord(folder, NAMED_PATH_CHARS)} is deeper.`,
      )
    const config = yield* readConfig(inherited, folder)
    return { folder, config, gitlinks: yield* listGitlinks(inherited, folder) }
  })

/**
 * The repository's own config (local and worktree scopes) of each
 * populated gitlink of the work tree `cwd` is in, nested ones too: those
 * .gitmodules names (submodules) and those it doesn't alike. git runs
 * status, diff and add again inside each, and that git reads the gitlink's
 * own config, so the overrides must cover its keys too.
 *
 * The gitlinks come from the index (LIST_INDEX), and each git enters
 * (populated) has its config read and its own gitlinks followed, one level
 * at a time, GITLINK_CONCURRENCY at once, the entries in the index's order.
 * None outside a work tree, where git enters no gitlink. Fails as
 * readConfig does where the index can't be read in a work tree (or git
 * can't say whether `cwd` is in one), where a populated gitlink's config
 * or index can't be read, and past MAX_GITLINKS or MAX_GITLINK_DEPTH: a
 * level that would take the count past MAX_GITLINKS before any of it is
 * read.
 */
const readSubmoduleConfig = (
  inherited: Readonly<Record<string, string | undefined>>,
  cwd: string,
) =>
  Effect.gen(function* () {
    const top = yield* listGitlinks(inherited, cwd).pipe(
      Effect.catchTag("GitError", (error) =>
        insideWorkTree(inherited, cwd).pipe(
          Effect.mapError(() => error),
          Effect.flatMap((inside) => (inside ? Effect.fail(error) : Effect.succeed([]))),
        ),
      ),
    )
    const entries: ScopedConfigEntry[] = []
    let seen = 0
    // One level's gitlinks, each with the folder it is a path from.
    let level = top.map((gitlink) => ({ parent: cwd, gitlink }))
    for (let depth = 1; level.length > 0; depth += 1) {
      seen += level.length
      if (seen > MAX_GITLINKS) return yield* pastMaxGitlinks(cwd)
      const read = yield* Effect.forEach(
        level,
        ({ parent, gitlink }) => readGitlink(inherited, parent, gitlink, depth),
        { concurrency: GITLINK_CONCURRENCY },
      )
      const entered = read.filter((gitlink) => gitlink !== undefined)
      for (const { config } of entered)
        entries.push(...config.filter((entry) => REPO_SCOPES.has(entry.scope)))
      level = entered.flatMap(({ folder, gitlinks }) =>
        gitlinks.map((gitlink) => ({ parent: folder, gitlink })),
      )
    }
    return entries
  })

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
 * and of each populated gitlink's own config (readSubmoduleConfig). Every git Runbooks runs in
 * a repository (or in a directory a clone lands under) is spawned with it,
 * so none runs a command the repository's own config, or a submodule's,
 * names, or a hook either keeps. Command-scope config reaches the git that
 * runs inside a submodule, so one set of overrides covers them all. Fails as
 * readConfig does, since which commands they name is then unknown.
 */
export const gitSpawnEnvIn = (
  cwd: string,
  inherited: Readonly<Record<string, string | undefined>>,
): Effect.Effect<
  Record<string, string | undefined>,
  GitError | SpawnError,
  ProcessSpawner | FileSystem
> =>
  Effect.map(
    Effect.all([readConfig(inherited, cwd), readSubmoduleConfig(inherited, cwd)]),
    ([entries, submodules]) =>
      withGitConfig(
        gitSpawnEnv(inherited, userValue(entries, "core.sshcommand")),
        repoCommandOverrides([...entries, ...submodules], inherited.GIT_SSH),
      ),
  )
