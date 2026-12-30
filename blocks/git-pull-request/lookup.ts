import { GIT_PROVIDER_FACTS, type GitProvider } from "@runbooks/core/domain/git/providers"
import { Effect, Option, Order } from "effect"
import { defineLookup, LookupFailed, type LookupInput } from "@runbooks/blocks-core/contract"
import { repositoryChangeSummary } from "@runbooks/core/domain/files/changes"
import { GIT_VERSION_CHECK } from "@runbooks/core/domain/git/env"
import { isNoOrigin, isNoRepository } from "@runbooks/core/domain/git/failure"
import { couldNotStart, noRepositoryIn } from "@runbooks/core/domain/git/operations"
import type { GitError, GitHubApiError, GitLabApiError, SpawnError } from "@runbooks/core/errors"
import { lookupFailureText, quoted } from "@runbooks/core/domain/vcs/forge-failure"
import { redactSecrets } from "@runbooks/core/domain/vcs/redact"
import { heldTokens } from "@runbooks/core/domain/git/token-host"
import { forgeClientFor } from "@runbooks/core/domain/vcs/forgeClient"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { ForgeLabels, PullRequestState } from "@runbooks/core/services/ForgeClient"
import { GitClient } from "@runbooks/core/services/GitClient"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import { SystemTrust } from "@runbooks/core/services/SystemTrust"
import {
  type ChangesReply,
  MAX_LABELS,
  type NoLabelsWhy,
  PullRequestAsk,
  PullRequestReply,
  type StateReply,
  listable,
} from "./asks.ts"
import type { GitPullRequestProps } from "./block.ts"
import { branchProblem } from "./branch.ts"
import {
  boundCredential,
  type Credential,
  gitCredentialOf,
  type OriginRefused,
  ownerRepoOf,
  providerOf,
} from "./origin.ts"

type Services = GitClient | GitHubClient | GitLabClient | FileSystem

type NoLabels = Extract<PullRequestReply, { readonly _tag: "NoLabels" }>

const none = (why: NoLabelsWhy, said?: string): NoLabels => ({
  _tag: "NoLabels",
  why,
  ...(said === undefined ? {} : { said }),
})

const noLabelsOf = (refused: OriginRefused): NoLabels => {
  switch (refused.why) {
    case "otherProvider":
      return none("otherProvider")
    case "otherHost":
      return none("otherHost", refused.message)
    case "noOwnerRepository":
      return none("noOrigin")
    default: {
      const unhandled: never = refused.why
      return unhandled
    }
  }
}

const gitUnread = (folder: string) => (error: GitError | SpawnError) =>
  isNoRepository(error)
    ? Effect.fail(new LookupFailed({ message: noRepositoryIn(folder) }))
    : Effect.flatMap(
        error._tag === "SpawnError"
          ? couldNotStart(error, folder)
          : Effect.succeed(
              error.command === GIT_VERSION_CHECK ? error.stderr : `${error.command} failed.`,
            ),
        (why) => Effect.fail(new LookupFailed({ message: quoted(why, undefined) })),
      )

export interface Located {
  readonly folder: string
  readonly provider: GitProvider
  readonly token: string
  readonly host: string
  readonly owner: string
  readonly repo: string
}

export const locateIn = (folder: string, provider: GitProvider, credential: Credential) =>
  Effect.gen(function* () {
    const git = yield* GitClient
    const remoteUrl = yield* git
      .getRemoteUrl(folder)
      .pipe(
        Effect.catch((error): Effect.Effect<never, NoLabels | LookupFailed, FileSystem> =>
          isNoOrigin(error) ? Effect.fail(none("noOrigin")) : gitUnread(folder)(error),
        ),
      )
    const bound = yield* boundCredential(provider, credential, remoteUrl).pipe(
      Effect.mapError(noLabelsOf),
    )
    const { owner, repo } = yield* ownerRepoOf(provider, remoteUrl, bound.host).pipe(
      Effect.mapError(noLabelsOf),
    )
    const located: Located = {
      folder,
      provider,
      token: bound.token,
      host: bound.host,
      owner,
      repo,
    }
    return located
  })

const locate = (p: GitPullRequestProps, { gitCredential, repository }: LookupInput) =>
  Effect.gen(function* () {
    if (Option.isNone(gitCredential)) return yield* Effect.fail(none("noCredential"))
    const named = gitCredential.value
    const provider = providerOf(p, named)
    if (provider === undefined) return yield* Effect.fail(none("otherProvider"))
    const credential = yield* gitCredentialOf(provider, named).pipe(Effect.mapError(noLabelsOf))
    if (Option.isNone(repository)) return yield* Effect.fail(none("noRepository"))
    return yield* locateIn(repository.value.path, provider, credential)
  })

type ScopeHints = Readonly<Record<GitProvider, { readonly scopeHint?: string }>>

const LABELS_SCOPE_HINTS: ScopeHints = {
  github: {},
  gitlab: {
    scopeHint: " Its labels are read from GitLab's API, so the token needs the read_api scope.",
  },
}

const REQUEST_SCOPE_HINTS: ScopeHints = {
  github: {},
  gitlab: {
    scopeHint: " A merge request is read from GitLab's API, so the token needs the read_api scope.",
  },
}

