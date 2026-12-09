/**
 * GitClone's run, with the git Runbooks runs for it, each started through
 * GitClient (`start`) with an environment GitClient built. Every git it starts
 * runs with the run's environment, less a forge's token (`gitVariables`),
 * through `gitSpawnEnv`, so no fsmonitor
 * command runs (`core.fsmonitor=false`), a folder that only looks like a
 * repository is never opened as one (`safe.bareRepository=explicit`), and
 * git never waits on a prompt. A clone makes a new repository, with no
 * config of its own; a local checkout's git runs through `gitSpawnEnvIn`,
 * which reads the checkout's config first, so no hook, filter or other
 * command that config names runs.
 *
 * - A clone: the URL is checked first, then the folder it goes in, which
 *   the engine resolved inside the working folder. For a folder already
 *   there the run does what its answer to the block's question says
 *   (`TaskInput.answer`): delete it and clone in its place, or use it as
 *   it is, when it is a checkout of the same repository (`useExisting`).
 *   With no answer, it fails, deleting nothing. The clone is one `git clone`, or a sparse
 *   clone of one folder in several steps (`buildCloneSteps`), each
 *   streaming git's progress to the log.
 * - A local checkout: Git 2.38 or later, before any git runs in the
 *   folder, since an older git ignores `safe.bareRepository`. The folder
 *   must be the checkout's top folder, so the repository the engine
 *   registers is the checkout.
 * - Either way, the run says the branch the checkout is on, if any
 *   (`CheckedOut`).
 * - A run that holds a GitHub token for the repository's host asks GitHub
 *   for the ids of its owner and of the repository once the repository is
 *   there (`githubIds`): a clone from Git URL that sent the token, a folder
 *   used as it is, and a local checkout whose remote is on that host,
 *   whatever its scheme. An adopted checkout's clone reaches no host and
 *   asks none. Without a token, or when GitHub doesn't answer, the run
 *   gives no ids, and says why in its log when GitHub didn't answer.
 * - A clone from Git URL stops at the bounds a remote runbook's clone
 *   stops at: git is stopped at the first measure of the folder past
 *   CLONE_MAX_BYTES or CLONE_MAX_FILES, or holding a path too long to
 *   measure under, every step of a sparse clone included, and the folder
 *   is measured once more as git ends (`cloneBounds`). An adopted
 *   checkout's clone isn't measured: the person picked the checkout and
 *   can see its size, where a remote's is unknown until git has written
 *   it. The block's `timeLimit` stops every run at CLONE_DEADLINE_MS, an
 *   adoption's included.
 * - Either way, a repository with no commits fails the run, and a folder
 *   the run made is removed unless the run ends well: a failed, cancelled
 *   or timed-out clone, or one past a bound, leaves nothing to replace. A
 *   failed clone's folder is removed before the run fails, so a folder
 *   that can't be removed is named in the failure (`removedAfter`), and a
 *   stop during that removal waits for it. The one it keeps is the clone of
 *   a repository with no commits, Git URL's (`emptyClone`): the block's
 *   next run asks whether to create its default branch (`seeded`), which
 *   pushes one empty commit, as only the person chooses.
 * - A resumed session checks that the repository a done run made or took
 *   is still a checkout there, and still on the branch the run checked
 *   out (`checkResumed`), with the git a local checkout's run starts.
 */
import { Effect, Option, Predicate, Redacted, Ref, Stream } from "effect"
import {
  type GitCredentialRef,
  type ResumedCheck,
  type ResumedRun,
  type RunEnv,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import {
  boundText,
  type CloneBound,
  passedBound,
  tooLongText,
  watchBounds,
} from "@runbooks/core/domain/git/cloneBounds"
import { buildCloneSteps, normalizeRepoPath } from "@runbooks/core/domain/git/cloneSteps"
import { labelInside } from "@runbooks/core/relative-path"
import { SAFE_BARE_REPOSITORY_GIT_VERSION } from "@runbooks/core/domain/git/env"
import { type GitFailure, gitFailureOf } from "@runbooks/core/domain/git/failure"
import { tryNormalizeGitHubHost } from "@runbooks/core/domain/git/github-host"
import { tryNormalizeGitLabHost } from "@runbooks/core/domain/git/gitlab-host"
import {
  type GitRemoteUrl,
  gitRemoteOwnerRepo,
  gitRemoteWebHost,
  parseGitRemoteUrl,
} from "@runbooks/core/domain/git/remote-url"
import { tokensFor, variablesTokens } from "@runbooks/core/domain/git/token-host"
import { gitCredentialUsername, stripUrlCredentials } from "@runbooks/core/domain/git/url"
import { quoted } from "@runbooks/core/domain/vcs/forge-failure"
import { redactSecrets } from "@runbooks/core/domain/vcs/redact"
import {
  compareVersions,
  extractVersion,
  parseVersion,
} from "@runbooks/core/domain/prerequisites/version"
import {
  MAX_SHELL_WORD,
  namedWord,
  shellWord,
  unsafeShellWord,
} from "@runbooks/core/domain/exec/blockEnv"
import { deleteCheckoutInside, parentOf } from "@runbooks/core/domain/files/deleteInside"
import type { GitError, SpawnError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { LIMITS } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitClient, type GitEnvironment } from "@runbooks/core/services/GitClient"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { collectOutput, linesCut, wholeLines } from "@runbooks/core/services/ProcessSpawner"
import type { GitCloneReferenced } from "./block.ts"
import { isCloneUrl } from "./cloneFolder.ts"
import { FIELD, sourceOf, textOf } from "./fields.ts"
import { sshRemoteForSignIn, sshSignInNote } from "./sshUrl.ts"
import type { CloneFindings } from "./findings.ts"

/**
 * Its outputs: `clone_path` the repository's folder, `repo_owner` and
 * `repo_name` read from its URL or remote, `""` when they can't be, always
 * given; and `org_id` and `repo_id`, GitHub's numeric ids, given only when
 * a run asked GitHub for them (`githubIds`), else not at all, so a template
 * that guards on `hasKey` tells a lookup that gave none from one that gave
 * a value.
 */
export const OUTPUTS = {
  clone_path: { sensitive: false },
  repo_owner: { sensitive: false },
  repo_name: { sensitive: false },
  org_id: { sensitive: false },
  repo_id: { sensitive: false },
} as const

type OutputKey = keyof typeof OUTPUTS
export type CloneEvent = TaskEvent<OutputKey, CloneFindings>
type Event = CloneEvent
type GitEnv = Record<string, string | undefined>

/** How long a short git query (a version, a root, a remote) may take. */
const QUERY_TIMEOUT_MS = 30_000

const failed = (message: string) => new TaskFailed({ message })

/**
 * A path as a message names it: the runbook author's text, or the
 * repository's, so each control or invisible character in it is its code
 * point, and one past `MAX_SHELL_WORD` characters, a path no system opens,
 * is cut (`namedWord`).
 */
const namedPath = (path: string): string => namedWord(path, MAX_SHELL_WORD)

/**
 * What the system said of a path it could not use, as a message names a
 * path (`namedPath`): its reason holds the path, which the repository or the
 * author chose, so it is cut and its invisible characters are named too.
 */
const namedReason = (cause: unknown): string => namedPath(errorMessage(cause))

/**
 * The failure of a clone from Git URL into `folder` that holds more than
 * `bound` allows, naming the bound, or the path too long to measure under,
 * and what the person can do instead: clone less, with Repo Path, when
 * `repoPath` is none; or put a checkout in `folder` themselves and choose
 * Use existing, which takes the folder as it is, unmeasured. When the
 * folder could not be removed (`left` says so, where, and why), deleting it
 * comes first. The folder is the author's text: each control or invisible
 * character in it is named by its code point (`namedWord`).
 */
const pastBound = (
  bound: CloneBound,
  folder: string,
  repoPath: string | undefined,
  left: string | undefined,
) => {
  const passed =
    bound.kind === "tooLong"
      ? `The clone holds ${tooLongText(bound.path, folder)}, a path longer than this system opens, so Runbooks can't measure what is under it.`
      : `The clone passed ${boundText(bound.kind)}, the most Runbooks takes for one clone.`
  const useExisting = "run the block again and choose Use existing, which uses the folder as it is."
  if (left !== undefined) {
    const yours = `clone the repository into it yourself, ${useExisting}`
    return failed(
      `${passed} ${left} Delete it, then ${repoPath === undefined ? `set Repo Path to the one folder you need, to clone less; or ${yours}` : yours}`,
    )
  }
  const yours = `the repository into ${namedPath(folder)} yourself, then ${useExisting}`
  return failed(
    `${passed} ${repoPath === undefined ? `To clone less, set Repo Path to the one folder you need. Or clone ${yours}` : `Clone ${yours}`}`,
  )
}

/**
 * The variables gh and glab read a token from, for their own commands and
 * for the credential helper each installs (`gh auth git-credential`, `glab
 * auth git-credential`):
 *
 * - gh 2.104.0, `gh help environment`: GH_TOKEN and GITHUB_TOKEN for
 *   github.com and *.ghe.com, GH_ENTERPRISE_TOKEN and
 *   GITHUB_ENTERPRISE_TOKEN for a GitHub Enterprise Server host;
 * - glab 1.115.0, `glab auth login --help`: GITLAB_TOKEN,
 *   GITLAB_ACCESS_TOKEN and OAUTH_TOKEN ahead of its stored login, and
 *   CI_JOB_TOKEN in a GitLab CI job.
 */
const FORGE_TOKENS: ReadonlySet<string> = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN",
  "GITLAB_ACCESS_TOKEN",
  "OAUTH_TOKEN",
  "CI_JOB_TOKEN",
])

/**
 * The run's variables, for the git it starts: all but FORGE_TOKENS, by
 * name in capitals, as Windows reads them. A credential helper of the
 * person's may answer any host that asks with a token from its
 * environment, so a run's token would reach a host it isn't for. tokenFor
 * chooses the token among the run's variables, and the clone sends it to
 * its host only.
 */
const gitVariables = (env: RunEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env)
      .filter(([name]) => !FORGE_TOKENS.has(name.toUpperCase()))
      .map(([name, value]) => [name, Redacted.value(value)]),
  )

