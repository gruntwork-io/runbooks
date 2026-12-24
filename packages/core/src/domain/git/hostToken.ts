import { Effect, Redacted } from "effect"
import { Environment } from "../../services/Environment.ts"
import type { FileSystem } from "../../services/FileSystem.ts"
import type { ProcessSpawner } from "../../services/ProcessSpawner.ts"
import {
  detectCliCredentials,
  detectGhConfigHosts,
  githubEnvCredentialForHost,
} from "../github/auth.ts"
import {
  detectConfigHosts,
  detectEnvCredentials,
  mayAutoSendEnvToken,
  readGlabTokenForHost,
} from "../gitlab/auth.ts"
import { configuredGhHost, isGitHubHost, tryNormalizeGitHubHost } from "./github-host.ts"
import { DEFAULT_GITLAB_HOST, envTokenHost, isGitLabHost } from "./gitlab-host.ts"
import type { GitProvider } from "./providers.ts"

/** The hosts gh is logged into, and the one `GH_HOST` names. */
export const githubHosts: Effect.Effect<
  ReadonlyArray<string>,
  never,
  Environment | FileSystem
> = Effect.gen(function* () {
  const loggedInto = yield* detectGhConfigHosts()
  const named = configuredGhHost(yield* (yield* Environment).getAll())
  const host = named === undefined ? undefined : tryNormalizeGitHubHost(named)
  return host === undefined ? loggedInto : [...loggedInto, host]
})

export const providerOfHost = (
  host: string,
  github: ReadonlyArray<string>,
): Effect.Effect<GitProvider | undefined, never, Environment | FileSystem> =>
  Effect.gen(function* () {
    const name = host.trim().toLowerCase()
    if (isGitHubHost(name, github)) return "github"
    if (name === DEFAULT_GITLAB_HOST || isGitLabHost(name)) return "gitlab"
    if (envTokenHost(yield* (yield* Environment).getAll()) === name) return "gitlab"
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
    const env = yield* (yield* Environment).getAll()
    const held = (token: string | undefined) =>
      token === undefined ? undefined : Redacted.make(token)
    switch (provider) {
      case "github":
        return held(
          githubEnvCredentialForHost(name, env)?.token ??
            (yield* detectCliCredentials(name).pipe(Effect.orElseSucceed(() => undefined))),
        )
      case "gitlab": {
        const written = mayAutoSendEnvToken(name, env) ? yield* detectEnvCredentials() : undefined
        if (written !== undefined) return held(written.token)
        const read = yield* readGlabTokenForHost(name)
        return read.kind === "token" ? held(read.token) : undefined
      }
      default: {
        const unhandled: never = provider
        return unhandled
      }
    }
  })
