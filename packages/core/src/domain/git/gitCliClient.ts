import * as path from "node:path"
import {
  type Cause,
  Context,
  Effect,
  Layer,
  Option,
  Ref,
  type Scope,
  Semaphore,
  Stream,
} from "effect"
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
  type SpawnOptions,
  stdoutWithin,
} from "../../services/ProcessSpawner.ts"
import { Environment, type EnvironmentShape } from "../../services/Environment.ts"
import { FileSystem, type FileSystemShape, temporaryFolder } from "../../services/FileSystem.ts"
import { GitError, type OutputTooLarge, SpawnError } from "../../errors/index.ts"
import {
  isHttpRemoteUrl,
  sameHttpOrigin,
  stripUrlCredentials,
  withGitConfig,
  withGitHttpAuth,
  withVariables,
} from "./url.ts"
import {
  CONFIG_READ_TIMEOUT_MS,
  GITLINK_CONCURRENCY,
  LIST_CONFIG,
  LIST_CUT_NAMES,
  LIST_INDEX,
  MAX_GITLINK_DEPTH,
  MAX_GITLINKS,
  GIT_VERSION_CHECK,
  MINIMUM_GIT_VERSION,
  NAMED_PATH_CHARS,
  QUOTED_PATHS,
  REPO_SCOPES,
  type ScopedConfigEntry,
  addressFrom,
  gitSpawnEnv,
  gitlinksIn,
  NOT_UTF8,
  parseConfigList,
  pastMaxGitlinks,
  repoCommandOverrides,
  requestSettings,
  stopped,
  stoppedReading,
  tokenGuards,
  userValue,
  withTransportsHeld,
} from "./env.ts"
import {
  ended,
  isNoCheckout,
  isNoRepository,
  isUnreadableFolder,
  lastLineOf,
  withFetchHint,
} from "./failure.ts"
import { namedWord } from "../exec/blockEnv.ts"
import { quoted } from "../vcs/forge-failure.ts"
import { redactSecrets } from "../vcs/redact.ts"
import { boundText, type CloneBound, passedBound, tooLongText, watchBounds } from "./cloneBounds.ts"
import { compareVersions, extractVersion, parseVersion } from "../prerequisites/version.ts"
import { gitOnPath } from "./gitOnPath.ts"
import { isPathName } from "./pathEntries.ts"

interface GitSpawnerShape {
  readonly spawn: (
    args: ReadonlyArray<string>,
    options: SpawnOptions & { readonly env: GitEnvironment },
  ) => Effect.Effect<SpawnedProcess, GitError | SpawnError, Scope.Scope>
}

class GitSpawner extends Context.Service<GitSpawner, GitSpawnerShape>()("GitSpawner") {}

const wholeOrigin = (lines: ReadonlyArray<string>): string => stripUrlCredentials(lines.join("\n"))

const spawnsGit = (spawner: ProcessSpawnerShape, program: string): GitSpawnerShape => ({
  spawn: (args, options) => spawner.spawn(program, [...args], options),
})

const withGit = <A>(
  env: GitEnvironment,
  args: ReadonlyArray<string>,
  command: string,
  cwd: string | undefined,
  read: (proc: SpawnedProcess) => Effect.Effect<A, GitError | Cause.TimeoutError | OutputTooLarge>,
  deadlineMs = CONFIG_READ_TIMEOUT_MS,
): Effect.Effect<A, GitError | SpawnError, GitSpawner> =>
  Effect.gen(function* () {
    const git = yield* GitSpawner
    return yield* read(yield* git.spawn(args, { cwd, env }))
  }).pipe(
    Effect.scoped,
    Effect.catchTag("TimeoutError", () =>
      Effect.fail(
        stopped(command, `${command} did not finish within ${deadlineMs / 1000} seconds.`),
      ),
    ),
    Effect.catchTag("OutputTooLarge", (error) =>
      Effect.fail(stopped(command, `Runbooks stopped ${command}: ${error.message}.`)),
    ),
  )

const collected = (proc: SpawnedProcess, deadlineMs = CONFIG_READ_TIMEOUT_MS) =>
  Effect.map(collectOutput(proc, deadlineMs), ({ exitCode, stdout, stderr }) => ({
    exitCode,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
  }))

const readGit = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  args: ReadonlyArray<string>,
  command: string,
  cwd: string,
) => withGit(gitSpawnEnv(inherited, platform), args, command, cwd, collected)

