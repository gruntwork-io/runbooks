/**
 * The token a block finds among its run's variables for GitHub and for
 * GitLab, and the one host each is for: the one rule GitClone and
 * GitPullRequest send a token by, as v0.35.0's docs give it (GitHubAuth's
 * "Environment variables and hosts", GitAuth's "Hosts").
 *
 * - GitHub's token is `GITHUB_TOKEN`, or `GH_TOKEN` when `GITHUB_TOKEN`
 *   isn't set. It is for the host `GITHUB_HOST` names; without it, for
 *   the host `GH_HOST` names when that is github.com or a GHE.com tenant,
 *   and for github.com otherwise.
 * - Without `GITHUB_HOST`, a `GH_HOST` that names a GitHub Enterprise
 *   Server binds GitHub's enterprise token to it, as gh does:
 *   `GH_ENTERPRISE_TOKEN`, or `GITHUB_ENTERPRISE_TOKEN` when that isn't
 *   set. They aren't read otherwise: a `GITHUB_HOST` names the host of
 *   `GITHUB_TOKEN`, which a GitHub sign-in gives beside them.
 * - GitLab's is `GITLAB_TOKEN`, for the host `GITLAB_HOST`, `GITLAB_URI`
 *   or `GL_HOST` names, checked in that order, or gitlab.com when none is
 *   set.
 * - A variable set to an empty or blank value counts as unset.
 * - A token is for no host, and goes nowhere, when the variable that names
 *   its host names none Runbooks can read, names a GitLab instance over
 *   plain http:// (that token goes only over https), or came from another
 *   block than the token did (`TaskInput.envSources`; the block's own
 *   `env` and Runbooks' environment are no block): a later block that
 *   points `GITHUB_HOST` elsewhere doesn't move a sign-in's token.
 * - A token is for no host either when another block than the token's set
 *   blank a variable read before the one that names its host, or any of
 *   them when none does: a later block that sets `GITLAB_HOST` blank
 *   doesn't send a sign-in's token to gitlab.com.
 *
 * The provider is the variable's, never the host's name: a GitHub
 * Enterprise or self-managed GitLab host can be named anything. The words
 * name variables, blocks and hosts Runbooks read, never a value as
 * written.
 */
import { Redacted } from "effect"
import type { BlockId, RunEnv } from "@runbooks/blocks-core/contract"
import {
  DEFAULT_GITHUB_HOST,
  GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  GITHUB_TOKEN_ENV_VARS,
  githubEnvBindings,
  tryNormalizeGitHubHost,
} from "./github-host.ts"
import {
  DEFAULT_GITLAB_HOST,
  tryNormalizeGitLabBaseUrl,
  tryNormalizeGitLabHost,
} from "./gitlab-host.ts"

/** A provider whose token a run's variables may hold. */
export type TokenProvider = "github" | "gitlab"

/** Each provider's token variables, the first set winning; a GitHub Enterprise Server's are read only by its `GH_HOST`. */
export const TOKEN_NAMES = {
  github: GITHUB_TOKEN_ENV_VARS,
  gitlab: ["GITLAB_TOKEN"],
} as const

/** A provider's token among a run's variables, and the host it is for. */
export interface VariablesToken {
  readonly provider: TokenProvider
  /** The variable that holds it. */
  readonly variable: string
  /** The token, trimmed. */
  readonly token: Redacted.Redacted<string>
  /** The block that gave its variable; none: the block's own `env` or Runbooks' environment. */
  readonly source: BlockId | undefined
  /** The host it is for; none: it goes nowhere. */
  readonly host: string | undefined
  /** Where it goes, for a run's words: "for github.com", "for ghe.acme.dev, as GITHUB_HOST says", "for no host, as …". */
  readonly isFor: string
}

/** A variable's value, trimmed; undefined when it isn't set or is blank. */
const given = (env: RunEnv, name: string): string | undefined => {
  const held = env[name]
  const value = held === undefined ? "" : Redacted.value(held).trim()
  return value === "" ? undefined : value
}

/** The host a token is for: the variable that named it, if one did, and the host, or why none. */
type Binding =
  | { readonly variable: string | undefined; readonly host: string }
  | { readonly variable: string; readonly none: string }

