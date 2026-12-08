/**
 * Where GitPullRequest's calls to the provider go, and with which token:
 * the one definition the run and the lookup share (`lookup.ts`), so the
 * lookup calls the provider only where the run would send its token.
 *
 * - The provider: the block's own (an alias locks it), else the provider
 *   of the git credential `gitAuthId` names (`providerOf`). The run adds
 *   the one provider whose token its variables hold, or of two, the one
 *   whose token is for origin's host (`providerByOrigin`), which a lookup,
 *   given no variables, never has.
 * - The token: the git credential's. A credential of another provider
 *   than the block's is refused, not passed over for another token
 *   (`gitCredentialOf`).
 * - The token goes only to the host of the repository's origin, and never
 *   over plain http (`boundCredential`).
 * - The owner and repository the request is for are the ones origin's URL
 *   names (`ownerRepoOf`).
 *
 * Each refusal is an `OriginRefused` with the words the run fails with. A
 * token is found by provider, never by the remote's host name: a
 * self-hosted instance has any host. The words quote origin's host or URL
 * only through `quoted`, as one line cut to a few hundred characters: a
 * remote can be any length, and the lookup gives these words to the window.
 */
import { Effect, Redacted, Schema } from "effect"
import {
  type BlockId,
  CredentialFailure,
  type GitCredentialRef,
} from "@runbooks/blocks-core/contract"
import { tryNormalizeGitHubHost } from "@runbooks/core/domain/git/github-host"
import { githubRepoProblem } from "@runbooks/core/domain/git/github-name"
import { gitHostFromRemoteUrl, tryNormalizeGitLabHost } from "@runbooks/core/domain/git/gitlab-host"
import { type GitRemoteOwnerRepo, gitRemoteOwnerRepo } from "@runbooks/core/domain/git/remote-url"
import { isPlainHttpRemoteUrl } from "@runbooks/core/domain/git/url"
import { TOKEN_NAMES, tokensFor, type VariablesToken } from "@runbooks/core/domain/git/token-host"
import { quoted } from "@runbooks/core/domain/vcs/forge-failure"
import type { GitPullRequestProps } from "./block.ts"
import { NOUN, type Provider } from "./fields.ts"

/** What each provider's token is called among the run's variables, and the host it is for. */
export const TOKEN_VARIABLES = {
  github: { token: "GITHUB_TOKEN", host: "GITHUB_HOST", name: "GitHub" },
  gitlab: { token: "GITLAB_TOKEN", host: "GITLAB_HOST", name: "GitLab" },
} as const

/**
 * Why the provider may not be called with what the block has, which a
 * caller branches on: the credential is another provider's, the token is
 * not for the host origin is on (or origin is plain http or names no host:
 * the token goes nowhere), or origin names no owner and repository on the
 * provider. `message` is the run's failure, with no token in it.
 */
export class OriginRefused extends Schema.TaggedError<OriginRefused>()("OriginRefused", {
  why: Schema.Literals(["otherProvider", "otherHost", "noOwnerRepository"]),
  message: Schema.String,
  /** The block whose login is at fault, and how, which the run's failure links to (`TaskFailed.credential`). */
  credential: Schema.optionalKey(CredentialFailure),
}) {}

/**
 * A refusal for the login of `source`, a sign-in at another provider or
 * host than the call needs (`pinMismatch`), which the run's failure links
 * to. A token no block gave, or none involved, names no block.
 */
const refusedFor = (
  why: "otherProvider" | "otherHost",
  message: string,
  source: BlockId | undefined,
): OriginRefused =>
  new OriginRefused({
    why,
    message,
    ...(source === undefined ? {} : { credential: { block: source, kind: "pinMismatch" } }),
  })

/** A token, the host it is for, and where it came from, for the messages. */
export interface Credential {
  readonly token: string
  readonly host: string | undefined
  readonly from: string
  /** Where it goes, in words (`VariablesToken.isFor`); none: "for" its host. */
  readonly isFor?: string
  /** The block `gitAuthId` names, whose login it is; none: it is from the run's variables. */
  readonly block: string | undefined
  /** The block that gave it: the one `gitAuthId` names, or the one that set the variable (`TaskInput.envSources`). */
  readonly source: BlockId | undefined
}