const log = (line: string): Event => ({ _tag: "Log", stream: "stdout", line })

/** How many of git's last lines on standard error a step's `hint` reads. */
const HINT_LINES = 20

/**
 * A git command that streams what it prints to the log, and fails the run
 * if git exits other than 0, with git's last line on standard error,
 * `quoted` (no control or format character, cut), and what `hint` makes of
 * why it failed, read from its last HINT_LINES lines (`gitFailureOf`): ssh's "Host key verification failed." comes
 * before git's own lines about access rights. Each line is `unsecret`ed
 * first: a host's `remote:` lines can echo the token the clone sent. Git is
 * stopped, with what it started, when the run is.
 */
const gitStep = (
  args: ReadonlyArray<string>,
  env: GitEnvironment,
  what: string,
  unsecret: (text: string) => string,
  hint: (failure: GitFailure) => string = () => "",
): Stream.Stream<Event, TaskFailed, GitClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const git = yield* GitClient
      const recent = yield* Ref.make<ReadonlyArray<string>>([])
      // The stream's scope closing stops git, unless it has ended.
      const running = yield* git
        .start(args, env)
        .pipe(
          Effect.mapError(() =>
            failed(`Runbooks could not start git to ${what}. Install Git and try again.`),
          ),
        )
      const lines = Stream.mapEffect(linesCut(running.output, LIMITS.maxLogLineLength), (cut) => {
        const line = unsecret(cut.line)
        return Effect.as(
          cut.source === "stderr" && line.trim() !== ""
            ? Ref.update(recent, (seen) => [...seen.slice(1 - HINT_LINES), line.trim()])
            : Effect.void,
          {
            _tag: "Log",
            stream: cut.source === "stdout" ? "stdout" : "stderr",
            line,
            cut: cut.cut,
          } satisfies Event,
        )
      })
      const end = Stream.unwrap(
        Effect.gen(function* () {
          const code = yield* running.exitCode
          if (code === 0) return Stream.empty
          const seen = yield* Ref.get(recent)
          const last = quoted(seen.at(-1) ?? "", undefined)
          // git's line, ended as a sentence, so a hint after it reads as the next one.
          const said = last === "" ? "." : `: ${last}${/[.!?…]$/.test(last) ? "" : "."}`
          return Stream.fail(
            new TaskFailed({
              message: `git could not ${what} (exit ${code})${said}${hint(gitFailureOf({ stderr: seen.join("\n") }))}`,
              exitCode: code,
            }),
          )
        }),
      )
      return Stream.concat(lines, end)
    }),
  )

/** What a short git command printed on standard output, by line, and how it exited. */
const gitQuery = (args: ReadonlyArray<string>, env: GitEnvironment) =>
  Effect.gen(function* () {
    const proc = yield* (yield* GitClient).start(args, env)
    const { exitCode, stdout, stderr } = yield* collectOutput(proc, QUERY_TIMEOUT_MS)
    return {
      exitCode,
      stdout: stdout.map((line) => line.trim()),
      stderr: stderr.map((line) => line.trim()),
    }
  }).pipe(Effect.scoped)

/**
 * How many lines git lists on standard output for `args`, counted as they
 * come, none held; undefined when git fails, can't be started, prints a
 * line longer than MAX_WHOLE_LINE_CHARS, or doesn't end in
 * QUERY_TIMEOUT_MS, as a `git status` doesn't while it reads a FIFO a
 * checkout's `core.excludesFile` names. That git is then stopped.
 */
const listed = (args: ReadonlyArray<string>, env: GitEnvironment) =>
  Effect.gen(function* () {
    const proc = yield* (yield* GitClient).start(args, env)
    const count = yield* Stream.runFold(
      wholeLines(proc.output),
      () => 0,
      (counted, line) => (line.source === "stdout" && line.line !== "" ? counted + 1 : counted),
    )
    return (yield* proc.exitCode) === 0 ? count : undefined
  }).pipe(
    Effect.timeout(QUERY_TIMEOUT_MS),
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  )

/** How many files the repository tracks, as git lists them. */
const trackedFiles = (folder: string, env: GitEnvironment) =>
  listed(["-C", folder, "ls-files"], env)

/** `: 1 file`, `: 4 files`, or nothing for a count git didn't give. */
const counted = (files: number | undefined): string =>
  files === undefined ? "" : `: ${files} ${files === 1 ? "file" : "files"}`

/** Whether HEAD names a commit: false for a repository nobody has pushed to. */
const hasCommits = (folder: string, env: GitEnvironment) =>
  gitQuery(["-C", folder, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], env).pipe(
    Effect.map(({ exitCode }) => exitCode === 0),
    Effect.mapError(() => failed(`Runbooks could not ask git about ${namedPath(folder)}.`)),
  )

/** The branch HEAD names: `""` when it is detached, undefined when git can't say. */
const branchOf = (folder: string, env: GitEnvironment) =>
  gitQuery(["-C", folder, "branch", "--show-current"], env).pipe(
    Effect.map(({ exitCode, stdout }) =>
      exitCode === 0 ? (stdout.find((l) => l !== "") ?? "") : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  )

/**
 * How many entries `git status` lists in the checkout, each a file changed,
 * staged or not tracked; undefined when git can't say, as when a filter
 * the checkout's config names would have to run. It runs with the env the
 * run's other git there runs with, as the app's status of a repository
 * does, and with no optional locks, so git doesn't write the checkout's
 * index as it looks.
 */
const changedFiles = (folder: string, env: GitEnvironment) =>
  listed(
    ["-C", folder, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=normal"],
    env,
  )

/** What the run says of the branch its checkout is on (`CheckedOut`): nothing on a detached HEAD, a tag's or a commit's, or when git can't say. */
const checkedOutEvents = (branch: string | undefined): ReadonlyArray<Event> =>
  branch === undefined || branch === "" ? [] : [{ _tag: "CheckedOut", branch }]

/**
 * The branch `folder`'s checkout is on, as the run says it (`CheckedOut`),
 * which the blocks that name its repository get: a GitPullRequest's empty
 * Base Branch is it, as today's was the ref the clone checked out.
 */
const branchCheckedOut = (folder: string, env: GitEnvironment) =>
  Effect.map(branchOf(folder, env), checkedOutEvents)

/** The failure for a repository with no commits, naming the branch its HEAD waits for. */
const noCommits = (folder: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const branch = yield* branchOf(folder, env)
    return failed(
      `The repository has no commits yet. Push a first commit to its default branch${branch ? ` (${namedPath(branch)})` : ""}, then run this block again.`,
    )
  })

/**
 * The failure of a clone from Git URL of a repository with no commits,
 * whose clone the run keeps in `folder` (`emptyClone`), naming the branch
 * its HEAD waits for: the block's next run asks whether to create it.
 */
const keptEmpty = (folder: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const branch = yield* branchOf(folder, env)
    return failed(
      `The repository has no commits yet, so it has no branch to check out. Its empty clone stays at ${namedPath(folder)}: run the block again to create its default branch${branch ? ` (${namedPath(branch)})` : ""} with one empty commit, or push a first commit to it yourself and choose Delete & Clone.`,
    )
  })

/** Owner and name, `""` each when `url` names none. */
const ownerAndName = (url: string | undefined) => {
  const parsed = url === undefined ? undefined : gitRemoteOwnerRepo(url)
  return { repo_owner: parsed?.owner ?? "", repo_name: parsed?.repo ?? "" }
}

/** The outputs a run always gives: the folder and the owner and name its URL or remote names. */
const outputEvents = (
  outputs: Readonly<Record<Exclude<OutputKey, "org_id" | "repo_id">, string>>,
): ReadonlyArray<Event> =>
  Object.entries(outputs).map(([key, value]) => ({
    _tag: "Output",
    key: key as OutputKey,
    value,
  }))

/**
 * GitHub's numeric ids of the repository `url` names, as the outputs
 * `org_id` (its owner's) and `repo_id`, which a URL doesn't give: asked of
 * GitHub's API with `auth`'s token, only when `auth` is a GitHub token for
 * the host the URL names, the one it was sent to. With no such token, or
 * when GitHub gives no answer, the ids are left out and not made up: a
 * template that tests for them with `hasKey` skips them. The repository is
 * already there and isn't failed for ids, so the log says why none came.
 */
const githubIds = (
  url: string,
  auth: CloneAuth | undefined,
): Effect.Effect<ReadonlyArray<Event>, never, GitHubClient> => {
  const named = gitRemoteOwnerRepo(url)
  if (auth === undefined || auth.provider !== "github" || named === undefined)
    return Effect.succeed([])
  return Effect.gen(function* () {
    const github = yield* GitHubClient
    const { id, ownerId } = yield* github.getRepo(auth.token, named.owner, named.repo, auth.host)
    return [
      { _tag: "Output", key: "org_id", value: String(ownerId) },
      { _tag: "Output", key: "repo_id", value: String(id) },
    ] satisfies ReadonlyArray<Event>
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed([
        log(
          `GitHub didn't give the ids of this repository, so org_id and repo_id are not given: ${quoted(error.message, auth.token)}`,
        ),
      ]),
    ),
  )
}

/**
 * `githubIds` of the repository `url` names, as the block's own token for
 * its host (`tokenFor`, over the remotes `over` says) finds it: for the
 * runs that send no token to git, a checkout's and a folder used as it is.
 * A block with two tokens for the host, which fails a clone, gets no ids.
 */
const githubIdsOf = (
  url: string | undefined,
  input: CloneInput,
  over: "https" | "any",
): Effect.Effect<ReadonlyArray<Event>, never, GitHubClient> =>
  url === undefined
    ? Effect.succeed([])
    : tokenFor(url, input, over).pipe(
        Effect.flatMap(({ auth }) => githubIds(url, auth)),
        Effect.orElseSucceed((): ReadonlyArray<Event> => []),
      )

/** The keys of GitClone's question's choices (`gitClone.question`). */
type CloneAnswer = "seed" | "delete" | "use"

