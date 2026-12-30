import { GIT_PROVIDER_FACTS, type GitProvider } from "@runbooks/core/domain/git/providers"
import { Clock, Effect, Option, Queue, Redacted, Schema, Stream } from "effect"
import {
  type BlockId,
  type CredentialErrorKind,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { withFullStop } from "@runbooks/core/cut-text"
import { isSafeShellWord, namedWord, shellWord } from "@runbooks/core/domain/exec/blockEnv"
import { accessRefusal } from "@runbooks/core/domain/git/accessRefusal"
import {
  ended,
  type GitFailure,
  gitFailureOf,
  isNoOrigin,
  isNoRepository,
  lastLineOf,
} from "@runbooks/core/domain/git/failure"
import { earlierChangesNow, withoutCommitted } from "@runbooks/core/domain/git/earlierChanges"
import { gitFolderPart, gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
import {
  deleteBranch,
  type CreatePullRequestParams,
  couldNotStart,
  gitUnreadIn,
  noRepositoryIn,
  openRequest,
} from "@runbooks/core/domain/git/operations"
import {
  heldTokens,
  type VariablesToken,
  variablesTokens,
} from "@runbooks/core/domain/git/token-host"
import { isHttpRemoteUrl } from "@runbooks/core/domain/git/url"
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
import { PullRequestFindings } from "./findings.ts"
import { type Located, requestState } from "./lookup.ts"
import { branchProblem } from "./branch.ts"
import {
  type Bound,
  type Credential,
  boundCredential,
  gitCredentialOf,
  type OriginRefused,
  ownerRepoOf,
  providerByOrigin,
  providerOf,
  tokenNames,
  variableTokenFor,
} from "./origin.ts"
import { bodyOf, fieldsFor, formNoun, isSet, listOf, MAX_BRANCH_CHARS, textOf } from "./fields.ts"

const branchThere = (branch: string, current: string | undefined, noun: string): string => {
  const named = namedWord(branch, MAX_BRANCH_CHARS)
  const on =
    current === undefined
      ? ""
      : current === "" || current === "HEAD"
        ? ", which has no branch checked out"
        : `, which is on ${namedWord(current, MAX_BRANCH_CHARS)}`
  const command = isSafeShellWord(branch) ? ` (git switch ${shellWord(branch)})` : ""
  return (
    `${named} is already a branch in the repository${on}. ` +
    `To add changes to the ${noun} open from ${named}, as Git Push does, check out ${named} in the repository${command}, then run this block again. ` +
    `To open a new ${noun}, set Replace Existing Branch to delete ${named} first, or choose another Branch Name.`
  )
}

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
    case "other":
      return false
  }
}

export const OUTPUTS = {
  PR_ID: { sensitive: false },
  PR_URL: { sensitive: false },
} as const

type OutputKey = keyof typeof OUTPUTS
type Event = TaskEvent<OutputKey, PullRequestFindings>
type RunServices = GitClient | GitHubClient | GitLabClient | FileSystem
type PullRequestInput = TaskInput<never, string, GitPullRequestReferenced>

export const DEFAULT_COMMIT_MESSAGE = "Changes from runbook"

const failed = (message: string) => new TaskFailed({ message })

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

const refusalFailed = (refused: OriginRefused): TaskFailed =>
  refused.credential === undefined
    ? failed(refused.message)
    : credentialFailed(refused.message, refused.credential.block, refused.credential.kind)

const runProviderOf = (
  p: GitPullRequestProps,
  input: PullRequestInput,
  tokens: ReadonlyArray<VariablesToken>,
) => {
  const named = providerOf(p, input.gitCredential)
  if (named !== undefined) return Effect.succeed<GitProvider | undefined>(named)
  const [one, two] = [...new Set(tokens.map((token) => token.provider))]
  if (one === undefined)
    return Effect.fail(
      failed(
        `This block has no ${tokenNames("github", "gitlab")}. Name the block that signs in to GitHub or GitLab in \`envFrom\`, such as envFrom={["github"]}, or set provider="github" or provider="gitlab".`,
      ),
    )
  return Effect.succeed<GitProvider | undefined>(two === undefined ? one : undefined)
}

