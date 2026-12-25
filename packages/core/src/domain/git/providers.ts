import {
  DEFAULT_GITHUB_HOST,
  GITHUB_TOKEN_ENV_VARS,
  githubWebBase,
  isGitHubHost,
  tryNormalizeGitHubHost,
} from "./github-host.ts"
import { githubRepoProblem } from "./github-name.ts"
import {
  DEFAULT_GITLAB_BASE_URL,
  DEFAULT_GITLAB_HOST,
  gitlabBaseUrlFromRemoteUrl,
  tryNormalizeGitLabBaseUrl,
  tryNormalizeGitLabHost,
} from "./gitlab-host.ts"

export const GIT_PROVIDERS = ["github", "gitlab"] as const
export type GitProvider = (typeof GIT_PROVIDERS)[number]

export const isGitProvider = (name: string): name is GitProvider =>
  (GIT_PROVIDERS as ReadonlyArray<string>).includes(name)

export interface RequestNoun {
  readonly abbrev: "PR" | "MR"
  readonly lower: string
  readonly title: string
}

export interface GitProviderFacts {
  readonly name: string
  readonly sign: "#" | "!"
  readonly request: RequestNoun
  readonly cli: "gh" | "glab"
  readonly cliName: string
  readonly createRequest: { readonly command: string; readonly bodyFlag: string }
  readonly tokenVariables: readonly [string, ...Array<string>]
  readonly hostVariable: string
  readonly credentialUsername: string
  readonly defaultHost: string
  readonly instanceOfOrigin: ((remoteUrl: string) => string | undefined) | undefined
  readonly normalizeHost: (written: string) => string | undefined
  readonly bareHost: (written: string) => string | undefined
  readonly webBase: (host: string) => string
  /** Whether the host's name alone says it is this provider's: never for choosing a token. */
  readonly namesHost: (host: string) => boolean
  readonly repositoryProblem: (owner: string, repository: string) => string | undefined
  readonly requestPath: ReadonlyArray<string>
  readonly signsInByOAuth: boolean
  readonly allowsPlainHttp: boolean
}

export const GIT_PROVIDER_FACTS: { readonly [P in GitProvider]: GitProviderFacts } = {
  github: {
    name: "GitHub",
    sign: "#",
    request: { abbrev: "PR", lower: "pull request", title: "Pull Request" },
    cli: "gh",
    cliName: "GitHub CLI",
    createRequest: { command: "gh pr create", bodyFlag: "--body" },
    tokenVariables: GITHUB_TOKEN_ENV_VARS,
    hostVariable: "GITHUB_HOST",
    credentialUsername: "x-access-token",
    defaultHost: DEFAULT_GITHUB_HOST,
    instanceOfOrigin: undefined,
    normalizeHost: tryNormalizeGitHubHost,
    bareHost: tryNormalizeGitHubHost,
    webBase: githubWebBase,
    namesHost: (host) => isGitHubHost(host),
    repositoryProblem: githubRepoProblem,
    requestPath: ["pull"],
    signsInByOAuth: true,
    allowsPlainHttp: false,
  },
  gitlab: {
    name: "GitLab",
    sign: "!",
    request: { abbrev: "MR", lower: "merge request", title: "Merge Request" },
    cli: "glab",
    cliName: "glab CLI",
    createRequest: { command: "glab mr create", bodyFlag: "--description" },
    tokenVariables: ["GITLAB_TOKEN"],
    hostVariable: "GITLAB_HOST",
    credentialUsername: "oauth2",
    defaultHost: DEFAULT_GITLAB_BASE_URL,
    instanceOfOrigin: gitlabBaseUrlFromRemoteUrl,
    normalizeHost: tryNormalizeGitLabBaseUrl,
    bareHost: tryNormalizeGitLabHost,
    webBase: (host) => host,
    namesHost: (host) => host === DEFAULT_GITLAB_HOST,
    repositoryProblem: () => undefined,
    requestPath: ["-", "merge_requests"],
    signsInByOAuth: false,
    allowsPlainHttp: true,
  },
}

export const providerNamedBy = (host: string): GitProvider | undefined =>
  GIT_PROVIDERS.find((provider) => GIT_PROVIDER_FACTS[provider].namesHost(host))