/** A host as `provider` names one, for comparing a token's host with a remote's. */
const hostFor = (provider: Provider, written: string): string | undefined =>
  provider === "github" ? tryNormalizeGitHubHost(written) : tryNormalizeGitLabHost(written)

/** A provider's name, for a message: GitHub, GitLab, or the name a credential gave. */
const providerName = (provider: string): string =>
  provider === "github" || provider === "gitlab" ? TOKEN_VARIABLES[provider].name : provider

/**
 * The provider the request goes to by what names it: the block's own (an
 * alias locks it), else the provider of the git credential `gitAuthId`
 * names when it is github or gitlab. Undefined when neither does.
 */
export const providerOf = (
  p: GitPullRequestProps,
  named: GitCredentialRef | undefined,
): Provider | undefined => {
  if (p.provider !== undefined) return p.provider
  const provider = named?.provider
  return provider === "github" || provider === "gitlab" ? provider : undefined
}

/**
 * The token of the git credential `gitAuthId` names, for `provider`. A
 * credential of another provider is refused, not passed over for another
 * token: the author named that login for this block, and a token of
 * another provider's would go unremarked.
 */
export const gitCredentialOf = (
  provider: Provider,
  named: GitCredentialRef,
): Effect.Effect<Credential, OriginRefused> => {
  if (named.provider !== provider) {
    const { name } = TOKEN_VARIABLES[provider]
    return Effect.fail(
      refusedFor(
        "otherProvider",
        `\`gitAuthId\` names ${named.block}, which signs in to ${providerName(named.provider)}, but this block opens a ${NOUN[provider].lower} on ${name}. Name a block that signs in to ${name} in \`gitAuthId\`.`,
        named.block,
      ),
    )
  }
  return Effect.succeed({
    token: Redacted.value(named.token),
    host: hostFor(provider, named.host),
    from: `the credential of ${named.block}`,
    block: named.block,
    source: named.block,
  })
}

/**
 * The provider of a request with no provider named and both a GitHub and a
 * GitLab token among the run's variables: the one whose token is for the
 * host of the repository's origin (`tokensFor`), as each provider reads
 * the host. Two tokens for it, or none, are refused: which is meant, only
 * `provider` says.
 */
export const providerByOrigin = (
  tokens: ReadonlyArray<VariablesToken>,
  remoteUrl: string,
): Effect.Effect<Provider, OriginRefused> => {
  const remoteHost = gitHostFromRemoteUrl(remoteUrl)
  if (remoteHost === undefined)
    return Effect.fail(
      refusedFor(
        "otherHost",
        `Runbooks couldn't tell which host this repository's origin is on, so it can't tell which token is for it, and sent neither. Point origin at the repository on your GitHub or GitLab host, or set provider="github" or provider="gitlab", then run this block again.`,
        undefined,
      ),
    )
  const [one, two] = tokensFor(tokens, (provider) => hostFor(provider, remoteHost))
  const origin = quoted(remoteHost, undefined)
  if (one !== undefined && two === undefined) return Effect.succeed(one.provider)
  return Effect.fail(
    refusedFor(
      "otherHost",
      two === undefined
        ? `${tokens.length === 2 ? "Neither" : "No"} token is for ${origin}, the host of this repository's origin: ${tokens.map((token) => `${token.variable} is ${token.isFor}`).join(", and ")}. Give this block a token for ${origin}, with ${TOKEN_VARIABLES.github.host}=${origin} or ${TOKEN_VARIABLES.gitlab.host}=${origin}, then run it again.`
        : `${one?.variable} and ${two.variable} are both for ${origin}, so this block can't tell where to open the request. Set provider="github" or provider="gitlab".`,
      undefined,
    ),
  )
}

/**
 * `provider`'s token among the run's variables: the one for the host of
 * the repository's origin, of GitHub's token and a GitHub Enterprise
 * Server's, else its first, which `boundCredential` refuses in its words.
 */
