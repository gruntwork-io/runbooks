import { Cause, Effect, Option, Result, Schema } from "effect"
import { join } from "node:path"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { readYamlData } from "../../document/yamlData.ts"
import {
  DEFAULT_GITHUB_HOST,
  GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  GITHUB_TOKEN_ENV_VARS,
  githubEnvBindings,
  githubHostKind,
  tryNormalizeGitHubHost,
} from "../git/github-host.ts"
import { orAbsent } from "../git/tolerantFields.ts"
import { runGh } from "../vcs/forgeCli.ts"
import { ENV_PREFIX_PATTERN } from "@runbooks/blocks-core/given"
import { isSafeShellWord, shellWord } from "../exec/blockEnv.ts"

export const DEFAULT_GITHUB_OAUTH_CLIENT_ID = "Ov23liDbtds8EmGws3np"

const GH_CLI_TIMEOUT_MS = 5_000

export const resolveOAuthClientId = (host: string, configured?: string): string | undefined => {
  const clientId = configured?.trim() || undefined
  return githubHostKind(host) === "dotcom" ? (clientId ?? DEFAULT_GITHUB_OAUTH_CLIENT_ID) : clientId
}

export const oauthUnavailableMessage = (host: string): string =>
  `Sign-in with GitHub isn't set up for ${host}: it needs the client ID of an OAuth app registered on that instance, ` +
  `and the block's oauthClientId gives none for ${host}. Use a personal access token instead` +
  (isSafeShellWord(host) ? `, or run: gh auth login --hostname ${shellWord(host)}` : ".")

export interface GitHubEnvCredential {
  readonly token: string
  readonly envVar: string
}

/** As gh does, an empty variable counts as unset. */
const isSetEnvVar = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0

/** The caller checked `prefix` against ENV_PREFIX_PATTERN; an invalid one gives no names. */
export const githubEnvTokenVarsForHost = (
  host: string,
  env: Record<string, string | undefined>,
  prefix = "",
): string[] => {
  if (prefix !== "" && !ENV_PREFIX_PATTERN.test(prefix)) return []
  const target = tryNormalizeGitHubHost(host)
  if (!target) return []
  const bindings = githubEnvBindings(env, prefix)
  const names =
    bindings.standard === target
      ? GITHUB_TOKEN_ENV_VARS
      : bindings.enterprise === target
        ? GITHUB_ENTERPRISE_TOKEN_ENV_VARS
        : []
  return names.map((name) => `${prefix}${name}`)
}

export const githubEnvCredentialForHost = (
  host: string,
  env: Record<string, string | undefined>,
  prefix = "",
): GitHubEnvCredential | undefined => {
  for (const envVar of githubEnvTokenVarsForHost(host, env, prefix)) {
    const token = env[envVar]
    if (isSetEnvVar(token)) return { token, envVar }
  }
  return undefined
}

export const detectCliCredentials = (host: string = DEFAULT_GITHUB_HOST) =>
  runGh(["auth", "token", "--hostname", host], GH_CLI_TIMEOUT_MS).pipe(
    Effect.map(({ exitCode, stdout }) =>
      exitCode === 0 ? stdout[0]?.trim() || undefined : undefined,
    ),
    Effect.catchIf(
      (error) => !Cause.isTimeoutError(error),
      () => Effect.succeed(undefined),
    ),
  )

/** gh reads only the first config directory that is set, never a later one. */
export function resolveGhHostsPath(opts: {
  env: Record<string, string | undefined>
  platform: NodeJS.Platform
}): string | undefined {
  const { env, platform } = opts
  if (env.GH_CONFIG_DIR) return join(env.GH_CONFIG_DIR, "hosts.yml")
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "gh", "hosts.yml")
  if (platform === "win32" && env.APPDATA) return join(env.APPDATA, "GitHub CLI", "hosts.yml")
  const home = env.HOME || env.USERPROFILE || ""
  return home ? join(home, ".config", "gh", "hosts.yml") : undefined
}

const decodeGhHosts = Schema.decodeUnknownOption(
  Schema.Record(
    Schema.String,
    orAbsent(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  ),
)

export function parseGhHosts(yamlContent: string): string[] {
  const parsed = Result.getSuccess(readYamlData(yamlContent)).pipe(
    Option.flatMap(decodeGhHosts),
    Option.getOrElse(() => ({})),
  )
  const hosts = new Set<string>()
  for (const key of Object.keys(parsed)) {
    const host = tryNormalizeGitHubHost(key)
    if (host) hosts.add(host)
  }
  return [...hosts]
}

const readGhHostsYml = () =>
  Effect.gen(function* () {
    const env = yield* Environment
    const fs = yield* FileSystem
    const path = resolveGhHostsPath({ env: yield* env.getAll(), platform: env.platform })
    if (!path) return ""
    return yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => ""))
  })

export const detectGhConfigHosts = () =>
  readGhHostsYml().pipe(Effect.map((content) => (content ? parseGhHosts(content) : [])))
