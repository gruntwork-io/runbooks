/**
 * GitPullRequest's lookup (`TaskBlock.lookup`): what its form asks while it
 * is open. Labels are the names of the labels of the repository the
 * request is opened in, as the account the block's git credential
 * (`gitAuthId`) is signed in as, for the dropdown of the Labels field.
 *
 * - It asks the provider only where the run would send its token: the
 *   provider, the token and the host are `origin.ts`'s, the repository is
 *   the one the engine gives (`LookupInput.repository`, never the
 *   request's), and origin is read from it through git. A block with no
 *   `gitAuthId` has no list: the token in its variables is the run's, which
 *   a lookup is never given.
 * - Where it may not ask, it says so (`NoLabels`) and asks nothing.
 * - The reply holds names alone, at most `MAX_LABELS` of them, sorted
 *   without regard to case, each once, and says when there are more (a
 *   repository whose labels fill more pages than the provider's client
 *   reads is `truncated` too, not a failure). A name over `MAX_LABEL_CHARS`
 *   characters, or blank, or with a control character or half a surrogate
 *   pair, is left out: the window draws the rest with their invisible
 *   characters marked.
 * - The provider's failure is its words, quoted with no token in them, and
 *   for a rate limit or a certificate what to do (`lookupFailureText`).
 */
import { Effect, Option } from "effect"
import { defineLookup, LookupFailed, type LookupInput } from "@runbooks/blocks-core/contract"
import { LONE_SURROGATE } from "@runbooks/core/document/invisible"
import { repositoryChangeSummary } from "@runbooks/core/domain/files/changes"
import type { GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { lookupFailureText, quoted } from "@runbooks/core/domain/vcs/forge-failure"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { ForgeLabels } from "@runbooks/core/services/ForgeClient"
import { GitClient } from "@runbooks/core/services/GitClient"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import { SystemTrust } from "@runbooks/core/services/SystemTrust"
import {
  type ChangesReply,
  MAX_LABEL_CHARS,
  MAX_LABELS,
  type NoLabelsWhy,
  PullRequestAsk,
  PullRequestReply,
} from "./asks.ts"
import type { GitPullRequestProps } from "./block.ts"
import { branchProblem } from "./branch.ts"
import type { Provider } from "./fields.ts"
import {
  boundCredential,
  gitCredentialOf,
  type OriginRefused,
  ownerRepoOf,
  providerOf,
  TOKEN_VARIABLES,
} from "./origin.ts"

/** What an answer asks for, as a block's functions together do (`defineTask` takes the widest, which `run` also asks for). */
type Services = GitClient | GitHubClient | GitLabClient | FileSystem

type NoLabels = Extract<PullRequestReply, { readonly _tag: "NoLabels" }>

const none = (why: NoLabelsWhy, said?: string): NoLabels => ({
  _tag: "NoLabels",
  why,
  ...(said === undefined ? {} : { said }),
})

/** A refusal of `origin.ts` as the reply that says why there is no list. */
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

/** Where the labels are, and the token that may ask for them. */
interface Located {
  readonly provider: Provider
  readonly token: string
  /** The host the token goes to, as `host[:port]`. */
  readonly host: string
  readonly owner: string
  readonly repo: string
}

/**
 * The repository's place on the provider, and the token bound to it, or
 * why there is none (`NoLabels`, as the failure).
 */
const locate = (p: GitPullRequestProps, { gitCredential, repository }: LookupInput) =>
  Effect.gen(function* () {
    if (Option.isNone(gitCredential)) return yield* Effect.fail(none("noCredential"))
    const named = gitCredential.value
    const provider = providerOf(p, named)
    if (provider === undefined) return yield* Effect.fail(none("otherProvider"))
    const credential = yield* gitCredentialOf(provider, named).pipe(Effect.mapError(noLabelsOf))
    if (Option.isNone(repository)) return yield* Effect.fail(none("noRepository"))
    const git = yield* GitClient
    const remoteUrl = yield* git
      .getRemoteUrl(repository.value.path)
      .pipe(Effect.mapError(() => none("noOrigin")))
    const bound = yield* boundCredential(provider, credential, remoteUrl).pipe(
      Effect.mapError(noLabelsOf),
    )
    const { owner, repo } = yield* ownerRepoOf(provider, remoteUrl, bound.host).pipe(
      Effect.mapError(noLabelsOf),
    )
    const located: Located = { provider, token: bound.token, host: bound.host, owner, repo }
    return located
  })

/** `error`, the provider's failure, in words the person acts on, with no token in them. */
const failureText = (
  error: GitHubApiError | GitLabApiError,
  { provider, host, token }: Located,
): Effect.Effect<string> =>
  Effect.map(Effect.serviceOption(SystemTrust), (trust) =>
    lookupFailureText(error, {
      at: `${TOKEN_VARIABLES[provider].name} at ${host}`,
      secret: token,
      trust,
      ...(provider === "gitlab"
        ? {
            scopeHint:
              " Its labels are read from GitLab's API, so the token needs the read_api scope.",
          }
        : {}),
    }),
  )

/**
 * The names of the repository's labels, as the provider lists them, and
 * whether it has more than its client read: its failure as the lookup's.
 */
const listed = (
  found: Located,
): Effect.Effect<ForgeLabels, LookupFailed, GitHubClient | GitLabClient> => {
  const failed = (error: GitHubApiError | GitLabApiError) =>
    Effect.flatMap(failureText(error, found), (message) =>
      Effect.fail(new LookupFailed({ message })),
    )
  return found.provider === "github"
    ? Effect.flatMap(GitHubClient, (client) =>
        client.listLabels(found.token, found.owner, found.repo, found.host),
      ).pipe(Effect.catch(failed))
    : Effect.flatMap(GitLabClient, (client) =>
        client.listLabels(found.token, found.owner, found.repo, found.host),
      ).pipe(Effect.catch(failed))
}

/** Whether `name` is one the reply lists: text with no control character, of at most `MAX_LABEL_CHARS` characters. */
const listable = (name: string): boolean =>
  name.trim() !== "" &&
  name.length <= MAX_LABEL_CHARS &&
  !/\p{Cc}/u.test(name) &&
  !LONE_SURROGATE.test(name)

/** Code unit order of the name without its case, then with it: the same on every system. */
const byName = (a: string, b: string): number => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()]
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
}

