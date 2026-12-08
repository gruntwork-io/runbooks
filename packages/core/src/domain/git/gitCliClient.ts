/**
 * GitClient over the git CLI: the one module that starts git. It runs git
 * through ProcessSpawner, reads the files git leaves through FileSystem, and
 * takes the environment git inherits from Environment, read as each call
 * runs. platform-node's GitCliClientLive gives it the Node ones.
 */
import * as path from "node:path"
import { type Cause, Effect, Layer, Option, Stream } from "effect"
import {
  CLONE_DEADLINE_MS,
  GIT_ANSWER_BOUNDS,
  GIT_FILE_BOUNDS,
  GIT_LISTING_BOUNDS,
  GIT_READ_DEADLINE_MS,
  GIT_WRITE_DEADLINE_MS,
  GitClient,
  PUSH_DEADLINE_MS,
  REF_LIST_DEADLINE_MS,
  type GitEnvironment,
  REF_LIST_MAX_CHARS,
  type RemoteAuth,
} from "../../services/GitClient.ts"
import type {
  GitClientShape,
  CloneOptions,
  PushOptions,
  DiffCount,
  DiffEntry,
  StatusEntry,
  GitInfo,
  CommitOptions,
} from "../../services/GitClient.ts"
import {
  characterCount,
  collectOutput,
  drainOutput,
  drainQuoted,
  type OutputBounds,
  ProcessSpawner,
  type ProcessSpawnerShape,
  quoteLines,
  type SpawnedProcess,
  stdoutWithin,
} from "../../services/ProcessSpawner.ts"
import { Environment, type EnvironmentShape } from "../../services/Environment.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { GitError, type OutputTooLarge, SpawnError } from "../../errors/index.ts"
import { sameHttpOrigin, stripUrlCredentials, withGitConfig, withGitHttpAuth } from "./url.ts"
import {
  CONFIG_READ_TIMEOUT_MS,
  GITLINK_CONCURRENCY,
  LIST_CONFIG,
  LIST_INDEX,
  MAX_GITLINK_DEPTH,
  MAX_GITLINKS,
  NAMED_PATH_CHARS,
  QUOTED_PATHS,
  REPO_SCOPES,
  type ScopedConfigEntry,
  gitSpawnEnv,
  gitlinksIn,
  parseConfigList,
  pastMaxGitlinks,
  repoCommandOverrides,
  stopped,
  stoppedReading,
  userValue,
} from "./env.ts"
import { namedWord } from "../exec/blockEnv.ts"
import { redactSecrets } from "../vcs/redact.ts"
import { type GitFailure, gitFailureOf } from "./failure.ts"
import { boundText, type CloneBound, passedBound, tooLongText, watchBounds } from "./cloneBounds.ts"

// ---------------------------------------------------------------------------
// The config and gitlinks a git's environment is built from (gitSpawnEnvIn),
// read with git. The pure half (what the reads mean, the bounds) is env.ts's.
// ---------------------------------------------------------------------------

/**
 * git with `args` in `cwd`, run with `env` and read by `read`. A
 * SpawnError when git can't start there, a GitError when `read` runs past
 * its deadline or past a bound. `command` names it in the error. git is
 * stopped as the scope `read` runs in closes.
 */
