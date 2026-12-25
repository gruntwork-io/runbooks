import { Effect, Option, Result } from "effect"
import { GitClient } from "../../services/GitClient.ts"
import type { GitClientShape, GitIdentity } from "../../services/GitClient.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import type {
  ForgeApiError,
  ForgeClientShape,
  OpenPullRequestQuery,
  PullRequestParams,
  PullRequestResult,
} from "../../services/ForgeClient.ts"
import { GitHubClient } from "../../services/GitHubClient.ts"
import { GitLabClient } from "../../services/GitLabClient.ts"
import { SystemTrust } from "../../services/SystemTrust.ts"
import { GitError, PullRequestAlreadyOpen } from "../../errors/index.ts"
import type { SpawnError } from "../../errors/index.ts"
import { GIT_PROVIDER_FACTS, type GitProvider } from "./providers.ts"
import { isNoOrigin } from "./failure.ts"
import { redactSecrets } from "../vcs/redact.ts"
import { gitlabBaseUrlFromRemoteUrl } from "./gitlab-host.ts"
import { gitCredentialUsername } from "./url.ts"
import { withTrustReread } from "../vcs/forge-failure.ts"

const PROTECTED_BRANCHES = new Set([
  "main",
  "master",
  "develop",
  "dev",
  "staging",
  "release",
  "prod",
  "production",
])

export interface CreatePullRequestParams {
  readonly owner: string
  readonly repo: string
  readonly title: string
  readonly body?: string
  readonly baseBranch: string
  readonly headBranch: string
  readonly commitMessage: string
  readonly labels?: string[]
  readonly repoPath: string
  readonly remoteUrl: string
  readonly host?: string
}

export const deleteBranch = (repoPath: string, branch: string) =>
  Effect.gen(function* () {
    if (PROTECTED_BRANCHES.has(branch)) {
      return yield* new GitError({
        command: "branch -d",
        stderr: `Refusing to delete protected branch: ${branch}`,
        exitCode: 1,
      })
    }

    const gitClient = yield* GitClient

    const current = yield* gitClient.getCurrentBranch(repoPath).pipe(Effect.orElseSucceed(() => ""))
    if (current === branch) {
      return yield* new GitError({
        command: "branch -d",
        stderr: `Cannot delete branch ${branch} because it is currently checked out`,
        exitCode: 1,
      })
    }

    return yield* gitClient.deleteBranch(repoPath, branch)
  })

export const whileAsking = (lead: string) => (error: GitError | SpawnError) =>
  error._tag === "SpawnError"
    ? error
    : new GitError({
        command: error.command,
        stderr: `${lead} ${error.command} failed:\n${error.stderr}`,
        ...(error.stoppedByRunbooks
          ? { exitCode: 1, stoppedByRunbooks: true }
          : { exitCode: error.exitCode }),
      })

export const gitUnread =
  (lead: string, secrets: ReadonlyArray<string>) =>
  (error: GitError | SpawnError): string => {
    const asked = whileAsking(lead)(error)
    return asked._tag === "SpawnError"
      ? `${lead} Runbooks could not start ${asked.command}. Install Git and try again.`
      : redactSecrets(asked.stderr.trim(), secrets)
  }

const inRepo = (repoPath: string, rel: string) =>
  repoPath.endsWith("/") ? `${repoPath}${rel}` : `${repoPath}/${rel}`

const detectEmbeddedRepos = (repoPath: string) =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const fs = yield* FileSystem
    const entries = yield* git
      .status(repoPath)
      .pipe(
        Effect.mapError(
          whileAsking(
            "Runbooks could not tell which folders are repositories of their own, so it committed nothing.",
          ),
        ),
      )
    const dirs = entries
      .filter((e) => e.status === "??" && e.path.endsWith("/"))
      .map((e) => e.path.replace(/\/+$/, ""))
    const embedded: string[] = []
    for (const rel of dirs) {
      if (yield* fs.exists(inRepo(repoPath, `${rel}/.git`))) {
        embedded.push(rel)
      }
    }
    return embedded
  })

const FALLBACK_COMMIT_EMAIL = "runbooks-noreply@gruntwork.io"

