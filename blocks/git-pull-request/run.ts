/**
 * GitPullRequest's run: from the repository `repository` names, it commits
 * the changes to a new branch, pushes it, and opens a pull or merge request
 * from it, through the domain's createPullRequest and createMergeRequest
 * (packages/core/src/domain/git/operations.ts), which push only through
 * GitCliClient.push.
 *
 * Before any of that, it checks without changing anything:
 * - the provider: the block's own, else the one whose token the run holds;
 * - the token: the provider's, sent only when the host it is for is the
 *   host of the repository's origin, and never over plain http;
 * - on GitHub, that origin names a GitHub owner and repository
 *   (githubRepoProblem);
 * - the branch names, and the base branch: the form's, else the branch
 *   the block that made the repository checked out (`RepositoryRef.branch`);
 * - that no change it would commit is a symbolic link into a `.git`
 *   folder.
 *
 * A request already open from the branch is not a failure: the run pushed
 * the new commits to its branch, so the request has them, and the run
 * ends with that request's number and URL as its outputs, as when it
 * opens one (the domain's adoptOpenRequest). That is how a person adds
 * changes to a request the block opened: run it again with the same
 * branch. When that request can't be found, from the same branch of the
 * same repository into the base, the run ends as a warning that says why,
 * with no outputs. A lookup the provider refuses the token for, or
 * rate-limits, fails the run as the create's would (`apiFailure`).
 */
import { Clock, Effect, Option, Queue, Redacted, Stream } from "effect"
import {
  type BlockId,
  type CredentialErrorKind,
  type RunEnv,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { type GitFailure, gitFailureOf } from "@runbooks/core/domain/git/failure"
import { gitFolderPart, gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
import { DEFAULT_GITHUB_HOST, tryNormalizeGitHubHost } from "@runbooks/core/domain/git/github-host"
import { githubRepoProblem } from "@runbooks/core/domain/git/github-name"
import { gitHostFromRemoteUrl, tryNormalizeGitLabHost } from "@runbooks/core/domain/git/gitlab-host"
import {
  createMergeRequest,
  createPullRequest,
  deleteBranch,
  type CreatePullRequestParams,
  type OpenedPullRequest,
} from "@runbooks/core/domain/git/operations"
import { gitRemoteOwnerRepo } from "@runbooks/core/domain/git/remote-url"
import { isPlainHttpRemoteUrl } from "@runbooks/core/domain/git/url"
import {
  certificateFailureText,
  quoted,
  rateLimitText,
} from "@runbooks/core/domain/vcs/forge-failure"
import { redactSecrets } from "@runbooks/core/domain/vcs/redact"
import {
  GitError,
  GitHubApiError,
  GitLabApiError,
  PullRequestAlreadyOpen,
  SpawnError,
} from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { ForgeApiError } from "@runbooks/core/services/ForgeClient"
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
import { GitClient, type StatusEntry } from "@runbooks/core/services/GitClient"
import type { GitHubClient } from "@runbooks/core/services/GitHubClient"
import type { GitLabClient } from "@runbooks/core/services/GitLabClient"
import type { GitPullRequestProps, GitPullRequestReferenced } from "./block.ts"
import { branchProblem } from "./branch.ts"
import {
  bodyOf,
  fieldsFor,
  formNoun,
  isSet,
  listOf,
  NOUN,
  type Provider,
  textOf,
} from "./fields.ts"

/** Whether git refused to make a branch that is there. Each kind is named, so a new one fails the build here. */
const isBranchExists = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "branchExists":
      return true
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "objectsMissing":
    case "sparseUnsupported":
    case "other":
      return false
  }
}

/** Its outputs, as today's: the request's number and its web URL. */
export const OUTPUTS = {
  PR_ID: { sensitive: false },
  PR_URL: { sensitive: false },
} as const

type OutputKey = keyof typeof OUTPUTS
type Event = TaskEvent<OutputKey>
/**
 * What a run uses: git, the two providers' APIs and the file system. Every
 * git goes through GitClient, which runs it with the app's environment, so
 * none gets the run's variables, a provider's token among them.
 */
type RunServices = GitClient | GitHubClient | GitLabClient | FileSystem
/** What a run gets: the repository `repository` names, and the git credential `gitAuthId` names. */
type PullRequestInput = TaskInput<never, string, GitPullRequestReferenced>

/** The commit message a run uses when the form leaves it empty. */
export const DEFAULT_COMMIT_MESSAGE = "Changes from runbook"

