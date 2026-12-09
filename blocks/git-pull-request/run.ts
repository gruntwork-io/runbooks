/**
 * GitPullRequest's run: from the repository `repository` names, it commits
 * the changes to a new branch, pushes it, and opens a pull or merge request
 * from it, through the domain's createPullRequest and createMergeRequest
 * (packages/core/src/domain/git/operations.ts), which push only through
 * GitCliClient.push.
 *
 * Before any of that, it checks without changing anything:
 * - the provider: the block's own, else the login's, else the one whose
 *   token the run holds, or of two, the one whose token is for origin's
 *   host;
 * - the token: the provider's (`variablesTokens` gives the rule), sent
 *   only when the host it is for is the host of the repository's origin,
 *   and never over plain http;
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
 * branch, as its view's Git Push does. When that request can't be found, from the same branch of the
 * same repository into the base, the run ends as a warning that says why,
 * with no outputs. A lookup the provider refuses the token for, or
 * rate-limits, fails the run as the create's would (`apiFailure`).
 */
import { Clock, Effect, Option, Queue, Redacted, Stream } from "effect"
import {
  type BlockId,
  type CredentialErrorKind,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { type GitFailure, gitFailureOf } from "@runbooks/core/domain/git/failure"
import { gitFolderPart, gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
import {
  createMergeRequest,
  createPullRequest,
  deleteBranch,
  type CreatePullRequestParams,
  type OpenedPullRequest,
} from "@runbooks/core/domain/git/operations"
import { type VariablesToken, variablesTokens } from "@runbooks/core/domain/git/token-host"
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
import type { PullRequestFindings } from "./findings.ts"
import { branchProblem } from "./branch.ts"
import {
  type Credential,
  boundCredential,
  gitCredentialOf,
  type OriginRefused,
  ownerRepoOf,
  providerByOrigin,
  providerOf,
  TOKEN_VARIABLES,
  tokenNames,
  variableTokenFor,
} from "./origin.ts"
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

/**
 * Why a run can't make `branch`: it is a branch already, and the repository
 * is on `current` (`HEAD` when detached). A Git Push meets it once the
 * repository was moved off the request's branch, which the run picks up on
 * only when it is checked out; a first run, when an earlier one left it.
 */
const branchThere = (branch: string, current: string, noun: string): string =>
  `${branch} is already a branch in the repository, which ${current === "" || current === "HEAD" ? "has no branch checked out" : `is on ${current}`}. ` +
  `To add changes to the ${noun} open from ${branch}, as Git Push does, check out ${branch} in the repository (git switch ${branch}), then run this block again. ` +
  `To open a new ${noun}, set Replace Existing Branch to delete ${branch} first, or choose another Branch Name.`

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
type Event = TaskEvent<OutputKey, PullRequestFindings>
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

/** A refusal as the run fails with it, linking the login at fault, if one is. */
const refusalFailed = (refused: OriginRefused): TaskFailed =>
  refused.credential === undefined
    ? failed(refused.message)
    : credentialFailed(refused.message, refused.credential.block, refused.credential.kind)

/**
 * The provider the request goes to, as far as the run can tell before it
 * reads origin: what names it (`providerOf`: the block's own, else the git
 * credential's), else the one provider whose token the run's variables
 * hold. Undefined with both tokens: origin's host decides
 * (`providerByOrigin`).
 */
const runProviderOf = (
  p: GitPullRequestProps,
  input: PullRequestInput,
  tokens: ReadonlyArray<VariablesToken>,
) => {
  const named = providerOf(p, input.gitCredential)
  if (named !== undefined) return Effect.succeed<Provider | undefined>(named)
  const [one, two] = [...new Set(tokens.map((token) => token.provider))]
  if (one === undefined)
    return Effect.fail(
      failed(
        `This block has no ${tokenNames("github", "gitlab")}. Name the block that signs in to GitHub or GitLab in \`envFrom\`, such as envFrom={["github"]}, or set provider="github" or provider="gitlab".`,
      ),
    )
  return Effect.succeed<Provider | undefined>(two === undefined ? one : undefined)
}

/**
 * The token for `provider`: the git credential `gitAuthId` names
 * (`gitCredentialOf`), else the provider's among the run's variables
 * (`variablesTokens`) for origin's host (`variableTokenFor`).
 */
const credentialOf = (
  provider: Provider,
  input: PullRequestInput,
  tokens: ReadonlyArray<VariablesToken>,
  remoteUrl: string,
) =>
  Effect.gen(function* () {
    const named = input.gitCredential
    if (named !== undefined)
      return yield* gitCredentialOf(provider, named).pipe(Effect.mapError(refusalFailed))
    const found = variableTokenFor(provider, tokens, remoteUrl)
    if (found === undefined) return undefined
    const credential: Credential = {
      token: Redacted.value(found.token),
      host: found.host,
      from: found.variable,
      isFor: found.isFor,
      block: undefined,
      source: found.source,
    }
    return credential
  })

/** The token the run sends, found, then bound to the repository's origin (`boundCredential`). */
const credentialFor = (
  provider: Provider,
  input: PullRequestInput,
  tokens: ReadonlyArray<VariablesToken>,
  remoteUrl: string,
) =>
  Effect.gen(function* () {
    const { name } = TOKEN_VARIABLES[provider]
    const noun = NOUN[provider].lower
    const credential = yield* credentialOf(provider, input, tokens, remoteUrl)
    if (credential === undefined)
      return yield* failed(
        `This block has no ${tokenNames(provider)}, which opening a ${noun} on ${name} needs. Name the block that signs in to ${name} in \`envFrom\`, such as envFrom={["${provider}"]}.`,
      )
    return yield* boundCredential(provider, credential, remoteUrl).pipe(
      Effect.mapError(refusalFailed),
    )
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
    const repo = repository.path
    const tokens = variablesTokens(input.env, input.envSources)
    const decided = yield* runProviderOf(p, input, tokens)
    // Until origin decides between two tokens, the words are the form's.
    const named = decided === undefined ? formNoun(p.provider) : NOUN[decided]
    const names = fieldsFor(formNoun(p.provider).abbrev)
    const { values } = input

    const title = textOf(values, names.title)
    if (title === "") return yield* failed(`The ${named.lower} needs a title.`)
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
            `The repository at ${repo} has no origin remote, so there is no ${named.lower} to open. Add an origin that points at the repository on your ${decided === undefined ? "GitHub or GitLab" : TOKEN_VARIABLES[decided].name} host.`,
          ),
        ),
      )
    const provider =
      decided ?? (yield* providerByOrigin(tokens, remoteUrl).pipe(Effect.mapError(refusalFailed)))
    const noun = NOUN[provider]
    const credential = yield* credentialFor(provider, input, tokens, remoteUrl)
    const ownerRepo = yield* ownerRepoOf(provider, remoteUrl, credential.host).pipe(
      Effect.mapError(refusalFailed),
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
      remoteUrl,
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
          {
            _tag: "Findings",
            findings: {
              provider,
              number: request.number,
              url,
              branch,
              alreadyOpen: request.alreadyOpen,
              changed: request.changed,
            },
          },
          log(
            `${!request.alreadyOpen ? "Opened" : request.changed ? "Updated" : "No change to"} ${noun.lower} ${provider === "gitlab" ? "!" : "#"}${request.number}: ${url}`,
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
        if (error._tag === "GitError" && isBranchExists(gitFailureOf(error)))
          return gitClient.getCurrentBranch(repo).pipe(
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((current) =>
              Effect.fail(failed(branchThere(branch, current, noun.lower))),
            ),
          )
        return Effect.fail(failed(reasonOf(error, credential.token)))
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
