import { Effect, Option, Result, Schema, Semaphore } from "effect"
import { join } from "node:path"
import type { GitLabTokenType } from "../../services/GitLabClient.ts"
import { Environment } from "../../services/Environment.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
import { readYamlData } from "../../document/yamlData.ts"
import { buildCliEnv } from "../git/cli-token.ts"
import type { CliEnvOverrides } from "../git/cli-token.ts"
import {
  DEFAULT_GITLAB_HOST,
  envTokenHost,
  GITLAB_TOKEN_ENV_VARS,
  PREFIXED_GITLAB_TOKEN_ENV_VARS,
  tryNormalizeGitLabBaseUrl,
} from "../git/gitlab-host.ts"
import { field, orAbsent } from "../git/tolerantFields.ts"
import { ENV_PREFIX_PATTERN } from "@runbooks/blocks-core/given"
import { errorMessage } from "../../errors/message.ts"

const GLAB_CLI_TIMEOUT_MS = 5_000

const GLAB_STATUS_TIMEOUT_MS = 10_000

const OAUTH_STALENESS_MARGIN_MS = 60_000

/** As glab does, an empty variable counts as unset. */
const isSetEnvVar = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0

/** Every glab spawn runs with these, NO_PROMPT unset and never set: glab deprecates it, and warns on stdout ahead of what is parsed. */
export const GLAB_ENV_OVERRIDES: CliEnvOverrides = {
  unset: [...GITLAB_TOKEN_ENV_VARS, "NO_PROMPT"],
  set: {
    GLAB_CHECK_UPDATE: "false",
    GLAB_SEND_TELEMETRY: "false",
    GLAB_NO_PROMPT: "true",
    NO_COLOR: "1",
  },
}

const glabRuns = Semaphore.makeUnsafe(1)

declare const permitted: unique symbol

/** The right to run glab. One run at a time: before 1.115, glab rewrites config.yml, which holds every host's login, with no lock. */
interface GlabPermit {
  readonly [permitted]: true
}

const withGlab = <A, E, R>(
  use: (permit: GlabPermit) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => glabRuns.withPermits(1)(Effect.suspend(() => use({} as GlabPermit)))

export const detectTokenType = (token: string): GitLabTokenType =>
  token.startsWith("glpat-") ? "pat" : "unknown"

export interface GitLabEnvCredential {
  readonly token: string
  readonly envVar: string
}

/** The caller checked `prefix` against ENV_PREFIX_PATTERN; an invalid one reads nothing. */
export const detectEnvCredentials = (prefix?: string) =>
  Effect.gen(function* () {
    const env = yield* Environment

    let envVars: readonly string[] = GITLAB_TOKEN_ENV_VARS
    if (prefix !== undefined && prefix !== "") {
      if (!ENV_PREFIX_PATTERN.test(prefix)) {
        return undefined
      }
      envVars = PREFIXED_GITLAB_TOKEN_ENV_VARS.map((name) => `${prefix}${name}`)
    }

    for (const envVar of envVars) {
      const token = yield* env.get(envVar)
      if (isSetEnvVar(token)) {
        return { token, envVar } satisfies GitLabEnvCredential
      }
    }

    return undefined
  })

export type GlabCliRead =
  | { readonly kind: "token"; readonly token: string }
  | { readonly kind: "absent" }
  /** glab exits 1 with `not found in keyring` on stderr when it can't read the OS keyring. */
  | { readonly kind: "keyring-blocked" }
  | { readonly kind: "not-installed" }
  | { readonly kind: "oauth-stale" }

interface GlabRunResult {
  readonly exitCode: number
  readonly stdout: string[]
  readonly stderr: string[]
}

const runGlab = (
  _: GlabPermit,
  args: string[],
  timeoutMs: number,
): Effect.Effect<GlabRunResult, unknown, ProcessSpawner | Environment> =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const environment = yield* Environment
    const childEnv = buildCliEnv(yield* environment.getAll(), GLAB_ENV_OVERRIDES)
    const proc = yield* spawner.spawn("glab", args, { env: childEnv })
    return yield* collectOutput(proc, timeoutMs)
  }).pipe(Effect.scoped)