/** The GitLab host a `GITLAB_TOKEN` is for when `GITLAB_HOST` doesn't say, as GitClone reads it. */
const DEFAULT_GITLAB_HOST = "gitlab.com"

/** What each provider's token is called among the run's variables, and the host it is for. */
const TOKEN_VARIABLES = {
  github: { token: "GITHUB_TOKEN", host: "GITHUB_HOST", name: "GitHub" },
  gitlab: { token: "GITLAB_TOKEN", host: "GITLAB_HOST", name: "GitLab" },
} as const

const failed = (message: string) => new TaskFailed({ message })

/**
 * A failure for the token `source` gave the run, `kind` saying why, which the
 * window links to that block (`TaskFailed.credential`), the login the run
 * relied on: for `accessDenied` the person signs in again there, and for
 * `pinMismatch` the message says how to give the run a token for the
 * repository's host instead. A token no block gave, the base
 * environment's or the block's own `env`, links to none.
 */
const credentialFailed = (
  message: string,
  source: BlockId | undefined,
  kind: CredentialErrorKind,
): TaskFailed =>
  new TaskFailed({
    message,
    ...(source === undefined ? {} : { credential: { block: source, kind } }),
  })

const log = (line: string): Event => ({ _tag: "Log", stream: "stdout", line })

/** A variable's value, trimmed; empty when the run has none. */
const variable = (env: RunEnv, name: string): string => {
  const held = env[name]
  return held === undefined ? "" : Redacted.value(held).trim()
}

/** A host as `provider` names one, for comparing a token's host with a remote's. */
const hostFor = (provider: Provider, written: string): string | undefined =>
  provider === "github" ? tryNormalizeGitHubHost(written) : tryNormalizeGitLabHost(written)

/** A token, the host it is for, and where it came from, for the messages. */
interface Credential {
  readonly token: string
  readonly host: string | undefined
  readonly from: string
  /** The block `gitAuthId` names, whose login it is; none: it is from the run's variables. */
  readonly block: string | undefined
  /** The block that gave it: the one `gitAuthId` names, or the one that set the variable (`TaskInput.envSources`). */
  readonly source: BlockId | undefined
}

/**
 * The provider the request goes to: the block's own (an alias locks it);
 * else the provider of the git credential it names; else the one provider
 * whose token the run's variables hold.
 */
const providerOf = (p: GitPullRequestProps, input: PullRequestInput) => {
  if (p.provider !== undefined) return Effect.succeed<Provider>(p.provider)
  const named = input.gitCredential?.provider
  if (named === "github" || named === "gitlab") return Effect.succeed<Provider>(named)
  const github = variable(input.env, TOKEN_VARIABLES.github.token) !== ""
  const gitlab = variable(input.env, TOKEN_VARIABLES.gitlab.token) !== ""
  if (github && !gitlab) return Effect.succeed<Provider>("github")
  if (gitlab && !github) return Effect.succeed<Provider>("gitlab")
  return Effect.fail(
    failed(
      github
        ? 'This block has both a GITHUB_TOKEN and a GITLAB_TOKEN, so it can\'t tell where to open the request. Set provider="github" or provider="gitlab".'
        : 'This block has no GITHUB_TOKEN or GITLAB_TOKEN. Name the block that signs in to GitHub or GitLab in `envFrom`, such as envFrom={["github"]}, or set provider="github" or provider="gitlab".',
    ),
  )
}

/** A provider's name, for a message: GitHub, GitLab, or the name a credential gave. */
const providerName = (provider: string): string =>
  provider === "github" || provider === "gitlab" ? TOKEN_VARIABLES[provider].name : provider

/**
 * The token for `provider`: the git credential `gitAuthId` names, else the
 * run's variable. A named credential of another provider is refused, not
 * passed over for the variable: the author named that login for this
 * block, and a token of another provider's would go unremarked.
 */
