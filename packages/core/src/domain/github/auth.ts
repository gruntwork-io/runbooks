import { Effect } from "effect"
import YAML from "yaml"
import { join } from "node:path"
import type { GitHubTokenType } from "../../services/GitHubClient.ts"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
import { detectCliToken, buildCliEnv } from "../git/cli-token.ts"
import type { CliEnvOverrides } from "../git/cli-token.ts"
import {
  DEFAULT_GITHUB_HOST,
  GITHUB_ENTERPRISE_TOKEN_ENV_VARS,
  GITHUB_TOKEN_ENV_VARS,
  githubEnvBindings,
  githubHostKind,
  tryNormalizeGitHubHost,
} from "../git/github-host.ts"
import { ENV_PREFIX_PATTERN } from "../env-prefix.ts"
import { shellWord, unsafeShellWord } from "../exec/blockEnv.ts"

export const DEFAULT_GITHUB_OAUTH_CLIENT_ID = "Ov23liDbtds8EmGws3np"

const GH_CLI_TIMEOUT_MS = 5_000

const GH_STATUS_TIMEOUT_MS = 10_000

/** Every gh spawn runs with these: the ambient token variables unset, and prompts off. */
export const GH_ENV_OVERRIDES: CliEnvOverrides = {
  // Unsets GITHUB_TOKEN_ENV_VARS, the enterprise token variables, and GH_HOST.
  unset: ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"],
  set: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
}

export { ENV_PREFIX_PATTERN }

export const detectTokenType = (token: string): GitHubTokenType => {
  if (token.startsWith("ghp_")) return "classic_pat"
  if (token.startsWith("github_pat_")) return "fine_grained_pat"
  if (token.startsWith("gho_")) return "oauth"
  if (token.startsWith("ghs_") || token.startsWith("ghu_")) return "github_app"
  return "unknown"
}

export const resolveOAuthClientId = (host: string, configured?: string): string | undefined => {
  const clientId = configured?.trim() || undefined
  return githubHostKind(host) === "dotcom" ? (clientId ?? DEFAULT_GITHUB_OAUTH_CLIENT_ID) : clientId
}

export const oauthUnavailableMessage = (host: string): string =>
  `Sign-in with GitHub isn't set up for ${host}: it needs the client ID of an OAuth app registered on that instance, ` +
  `and the block's oauthClientId gives none for ${host}. Use a personal access token instead` +
  (unsafeShellWord(host) === undefined
    ? `, or run: gh auth login --hostname ${shellWord(host)}`
    : ".")

export interface GitHubEnvCredential {
  readonly token: string
  readonly envVar: string
  /** Set when GH_TOKEN differs from the GITHUB_TOKEN used: gh itself prefers GH_TOKEN. */
  readonly shadowedVar?: string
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
  const names = githubEnvTokenVarsForHost(host, env, prefix)
  const index = names.findIndex((name) => isSetEnvVar(env[name]))
  const envVar = names[index]
  if (envVar === undefined) return undefined
  const token = env[envVar] as string
  const loser = names[index + 1]
  const shadowed =
    prefix === "" &&
    envVar === "GITHUB_TOKEN" &&
    loser === "GH_TOKEN" &&
    isSetEnvVar(env[loser]) &&
    env[loser] !== token
      ? loser
      : undefined
  return { token, envVar, ...(shadowed ? { shadowedVar: shadowed } : {}) }
}

/** gh reads GH_ENTERPRISE_TOKEN, not GITHUB_TOKEN, for a GHES host. */
export const githubSessionEnv = (
  host: string,
  token: string,
  login?: string,
): Record<string, string> => ({
  GITHUB_TOKEN: token,
  ...(login ? { GITHUB_USER: login } : {}),
  GITHUB_HOST: host,
  GH_HOST: host,
  ...(githubHostKind(host) === "ghes" ? { GH_ENTERPRISE_TOKEN: token } : {}),
})

export const detectEnvCredentials = (host: string = DEFAULT_GITHUB_HOST, prefix?: string) =>
  Effect.gen(function* () {
    const env = yield* Environment
    return githubEnvCredentialForHost(host, yield* env.getAll(), prefix ?? "")
  })

export const detectCliCredentials = (host: string = DEFAULT_GITHUB_HOST) =>
  detectCliToken("gh", ["auth", "token", "--hostname", host], GH_CLI_TIMEOUT_MS, GH_ENV_OVERRIDES)

const GH_CLI_SCOPE_PATTERN = /Token scopes?:\s*(.+)/

