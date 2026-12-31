import { Redacted } from "effect"
import { BLOCK_ENV, type BlockId, type RunEnv } from "@runbooks/blocks-core/contract"
import type { EnvPrefix } from "@runbooks/blocks-core/given"
import {
  DEFAULT_GITHUB_HOST,
  GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  GITHUB_TOKEN_ENV_VARS,
  githubHostKind,
  tryNormalizeGitHubHost,
} from "./github-host.ts"
import {
  DEFAULT_GITLAB_HOST,
  GITLAB_TOKEN_ENV_VARS,
  PREFIXED_GITLAB_TOKEN_ENV_VARS,
  tryNormalizeGitLabBaseUrl,
  tryNormalizeGitLabHost,
} from "./gitlab-host.ts"
import { GIT_PROVIDER_FACTS, GIT_PROVIDERS, type GitProvider } from "./providers.ts"

/** Every variable gh and glab read a token from. */
export const FORGE_TOKEN_ENV_VARS = [
  ...GITHUB_TOKEN_ENV_VARS,
  ...GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  ...GITLAB_TOKEN_ENV_VARS,
] as const

export const FORGE_TOKENS: ReadonlySet<string> = new Set([...FORGE_TOKEN_ENV_VARS, "CI_JOB_TOKEN"])

/** Windows reads variable names case aside, so each name is compared in capitals. */
export const isForgeToken = (name: string): boolean => FORGE_TOKENS.has(name.toUpperCase())

const withSignInForms = (token: string): ReadonlyArray<string> => [
  token,
  ...GIT_PROVIDERS.map((provider) => {
    const login = `${GIT_PROVIDER_FACTS[provider].credentialUsername}:${token.trim()}`
    return Buffer.from(login).toString("base64").replace(/=+$/, "")
  }),
]

export const heldTokens = ({
  env,
  gitCredential,
}: {
  readonly env: RunEnv
  readonly gitCredential?: { readonly token: Redacted.Redacted<string> } | undefined
}): ReadonlyArray<string> =>
  [
    ...Object.entries(env).flatMap(([name, held]) => (isForgeToken(name) ? [held] : [])),
    ...(gitCredential === undefined ? [] : [gitCredential.token]),
  ]
    .map((held) => Redacted.value(held))
    .filter((token) => token.trim() !== "")
    .flatMap(withSignInForms)

export interface VariablesToken {
  readonly provider: GitProvider
  readonly variable: string
  readonly token: Redacted.Redacted<string>
  readonly source: BlockId | undefined
  /** Neither a block nor the block's env gave the variable. */
  readonly own: boolean
  readonly host: string | undefined
  readonly hostVariable: string | undefined
  /** The address of a GitLab over plain http, for which `host` is undefined. */
  readonly plainHttp: string | undefined
  readonly isFor: string
}

type Prefix = EnvPrefix | ""

type Variables = Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>

const given = (env: Variables, name: string): string | undefined => {
  const held = env[name] ?? ""
  const value = (Redacted.isRedacted(held) ? Redacted.value(held) : held).trim()
  return value === "" ? undefined : value
}

const HOST_VARIABLES = {
  github: ["GITHUB_HOST", "GH_HOST"],
  gitlab: ["GITLAB_HOST", "GITLAB_URI", "GL_HOST"],
} as const satisfies Record<GitProvider, ReadonlyArray<string>>

const hostsGiven = (
  provider: GitProvider,
  env: Variables,
  prefix: Prefix,
): ReadonlyArray<{ readonly variable: string; readonly named: string }> =>
  HOST_VARIABLES[provider].flatMap((name) => {
    const variable = `${prefix}${name}`
    const named = given(env, variable)
    return named === undefined ? [] : [{ variable, named }]
  })