const credentialOf = (provider: Provider, input: PullRequestInput) =>
  Effect.gen(function* () {
    const named = input.gitCredential
    if (named !== undefined) {
      const { name } = TOKEN_VARIABLES[provider]
      if (named.provider !== provider)
        return yield* credentialFailed(
          `\`gitAuthId\` names ${named.block}, which signs in to ${providerName(named.provider)}, but this block opens a ${NOUN[provider].lower} on ${name}. Name a block that signs in to ${name} in \`gitAuthId\`.`,
          named.block,
          "pinMismatch",
        )
      const credential: Credential = {
        token: Redacted.value(named.token),
        host: hostFor(provider, named.host),
        from: `the credential of ${named.block}`,
        block: named.block,
        source: named.block,
      }
      return credential
    }
    const { token, host } = TOKEN_VARIABLES[provider]
    const value = variable(input.env, token)
    if (value === "") return undefined
    const bound = variable(input.env, host)
    const credential: Credential = {
      token: value,
      host:
        bound === ""
          ? provider === "github"
            ? DEFAULT_GITHUB_HOST
            : DEFAULT_GITLAB_HOST
          : hostFor(provider, bound),
      from: bound === "" ? token : `${token} (for ${host}=${bound})`,
      block: undefined,
      source: input.envSources.get(token),
    }
    return credential
  })

/**
 * The token the run sends, bound to the repository's origin: refused when
 * origin is plain http, names no host, or is on another host than the one
 * the token is for. The provider decides which token, never origin's name.
 */
const boundCredential = (provider: Provider, input: PullRequestInput, remoteUrl: string) =>
  Effect.gen(function* () {
    const { name, token, host } = TOKEN_VARIABLES[provider]
    const noun = NOUN[provider].lower
    const credential = yield* credentialOf(provider, input)
    if (credential === undefined)
      return yield* failed(
        `This block has no ${token}, which opening a ${noun} on ${name} needs. Name the block that signs in to ${name} in \`envFrom\`, such as envFrom={["${provider}"]}.`,
      )
    const remoteHost = gitHostFromRemoteUrl(remoteUrl)
    if (isPlainHttpRemoteUrl(remoteUrl))
      return yield* failed(
        `This repository's origin on ${remoteHost ?? "an unknown host"} uses plain http, and the ${name} token is only sent over https. Point origin at an https or SSH URL, then run this block again.`,
      )
    const origin = remoteHost === undefined ? undefined : hostFor(provider, remoteHost)
    if (origin === undefined)
      return yield* failed(
        `Runbooks couldn't tell which host this repository's origin is on, so the ${name} token was not sent anywhere. Point origin at the repository on your ${name} host, then run this block again.`,
      )
    if (credential.host !== origin) {
      // A named login wins over the variables, so only another login helps.
      const fix =
        credential.block === undefined
          ? `Give this block a token for ${origin}, with ${host}=${origin}, then run it again.`
          : `Name a block that signs in to ${origin} in \`gitAuthId\`, then run this block again.`
      return yield* credentialFailed(
        `The ${name} token (${credential.from}) is for ${credential.host ?? "a host Runbooks can't read"}, but this repository's origin is on ${origin}. ${fix}`,
        credential.source,
        "pinMismatch",
      )
    }
    return { token: credential.token, host: origin, source: credential.source }
  })

/** A git query's failure as the run reports it. */
const queryFailed = (repo: string) => () =>
  failed(`Runbooks could not ask git about the repository at ${repo}.`)

/**
 * Refuses a change the commit would carry that leads into a `.git` folder
 * (row 4u): one git reports under a part it reads as `.git` (`gitFolderPart`),
 * or a symbolic link that does once its links are followed
 * (`gitFolderPartReal`). The branch would carry the link to everyone who
 * checks it out, and a later write through it, by a block or a person,
 * changes git's config or hooks. A link whose target isn't there yet is
 * followed to it, so `x -> .git/hooks/pre-commit` is refused before the
 * hook exists; one that leads elsewhere is committed. A path whose links
 * can't be followed (a cycle) is refused: where a write through it goes
 * can't be told.
 */
const refuseLinksIntoGit = (repo: string, changes: ReadonlyArray<StatusEntry>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    for (const change of changes) {
      const named = gitFolderPart(change.path)
      if (named !== undefined)
        return yield* failed(
          `${change.path} is in ${named}, which git reads as a repository's own folder, so Runbooks did not commit it. Remove it, then run this block again.`,
        )
      const at = `${repo}/${change.path}`
      const led = yield* gitFolderPartReal(fs, at, repo).pipe(
        Effect.mapError(() =>
          failed(
            `Runbooks could not follow the symbolic links in ${change.path}, so it did not commit it: where a write through them goes can't be told. Remove them, or point them at a file in the repository, then run this block again.`,
          ),
        ),
      )
      if (led !== undefined)
        return yield* failed(
          `${change.path} is a symbolic link into ${led}, a repository's own folder, so Runbooks did not commit it: a write through it would change git's config or hooks. Remove it, then run this block again.`,
        )
    }
  })