const credentialOf = (
  provider: GitProvider,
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
      own: found.own,
    }
    return credential
  })

const credentialFor = (
  provider: GitProvider,
  input: PullRequestInput,
  tokens: ReadonlyArray<VariablesToken>,
  remoteUrl: string,
) =>
  Effect.gen(function* () {
    const { name } = GIT_PROVIDER_FACTS[provider]
    const noun = GIT_PROVIDER_FACTS[provider].request.lower
    const credential = yield* credentialOf(provider, input, tokens, remoteUrl)
    if (credential === undefined)
      return yield* failed(
        `This block has no ${tokenNames(provider)}, which opening a ${noun} on ${name} needs. Name the block that signs in to ${name} in \`envFrom\`, such as envFrom={["${provider}"]}.`,
      )
    return yield* boundCredential(provider, credential, remoteUrl).pipe(
      Effect.mapError(refusalFailed),
    )
  })

const isRequestOf = (url: string, at: Located): boolean => {
  const page = URL.parse(url)
  const host = URL.parse(`https://${at.host}`)
  if (page === null || host === null) return false
  if (page.hostname.toLowerCase() !== host.hostname.toLowerCase()) return false
  if (page.port !== "" && host.port !== "" && page.port !== host.port) return false
  const repository = [
    ...at.owner.split("/"),
    at.repo,
    ...GIT_PROVIDER_FACTS[at.provider].requestPath,
  ].map((part) => part.toLowerCase())
  const path = page.pathname
    .toLowerCase()
    .split("/")
    .filter((part) => part !== "")
  return path.some(
    (_, start) =>
      repository.every((part, offset) => path[start + offset] === part) &&
      /^\d+$/.test(path[start + repository.length] ?? ""),
  )
}

const refuseEndedRequest = (
  input: PullRequestInput,
  at: Located,
  branch: string,
  emit: (event: Event) => void,
): Effect.Effect<void, TaskFailed, GitHubClient | GitLabClient> =>
  Effect.gen(function* () {
    const earlier = Option.fromUndefinedOr(input.findings).pipe(
      Option.flatMap((saved) => Schema.decodeUnknownOption(PullRequestFindings)(saved)),
    )
    if (Option.isNone(earlier)) return
    const { number, branch: openedFrom, provider, url } = earlier.value
    if (openedFrom !== branch || provider !== at.provider || !isRequestOf(url, at)) return
    const state = yield* Effect.option(requestState(at, number))
    if (Option.isNone(state) || state.value === "open") return
    emit({ _tag: "Findings", findings: { ...earlier.value, ended: state.value } })
    const noun = GIT_PROVIDER_FACTS[provider].request
    return yield* failed(
      `${noun.abbrev} ${GIT_PROVIDER_FACTS[provider].sign}${number}, from ${namedWord(branch, MAX_BRANCH_CHARS)}, was ${state.value === "merged" ? "merged" : "closed without being merged"}, so Git Push can't add to it. Nothing was pushed. Empty Branch Name, or enter another, and run again.`,
    )
  })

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

type OpenError = GitError | GitHubApiError | GitLabApiError | SpawnError | PullRequestAlreadyOpen