const failureText = (
  error: GitHubApiError | GitLabApiError,
  { provider, host, token }: Located,
  scopeHints: ScopeHints,
): Effect.Effect<string> =>
  Effect.map(Effect.serviceOption(SystemTrust), (trust) =>
    lookupFailureText(error, {
      at: `${GIT_PROVIDER_FACTS[provider].name} at ${host}`,
      secret: token,
      trust,
      ...scopeHints[provider],
    }),
  )

const forgeFailed =
  (found: Located, scopeHints: ScopeHints) => (error: GitHubApiError | GitLabApiError) =>
    Effect.flatMap(failureText(error, found, scopeHints), (message) =>
      Effect.fail(new LookupFailed({ message })),
    )

const listed = (
  found: Located,
): Effect.Effect<ForgeLabels, LookupFailed, GitHubClient | GitLabClient> => {
  const failed = forgeFailed(found, LABELS_SCOPE_HINTS)
  return Effect.flatMap(forgeClientFor(found.provider), (client) =>
    client.listLabels(found.token, found.owner, found.repo, found.host),
  ).pipe(Effect.catch(failed))
}

const byName = Order.combine(
  Order.mapInput(Order.String, (name: string) => name.toLowerCase()),
  Order.String,
)

const tidy = ({ names, truncated }: ForgeLabels) => {
  const kept = new Map<string, string>()
  for (const name of names.filter(listable).sort(byName)) {
    const key = name.toLowerCase()
    if (!kept.has(key)) kept.set(key, name)
  }
  const all = [...kept.values()]
  return { names: all.slice(0, MAX_LABELS), truncated: truncated || all.length > MAX_LABELS }
}

const changes = (
  { repository, gitCredential }: LookupInput,
  base: string | undefined,
): Effect.Effect<ChangesReply, LookupFailed, GitClient | FileSystem> => {
  if (Option.isNone(repository)) return Effect.succeed({ _tag: "NoRepository" })
  const written = base?.trim()
  const named =
    written === undefined || written === ""
      ? Option.getOrUndefined(repository.value.branch)
      : written
  return repositoryChangeSummary(
    repository.value.path,
    named !== undefined && branchProblem(named) === undefined ? named : undefined,
  ).pipe(
    Effect.map((summary): ChangesReply => ({ _tag: "Changes", ...summary })),
    Effect.mapError((error) => {
      const held = heldTokens({ env: {}, gitCredential: Option.getOrUndefined(gitCredential) })
      return new LookupFailed({
        message: error.noRepository
          ? error.message
          : quoted(redactSecrets(error.message, held), undefined),
      })
    }),
  )
}

const unreadable = ({ why, said }: NoLabels): string => {
  switch (why) {
    case "noCredential":
      return "This block names no git credential with `gitAuthId`, so Runbooks can't ask the provider about the request."
    case "otherProvider":
      return "The git credential this block names is for another provider than its request's, so Runbooks can't ask the provider about the request."
    case "otherHost":
      return said ?? "The git credential is for another host than the repository's origin."
    case "noRepository":
      return "The repository this block opens its request from isn't there."
    case "noOrigin":
      return "The repository has no origin Runbooks can read, so it can't tell where the request is."
    default: {
      const unhandled: never = why
      return unhandled
    }
  }
}

export const requestState = (
  found: Located,
  number: number,
): Effect.Effect<PullRequestState, LookupFailed, GitHubClient | GitLabClient> => {
  const failed = forgeFailed(found, REQUEST_SCOPE_HINTS)
  const ref = { owner: found.owner, repo: found.repo, number }
  return Effect.flatMap(forgeClientFor(found.provider), (client) =>
    client.pullRequestState(found.token, ref, found.host),
  ).pipe(Effect.catch(failed))
}

const stateOf = (
  p: GitPullRequestProps,
  input: LookupInput,
  { number, branch }: { readonly number: number; readonly branch: string },
): Effect.Effect<StateReply, LookupFailed, Services> =>
  Effect.gen(function* () {
    const found = yield* locate(p, input).pipe(
      Effect.catchTag("NoLabels", (reply) =>
        Effect.fail(new LookupFailed({ message: unreadable(reply) })),
      ),
    )
    const git = yield* GitClient
    const [state, branchLocal] = yield* Effect.all(
      [
        Effect.option(requestState(found, number)),
        git.hasLocalBranch(found.folder, branch).pipe(Effect.catch(gitUnread(found.folder))),
      ],
      { concurrency: 2 },
    )
    return { _tag: "State", ...(Option.isSome(state) ? { state: state.value } : {}), branchLocal }
  })

export const pullRequestLookup = defineLookup({
  does: "list the labels of the repository it opens the request in, read the state of a request the block opened (open, merged or closed) and whether its branch is still in the repository, as the account its git credential is signed in as, and read which files that repository has changed",
  request: PullRequestAsk,
  reply: PullRequestReply,
  answer: (
    p: GitPullRequestProps,
    input,
    request,
  ): Effect.Effect<PullRequestReply, LookupFailed, Services> => {
    switch (request._tag) {
      case "Labels":
        return locate(p, input).pipe(
          Effect.flatMap(listed),
          Effect.map((labels): PullRequestReply => ({ _tag: "Labels", ...tidy(labels) })),
          Effect.catchTag("NoLabels", (reply) => Effect.succeed<PullRequestReply>(reply)),
        )
      case "State":
        return stateOf(p, input, request)
      case "Changes":
        return changes(input, request.base)
      default: {
        const unhandled: never = request
        return unhandled
      }
    }
  },
})