export const hostsNamed = (
  env: Variables,
  prefix: Prefix = "",
): { readonly github: ReadonlyArray<string>; readonly gitlab: string | undefined } => {
  const github = hostsGiven("github", env, prefix).flatMap(
    ({ named }) => tryNormalizeGitHubHost(named) ?? [],
  )
  return {
    github: [...new Set(github)],
    gitlab: tryNormalizeGitLabHost(hostsGiven("gitlab", env, prefix)[0]?.named),
  }
}

type Binding =
  | { readonly variable: string | undefined; readonly host: string }
  | { readonly variable: string; readonly none: string; readonly plainHttp?: string }

const unreadable = (variable: string): Binding => ({
  variable,
  none: `${variable} names none Runbooks can read`,
})

const githubBinding = (env: Variables, prefix: Prefix): Binding => {
  const [first] = hostsGiven("github", env, prefix)
  if (first === undefined) return { variable: undefined, host: DEFAULT_GITHUB_HOST }
  const { variable, named } = first
  const host = tryNormalizeGitHubHost(named)
  if (host === undefined) return unreadable(variable)
  return variable === `${prefix}GH_HOST` && githubHostKind(host) === "ghes"
    ? { variable: undefined, host: DEFAULT_GITHUB_HOST }
    : { variable, host }
}

const enterpriseBinding = (env: Variables, prefix: Prefix): Binding => {
  const variable = `${prefix}GH_HOST`
  const named = given(env, variable)
  const host = tryNormalizeGitHubHost(named)
  if (named !== undefined && host === undefined) return unreadable(variable)
  if (host === undefined || githubHostKind(host) !== "ghes")
    return { variable, none: `${variable} names no GitHub Enterprise Server` }
  const standard = githubBinding(env, prefix)
  if ("none" in standard) return standard
  return standard.variable === undefined || standard.host === host
    ? { variable, host }
    : {
        variable: standard.variable,
        none: `${standard.variable} names another host than ${variable}`,
      }
}

const gitlabBinding = (env: Variables, prefix: Prefix): Binding => {
  const [first] = hostsGiven("gitlab", env, prefix)
  if (first === undefined) return { variable: undefined, host: DEFAULT_GITLAB_HOST }
  const { variable, named } = first
  const host = tryNormalizeGitLabHost(named)
  if (host === undefined) return unreadable(variable)
  const baseUrl = tryNormalizeGitLabBaseUrl(named)
  return baseUrl?.startsWith("http://") === true
    ? {
        variable,
        none: `${variable} names an instance over plain http:// and the token goes only over https`,
        plainHttp: baseUrl,
      }
    : { variable, host }
}

interface Kind {
  readonly names: ReadonlyArray<string>
  readonly hosts: ReadonlyArray<string>
  readonly binding: (env: Variables, prefix: Prefix) => Binding
}

const kindsOf = (prefix: Prefix): Readonly<Record<GitProvider, ReadonlyArray<Kind>>> => ({
  github: [
    { names: GITHUB_TOKEN_ENV_VARS, hosts: HOST_VARIABLES.github, binding: githubBinding },
    { names: GITHUB_ENTERPRISE_TOKEN_ENV_VARS, hosts: ["GH_HOST"], binding: enterpriseBinding },
  ],
  gitlab: [
    {
      names: prefix === "" ? GITLAB_TOKEN_ENV_VARS : PREFIXED_GITLAB_TOKEN_ENV_VARS,
      hosts: HOST_VARIABLES.gitlab,
      binding: gitlabBinding,
    },
  ],
})

const kindsRead = (
  provider: GitProvider,
  variables: ReadonlyArray<string>,
  prefix: Prefix,
): ReadonlyArray<Kind> =>
  kindsOf(prefix)[provider].map(({ names, hosts, binding }) => ({
    names: names.filter((name) => variables.includes(name)).map((name) => `${prefix}${name}`),
    hosts: hosts.map((name) => `${prefix}${name}`),
    binding,
  }))