const withGit = <A>(
  env: Record<string, string | undefined>,
  args: ReadonlyArray<string>,
  command: string,
  cwd: string,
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
 * The exit code and output of git with `args` in `cwd`, as withGit runs it
 * with gitSpawnEnv: its stdout, within COLLECTED_OUTPUT_BOUNDS, and its
 * stderr as a failure quotes it (collectOutput). Fails as withGit does,
 * past CONFIG_READ_TIMEOUT_MS.
 */
const readGit = (
  inherited: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>,
  command: string,
  cwd: string,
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

/** What git prints for `args`, as readGit runs it, or a GitError when it exits non-zero. */
const gitStdout = (
  inherited: Readonly<Record<string, string | undefined>>,
  args: ReadonlyArray<string>,
  command: string,
  cwd: string,
) =>
  Effect.flatMap(readGit(inherited, args, command, cwd), ({ exitCode, stdout, stderr }) =>
    exitCode === 0
      ? Effect.succeed(stdout)
      : Effect.fail(new GitError({ command, stderr, exitCode })),
  )

/** Every config entry git reads in `cwd`, with its scope. Fails as gitStdout does. */
const readConfig = (inherited: Readonly<Record<string, string | undefined>>, cwd: string) =>
  Effect.map(gitStdout(inherited, LIST_CONFIG, "git config --list", cwd), parseConfigList)

/**
 * Whether `cwd` is in a work tree, as git finds it: false outside a
 * repository, or in a `.git` directory or a bare one. Fails when git can't
 * start there or doesn't answer within CONFIG_READ_TIMEOUT_MS.
 */
const insideWorkTree = (inherited: Readonly<Record<string, string | undefined>>, cwd: string) =>
  Effect.map(
    readGit(inherited, ["rev-parse", "--is-inside-work-tree"], "git rev-parse", cwd),
    ({ exitCode, stdout }) => exitCode === 0 && stdout.trim() === "true",
  )

/** `gitlink`, a path git lists with `/` between its parts, in `folder`. */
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
    const { exitCode } = yield* readGit(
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
 * unset or cannot be read.
 *
 * For a git that runs in a repository, gitSpawnEnvIn reads it. A caller with
 * no repository (ls-remote of a URL) passes this to gitSpawnEnv, with the
 * folder that git runs in (`emptyFolder`).
 */
export const resolveSshCommand = (
  inherited: Readonly<Record<string, string | undefined>>,
  cwd: string,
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

/** `env` as a GitEnvironment: only the owner builds one. */
const built = (env: Record<string, string | undefined>) => env as GitEnvironment

/** Whether git has no `add --sparse` (before 2.34). Each kind is named, so a new one fails the build here. */
const isSparseUnsupported = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "sparseUnsupported":
      return true
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "other":
      return false
  }
}

/** What the owner runs git with: the spawner, the file system, and the environment git inherits. */
interface Deps {
  readonly spawner: ProcessSpawnerShape
  readonly files: FileSystemShape
  readonly environment: EnvironmentShape
}

/**
 * The environment for a git run in `cwd`: gitSpawnEnvIn of the environment
 * git inherits, so it runs no command the repository's own config names.
 */
function repoEnv(deps: Deps, cwd: string) {
  return Effect.flatMap(deps.environment.getAll(), (inherited) =>
    gitSpawnEnvIn(cwd, inherited).pipe(
      Effect.provideService(ProcessSpawner, deps.spawner),
      Effect.provideService(FileSystem, deps.files),
    ),
  )
}

/**
 * `inherited`, the environment a git inherits, for a git that runs in
 * `folder`, an empty folder of Runbooks' own made in the temporary folder:
 * with git told not to look for a repository above it.
 *
 * git looks for a repository in the folder it runs in, then in each folder
 * above it, so a temporary folder in a checkout (TMPDIR set to a folder in
 * one, or to a checkout's own folder) puts that checkout's config in reach:
 * its credential helper runs, its `url.<base>.insteadOf` rewrites a remote's
 * URL, and its `http.extraHeader` comes back as the user's value.
 * GIT_CEILING_DIRECTORIES names folders git does not go up into: the
 * folder's parent is one, so git stops there, before it reads it. It
 * replaces the app's own value, which git's stop at the parent leaves
 * nothing to add to. gitSpawnEnv keeps it. git splits the value at `:` and
 * has no escape for it, so a parent whose path holds one is not bound.
 *
 * Only for a git that runs in no repository. A git that runs in a checkout,
 * or in a folder inside one, must find its repository above its folder.
 */
const withNoRepositoryAbove = (
  inherited: Readonly<Record<string, string | undefined>>,
  folder: string,
): Record<string, string | undefined> => ({
  ...inherited,
  GIT_CEILING_DIRECTORIES: path.dirname(folder),
})

/**
 * An empty folder of Runbooks' own, made in the scope it runs in and removed
 * as the scope closes, and the environment git inherits there: where a git
 * that runs in no repository of Runbooks' runs (the ls-remote of a URL, a
 * read of the user's config). In the process's own folder, which is the
 * shell's when `runbooks open` is run in a checkout, git would read that
 * checkout's config, and run the credential helper it names. So would a
 * repository the process's environment names (GIT_DIR, which git sets for a
 * hook): gitSpawnEnv leaves those out. So would one the temporary folder is
 * in, which git finds looking up from the empty folder: the environment
 * stops it there (withNoRepositoryAbove). Fails with a SpawnError when the
 * folder can't be made, since git can't start without one.
 */
const emptyFolder = (deps: Deps) =>
  Effect.gen(function* () {
    const folder = yield* Effect.acquireRelease(
      Effect.mapError(
        deps.files.mkdtemp("runbooks-git-"),
        (cause) => new SpawnError({ command: "git", cause }),
      ),
      (made) => Effect.ignore(deps.files.rm(made, { recursive: true, force: true })),
    )
    return { folder, inherited: withNoRepositoryAbove(yield* deps.environment.getAll(), folder) }
  })

/** What runGit holds a git to. */
interface GitLimits {
  /** How long git may run, or undefined where the caller's own deadline holds. */
  readonly deadlineMs: number | undefined
  /**
   * How much of its stdout is held, as an answer. Undefined where none of it
   * is one: only a failure quotes it (drainQuoted), so no amount of it fails
   * the call.
   */
  readonly stdout: OutputBounds | undefined
}

/** A git that answers a question about the repository: refs, config, a remote's URL. */
const READING: GitLimits = { deadlineMs: GIT_READ_DEADLINE_MS, stdout: GIT_ANSWER_BOUNDS }

/** A git that lists the repository's files or changes. */
const LISTING: GitLimits = { deadlineMs: GIT_READ_DEADLINE_MS, stdout: GIT_LISTING_BOUNDS }

/** A git that gives one file's committed text. */
const SHOWING: GitLimits = { deadlineMs: GIT_READ_DEADLINE_MS, stdout: GIT_FILE_BOUNDS }

/**
 * A git that writes the index or objects. Nothing reads what it prints, and a
 * commit prints its summary, which names each file it adds, after it moves
 * the branch: a bound there would fail a call whose commit exists.
 */
const WRITING: GitLimits = { deadlineMs: GIT_WRITE_DEADLINE_MS, stdout: undefined }

/**
 * A git that talks to a remote, in a call that has its own deadline
 * (CLONE_DEADLINE_MS, PUSH_DEADLINE_MS), which the remote's slowness may
 * take.
 */
const REMOTE: GitLimits = { deadlineMs: undefined, stdout: GIT_ANSWER_BOUNDS }

/** The git command in `args`, as a failure names it, with its options and `-c key=value` pairs left out. */
const subcommandOf = (args: ReadonlyArray<string>): string =>
  args.find((arg, at) => !arg.startsWith("-") && args[at - 1] !== "-c") ?? "git"

/** A duration as a failure says it: seconds under 2 minutes, minutes after. */
const durationText = (ms: number): string =>
  ms < 120_000 ? `${ms / 1_000} seconds` : `${ms / 60_000} minutes`

/**
 * Run a git command, collect all output, and return stdout lines.
 * Fails with GitError if the exit code is non-zero, and with a GitError
 * Runbooks stopped (`stoppedByRunbooks`), git killed, if it runs past
 * `limits.deadlineMs`, and with OutputTooLarge, git killed, if it prints past
 * `limits.stdout` (none where that is undefined): a caller that takes that
 * for an answer of its own uses this, and the rest use runGit.
 *
 * `env` overrides the spawn environment; defaults to `repoEnv(deps, cwd)`.
 * Callers that need extra variables (e.g. a fallback committer identity, a
 * token) build on top of repoEnv, so PATH/HOME/SSH_AUTH_SOCK, the no-prompt
 * guards and the repository-config guards survive.
 */
function gitOutput(
  deps: Deps,
  args: string[],
  cwd: string,
  stdin?: string,
  env?: Record<string, string | undefined>,
  limits: GitLimits = READING,
) {
  const run = Effect.gen(function* () {
    const proc = yield* deps.spawner.spawn("git", args, {
      cwd,
      stdin,
      env: env ?? (yield* repoEnv(deps, cwd)),
    })
    // stderr as a failure quotes it: a remote's `remote:` lines reach it,
    // as many as the remote sends.
    const { stdout, stderr } = yield* limits.stdout === undefined
      ? drainQuoted(proc.output)
      : drainOutput(stdoutWithin(proc.output, limits.stdout))
    const code = yield* proc.exitCode

    if (code !== 0) {
      // Some git failures report only on stdout, notably `git commit` printing
      // "nothing to commit, working tree clean" and exiting 1. Fall back to
      // stdout so the real reason surfaces instead of a bare "exit 1".
      return yield* new GitError({
        command: `git ${args.join(" ")}`,
        stderr:
          stderr.join("\n") ||
          (limits.stdout === undefined ? stdout : quoteLines(stdout)).join("\n"),
        exitCode: code,
      })
    }

    return stdout
  }).pipe(
    // Ending the scope stops git.
    Effect.scoped,
  )
  const { deadlineMs } = limits
  return deadlineMs === undefined
    ? run
    : run.pipe(
        Effect.timeoutOrElse({
          duration: deadlineMs,
          orElse: () =>
            Effect.fail(
              stopped(
                `git ${args.join(" ")}`,
                `Runbooks stopped git ${subcommandOf(args)}: it was still running after ${durationText(deadlineMs)}`,
              ),
            ),
        }),
      )
}

/**
 * gitOutput, with a git that prints past `limits.stdout` failing as a git
 * Runbooks stopped (`stoppedByRunbooks`), naming the bound.
 */
function runGit(
  deps: Deps,
  args: string[],
  cwd: string,
  stdin?: string,
  env?: Record<string, string | undefined>,
  limits: GitLimits = READING,
) {
  return gitOutput(deps, args, cwd, stdin, env, limits).pipe(
    Effect.catchTag("OutputTooLarge", (error) =>
      Effect.fail(
        stopped(
          `git ${args.join(" ")}`,
          `Runbooks stopped git ${subcommandOf(args)}: ${error.message}.`,
        ),
      ),
    ),
  )
}

/**
 * Whether the repo can resolve a committer identity from git config in *any*
 * scope (local, global, or system). `git config <key>` exits non-zero when the
 * key is unset, which `runGit` surfaces as a GitError, caught here as "not
 * configured". Used to decide whether a fallback author identity is needed.
 */
function hasConfiguredIdentity(deps: Deps, repoPath: string) {
  return Effect.gen(function* () {
    const isSet = (key: string) =>
      runGit(deps, ["config", key], repoPath).pipe(
        Effect.map((lines) => lines.join("").trim().length > 0),
        Effect.catch(() => Effect.succeed(false)),
      )
    return (yield* isSet("user.name")) && (yield* isSet("user.email"))
  })
}

/**
 * Split the output of a `-z` git command into its NUL-terminated fields. With
 * -z git prints paths verbatim instead of C-quoting spaces and non-ASCII. runGit
 * hands back readline lines, so a field that contains a newline arrives split;
 * joining on "\n" restores it before splitting on NUL. readline also ends a
 * line at a lone "\r" or at "\r\n", so a CR inside a path comes back as "\n"
 * (a limit of the line-based runGit; such paths won't match on disk).
 */
function nulFields(lines: string[]): string[] {
  return lines
    .join("\n")
    .split("\0")
    .filter((f) => f.length > 0)
}

/**
 * Whether `error` is git's own answer "no", exit 1, to a query such as
 * `rev-parse --verify --quiet`. The error Runbooks makes when it stops a git
 * at its deadline carries exit 1 too, and is no answer.
 */
const saidNo = (error: GitError): boolean =>
  error.exitCode === 1 && error.stoppedByRunbooks !== true

/**
 * Resolve HEAD to a commit SHA, or undefined on an unborn branch (a repo with
 * no commits yet). `--verify --quiet` exits 1 only when HEAD resolves to
 * nothing; any other failure (not a repo, dubious ownership, spawn error, a
 * git Runbooks stopped) propagates.
 */
function resolveHead(deps: Deps, repoPath: string) {
  return runGit(deps, ["rev-parse", "--verify", "--quiet", "HEAD"], repoPath).pipe(
    // HEAD resolves to nothing, so no line names a commit.
    Effect.catchTag("GitError", (e) => (saidNo(e) ? Effect.succeed<string[]>([]) : Effect.fail(e))),
    Effect.map((lines): string | undefined => lines[0]?.trim() || undefined),
  )
}

/**
 * The branch HEAD names, and HEAD's commit. The branch is `HEAD` when HEAD is
 * detached, as `rev-parse --abbrev-ref` says. On an unborn branch (a
 * repository with no commit yet) the commit is undefined, and git can't
 * abbreviate HEAD, so the branch comes from `symbolic-ref`. Every read of the
 * branch goes through here.
 */
function readHead(deps: Deps, repoPath: string) {
  return Effect.gen(function* () {
    const commit = yield* resolveHead(deps, repoPath)
    const lines = yield* runGit(
      deps,
      commit === undefined
        ? ["symbolic-ref", "--short", "HEAD"]
        : ["rev-parse", "--abbrev-ref", "HEAD"],
      repoPath,
    )
    return { branch: lines[0] ?? "", commit }
  })
}

/** Max concurrent `git show` reads per diff, so a big change set can't fork hundreds of gits. */
const SHOW_CONCURRENCY = 8

/**
 * The most characters of paths one `git diff` names, separators counted:
 * Windows caps a command line at 32,767 characters, and the rest of it is
 * git's own options. More paths than that go in more than one diff.
 */
export const DIFF_PATHS_CHARS = 16_384

/** `paths` in runs that each name at most DIFF_PATHS_CHARS, a path longer than that in a run alone. */
export function pathRuns(paths: ReadonlyArray<string>): string[][] {
  const runs: string[][] = []
  let chars = DIFF_PATHS_CHARS
  for (const at of paths) {
    if (chars + at.length + 1 > DIFF_PATHS_CHARS) {
      runs.push([])
      chars = 0
    }
    runs.at(-1)!.push(at)
    chars += at.length + 1
  }
  return runs
}

/**
 * git reads each pathspec as the path it names, whatever the user's own
 * environment sets: no glob, no magic such as `:(glob)`, no case folding.
 * git refuses the literal setting alongside any other, so each is set off.
 */
const LITERAL_PATHSPECS = {
  GIT_LITERAL_PATHSPECS: "1",
  GIT_GLOB_PATHSPECS: "0",
  GIT_NOGLOB_PATHSPECS: "0",
  GIT_ICASE_PATHSPECS: "0",
} as const

/**
 * What keeps a git that reads the changes from writing the index: `git
 * diff` refreshes the index entry of a file whose time changed, and writes
 * the index back under index.lock, unless `diff.autoRefreshIndex` is off.
 * A person's own git, started while that lock is held, fails with "Unable
 * to create index.lock", and the changes are read every few seconds. (`git
 * status` takes `--no-optional-locks` for the same, which `diff` ignores.)
 * Off, a file whose time changed with nothing else is still no change: git
 * compares what it holds, and counts only lines.
 */
const NO_INDEX_REFRESH = [["diff.autoRefreshIndex", "false"]] as const

/**
 * What `git diff` says of the worktree against HEAD, for every path or for
 * `paths`: each changed path's counts as git wrote them (`addStr` and
 * `delStr`, `-` for a binary file), the paths added relative to HEAD, and
 * HEAD and the repository's environment it read them with, for a git that
 * goes on to read each file's committed text.
 */
function diffStats(deps: Deps, repoPath: string, paths?: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    // Diff the worktree against HEAD, the same base originalContent comes
    // from, so staged changes get real counts too (plain `git diff` is
    // worktree vs index and reports nothing for them). HEAD is resolved
    // once so the counts and every `git show` after it read the same commit
    // even if a commit lands mid-poll. An unborn branch has no HEAD to
    // compare against, so fall back to worktree vs index.
    const head = yield* resolveHead(deps, repoPath)

    // One diff for every path, or for the paths asked for, a diff for each
    // run of them (`pathRuns`), each path literal. -z keeps paths
    // verbatim; --no-renames keeps one path per record, matching `status`. --raw adds each path's
    // status letter, so paths added relative to HEAD skip the `git show`
    // after it instead of spawning one that is certain to fail.
    // --no-ext-diff and --no-textconv: no external diff, diff driver or
    // textconv the checkout's config names runs. --raw --numstat runs
    // none of them today; the flags keep it so if the format changes.
    const diffArgs = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--raw",
      "--numstat",
      "-z",
      "--no-renames",
    ]
    if (head) diffArgs.push(head)
    diffArgs.push("--")
    // The repository's environment, read once (`repoEnv` runs git to read
    // its config) for the diff and every `git show` after it.
    const env = yield* repoEnv(deps, repoPath)
    const diffEnv = withGitConfig(
      paths === undefined ? env : { ...env, ...LITERAL_PATHSPECS },
      NO_INDEX_REFRESH,
    )
    const outputs = yield* Effect.forEach(paths === undefined ? [[]] : pathRuns(paths), (run) =>
      runGit(deps, [...diffArgs, ...run], repoPath, undefined, diffEnv, LISTING),
    )
    const fields = outputs.flatMap(nulFields)
    const asked = paths === undefined ? undefined : new Set(paths)

    const addedPaths = new Set<string>()
    const stats: { addStr: string; delStr: string; diffPath: string }[] = []
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!
      // Raw records come first, as two fields:
      // `:<omode> <nmode> <osha> <nsha> <X>` then `<path>`. A numstat
      // record never starts with ':', so the two can't be confused.
      const raw = /^:[0-7]+ [0-7]+ \S+ \S+ ([A-Z])\d*$/.exec(field)
      if (raw) {
        const rawPath = fields[++i]
        if (raw[1] === "A" && rawPath !== undefined) addedPaths.add(rawPath)
        continue
      }
      // Then numstat records: `<added>\t<deleted>\t<path>`; the path may
      // itself contain tabs.
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(field)
      if (!match) continue
      // All three capture groups are required.
      const [, addStr, delStr, diffPath] = match
      // A literal path names a folder's files too: only those asked for.
      if (asked !== undefined && !asked.has(diffPath!)) continue
      stats.push({ addStr: addStr!, delStr: delStr!, diffPath: diffPath! })
    }

    return { head, env, stats, addedPaths }
  })
}

