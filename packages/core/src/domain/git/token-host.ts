import { Redacted } from "effect"
import { BLOCK_ENV, type BlockId, type RunEnv } from "@runbooks/blocks-core/contract"
import {
  DEFAULT_GITHUB_HOST,
  GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  GITHUB_TOKEN_ENV_VARS,
  githubEnvBindings,
  tryNormalizeGitHubHost,
} from "./github-host.ts"
import {
  DEFAULT_GITLAB_HOST,
  GITLAB_TOKEN_ENV_VARS,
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
  readonly isFor: string
}

const given = (env: RunEnv, name: string): string | undefined => {
  const held = env[name]
  const value = held === undefined ? "" : Redacted.value(held).trim()
  return value === "" ? undefined : value
}

type Binding =
  | { readonly variable: string | undefined; readonly host: string }
  | { readonly variable: string; readonly none: string }

const githubBinding = (env: RunEnv): Binding => {
  const named = given(env, "GITHUB_HOST")
  if (named !== undefined) {
    const host = tryNormalizeGitHubHost(named)
    return host === undefined
      ? { variable: "GITHUB_HOST", none: "GITHUB_HOST names none Runbooks can read" }
      : { variable: "GITHUB_HOST", host }
  }
  const ghHost = given(env, "GH_HOST")
  if (ghHost === undefined) return { variable: undefined, host: DEFAULT_GITHUB_HOST }
  const { standard, enterprise } = githubEnvBindings({ GH_HOST: ghHost })
  if (standard === undefined)
    return { variable: "GH_HOST", none: "GH_HOST names none Runbooks can read" }
  return enterprise === undefined
    ? { variable: "GH_HOST", host: standard }
    : { variable: undefined, host: standard }
}

const GITLAB_HOSTS = ["GITLAB_HOST", "GITLAB_URI", "GL_HOST"] as const

const gitlabBinding = (env: RunEnv): Binding => {
  for (const variable of GITLAB_HOSTS) {
    const named = given(env, variable)
    if (named === undefined) continue
    const host = tryNormalizeGitLabHost(named)
    if (host === undefined) return { variable, none: `${variable} names none Runbooks can read` }
    if (tryNormalizeGitLabBaseUrl(named)?.startsWith("http://") === true)
      return {
        variable,
        none: `${variable} names an instance over plain http:// and the token goes only over https`,
      }
    return { variable, host }
  }
  return { variable: undefined, host: DEFAULT_GITLAB_HOST }
}

const enterpriseBinding = (env: RunEnv): Binding | undefined => {
  if (given(env, "GITHUB_HOST") !== undefined) return undefined
  const ghHost = given(env, "GH_HOST")
  const { enterprise } = ghHost === undefined ? {} : githubEnvBindings({ GH_HOST: ghHost })
  return enterprise === undefined ? undefined : { variable: "GH_HOST", host: enterprise }
}

interface Kind {
  readonly provider: GitProvider
  readonly names: ReadonlyArray<string>
  readonly hosts: ReadonlyArray<string>
  readonly binding: (env: RunEnv) => Binding | undefined
}

const KINDS_OF: Readonly<Record<GitProvider, ReadonlyArray<Omit<Kind, "provider">>>> = {
  github: [
    {
      names: GIT_PROVIDER_FACTS.github.tokenVariables,
      hosts: ["GITHUB_HOST", "GH_HOST"],
      binding: githubBinding,
    },
    { names: GITHUB_ENTERPRISE_TOKEN_ENV_VARS, hosts: ["GH_HOST"], binding: enterpriseBinding },
  ],
  gitlab: [
    {
      names: GIT_PROVIDER_FACTS.gitlab.tokenVariables,
      hosts: GITLAB_HOSTS,
      binding: gitlabBinding,
    },
  ],
}

const KINDS: ReadonlyArray<Kind> = GIT_PROVIDERS.flatMap((provider) =>
  KINDS_OF[provider].map((kind): Kind => ({ provider, ...kind })),
)

type EnvSources = ReadonlyMap<string, BlockId | typeof BLOCK_ENV>

const tokenOf = (
  { provider, names, hosts, binding: bindingOf }: Kind,
  env: RunEnv,
  envSources: EnvSources,
): VariablesToken | undefined => {
  const variable = names.find((name) => given(env, name) !== undefined)
  const token = variable === undefined ? undefined : given(env, variable)
  const binding = bindingOf(env)
  if (variable === undefined || token === undefined || binding === undefined) return undefined
  const source = envSources.get(variable)
  const found = {
    provider,
    variable,
    token: Redacted.make(token),
    source: source === BLOCK_ENV ? undefined : source,
    own: source === undefined,
  }
  if ("none" in binding)
    return { ...found, host: undefined, isFor: `for no host, as ${binding.none}` }
  const before =
    binding.variable === undefined ? hosts : hosts.slice(0, hosts.indexOf(binding.variable))
  const blanked = before.find(
    (name) =>
      env[name] !== undefined && given(env, name) === undefined && envSources.get(name) !== source,
  )
  if (blanked !== undefined)
    return {
      ...found,
      host: undefined,
      isFor: `for no host, as ${envSources.get(blanked) ?? "no block"} set ${blanked} blank and ${source ?? "no block"} gave ${variable}`,
    }
  const setBy =
    binding.variable ??
    (source === undefined ? hosts.find((name) => envSources.has(name)) : undefined)
  if (setBy === undefined) return { ...found, host: binding.host, isFor: `for ${binding.host}` }
  const hostSource = envSources.get(setBy)
  if (hostSource !== source)
    return {
      ...found,
      host: undefined,
      isFor: `for no host, as ${hostSource ?? "no block"} gave ${setBy} and ${source ?? "no block"} gave ${variable}`,
    }
  return { ...found, host: binding.host, isFor: `for ${binding.host}, as ${setBy} says` }
}

/** A token the runbook gives, blank too, takes the place of the person's own tokens and hosts of its provider. */
const withoutOwn = (provider: GitProvider, env: RunEnv, envSources: EnvSources): RunEnv => {
  const kinds = KINDS.filter((kind) => kind.provider === provider)
  if (!kinds.some(({ names }) => names.some((name) => envSources.has(name)))) return env
  const variables = new Set(kinds.flatMap(({ names, hosts }) => [...names, ...hosts]))
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => envSources.has(name) || !variables.has(name)),
  )
}

export const variablesTokens = (
  env: RunEnv,
  envSources: EnvSources,
): ReadonlyArray<VariablesToken> =>
  KINDS.flatMap((kind) => {
    const found = tokenOf(kind, withoutOwn(kind.provider, env, envSources), envSources)
    return found === undefined ? [] : [found]
  })

export const tokensFor = (
  tokens: ReadonlyArray<VariablesToken>,
  hostAs: (provider: GitProvider) => string | undefined,
): ReadonlyArray<VariablesToken> =>
  tokens.filter((token) => token.host !== undefined && token.host === hostAs(token.provider))