/**
 * The names a reply lists of what the provider listed: those it takes,
 * sorted, each once in any case, the first `MAX_LABELS`. It is `truncated`
 * when more were left out, or when the provider has more than its client
 * read (`ForgeLabels.truncated`): the names sorted are those of the pages
 * read.
 */
const tidy = ({ names, truncated }: ForgeLabels) => {
  const kept = new Map<string, string>()
  for (const name of names.filter(listable).sort(byName)) {
    const key = name.toLowerCase()
    if (!kept.has(key)) kept.set(key, name)
  }
  const all = [...kept.values()]
  return { names: all.slice(0, MAX_LABELS), truncated: truncated || all.length > MAX_LABELS }
}

/**
 * What the repository's changes come to: nothing till the block that makes
 * it has. The commits ahead are counted from `base` as typed, else the
 * branch that block checked out, the base the run will use; a base that is
 * no branch name counts none.
 */
const changes = (
  { repository }: LookupInput,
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
    // git's words, as the host's are: one line, with no control character.
    Effect.mapError((error) => new LookupFailed({ message: quoted(error.message, undefined) })),
  )
}

export const pullRequestLookup = defineLookup({
  does: "list the labels of the repository it opens the request in, as the account its git credential is signed in as, and read which files that repository has changed",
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
      case "Changes":
        return changes(input, request.base)
      default: {
        const unhandled: never = request
        return unhandled
      }
    }
  },
})