/** What GitClone's run gets: its `clone` path, its question's answer and the git credential `gitAuthId` names. */
type CloneInput = TaskInput<"clone", CloneAnswer, GitCloneReferenced>

/** The token a clone sends, as whom, the host it is for, and the provider it is from. */
interface CloneAuth {
  readonly token: string
  readonly username: string
  readonly host: string
  readonly provider: "github" | "gitlab"
}

/**
 * The token the clone of an https `url` sends, and a default branch's push
 * (`seeded`) with it, by the rule `variablesTokens` gives: the git
 * credential the block names, only when it is for the URL's host, and
 * never a variable's in its place; else the GitHub or GitLab token among
 * the run's variables that is for the URL's host. Both for it fails the
 * run: which login is meant only `gitAuthId` says. The provider decides
 * the user name, never the host. `note` says why no token goes, when the
 * block named a login or has a token. `over` says which remotes a token
 * goes with: a clone sends one only over https, `"https"`; GitHub's API,
 * which a lookup of ids asks, is https whatever the remote's scheme, so a
 * lookup takes the host of any remote, `"any"`. The host is the web host
 * (`gitRemoteWebHost`): an https URL's own, port and all, and an ssh URL's
 * without the port, which is ssh's, not the web server's.
 */
const tokenFor = (
  url: string,
  input: CloneInput,
  over: "https" | "any" = "https",
): Effect.Effect<{ readonly auth?: CloneAuth; readonly note?: string }, TaskFailed> => {
  const remote = parseGitRemoteUrl(url)
  if (remote === undefined || (over === "https" && (remote.scpLike || remote.scheme !== "https")))
    return Effect.succeed({})
  const host = gitRemoteWebHost(url)
  if (host === undefined) return Effect.succeed({})
  const named = input.gitCredential
  if (named !== undefined) {
    const { provider } = named
    const bound =
      provider === "github"
        ? tryNormalizeGitHubHost(named.host)
        : provider === "gitlab"
          ? tryNormalizeGitLabHost(named.host)
          : undefined
    if ((provider === "github" || provider === "gitlab") && bound === host)
      return Effect.succeed({
        auth: {
          token: Redacted.value(named.token),
          username: gitCredentialUsername(provider),
          host,
          provider,
        },
      })
    return Effect.succeed({
      note: `The clone sends no token: ${named.block}, which gitAuthId names, signs in to ${bound ?? quoted(named.host, undefined)}, not ${quoted(host, undefined)}.`,
    })
  }
  const tokens = variablesTokens(input.env, input.envSources)
  const sent = tokensFor(tokens, () => host)
  const [one, two] = sent
  if (two !== undefined)
    return Effect.fail(
      failed(
        `${one?.variable} and ${two.variable} are both for ${host}, so the clone can't tell which to send. Name the block that signs in to ${host} in \`gitAuthId\`, then run this block again.`,
      ),
    )
  if (one !== undefined)
    return Effect.succeed({
      auth: {
        token: Redacted.value(one.token),
        username: gitCredentialUsername(one.provider),
        host,
        provider: one.provider,
      },
    })
  return Effect.succeed(
    tokens.length === 0
      ? {}
      : {
          note: `The clone sends no token: ${tokens.map((token) => `${token.variable} is ${token.isFor}`).join(", and ")}.`,
        },
  )
}

/** Whether ssh refused the host, whose key isn't known (hostKeyHint). Each kind is named, so a new one fails the build here. */
const isHostKeyNotTrusted = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "hostKeyNotTrusted":
      return true
    case "stoppedByRunbooks":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "sparseUnsupported":
    case "other":
      return false
  }
}

/** Whether Runbooks stopped git, whose sentence is then its own. Each kind is named, so a new one fails the build here. */
const isStoppedByRunbooks = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "stoppedByRunbooks":
      return true
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "sparseUnsupported":
    case "other":
      return false
  }
}

/** Whether git won't open a checkout another user owns. Each kind is named, so a new one fails the build here. */
const isDubiousOwnership = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "dubiousOwnership":
      return true
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "branchExists":
    case "objectsMissing":
    case "sparseUnsupported":
    case "other":
      return false
  }
}

/**
 * What to do when the clone of an adopted checkout fails as git packs its
 * objects. The likely cause is that the checkout's upload-pack couldn't
 * read an object its commits name, which the log names, as in a partial
 * clone with no sign of one; any failure to index the pack ends the same
 * way, so the hint says likely.
 */
const lackingHint = (failure: GitFailure): string => {
  switch (failure.kind) {
    case "objectsMissing":
      return " The likely cause: the checkout lacks an object its commits name, as a partial clone does, or can't read one, which the log then names. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL."
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "sparseUnsupported":
    case "other":
      return ""
  }
}

/**
 * ssh's "Host key verification failed." gives no remedy, so the failure
 * says how to trust the host, as today's app does. The URL's host is
 * whatever was typed, so the command quotes it (`shellWord`), and names
 * `<host>` for one that can't be pasted (`unsafeShellWord`).
 */
const hostKeyHint = (url: string) => (failure: GitFailure) => {
  if (!isHostKeyNotTrusted(failure)) return ""
  const remote = parseGitRemoteUrl(url)
  const host = remote?.hostname.replace(/^\[(.*)\]$/, "$1")
  // Digits only: parseGitRemoteUrl takes a port from the URL parser or as `\d{1,5}`.
  const port = remote?.port
  const target =
    host && unsafeShellWord(host) === undefined
      ? `${port ? `-p ${port} ` : ""}${shellWord(host)}`
      : "<host>"
  return ` The SSH host key for ${remote?.host || "<host>"} isn't trusted yet. Add it to known_hosts, then clone again: ssh-keyscan ${target} >> ~/.ssh/known_hosts`
}

/** Whether the host refused the clone's access: ssh's key, or the credentials it sent. Each kind is named, so a new one fails the build here. */
const isAccessRefused = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "hostKeyNotTrusted":
    case "authenticationRefused":
      return true
    case "stoppedByRunbooks":
    case "stalled":
    case "unreachable":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "sparseUnsupported":
    case "other":
      return false
  }
}

/**
 * An SSH `url` on the host of the git credential the block names sends that
 * sign-in nothing: ssh uses the person's keys. So a clone it fails for
 * access says so, and to use the HTTPS URL, as the form's note under the
 * URL box does.
 */
const signInHint = (url: string, named: GitCredentialRef | undefined) => (failure: GitFailure) => {
  if (named === undefined || !isAccessRefused(failure)) return ""
  if (named.provider !== "github" && named.provider !== "gitlab") return ""
  const host =
    named.provider === "github"
      ? tryNormalizeGitHubHost(named.host)
      : tryNormalizeGitLabHost(named.host)
  return host !== undefined && sshRemoteForSignIn(url, host) !== undefined
    ? ` ${sshSignInNote(named.provider)}`
    : ""
}

/**
 * Deletes `folder`, the folder in the clone's way or the one a failed clone
 * leaves, while it is inside the working folder, its `.git` first
 * (`deleteCheckoutInside`), with what to tell the person if it can't.
 */
const deleteCheckout = (folder: string, working: string) =>
  deleteCheckoutInside(folder, working).pipe(
    Effect.catchTags({
      PathTraversalError: () =>
        Effect.fail(
          failed(
            `Runbooks deleted nothing: ${namedPath(folder)} now leads out of ${namedPath(working)} through a symbolic link, or the links on its way can't be followed.`,
          ),
        ),
      GitAsideError: ({ cause }) =>
        Effect.fail(
          failed(
            `Runbooks deleted nothing: it could not move ${namedPath(folder)}/.git aside, which goes first: ${namedReason(cause)}.`,
          ),
        ),
      FileWriteError: ({ cause }) =>
        Effect.fail(
          failed(
            `Runbooks could not delete all of ${namedPath(folder)}: ${namedReason(cause)}. Part of it may be deleted already, but its .git went first, so it is no longer a checkout Use existing would take. Delete what is left, or run the block again to delete it once it can be deleted.`,
          ),
        ),
    }),
  )

/**
 * Makes `folder`, empty, for the clone, so the run knows the folder it
 * would delete on failure is the one it made: a folder already there by
 * now, though the run found none or deleted it, is someone else's, and
 * the run fails, deleting nothing. Its own folder is made on its own, not
 * `recursive`, which would take one already there; the folders it is in
 * are made as git would make them. Once made, it must still be inside the
 * working folder, every link followed, or the run clones nothing.
 */
const madeAnew = (folder: string, working: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const couldNot = ({ cause }: { readonly cause: unknown }) =>
      Effect.fail(
        failed(`Runbooks could not make ${namedPath(folder)} to clone into: ${namedReason(cause)}`),
      )
    yield* fs.mkdir(parentOf(folder), { recursive: true }).pipe(Effect.catch(couldNot))
    yield* fs
      .mkdir(folder)
      .pipe(
        Effect.catch((error) =>
          Predicate.hasProperty(error.cause, "code") && error.cause.code === "EEXIST"
            ? Effect.fail(
                failed(
                  `${namedPath(folder)} is there again: something made it after the run looked, so it isn't the run's to clone into or delete. Runbooks deleted nothing. Run the block again to say what to do with it.`,
                ),
              )
            : couldNot(error),
        ),
      )
    if (!(yield* fs.isContainedInReal(folder, working)))
      return yield* failed(
        `Runbooks cloned nothing: ${namedPath(folder)} now leads out of ${namedPath(working)} through a symbolic link, or the links on its way can't be followed.`,
      )
  })

/**
 * Deletes `folder` when the run's scope closes, unless `settled` says the
 * run kept it, having ended well, or removed it as it failed
 * (`removedAfter`): what a cancelled or timed-out run made, which no
 * message can tell of. It deletes as `deleteCheckout` does. The run made it
 * (`madeAnew`) just before, so it deletes only what this run made. It runs
 * after the git the run started has stopped, since the scope releases what
 * it acquired last first.
 */
const removeUnlessSettled = (folder: string, working: string, settled: Ref.Ref<boolean>) =>
  Effect.addFinalizer(() =>
    Effect.flatMap(Ref.get(settled), (isSettled) =>
      isSettled ? Effect.void : Effect.ignore(deleteCheckout(folder, working)),
    ),
  )