const isSpawnEnoent = (err: unknown): boolean => {
  const cause = (err as { cause?: unknown })?.cause
  const code = (cause as { code?: unknown })?.code
  if (code === "ENOENT") return true
  return errorMessage(cause ?? err).includes("ENOENT")
}

export const detectCliCredentialsForHost = (
  host: string,
): Effect.Effect<GlabCliRead, never, ProcessSpawner | Environment> =>
  withGlab((glab) => readTokenRun(glab, host))

const readTokenRun = (
  glab: GlabPermit,
  host: string,
): Effect.Effect<GlabCliRead, never, ProcessSpawner | Environment> =>
  Effect.gen(function* () {
    const result = yield* Effect.result(
      runGlab(glab, ["config", "get", "token", "--host", host], GLAB_CLI_TIMEOUT_MS),
    )
    if (result._tag === "Failure") {
      return isSpawnEnoent(result.failure)
        ? ({ kind: "not-installed" } as const)
        : ({ kind: "absent" } as const)
    }
    const { exitCode, stdout, stderr } = result.success
    const token = stdout.map((line) => line.trim()).find((line) => line.length > 0)
    if (exitCode === 0) {
      return token ? ({ kind: "token", token } as const) : ({ kind: "absent" } as const)
    }
    if (exitCode === 1 && stderr.some((line) => line.includes("not found in keyring"))) {
      return { kind: "keyring-blocked" } as const
    }
    return { kind: "absent" } as const
  })

/** `glab auth status` refreshes a stale OAuth token and rewrites config.yml. */
const authStatusRun = (glab: GlabPermit, host: string) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(
      runGlab(glab, ["auth", "status", "--hostname", host], GLAB_STATUS_TIMEOUT_MS),
    )
    return result._tag === "Success" && result.success.exitCode === 0
  })

export const readGlabTokenForHost = (
  host: string,
  now: () => Date = () => new Date(),
): Effect.Effect<GlabCliRead, never, ProcessSpawner | Environment | FileSystem> =>
  Effect.gen(function* () {
    const meta = yield* detectHostMeta(host)
    const expiry = meta?.oauth2ExpiryDate
    const stale =
      meta?.isOAuth2 === true &&
      expiry !== undefined &&
      (expiry === "unreadable" || expiry.getTime() < now().getTime() + OAUTH_STALENESS_MARGIN_MS)

    if (!stale) {
      return yield* detectCliCredentialsForHost(host)
    }

    return yield* withGlab((glab) =>
      Effect.gen(function* () {
        if (!(yield* authStatusRun(glab, host))) {
          return { kind: "oauth-stale" } as const
        }
        const read = yield* readTokenRun(glab, host)
        return read.kind === "token" || read.kind === "not-installed"
          ? read
          : ({ kind: "oauth-stale" } as const)
      }),
    )
  })

export const mayAutoSendEnvToken = (
  target: string,
  env: Record<string, string | undefined>,
  prefix = "",
): boolean => {
  const bound = envTokenHost(env, prefix)
  const parsed = tryNormalizeGitLabBaseUrl(target)
  if (bound === undefined || parsed === undefined) return false
  const origin = new URL(parsed)
  return origin.protocol === "https:" && origin.host === bound
}

