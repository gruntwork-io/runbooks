export const GIVEN_TOKEN = "fake-runbook-token-3c9a"
export const PERSON_TOKEN = "fake-person-token-0e41"

interface Case {
  readonly provider: "github" | "gitlab"
  readonly host: string
  readonly person: Readonly<Record<string, string>>
  readonly given: Readonly<Record<string, string>>
  readonly by: "env" | "envFrom"
}

const both = (each: Omit<Case, "by">): ReadonlyArray<Case> => [
  { ...each, by: "env" },
  { ...each, by: "envFrom" },
]

export const GIVEN_TOKENS: ReadonlyArray<Case> = [
  ...both({
    provider: "github",
    host: "ghe.acme.dev",
    person: { GITHUB_TOKEN: PERSON_TOKEN },
    given: { GH_TOKEN: GIVEN_TOKEN, GITHUB_HOST: "ghe.acme.dev" },
  }),
  ...both({
    provider: "github",
    host: "github.com",
    person: { GITHUB_TOKEN: PERSON_TOKEN },
    given: { GH_TOKEN: GIVEN_TOKEN },
  }),
  ...both({
    provider: "github",
    host: "github.com",
    person: { GITHUB_HOST: "ghe.acme.dev" },
    given: { GITHUB_TOKEN: GIVEN_TOKEN },
  }),
  ...both({
    provider: "github",
    host: "github.com",
    person: { GH_HOST: "acme.ghe.com" },
    given: { GITHUB_TOKEN: GIVEN_TOKEN },
  }),
  ...both({
    provider: "gitlab",
    host: "gitlab.com",
    person: { GITLAB_HOST: "other.example" },
    given: { GITLAB_TOKEN: GIVEN_TOKEN },
  }),
  ...both({
    provider: "gitlab",
    host: "code.acme.dev",
    person: { GITLAB_HOST: "other.example" },
    given: { GITLAB_TOKEN: GIVEN_TOKEN, GITLAB_URI: "https://code.acme.dev" },
  }),
]

export const BLANK_TOKENS: ReadonlyArray<Case> = [
  ...both({
    provider: "github",
    host: "github.com",
    person: { GITHUB_TOKEN: PERSON_TOKEN, GH_TOKEN: PERSON_TOKEN },
    given: { GITHUB_TOKEN: "" },
  }),
  ...both({
    provider: "gitlab",
    host: "gitlab.com",
    person: { GITLAB_TOKEN: PERSON_TOKEN },
    given: { GITLAB_TOKEN: "" },
  }),
]