/** What opening a request can fail with, in the domain. */
type OpenError = GitError | GitHubApiError | GitLabApiError | SpawnError | PullRequestAlreadyOpen

/**
 * A domain failure as the run reports it: a git or provider error's own
 * text, without `secret`, the token the run sent, which a host can echo.
 * Every provider's or git's words the run shows as a warning or an error
 * come through here. A provider's are `quoted`, as its rate limit's and
 * certificate failure's are: left out when they hold the token, with
 * other tokens and an Authorization header's credentials redacted. git's,
 * a host's `remote:` lines among them, keep their lines, such as a refused
 * push's hints, with the token and the rest redacted (`redactSecrets`).
 */
const reasonOf = (error: OpenError, secret: string): string => {
  switch (error._tag) {
    case "GitError":
      return (
        redactSecrets(error.stderr.trim(), [secret]) ||
        `${error.command} failed (exit ${error.exitCode}).`
      )
    case "GitHubApiError":
    case "GitLabApiError":
      return quoted(error.message, secret) || `The API answered with status ${error.status}.`
    case "SpawnError":
      return `Runbooks could not start ${error.command}. Install Git and try again.`
    case "PullRequestAlreadyOpen":
      return quoted(error.refusal, secret)
  }
}

/** A call to the provider's API after the push, for the words of its failure. */
interface ApiCall {
  readonly provider: Provider
  /** The token sent, the host it went to, and the block that gave it (`Credential.source`). */
  readonly credential: {
    readonly token: string
    readonly host: string
    readonly source: BlockId | undefined
  }
  /** The branch pushed, which running the block again names. */
  readonly branch: string
  readonly trust: Option.Option<SystemTrustShape>
  /** What didn't happen, as "the pull request was not opened". */
  readonly outcome: string
  /** What a 403 says the token may not do, as "open one in acme/infra". */
  readonly forbidden: string
}

/**
 * The failure of a call to the provider's API after the push that has
 * words and a fix of its own, the create's and the lookup's alike: a
 * certificate failure; a rate limit, which names no block; the token
 * refused (401) or not allowed (403), which names the block that gave it.
 * Each says to run the block again with the branch pushed. Undefined for
 * any other failure, which the caller words.
 */
const apiFailure = (error: ForgeApiError, call: ApiCall): TaskFailed | undefined => {
  const { credential, branch } = call
  const { name, token } = TOKEN_VARIABLES[call.provider]
  const at = `${name} at ${credential.host}`
  const again = `run this block again with Branch Name ${branch}`
  // The branch is pushed by then: git trusts by its own rules.
  const certificate = certificateFailureText(error, at, again, call.trust, credential.token)
  if (certificate !== undefined) return failed(certificate)
  // A rate limit is no fault of the token's: no block is named.
  const limited = rateLimitText(error, at, again, {
    outcome: call.outcome,
    secret: credential.token,
  })
  if (limited !== undefined) return failed(limited)
  if (error.status !== 401 && error.status !== 403) return undefined
  // The host refused the token: a 401, one it doesn't take (expired,
  // revoked); a 403, one that may not do this. Either names the block that
  // gave it, where it can get another; a token no block gave is the
  // block's own (its `env`), which only the author changes. A 401 to the
  // check of who the token signs in as stops the run before anything is
  // committed; a refusal of the request or the lookup comes after the
  // push, so the run again is with the same branch.
  const reason = reasonOf(error, credential.token)
  const said = `${reason}${/[.!?]$/.test(reason) ? "" : "."}`
  const fix =
    credential.source === undefined
      ? {
          refused: `Give this block a new ${token}, then run it again with Branch Name ${branch}.`,
          forbidden: `Give this block a ${token} that may, then run it again with Branch Name ${branch}.`,
        }
      : {
          refused: `Sign in again, then ${again}.`,
          forbidden: `Sign in with a token that may, then ${again}.`,
        }
  return error.status === 401
    ? credentialFailed(
        `${at} refused the token, so ${call.outcome}: ${said} ${fix.refused}`,
        credential.source,
        "accessDenied",
      )
    : credentialFailed(
        `${at} refused the request, so ${call.outcome}: the token may not ${call.forbidden}, or lacks a permission or scope it needs. ${name} said: ${said} ${fix.forbidden}`,
        credential.source,
        "accessDenied",
      )
}