export const variableTokenFor = (
  provider: Provider,
  tokens: ReadonlyArray<VariablesToken>,
  remoteUrl: string,
): VariablesToken | undefined => {
  const own = tokens.filter((token) => token.provider === provider)
  const remoteHost = gitHostFromRemoteUrl(remoteUrl)
  const host = remoteHost === undefined ? undefined : hostFor(provider, remoteHost)
  return tokensFor(own, () => host)[0] ?? own[0]
}

/** Token variables, for a message: "GITHUB_TOKEN, GH_TOKEN or GITLAB_TOKEN". */
export const tokenNames = (...providers: ReadonlyArray<Provider>): string => {
  const names = providers.flatMap((provider) => TOKEN_NAMES[provider])
  const last = names.at(-1) ?? ""
  return names.length < 2 ? last : `${names.slice(0, -1).join(", ")} or ${last}`
}

/** What a credential is bound to: the token, the host it goes to, and the block that gave it. */
export interface Bound {
  readonly token: string
  readonly host: string
  readonly source: BlockId | undefined
}

/**
 * The token a call sends, bound to the repository's origin: refused when
 * origin is plain http, names no host, or is on another host than the one
 * the token is for. The provider decides which token, never origin's name.
 */
export const boundCredential = (
  provider: Provider,
  credential: Credential,
  remoteUrl: string,
): Effect.Effect<Bound, OriginRefused> => {
  const { name, host } = TOKEN_VARIABLES[provider]
  const remoteHost = gitHostFromRemoteUrl(remoteUrl)
  if (isPlainHttpRemoteUrl(remoteUrl))
    return Effect.fail(
      refusedFor(
        "otherHost",
        `This repository's origin on ${remoteHost === undefined ? "an unknown host" : quoted(remoteHost, undefined)} uses plain http, and the ${name} token is only sent over https. Point origin at an https or SSH URL, then run this block again.`,
        undefined,
      ),
    )
  const origin = remoteHost === undefined ? undefined : hostFor(provider, remoteHost)
  if (origin === undefined)
    return Effect.fail(
      refusedFor(
        "otherHost",
        `Runbooks couldn't tell which host this repository's origin is on, so the ${name} token was not sent anywhere. Point origin at the repository on your ${name} host, then run this block again.`,
        undefined,
      ),
    )
  if (credential.host !== origin) {
    // A named login wins over the variables, so only another login helps.
    const fix =
      credential.block === undefined
        ? `Give this block a token for ${origin}, with ${host}=${origin}, then run it again.`
        : `Name a block that signs in to ${origin} in \`gitAuthId\`, then run this block again.`
    return Effect.fail(
      refusedFor(
        "otherHost",
        `The ${name} token (${credential.from}) is ${credential.isFor ?? `for ${credential.host ?? "a host Runbooks can't read"}`}, but this repository's origin is on ${origin}. ${fix}`,
        credential.source,
      ),
    )
  }
  return Effect.succeed({ token: credential.token, host: origin, source: credential.source })
}

/**
 * The owner and repository origin's URL names. On GitHub the names must be
 * ones GitHub takes (`githubRepoProblem`), so a call never goes to a path
 * the owner and repository made up. `host` is the host the token goes to.
 */
export const ownerRepoOf = (
  provider: Provider,
  remoteUrl: string,
  host: string,
): Effect.Effect<GitRemoteOwnerRepo, OriginRefused> => {
  const ownerRepo = gitRemoteOwnerRepo(remoteUrl)
  if (ownerRepo === undefined)
    return Effect.fail(
      new OriginRefused({
        why: "noOwnerRepository",
        message: `Runbooks couldn't read an owner and a repository from this repository's origin, ${quoted(remoteUrl, undefined)}.`,
      }),
    )
  const notOnGitHub =
    provider === "github" ? githubRepoProblem(ownerRepo.owner, ownerRepo.repo) : undefined
  return notOnGitHub === undefined
    ? Effect.succeed(ownerRepo)
    : Effect.fail(
        new OriginRefused({
          why: "noOwnerRepository",
          message: `This repository's origin, ${quoted(remoteUrl, undefined)}, names no repository on GitHub. ${notOnGitHub} Point origin at the repository on ${host}, then run this block again.`,
        }),
      )
}