/**
 * Fails with a clone's failure, the bound it passed (`pastBound`) or
 * another, once `folder`, the folder the run made, is deleted as
 * `deleteCheckout` deletes it. The stream that failed has released what it
 * acquired by then, so its git has stopped. A folder that can't be deleted
 * is still there, in whole or in part, so the message says so, where, and
 * why, and to delete it, before what the person can do instead of a clone
 * past a bound. The folder is the author's text, and the system's reason
 * names paths in it that the repository chose: each control or invisible
 * character in either is named by its code point (`namedWord`).
 */
const removedAfter = (
  failure: TaskFailed | CloneBound,
  folder: string,
  working: string,
  repoPath: string | undefined,
) =>
  Effect.flatMap(
    Effect.match(deleteCheckoutInside(folder, working), {
      onSuccess: () => undefined,
      onFailure: (refused) => {
        const why =
          refused._tag === "PathTraversalError"
            ? `it now leads out of ${namedPath(working)} through a symbolic link, or the links on its way can't be followed`
            : refused._tag === "GitAsideError"
              ? `its .git, which goes first, could not be moved aside: ${namedReason(refused.cause)}`
              : namedReason(refused.cause)
        return `Runbooks could not remove ${namedPath(folder)}, so it is still there, in whole or in part: ${why}.`
      },
    }),
    (left) => {
      if (!(failure instanceof TaskFailed))
        return Effect.fail(pastBound(failure, folder, repoPath, left))
      if (left === undefined) return Effect.fail(failure)
      return Effect.fail(
        new TaskFailed({
          message: `${failure.message} ${left} Delete it yourself.`,
          ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
        }),
      )
    },
  )

const clone = (
  input: CloneInput,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const url = textOf(input.values, FIELD.gitUrl)
      const shown = stripUrlCredentials(url)
      if (!isCloneUrl(url))
        return yield* failed(
          `${shown ? `"${shown}"` : "The Git URL"} isn't a git URL Runbooks clones: use https://host/owner/repo or git@host:owner/repo.git.`,
        )
      const ref = textOf(input.values, FIELD.ref)
      if (ref.startsWith("-"))
        return yield* failed(`The ref "${ref}" can't start with "-": a git ref never does.`)
      const repoPath = normalizeRepoPath(textOf(input.values, FIELD.repoPath))
      if (repoPath._tag === "Failure")
        return yield* failed(
          "The Repo Path must be a folder inside the repository, relative to its root, such as modules/vpc: not an absolute path, and with no .. part.",
        )
      const folder = input.paths.clone
      const adopting = textOf(input.values, FIELD.adoptCheckout)
      const fs = yield* FileSystem
      const there = yield* fs.exists(folder)
      if (there) {
        const choice = Option.getOrUndefined(input.answer)
        if (choice === undefined)
          return yield* failed(
            `${namedPath(folder)} is already there. Run the block again and choose Delete & Clone, to delete it and clone in its place, or Use existing, to use it as it is; or set Local Path to another folder.`,
          )
        if (choice === "use")
          return adopting === ""
            ? useExisting(input, folder, url)
            : Stream.concat(
                Stream.make(
                  log(
                    `Adopt Checkout (${namedPath(adopting)}) is left aside: Use existing uses the folder already there, as it is, and adopts nothing.`,
                  ),
                ),
                useExisting(input, folder, url),
              )
        if (choice === "seed")
          return adopting === ""
            ? seeded(input, folder, url)
            : Stream.concat(
                Stream.make(
                  log(
                    `Adopt Checkout (${namedPath(adopting)}) is left aside: Create default branch finishes the empty clone already there, and adopts nothing.`,
                  ),
                ),
                seeded(input, folder, url),
              )
      } else if (Option.contains(input.answer, "seed"))
        return yield* failed(
          `${namedPath(folder)} is gone, and with it the empty clone Create default branch was to finish: Runbooks pushed nothing. Run the block again to clone.`,
        )
      // The checkout it adopts passes its checks before anything is deleted.
      const adopted = adopting === "" ? undefined : yield* adoptable(input, adopting, folder, url)
      // A clone from Git URL sends the token for its host only, chosen before anything is
      // deleted. An adopted checkout's clone reaches no host: it needs none.
      const { auth, note } = adopted === undefined ? yield* tokenFor(url, input) : {}
      // Checked again here, at the delete, not only as the run started.
      if (there) yield* deleteCheckout(folder, input.roots.working)
      const steps = buildCloneSteps(adopted === undefined ? url : adopting, folder, {
        ...(ref ? { ref } : {}),
        ...(repoPath.success !== undefined ? { repoPath: repoPath.success } : {}),
        ...(adopted === undefined ? {} : { local: true }),
      })
      if (steps._tag === "Failure") return yield* failed(steps.failure.stderr)

      const inherited = gitVariables(input.env)
      // A clone from Git URL sends the user's ssh command. An adopted checkout's clone reaches no
      // host: it needs none.
      // git's words without the token sent, which a host can echo, as GitPullRequest's are:
      // with no token, still without a registered one, a known token shape or a header's.
      const unsecret = (text: string) => redactSecrets(text, auth === undefined ? [] : [auth.token])
      const env = yield* (yield* GitClient).environment(
        inherited,
        adopted === undefined
          ? {
              sshCommandFrom: input.roots.working,
              auth: {
                url,
                ...(auth === undefined ? {} : { token: auth.token, username: auth.username }),
              },
            }
          : {},
      )
      // An adopted checkout's clone runs as a clone from Git URL does. The one git that reads the
      // checkout is the upload-pack it starts there, which gets no command-scope config (git
      // drops it for a local repository's upload-pack), and runs no command the checkout's own
      // config names (cli.test plants one of each), but `remote.<name>.uploadpack` to fetch what
      // a partial clone lacks on a git without CVE-2024-32004's fix: isPartialClone refuses a
      // partial clone, and checkedOut a checkout another user owns.
      const settled = yield* Ref.make(false)
      yield* madeAnew(folder, input.roots.working)
      yield* removeUnlessSettled(folder, input.roots.working, settled)

      const cloned = Stream.concat(
        Stream.make(
          ...(note === undefined ? [] : [log(note)]),
          adopted === undefined
            ? log(
                `Cloning ${shown} into ${namedPath(folder)}${auth ? `, with the token for ${auth.host}` : ""}`,
              )
            : log(
                `Adopting the checkout at ${namedPath(adopting)}, a checkout of ${shown}: cloning its commits into ${namedPath(folder)}, with no network. ${
                  adopted.changes === undefined
                    ? "Changes not committed there, if any, aren't cloned: they stay there."
                    : adopted.changes === 0
                      ? "Nothing in it changed since its last commit."
                      : adopted.changes === 1
                        ? "1 file changed or not tracked there isn't cloned: it stays there."
                        : `${adopted.changes} files changed or not tracked there aren't cloned: they stay there.`
                }`,
              ),
        ),
        Stream.flatMap(
          Stream.fromIterable(steps.success),
          (step) =>
            step.skipIfNoCommits
              ? Stream.unwrap(
                  Effect.map(hasCommits(folder, env), (has) =>
                    has
                      ? gitStep(step.args, env, "check out the repository", unsecret)
                      : Stream.empty,
                  ),
                )
              : gitStep(
                  step.args,
                  env,
                  adopted === undefined ? `clone ${shown}` : `clone ${namedPath(adopting)}`,
                  unsecret,
                  adopted === undefined
                    ? (failure) =>
                        hostKeyHint(url)(failure) + signInHint(url, input.gitCredential)(failure)
                    : lackingHint,
                ),
          { concurrency: 1 },
        ),
      )
      // Pushes and pull requests go to Git URL's repository, not to the checkout on disk.
      const pointed =
        adopted === undefined
          ? Stream.empty
          : Stream.concat(
              Stream.make(
                log(
                  `Pointing the clone's origin at ${adopted.origin.url}, the checkout's remote ${adopted.origin.name}.`,
                ),
              ),
              gitStep(
                ["-C", folder, "remote", "set-url", "--", "origin", adopted.origin.url],
                env,
                "point the clone's origin",
                unsecret,
              ),
            )
      // A clone from Git URL: whichever ends first, git, or a measure of the folder past a bound,
      // which stops git and fails with the bound, for removedAfter to word. An adopted checkout's
      // clone isn't measured: the person picked the checkout and can see its size, where a
      // remote's is unknown until git has written it.
      const watched =
        adopted === undefined
          ? Stream.interruptWhen(
              Stream.concat(cloned, pointed),
              Effect.flatMap(watchBounds(folder), Effect.fail),
            )
          : Stream.concat(cloned, pointed)
      const done = Stream.unwrap(
        Effect.gen(function* () {
          // A clone from Git URL that ends between two measures is measured once more.
          const passed = adopted === undefined ? yield* passedBound(folder) : Option.none()
          if (Option.isSome(passed)) return yield* Effect.fail(passed.value)
          if (!(yield* hasCommits(folder, env))) {
            if (adopted !== undefined) return yield* yield* noCommits(folder, env)
            // Kept, not removed: the block's next run asks to create its default branch.
            yield* Ref.set(settled, true)
            return yield* yield* keptEmpty(folder, env)
          }
          if (adopted !== undefined) {
            const lacking = yield* unwritten(folder, env)
            if (lacking === undefined)
              return yield* failed(
                `Runbooks could not check that the clone of ${namedPath(adopting)} checked out every file: git could not list the files missing from ${namedPath(folder)}.`,
              )
            if (lacking > 0)
              return yield* failed(
                `The clone of ${namedPath(adopting)} lacks ${lacking === 1 ? "1 file" : `${lacking} files`} its commits name: the checkout lacks their objects, as a partial clone does, so its clone can't check them out. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL.`,
              )
          }
          const files = yield* trackedFiles(folder, env)
          const branch = yield* branchCheckedOut(folder, env)
          // Before the clone settles, so a stop during the lookup still removes it.
          const ids = yield* githubIds(url, auth)
          yield* Ref.set(settled, true)
          const inWorkingFolder = labelInside(input.roots.working, folder)
          const found: CloneFindings = {
            ...(files === undefined ? {} : { files }),
            path: folder,
            ...(inWorkingFolder === undefined ? {} : { inWorkingFolder }),
          }
          return Stream.fromIterable([
            log(`Clone complete${counted(files)}.`),
            ...outputEvents({ clone_path: folder, ...ownerAndName(url) }),
            ...ids,
            ...branch,
            { _tag: "Findings", findings: found } satisfies Event,
          ])
        }),
      )
      // A clone that fails is removed before the run says why, so the message can say so if not.
      // A stop waits for the removal: once settled, the finalizer removes nothing, so a removal
      // stopped part of the way would leave the folder, and no message would say so. One settled
      // already is the empty clone the run keeps (`keptEmpty`).
      return Stream.catch(Stream.concat(watched, done), (error) =>
        Stream.fromEffect(
          Effect.uninterruptible(
            Effect.flatMap(Ref.getAndSet(settled, true), (kept) =>
              kept && error instanceof TaskFailed
                ? Effect.fail(error)
                : removedAfter(error, folder, input.roots.working, repoPath.success),
            ),
          ),
        ),
      )
    }),
  )