/**
 * The warning a run ends with when the provider refused a second request
 * from `branch` and the open one could not be taken in its place: none
 * was found, or the lookup failed for a reason `apiFailure` doesn't word,
 * such as no answer. The push put the commits on `branch`, and the block
 * has no outputs. Why it wasn't taken, then the provider's own words,
 * which on GitLab name the open request, without `secret` (`reasonOf`).
 */
const notAdopted = (
  error: PullRequestAlreadyOpen,
  provider: Provider,
  branch: string,
  base: string,
  repository: string,
  secret: string,
): string => {
  const { lower } = NOUN[provider]
  const { lookup } = error
  const failure = lookup._tag === "Failed" ? reasonOf(lookup.error, secret) : ""
  const why =
    lookup._tag === "NotFound"
      ? `Runbooks found no ${lower} open from ${branch} in ${repository} into ${base}, so this block has no outputs: the open one may be from a fork's branch of the same name, or into another base branch. To open a request of its own, run this block again with another Branch Name.`
      : `Runbooks could not look it up, so this block has no outputs: ${failure}${/[.!?]$/.test(failure) ? "" : "."} Run this block again with Branch Name ${branch} to look again.`
  return `A ${lower} for ${branch} already exists, and the commits were pushed to ${branch}. ${why} (${TOKEN_VARIABLES[provider].name} said: ${reasonOf(error, secret)})`
}

