import { Effect, Option, Redacted, Schema, Stream } from "effect"
import { defineCredential } from "@runbooks/blocks-core/contract"
import type { ProviderConfig, ProviderInfo } from "../credential/provider.ts"
import type { GitHubClientShape } from "../services/GitHubClient.ts"
import type { GitLabClientShape } from "../services/GitLabClient.ts"
import { blockOfStateDir } from "./TestCredentialProviders.ts"

interface ForgeAccount {
  readonly provider: string
  readonly host: string
  readonly token: string
}

export const COMMON_ACCOUNTS = {
  gh: { provider: "github", host: "github.com", token: "ghp-fake-token-for-github-1" },
  ghe: { provider: "github", host: "git.acme.dev", token: "ghp-fake-token-for-ghes-22" },
  gl: { provider: "gitlab", host: "gitlab.com", token: "glpat-fake-token-for-gitlab-3" },
  other: { provider: "bitbucket", host: "bitbucket.org", token: "bb-fake-token-for-other-5" },
  ghplain: { provider: "github", host: "github.com", token: "FAKESECRET1234" },
  glplain: { provider: "gitlab", host: "gitlab.com", token: "FAKESECRET5678" },
} as const satisfies Record<string, ForgeAccount>

export interface Call {
  readonly call: string
  readonly token: string
  readonly host: string | undefined
  readonly args: ReadonlyArray<unknown>
}

export interface Forges {
  readonly github?: Partial<GitHubClientShape>
  readonly gitlab?: Partial<GitLabClientShape>
}

const FORGE_INFO: ProviderInfo = {
  methods: [
    {
      name: "token",
      label: "Token",
      fields: [{ name: "token", label: "Token", required: true, secret: true }],
    },
  ],
  levels: [],
  sources: [],
  requirements: [],
  names: ["FORGE_PROVIDER", "FORGE_HOST", "FORGE_TOKEN"],
}

export const forgeLogin = defineCredential({
  name: "ForgeLogin",
  since: "0.1.0",
  class: "credential",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network"],
  scope: "git",
  provider: "forge",
  envNames: ["FORGE_PROVIDER", "FORGE_HOST", "FORGE_TOKEN"],
  outputs: () => ({}),
  request: () => ({
    detect: [],
    pins: {},
    requirements: [],
    settings: {},
    methods: Option.none(),
    defaultMethod: Option.none(),
    methodDefaults: {},
  }),
  instruction: () => [],
  gitCredential: (values) => {
    const provider = values.get("FORGE_PROVIDER")
    const host = values.get("FORGE_HOST")
    const token = values.get("FORGE_TOKEN")
    return provider === undefined || host === undefined || token === undefined
      ? Option.none()
      : Option.some({ provider: Redacted.value(provider), host: Redacted.value(host), token })
  },
})

export const forgeProvider =
  (accounts: Readonly<Record<string, ForgeAccount>>) => (config: ProviderConfig) => {
    const block = blockOfStateDir(config.stateDir)
    const account = accounts[block]
    if (account === undefined) throw new Error(`No forge account is named ${block}.`)
    const given = (name: string, value: string, sensitive: boolean) => ({
      name,
      value: Redacted.make(value),
      sensitive,
      to: ["env" as const],
      file: false,
    })
    return {
      info: FORGE_INFO,
      signIn: () =>
        Stream.make({
          _tag: "SignedIn" as const,
          identity: { principal: "ada", kind: "user" as const, method: "token", targets: {} },
        }),
      env: Effect.succeed({
        values: [
          given("FORGE_PROVIDER", account.provider, false),
          given("FORGE_HOST", account.host, false),
          given("FORGE_TOKEN", account.token, true),
        ],
        expiresAt: Option.none(),
      }),
    }
  }
