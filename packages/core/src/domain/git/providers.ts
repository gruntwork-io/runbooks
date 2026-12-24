import { GITHUB_TOKEN_ENV_VARS } from "./github-host.ts"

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
  },
}
