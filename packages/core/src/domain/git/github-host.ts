import type { EnvPrefix } from "@runbooks/blocks-core/given"
import { hostAsWritten, isDnsHost } from "./host-shape.ts"

export const DEFAULT_GITHUB_HOST = "github.com"

const GHE_CLOUD_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com$/

const GHE_CLOUD_API_HOST = /^api\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com)$/

export type GitHubHostKind = "dotcom" | "ghe-cloud" | "ghes"

export function tryNormalizeGitHubHost(input?: string | null): string | undefined {
  const raw = (input ?? "").trim()
  if (!raw) return undefined
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  if (hasScheme && !/^https?:\/\//i.test(raw)) return undefined
  try {
    const u = new URL(hasScheme ? raw : `https://${raw}`)
    if (u.username || u.password) return undefined
    if (!hostAsWritten(raw, u)) return undefined
    const host = u.host.toLowerCase()
    if (!isDnsHost(host)) return undefined
    if (host === "api.github.com") return DEFAULT_GITHUB_HOST
    const gheApi = GHE_CLOUD_API_HOST.exec(host)
    return gheApi ? gheApi[1] : host
  } catch {
    return undefined
  }
}

export const isGitHubDotCom = (host: string): boolean => host.toLowerCase() === DEFAULT_GITHUB_HOST

export const isGheCloudHost = (host: string): boolean => GHE_CLOUD_HOST.test(host.toLowerCase())

export function githubHostKind(host: string): GitHubHostKind {
  if (isGitHubDotCom(host)) return "dotcom"
  if (isGheCloudHost(host)) return "ghe-cloud"
  return "ghes"
}

export const githubWebBase = (host: string): string => `https://${host}`

export function githubApiBase(host: string): string {
  switch (githubHostKind(host)) {
    case "dotcom":
      return "https://api.github.com"
    case "ghe-cloud":
      return `https://api.${host}`
    case "ghes":
      return `https://${host}/api/v3`
  }
}

export interface GitHubEndpoints {
  readonly host: string
  readonly web: string
  readonly api: string
}

export const githubEndpoints = (host: string): GitHubEndpoints => ({
  host,
  web: githubWebBase(host),
  api: githubApiBase(host),
})

export function isGitHubHost(host: string, knownHosts: Iterable<string> = []): boolean {
  const normalized = tryNormalizeGitHubHost(host)
  if (!normalized) return false
  if (githubHostKind(normalized) !== "ghes") return true
  for (const known of knownHosts) {
    if (tryNormalizeGitHubHost(known) === normalized) return true
  }
  return false
}

export const GITHUB_TOKEN_ENV_VARS = ["GITHUB_TOKEN", "GH_TOKEN"] as const

export const GITHUB_ENTERPRISE_TOKEN_ENV_VARS = [
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const

const isSetEnvVar = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0

export const configuredGhHost = (
  env: Record<string, string | undefined>,
  prefix: EnvPrefix | "" = "",
): string | undefined => {
  const value = env[`${prefix}GH_HOST`]
  return isSetEnvVar(value) ? value : undefined
}

export interface GitHubEnvBindings {
  readonly standard?: string
  readonly enterprise?: string
}

export const githubEnvBindings = (
  env: Record<string, string | undefined>,
  prefix: EnvPrefix | "" = "",
): GitHubEnvBindings => {
  const raw = configuredGhHost(env, prefix)
  if (raw === undefined) return { standard: DEFAULT_GITHUB_HOST }
  const ghHost = tryNormalizeGitHubHost(raw)
  if (!ghHost) return {}
  return githubHostKind(ghHost) === "ghes"
    ? { standard: DEFAULT_GITHUB_HOST, enterprise: ghHost }
    : { standard: ghHost }
}