const BLOCK_TOKEN_ENV_VARS: ReadonlyArray<string> = [
  ...GITHUB_TOKEN_ENV_VARS,
  ...GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  ...GIT_PROVIDER_FACTS.gitlab.tokenVariables,
]

type EnvSources = ReadonlyMap<string, BlockId | typeof BLOCK_ENV>

const tokenOf = (
  provider: GitProvider,
  { names, hosts, binding: bindingOf }: Kind,
  env: Variables,
  envSources: EnvSources,
  prefix: Prefix,
): VariablesToken | undefined => {
  const variable = names.find((name) => given(env, name) !== undefined)
  const token = variable === undefined ? undefined : given(env, variable)
  if (variable === undefined || token === undefined) return undefined
  const binding = bindingOf(env, prefix)
  const source = envSources.get(variable)
  const found = {
    provider,
    variable,
    token: Redacted.make(token),
    source: source === BLOCK_ENV ? undefined : source,
    own: source === undefined,
  }
  const fromAnotherSource = (): string | undefined => {
    const before =
      binding.variable === undefined ? hosts : hosts.slice(0, hosts.indexOf(binding.variable))
    const blanked = before.find(
      (name) =>
        env[name] !== undefined &&
        given(env, name) === undefined &&
        envSources.get(name) !== source,
    )
    if (blanked !== undefined)
      return `${envSources.get(blanked) ?? "no block"} set ${blanked} blank and ${source ?? "no block"} gave ${variable}`
    const setBy =
      binding.variable ??
      (source === undefined ? hosts.find((name) => envSources.has(name)) : undefined)
    if (setBy === undefined || envSources.get(setBy) === source) return undefined
    return `${envSources.get(setBy) ?? "no block"} gave ${setBy} and ${source ?? "no block"} gave ${variable}`
  }
  const moved = fromAnotherSource()
  if ("none" in binding || moved !== undefined)
    return {
      ...found,
      host: undefined,
      hostVariable: undefined,
      plainHttp: "none" in binding && moved === undefined ? binding.plainHttp : undefined,
      isFor: `for no host, as ${"none" in binding ? binding.none : moved}`,
    }
  return {
    ...found,
    host: binding.host,
    hostVariable: binding.variable,
    plainHttp: undefined,
    isFor:
      binding.variable === undefined
        ? `for ${binding.host}`
        : `for ${binding.host}, as ${binding.variable} says`,
  }
}

/** A token the runbook gives, blank too, takes the place of the person's own tokens and hosts of its provider. */
const withoutOwn = (
  kinds: ReadonlyArray<Kind>,
  env: Variables,
  envSources: EnvSources,
): Variables => {
  if (!kinds.some(({ names }) => names.some((name) => envSources.has(name)))) return env
  const variables = new Set(kinds.flatMap(({ names, hosts }) => [...names, ...hosts]))
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => envSources.has(name) || !variables.has(name)),
  )
}

export const variablesTokens = (
  env: Variables,
  envSources: EnvSources,
  {
    variables = BLOCK_TOKEN_ENV_VARS,
    prefix = "",
  }: { readonly variables?: ReadonlyArray<string>; readonly prefix?: Prefix } = {},
): ReadonlyArray<VariablesToken> =>
  GIT_PROVIDERS.flatMap((provider) => {
    const kinds = kindsRead(provider, variables, prefix)
    const read = withoutOwn(kinds, env, envSources)
    return kinds.flatMap((kind) => tokenOf(provider, kind, read, envSources, prefix) ?? [])
  })

export const tokensFor = (
  tokens: ReadonlyArray<VariablesToken>,
  hostAs: (provider: GitProvider) => string | undefined,
): ReadonlyArray<VariablesToken> =>
  GIT_PROVIDERS.flatMap((provider) => {
    const host = hostAs(provider)
    return (
      tokens.find(
        (token) => token.provider === provider && token.host !== undefined && token.host === host,
      ) ?? []
    )
  })