/**
 * The checkout a clone adopts (`FIELD.adoptCheckout`), anywhere on the
 * person's machine, checked before anything is deleted or cloned:
 *
 * - a full path, as only the person sets it, in the window;
 * - not the clone's folder, inside it, or around it, either way once
 *   links are followed: Delete & Clone deletes only the clone's folder,
 *   so never the checkout, and the clone writes nothing in the checkout;
 * - a local checkout's checks (`checkedOut`), its config read first, so
 *   no git that runs there runs a hook, filter or other command it names;
 * - a remote, as its own config stores it, that names Git URL's
 *   repository (`sameRepository`), as Use existing asks.
 *
 * It gives the remote the clone's origin takes: the checkout's remote that names Git URL's repository, its
 * origin when that one does, with its URL's credentials left out, never
 * another remote of the checkout's, which may be a path on disk or another
 * host; and how many files `git status` lists there, which the clone
 * leaves behind.
 */
const adoptable = (input: TaskInput<"clone">, source: string, folder: string, url: string) =>
  Effect.gen(function* () {
    const shown = stripUrlCredentials(url)
    if (!/^(?:[/\\]|[A-Za-z]:[/\\])/.test(source))
      return yield* failed(
        `Adopt Checkout takes a checkout's full path on this machine, such as /Users/you/src/infra, not ${namedPath(source)}.`,
      )
    const fs = yield* FileSystem
    const [real, into] = yield* Effect.all([
      fs.canonicalPath(source),
      fs.canonicalPath(folder),
    ]).pipe(
      Effect.mapError((error) =>
        failed(
          `Runbooks can't follow the links in ${namedPath(source)} or ${namedPath(folder)}, so it can't tell that the clone stays out of the checkout: ${namedReason(error.cause)}`,
        ),
      ),
    )
    if (overlaps(real, into))
      return yield* failed(
        `Runbooks can't adopt ${namedPath(source)} into ${namedPath(folder)}: one is in the other, and a clone never deletes or writes anything in the checkout it adopts. Set Local Path to another folder.`,
      )
    const env = yield* checkedOut(source, gitVariables(input.env), {
      written: source,
      where: "",
      using: "Adopting a checkout",
      notCheckout: "",
      notTop: "Set Adopt Checkout to its top folder.",
    })
    if (yield* isPartialClone(source, env))
      return yield* failed(
        `${namedPath(source)} is a partial clone, such as a sparse clone, that lacks files its commits name, and a clone of it would lack them too. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL.`,
      )
    const remotes = yield* storedRemotes(source, env)
    // Its origin when that names the repository, as it usually does.
    const naming = remotes.filter((remote) => sameRepository(remote.url, url))
    const named = naming.find((remote) => remote.name === "origin") ?? naming[0]
    if (named === undefined) {
      const urls = remotes.map((remote) => stripUrlCredentials(remote.url))
      const found =
        urls.length === 0
          ? "it has no remote"
          : `its ${urls.length === 1 ? "remote is" : "remotes are"} ${urls.join(", ")}`
      return yield* failed(
        `${namedPath(source)} isn't a checkout of ${shown}: ${found}. Adopt a checkout of the repository Git URL names, or empty Adopt Checkout to clone from Git URL.`,
      )
    }
    return {
      origin: { name: named.name, url: stripUrlCredentials(named.url) },
      changes: yield* changedFiles(source, env),
    }
  })

/**
 * Whether either of two paths, each with its links followed, is the other
 * or in it, with either separator, and case aside, as macOS's and Windows'
 * file systems take it: on a file system that tells case apart, two
 * folders that differ only in case read as one, which only refuses more.
 */
const overlaps = (a: string, b: string): boolean => {
  const [x = "", y = ""] = [a, b].map((path) => path.replace(/[/\\]+$/, "").toLowerCase())
  const inside = (inner: string, outer: string) =>
    inner === outer || inner.startsWith(`${outer}/`) || inner.startsWith(`${outer}\\`)
  return inside(x, y) || inside(y, x)
}

/**
 * Whether the checkout is a partial clone: it lacks objects it fetches
 * when it needs them. The upload-pack a `--no-local` clone runs there
 * would fetch them from its promisor remote, with the checkout's own
 * config, its `remote.<name>.uploadpack` command among it, which git
 * runs, and command-scope config can't override (`repoCommandOverrides`):
 * a git without CVE-2024-32004's fix (2.45.1, and the same fix in 2.39.4
 * to 2.44.1, or a distribution's backport) does, `GIT_NO_LAZY_FETCH` or
 * not; a git with it fetches nothing, and the clone fails. So this
 * refusal, before any clone, is what keeps an older git from running it.
 * Either of two says so:
 *
 * - the config git reads there, every file of it, as git reads it: the
 *   checkout's own, the files it includes (`include.path`), its worktree's
 *   (`config.worktree`) and the user's, naming a promisor remote
 *   (`promisorConfig`);
 * - a pack fetched from a promisor remote, which git marks with a
 *   `.promisor` file beside it, in `objects/pack`, whatever the config says.
 *
 * A clone of a checkout that lacks objects with no sign of it fails as
 * git packs them (`lackingHint`), or, should one get through, once it
 * checks out (`unwritten`).
 */
const isPartialClone = (folder: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    if (yield* promisorConfig(folder, env)) return true
    return yield* promisorPacks(folder, env)
  })

/**
 * Whether the config git reads in `folder` names a promisor remote, as git
 * finds one to fetch from: an `extensions.partialClone` or a
 * `remote.<name>.partialCloneFilter`, each whatever its value, or a
 * `remote.<name>.promisor` git reads as true. git reads those booleans
 * itself (`--type=bool`): `2`, `0x1`, `-1` and `On` are true as well, an
 * empty value is false, and one that is neither fails the run.
 */
const promisorConfig = (folder: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const keys = (args: ReadonlyArray<string>) =>
      gitQuery(["-C", folder, "config", ...args], env).pipe(
        Effect.mapError(() =>
          failed(`Runbooks could not ask git about the config of ${namedPath(folder)}.`),
        ),
        Effect.flatMap(({ exitCode, stdout, stderr }) => {
          // git config exits 1 when no key matches.
          if (exitCode === 1) return Effect.succeed([])
          if (exitCode !== 0) {
            // The checkout's config value, in git's words, is the checkout's text.
            const said = quoted(stderr.filter((line) => line !== "").at(-1) ?? "", undefined)
            return Effect.fail(
              failed(
                `git could not read the config of ${namedPath(folder)} (exit ${exitCode})${said ? `: ${said}` : ""}.`,
              ),
            )
          }
          return Effect.succeed(stdout)
        }),
      )
    const named = yield* keys([
      "--get-regexp",
      "^(extensions\\.partialclone|remote\\..*\\.partialclonefilter)$",
    ])
    if (named.length > 0) return true
    // `<key> true` or `<key> false`, as git reads each value.
    const promisors = yield* keys(["--type=bool", "--get-regexp", "^remote\\..*\\.promisor$"])
    return promisors.some((line) => line.endsWith(" true"))
  })

/** Whether the checkout's `objects/pack` holds a pack a promisor remote sent (`*.promisor`). */
const promisorPacks = (folder: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const cant = `Runbooks could not look for a partial clone's packs in ${namedPath(folder)}`
    const { exitCode, stdout } = yield* gitQuery(
      ["-C", folder, "rev-parse", "--path-format=absolute", "--git-path", "objects/pack"],
      env,
    ).pipe(Effect.mapError(() => failed(`${cant}: git could not say where they are.`)))
    const packs = stdout.find((line) => line !== "")
    if (exitCode !== 0 || packs === undefined)
      return yield* failed(`${cant}: git could not say where they are (exit ${exitCode}).`)
    const fs = yield* FileSystem
    const names = yield* fs
      .readdir(packs)
      .pipe(
        Effect.catchTag("FileReadError", (error) =>
          Effect.flatMap(fs.exists(packs), (there) =>
            there
              ? Effect.fail(failed(`${cant}: ${namedReason(error.cause)}`))
              : Effect.succeed<string[]>([]),
          ),
        ),
      )
    return names.some((name) => name.endsWith(".promisor"))
  })

/**
 * How many files the index of the clone at `folder` names that its checkout
 * didn't write: none, unless the clone lacks their objects, which git
 * reports as an error and still exits 0 (`unable to read sha1 file`). A
 * file Repo Path leaves out isn't listed. Undefined when git can't tell.
 */
const unwritten = (folder: string, env: GitEnvironment) =>
  listed(["-C", folder, "ls-files", "--deleted"], env)

/**
 * The installed git, if it honours `safe.bareRepository` (Git 2.38 or
 * later); else the failure that says why not, saying `using` needs it.
 * Every use of a checkout already on disk takes the same git, adopting
 * one too, which needs no newer one: its clone is `--no-local`, which
 * copies and links no file of the checkout's (CVE-2024-32021), and it
 * refuses a partial clone (`isPartialClone`, CVE-2024-32004) and a
 * checkout another user owns (`checkedOut`) itself.
 */