export function parseGhCliScopes(statusOutput: string): string[] | undefined {
  const match = GH_CLI_SCOPE_PATTERN.exec(statusOutput)
  if (!match) return undefined
  const scopes = match[1]!
    .split(",")
    .map((scope) =>
      scope
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .trim(),
    )
    .filter((scope) => scope.length > 0)
  return scopes.length > 0 ? scopes : undefined
}

/** gh writes `auth status` to stderr or to stdout, by version, so both are parsed. */
export const cliScopes = (host: string = DEFAULT_GITHUB_HOST) =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const environment = yield* Environment

    const result = yield* Effect.result(
      Effect.gen(function* () {
        const childEnv = buildCliEnv(yield* environment.getAll(), GH_ENV_OVERRIDES)
        const proc = yield* spawner.spawn("gh", ["auth", "status", "--hostname", host], {
          env: childEnv,
        })
        const { stdout, stderr } = yield* collectOutput(proc, GH_STATUS_TIMEOUT_MS)
        return parseGhCliScopes([...stdout, ...stderr].join("\n"))
      }).pipe(Effect.scoped),
    )

    return result._tag === "Failure" ? undefined : result.success
  })

/** gh reads only the first config directory that is set, never a later one. */
export function resolveGhHostsPath(opts: {
  env: Record<string, string | undefined>
}): string | undefined {
  const { env } = opts
  if (env.GH_CONFIG_DIR) return join(env.GH_CONFIG_DIR, "hosts.yml")
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "gh", "hosts.yml")
  const home = env.HOME || env.USERPROFILE || ""
  return home ? join(home, ".config", "gh", "hosts.yml") : undefined
}

export interface GhHostsYmlResult {
  readonly token?: string
  /** An entry with no oauth_token means gh keeps the token in the OS keyring. */
  readonly entryExists: boolean
}

interface GhHostEntry {
  oauth_token?: unknown
  user?: unknown
  users?: Record<string, { oauth_token?: unknown } | null | undefined> | null
}

const nonBlank = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined

const parseGhHostsYaml = (
  yamlContent: string,
): Record<string, GhHostEntry | null | undefined> | undefined => {
  try {
    const parsed = YAML.parse(yamlContent, { logLevel: "silent" }) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, GhHostEntry | null | undefined>)
      : undefined
  } catch {
    return undefined
  }
}

export function parseGhHosts(yamlContent: string): string[] {
  const parsed = parseGhHostsYaml(yamlContent)
  if (!parsed) return []
  const hosts = new Set<string>()
  for (const key of Object.keys(parsed)) {
    const host = tryNormalizeGitHubHost(key)
    if (host) hosts.add(host)
  }
  return [...hosts]
}

/** gh 2.40's multi-account layout may hold the token under `<host>.users.<user>` instead. */
export function parseGhHostsToken(
  yamlContent: string,
  host: string = DEFAULT_GITHUB_HOST,
): GhHostsYmlResult {
  const parsed = parseGhHostsYaml(yamlContent)
  const target = tryNormalizeGitHubHost(host)
  if (!parsed || !target) return { entryExists: false }
  const key = Object.keys(parsed).find((k) => tryNormalizeGitHubHost(k) === target)
  if (key === undefined) return { entryExists: false }
  const entry = parsed[key]
  if (!entry || typeof entry !== "object") return { entryExists: true }
  const user = nonBlank(entry.user)
  const token =
    nonBlank(entry.oauth_token) ??
    (user && entry.users && typeof entry.users === "object"
      ? nonBlank(entry.users[user]?.oauth_token)
      : undefined)
  return { entryExists: true, ...(token ? { token } : {}) }
}

const readGhHostsYml = () =>
  Effect.gen(function* () {
    const env = yield* Environment
    const fs = yield* FileSystem
    const path = resolveGhHostsPath({ env: yield* env.getAll() })
    if (!path) return ""
    return yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => ""))
  })

/** Run only when gh is not installed: with gh there, `gh auth token` is authoritative. */
export const detectHostsYmlCredentials = (host: string = DEFAULT_GITHUB_HOST) =>
  readGhHostsYml().pipe(
    Effect.map((content): GhHostsYmlResult =>
      content ? parseGhHostsToken(content, host) : { entryExists: false },
    ),
  )

export const detectGhConfigHosts = () =>
  readGhHostsYml().pipe(Effect.map((content) => (content ? parseGhHosts(content) : [])))
