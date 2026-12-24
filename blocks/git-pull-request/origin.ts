import {
  GIT_PROVIDER_FACTS,
  type GitProvider,
  isGitProvider,
} from "@runbooks/core/domain/git/providers"
import { Effect, Redacted, Schema } from "effect"
import {
  type BlockId,
  CredentialFailure,
  type GitCredentialRef,
} from "@runbooks/blocks-core/contract"
import { isGitHubHost, tryNormalizeGitHubHost } from "@runbooks/core/domain/git/github-host"
import { githubRepoProblem } from "@runbooks/core/domain/git/github-name"
import {
  DEFAULT_GITLAB_HOST,
  gitHostFromRemoteUrl,
  tryNormalizeGitLabHost,
} from "@runbooks/core/domain/git/gitlab-host"
import { type GitRemoteOwnerRepo, gitRemoteOwnerRepo } from "@runbooks/core/domain/git/remote-url"
import { isPlainHttpRemoteUrl } from "@runbooks/core/domain/git/url"
import {
  HOST_VARIABLE,
  TOKEN_NAMES,
  tokensFor,
  type VariablesToken,
} from "@runbooks/core/domain/git/token-host"
import { quoted } from "@runbooks/core/domain/vcs/forge-failure"
import type { GitPullRequestProps } from "./block.ts"
import { NOUN } from "./fields.ts"

export const TOKEN_VARIABLES = {
  github: { host: HOST_VARIABLE.github },
  gitlab: { host: HOST_VARIABLE.gitlab },
} as const

export class OriginRefused extends Schema.TaggedError<OriginRefused>()("OriginRefused", {
  why: Schema.Literals(["otherProvider", "otherHost", "noOwnerRepository"]),
  message: Schema.String,
  credential: Schema.optionalKey(CredentialFailure),
}) {}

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

export interface Credential {
  readonly token: string
  readonly host: string | undefined
  readonly from: string
  readonly isFor?: string
  readonly block: string | undefined
  readonly source: BlockId | undefined
  readonly own?: boolean
}

const hostFor = (provider: GitProvider, written: string): string | undefined =>
  provider === "github" ? tryNormalizeGitHubHost(written) : tryNormalizeGitLabHost(written)

const providerName = (provider: string): string =>
  isGitProvider(provider) ? GIT_PROVIDER_FACTS[provider].name : provider

export const providerOf = (
  p: GitPullRequestProps,
  named: GitCredentialRef | undefined,
): GitProvider | undefined => {
  if (p.provider !== undefined) return p.provider
  const provider = named?.provider
  return provider === "github" || provider === "gitlab" ? provider : undefined
}

export const gitCredentialOf = (
  provider: GitProvider,
  named: GitCredentialRef,
): Effect.Effect<Credential, OriginRefused> => {
  if (named.provider !== provider) {
    const { name } = GIT_PROVIDER_FACTS[provider]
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

const tokenFix = (origin: string): string => {
  const known = isGitHubHost(origin)
    ? "github"
    : origin === DEFAULT_GITLAB_HOST
      ? "gitlab"
      : undefined
  const { github, gitlab } = TOKEN_VARIABLES
  return known === undefined
    ? `If ${origin} is a GitHub Enterprise server, give this block a token for it, with ${github.host}=${origin}, or if it is a self-managed GitLab, with ${gitlab.host}=${origin}, then run it again.`
    : `Give this block a token for ${origin}, with ${TOKEN_VARIABLES[known].host}=${origin}, then run it again.`
}

export const providerByOrigin = (
  tokens: ReadonlyArray<VariablesToken>,
  remoteUrl: string,
): Effect.Effect<GitProvider, OriginRefused> => {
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
        ? `${tokens.length === 2 ? "Neither" : "No"} token is for ${origin}, the host of this repository's origin: ${tokens.map((token) => `${token.variable} is ${token.isFor}`).join(", and ")}. ${tokenFix(origin)}`
        : `${one?.variable} and ${two.variable} are both for ${origin}, so this block can't tell where to open the request. Set provider="github" or provider="gitlab".`,
      undefined,
    ),
  )
}

export const variableTokenFor = (
  provider: GitProvider,
  tokens: ReadonlyArray<VariablesToken>,
  remoteUrl: string,
): VariablesToken | undefined => {
  const own = tokens.filter((token) => token.provider === provider)
  const remoteHost = gitHostFromRemoteUrl(remoteUrl)
  const host = remoteHost === undefined ? undefined : hostFor(provider, remoteHost)
  return tokensFor(own, () => host)[0] ?? own[0]
}

export const tokenNames = (...providers: ReadonlyArray<GitProvider>): string => {
  const names = providers.flatMap((provider) => TOKEN_NAMES[provider])
  const last = names.at(-1) ?? ""
  return names.length < 2 ? last : `${names.slice(0, -1).join(", ")} or ${last}`
}

export interface Bound {
  readonly token: string
  readonly host: string
  readonly source: BlockId | undefined
  readonly own: boolean
  readonly from: string
}

export const boundCredential = (
  provider: GitProvider,
  credential: Credential,
  remoteUrl: string,
): Effect.Effect<Bound, OriginRefused> => {
  const { name } = GIT_PROVIDER_FACTS[provider]
  const { host } = TOKEN_VARIABLES[provider]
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
  return Effect.succeed({
    token: credential.token,
    host: origin,
    source: credential.source,
    own: credential.own === true,
    from: credential.from,
  })
}

export const ownerRepoOf = (
  provider: GitProvider,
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