const toCommitIdentity = (user: {
  readonly login: string
  readonly name?: string | undefined
  readonly email?: string | undefined
}): GitIdentity => ({
  name: user.name?.trim() || user.login || "Runbooks",
  email: user.email?.trim() || FALLBACK_COMMIT_EMAIL,
})

const resolveAuthor = (forge: ForgeClientShape<ForgeApiError>, token: string, host?: string) =>
  Effect.flatMap(Effect.serviceOption(SystemTrust), (trust) =>
    withTrustReread(trust, forge.validateToken(token, host)).pipe(
      Effect.map((validation): GitIdentity | undefined => toCommitIdentity(validation.user)),
      Effect.catch((error) =>
        error.status === 401 ? Effect.fail(error) : Effect.succeed(undefined),
      ),
    ),
  )

export const gitlabInstanceForRemoteUrl = (remoteUrl: string, purpose: string) => {
  const baseUrl = gitlabBaseUrlFromRemoteUrl(remoteUrl)
  if (baseUrl) return Effect.succeed(baseUrl)
  // The remote stays out of the message: one that doesn't parse may still hold a credential.
  return Effect.fail(
    new GitError({
      command: "resolve gitlab instance",
      stderr: remoteUrl
        ? "Couldn't tell which GitLab instance this repository's origin remote is on, so the GitLab " +
          "token was not sent anywhere. Point origin at the project on your GitLab instance (an " +
          `https:// URL or git@<host>:<group>/<project>.git) before ${purpose}.`
        : "This repository has no origin remote, so there is no GitLab instance to send the GitLab " +
          `token to. Add an origin that points at the project on your GitLab instance before ${purpose}.`,
      exitCode: 1,
    }),
  )
}

const gitlabInstanceForRepo = (repoPath: string, purpose: string) =>
  Effect.gen(function* () {
    const gitClient = yield* GitClient
    const remoteUrl = yield* gitClient.getRemoteUrl(repoPath).pipe(
      Effect.catchIf(isNoOrigin, () => Effect.succeed("")),
      Effect.mapError(
        whileAsking(
          "Runbooks could not read this repository's origin, so it sent the GitLab token nowhere.",
        ),
      ),
    )
    return yield* gitlabInstanceForRemoteUrl(remoteUrl, purpose)
  })