const requireSafeGit = (env: GitEnvironment, using = "Using a local checkout") =>
  Effect.gen(function* () {
    const needs = `${using} needs Git ${SAFE_BARE_REPOSITORY_GIT_VERSION} or later`
    const { exitCode, stdout } = yield* gitQuery(["--version"], env).pipe(
      Effect.mapError(() =>
        failed(`${needs}, and Runbooks could not run git. Install Git and try again.`),
      ),
    )
    const found = exitCode === 0 ? extractVersion(stdout.join("\n")) : null
    const version = found === null ? null : parseVersion(found)
    if (found === null || version === null)
      return yield* failed(`${needs}, and Runbooks could not read the version of the git it found.`)
    if (compareVersions(version, parseVersion(SAFE_BARE_REPOSITORY_GIT_VERSION) ?? []) < 0)
      return yield* failed(
        `${needs}: older ones ignore the setting that keeps a folder's own config from running commands. Found Git ${found}. Update Git and try again.`,
      )
  })

/** How a checkout's checks (`checkedOut`) name what they check, and say what to do when it isn't one. */
interface CheckoutWords {
  /** The folder, as the person wrote it. */
  readonly written: string
  /** Where it is, after its name, such as " in the session's working folder (<path>)", or "". */
  readonly where: string
  /** What needs a safe git: using what. */
  readonly using: string
  /** What to do when git finds no repository there, after the failure, or "". */
  readonly notCheckout: string
  /** What to do when the folder is inside a checkout, not its top folder. */
  readonly notTop: string
}

/**
 * The checks a checkout already on disk passes before a run uses it, and
 * the git environment that runs in it, with its config read first: Git
 * 2.38 or later before any git looks at the folder, a folder, its config
 * readable, the checkout's top folder (so the repository the engine
 * registers is the checkout), and commits.
 */
const checkedOut = (folder: string, inherited: GitEnv, words: CheckoutWords) =>
  Effect.gen(function* () {
    const env = yield* checkoutEnv(folder, inherited, words)
    if (!(yield* hasCommits(folder, env))) return yield* yield* noCommits(folder, env)
    return env
  })

/** A checkout's checks (`checkedOut`) but its commits, which an empty clone has none of (`seeded`). */
const checkoutEnv = (folder: string, inherited: GitEnv, words: CheckoutWords) =>
  Effect.gen(function* () {
    const { written } = words
    // Before any git looks at the folder.
    yield* requireSafeGit(yield* (yield* GitClient).environment(inherited), words.using)
    const fs = yield* FileSystem
    const cantRead = (cause: unknown) =>
      failed(`Runbooks can't read ${namedPath(written)}${words.where}: ${namedReason(cause)}`)
    const stat = yield* fs
      .stat(folder)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "FileNotFoundError"
            ? failed(`There is no folder ${namedPath(written)}${words.where}.`)
            : cantRead(error.cause),
        ),
      )
    if (!stat.isDirectory)
      return yield* failed(
        `${namedPath(written)} is a file, not a checkout's folder.${words.notCheckout}`,
      )
    // The checkout's config, read first: no git that runs in it runs a
    // hook, filter or other command that config names.
    const env = yield* (yield* GitClient).environmentIn(folder, inherited).pipe(
      Effect.mapError((error) => {
        if (error._tag === "SpawnError")
          return failed(
            `Runbooks can't run git in ${namedPath(written)}: git could not start there.`,
          )
        // Runbooks' own sentence, its paths marked: git didn't fail.
        if (isStoppedByRunbooks(gitFailureOf(error)))
          return failed(`Runbooks can't run git in ${namedPath(written)}: ${error.stderr}`)
        // The checkout's config and index, in git's words, are the checkout's text.
        const said = quoted(
          error.stderr
            .split("\n")
            .filter((line) => line !== "")
            .at(-1) ?? "",
          undefined,
        )
        return failed(
          `Runbooks can't run git in ${namedPath(written)}: ${error.command} failed there (exit ${error.exitCode})${said ? `: ${said}` : ""}.`,
        )
      }),
    )
    // A path git names that is gone resolves to itself; one that can't be
    // read fails, as compared unresolved it may not match its checkout.
    const resolve = (at: string, unreadable: (cause: unknown) => TaskFailed) =>
      fs.realpath(at).pipe(
        Effect.catchTags({
          FileNotFoundError: () => Effect.succeed(at),
          FileReadError: ({ cause }) => Effect.fail(unreadable(cause)),
        }),
      )
    const real = yield* resolve(folder, cantRead)
    const asked = yield* gitQuery(["-C", folder, "rev-parse", "--show-toplevel"], env).pipe(
      Effect.orElseSucceed(() => undefined),
    )
    const top = asked?.exitCode === 0 ? asked.stdout.find((l) => l !== "") : undefined
    // git won't open a repository another user owns (safe.directory), nor does Runbooks.
    if (
      top === undefined &&
      asked !== undefined &&
      isDubiousOwnership(gitFailureOf({ stderr: asked.stderr.join("\n") }))
    )
      return yield* failed(
        `${namedPath(written)} belongs to another user, and git won't run in it: it says "detected dubious ownership". Use a checkout you own.`,
      )
    if (top === undefined)
      return yield* failed(
        `${namedPath(written)} is not a git checkout: git finds no repository there.${words.notCheckout}`,
      )
    const realTop = yield* resolve(top, (cause) =>
      failed(
        `Runbooks can't read the top folder of the checkout ${namedPath(written)} is in, ${namedPath(top)}: ${namedReason(cause)}`,
      ),
    )
    if (realTop !== real)
      return yield* failed(
        `${namedPath(written)} is a folder inside the checkout at ${namedPath(top)}. ${words.notTop}`,
      )
    return env
  })

const checkout = (
  input: CloneInput,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const folder = input.paths.clone
      const env = yield* checkedOut(folder, gitVariables(input.env), {
        written: textOf(input.values, FIELD.localCheckout),
        where: ` in the session's working folder (${namedPath(folder)})`,
        using: "Using a local checkout",
        notCheckout: "",
        notTop: "Set Local Checkout to the checkout's top folder.",
      })
      const origin = yield* gitQuery(["-C", folder, "remote", "get-url", "origin"], env).pipe(
        Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout[0] : undefined)),
        Effect.orElseSucceed(() => undefined),
      )
      const remote =
        origin ??
        (yield* Effect.gen(function* () {
          const names = yield* gitQuery(["-C", folder, "remote"], env)
          const first = names.stdout.find((l) => l !== "")
          if (first === undefined) return undefined
          const got = yield* gitQuery(["-C", folder, "remote", "get-url", "--", first], env)
          return got.exitCode === 0 ? got.stdout[0] : undefined
        }).pipe(Effect.orElseSucceed(() => undefined)))
      const files = yield* trackedFiles(folder, env)
      const branch = yield* branchCheckedOut(folder, env)
      const ids = yield* githubIdsOf(remote, input, "any")
      const shown = remote === undefined ? undefined : stripUrlCredentials(remote)
      const inWorkingFolder = labelInside(input.roots.working, folder)
      const found: CloneFindings = {
        ...(files === undefined ? {} : { files }),
        path: folder,
        ...(inWorkingFolder === undefined ? {} : { inWorkingFolder }),
        local: shown === undefined ? {} : { remote: shown },
      }
      return Stream.fromIterable([
        log(
          `Using the checkout at ${namedPath(folder)}${counted(files)}${shown === undefined ? ", which has no remote" : `, from ${shown}`}.`,
        ),
        ...outputEvents({ clone_path: folder, ...ownerAndName(remote) }),
        ...ids,
        ...branch,
        { _tag: "Findings", findings: found } satisfies Event,
      ])
    }),
  )

/**
 * Whether two remote URLs name the same repository: the same host, and
 * the same owner and name, case aside, whatever the scheme, user, port or
 * `.git`. One that names no host, such as a path on disk, names none.
 */
const sameRepository = (a: string, b: string): boolean => {
  const [hostA, hostB] = [parseGitRemoteUrl(a)?.hostname, parseGitRemoteUrl(b)?.hostname]
  const [named, other] = [gitRemoteOwnerRepo(a), gitRemoteOwnerRepo(b)]
  return (
    hostA !== undefined &&
    hostA !== "" &&
    hostA === hostB &&
    named !== undefined &&
    other !== undefined &&
    named.owner.toLowerCase() === other.owner.toLowerCase() &&
    named.repo.toLowerCase() === other.repo.toLowerCase()
  )
}

/**
 * Whether git, reaching `to`, reaches the repository Git URL `url` names,
 * as a push there may: the same repository (`sameRepository`), on the same
 * port, over the same transport, or over https for a plain http Git URL.
 * Plain http for an https Git URL is not: the push's token would go in
 * cleartext. One that names no host, such as a path on disk, is not.
 */
const reachesRepository = (to: string, url: string): boolean => {
  const [there, named] = [parseGitRemoteUrl(to), parseGitRemoteUrl(url)]
  if (there === undefined || named === undefined || !sameRepository(to, url)) return false
  const transport = (remote: GitRemoteUrl) => (remote.scpLike ? "ssh" : remote.scheme)
  return (
    (there.port ?? "") === (named.port ?? "") &&
    (transport(there) === transport(named) ||
      (transport(named) === "http" && transport(there) === "https"))
  )
}

/**
 * Where git reaches origin of `folder` that isn't Git URL `url`'s
 * repository (`reachesRepository`), as the folder's config and the user's
 * rewrite origin's URL (insteadOf, pushInsteadOf, pushurl): the first URL a
 * push goes to (`git remote get-url --push --all`) that isn't, else the URL
 * a fetch does when it isn't, with each URL a push and the fetch reach
 * (`reached`). Undefined when each is Git URL's repository.
 */
