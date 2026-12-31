import { Effect, Redacted } from "effect"
import { Environment } from "../../services/Environment.ts"
import type { FileSystem } from "../../services/FileSystem.ts"
import type { ProcessSpawner } from "../../services/ProcessSpawner.ts"
import { detectCliCredentials, detectGhConfigHosts } from "../github/auth.ts"
import { detectConfigHosts, readGlabTokenForHost } from "../gitlab/auth.ts"
import { isGitHubHost } from "./github-host.ts"
import { DEFAULT_GITLAB_HOST, isGitLabHost } from "./gitlab-host.ts"
import { GIT_PROVIDER_FACTS, type GitProvider } from "./providers.ts"
import { FORGE_TOKEN_ENV_VARS, hostsNamed, tokensFor, variablesTokens } from "./token-host.ts"

/** The hosts gh is logged into, and those `GITHUB_HOST` and `GH_HOST` name. */
export const githubHosts: Effect.Effect<
  ReadonlyArray<string>,
  never,
  Environment | FileSystem
> = Effect.gen(function* () {
  const loggedInto = yield* detectGhConfigHosts()
  const { github } = hostsNamed(yield* (yield* Environment).getAll())
  return [...loggedInto, ...github]
})

export const providerOfHost = (
  host: string,
  github: ReadonlyArray<string>,
): Effect.Effect<GitProvider | undefined, never, Environment | FileSystem> =>
  Effect.gen(function* () {
    const name = host.trim().toLowerCase()
    if (isGitHubHost(name, github)) return "github"
    if (name === DEFAULT_GITLAB_HOST || isGitLabHost(name)) return "gitlab"
    if (hostsNamed(yield* (yield* Environment).getAll()).gitlab === name) return "gitlab"
    const { hosts } = yield* detectConfigHosts()
    return hosts.some((known) => known.toLowerCase() === name) ? "gitlab" : undefined
  })

/** The token `host` gets: the environment's, when it is for that host, or else the one gh or glab holds. */
export const tokenForHost = (
  provider: GitProvider,
  host: string,
): Effect.Effect<
  Redacted.Redacted<string> | undefined,
  never,
  Environment | FileSystem | ProcessSpawner
> =>
  Effect.gen(function* () {
    const name = host.trim().toLowerCase()
    const written = tokensFor(
      variablesTokens(yield* (yield* Environment).getAll(), new Map(), {
        variables: FORGE_TOKEN_ENV_VARS,
      }),
      (each) => GIT_PROVIDER_FACTS[each].bareHost(name),
    ).find((token) => token.provider === provider)
    if (written !== undefined) return written.token
    switch (provider) {
      case "github": {
        const token = yield* detectCliCredentials(name).pipe(Effect.orElseSucceed(() => undefined))
        return token === undefined ? undefined : Redacted.make(token)
      }
      case "gitlab": {
        const read = yield* readGlabTokenForHost(name)
        return read.kind === "token" ? Redacted.make(read.token) : undefined
      }
      default: {
        const unhandled: never = provider
        return unhandled
      }
    }
  })