const heldEnv = (
  entries: ReadonlyArray<ScopedConfigEntry>,
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Effect.Effect<GitEnvironment, GitError> => {
  const overrides = repoCommandOverrides(entries, inherited.GIT_SSH)
  const misread = overrides.find(([key]) => key.includes(NOT_UTF8))?.[0]
  return misread === undefined
    ? Effect.succeed(
        withGitConfig(
          gitSpawnEnv(inherited, platform, userValue(entries, "core.sshcommand")),
          overrides,
        ),
      )
    : Effect.fail(
        stopped(
          "git config --list",
          `The git config of this checkout, or of a submodule in it, sets ${namedWord(misread, NAMED_PATH_CHARS)}, a name that isn't UTF-8 text. ${NOT_HELD}`,
        ),
      )
}

const listGitlinks = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  folder: string,
  entries: ReadonlyArray<ScopedConfigEntry>,
) =>
  Effect.gen(function* () {
    if (
      entries.some(({ key, scope }) => key === "core.worktree" && REPO_SCOPES.has(scope)) &&
      !(yield* insideWorkTree(inherited, platform, folder))
    )
      return yield* stoppedReading(
        `The git config of ${namedWord(folder, NAMED_PATH_CHARS)} keeps its files in another folder (core.worktree). Runbooks can't look there for commands a submodule's config names, so it runs no git there. Delete the core.worktree line from that git config (the checkout's .git/config, or for a submodule its config under .git/modules), or open the folder it names if that has a .git of its own.`,
      )
    // git fetches a tree that a sparse index names and a partial clone lacks.
    const env = withTransportsHeld(yield* heldEnv(entries, inherited, platform), entries)
    return yield* withGit(
      withGitConfig(env, QUOTED_PATHS),
      LIST_INDEX,
      "git ls-files",
      folder,
      (proc) =>
        Effect.gen(function* () {
          const { stdout, stderr } = yield* drainOutput(gitlinksIn(proc.output, folder))
          const exitCode = yield* proc.exitCode
          return exitCode === 0
            ? stdout
            : yield* new GitError({
                command: "git ls-files",
                stderr: withFetchHint(stderr.join("\n")),
                exitCode,
              })
        }).pipe(Effect.timeout(CONFIG_READ_TIMEOUT_MS)),
    )
  })

const gitStdout = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  args: ReadonlyArray<string>,
  command: string,
  cwd: string,
) =>
  Effect.flatMap(readGit(inherited, platform, args, command, cwd), ({ exitCode, stdout, stderr }) =>
    exitCode === 0
      ? Effect.succeed(stdout)
      : Effect.fail(new GitError({ command, stderr, exitCode })),
  )

const NOT_HELD =
  "Runbooks can't hold back a command under that name, so it runs no git there. Rename or remove it."

const readConfig = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  cwd: string,
) =>
  Effect.gen(function* () {
    const command = "git config --list"
    const entries = parseConfigList(
      yield* gitStdout(inherited, platform, LIST_CONFIG, command, cwd),
    )
    // A process's output is read in lines, and a carriage return ends one: it would cut a name in two.
    if (entries.some(({ scope, value }) => REPO_SCOPES.has(scope) && value.includes("\n"))) {
      const found = yield* readGit(inherited, platform, LIST_CUT_NAMES, command, cwd)
      if (found.exitCode !== 1)
        return yield* stopped(
          command,
          `The git config of ${namedWord(cwd, NAMED_PATH_CHARS)} sets ${namedWord(found.stdout.replaceAll("\n", "\r"), NAMED_PATH_CHARS)}, a name that holds a carriage return. ${NOT_HELD}`,
        )
    }
    return entries
  })

const insideWorkTree = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  cwd: string,
) =>
  Effect.map(
    readGit(inherited, platform, ["rev-parse", "--is-inside-work-tree"], "git rev-parse", cwd),
    ({ exitCode, stdout }) => exitCode === 0 && stdout.trim() === "true",
  )

const namesAnotherFolder = (dotGit: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    if (!(yield* fs.stat(dotGit)).isFile) return false
    return yield* fs.readFileUpTo(dotGit, 9).pipe(
      Effect.map(({ text }) => /^gitdir: [^\r\n]/.test(text)),
      Effect.catchTag("FileReadError", () => Effect.succeed(true)),
    )
  }).pipe(Effect.orElseSucceed(() => false))

const checkRepository = (cwd: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const ask = (args: ReadonlyArray<string>, command: string) =>
      withGit(
        env,
        args,
        command,
        cwd,
        (proc) => collected(proc, GIT_READ_DEADLINE_MS),
        GIT_READ_DEADLINE_MS,
      )
    const command = "git rev-parse --resolve-git-dir .git"
    const { exitCode, stdout, stderr } = yield* ask(
      ["rev-parse", "--resolve-git-dir", ".git", "--show-cdup"],
      command,
    )
    if (exitCode === 0) {
      if (stdout.split("\n").slice(1).join("") === "") return
      return yield* stopped(
        command,
        `The git config of ${namedWord(cwd, NAMED_PATH_CHARS)} keeps its files in another folder (core.worktree). A commit there would take that folder's files, so Runbooks runs no git there. Run git config --unset core.worktree in ${namedWord(cwd, NAMED_PATH_CHARS)}, or open the folder it names if that has a .git of its own.`,
      )
    }
    const gitWorks =
      exitCode === 128 &&
      stdout === "" &&
      (yield* checkGitVersion(env).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ))
    if (!gitWorks || (yield* namesAnotherFolder(inFolder(cwd, ".git"))))
      return yield* new GitError({ command, stderr, exitCode })
    const search = "git rev-parse --git-dir"
    const found = yield* ask(["rev-parse", "--git-dir"], search)
    return yield* new GitError(
      isUnreadableFolder(found)
        ? { command: search, stderr: found.stderr, exitCode: found.exitCode }
        : { command, stderr: "fatal: not a git repository", exitCode: 128, noRepository: true },
    )
  })

