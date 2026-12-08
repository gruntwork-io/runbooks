/**
 * GitHub host helpers.
 *
 * GitHub comes in three shapes, each with its own API origin:
 *
 *   - github.com                       → https://api.github.com
 *   - GitHub Enterprise Cloud with data
 *     residency (`<sub>.ghe.com`)      → https://api.<sub>.ghe.com
 *   - GitHub Enterprise Server (GHES,
 *     any hostname)                    → https://<host>/api/v3
 *
 * The OAuth device flow always lives on the web origin
 * (`https://<host>/login/device/code`, `/login/oauth/access_token`).
 *
 * Mirrors gitlab-host.ts: one strict normalizer (`tryNormalizeGitHubHost`)
 * that never falls back to github.com, since silently rebinding a GHES host's
 * token to github.com on a typo would transmit it cross-origin.
 *
 * GitHub is always reached over https. An `http://` instance URL is accepted
 * as input but only its host is kept, so a token is never sent in plaintext.
 */
import { hostAsWritten, isDnsHost } from "./host-shape.ts"

/** The default GitHub host when no enterprise host is specified. */
export const DEFAULT_GITHUB_HOST = "github.com"

/** `<sub>.ghe.com` — GitHub Enterprise Cloud with data residency. */
const GHE_CLOUD_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com$/

/** `api.<sub>.ghe.com` — the API origin of a ghe.com tenant. */
const GHE_CLOUD_API_HOST = /^api\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com)$/

export type GitHubHostKind = "dotcom" | "ghe-cloud" | "ghes"

/**
 * Normalize a user-supplied GitHub host or URL (`ghes.example.com`,
 * `https://ghes.example.com/org/repo`, `https://api.github.com`) to a bare,
 * lowercased host (including any non-default port). An API origin maps back
 * to its web host (`api.github.com` → `github.com`,
 * `api.acme.ghe.com` → `acme.ghe.com`); GHES serves its API under `/api/v3`
 * on the web host, so that case needs no mapping. Returns undefined for empty
 * or unparseable input, a non-http(s) scheme, embedded credentials, or a host
 * the URL parser rewrites (`hostAsWritten`) — never github.com.
 */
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

/** Whether `host` is a GitHub Enterprise Cloud data-residency tenant (`<sub>.ghe.com`). */
export const isGheCloudHost = (host: string): boolean => GHE_CLOUD_HOST.test(host.toLowerCase())

/** Classify a normalized host. Anything that isn't github.com or `*.ghe.com` is GHES. */
export function githubHostKind(host: string): GitHubHostKind {
  if (isGitHubDotCom(host)) return "dotcom"
  if (isGheCloudHost(host)) return "ghe-cloud"
  return "ghes"
}

/** Whether `host` is anything other than github.com (GHES or ghe.com). */
export const isGitHubEnterpriseHost = (host: string): boolean => !isGitHubDotCom(host)

/** The web origin of a normalized host: `https://<host>`. */
export const githubWebBase = (host: string): string => `https://${host}`

/** The REST API base of a normalized host (see the module comment). */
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

/**
 * Where a host's GitHub is reached: its web origin (the device flow, the
 * pages a person opens) and its REST API base, named apart because they
 * differ for every kind but GHES's origin. `host` is what a credential is
 * held under; the two origins are only where requests go.
 */
export interface GitHubEndpoints {
  readonly host: string
  readonly web: string
  readonly api: string
}

/** A normalized host's endpoints, over https. */
export const githubEndpoints = (host: string): GitHubEndpoints => ({
  host,
  web: githubWebBase(host),
  api: githubApiBase(host),
})

/**
 * Provider detection: whether `host` is GitHub. github.com and `*.ghe.com`
 * are recognized by name; a GHES host has an arbitrary name, so it counts
 * only when the user configured or authenticated it as GitHub (`knownHosts`:
 * gh's hosts.yml, GH_HOST, the session's GitHub host). Never a name heuristic
 * beyond that — a host we can't place is "unknown", not GitLab and not GitHub.
 */
export function isGitHubHost(host: string, knownHosts: Iterable<string> = []): boolean {
  const normalized = tryNormalizeGitHubHost(host)
  if (!normalized) return false
  if (githubHostKind(normalized) !== "ghes") return true
  for (const known of knownHosts) {
    if (tryNormalizeGitHubHost(known) === normalized) return true
  }
  return false
}

/** The github.com / ghe.com token vars, in Runbooks' (golang-parity) order. */
export const GITHUB_TOKEN_ENV_VARS = ["GITHUB_TOKEN", "GH_TOKEN"] as const

/** The GHES token vars, in gh's own precedence order. */
export const GITHUB_ENTERPRISE_TOKEN_ENV_VARS = [
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const

/** A blank env var counts as unset (as in gh). */
const isSetEnvVar = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0

/** `<prefix>GH_HOST`, raw and unnormalized; blank counts as unset. */
export const configuredGhHost = (
  env: Record<string, string | undefined>,
  prefix = "",
): string | undefined => {
  const value = env[`${prefix}GH_HOST`]
  return isSetEnvVar(value) ? value : undefined
}

/**
 * The host gh's env conventions bind each env token to — each token goes to
 * exactly ONE host and is never transmitted anywhere else:
 *
 *   - GITHUB_TOKEN / GH_TOKEN → GH_HOST when it names github.com or a
 *     `*.ghe.com` tenant, otherwise github.com. (gh sends these to github.com
 *     AND ghe.com hosts; Runbooks is stricter: one host, so a github.com token
 *     never reaches a ghe.com tenant or the reverse.)
 *   - GH_ENTERPRISE_TOKEN / GITHUB_ENTERPRISE_TOKEN → GH_HOST when it names a
 *     GHES host, otherwise nowhere. (gh sends these to ANY GHES host; a
 *     runbook-authored `host` could then harvest them, so the binding pins
 *     them to the host the user chose.)
 *
 * A GH_HOST that is set but unparseable binds NOTHING — falling back to
 * github.com would send a corporate token cross-origin on a typo.
 *
 * Prefixed tokens (the `{env:{prefix}}` variant) are bound the same way by
 * `<PREFIX>GH_HOST` — never by the unprefixed GH_HOST (as for GitLab's
 * prefixed host vars).
 */
export interface GitHubEnvBindings {
  readonly standard?: string
  readonly enterprise?: string
}

export const githubEnvBindings = (
  env: Record<string, string | undefined>,
  prefix = "",
): GitHubEnvBindings => {
  const raw = configuredGhHost(env, prefix)
  if (raw === undefined) return { standard: DEFAULT_GITHUB_HOST }
  const ghHost = tryNormalizeGitHubHost(raw)
  if (!ghHost) return {}
  return githubHostKind(ghHost) === "ghes"
    ? { standard: DEFAULT_GITHUB_HOST, enterprise: ghHost }
    : { standard: ghHost }
}