/**
 * Whether the checkout is a sparse checkout (`git sparse-checkout init` sets
 * core.sparseCheckout). An unset key, or a failure to read it, counts as not.
 */
function isSparseCheckout(deps: Deps, repoPath: string) {
  return runGit(deps, ["config", "--bool", "--get", "core.sparseCheckout"], repoPath).pipe(
    Effect.map((lines) => lines.join("").trim() === "true"),
    Effect.catch(() => Effect.succeed(false)),
  )
}

/**
 * What is at `relative` in `repoRoot` itself, its last link not followed:
 * a folder, another entry, or nothing. A path the OS won't read (a folder
 * on the way this user may not search) is neither there nor missing, so
 * stageAll fails there, before it stages a guess.
 */
const entryAt = (files: FileSystemShape, repoRoot: string, relative: string) => {
  const at = path.join(repoRoot, relative)
  return files.isSymbolicLink(at).pipe(
    Effect.flatMap((link) =>
      link
        ? Effect.succeed("other" as const)
        : Effect.map(files.stat(at), (stat) =>
            stat.isDirectory ? ("folder" as const) : ("other" as const),
          ),
    ),
    Effect.catchTag("FileNotFoundError", () => Effect.succeed("none" as const)),
    Effect.mapError(() =>
      stopped(
        "git add",
        `Runbooks stopped staging: it can't read whether ${namedWord(relative, NAMED_PATH_CHARS)}, outside the sparse checkout, is there in ${namedWord(repoRoot, NAMED_PATH_CHARS)}, and either guess commits the wrong thing. Make the folders on its way readable to you, then try again.`,
      ),
    ),
  )
}