const inFolder = (folder: string, gitlink: string) =>
  folder.endsWith("/") ? `${folder}${gitlink}` : `${folder}/${gitlink}`

const populated = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  cwd: string,
  gitlink: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    if (!(yield* fs.exists(`${inFolder(cwd, gitlink)}/.git`))) return false
    const { exitCode } = yield* readGit(
      inherited,
      platform,
      ["rev-parse", "--resolve-git-dir", `${gitlink}/.git`],
      "git rev-parse",
      cwd,
    )
    return exitCode === 0
  })

const readGitlink = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  parent: string,
  gitlink: string,
  depth: number,
) =>
  Effect.gen(function* () {
    if (!(yield* populated(inherited, platform, parent, gitlink))) return undefined
    const folder = inFolder(parent, gitlink)
    if (depth > MAX_GITLINK_DEPTH)
      return yield* stoppedReading(
        `Runbooks follows gitlinks at most ${MAX_GITLINK_DEPTH} deep, and ${namedWord(folder, NAMED_PATH_CHARS)} is deeper.`,
      )
    const config = yield* readConfig(inherited, platform, folder)
    return { folder, config, gitlinks: yield* listGitlinks(inherited, platform, folder, config) }
  })

const readSubmoduleConfig = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  cwd: string,
  own: ReadonlyArray<ScopedConfigEntry>,
) =>
  Effect.gen(function* () {
    const top = yield* listGitlinks(inherited, platform, cwd, own).pipe(
      Effect.catchTag("GitError", (error) =>
        error.stoppedByRunbooks === true
          ? Effect.fail(error)
          : insideWorkTree(inherited, platform, cwd).pipe(
              Effect.mapError(() => error),
              Effect.flatMap((inside) => (inside ? Effect.fail(error) : Effect.succeed([]))),
            ),
      ),
    )
    const entries: ScopedConfigEntry[] = []
    let seen = 0
    let level = top.map((gitlink) => ({ parent: cwd, gitlink }))
    for (let depth = 1; level.length > 0; depth += 1) {
      seen += level.length
      if (seen > MAX_GITLINKS) return yield* pastMaxGitlinks(cwd)
      const read = yield* Effect.forEach(
        level,
        ({ parent, gitlink }) => readGitlink(inherited, platform, parent, gitlink, depth),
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

const noToken = (error: GitError | SpawnError) =>
  error._tag === "SpawnError" || error.command !== "git config --list"
    ? error
    : stopped(
        error.command,
        `Runbooks gave git no token: it can't read your git config. ${error.stderr}`,
      )

const forToken = <R>(
  read: Effect.Effect<ReadonlyArray<ScopedConfigEntry>, GitError | SpawnError, R>,
  token: string | undefined,
) =>
  read.pipe(
    Effect.catch((error) =>
      token === undefined
        ? Effect.succeed<ReadonlyArray<ScopedConfigEntry>>([])
        : Effect.fail(noToken(error)),
    ),
  )

/** Whether git's curl may find a `.netrc`. It looks in HOME, which git for Windows sets where it is missing, and from curl 8.16 first in the file NETRC names. */
export const mayHaveNetrc = (
  exists: (file: string) => Effect.Effect<boolean>,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Effect.Effect<boolean> => {
  const { HOME, HOMEDRIVE = "", HOMEPATH = "", USERPROFILE, NETRC } = env
  const windows = platform === "win32"
  const unset = windows ? [`${HOMEDRIVE}${HOMEPATH}`, USERPROFILE] : []
  const homes = (HOME ? [HOME] : unset).flatMap((home) => (home ? [home] : []))
  const relative = [...homes, ...(NETRC ? [NETRC] : [])].some((at) => !path.isAbsolute(at))
  if (homes.length === 0 || relative) return Effect.succeed(true)
  const names = windows ? [".netrc", "_netrc"] : [".netrc"]
  const files = [
    ...(NETRC ? [NETRC] : []),
    ...homes.flatMap((home) => names.map((name) => path.join(home, name))),
  ]
  return Effect.map(Effect.forEach(files, exists), (found) => found.includes(true))
}

interface HeldConfig {
  readonly env: GitEnvironment
  readonly entries: ReadonlyArray<ScopedConfigEntry>
  readonly submodules: ReadonlyArray<ScopedConfigEntry>
}

const heldConfigIn = (
  cwd: string,
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Effect.Effect<HeldConfig, GitError | SpawnError, GitSpawner | FileSystem> =>
  Effect.gen(function* () {
    const entries = yield* readConfig(inherited, platform, cwd)
    const submodules = yield* readSubmoduleConfig(inherited, platform, cwd, entries)
    const env = yield* heldEnv([...entries, ...submodules], inherited, platform)
    return { env, entries, submodules }
  })

const envIn = (
  cwd: string,
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
) =>
  Effect.map(heldConfigIn(cwd, inherited, platform), ({ env, entries, submodules }) =>
    withTransportsHeld(env, [...entries, ...submodules]),
  )

interface Deps {
  readonly git: GitSpawnerShape
  readonly files: FileSystemShape
  readonly environment: EnvironmentShape
}

function inFolderWithGit<A>(
  deps: Deps,
  cwd: string,
  read: (
    cwd: string,
    inherited: Readonly<Record<string, string | undefined>>,
    platform: NodeJS.Platform,
  ) => Effect.Effect<A, GitError | SpawnError, GitSpawner | FileSystem>,
) {
  return Effect.flatMap(deps.environment.getAll(), (inherited) =>
    read(cwd, inherited, deps.environment.platform).pipe(
      Effect.provideService(GitSpawner, deps.git),
      Effect.provideService(FileSystem, deps.files),
    ),
  )
}

function inRepo<A>(deps: Deps, cwd: string, read: Parameters<typeof inFolderWithGit<A>>[2]) {
  return inFolderWithGit(deps, cwd, (folder, inherited, platform) => {
    const check = checkRepository(folder, gitSpawnEnv(inherited, platform))
    return read(folder, inherited, platform).pipe(
      Effect.tapError((first) =>
        first._tag === "GitError" && first.command === GIT_VERSION_CHECK
          ? Effect.void
          : check.pipe(
              Effect.catchIf(
                (error) => error._tag !== "GitError" || !isNoCheckout(error),
                () => Effect.void,
              ),
            ),
      ),
      Effect.tap(() => check),
    )
  })
}

const repoEnv = (deps: Deps, cwd: string) => inRepo(deps, cwd, envIn)

/** git splits GIT_CEILING_DIRECTORIES at `:` with no escape: a parent holding one isn't bound. */
const withNoRepositoryAbove = (
  inherited: Readonly<Record<string, string | undefined>>,
  folder: string,
): Record<string, string | undefined> => ({
  ...inherited,
  GIT_CEILING_DIRECTORIES: path.dirname(folder),
})

const emptyFolder = (deps: Deps) =>
  Effect.gen(function* () {
    const folder = yield* temporaryFolder("runbooks-git-").pipe(
      Effect.mapError(
        (cause) =>
          new SpawnError({
            command: "git",
            cause,
            failure: { why: "other" },
            reason: "it can't make a temporary folder",
          }),
      ),
      Effect.provideService(FileSystem, deps.files),
    )
    return { folder, inherited: withNoRepositoryAbove(yield* deps.environment.getAll(), folder) }
  })

const configFrom = (
  deps: Deps,
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  cwd: string,
) =>
  readConfig(inherited, platform, cwd).pipe(
    Effect.catch(() =>
      Effect.scoped(
        Effect.flatMap(emptyFolder(deps), ({ folder }) =>
          readConfig(withNoRepositoryAbove(inherited, folder), platform, folder),
        ),
      ),
    ),
    Effect.provideService(GitSpawner, deps.git),
  )

interface GitLimits {
  readonly deadlineMs: number | undefined
  readonly stdout: OutputBounds | undefined
}

const READING: GitLimits = { deadlineMs: GIT_READ_DEADLINE_MS, stdout: GIT_ANSWER_BOUNDS }

const LISTING: GitLimits = { deadlineMs: GIT_READ_DEADLINE_MS, stdout: GIT_LISTING_BOUNDS }

const SHOWING: GitLimits = { deadlineMs: GIT_READ_DEADLINE_MS, stdout: GIT_FILE_BOUNDS }

/** A commit prints after moving its branch, so a stdout bound would fail a commit that exists. */
const WRITING: GitLimits = { deadlineMs: GIT_WRITE_DEADLINE_MS, stdout: undefined }

const REMOTE: GitLimits = { deadlineMs: undefined, stdout: GIT_ANSWER_BOUNDS }

const subcommandOf = (args: ReadonlyArray<string>): string =>
  args.find((arg, at) => !arg.startsWith("-") && args[at - 1] !== "-c") ?? "git"

const shownCommand = (args: ReadonlyArray<string>): string =>
  ["git", ...args.map((arg, at) => (args[at - 1] === "-m" ? "…" : arg))].join(" ")

const durationText = (ms: number): string =>
  ms < 120_000 ? `${ms / 1_000} seconds` : `${ms / 60_000} minutes`

function gitOutput(
  deps: Deps,
  args: string[],
  cwd: string,
  stdin?: string,
  env?: GitEnvironment,
  limits: GitLimits = READING,
) {
  const run = Effect.gen(function* () {
    const proc = yield* deps.git.spawn(args, {
      cwd,
      stdin,
      env: env ?? (yield* repoEnv(deps, cwd)),
    })
    const { stdout, stderr } = yield* limits.stdout === undefined
      ? drainQuoted(proc.output)
      : drainOutput(stdoutWithin(proc.output, limits.stdout))
    const code = yield* proc.exitCode

    if (code !== 0) {
      const said =
        stderr.join("\n") || (limits.stdout === undefined ? stdout : quoteLines(stdout)).join("\n")
      return yield* new GitError({
        command: shownCommand(args),
        stderr: limits === REMOTE ? said : withFetchHint(said),
        exitCode: code,
      })
    }

    return stdout
  }).pipe(Effect.scoped)
  const { deadlineMs } = limits
  return deadlineMs === undefined
    ? run
    : run.pipe(
        Effect.timeoutOrElse({
          duration: deadlineMs,
          orElse: () =>
            Effect.fail(
              stopped(
                shownCommand(args),
                `Runbooks stopped git ${subcommandOf(args)}: it was still running after ${durationText(deadlineMs)}`,
              ),
            ),
        }),
      )
}

function runGit(
  deps: Deps,
  args: string[],
  cwd: string,
  stdin?: string,
  env?: GitEnvironment,
  limits: GitLimits = READING,
) {
  return gitOutput(deps, args, cwd, stdin, env, limits).pipe(
    Effect.catchTag("OutputTooLarge", (error) =>
      Effect.fail(
        stopped(
          shownCommand(args),
          `Runbooks stopped git ${subcommandOf(args)}: ${error.message}.`,
        ),
      ),
    ),
  )
}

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

function nulFields(lines: string[]): string[] {
  return lines
    .join("\n")
    .split("\0")
    .filter((f) => f.length > 0)
}

const saidNo = (error: GitError): boolean =>
  error.exitCode === 1 && error.stoppedByRunbooks !== true

function resolveHead(deps: Deps, repoPath: string) {
  return runGit(deps, ["rev-parse", "--verify", "--quiet", "HEAD"], repoPath).pipe(
    Effect.catchTag("GitError", (e) => (saidNo(e) ? Effect.succeed<string[]>([]) : Effect.fail(e))),
    Effect.map((lines): string | undefined => lines[0]?.trim() || undefined),
  )
}

const hasRef = (deps: Deps, repoPath: string, ref: string) =>
  runGit(deps, ["rev-parse", "--verify", "--quiet", ref], repoPath).pipe(
    Effect.as(true),
    Effect.catchTag("GitError", (e) => (saidNo(e) ? Effect.succeed(false) : Effect.fail(e))),
  )

/** git can't abbreviate an unborn HEAD, so every read of the branch goes through here. */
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

/** A user's or repository's `true` for this makes git keep the skip-worktree bit of a file on disk outside the cone, and `add` leaves its edit out. */
const CLEARS_SKIP_WORKTREE = ["-c", "sparse.expectFilesOutsideOfPatterns=false"] as const

const SHOW_CONCURRENCY = 8

/** Windows caps a command line at 32,767 characters, and the rest of it is git's own options. */
export const DIFF_PATHS_CHARS = 16_384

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

const LITERAL_PATHSPECS = {
  GIT_LITERAL_PATHSPECS: "1",
  GIT_GLOB_PATHSPECS: "0",
  GIT_NOGLOB_PATHSPECS: "0",
  GIT_ICASE_PATHSPECS: "0",
} as const

const NO_INDEX_REFRESH = [["diff.autoRefreshIndex", "false"]] as const

function diffStats(deps: Deps, repoPath: string, paths?: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    const head = yield* resolveHead(deps, repoPath)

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
    const env = yield* repoEnv(deps, repoPath)
    const diffEnv = withGitConfig(
      paths === undefined ? env : withVariables(env, LITERAL_PATHSPECS),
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
      const raw = /^:[0-7]+ [0-7]+ \S+ \S+ ([A-Z])\d*$/.exec(field)
      if (raw) {
        const rawPath = fields[++i]
        if (raw[1] === "A" && rawPath !== undefined) addedPaths.add(rawPath)
        continue
      }
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(field)
      if (!match) continue
      const [, addStr, delStr, diffPath] = match
      if (asked !== undefined && !asked.has(diffPath!)) continue
      stats.push({ addStr: addStr!, delStr: delStr!, diffPath: diffPath! })
    }

    return { head, env, stats, addedPaths }
  })
}

function listTracked(deps: Deps, repoPath: string, folders: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    const env = withVariables(yield* repoEnv(deps, repoPath), LITERAL_PATHSPECS)
    const outputs = yield* Effect.forEach(pathRuns(folders), (run) =>
      runGit(deps, ["ls-files", "-z", "--", ...run], repoPath, undefined, env, LISTING),
    )
    return outputs.flatMap(nulFields)
  })
}

const STATUS = [
  "--no-optional-locks",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
] as const

function statusEntries(fields: ReadonlyArray<string>): StatusEntry[] {
  const entries: StatusEntry[] = []
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!
    const xy = field.slice(0, 2)
    const entry: StatusEntry = { path: field.slice(3), status: xy.trim() }
    if (xy.includes("R") || xy.includes("C")) {
      entries.push({ ...entry, origPath: fields[++i] })
    } else {
      entries.push(entry)
    }
  }
  return entries
}

function statusOf(deps: Deps, repoPath: string, paths: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    if (paths.length === 0) return []
    const env = withVariables(yield* repoEnv(deps, repoPath), LITERAL_PATHSPECS)
    const outputs = yield* Effect.forEach(pathRuns(paths), (run) =>
      runGit(deps, [...STATUS, "--no-renames", "--", ...run], repoPath, undefined, env, LISTING),
    )
    return statusEntries(outputs.flatMap(nulFields))
  })
}

