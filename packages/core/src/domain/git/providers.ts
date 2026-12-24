export const GIT_PROVIDERS = ["github", "gitlab"] as const
export type GitProvider = (typeof GIT_PROVIDERS)[number]

export const isGitProvider = (name: string): name is GitProvider =>
  (GIT_PROVIDERS as ReadonlyArray<string>).includes(name)

export interface GitProviderFacts {
  readonly name: string
}

export const GIT_PROVIDER_FACTS: { readonly [P in GitProvider]: GitProviderFacts } = {
  github: {
    name: "GitHub",
  },
  gitlab: {
    name: "GitLab",
  },
}
