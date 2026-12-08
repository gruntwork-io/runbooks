/**
 * GitLab host/instance helpers.
 *
 * The GitLab REST API client, token validation, and credential detection all
 * need to target the right GitLab instance — `gitlab.com` for SaaS, or an
 * arbitrary host for a self-hosted instance. These helpers turn a user-supplied
 * instance URL (from the GitAuth block) or a repo's own remote URL into the
 * base URL the API client builds requests against.
 *
 * The auth token is resolved by PROVIDER (GITLAB_TOKEN) and sent only to the
 * host it is bound to — the host selects which instance's API/glab-config to
 * talk to.
 */
import { hostAsWritten, isDnsOrIpv6Host } from "./host-shape.ts"
import { gitRemoteWebHost } from "./remote-url.ts"

/** The default GitLab instance when no self-hosted instance is specified. */
export const DEFAULT_GITLAB_BASE_URL = "https://gitlab.com"

/**
 * The host of DEFAULT_GITLAB_BASE_URL: the GitLab host used when a caller
 * does not name one. The renderer resolves an explicit host (an authored
 * `host` prop, the user's pick from the host picker, or a manually-entered
 * instance URL) and threads it through; this is only the fallback for
 * single-host setups and backward compatibility. glab's config.yml stores
 * tokens per host (`hosts: { <host>: ... }`), so a self-hosted instance is
 * read by passing its host instead.
 */
export const DEFAULT_GITLAB_HOST = new URL(DEFAULT_GITLAB_BASE_URL).host

/**
 * Normalize a user-supplied GitLab instance URL (or bare host) into a clean
 * origin like `https://gitlab.example.com`. Tolerates a missing scheme
 * (`gitlab.example.com` → `https://gitlab.example.com`), trailing slashes, and
 * stray paths/queries. Undefined for empty or unparseable input, embedded
 * credentials, a host the URL parser rewrites (`hostAsWritten`), or a host
 * that is no DNS name or IPv6 literal, never
 * gitlab.com: reading a typo as gitlab.com would send a corporate host's token
 * there. (No lenient variant is left; a caller that wants gitlab.com when
 * nothing names an instance says so with DEFAULT_GITLAB_BASE_URL.)
 *
 * GitLab installed under a URL sub-path (relative URL root) is out of scope —
 * only the origin is kept.
 */
export function tryNormalizeGitLabBaseUrl(input?: string | null): string | undefined {
  const raw = (input ?? "").trim()
  if (!raw) return undefined
  // Reject a non-http(s) scheme rather than gluing https:// in front of it
  // (which would turn `ftp://host` into the bogus `https://ftp`).
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  if (hasScheme && !/^https?:\/\//i.test(raw)) return undefined
  const withScheme = hasScheme ? raw : `https://${raw}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined
    // `user@host` would show one host and bind another.
    if (u.username || u.password) return undefined
    if (!hostAsWritten(raw, u)) return undefined
    const host = u.host.toLowerCase()
    // A self-hosted instance may be an IPv6 literal, as a remote's host may.
    if (!isDnsOrIpv6Host(host)) return undefined
    // Keep protocol + host (including any port); drop path/query/hash so callers
    // can append `/api/v4` etc.
    return `${u.protocol}//${host}`
  } catch {
    return undefined
  }
}

/** Host-only variant of tryNormalizeGitLabBaseUrl (includes any port). */
export function tryNormalizeGitLabHost(input?: string | null): string | undefined {
  const base = tryNormalizeGitLabBaseUrl(input)
  return base ? new URL(base).host : undefined
}

/** Build the `/api/v4` REST base from a GitLab origin. */
export function gitlabApiBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/v4`
}

/** Turn a host (`gitlab.example.com`) into an origin (`https://gitlab.example.com`). */
export function hostToBaseUrl(host: string): string {
  return `https://${host}`
}

/**
 * The web/API host of a git remote (see gitRemoteWebHost): for HTTPS
 * (`https://host:8443/owner/repo.git`) the host and port a token is sent to;
 * for SSH/SCP (`git@host:owner/repo.git`, `git@[::1]:owner/repo.git`,
 * `ssh://git@host:2222/owner/repo.git`) the host alone, since the port there
 * is the SSH port. Returns undefined for input that has no recognizable host.
 */
export function gitHostFromRemoteUrl(url: string): string | undefined {
  return gitRemoteWebHost(url.trim())
}

/**
 * Derive the GitLab API origin for a repo from its own remote URL. Used by
 * operations that act on a cloned repo (merge requests, seeding a default
 * branch), where the instance is whatever the repo actually lives on rather
 * than something the user typed.
 *
 * Undefined when the remote names no host (none at all, a local path, an IPv6
 * zone id, anything gitHostFromRemoteUrl can't read). Never gitlab.com by
 * default: the caller holds a token for the repo's own instance, and must
 * refuse rather than send it somewhere the remote didn't name.
 */
export function gitlabBaseUrlFromRemoteUrl(url: string): string | undefined {
  const host = gitHostFromRemoteUrl(url)
  return host ? hostToBaseUrl(host) : undefined
}

/**
 * Best-effort check for whether a host is a GitLab instance, by name. Matches
 * `gitlab.com` and self-hosted hosts that carry a `gitlab` label
 * (`gitlab.example.com`, `gitlab-ce.corp.net`, `code.gitlab.internal`).
 *
 * This is a heuristic used only where the provider isn't already known (the
 * remote-runbook resolver's `getTokenForHost`). A self-hosted GitLab on an
 * unrelated hostname (e.g. `git.corp.net`) won't be recognized here — those
 * flows authenticate through the GitAuth block, which knows the provider
 * explicitly and doesn't rely on this guess.
 */
export function isGitLabHost(host: string): boolean {
  return /(^|[.-])gitlab([.-]|$)/.test(host.toLowerCase())
}

/** glab treats an empty/blank env var as unset. */
const isSetEnvVar = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0

/**
 * binding: the env token is bound to exactly ONE host —
 * `normalize(GITLAB_HOST ?? GITLAB_URI ?? GL_HOST ?? "gitlab.com")` (glab's
 * own env precedence) — and the env source runs only for that host; it is
 * never transmitted anywhere else. Undefined (no binding at all) when a host
 * var is set but unparseable: falling back to gitlab.com would transmit a
 * corporate token cross-origin on a typo.
 *
 * A prefixed token (the `{env:{prefix}}` variant) is bound the same way by
 * the prefixed host vars — `<PREFIX>GITLAB_HOST ?? <PREFIX>GITLAB_URI ??
 * <PREFIX>GL_HOST ?? "gitlab.com"` — never by the unprefixed ones.
 */
export const envTokenHost = (
  env: Record<string, string | undefined>,
  prefix = "",
): string | undefined => {
  const configured = configuredEnvHost(env, prefix)
  if (configured === undefined) return DEFAULT_GITLAB_HOST
  return tryNormalizeGitLabHost(configured)
}

/**
 * glab's host env-var precedence (GITLAB_HOST, then GITLAB_URI, then GL_HOST),
 * each read as `<prefix><name>`, raw and unnormalized; a blank var counts as
 * unset.
 */
export const configuredEnvHost = (
  env: Record<string, string | undefined>,
  prefix = "",
): string | undefined =>
  [env[`${prefix}GITLAB_HOST`], env[`${prefix}GITLAB_URI`], env[`${prefix}GL_HOST`]].find(
    isSetEnvVar,
  )