const againstBase = <A>(
  repoPath: string,
  baseBranch: string,
  unborn: A,
  count: (git: GitClientShape, ref: string) => Effect.Effect<A, GitError | SpawnError>,
) =>
  Effect.gen(function* () {
    const git = yield* GitClient
    for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`]) {
      if (!(yield* git.hasRef(repoPath, ref))) continue
      const counted = yield* count(git, ref).pipe(
        Effect.catch((error) =>
          Effect.flatMap(git.hasRef(repoPath, "HEAD"), (born) =>
            born ? Effect.fail(error) : Effect.succeed(unborn),
          ),
        ),
      )
      return Option.some(counted)
    }
    return Option.none<A>()
  })

export const commitsAheadOfBase = (repoPath: string, baseBranch: string) =>
  againstBase(repoPath, baseBranch, 0, (git, ref) => git.countCommitsNotIn(repoPath, ref)).pipe(
    Effect.map(Option.getOrElse(() => 0)),
  )

export type OpenedPullRequest = PullRequestResult & {
  readonly alreadyOpen: boolean
  readonly changed: boolean
}

const adoptOpenRequest = (
  forge: ForgeClientShape<ForgeApiError>,
  token: string,
  { owner, repo, baseBranch, headBranch }: OpenPullRequestQuery,
  host: string | undefined,
  refusal: string,
  provider: GitProvider,
  changed: boolean,
  onProgress?: (line: string) => void,
) =>
  Effect.gen(function* () {
    const query: OpenPullRequestQuery = { owner, repo, baseBranch, headBranch }
    const found = yield* forge
      .findOpenPullRequest(token, query, host)
      .pipe(
        Effect.mapError(
          (error) => new PullRequestAlreadyOpen({ refusal, lookup: { _tag: "Failed", error } }),
        ),
      )
    if (Option.isNone(found))
      return yield* new PullRequestAlreadyOpen({ refusal, lookup: { _tag: "NotFound" } })
    const noun = GIT_PROVIDER_FACTS[provider].request.lower
    const open = `A ${noun} from ${query.headBranch} is already open (${GIT_PROVIDER_FACTS[provider].sign}${found.value.number})`
    yield* makeReport(onProgress)(
      changed
        ? `${open}, so the pushed commits updated it instead of opening a new one. Its title, description and labels were left as they are.`
        : `${open}, and this run had no new changes to commit and no commits to push, so it is as it was.`,
    )
    const adopted: OpenedPullRequest = { ...found.value, alreadyOpen: true, changed }
    return adopted
  })

const alreadyPushedMessage = (
  noun: string,
  branch: string,
  baseBranch: string,
  headBranch: string,
) =>
  `Nothing to commit: no files changed, and the commits on ${branch} that ${baseBranch} doesn't have are already on origin, so a ${noun} from ${headBranch} would only repeat them. ` +
  `To add changes to the ${noun} open from ${branch}, make them, then run this block again with ${branch} as the Branch Name: that also opens a ${noun} from ${branch} if there is none yet.`

const makeReport = (onProgress?: (line: string) => void) => (line: string) =>
  Effect.sync(() => onProgress?.(line))

const runGitSteps = (
  token: string,
  provider: GitProvider,
  params: CreatePullRequestParams,
  author: GitIdentity | undefined,
  onProgress?: (line: string) => void,
) =>
  Effect.gen(function* () {
    const gitClient = yield* GitClient
    const report = makeReport(onProgress)

    if (params.headBranch === params.baseBranch || PROTECTED_BRANCHES.has(params.headBranch)) {
      const reason =
        params.headBranch === params.baseBranch
          ? "it is the base branch"
          : "it is a protected branch"
      return yield* new GitError({
        command: "checkout -b",
        stderr: `Refusing to commit to ${params.headBranch}: ${reason}. Choose a new branch name for the changes.`,
        exitCode: 1,
      })
    }

    const current = yield* gitClient
      .getCurrentBranch(params.repoPath)
      .pipe(
        Effect.mapError(
          whileAsking(
            "Runbooks could not read which branch is checked out, so it committed nothing.",
          ),
        ),
      )
    const resuming = current === params.headBranch

    const embedded = yield* detectEmbeddedRepos(params.repoPath)
    if (embedded.length > 0) {
      yield* report(
        `Skipping ${embedded.length} embedded git ${
          embedded.length === 1 ? "repository" : "repositories"
        } (cloned into the workspace; not committed as submodules): ${embedded.join(", ")}`,
      )
    }

    yield* report("Staging changes…")
    yield* gitClient.stageAll(params.repoPath, embedded)

    const hasStaged = (yield* gitClient.status(params.repoPath)).some((e) => e.status !== "??")
    if (!hasStaged) {
      const onBase = yield* againstBase(params.repoPath, params.baseBranch, false, (git, ref) =>
        git.hasCommitsNotIn(params.repoPath, ref),
      ).pipe(
        Effect.mapError(
          whileAsking(
            `Runbooks could not tell whether this branch has commits that ${params.baseBranch} doesn't have, so it committed nothing.`,
          ),
        ),
      )
      if (!Option.getOrElse(onBase, () => false)) {
        return yield* new GitError({
          command: "commit",
          stderr: Option.isNone(onBase)
            ? `Nothing to commit: no files changed. Runbooks found no branch ${params.baseBranch} in this repository, neither origin's copy nor a local one, so it has no commits to compare with it. Check Base Branch.`
            : `Nothing to commit: no files changed, and there are no commits that ${params.baseBranch} doesn't already have.`,
          exitCode: 1,
        })
      }
      if (!resuming && !(yield* gitClient.hasCommitsNotOnRemote(params.repoPath, "origin"))) {
        return yield* new GitError({
          command: "commit",
          stderr: alreadyPushedMessage(
            GIT_PROVIDER_FACTS[provider].request.lower,
            current || "HEAD",
            params.baseBranch,
            params.headBranch,
          ),
          exitCode: 1,
        })
      }
    }

    const changed =
      hasStaged ||
      !resuming ||
      (yield* gitClient
        .hasCommitsNotOnRemote(params.repoPath, "origin")
        .pipe(Effect.orElseSucceed(() => true)))

    if (resuming) {
      yield* report(`${params.headBranch} is already checked out, so this run adds to it…`)
    } else {
      yield* report(`Creating branch ${params.headBranch}…`)
      yield* gitClient.createBranch(params.repoPath, params.headBranch)
    }

    if (hasStaged) {
      yield* report("Committing changes…")
      yield* gitClient.commit(params.repoPath, params.commitMessage, { author })
    } else {
      yield* report(
        changed
          ? "Nothing new to commit, but the commits already on this branch aren't on origin yet, so this run pushes them…"
          : "Nothing new to commit, and the commits on this branch are already on origin…",
      )
    }

    yield* report(`Pushing ${params.headBranch} to origin…`)
    yield* gitClient.push(params.repoPath, "origin", params.headBranch, {
      auth: { token, username: gitCredentialUsername(provider), url: params.remoteUrl },
      setUpstream: true,
    })
    return changed
  })

export const createPullRequest = (
  token: string,
  params: CreatePullRequestParams,
  onProgress?: (line: string) => void,
) =>
  Effect.gen(function* () {
    const ghClient = yield* GitHubClient
    const author = yield* resolveAuthor(ghClient, token, params.host)
    const changed = yield* runGitSteps(token, "github", params, author, onProgress)

    const report = makeReport(onProgress)

    yield* report("Opening pull request…")
    const prParams: PullRequestParams = {
      owner: params.owner,
      repo: params.repo,
      title: params.title,
      body: params.body,
      baseBranch: params.baseBranch,
      headBranch: params.headBranch,
      labels: params.labels,
    }

    const trust = yield* Effect.serviceOption(SystemTrust)
    const created = ghClient.createPullRequest(token, prParams, params.host).pipe(
      Effect.map(Result.succeed),
      Effect.catchTag("OpenRequestExists", (exists) => Effect.succeed(Result.fail(exists))),
    )
    const answer = yield* withTrustReread(trust, created)
    const pr: OpenedPullRequest = Result.isSuccess(answer)
      ? { ...answer.success, alreadyOpen: false, changed }
      : yield* adoptOpenRequest(
          ghClient,
          token,
          prParams,
          params.host,
          answer.failure.refusal,
          "github",
          changed,
          onProgress,
        )

    if (pr.labelsRefused !== undefined)
      yield* report(
        `Warning: PR #${pr.number} was created but labels could not be applied: ${pr.labelsRefused}`,
      )

    return pr
  })

export const createMergeRequest = (
  token: string,
  params: CreatePullRequestParams,
  onProgress?: (line: string) => void,
) =>
  Effect.gen(function* () {
    const glClient = yield* GitLabClient
    const report = makeReport(onProgress)

    const baseUrl = yield* gitlabInstanceForRepo(params.repoPath, "creating a merge request")

    const author = yield* resolveAuthor(glClient, token, baseUrl)
    const changed = yield* runGitSteps(token, "gitlab", params, author, onProgress)

    yield* report("Opening merge request…")
    const mrParams: PullRequestParams = {
      owner: params.owner,
      repo: params.repo,
      title: params.title,
      body: params.body,
      baseBranch: params.baseBranch,
      headBranch: params.headBranch,
      labels: params.labels,
    }

    const trust = yield* Effect.serviceOption(SystemTrust)
    const created = glClient.createPullRequest(token, mrParams, baseUrl).pipe(
      Effect.map(Result.succeed),
      Effect.catchTag("OpenRequestExists", (exists) => Effect.succeed(Result.fail(exists))),
    )
    const answer = yield* withTrustReread(trust, created)
    return Result.isSuccess(answer)
      ? { ...answer.success, alreadyOpen: false, changed }
      : yield* adoptOpenRequest(
          glClient,
          token,
          mrParams,
          baseUrl,
          answer.failure.refusal,
          "gitlab",
          changed,
          onProgress,
        )
  })