function isSparseCheckout(deps: Deps, repoPath: string) {
  return runGit(deps, ["config", "--bool", "--get", "core.sparseCheckout"], repoPath).pipe(
    Effect.map((lines) => lines.join("").trim() === "true"),
    Effect.catch(() => Effect.succeed(false)),
  )
}

export const CHECK_IGNORE_DEADLINE_MS = 5_000

const stoppedClone = (why: string) =>
  new GitError({
    command: "git clone",
    stderr: `Runbooks stopped the clone: ${why}`,
    exitCode: 1,
    stoppedByRunbooks: true,
  })

const overBound = (bound: CloneBound, dest: string) =>
  stoppedClone(
    bound.kind === "tooLong"
      ? `it holds ${tooLongText(bound.path, dest)}, a path longer than this system opens, so Runbooks can't measure what is under it`
      : `it holds more than ${boundText(bound.kind)}`,
  )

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

const watchSize = (deps: Deps, dest: string): Effect.Effect<never, GitError> =>
  watchBounds(dest).pipe(
    Effect.flatMap((bound) => Effect.fail(overBound(bound, dest))),
    Effect.provideService(FileSystem, deps.files),
  )

const stoppedListing = (why: string) =>
  new GitError({ command: "git ls-remote", stderr: why, exitCode: 1, stoppedByRunbooks: true })