/** glab looks in $GLAB_CONFIG_DIR, ~/.config/glab-cli, then adrg/xdg's ConfigHome/glab-cli. */
export function resolveGlabConfigPaths(opts: {
  env: Record<string, string | undefined>
  platform: NodeJS.Platform
}): string[] {
  const { env, platform } = opts
  const home = env.HOME || env.USERPROFILE || ""
  const paths: string[] = []

  const add = (...segments: string[]) => {
    if (segments.every((s) => s.length > 0)) {
      paths.push(join(...segments))
    }
  }

  if (env.GLAB_CONFIG_DIR) add(env.GLAB_CONFIG_DIR, "config.yml")
  add(home, ".config", "glab-cli", "config.yml")
  if (env.XDG_CONFIG_HOME) add(env.XDG_CONFIG_HOME, "glab-cli", "config.yml")
  if (platform === "darwin") {
    add(home, "Library", "Application Support", "glab-cli", "config.yml")
  } else if (platform === "win32") {
    add(env.LOCALAPPDATA ?? "", "glab-cli", "config.yml")
    add(home, "AppData", "Local", "glab-cli", "config.yml")
  }

  return paths.filter((p, i) => paths.indexOf(p) === i)
}

const GlabFlag = Schema.Union([Schema.Boolean, Schema.String])

const GlabHost = Schema.Struct({
  token: field(Schema.String),
  is_oauth2: field(GlabFlag),
  oauth2_expiry_date: field(Schema.Union([Schema.String, Schema.Date])),
  use_keyring: field(GlabFlag),
  api_protocol: field(Schema.String),
})

const GlabConfig = Schema.Struct({
  host: field(Schema.String),
  hosts: field(Schema.Record(Schema.String, orAbsent(Schema.NullOr(GlabHost)))),
  use_keyring: field(GlabFlag),
})
type GlabConfig = typeof GlabConfig.Type

const decodeGlabConfig = Schema.decodeUnknownOption(GlabConfig)

/** glab tags a stored secret `!!null`, which a YAML load reads as null, so the tag goes first. */
const parseGlabConfig = (yamlContent: string): GlabConfig =>
  Result.getSuccess(readYamlData(yamlContent.replace(/!!null\s+/g, ""))).pipe(
    Option.flatMap(decodeGlabConfig),
    Option.getOrElse((): GlabConfig => ({})),
  )

export function parseGlabToken(
  yamlContent: string,
  host: string = DEFAULT_GITLAB_HOST,
): string | undefined {
  const token = parseGlabConfig(yamlContent).hosts?.[host]?.token?.trim()
  return token || undefined
}

export interface GlabHostMeta {
  readonly isOAuth2: boolean
  readonly oauth2ExpiryDate?: Date | "unreadable" | undefined
  readonly useKeyring: boolean
  readonly apiProtocol?: string | undefined
}

const asBool = (value: boolean | string | undefined): boolean =>
  value === true || (typeof value === "string" && value.trim().toLowerCase() === "true")

const RFC822 =
  /^(\d{2}) ([A-Za-z]{3}) (\d{2}) (\d{2}):(\d{2}) (?:([+-])(\d{2})(\d{2})?|([A-Za-z]+))$/

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

const UTC_ZONES: ReadonlySet<string> = new Set(["UTC", "GMT", "UT", "Z"])

/** glab writes this machine's own zone abbreviation, so any but UTC's is local time: Date reads CST as America's only. */
const parseRfc822 = (match: RegExpMatchArray): Date | undefined => {
  const [, dd, mon = "", yy, hh, mm, sign, offsetHours, offsetMinutes = "0", zone] = match
  const month = MONTHS.indexOf(mon)
  const [year, day, hour, minute] = [2000 + Number(yy), Number(dd), Number(hh), Number(mm)]
  const utc = new Date(Date.UTC(year, month, day, hour, minute))
  const rolledOver =
    utc.getUTCMonth() !== month ||
    utc.getUTCDate() !== day ||
    utc.getUTCHours() !== hour ||
    utc.getUTCMinutes() !== minute
  if (rolledOver) return undefined
  if (sign !== undefined) {
    const offset = Number(offsetHours) * 60 + Number(offsetMinutes)
    return new Date(utc.getTime() - (sign === "-" ? -offset : offset) * 60_000)
  }
  return UTC_ZONES.has(zone!) ? utc : new Date(year, month, day, hour, minute)
}