/**
 * The repo-relative paths, of those given, that are on disk under `repoRoot`.
 * A directory found missing is remembered, so the many entries outside a
 * sparse checkout cost one look per missing directory, not one per file. A
 * path through a symlinked directory counts as missing, as it does for git;
 * one the OS won't read fails it (entryAt).
 */
const pathsOnDisk = (files: FileSystemShape, repoRoot: string, paths: readonly string[]) =>
  Effect.gen(function* () {
    const dirs = new Map<string, boolean>([[".", true]])
    const isDir = (dir: string): Effect.Effect<boolean, GitError> =>
      Effect.gen(function* () {
        const known = dirs.get(dir)
        if (known !== undefined) return known
        const found =
          (yield* isDir(path.posix.dirname(dir))) &&
          (yield* entryAt(files, repoRoot, dir)) === "folder"
        dirs.set(dir, found)
        return found
      })
    const present: string[] = []
    for (const p of paths) {
      if ((yield* isDir(path.posix.dirname(p))) && (yield* entryAt(files, repoRoot, p)) !== "none")
        present.push(p)
    }
    return present
  })

/**
 * In a sparse checkout, clear the skip-worktree bit of every index entry whose
 * file is on disk, as git 2.36 and later do each time they read the index.
 * git 2.34 and 2.35 keep the bit on a file a block wrote outside the cone, and
 * `add` passes over such entries, `--sparse` or not, so the edit would be left
 * out of the commit without a word. A file that is not on disk keeps its bit,
 * so it is never staged as a deletion.
 */
