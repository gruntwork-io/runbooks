import { MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"
import { DEFAULT_GITHUB_HOST, tryNormalizeGitHubHost } from "../git/github-host.ts"
import { DEFAULT_GITLAB_BASE_URL, tryNormalizeGitLabBaseUrl } from "../git/gitlab-host.ts"

export const GIT_PROVIDERS = ["github", "gitlab"] as const
export type GitProvider = (typeof GIT_PROVIDERS)[number]

export const isGitProvider = (name: string): name is GitProvider =>
  (GIT_PROVIDERS as ReadonlyArray<string>).includes(name)

export const PROVIDER_LABELS: { readonly [P in GitProvider]: string } = {
  github: "GitHub",
  gitlab: "GitLab",
}

export const installCliNote = (providers: ReadonlyArray<GitProvider>): string =>
  `(install ${providers.map((provider) => `the ${PROVIDER_LABELS[provider]} CLI`).join(" or ")} first if you don't have it)`

export const LEVELS = { provider: "provider", host: "host" } as const

export const METHODS = { oauth: "oauth", pat: "pat" } as const

export const TOKEN_FIELD = "token"

export const CLI_SOURCE = "cli"

export const SETTINGS = {
  providers: "providers",
  host: "host",
  oauthScopes: "oauthScopes",
} as const

export const oauthClientIdSetting = (host: string) => `oauthClientId:${host}`

export const oauthClientIdFor = (
  settings: { readonly [name: string]: string },
  host: string,
): string | undefined => settings[oauthClientIdSetting(host)]

export const DEFAULT_OAUTH_SCOPES: ReadonlyArray<string> = ["repo"]

export const GITHUB_NAMES = [
  "GITHUB_TOKEN",
  "GITHUB_USER",
  "GITHUB_HOST",
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
  "GH_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const

export const GITLAB_NAMES = [
  "GITLAB_TOKEN",
  "GITLAB_USER",
  "GITLAB_HOST",
  "GITLAB_ACCESS_TOKEN",
  "OAUTH_TOKEN",
  "GITLAB_URI",
  "GL_HOST",
] as const

export const GIT_PROVIDER_OUTPUT = "GIT_PROVIDER"

export const IDENTITY_OUTPUTS: { readonly [P in GitProvider]: ReadonlyArray<string> } = {
  github: ["GITHUB_USER", "GITHUB_HOST"],
  gitlab: ["GITLAB_USER", "GITLAB_HOST"],
}

export const normalizeHost = (provider: GitProvider, host: string): string | undefined =>
  provider === "github" ? tryNormalizeGitHubHost(host) : tryNormalizeGitLabBaseUrl(host)

export const NOT_A_HOST: { readonly [P in GitProvider]: string } = {
  github: "not a GitHub host, such as github.com, acme.ghe.com or github.example.com",
  gitlab: "not a GitLab host or instance URL, such as gitlab.example.com",
}

export const typedHost = (providers: ReadonlyArray<GitProvider>) => ({
  label: "Other instance…",
  placeholder:
    providers.length === 1 && providers[0] === "github"
      ? "github.example.com"
      : providers.length === 1
        ? "gitlab.example.com"
        : "git.example.com",
})

export const cutHost = (host: string): string => {
  if (host.length <= MAX_TARGET_CHARS) return host
  let kept = ""
  for (const character of host) {
    if (kept.length + character.length > MAX_TARGET_CHARS - 1) break
    kept += character
  }
  return `${kept}…`
}

export const DEFAULT_HOSTS: { readonly [P in GitProvider]: string } = {
  github: DEFAULT_GITHUB_HOST,
  gitlab: DEFAULT_GITLAB_BASE_URL,
}