/** Every provider's or git's words the run shows as a warning or an error come through here, but rate-limit and certificate failures, which forge-failure.ts quotes. */
const reasonOf = (error: OpenError, secret: string, held: ReadonlyArray<string> = []): string => {
  switch (error._tag) {
    case "GitError":
      return (
        redactSecrets(error.stderr.trim(), [secret, ...held]) ||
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

const reasonIn = (
  folder: string,
  error: OpenError,
  secret: string,
  held: ReadonlyArray<string>,
): Effect.Effect<string, never, FileSystem> =>
  error._tag === "SpawnError"
    ? couldNotStart(error, folder)
    : Effect.succeed(reasonOf(error, secret, held))

const unreadIn =
  (folder: string, lead: string, held: ReadonlyArray<string>) => (error: GitError | SpawnError) =>
    Effect.flatMap(gitUnreadIn(folder, lead, held)(error), (message) =>
      Effect.fail(failed(message)),
    )

const failedInRepository = (
  folder: string,
  error: GitError | SpawnError,
  secret: string,
  held: ReadonlyArray<string>,
  lead = "",
) =>
  isNoRepository(error)
    ? Effect.fail(failed(noRepositoryIn(folder)))
    : Effect.flatMap(reasonIn(folder, error, secret, held), (reason) =>
        Effect.fail(failed(`${lead}${reason}`)),
      )

interface ApiCall {
  readonly provider: GitProvider
  readonly credential: Bound
  readonly branch: string
  readonly trust: Option.Option<SystemTrustShape>
  readonly outcome: string
  readonly forbidden: string
}

const apiFailure = (error: ForgeApiError, call: ApiCall): TaskFailed | undefined => {
  const { credential, branch } = call
  const { name } = GIT_PROVIDER_FACTS[call.provider]
  const token = credential.from
  const at = `${name} at ${credential.host}`
  const again = `run this block again with Branch Name ${branch}`
  const certificate = certificateFailureText(error, at, again, call.trust, credential.token)
  if (certificate !== undefined) return failed(certificate)
  const limited = rateLimitText(error, at, again, {
    outcome: call.outcome,
    secret: credential.token,
  })
  if (limited !== undefined) return failed(limited)
  if (error.status !== 401 && error.status !== 403) return undefined
  const reason = reasonOf(error, credential.token)
  const said = withFullStop(reason)
  const fix = credential.own
    ? {
        refused: `Where Runbooks started, set a new ${token}. Then start Runbooks again and ${again}.`,
        forbidden: `Where Runbooks started, set a ${token} that may. Then start Runbooks again and ${again}.`,
      }
    : credential.source === undefined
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

const notAdopted = (
  error: PullRequestAlreadyOpen,
  provider: GitProvider,
  branch: string,
  base: string,
  repository: string,
  secret: string,
): string => {
  const { lower } = GIT_PROVIDER_FACTS[provider].request
  const { lookup } = error
  const failure = lookup._tag === "Failed" ? reasonOf(lookup.error, secret) : ""
  const why =
    lookup._tag === "NotFound"
      ? `Runbooks found no ${lower} open from ${branch} in ${repository} into ${base}, so this block has no outputs: the open one may be from a fork's branch of the same name, or into another base branch. To open a request of its own, run this block again with another Branch Name.`
      : `Runbooks could not look it up, so this block has no outputs: ${withFullStop(failure)} Run this block again with Branch Name ${branch} to look again.`
  return `A ${lower} for ${branch} already exists, and the commits were pushed to ${branch}. ${why} (${GIT_PROVIDER_FACTS[provider].name} said: ${reasonOf(error, secret)})`
}

const pullRequest = (
  p: GitPullRequestProps,
  input: PullRequestInput,
  emit: (event: Event) => void,
) =>
  Effect.gen(function* () {
    const say = (line: string) => emit(log(line))
    const { repository } = input
    const repo = repository.path
    const tokens = variablesTokens(input.env, input.envSources)
    const decided = yield* runProviderOf(p, input, tokens)
    const named = decided === undefined ? formNoun(p.provider) : GIT_PROVIDER_FACTS[decided].request
    const names = fieldsFor(formNoun(p.provider).abbrev)
    const { values } = input

    const title = textOf(values, names.title)
    if (title === "") return yield* failed(`The ${named.lower} needs a title.`)
    const branch =
      textOf(values, names.branchName) ||
      `runbook/${Math.floor((yield* Clock.currentTimeMillis) / 1000)}`
    const branchWrong = branchProblem(branch)
    if (branchWrong !== undefined)
      return yield* failed(
        `The branch name ${namedWord(branch, MAX_BRANCH_CHARS)} is no name for a new branch: ${branchWrong}.`,
      )

    const gitClient = yield* GitClient
    const held = heldTokens(input)
    const remoteUrl = yield* gitClient
      .getRemoteUrl(repo)
      .pipe(
        Effect.catch((error) =>
          isNoOrigin(error)
            ? Effect.fail(
                failed(
                  `The repository at ${repo} has no origin remote, so there is no ${named.lower} to open. Add an origin that points at the repository on your ${decided === undefined ? "GitHub or GitLab" : GIT_PROVIDER_FACTS[decided].name} host.`,
                ),
              )
            : unreadIn(
                repo,
                `Runbooks could not read the origin of the repository at ${repo}, so nothing was committed.`,
                held,
              )(error),
        ),
      )
    const provider =
      decided ?? (yield* providerByOrigin(tokens, remoteUrl).pipe(Effect.mapError(refusalFailed)))
    const noun = GIT_PROVIDER_FACTS[provider].request
    const credential = yield* credentialFor(provider, input, tokens, remoteUrl)
    const ownerRepo = yield* ownerRepoOf(provider, remoteUrl, credential.host).pipe(
      Effect.mapError(refusalFailed),
    )

    yield* refuseEndedRequest(
      input,
      {
        folder: repo,
        provider,
        token: credential.token,
        host: credential.host,
        owner: ownerRepo.owner,
        repo: ownerRepo.repo,
      },
      branch,
      emit,
    )

    const base = textOf(values, names.baseBranch) || Option.getOrUndefined(repository.branch)
    if (base === undefined)
      return yield* failed(
        `${repository.block} checked out a tag or a commit in ${repo}, not a branch, so the ${noun.lower} has no branch to merge into. Set Base Branch to the branch it merges into.`,
      )
    const baseWrong = branchProblem(base)
    if (baseWrong !== undefined)
      return yield* failed(
        `The base branch ${namedWord(base, MAX_BRANCH_CHARS)} is no branch name: ${baseWrong}.`,
      )

    const changes = yield* gitClient
      .status(repo)
      .pipe(Effect.catch((error) => failedInRepository(repo, error, credential.token, held)))
    yield* refuseLinksIntoGit(repo, changes)
    const record = input.earlierChanges
    if (record !== undefined && !Option.contains(input.answer, "include")) {
      const { files, toldApart } = yield* earlierChangesNow(repo, record, changes).pipe(
        Effect.catch((error) => failedInRepository(repo, error, credential.token, held)),
      )
      const { length } = files
      const [counted, them] = record.more
        ? [
            `More than ${record.files.length.toLocaleString("en-US")} ${record.files.length === 1 ? "file was" : "files were"}`,
            "them",
          ]
        : length === 1
          ? ["1 file was", "it"]
          : [`${length.toLocaleString("en-US")} files were`, "them"]
      if (length > 0)
        return yield* failed(
          `${
            toldApart
              ? `${counted} changed before this runbook used the repository, and nobody has chosen to include ${them}.`
              : "This repository had more changed files than Runbooks can keep track of before this runbook used it, and nobody has chosen to include what is uncommitted now."
          } Nothing was committed. Run this again to be asked.`,
        )
    }

    if (
      isSet(values, names.replaceExistingBranch) &&
      (yield* gitClient
        .hasLocalBranch(repo, branch)
        .pipe(
          Effect.catch(
            unreadIn(repo, `Runbooks could not ask git about the repository at ${repo}.`, held),
          ),
        ))
    ) {
      const current = yield* gitClient
        .getCurrentBranch(repo)
        .pipe(
          Effect.catch(
            unreadIn(
              repo,
              "Runbooks could not read which branch is checked out, so it deleted nothing and committed nothing.",
              held,
            ),
          ),
        )
      if (current !== branch) {
        say(`Deleting the local branch ${branch}…`)
        yield* deleteBranch(repo, branch).pipe(
          Effect.catch((error) =>
            failedInRepository(
              repo,
              error,
              credential.token,
              held,
              `Runbooks could not delete the local branch ${branch}: `,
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
    const trust = yield* Effect.serviceOption(SystemTrust)
    const unsecret = (text: string) => redactSecrets(text, [credential.token, ...held])
    const progress = (line: string) => say(unsecret(line))
    const opened = openRequest(provider, credential.token, params, progress, (committed) => {
      if (record !== undefined && (record.files.length > 0 || record.more))
        emit({ _tag: "EarlierChanges", ...withoutCommitted(record, committed) })
    })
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
            `${!request.alreadyOpen ? "Opened" : request.changed ? "Updated" : "No change to"} ${noun.lower} ${GIT_PROVIDER_FACTS[provider].sign}${request.number}: ${url}`,
          ),
          { _tag: "Output", key: "PR_ID", value: String(request.number) },
          { _tag: "Output", key: "PR_URL", value: url },
          { _tag: "CheckedOut", branch },
        ]
      }),
      Effect.catch((error) => {
        const call = { provider, credential, branch, trust }
        const fullName = `${ownerRepo.owner}/${ownerRepo.repo}`
        if (error._tag === "PullRequestAlreadyOpen") {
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
            { _tag: "CheckedOut", branch },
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
        if (error._tag === "GitError") {
          const failure = gitFailureOf(error)
          if (isBranchExists(failure))
            return Effect.option(gitClient.getCurrentBranch(repo)).pipe(
              Effect.flatMap((current) =>
                Effect.fail(
                  failed(branchThere(branch, Option.getOrUndefined(current), noun.lower)),
                ),
              ),
            )
          const refusal = isHttpRemoteUrl(remoteUrl)
            ? accessRefusal(
                failure,
                {
                  provider,
                  host: credential.host,
                  source: credential.source,
                  variable: credential.from,
                  own: credential.own,
                },
                `run this block again with Branch Name ${branch}`,
                "push",
              )
            : undefined
          if (refusal !== undefined) {
            const said = quoted(redactSecrets(lastLineOf(error), held), credential.token)
            const { tokenWithheld } = error
            if (tokenWithheld !== undefined)
              return Effect.fail(
                failed(
                  `Git pushed ${branch} to ${tokenWithheld.host ?? "the push URL of origin"} with its own sign-in and was refused${ended(said)}`,
                ),
              )
            return Effect.fail(
              new TaskFailed({
                message: `Git could not push ${branch} to origin${ended(said)} ${refusal.text}`,
                ...(refusal.credential === undefined ? {} : { credential: refusal.credential }),
              }),
            )
          }
        }
        return Effect.flatMap(reasonIn(repo, error, credential.token, held), (reason) =>
          Effect.fail(failed(reason)),
        )
      }),
      Effect.tapError(() =>
        gitClient.getCurrentBranch(repo).pipe(
          Effect.orElseSucceed(() => ""),
          Effect.flatMap((current) =>
            Effect.sync(() => {
              if (current === branch) emit({ _tag: "CheckedOut", branch })
            }),
          ),
        ),
      ),
    )
  })

export const runPullRequest = (
  p: GitPullRequestProps,
  input: PullRequestInput,
): Stream.Stream<Event, TaskError, RunServices> =>
  Stream.callback<Event, TaskError, RunServices>((queue) =>
    pullRequest(p, input, (event) => {
      Queue.offerUnsafe(queue, event)
    }).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => Queue.failCause(queue, cause),
        onSuccess: (events) => Effect.andThen(Queue.offerAll(queue, events), Queue.end(queue)),
      }),
    ),
  )