function clearSkipWorktreeOfPresentFiles(deps: Deps, repoPath: string) {
  return Effect.gen(function* () {
    // `-t` tags skip-worktree entries "S "; `-z` ends each entry with NUL and
    // leaves paths unquoted. The spawner splits output at line breaks, so the
    // lines are joined back with "\n". (A path with a carriage return comes
    // back altered, is not found on disk, and keeps its bit.)
    const listed = (yield* runGit(
      deps,
      ["ls-files", "-t", "-z"],
      repoPath,
      undefined,
      undefined,
      LISTING,
    )).join("\n")
    const skipped = listed
      .split("\0")
      .filter((entry) => entry.startsWith("S "))
      .map((entry) => entry.slice(2))
    if (skipped.length === 0) return
    const present = yield* pathsOnDisk(deps.files, repoPath, skipped)
    if (present.length === 0) return
    yield* runGit(
      deps,
      ["update-index", "--no-skip-worktree", "-z", "--stdin"],
      repoPath,
      present.map((p) => `${p}\0`).join(""),
      undefined,
      WRITING,
    )
  })
}

/**
 * How long checkIgnored waits on `git check-ignore` before it stops it and
 * fails: 5 seconds. The repository panel waits on it to show a folder of at
 * most LIMITS.maxRepositoryEntries (1,000) entries, which git checks in
 * about 30 ms in this checkout. A git that reads a FIFO a checkout's
 * `core.excludesFile` names never ends; past this the panel shows the
 * folder with no entry marked ignored.
 */
export const CHECK_IGNORE_DEADLINE_MS = 5_000

/** The failure of a cloneSimple that Runbooks stopped, saying why. */
const stoppedClone = (why: string) =>
  new GitError({
    command: "git clone",
    stderr: `Runbooks stopped the clone: ${why}`,
    exitCode: 1,
    stoppedByRunbooks: true,
  })

/** The failure of a cloneSimple into `dest` whose folder holds more than `bound` allows. */
const overBound = (bound: CloneBound, dest: string) =>
  stoppedClone(
    bound.kind === "tooLong"
      ? `it holds ${tooLongText(bound.path, dest)}, a path longer than this system opens, so Runbooks can't measure what is under it`
      : `it holds more than ${boundText(bound.kind)}`,
  )

/** Fails, as overBound, when `dest` holds more than CLONE_MAX_BYTES or CLONE_MAX_FILES. */
const refuseOverSize = (deps: Deps, dest: string): Effect.Effect<void, GitError> =>
  passedBound(dest).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (bound) => Effect.fail(overBound(bound, dest)),
      }),
    ),
    Effect.provideService(FileSystem, deps.files),
  )

/** Measures `dest` each CLONE_SIZE_POLL_MS, and fails at the first measure over a bound. */
const watchSize = (deps: Deps, dest: string): Effect.Effect<never, GitError> =>
  watchBounds(dest).pipe(
    Effect.flatMap((bound) => Effect.fail(overBound(bound, dest))),
    Effect.provideService(FileSystem, deps.files),
  )

/** The failure of a listRemoteRefs Runbooks stopped, saying why. */
const stoppedListing = (why: string) =>
  new GitError({ command: "git ls-remote", stderr: why, exitCode: 1, stoppedByRunbooks: true })

/** A full or abbreviated commit id (SHA-1 or SHA-256). */
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i