/** glab writes RFC 3339, or RFC 822 up to 1.91; Go's `time.Time.String()` is read too. */
export function parseGlabExpiry(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value
  if (typeof value !== "string" || value.trim().length === 0) return undefined
  const raw = value.trim()
  const rfc822 = raw.match(RFC822)
  if (rfc822) return parseRfc822(rfc822)
  const goMatch = raw.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?\s*([+-]\d{2}):?(\d{2})?(?:\s+\S+)?$/,
  )
  const candidate = goMatch ? `${goMatch[1]}T${goMatch[2]}${goMatch[3]}:${goMatch[4] ?? "00"}` : raw
  const parsed = new Date(candidate)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

export function readGlabHostMeta(yamlContent: string, host: string): GlabHostMeta {
  return hostMetaFromConfig(parseGlabConfig(yamlContent), host)
}

const readExpiry = (value: string | Date | undefined): GlabHostMeta["oauth2ExpiryDate"] => {
  if (value === undefined || (typeof value === "string" && value.trim() === "")) return undefined
  return parseGlabExpiry(value) ?? "unreadable"
}

const hostMetaFromConfig = (parsed: GlabConfig, host: string): GlabHostMeta => {
  const entry = parsed.hosts?.[host]
  return {
    isOAuth2: asBool(entry?.is_oauth2),
    oauth2ExpiryDate: readExpiry(entry?.oauth2_expiry_date),
    useKeyring: asBool(entry?.use_keyring) || asBool(parsed.use_keyring),
    apiProtocol: entry?.api_protocol?.trim().toLowerCase() || undefined,
  }
}

export interface GlabHostsInfo {
  readonly hosts: string[]
  readonly defaultHost: string
}

export function enumerateGlabHosts(yamlContent: string): GlabHostsInfo {
  const parsed = parseGlabConfig(yamlContent)
  const hosts = Object.keys(parsed.hosts ?? {})
  const declared = parsed.host
  const defaultHost =
    declared && hosts.includes(declared) ? declared : (hosts[0] ?? DEFAULT_GITLAB_HOST)
  return { hosts, defaultHost }
}

const scanGlabConfigs = <T>(pick: (content: string) => T | undefined) =>
  Effect.gen(function* () {
    const env = yield* Environment
    const fs = yield* FileSystem

    const allEnv = yield* env.getAll()
    const candidates = resolveGlabConfigPaths({
      env: allEnv,
      platform: env.platform,
    })

    for (const path of candidates) {
      const content = yield* fs.readFile(path).pipe(Effect.orElseSucceed(() => ""))
      const picked = pick(content)
      if (picked) return picked
    }

    return undefined
  })

export const detectConfigCredentials = (host: string = DEFAULT_GITLAB_HOST) =>
  scanGlabConfigs((content) => parseGlabToken(content, host))

export const detectConfigHosts = () =>
  scanGlabConfigs((content) => {
    const info = enumerateGlabHosts(content)
    return info.hosts.length > 0 ? info : undefined
  }).pipe(Effect.map((info) => info ?? { hosts: [] as string[], defaultHost: DEFAULT_GITLAB_HOST }))

export const detectHostMeta = (host: string) =>
  scanGlabConfigs((content) => {
    const parsed = parseGlabConfig(content)
    if (!parsed.hosts || !Object.hasOwn(parsed.hosts, host)) return undefined
    return hostMetaFromConfig(parsed, host)
  })

export const mayAutoSendGlabToken = (target: string, host: string) =>
  Effect.gen(function* () {
    const parsed = tryNormalizeGitLabBaseUrl(target)
    if (parsed === undefined) return false
    const origin = new URL(parsed)
    if (origin.host !== host) return false
    if (origin.protocol === "https:") return true
    return (yield* detectHostMeta(host))?.apiProtocol === "http"
  })