const originElsewhere = (folder: string, url: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const read = (args: ReadonlyArray<string>) =>
      gitQuery(["-C", folder, "remote", "get-url", ...args, "origin"], env).pipe(
        Effect.mapError(() =>
          failed(`Runbooks could not ask git where origin of ${namedPath(folder)} is.`),
        ),
        Effect.flatMap(({ exitCode, stdout }) =>
          exitCode === 0
            ? Effect.succeed(stdout.filter((line) => line !== ""))
            : Effect.fail(
                failed(
                  `git could not say where origin of ${namedPath(folder)} is (exit ${exitCode}), so Runbooks pushed nothing.`,
                ),
              ),
        ),
      )
    const pushed = yield* read(["--push", "--all"])
    const [fetched = ""] = yield* read([])
    const reached = [...pushed, fetched]
    const away = pushed.length === 0 ? "" : pushed.find((to) => !reachesRepository(to, url))
    if (away !== undefined) return { pushes: true, to: away, reached } as const
    return reachesRepository(fetched, url)
      ? undefined
      : ({ pushes: false, to: fetched, reached } as const)
  })

/**
 * Whether the folder's own config sends origin elsewhere than Git URL
 * `url`'s repository: its stored origin URL, `stored`, isn't Git URL's
 * (`reachesRepository`), or it sets origin's pushurl, an insteadOf or a
 * pushInsteadOf. A clone made again writes none of these, so Delete & Clone
 * mends what the folder's config does, and nothing else. One git can't
 * read is taken as the folder's.
 */
const folderSendsElsewhere = (folder: string, url: string, stored: string, env: GitEnvironment) =>
  reachesRepository(stored, url)
    ? gitQuery(
        [
          "-C",
          folder,
          "config",
          "--local",
          "--get-regexp",
          "^(remote\\.origin\\.pushurl|url\\..*\\.(push)?insteadof)$",
        ],
        env,
      ).pipe(
        // git config exits 1 when no key matches, and 0 with each it does.
        Effect.map(({ exitCode, stdout }) =>
          exitCode === 0 ? stdout.some((line) => line !== "") : exitCode !== 1,
        ),
        Effect.orElseSucceed(() => true),
      )
    : Effect.succeed(true)

/**
 * The Git URL that names `to` as a clone takes one (`isCloneUrl`), for a
 * person whose own config sends origin there: `to` itself, or an
 * `ssh://user@host[:port]/path` as `user@host:path` (`[user@host:port]:path`).
 * None for one a clone can't take, or for plain http, where Git URL would
 * send the push in cleartext.
 */
const asGitUrl = (to: string): string | undefined => {
  const remote = parseGitRemoteUrl(to)
  if (remote === undefined || remote.scheme === "http") return undefined
  const written =
    remote.scpLike || remote.scheme !== "ssh" || remote.user === undefined
      ? to
      : `${remote.port === undefined ? `${remote.user}@${remote.hostname}` : `[${remote.user}@${remote.hostname}:${remote.port}]`}:${remote.path.replace(/^\//, "")}`
  return isCloneUrl(written) && reachesRepository(to, written) ? written : undefined
}

/**
 * The remotes the checkout's own config stores, each name and URL as
 * written there: `git remote get-url` gives a URL as an `insteadOf`
 * rewrites it, which may be a path on disk standing in for the repository
 * the URL names.
 */
const storedRemotes = (folder: string, env: GitEnvironment) =>
  gitQuery(["-C", folder, "config", "--local", "--get-regexp", "^remote\\..*\\.url$"], env).pipe(
    Effect.mapError(() =>
      failed(`Runbooks could not ask git about the remotes of ${namedPath(folder)}.`),
    ),
    Effect.flatMap(({ exitCode, stdout }) => {
      // git config exits 1 when no key matches: a checkout with no remote.
      if (exitCode === 1) return Effect.succeed([])
      if (exitCode !== 0)
        return Effect.fail(
          failed(`git could not read the remotes of ${namedPath(folder)} (exit ${exitCode}).`),
        )
      // `remote.<name>.url <url>`: a name may hold dots.
      return Effect.succeed(
        stdout.flatMap((line) => {
          const at = line.indexOf(" ")
          return at < 0
            ? []
            : [{ name: line.slice("remote.".length, at - ".url".length), url: line.slice(at + 1) }]
        }),
      )
    }),
  )

/**
 * A clone's folder already there, used as it is, as the person chose: it
 * must pass a local checkout's checks (`checkedOut`), and one of its
 * remotes must name the repository Git URL names (`sameRepository`). Its
 * outputs are a clone's, from Git URL. Nothing is fetched, and neither Ref
 * nor Repo Path is checked out: the checkout is the person's.
 */
const useExisting = (
  input: CloneInput,
  folder: string,
  url: string,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const shown = stripUrlCredentials(url)
      const otherwise =
        "Choose Delete & Clone to clone in its place, or set Local Path to another folder."
      const env = yield* checkedOut(folder, gitVariables(input.env), {
        written: folder,
        where: ` in the session's working folder (${namedPath(folder)})`,
        using: "Using a folder already there",
        notCheckout: ` ${otherwise}`,
        notTop: otherwise,
      })
      const remotes = (yield* storedRemotes(folder, env)).map((remote) => remote.url)
      if (!remotes.some((remote) => sameRepository(remote, url))) {
        const found =
          remotes.length === 0
            ? "it has no remote"
            : `its ${remotes.length === 1 ? "remote is" : "remotes are"} ${remotes.map(stripUrlCredentials).join(", ")}`
        return yield* failed(
          `${namedPath(folder)} is already there, and it isn't a checkout of ${shown}: ${found}. ${otherwise}`,
        )
      }
      const files = yield* trackedFiles(folder, env)
      const branch = yield* branchOf(folder, env)
      const changes = yield* changedFiles(folder, env)
      const ids = yield* githubIdsOf(url, input, "https")
      const on =
        branch === undefined
          ? ""
          : branch === ""
            ? "No branch is checked out: HEAD is detached. "
            : `On branch ${branch}. `
      return Stream.fromIterable([
        log(
          `Using the checkout already at ${namedPath(folder)}${counted(files)}, from ${shown}, as it is: nothing is fetched or checked out.`,
        ),
        log(
          `${on}${
            changes === undefined
              ? "Runbooks couldn't tell whether anything in it changed since its last commit."
              : changes === 0
                ? "Nothing in it changed since its last commit."
                : changes === 1
                  ? "1 file changed or not tracked stays as it is."
                  : `${changes} files changed or not tracked stay as they are.`
          }`,
        ),
        ...outputEvents({ clone_path: folder, ...ownerAndName(url) }),
        ...ids,
        ...checkedOutEvents(branch),
      ])
    }),
  )

/** At most what a read of a clone's `.git/HEAD`, `packed-refs` or `config` takes (`emptyClone`). */
const GIT_FILE_BYTES = 64 * 1024

/**
 * A branch name as `.git/HEAD` names it that git would take, and that can
 * be read as a path in `.git/refs/heads`: no `..`, no leading `/`, no
 * space, control character or `~^:?*[\`, and not `.invalid`, the name a
 * repository whose refs are in a reftable gives.
 */
const isPlainBranch = (branch: string): boolean =>
  branch !== "" &&
  branch !== ".invalid" &&
  !branch.includes("..") &&
  !branch.startsWith("/") &&
  !branch.endsWith("/") &&
  !branch.endsWith(".lock") &&
  !Array.from({ length: branch.length }, (_, at) => branch.charCodeAt(at)).some(
    (code) => code <= 0x20 || code === 0x7f || "~^:?*[\\".includes(String.fromCharCode(code)),
  )

/**
 * The branch HEAD names in `folder`, when the folder holds the clone of
 * Git URL's repository with no commits that a clone's run keeps
 * (`keptEmpty`): its `.git` a folder, its HEAD a branch with no ref, loose
 * or packed, and its origin, as its config stores it, naming the
 * repository `url` names (`sameRepository`). It reads files only, as the
 * block's question asks it inside the session's lock, with no
 * environment to run git with: a run that takes its answer asks git again
 * (`seeded`). None for anything else, or anything it can't read.
 */
export const emptyClone = (
  folder: string,
  url: string,
): Effect.Effect<Option.Option<string>, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const git = `${folder}/.git`
    const read = (file: string) =>
      fs.readFileUpTo(`${git}/${file}`, GIT_FILE_BYTES).pipe(
        Effect.map((head) => (head.truncated ? undefined : head.text)),
        Effect.orElseSucceed(() => undefined),
      )
    const stat = yield* Effect.option(fs.stat(git))
    if (Option.isNone(stat) || !stat.value.isDirectory) return Option.none()
    const branch = /^ref: refs\/heads\/(.+)\n?$/.exec((yield* read("HEAD")) ?? "")?.[1]
    if (branch === undefined || !isPlainBranch(branch)) return Option.none()
    if (yield* fs.exists(`${git}/refs/heads/${branch}`)) return Option.none()
    if (yield* fs.exists(`${git}/packed-refs`)) {
      const packed = yield* read("packed-refs")
      if (
        packed === undefined ||
        packed.split("\n").some((line) => line.endsWith(` refs/heads/${branch}`))
      )
        return Option.none()
    }
    const origin = originUrlIn((yield* read("config")) ?? "")
    return origin !== undefined && sameRepository(origin, url) ? Option.some(branch) : Option.none()
  })

/** The first `url` of `[remote "origin"]` in the text of a repository's config, as git writes it. */
const originUrlIn = (config: string): string | undefined => {
  let inOrigin = false
  for (const line of config.split("\n")) {
    const section = /^\s*\[(.*)\]\s*$/.exec(line)?.[1]
    if (section !== undefined) inOrigin = /^remote\s+"origin"$/.test(section.trim())
    else if (inOrigin) {
      const url = /^\s*url\s*=\s*(.*?)\s*$/.exec(line)?.[1]
      if (url !== undefined) return url
    }
  }
  return undefined
}

/** The first commit's message on the default branch it creates (`seeded`), as GitHub's and GitLab's own. */
const INITIAL_COMMIT_MESSAGE = "Initial commit"

/**
 * Whom the first commit is by, only on a machine whose git has no identity
 * configured, where git would refuse it (`CommitOptions.author`).
 */
const FALLBACK_AUTHOR = { name: "Runbooks", email: "runbooks-noreply@gruntwork.io" }