function makeGitClient(deps: Deps): GitClientShape {
  return {
    cloneSimple: (url: string, dest: string, options?: CloneOptions) =>
      Effect.gen(function* () {
        // The token rides in the environment, never in the URL, so the clone's
        // origin (and its .git/config) stays credential-free. Every command
        // below gets the same auth, since a commit may be fetched by id.
        // No repo exists yet, so its environment is read from dest's parent;
        // the follow-up commands reuse it for the same reason they reuse the
        // auth.
        const sshEnv = yield* repoEnv(
          deps,
          path.dirname(path.resolve(options?.repoPath ?? "", dest)),
        )
        const env = withGitHttpAuth(sshEnv, url, options?.token, options?.username)
        const ref = options?.ref
        // `git clone --branch` takes only a branch or tag name, so a commit
        // is checked out once the clone is down.
        const commit = ref !== undefined && COMMIT_SHA.test(ref) ? ref : undefined

        const cloneArgs = ["clone", "--progress"]
        if (commit) cloneArgs.push("--no-checkout")
        if (ref && !commit) cloneArgs.push("--branch", ref)
        // `--` so a URL starting with `-` can never read as an option.
        cloneArgs.push("--", url, dest)
        yield* runGit(deps, cloneArgs, options?.repoPath ?? ".", undefined, env, REMOTE)

        let rev = "HEAD"
        if (commit) {
          const fetched = yield* runGit(
            deps,
            ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
            dest,
            undefined,
            env,
          ).pipe(
            Effect.as(true),
            Effect.catchTag("GitError", () => Effect.succeed(false)),
          )
          if (fetched) {
            rev = commit
          } else {
            // Not reachable from anything the clone fetched (e.g. a pull
            // request head): ask for it by id.
            yield* runGit(deps, ["fetch", "origin", commit], dest, undefined, env, REMOTE)
            rev = "FETCH_HEAD"
          }
        }

        if (commit) {
          yield* runGit(deps, ["checkout", "--detach", rev], dest, undefined, env, REMOTE)
        }
        // A clone that ends between two measures is measured once more.
        yield* refuseOverSize(deps, dest)
      }).pipe(
        // Whichever ends first: the clone, or a measure over the bound.
        Effect.raceFirst(watchSize(deps, dest)),
        Effect.timeoutOrElse({
          duration: CLONE_DEADLINE_MS,
          orElse: () =>
            Effect.fail(
              stoppedClone(`it was still running after ${CLONE_DEADLINE_MS / 60_000} minutes`),
            ),
        }),
      ),

    environment: (inherited, options = {}) =>
      Effect.gen(function* () {
        const sshCommand =
          options.sshCommandFrom === undefined
            ? undefined
            : yield* resolveSshCommand(inherited, options.sshCommandFrom).pipe(
                Effect.provideService(ProcessSpawner, deps.spawner),
              )
        const env = gitSpawnEnv(inherited, sshCommand)
        const { auth } = options
        return built(
          auth === undefined ? env : withGitHttpAuth(env, auth.url, auth.token, auth.username),
        )
      }),

    environmentIn: (checkout, inherited) =>
      gitSpawnEnvIn(checkout, inherited).pipe(
        Effect.provideService(ProcessSpawner, deps.spawner),
        Effect.provideService(FileSystem, deps.files),
        Effect.map(built),
      ),

    start: (args, env) => deps.spawner.spawn("git", [...args], { env }),

    configValue: (key: string) =>
      Effect.gen(function* () {
        // In no repository of Runbooks': config as git reads it for the
        // user, in a folder no checkout's config comes with.
        const { folder, inherited } = yield* emptyFolder(deps)
        const { exitCode, stdout, stderr } = yield* readGit(
          inherited,
          ["config", "--get", key],
          "git config --get",
          folder,
        )
        // `git config --get` exits 1 for a key that isn't set.
        if (exitCode === 1) return undefined
        if (exitCode !== 0)
          return yield* new GitError({ command: "git config --get", stderr, exitCode })
        return stdout
      }).pipe(Effect.scoped, Effect.provideService(ProcessSpawner, deps.spawner)),

    listRemoteRefs: (url: string, auth?: RemoteAuth) =>
      Effect.gen(function* () {
        // No repository: git runs in a folder of its own, so no checkout's
        // config comes with it. The user's core.sshCommand as git reads it
        // there, and ssh kept non-interactive, so an unknown ssh host fails
        // fast instead of waiting on its host-key prompt.
        const { folder, inherited } = yield* emptyFolder(deps)
        const sshCommand = yield* resolveSshCommand(inherited, folder).pipe(
          Effect.provideService(ProcessSpawner, deps.spawner),
        )
        const env = withGitHttpAuth(
          gitSpawnEnv(inherited, sshCommand),
          url,
          auth?.token,
          auth?.username,
        )
        const { code, stdout, stderr } = yield* Effect.scoped(
          Effect.gen(function* () {
            // Branches and tags only: a URL's ref is one of them, and the
            // remote leaves out the rest (pull request heads, review refs).
            // `--` so a URL starting with `-` can never read as an option.
            const proc = yield* deps.spawner.spawn(
              "git",
              ["ls-remote", "--refs", "--heads", "--tags", "--", url],
              { cwd: folder, env },
            )
            let listed = 0
            const bounded = Stream.mapEffect(proc.output, (piece) => {
              if (piece.source === "stdout") listed += characterCount(piece.line)
              return listed > REF_LIST_MAX_CHARS
                ? Effect.fail(
                    stoppedListing(
                      `the remote lists more than ${REF_LIST_MAX_CHARS} characters of branches and tags, more than Runbooks reads`,
                    ),
                  )
                : Effect.succeed(piece)
            })
            const drained = yield* drainOutput(bounded)
            return { ...drained, code: yield* proc.exitCode }
          }),
        )
        if (code !== 0)
          return yield* new GitError({
            command: "git ls-remote",
            stderr: redactSecrets(stderr.join("\n")),
            exitCode: code,
          })
        // `<id>\t<refname>`, a line each.
        return stdout.flatMap((line) => {
          const refField = line.split("\t")[1]?.trim()
          return refField === undefined || refField === ""
            ? []
            : [refField.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "")]
        })
      }).pipe(
        // The ssh command's read too, as push's deadline covers its config's. Ending
        // the run stops git, then removes its folder.
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: REF_LIST_DEADLINE_MS,
          orElse: () =>
            Effect.fail(
              stoppedListing(
                `the remote did not list its branches and tags within ${REF_LIST_DEADLINE_MS / 1000} seconds`,
              ),
            ),
        }),
      ),

    push: (repoPath: string, remote: string, branch: string, options?: PushOptions) =>
      Effect.gen(function* () {
        // A push that reaches only a remote off this machine, and that
        // repository alone:
        //  - protocol.file.allow=never refuses a remote on this machine: a
        //    path or a `file://` URL, which the repository's config can name
        //    (url, pushurl, pushInsteadOf). git runs that repository's
        //    receive-pack and receive hooks here, and clears command-scope
        //    config for them, so no override reaches them.
        //  - --recurse-submodules=no: the repository's push.recurseSubmodules
        //    (or submodule.recurse) would push its submodules first, each to
        //    the remote its own config names.
        //  - git's own receive-pack: a remote's `receivepack` in the
        //    repository's config is the command an ssh remote runs, and
        //    command-scope config can't replace it (git keeps the first value
        //    it reads).
        const args = [
          "-c",
          "protocol.file.allow=never",
          "push",
          "--recurse-submodules=no",
          "--receive-pack=git-receive-pack",
        ]
        if (options?.setUpstream) {
          args.push("-u")
        }
        // `--` keeps a branch that looks like an option (e.g.
        // `--receive-pack=<command>`, which git would run) a refspec.
        args.push("--", remote, branch)
        const env = yield* repoEnv(deps, repoPath)

        // Authenticate this one push through the environment rather than by
        // rewriting the remote URL, so the token never lands in .git/config and
        // an SSH remote keeps its own user and port. The token goes to the
        // origin its caller chose it for (`PushAuth.url`), never to one the
        // config rewrote its URL to: `--push --all` lists every URL the push
        // goes to, insteadOf, pushInsteadOf and pushurl applied, and each must
        // be on that origin. Else the push sends no token, and authenticates
        // the way git would on its own.
        const auth = options?.auth
        if (auth !== undefined && auth.token !== "") {
          const pushUrls = (yield* runGit(
            deps,
            ["remote", "get-url", "--push", "--all", remote],
            repoPath,
          )).filter((url) => url !== "")
          if (pushUrls.length > 0 && pushUrls.every((url) => sameHttpOrigin(url, auth.url))) {
            const authEnv = withGitHttpAuth(env, auth.url, auth.token, auth.username)
            yield* runGit(deps, args, repoPath, undefined, authEnv, REMOTE)
            return
          }
        }

        yield* runGit(deps, args, repoPath, undefined, env, REMOTE)
      }).pipe(
        // Ending the push stops git and its process group, its ssh with it.
        Effect.timeoutOrElse({
          duration: PUSH_DEADLINE_MS,
          orElse: () =>
            Effect.fail(
              new GitError({
                command: "git push",
                stderr: `Runbooks stopped the push: it was still running after ${PUSH_DEADLINE_MS / 60_000} minutes`,
                exitCode: 1,
                stoppedByRunbooks: true,
              }),
            ),
        }),
      ),

    deleteBranch: (repoPath: string, branch: string) =>
      Effect.asVoid(runGit(deps, ["branch", "-d", "--", branch], repoPath)),

    getCurrentBranch: (repoPath: string) =>
      Effect.map(readHead(deps, repoPath), ({ branch }) => branch),

    hasLocalBranch: (repoPath: string, branch: string) =>
      runGit(deps, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoPath).pipe(
        Effect.as(true),
        // git said no: no such branch. Anything else is a repository git couldn't read.
        Effect.catchTag("GitError", (e) => (saidNo(e) ? Effect.succeed(false) : Effect.fail(e))),
      ),

    getRepoRoot: (repoPath: string) =>
      Effect.gen(function* () {
        // `--show-toplevel` resolves the repo root from anywhere inside the
        // work tree, so a user who picks a subdirectory of their checkout
        // still ends up registering the repo itself.
        const lines = yield* runGit(deps, ["rev-parse", "--show-toplevel"], repoPath)
        return lines[0]?.trim() ?? ""
      }),

    getRemoteUrl: (repoPath: string) =>
      Effect.gen(function* () {
        const lines = yield* runGit(deps, ["remote", "get-url", "origin"], repoPath)
        return stripUrlCredentials(lines[0] ?? "")
      }),

    getInfo: (repoPath: string) =>
      Effect.gen(function* () {
        const head = yield* readHead(deps, repoPath)
        const commitSha = head.commit
        let branch = head.branch

        // Determine ref type. A named branch is a branch even when its tip is
        // tagged. Checking out a tag always detaches HEAD (abbrev-ref prints
        // "HEAD"), so only then ask whether HEAD sits exactly on a tag, and
        // report the tag name as the ref.
        let refType: GitInfo["refType"] = "branch"
        if (branch === "HEAD") {
          const tagResult = yield* runGit(
            deps,
            ["describe", "--tags", "--exact-match", "HEAD"],
            repoPath,
          ).pipe(Effect.catch(() => Effect.succeed([] as string[])))
          const tag = tagResult[0]?.trim()
          if (tag) {
            branch = tag
            refType = "tag"
          } else {
            refType = "detached"
          }
        }

        // Get remote URL, minus any token a checkout carries in it: this is
        // returned to the renderer (git:local-repo, workspace:tree).
        const remoteUrl = yield* runGit(deps, ["remote", "get-url", "origin"], repoPath).pipe(
          Effect.map((lines) => lines[0] && stripUrlCredentials(lines[0])),
          Effect.orElseSucceed(() => undefined),
        )

        return { branch, refType, remoteUrl, commitSha } satisfies GitInfo
      }),

    diff: (repoPath: string, paths?: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const { head, env, stats, addedPaths } = yield* diffStats(deps, repoPath, paths)

        return yield* Effect.forEach(
          stats,
          ({ addStr, delStr, diffPath }) =>
            Effect.gen(function* () {
              const isBinary = addStr === "-" && delStr === "-"

              // Original (HEAD) content. The Changed Files view needs this to
              // render deleted files at all and to compute the before/after diff
              // for modified files. A path added relative to HEAD (a staged new
              // file, the new side of a staged rename) has none, so it isn't
              // read. Should `git show` still fail, treat that as "no original"
              // rather than an error so the rest of the diff still renders,
              // and a text past GIT_FILE_BOUNDS as too large to hold.
              // --no-textconv: the blob as committed, never through a textconv
              // the checkout's config names.
              const committed =
                isBinary || !head || addedPaths.has(diffPath)
                  ? undefined
                  : yield* gitOutput(
                      deps,
                      ["show", "--no-textconv", `${head}:${diffPath}`],
                      repoPath,
                      undefined,
                      env,
                      SHOWING,
                    ).pipe(
                      Effect.map((lines) => ({ text: lines.join("\n") }) as const),
                      Effect.catchTag("OutputTooLarge", () =>
                        Effect.succeed({ tooLarge: true } as const),
                      ),
                      Effect.orElseSucceed(() => undefined),
                    )

              return {
                path: diffPath,
                changeType: "modified",
                additions: isBinary ? 0 : parseInt(addStr, 10),
                deletions: isBinary ? 0 : parseInt(delStr, 10),
                originalContent:
                  committed !== undefined && "text" in committed ? committed.text : undefined,
                ...(committed !== undefined && "tooLarge" in committed
                  ? { originalTooLarge: true as const }
                  : {}),
                isBinary,
              } satisfies DiffEntry
            }),
          { concurrency: SHOW_CONCURRENCY },
        )
      }),

    diffCounts: (repoPath: string, paths: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const { stats } = yield* diffStats(deps, repoPath, paths)
        return stats.map(({ addStr, delStr, diffPath }): DiffCount => {
          const isBinary = addStr === "-" && delStr === "-"
          return {
            path: diffPath,
            additions: isBinary ? 0 : parseInt(addStr, 10),
            deletions: isBinary ? 0 : parseInt(delStr, 10),
            isBinary,
          }
        })
      }),

    status: (repoPath: string) =>
      Effect.gen(function* () {
        // -z prints paths verbatim; without it git C-quotes any path with a
        // space or non-ASCII character (`"my file.txt"`).
        const lines = yield* runGit(
          deps,
          ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
          repoPath,
          undefined,
          undefined,
          LISTING,
        )
        const fields = nulFields(lines)
        const entries: StatusEntry[] = []
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i]!
          const xy = field.slice(0, 2)
          const entry: StatusEntry = { path: field.slice(3), status: xy.trim() }
          // A rename/copy record is followed by a second field holding the
          // path it came from: new path first, then the old one.
          if (xy.includes("R") || xy.includes("C")) {
            entries.push({ ...entry, origPath: fields[++i] })
          } else {
            entries.push(entry)
          }
        }
        return entries
      }),

    hasCommits: (repoPath: string) =>
      // Errors propagate (see resolveHead), so callers' best-effort fallbacks apply.
      resolveHead(deps, repoPath).pipe(Effect.map((sha) => sha !== undefined)),

    hasCommitsNotIn: (repoPath: string, ref: string) =>
      runGit(deps, ["rev-list", "--count", `${ref}..HEAD`, "--"], repoPath).pipe(
        Effect.map((lines) => Number(lines[0]) > 0),
      ),

    countCommitsNotIn: (repoPath: string, ref: string) =>
      runGit(deps, ["rev-list", "--count", `${ref}..HEAD`, "--"], repoPath).pipe(
        Effect.map((lines) => Number(lines[0])),
      ),

    hasCommitsNotOnRemote: (repoPath: string, remote: string) =>
      runGit(
        deps,
        ["rev-list", "--count", "HEAD", "--not", `--remotes=${remote}`, "--"],
        repoPath,
      ).pipe(Effect.map((lines) => Number(lines[0]) > 0)),

    checkIgnored: (repoPath: string, paths: string[]) =>
      Effect.gen(function* () {
        if (paths.length === 0) return new Set<string>()
        // -z: NUL-separated paths in and out. Without it git C-quotes
        // non-ASCII paths in its output, so they never match the input.
        const stdin = paths.map((p) => `${p}\0`).join("")
        const env = yield* repoEnv(deps, repoPath)
        const stoppedChecking = (why: string) =>
          stopped("git check-ignore", `Runbooks stopped git check-ignore: ${why}`)
        // git prints only paths it was asked, each as asked, so an answer
        // longer than the question names one it wasn't asked: none of it is
        // taken. Each line counts one for its break, the last one too.
        const most = stdin.length + 1
        return yield* Effect.gen(function* () {
          const proc = yield* deps.spawner.spawn("git", ["check-ignore", "-z", "--stdin"], {
            cwd: repoPath,
            stdin,
            env,
          })
          let answered = 0
          const bounded = Stream.mapEffect(proc.output, (piece) => {
            if (piece.source === "stdout") answered += piece.line.length + (piece.continues ? 0 : 1)
            return answered > most
              ? Effect.fail(stoppedChecking("it answered with more than it was asked"))
              : Effect.succeed(piece)
          })
          // Its exit code goes unread: 1 just means no path is ignored.
          const { stdout } = yield* drainOutput(bounded)
          return new Set(nulFields(stdout))
        }).pipe(
          // Ending the scope stops git.
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: CHECK_IGNORE_DEADLINE_MS,
            orElse: () =>
              Effect.fail(
                stoppedChecking(
                  `it was still running after ${CHECK_IGNORE_DEADLINE_MS / 1000} seconds`,
                ),
              ),
          }),
        )
      }),

    createBranch: (repoPath: string, branch: string) =>
      Effect.asVoid(runGit(deps, ["checkout", "-b", branch], repoPath)),

    stageAll: (repoPath: string, excludePaths: string[] = []) =>
      Effect.gen(function* () {
        // In a sparse checkout (a GitClone with a repo path), plain `add -A`
        // leaves out what a block wrote outside the sparse-checkout cone: it
        // skips edits to tracked files there without a word and fails on new
        // files. `--sparse` stages them like any other change, once no file
        // on disk is still flagged skip-worktree (which git 2.34 and 2.35
        // leave to us).
        const sparse = yield* isSparseCheckout(deps, repoPath)
        if (sparse) yield* clearSkipWorktreeOfPresentFiles(deps, repoPath)
        const add = sparse ? ["add", "-A", "--sparse"] : ["add", "-A"]
        // The `:(exclude)` magic pathspec needs a positive pathspec ('.')
        // alongside it. Used to keep embedded git repos out of the commit so
        // they aren't staged as broken submodule gitlinks.
        const excludes = excludePaths.map((p) => `:(exclude)${p.replace(/\/+$/, "")}`)
        const args = excludes.length === 0 ? add : [...add, "--", ".", ...excludes]
        yield* runGit(deps, args, repoPath, undefined, undefined, WRITING).pipe(
          // git before 2.34 has no `--sparse`. How a git that old stages a
          // sparse checkout without it is not tested here, so say what is
          // needed rather than risk committing only part of what the blocks
          // wrote.
          Effect.mapError((e) =>
            sparse && e._tag === "GitError" && isSparseUnsupported(gitFailureOf(e))
              ? new GitError({
                  command: e.command,
                  stderr:
                    "This checkout is a sparse checkout (cloned with a repo path), and staging the files " +
                    "written outside it needs `git add --sparse`, from git 2.34 or later. Upgrade git, " +
                    "or clone the repository without a repo path.",
                  exitCode: e.exitCode,
                })
              : e,
          ),
        )
      }),

    commit: (repoPath: string, message: string, options?: CommitOptions) =>
      Effect.gen(function* () {
        const args = ["commit", "-m", message]
        if (options?.allowEmpty) {
          args.push("--allow-empty")
        }

        // Respect the user's own git identity when one is configured. Only when
        // the repo can resolve no identity at all (fresh machine / clean CI) do
        // we fall back to the authenticated user's identity so the commit, and
        // therefore MR/PR creation, doesn't die with "author identity unknown".
        // Inject it via env (not `-c`) so the GitError command string stays
        // "git commit …" and the values never leak into error output.
        let env: Record<string, string | undefined> | undefined
        if (options?.author && !(yield* hasConfiguredIdentity(deps, repoPath))) {
          const { name, email } = options.author
          env = {
            ...(yield* repoEnv(deps, repoPath)),
            GIT_AUTHOR_NAME: name,
            GIT_AUTHOR_EMAIL: email,
            GIT_COMMITTER_NAME: name,
            GIT_COMMITTER_EMAIL: email,
          }
        }

        yield* runGit(deps, args, repoPath, undefined, env, WRITING)
      }),
  }
}

/**
 * GitClient over the git CLI, run with the ProcessSpawner, FileSystem and
 * Environment its context holds.
 */
export const gitCliClient: Layer.Layer<
  GitClient,
  never,
  ProcessSpawner | FileSystem | Environment
> = Layer.effect(
  GitClient,
  Effect.gen(function* () {
    return makeGitClient({
      spawner: yield* ProcessSpawner,
      files: yield* FileSystem,
      environment: yield* Environment,
    })
  }),
)