/** The run, given a sink for its progress lines: the events it ends with. */
const pullRequest = (
  p: GitPullRequestProps,
  input: PullRequestInput,
  say: (line: string) => void,
) =>
  Effect.gen(function* () {
    const { repository } = input
    if (repository === undefined)
      return yield* failed(
        "This block names no repository: name the block that clones it in `repository`.",
      )
    const repo = repository.path
    const provider = yield* providerOf(p, input)
    const noun = NOUN[provider]
    const names = fieldsFor(formNoun(p.provider).abbrev)
    const { values } = input

    const title = textOf(values, names.title)
    if (title === "") return yield* failed(`The ${noun.lower} needs a title.`)
    const branch =
      textOf(values, names.branchName) ||
      `runbook/${Math.floor((yield* Clock.currentTimeMillis) / 1000)}`
    const branchWrong = branchProblem(branch)
    if (branchWrong !== undefined)
      return yield* failed(`The branch name ${branch} is no name for a new branch: ${branchWrong}.`)

    const gitClient = yield* GitClient
    const remoteUrl = yield* gitClient
      .getRemoteUrl(repo)
      .pipe(
        Effect.mapError(() =>
          failed(
            `The repository at ${repo} has no origin remote, so there is no ${noun.lower} to open. Add an origin that points at the repository on your ${TOKEN_VARIABLES[provider].name} host.`,
          ),
        ),
      )
    const credential = yield* boundCredential(provider, input, remoteUrl)
    const ownerRepo = gitRemoteOwnerRepo(remoteUrl)
    if (ownerRepo === undefined)
      return yield* failed(
        `Runbooks couldn't read an owner and a repository from this repository's origin, ${remoteUrl}.`,
      )
    const notOnGitHub =
      provider === "github" ? githubRepoProblem(ownerRepo.owner, ownerRepo.repo) : undefined
    if (notOnGitHub !== undefined)
      return yield* failed(
        `This repository's origin, ${remoteUrl}, names no repository on GitHub. ${notOnGitHub} Point origin at the repository on ${credential.host}, then run this block again.`,
      )

    // An empty Base Branch is the branch the clone checked out, as in today's app.
    const base = textOf(values, names.baseBranch) || Option.getOrUndefined(repository.branch)
    if (base === undefined)
      return yield* failed(
        `${repository.block} checked out a tag or a commit in ${repo}, not a branch, so the ${noun.lower} has no branch to merge into. Set Base Branch to the branch it merges into.`,
      )
    const baseWrong = branchProblem(base)
    if (baseWrong !== undefined)
      return yield* failed(`The base branch ${base} is no branch name: ${baseWrong}.`)

    const changes = yield* gitClient
      .status(repo)
      .pipe(Effect.mapError((error) => failed(reasonOf(error, credential.token))))
    yield* refuseLinksIntoGit(repo, changes)

    if (
      isSet(values, names.replaceExistingBranch) &&
      (yield* gitClient.hasLocalBranch(repo, branch).pipe(Effect.mapError(queryFailed(repo))))
    ) {
      const current = yield* gitClient.getCurrentBranch(repo).pipe(Effect.orElseSucceed(() => ""))
      if (current !== branch) {
        say(`Deleting the local branch ${branch}…`)
        yield* deleteBranch(repo, branch).pipe(
          Effect.mapError((error) =>
            failed(
              `Runbooks could not delete the local branch ${branch}: ${reasonOf(error, credential.token)}`,
            ),
          ),
        )
      }
    }

    const params: CreatePullRequestParams = {
      owner: ownerRepo.owner,
      repo: ownerRepo.repo,
      title,
      body: bodyOf(values, names.description),
      baseBranch: base,
      headBranch: branch,
      commitMessage: textOf(values, names.commitMessage) || DEFAULT_COMMIT_MESSAGE,
      labels: [...listOf(values, names.labels)],
      repoPath: repo,
      host: credential.host,
    }
    say(
      `Opening a ${noun.lower} on ${credential.host} for ${ownerRepo.owner}/${ownerRepo.repo}, from ${branch} into ${base}`,
    )
    // Where the words are read: the app's, or `runbooks test`'s and `runbooks mcp`'s.
    const trust = yield* Effect.serviceOption(SystemTrust)
    // The provider's words that are no failure, without the token: a
    // progress line quotes GitHub's refusal of the labels, and the URL is
    // the provider's.
    const unsecret = (text: string) => redactSecrets(text, [credential.token])
    const progress = (line: string) => say(unsecret(line))
    const opened: Effect.Effect<
      OpenedPullRequest,
      OpenError,
      GitClient | GitHubClient | GitLabClient | FileSystem
    > =
      provider === "github"
        ? createPullRequest(credential.token, params, progress)
        : createMergeRequest(credential.token, params, progress)
    return yield* opened.pipe(
      Effect.map((request): ReadonlyArray<Event> => {
        const url = unsecret(request.url)
        return [
          log(
            `${request.alreadyOpen ? "Updated" : "Opened"} ${noun.lower} ${provider === "gitlab" ? "!" : "#"}${request.number}: ${url}`,
          ),
          { _tag: "Output", key: "PR_ID", value: String(request.number) },
          { _tag: "Output", key: "PR_URL", value: url },
        ]
      }),
      Effect.catch((error) => {
        const call = { provider, credential, branch, trust }
        const fullName = `${ownerRepo.owner}/${ownerRepo.repo}`
        if (error._tag === "PullRequestAlreadyOpen") {
          // The lookup's refusal is worded as the create's: the link to the
          // sign-in, or the wait.
          const { lookup } = error
          const refused =
            lookup._tag === "Failed"
              ? apiFailure(lookup.error, {
                  ...call,
                  outcome: `the ${noun.lower} already open from ${branch} was not looked up`,
                  forbidden: `list the ${noun.lower}s in ${fullName}`,
                })
              : undefined
          if (refused !== undefined) return Effect.fail(refused)
          return Effect.succeed<ReadonlyArray<Event>>([
            {
              _tag: "Warning",
              message: notAdopted(error, provider, branch, base, fullName, credential.token),
            },
          ])
        }
        if (error._tag === "GitHubApiError" || error._tag === "GitLabApiError") {
          const refused = apiFailure(error, {
            ...call,
            outcome: `the ${noun.lower} was not opened`,
            forbidden: `open one in ${fullName}`,
          })
          if (refused !== undefined) return Effect.fail(refused)
        }
        const reason = reasonOf(error, credential.token)
        return Effect.fail(
          failed(
            error._tag === "GitError" && isBranchExists(gitFailureOf(error))
              ? `${reason} Set Replace Existing Branch to delete it first, or choose another Branch Name.`
              : reason,
          ),
        )
      }),
    )
  })

/** The run: its progress lines as they come, then its outputs or its warning. */
export const runPullRequest = (
  p: GitPullRequestProps,
  input: PullRequestInput,
): Stream.Stream<Event, TaskError, RunServices> =>
  Stream.callback<Event, TaskError, RunServices>((queue) =>
    pullRequest(p, input, (line) => {
      Queue.offerUnsafe(queue, log(line))
    }).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => Queue.failCause(queue, cause),
        onSuccess: (events) => Effect.andThen(Queue.offerAll(queue, events), Queue.end(queue)),
      }),
    ),
  )