/** GITHUB_HOST, else GH_HOST as gh reads it (`githubEnvBindings`), else github.com. */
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
  // A GitHub Enterprise Server GH_HOST names its own token's host, not this one's.
  return enterprise === undefined
    ? { variable: "GH_HOST", host: standard }
    : { variable: undefined, host: standard }
}

/** The variables that name GitLab's host, in the order they are read. */
const GITLAB_HOSTS = ["GITLAB_HOST", "GITLAB_URI", "GL_HOST"] as const

/** GITLAB_HOST, GITLAB_URI or GL_HOST, the first set, else gitlab.com. */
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

/**
 * GH_HOST when GITHUB_HOST isn't set and GH_HOST names a GitHub Enterprise
 * Server (`githubEnvBindings`'s `enterprise`); undefined otherwise, and the
 * enterprise variables aren't read.
 */
const enterpriseBinding = (env: RunEnv): Binding | undefined => {
  if (given(env, "GITHUB_HOST") !== undefined) return undefined
  const ghHost = given(env, "GH_HOST")
  const { enterprise } = ghHost === undefined ? {} : githubEnvBindings({ GH_HOST: ghHost })
  return enterprise === undefined ? undefined : { variable: "GH_HOST", host: enterprise }
}

/**
 * A token among a run's variables: its provider, its variables, the first
 * set winning, the variables that may name its host, in the order they
 * are read, and its host's binding, none when it isn't read.
 */
interface Kind {
  readonly provider: TokenProvider
  readonly names: ReadonlyArray<string>
  readonly hosts: ReadonlyArray<string>
  readonly binding: (env: RunEnv) => Binding | undefined
}

const KINDS: ReadonlyArray<Kind> = [
  {
    provider: "github",
    names: TOKEN_NAMES.github,
    hosts: ["GITHUB_HOST", "GH_HOST"],
    binding: githubBinding,
  },
  {
    provider: "github",
    names: GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
    hosts: ["GH_HOST"],
    binding: enterpriseBinding,
  },
  { provider: "gitlab", names: TOKEN_NAMES.gitlab, hosts: GITLAB_HOSTS, binding: gitlabBinding },
]

/** `kind`'s token among `env`, if it has one and reads it, and the host it is for. */
const tokenOf = (
  { provider, names, hosts, binding: bindingOf }: Kind,
  env: RunEnv,
  envSources: ReadonlyMap<string, BlockId>,
): VariablesToken | undefined => {
  const variable = names.find((name) => given(env, name) !== undefined)
  const token = variable === undefined ? undefined : given(env, variable)
  const binding = bindingOf(env)
  if (variable === undefined || token === undefined || binding === undefined) return undefined
  const source = envSources.get(variable)
  const found = { provider, variable, token: Redacted.make(token), source }
  if ("none" in binding)
    return { ...found, host: undefined, isFor: `for no host, as ${binding.none}` }
  // A variable read before the one that names the host, set blank by another block than the token's, would have moved it.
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
  if (binding.variable === undefined)
    return { ...found, host: binding.host, isFor: `for ${binding.host}` }
  const hostSource = envSources.get(binding.variable)
  if (hostSource !== source)
    return {
      ...found,
      host: undefined,
      isFor: `for no host, as ${hostSource ?? "no block"} gave ${binding.variable} and ${source ?? "no block"} gave ${variable}`,
    }
  return { ...found, host: binding.host, isFor: `for ${binding.host}, as ${binding.variable} says` }
}

/**
 * The tokens among a run's variables, those it has: GitHub's, a GitHub
 * Enterprise Server's, then GitLab's. GitHub's two are never for one host.
 */
export const variablesTokens = (
  env: RunEnv,
  envSources: ReadonlyMap<string, BlockId>,
): ReadonlyArray<VariablesToken> =>
  KINDS.flatMap((kind) => {
    const found = tokenOf(kind, env, envSources)
    return found === undefined ? [] : [found]
  })

/**
 * The tokens among `tokens` for the host a request goes to, as `hostAs`
 * reads it for each provider: none, one, or both, which a block refuses
 * to choose between.
 */
export const tokensFor = (
  tokens: ReadonlyArray<VariablesToken>,
  hostAs: (provider: TokenProvider) => string | undefined,
): ReadonlyArray<VariablesToken> =>
  tokens.filter((token) => token.host !== undefined && token.host === hostAs(token.provider))