const steeredText = (settings: ReadonlyArray<string>) => {
  const written = new Set(
    settings.map((key) => {
      const section = key.slice(0, key.indexOf("."))
      return `${key.slice(key.lastIndexOf(".") + 1)} under [${section}]`
    }),
  )
  return `Runbooks stopped the push: the checkout's own git config sets ${[...written].join(", ")}, which can lead your login to another server. Look in the checkout's .git/config and in each file it includes. If you set it, move it to your own git config (git config --global), then try again. If you didn't, delete it there.`
}

const withToken = (
  deps: Deps,
  env: GitEnvironment,
  entries: ReadonlyArray<ScopedConfigEntry>,
  url: string,
  auth: RemoteAuth | undefined,
  addresses: ReadonlyArray<readonly [string, string]> = [[url, addressFrom(entries, url)]],
) =>
  Effect.map(mayHaveNetrc(deps.files.exists, env, deps.environment.platform), (netrc) =>
    withGitHttpAuth(env, url, auth?.token, auth?.username, addresses, tokenGuards(entries), netrc),
  )

const withheldFrom = (pushUrls: ReadonlyArray<string>) => {
  const [only, ...more] = pushUrls
  return only !== undefined && more.length === 0 && isHttpRemoteUrl(only)
    ? { host: new URL(only).host }
    : {}
}

