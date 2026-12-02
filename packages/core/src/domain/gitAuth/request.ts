/**
 * What GitAuth's request and the in-process `git` provider share: the
 * providers, the levels and methods, the settings by name, and the
 * variables a login sets or detection reads. The block (`blocks/git-auth`)
 * writes the request from its props; the provider (`./provider.ts`) reads
 * it. Neither imports the other: the core imports no block.
 *
 * A token is held by provider and host, and matched to a remote by
 * provider, never by the remote's host name.
 */
import { MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"
import { DEFAULT_GITHUB_HOST, tryNormalizeGitHubHost } from "../git/github-host.ts"
import { DEFAULT_GITLAB_BASE_URL, tryNormalizeGitLabBaseUrl } from "../git/gitlab-host.ts"

export const GIT_PROVIDERS = ["github", "gitlab"] as const
export type GitProvider = (typeof GIT_PROVIDERS)[number]

export const isGitProvider = (name: string): name is GitProvider =>
  (GIT_PROVIDERS as ReadonlyArray<string>).includes(name)

/** Each provider as the view names it. */
export const PROVIDER_LABELS: { readonly [P in GitProvider]: string } = {
  github: "GitHub",
  gitlab: "GitLab",
}

/** The levels, both chosen before signing in, in this order. */
export const LEVELS = { provider: "provider", host: "host" } as const

/** The sign-in methods, the block's tabs. OAuth is GitHub's device flow; GitLab has none. */
export const METHODS = { oauth: "oauth", pat: "pat" } as const

/** The personal access token method's one field. */
export const TOKEN_FIELD = "token"

/** The detection source the provider names itself: gh's or glab's login. */
export const CLI_SOURCE = "cli"

/**
 * The settings the request gives the provider, by name. `providers` lists
 * the ones offered, comma-separated, the one the block starts on first;
 * `host` is the pinned host; `oauthScopes` is what the device flow asks for,
 * space-separated; `oauthClientId` is the OAuth app for every host and
 * `oauthClientId:<host>` one host's.
 */
export const SETTINGS = {
  providers: "providers",
  host: "host",
  oauthScopes: "oauthScopes",
  oauthClientId: "oauthClientId",
} as const

/** The setting that names `host`'s OAuth app. */
export const oauthClientIdSetting = (host: string) => `${SETTINGS.oauthClientId}:${host}`

/** The OAuth app the settings name for a GitHub `host`: its own, else the one for every host. */
export const oauthClientIdFor = (
  settings: { readonly [name: string]: string },
  host: string,
): string | undefined => settings[oauthClientIdSetting(host)] ?? settings[SETTINGS.oauthClientId]

/** What the device flow asks for when the block names nothing: today's. */
export const DEFAULT_OAUTH_SCOPES: ReadonlyArray<string> = ["repo"]

/**
 * Every name the provider may set for a GitHub login, then the ones
 * detection only reads (gh's own token variables). The block declares all
 * of them, so every run's base environment is stripped of them.
 */
export const GITHUB_NAMES = [
  "GITHUB_TOKEN",
  "GITHUB_USER",
  "GITHUB_HOST",
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
  "GH_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const

/** The same for GitLab: glab's token and host variables last. */
export const GITLAB_NAMES = [
  "GITLAB_TOKEN",
  "GITLAB_USER",
  "GITLAB_HOST",
  "GITLAB_ACCESS_TOKEN",
  "OAUTH_TOKEN",
  "GITLAB_URI",
  "GL_HOST",
] as const

/** The provider a login is for, given to outputs only, as today's block gives it. */
export const GIT_PROVIDER_OUTPUT = "GIT_PROVIDER"

/** What another block may read of each provider's login: identity, never the token. */
export const IDENTITY_OUTPUTS: { readonly [P in GitProvider]: ReadonlyArray<string> } = {
  github: ["GITHUB_USER", "GITHUB_HOST"],
  gitlab: ["GITLAB_USER", "GITLAB_HOST"],
}

/**
 * A host as `provider`'s level names it, or undefined when it doesn't parse:
 * a bare GitHub host (`ghes.example.com`), or a GitLab instance URL
 * (`https://gitlab.example.com`), which keeps an http scheme.
 */
export const normalizeHost = (provider: GitProvider, host: string): string | undefined =>
  provider === "github" ? tryNormalizeGitHubHost(host) : tryNormalizeGitLabBaseUrl(host)

/**
 * What is wrong with a host that doesn't parse as `provider`'s, as the
 * props check says it of `host` and the provider of a host typed at the
 * host level.
 */
export const NOT_A_HOST: { readonly [P in GitProvider]: string } = {
  github: "not a GitHub host, such as github.com, acme.ghe.com or github.example.com",
  gitlab: "not a GitLab host or instance URL, such as gitlab.example.com",
}

/**
 * The host level's typed choice (`Level.typed`): a host the list doesn't
 * hold, as a self-hosted instance's, with an example of `providers`'.
 */
export const typedHost = (providers: ReadonlyArray<GitProvider>) => ({
  label: "Other instance…",
  placeholder:
    providers.length === 1 && providers[0] === "github"
      ? "github.example.com"
      : providers.length === 1
        ? "gitlab.example.com"
        : "git.example.com",
})

/**
 * A host as an error names it: whole, or cut to MAX_TARGET_CHARS (253, a
 * DNS name's limit) and ended with "…". Only a name no resolver takes is
 * that long, but gh's and glab's host lists, the environment and a pin can
 * hold one, and an error that named it whole would be as long. It cuts
 * between characters, never inside a surrogate pair, and counts UTF-16
 * units as the contract does (`isMaxLength` reads `.length`): a character
 * that would end past the bound is left out whole.
 */
export const cutHost = (host: string): string => {
  if (host.length <= MAX_TARGET_CHARS) return host
  let kept = ""
  for (const character of host) {
    if (kept.length + character.length > MAX_TARGET_CHARS - 1) break
    kept += character
  }
  return `${kept}…`
}

/** The host a provider signs in at when nothing names one. */
export const DEFAULT_HOSTS: { readonly [P in GitProvider]: string } = {
  github: DEFAULT_GITHUB_HOST,
  gitlab: DEFAULT_GITLAB_BASE_URL,
}