/**
 * The empty clone of Git URL's repository that a run kept (`keptEmpty`),
 * given its default branch, as the person chose (Create default branch,
 * the block's one choice that pushes): it must pass a local checkout's
 * checks but commits (`checkoutEnv`), still have none, and have an origin
 * that names Git URL's repository, where git reaches that repository
 * itself, as its config and the user's rewrite origin's URL
 * (`originElsewhere`). One empty commit goes on the branch its HEAD
 * names, the remote's default, and is pushed to origin with the token the
 * clone sends (`tokenFor`), to Git URL's origin only (`PushAuth.url`), the
 * branch set as its upstream; the
 * run then ends as a clone with commits does. A push that fails, or is
 * stopped, takes the commit back, so the clone is empty again, and the
 * next run asks again. Its commit and push run as GitPullRequest's do
 * (GitClient), so no hook runs.
 */
const seeded = (
  input: CloneInput,
  folder: string,
  url: string,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const shown = stripUrlCredentials(url)
      const otherwise =
        "Choose Delete & Clone to clone it again, or set Local Path to another folder."
      const env = yield* checkoutEnv(folder, gitVariables(input.env), {
        written: folder,
        where: ` in the session's working folder (${namedPath(folder)})`,
        using: "Creating a default branch",
        notCheckout: ` ${otherwise}`,
        notTop: otherwise,
      })
      if (yield* hasCommits(folder, env))
        return yield* failed(
          `${namedPath(folder)} has commits now, so it has a branch to check out: Runbooks created none. Choose Use existing to use it, or Delete & Clone to clone it again.`,
        )
      const origin = (yield* storedRemotes(folder, env)).find((remote) => remote.name === "origin")
      if (origin === undefined || !sameRepository(origin.url, url))
        return yield* failed(
          `${namedPath(folder)} isn't a clone of ${shown}: ${origin === undefined ? "it has no origin" : `its origin is ${stripUrlCredentials(origin.url)}`}. Runbooks pushed nothing. ${otherwise}`,
        )
      const branch = yield* branchOf(folder, env)
      if (branch === undefined || branch === "")
        return yield* failed(
          `git can't say which branch ${namedPath(folder)} waits for, so Runbooks pushed nothing. ${otherwise}`,
        )
      const named = namedPath(branch)
      // The push, and the token it sends, go only to Git URL's repository.
      const elsewhere = yield* originElsewhere(folder, url, env)
      if (elsewhere !== undefined) {
        const to = quoted(stripUrlCredentials(elsewhere.to), undefined)
        const where = `${elsewhere.pushes ? `git would push ${named} to` : `git would fetch origin of ${namedPath(folder)} from`} ${to === "" ? "no URL" : to}, not ${shown}`
        if (yield* folderSendsElsewhere(folder, url, origin.url, env))
          return yield* failed(
            `${where}: the git config of ${namedPath(folder)} sends origin there (origin's url or pushurl, or an insteadOf or pushInsteadOf). Runbooks pushed nothing. ${otherwise}`,
          )
        // Config outside the folder: a clone made again goes the same way.
        // When it sends each push and the fetch to Git URL's repository, one
        // by another transport or port, that URL is the Git URL to give.
        const gitUrl = asGitUrl(stripUrlCredentials(elsewhere.to))
        const instead =
          gitUrl !== undefined &&
          sameRepository(gitUrl, url) &&
          elsewhere.reached.every((reached) => sameRepository(reached, url))
            ? `Set Git URL to ${quoted(gitUrl, undefined)} to push there.`
            : "Change that config, then run this block again."
        return yield* failed(
          `${where}: git config outside ${namedPath(folder)} (yours, the system's or your environment's) sends origin there (an insteadOf or pushInsteadOf, or origin's pushurl). Runbooks pushed nothing. ${instead}`,
        )
      }
      const { auth, note } = yield* tokenFor(url, input)
      const unsecret = (text: string) => redactSecrets(text, auth === undefined ? [] : [auth.token])
      /** git's failure to `what`, its last line on standard error quoted, as a step's is (`gitStep`). */
      const gitFailed =
        (what: string, hint: (failure: GitFailure) => string = () => "") =>
        (error: GitError | SpawnError) => {
          if (error._tag === "SpawnError")
            return failed(`Runbooks could not start git to ${what}. Install Git and try again.`)
          const last = quoted(
            unsecret(error.stderr)
              .split("\n")
              .filter((line) => line.trim() !== "")
              .at(-1) ?? "",
            undefined,
          )
          return new TaskFailed({
            message: `git could not ${what} (exit ${error.exitCode})${last === "" ? "." : `: ${last}${/[.!?…]$/.test(last) ? "" : "."}`}${hint(gitFailureOf(error))}`,
            exitCode: error.exitCode,
          })
        }
      const git = yield* GitClient
      // Taken back as it was made, should the push not end well.
      const undo = Effect.ignore(
        gitQuery(["-C", folder, "update-ref", "-d", `refs/heads/${branch}`], env),
      )
      yield* git
        .commit(folder, INITIAL_COMMIT_MESSAGE, { allowEmpty: true, author: FALLBACK_AUTHOR })
        .pipe(Effect.mapError(gitFailed(`make the first commit on ${named}`)))
      yield* git
        .push(folder, "origin", branch, {
          // The token goes to Git URL's origin only, the one it was chosen for.
          ...(auth === undefined
            ? {}
            : { auth: { token: auth.token, username: auth.username, url } }),
          setUpstream: true,
        })
        .pipe(
          Effect.mapError(
            gitFailed(
              `push ${named} to ${shown}`,
              (failure) =>
                hostKeyHint(url)(failure) + signInHint(url, input.gitCredential)(failure),
            ),
          ),
          Effect.onError(() => undo),
        )
      const files = yield* trackedFiles(folder, env)
      const ids = yield* githubIds(url, auth)
      const inWorkingFolder = labelInside(input.roots.working, folder)
      const found: CloneFindings = {
        ...(files === undefined ? {} : { files }),
        path: folder,
        ...(inWorkingFolder === undefined ? {} : { inWorkingFolder }),
      }
      return Stream.fromIterable([
        ...(note === undefined ? [] : [log(note)]),
        log(
          `Created the default branch ${named} of ${shown}: one empty commit, "${INITIAL_COMMIT_MESSAGE}", pushed to origin${auth ? ` with the token for ${auth.host}` : ""}.`,
        ),
        log(`Clone complete${counted(files)}.`),
        ...outputEvents({ clone_path: folder, ...ownerAndName(url) }),
        ...ids,
        ...checkedOutEvents(branch),
        { _tag: "Findings", findings: found } satisfies Event,
      ])
    }),
  )

/** Today's heading for a repository gone from disk (web/src/components/mdx/GitClone/GitClone.tsx). */
const GONE_HEADING = "This block's repository is gone"

/**
 * Whether the repository a done run made or took is still there, as a
 * resumed session asks (`TaskBlock.checkResumed`), as today's block checks
 * a restored one (useGitClone.ts). It is gone when there is no folder
 * there, a file is, git finds no repository in it, or git finds it inside
 * another checkout: it is no longer the checkout the run registered. Each
 * says why, in today's words. One still there that is no longer on the
 * branch the run checked out (`RepositoryRef.branch`), on another or on
 * none, changed: the run stays, as the blocks after it expect that branch,
 * and the block says so, in today's words. The check can't tell, and so
 * keeps the run, when git can't be run, is older than a local checkout
 * needs, or can't read the folder's config, or the folder can't be read,
 * nor which branch it is on. Its git runs as a local checkout's run does
 * (`checkout`).
 */
export const checkResumed = (
  resumed: ResumedRun,
): Effect.Effect<Option.Option<ResumedCheck>, never, FileSystem | GitClient> =>
  Effect.gen(function* () {
    if (Option.isNone(resumed.repository)) return Option.none()
    const folder = resumed.repository.value.path
    const gone = (why: string): Option.Option<ResumedCheck> =>
      Option.some({
        _tag: "Gone",
        notice: {
          heading: GONE_HEADING,
          message: `The repository at ${namedPath(folder)} is gone: ${why}. Clone it again, or select another checkout.`,
        },
      })
    const fs = yield* FileSystem
    const found = yield* fs.stat(folder).pipe(
      Effect.map((stat) => (stat.isDirectory ? "folder" : "file")),
      Effect.catchTag("FileNotFoundError", () => Effect.succeed("nothing" as const)),
    )
    if (found === "nothing") return gone("there is no folder there")
    if (found === "file") return gone("it is a file, not a folder")
    const inherited = gitVariables(resumed.env)
    // Before any git looks at the folder, as for a local checkout's run.
    yield* requireSafeGit(yield* (yield* GitClient).environment(inherited))
    const env = yield* (yield* GitClient).environmentIn(folder, inherited)
    const { exitCode, stdout } = yield* gitQuery(
      ["-C", folder, "rev-parse", "--show-toplevel"],
      env,
    )
    const top = exitCode === 0 ? stdout.find((l) => l !== "") : undefined
    if (top === undefined) return gone("git finds no repository there")
    const [real, realTop] = yield* Effect.all([fs.realpath(folder), fs.realpath(top)])
    if (realTop !== real) return gone(`git finds it inside the checkout at ${namedPath(top)}`)
    const saved = Option.getOrUndefined(resumed.repository.value.branch)
    if (saved === undefined) return Option.none()
    const current = yield* branchOf(folder, env)
    if (current === undefined || current === saved) return Option.none()
    const was = namedPath(saved)
    return Option.some<ResumedCheck>({
      _tag: "Changed",
      notice: {
        heading:
          current === ""
            ? `This repository is no longer on ${was}`
            : `This repository is on ${namedPath(current)}, not ${was}`,
        message: `This session was working on ${was}, and the blocks that follow expect it. ${unsafeShellWord(saved) === undefined ? `Run git checkout ${shellWord(saved)}` : `Check out ${was}`} in the repository, or clone again.`,
      },
    })
  }).pipe(Effect.orElseSucceed(() => Option.none()))

/** A clone, or a local checkout, as the form's source says. */
export const runGitClone = (
  input: CloneInput,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  sourceOf(input.values) === "local" ? checkout(input) : clone(input)