const sayingNoTokenWasSent = <A, E, R>(
  push: Effect.Effect<A, E, R>,
  url: string,
  pushUrls: ReadonlyArray<string>,
) =>
  Effect.mapError(push, (error) =>
    error instanceof GitError &&
    error.stoppedByRunbooks === undefined &&
    isHttpRemoteUrl(url) &&
    pushUrls.length > 0
      ? new GitError({
          command: error.command,
          stderr: error.stderr,
          exitCode: error.exitCode,
          tokenWithheld: withheldFrom(pushUrls),
        })
      : error,
  )

const pushAddresses = (
  entries: ReadonlyArray<ScopedConfigEntry>,
  remote: string,
  reached: ReadonlyArray<string>,
): ReadonlyArray<readonly [string, string]> => {
  const valuesOf = (name: string) =>
    entries.flatMap(({ key, value }) =>
      key === `remote.${remote}.${name}` && value !== "" ? [value] : [],
    )
  const pushUrls = valuesOf("pushurl")
  const given = pushUrls.length > 0 ? pushUrls : valuesOf("url")
  return given.length === reached.length ? given.map((url, i) => [url, reached[i] ?? url]) : []
}

const COMMIT_SHA = /^[0-9a-f]{7,64}$/i

function makeGitClient(deps: Deps): GitClientShape {
  const { platform } = deps.environment
  const checkOwnRepository = (repoPath: string, env: GitEnvironment) =>
    checkRepository(repoPath, env).pipe(
      Effect.provideService(GitSpawner, deps.git),
      Effect.provideService(FileSystem, deps.files),
    )
  return {
    cloneSimple: (url: string, dest: string, options?: CloneOptions) =>
      Effect.gen(function* () {
        const into = path.resolve(options?.repoPath ?? "", dest)
        // git clones a folder of the address's name before the address.
        const from = path.dirname(into)
        const { env: held, entries } = yield* inFolderWithGit(deps, from, heldConfigIn)
        const env = yield* withToken(deps, held, entries, url, options)
        const ref = options?.ref
        // git clone --branch takes only a branch or tag name: a commit is checked out after.
        const commit = ref !== undefined && COMMIT_SHA.test(ref) ? ref : undefined

        const cloneArgs = ["clone", "--progress"]
        if (commit) cloneArgs.push("--no-checkout")
        if (ref && !commit) cloneArgs.push("--branch", ref)
        cloneArgs.push("--", url, into)
        yield* runGit(deps, cloneArgs, from, undefined, env, REMOTE)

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
            yield* checkOwnRepository(dest, env)
            yield* runGit(deps, ["fetch", "origin", commit], dest, undefined, env, REMOTE)
            rev = "FETCH_HEAD"
          }
        }

        if (commit) {
          yield* checkOwnRepository(dest, env)
          yield* runGit(deps, ["checkout", "--detach", rev], dest, undefined, env, REMOTE)
        }
        yield* refuseOverSize(deps, dest)
      }).pipe(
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
        const { auth, sshCommandFrom } = options
        const entries =
          sshCommandFrom === undefined
            ? []
            : yield* forToken(configFrom(deps, inherited, platform, sshCommandFrom), auth?.token)
        const env = gitSpawnEnv(inherited, platform, userValue(entries, "core.sshcommand"))
        return auth === undefined ? env : yield* withToken(deps, env, entries, auth.url, auth)
      }),

    environmentIn: (checkout, inherited) =>
      envIn(checkout, inherited, platform).pipe(
        Effect.provideService(GitSpawner, deps.git),
        Effect.provideService(FileSystem, deps.files),
      ),

    start: (args, env, cwd) => deps.git.spawn(args, { env, ...(cwd === undefined ? {} : { cwd }) }),

    listRemoteRefs: (url: string, auth?: RemoteAuth) =>
      Effect.gen(function* () {
        const { folder, inherited } = yield* emptyFolder(deps)
        const entries = yield* forToken(readConfig(inherited, platform, folder), auth?.token).pipe(
          Effect.provideService(GitSpawner, deps.git),
        )
        const env = yield* withToken(
          deps,
          gitSpawnEnv(inherited, platform, userValue(entries, "core.sshcommand")),
          entries,
          url,
          auth,
        )
        const { code, stdout, stderr } = yield* Effect.scoped(
          Effect.gen(function* () {
            const proc = yield* deps.git.spawn(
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
        return stdout.flatMap((line) => {
          const refField = line.split("\t")[1]?.trim()
          return refField === undefined || refField === ""
            ? []
            : [refField.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "")]
        })
      }).pipe(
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

    checkOwnRepository,

    push: (repoPath: string, remote: string, branch: string, options?: PushOptions) =>
      Effect.gen(function* () {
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
        args.push("--", remote, `refs/heads/${branch}:refs/heads/${branch}`)
        const { env: held, entries } = yield* inRepo(deps, repoPath, heldConfigIn)
        const steering = requestSettings(entries)
        const env = withTransportsHeld(held, entries)
        const pushWith = (pushEnv: GitEnvironment) =>
          Effect.andThen(
            checkOwnRepository(repoPath, pushEnv),
            Effect.asVoid(runGit(deps, args, repoPath, undefined, pushEnv, REMOTE)),
          )

        const auth = options?.auth
        if (steering.length > 0 || (auth !== undefined && auth.token !== "")) {
          const pushUrls = (yield* runGit(
            deps,
            ["remote", "get-url", "--push", "--all", remote],
            repoPath,
          )).filter((url) => url !== "")
          if (steering.length > 0 && pushUrls.some(isHttpRemoteUrl))
            return yield* stopped("git push", steeredText(steering))
          if (
            auth !== undefined &&
            auth.token !== "" &&
            pushUrls.length > 0 &&
            pushUrls.every((url) => sameHttpOrigin(url, auth.url))
          ) {
            const authEnv = yield* withToken(
              deps,
              env,
              entries,
              auth.url,
              auth,
              pushAddresses(entries, remote, pushUrls),
            )
            return yield* pushWith(authEnv)
          }
          if (auth?.token) return yield* sayingNoTokenWasSent(pushWith(env), auth.url, pushUrls)
        }

        yield* pushWith(env)
      }).pipe(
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
      hasRef(deps, repoPath, `refs/heads/${branch}`),

    hasRef: (repoPath: string, ref: string) => hasRef(deps, repoPath, ref),

    getRemoteUrl: (repoPath: string) =>
      Effect.gen(function* () {
        const lines = yield* runGit(deps, ["remote", "get-url", "origin"], repoPath)
        return wholeOrigin(lines)
      }),

    getInfo: (repoPath: string) =>
      Effect.gen(function* () {
        const head = yield* readHead(deps, repoPath)
        const commitSha = head.commit
        let branch = head.branch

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

        const remoteUrl = yield* runGit(deps, ["remote", "get-url", "origin"], repoPath).pipe(
          Effect.map(wholeOrigin),
          Effect.catchIf(
            (error) => !isNoRepository(error),
            () => Effect.succeed(undefined),
          ),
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
      runGit(deps, [...STATUS], repoPath, undefined, undefined, LISTING).pipe(
        Effect.map((lines) => statusEntries(nulFields(lines))),
      ),

    statusOf: (repoPath, paths) => statusOf(deps, repoPath, paths),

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
        const stdin = paths.map((p) => `${p}\0`).join("")
        const env = yield* repoEnv(deps, repoPath)
        const stoppedChecking = (why: string) =>
          stopped("git check-ignore", `Runbooks stopped git check-ignore: ${why}`)
        const most = stdin.length + 1
        return yield* Effect.gen(function* () {
          const proc = yield* deps.git.spawn(["check-ignore", "-z", "--stdin"], {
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
          const { stdout } = yield* drainOutput(bounded)
          return new Set(nulFields(stdout))
        }).pipe(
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

    trackedFiles: (repoPath, folders) => listTracked(deps, repoPath, folders),

    createBranch: (repoPath: string, branch: string) =>
      Effect.asVoid(runGit(deps, ["checkout", "-b", branch], repoPath)),

    stageAll: (repoPath: string, excludePaths: string[] = []) =>
      Effect.gen(function* () {
        const sparse = yield* isSparseCheckout(deps, repoPath)
        const add = sparse ? ["add", "-A", "--sparse"] : ["add", "-A"]
        const excludes = excludePaths.map((p) => `:(exclude,literal)${p.replace(/\/+$/, "")}`)
        const args = excludes.length === 0 ? add : [...add, "--", ".", ...excludes]
        yield* runGit(
          deps,
          [...CLEARS_SKIP_WORKTREE, ...args],
          repoPath,
          undefined,
          undefined,
          WRITING,
        )
      }),

    commit: (repoPath: string, message: string, options?: CommitOptions) =>
      Effect.gen(function* () {
        const args = ["commit", "-m", message]
        if (options?.allowEmpty) args.push("--allow-empty")

        let env: GitEnvironment | undefined
        if (options?.author && !(yield* hasConfiguredIdentity(deps, repoPath))) {
          const { name, email } = options.author
          env = withVariables(yield* repoEnv(deps, repoPath), {
            GIT_AUTHOR_NAME: name,
            GIT_AUTHOR_EMAIL: email,
            GIT_COMMITTER_NAME: name,
            GIT_COMMITTER_EMAIL: email,
          })
        }

        yield* runGit(deps, args, repoPath, undefined, env, WRITING)
      }),
  }
}

const checkGitVersion = (
  env: GitEnvironment,
): Effect.Effect<void, GitError | SpawnError, GitSpawner> =>
  Effect.gen(function* () {
    const { exitCode, stdout, stderr } = yield* withGit(
      env,
      ["--version"],
      GIT_VERSION_CHECK,
      undefined,
      collected,
    )
    const found = exitCode === 0 ? extractVersion(stdout) : null
    const version = found === null ? null : parseVersion(found)
    const needs = `Runbooks needs Git ${MINIMUM_GIT_VERSION} or later`
    if (found === null || version === null) {
      const said = exitCode === 0 ? "" : quoted(lastLineOf({ stderr }), undefined)
      return yield* stopped(
        GIT_VERSION_CHECK,
        said === ""
          ? `${needs}, and could not read the version of the git it found.`
          : `Runbooks could not read the version of the git it found${ended(said)}`,
      )
    }
    if (compareVersions(version, parseVersion(MINIMUM_GIT_VERSION) ?? []) < 0)
      return yield* stopped(
        GIT_VERSION_CHECK,
        `${needs}, and found Git ${found}. Update Git and try again.`,
      )
  })

const pathOf = (
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | undefined =>
  Object.entries(env)
    .filter(([name]) => isPathName(name, platform))
    .at(-1)?.[1]

const checkedGit = (spawner: ProcessSpawnerShape, environment: EnvironmentShape) =>
  Effect.gen(function* () {
    const files = yield* FileSystem
    const gitsThatPassed = yield* Ref.make<ReadonlyMap<string | undefined, string>>(new Map())
    const gates = new Map<string | undefined, Semaphore.Semaphore>()
    const gateOf = (at: string | undefined) => {
      const known = gates.get(at)
      if (known !== undefined) return known
      const made = Semaphore.makeUnsafe(1)
      gates.set(at, made)
      return made
    }
    const checkedGitOnPathOf = (at: string | undefined, env: GitEnvironment) =>
      gateOf(at).withPermits(1)(
        Effect.gen(function* () {
          const known = (yield* Ref.get(gitsThatPassed)).get(at)
          if (known !== undefined) return known
          const git = yield* gitOnPath(at, environment.platform).pipe(
            Effect.provideService(FileSystem, files),
          )
          if (git === undefined)
            return yield* new SpawnError({
              command: "git",
              cause: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }),
              failure: { why: "programMissing" },
            })
          yield* checkGitVersion(env).pipe(
            Effect.provideService(GitSpawner, spawnsGit(spawner, git)),
          )
          yield* Ref.update(gitsThatPassed, (gits) => new Map(gits).set(at, git))
          return git
        }),
      )
    return {
      spawn: (args, options) =>
        Effect.gen(function* () {
          const at = pathOf(options.env, environment.platform)
          const git = yield* checkedGitOnPathOf(at, options.env)
          return yield* spawnsGit(spawner, git)
            .spawn(args, options)
            .pipe(
              Effect.tapErrorTag("SpawnError", () =>
                Ref.update(gitsThatPassed, (gits) => {
                  if (gits.get(at) !== git) return gits
                  const rest = new Map(gits)
                  rest.delete(at)
                  return rest
                }),
              ),
            )
        }),
    } satisfies GitSpawnerShape
  })

export const gitCliClient: Layer.Layer<
  GitClient,
  never,
  ProcessSpawner | FileSystem | Environment
> = Layer.effect(
  GitClient,
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const environment = yield* Environment
    return makeGitClient({
      git: yield* checkedGit(spawner, environment),
      files: yield* FileSystem,
      environment,
    })
  }),
)
