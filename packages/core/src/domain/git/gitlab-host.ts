import type { EnvPrefix } from "@runbooks/blocks-core/given"
import { hostAsWritten, isDnsOrIpv6Host } from "./host-shape.ts"
import { gitRemoteWebHost } from "./remote-url.ts"

export const DEFAULT_GITLAB_BASE_URL = "https://gitlab.com"

export const DEFAULT_GITLAB_HOST = new URL(DEFAULT_GITLAB_BASE_URL).host

export const GITLAB_TOKEN_ENV_VARS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] as const

export const PREFIXED_GITLAB_TOKEN_ENV_VARS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN"] as const

export function tryNormalizeGitLabBaseUrl(input?: string | null): string | undefined {
  const raw = (input ?? "").trim()
  if (!raw) return undefined
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  if (hasScheme && !/^https?:\/\//i.test(raw)) return undefined
  const withScheme = hasScheme ? raw : `https://${raw}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined
    if (u.username || u.password) return undefined
    if (!hostAsWritten(raw, u)) return undefined
    const host = u.host.toLowerCase()
    if (!isDnsOrIpv6Host(host)) return undefined
    return `${u.protocol}//${host}`
  } catch {
    return undefined
  }
}

export function tryNormalizeGitLabHost(input?: string | null): string | undefined {
  const base = tryNormalizeGitLabBaseUrl(input)
  return base ? new URL(base).host : undefined
}

export function gitlabApiBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/v4`
}

export function hostToBaseUrl(host: string): string {
  return `https://${host}`
}

export function gitHostFromRemoteUrl(url: string): string | undefined {
  return gitRemoteWebHost(url.trim())
}

export function gitlabBaseUrlFromRemoteUrl(url: string): string | undefined {
  const host = gitHostFromRemoteUrl(url)
  return host ? hostToBaseUrl(host) : undefined
}

export function isGitLabHost(host: string): boolean {
  return /(^|[.-])gitlab([.-]|$)/.test(host.toLowerCase())
}

const isSetEnvVar = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0

export const envTokenHost = (
  env: Record<string, string | undefined>,
  prefix: EnvPrefix | "" = "",
): string | undefined => {
  const configured = configuredEnvHost(env, prefix)
  if (configured === undefined) return DEFAULT_GITLAB_HOST
  return tryNormalizeGitLabHost(configured)
}

export const configuredEnvHost = (
  env: Record<string, string | undefined>,
  prefix: EnvPrefix | "" = "",
): string | undefined =>
  [env[`${prefix}GITLAB_HOST`], env[`${prefix}GITLAB_URI`], env[`${prefix}GL_HOST`]].find(
    isSetEnvVar,
  )
