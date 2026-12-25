import { GIT_PROVIDER_FACTS, type GitProvider } from "../git/providers.ts"
import { MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"

export const installCliNote = (providers: ReadonlyArray<GitProvider>): string =>
  `(install ${providers.map((provider) => `the ${GIT_PROVIDER_FACTS[provider].name} CLI`).join(" or ")} first if you don't have it)`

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
  GIT_PROVIDER_FACTS[provider].normalizeHost(host)

export const NOT_A_HOST: { readonly [P in GitProvider]: string } = {
  github: "not a GitHub host, such as github.com, acme.ghe.com or github.example.com",
  gitlab: "not a GitLab host or instance URL, such as gitlab.example.com",
}

const EXAMPLE_HOSTS: { readonly [P in GitProvider]: string } = {
  github: "github.example.com",
  gitlab: "gitlab.example.com",
}

const exampleHost = ([only, another]: ReadonlyArray<GitProvider>): string =>
  only !== undefined && another === undefined ? EXAMPLE_HOSTS[only] : "git.example.com"

export const typedHost = (providers: ReadonlyArray<GitProvider>) => ({
  label: "Other instance…",
  placeholder: exampleHost(providers),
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
