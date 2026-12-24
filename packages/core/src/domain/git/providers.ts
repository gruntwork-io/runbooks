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
}

export const GIT_PROVIDER_FACTS: { readonly [P in GitProvider]: GitProviderFacts } = {
  github: {
    name: "GitHub",
    sign: "#",
    request: { abbrev: "PR", lower: "pull request", title: "Pull Request" },
  },
  gitlab: {
    name: "GitLab",
    sign: "!",
    request: { abbrev: "MR", lower: "merge request", title: "Merge Request" },
  },
}
