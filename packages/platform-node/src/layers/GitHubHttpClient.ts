/**
 * Live implementation of the GitHubClient service using fetch.
 */
import { Effect, Layer, Redacted, Result, Schema, SchemaIssue } from "effect"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import type {
  GitHubClientShape,
  GitHubTokenValidation,
  DeviceFlowStart,
  OAuthPollResult,
  GitHubOrg,
  GitHubRepo,
  GitHubRef,
  CreatePRParams,
  PullRequestResult,
} from "@runbooks/core/services/GitHubClient"
import { GitHubApiError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { classifyTlsError } from "@runbooks/core/domain/tls/system-ca"
import {
  DEFAULT_GITHUB_HOST,
  githubEndpoints,
  tryNormalizeGitHubHost,
  type GitHubEndpoints,
} from "@runbooks/core/domain/git/github-host"

/**
 * Resolve the caller's `host` (default github.com) with the STRICT parse: an
 * unparseable host throws instead of falling back to github.com, so a token
 * meant for an enterprise host can never be sent to github.com (status 400 —
 * a caller error, not a transport failure).
 */
function resolveHost(host?: string): string {
  if (host === undefined) return DEFAULT_GITHUB_HOST
  const normalized = tryNormalizeGitHubHost(host)
  if (!normalized) {
    throw new GitHubApiError({
      status: 400,
      message: `invalid GitHub host: ${JSON.stringify(host)}`,
    })
  }
  return normalized
}

/** RFC 8628 §3.2: a client polls every 5 seconds when the host gives no interval. */
const DEFAULT_POLL_SECONDS = 5

/** GitHub's device code lasts 15 minutes; used when its answer gives no expires_in. */
const DEFAULT_CODE_SECONDS = 900

/** Seconds between polls, as a host gives them: a finite number, at least 0. */
const PollSeconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** The device authorization answer (RFC 8628 §3.2), as GitHub sends it. */
const DeviceCodeAnswer = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  interval: Schema.optionalKey(PollSeconds),
  expires_in: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
})

/** A poll's answer (RFC 8628 §3.5): a token, or an error code. */
const PollAnswer = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  interval: Schema.optionalKey(PollSeconds),
})

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

/**
 * A device flow answer as `schema` reads it, or a GitHubApiError at the
 * answer's HTTP status naming each field it refused. It quotes none of
 * their values: the answer is the host's.
 */
const deviceFlowAnswer = <A>(schema: Schema.Decoder<A>, data: unknown, status: number): A => {
  const decoded = Schema.decodeUnknownResult(schema)(data, { errors: "all" })
  if (Result.isSuccess(decoded)) return decoded.success
  const fields = formatIssue(decoded.failure.issue).issues.map(({ path = [] }) => {
    const [first] = path
    return first === undefined ? "answer" : String(typeof first === "object" ? first.key : first)
  })
  throw new GitHubApiError({
    status,
    message: `GitHub's device flow answered with a malformed ${[...new Set(fields)].join(", ")}`,
  })
}

// status 0 = no HTTP response; `kind` carries the transport classification.
const toGitHubApiError = (err: unknown): GitHubApiError =>
  err instanceof GitHubApiError
    ? err
    : new GitHubApiError({ status: 0, message: errorMessage(err), kind: classifyTlsError(err) })

async function githubFetch(
  url: string,
  options: RequestInit & { token?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options.headers as Record<string, string> | undefined),
  }
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`
  }
  return fetch(url, { ...options, headers })
}

async function assertOk(resp: Response): Promise<void> {
  if (!resp.ok) {
    const body = await resp.text().catch(() => "")
    throw new GitHubApiError({ status: resp.status, message: body || resp.statusText })
  }
}

async function githubJson<T>(
  url: string,
  options: RequestInit & { token?: string } = {},
): Promise<T> {
  const resp = await githubFetch(url, options)
  await assertOk(resp)
  return (await resp.json()) as T
}

async function paginateAll<T>(baseUrl: string, token: string, perPage = 100): Promise<T[]> {
  const results: T[] = []
  let page = 1
  while (true) {
    const sep = baseUrl.includes("?") ? "&" : "?"
    const url = `${baseUrl}${sep}per_page=${perPage}&page=${page}`
    const resp = await githubFetch(url, { token })
    await assertOk(resp)
    const items = (await resp.json()) as T[]
    results.push(...items)
    if (items.length < perPage) break
    page++
  }
  return results
}

// GitHub App installation tokens (ghs_) can't call /user — GitHub returns
// 403 "Resource not accessible by integration" because the token has no user
// context. Probe /installation/repositories instead and synthesize an
// identity from the installation owner.
async function validateInstallationToken(
  token: string,
  apiBase: string,
): Promise<GitHubTokenValidation> {
  const resp = await githubFetch(`${apiBase}/installation/repositories?per_page=1`, { token })
  await assertOk(resp)
  const data = (await resp.json()) as {
    total_count: number
    repositories: Array<{ owner?: { login?: string } }>
  }
  const ownerLogin = data.repositories[0]?.owner?.login
  return {
    user: {
      login: ownerLogin ? `${ownerLogin}[bot]` : "github-app[bot]",
      name: "GitHub App Installation",
    },
    expiresAt: tokenExpiration(resp),
  }
}

/**
 * When the request's token expires, from the
 * GitHub-Authentication-Token-Expiration header ("2026-11-30 21:04:01 UTC",
 * or with a "+0000" style offset), as an ISO timestamp. Undefined when the
 * header is missing or unreadable.
 */
function tokenExpiration(resp: Response): string | undefined {
  const header = resp.headers.get("github-authentication-token-expiration")
  const match = header?.trim().match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/)
  if (!match) return undefined
  const [, date, time, zone] = match
  const offset = zone === "UTC" ? "Z" : `${zone!.slice(0, 3)}:${zone!.slice(3)}`
  const at = new Date(`${date}T${time}${offset}`)
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString()
}

async function validateUserToken(token: string, apiBase: string): Promise<GitHubTokenValidation> {
  const resp = await githubFetch(`${apiBase}/user`, { token })
  await assertOk(resp)
  const data = (await resp.json()) as {
    login: string
    name?: string
    avatar_url?: string
    email?: string
  }
  const scopeHeader = resp.headers.get("x-oauth-scopes")
  const scopes = scopeHeader
    ? scopeHeader
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : undefined
  return {
    user: {
      login: data.login,
      name: data.name,
      avatarUrl: data.avatar_url,
      email: data.email,
    },
    scopes,
    expiresAt: tokenExpiration(resp),
  }
}

/**
 * The client, reaching each host where `endpointsFor` says: its API base
 * for API calls, its web origin for the device flow. The live layer uses
 * `githubEndpoints` (https, per host kind); a test's stand-in names its own
 * origins. The resolver is given the strictly parsed host (see resolveHost),
 * github.com when the caller names none.
 */
export const makeGitHubHttpClient = (
  endpointsFor: (host: string) => GitHubEndpoints = githubEndpoints,
): GitHubClientShape => {
  /**
   * The REST API base for the caller's `host`. Each API method binds it to a
   * local `API_BASE` first thing, so its request URLs read the same as they
   * did when the base was a github.com-only module constant.
   */
  const apiBaseFor = (host?: string): string => endpointsFor(resolveHost(host)).api
  const webOriginFor = (host?: string): string => endpointsFor(resolveHost(host)).web
  return {
    validateToken: (token: string, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<GitHubTokenValidation> =>
          token.startsWith("ghs_")
            ? validateInstallationToken(token, apiBaseFor(host))
            : validateUserToken(token, apiBaseFor(host)),
        catch: toGitHubApiError,
      }),

    startOAuthDeviceFlow: (clientId: string, scopes: string[], host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<DeviceFlowStart> => {
          const resp = await fetch(`${webOriginFor(host)}/login/device/code`, {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              client_id: clientId,
              scope: scopes.join(" "),
            }),
          })
          await assertOk(resp)
          const data = deviceFlowAnswer(DeviceCodeAnswer, await resp.json(), resp.status)
          return {
            deviceCode: data.device_code,
            userCode: data.user_code,
            verificationUri: data.verification_uri,
            interval: data.interval ?? DEFAULT_POLL_SECONDS,
            expiresIn: data.expires_in ?? DEFAULT_CODE_SECONDS,
          }
        },
        catch: toGitHubApiError,
      }),

    pollOAuthToken: (clientId: string, deviceCode: string, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<OAuthPollResult> => {
          const resp = await fetch(`${webOriginFor(host)}/login/oauth/access_token`, {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              client_id: clientId,
              device_code: deviceCode,
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            }),
          })
          await assertOk(resp)
          const data = deviceFlowAnswer(PollAnswer, await resp.json(), resp.status)
          switch (data.error) {
            case "authorization_pending":
              return { _tag: "Pending" }
            case "slow_down":
              return data.interval === undefined
                ? { _tag: "SlowDown" }
                : { _tag: "SlowDown", interval: data.interval }
            case "access_denied":
              return { _tag: "Denied" }
            case "expired_token":
              return { _tag: "Expired" }
            case undefined:
              if (typeof data.access_token === "string" && data.access_token !== "")
                return { _tag: "Granted", token: Redacted.make(data.access_token) }
              throw new GitHubApiError({
                status: resp.status,
                message: "GitHub answered the device flow with neither a token nor an error",
              })
            default:
              throw new GitHubApiError({ status: 400, message: data.error })
          }
        },
        catch: toGitHubApiError,
      }),

    listOrgs: (token: string, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<GitHubOrg[]> => {
          const API_BASE = apiBaseFor(host)
          const orgs = await paginateAll<{ id: number; login: string; description?: string }>(
            `${API_BASE}/user/orgs`,
            token,
          )
          return orgs.map((o) => ({ id: o.id, login: o.login, name: o.description }))
        },
        catch: toGitHubApiError,
      }),

    listRepos: (token: string, owner: string, query?: string, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<GitHubRepo[]> => {
          const API_BASE = apiBaseFor(host)
          type RawRepo = {
            id: number
            name: string
            full_name: string
            private: boolean
            default_branch: string
            owner: { id: number; login: string }
          }

          // Determine if owner is an org or user. Only a 404 means "not an
          // org"; any other failure is reported rather than listing some other
          // owner's repos under this one.
          const ownerPath = encodeURIComponent(owner)
          const probe = await githubFetch(`${API_BASE}/orgs/${ownerPath}`, { token })
          let repos: RawRepo[]
          if (probe.ok) {
            repos = await paginateAll<RawRepo>(`${API_BASE}/orgs/${ownerPath}/repos`, token)
          } else if (probe.status === 404) {
            // A user account. /user/repos covers the caller's own private repos
            // plus every repo they can reach elsewhere, so keep only the ones
            // this owner owns. For another user those are just the repos shared
            // with the caller, so add the owner's public repos, each repo once.
            const o = owner.toLowerCase()
            const [reachable, pub] = await Promise.all([
              paginateAll<RawRepo>(`${API_BASE}/user/repos`, token),
              paginateAll<RawRepo>(`${API_BASE}/users/${ownerPath}/repos`, token),
            ])
            const owned = reachable.filter((r) => r.owner.login.toLowerCase() === o)
            const ownedIds = new Set(owned.map((r) => r.id))
            repos = [...owned, ...pub.filter((r) => !ownedIds.has(r.id))]
          } else {
            await assertOk(probe)
            repos = []
          }

          let filtered = repos
          if (query) {
            const q = query.toLowerCase()
            filtered = repos.filter((r) => r.name.toLowerCase().includes(q))
          }

          return filtered.map((r) => ({
            id: r.id,
            ownerId: r.owner.id,
            name: r.name,
            fullName: r.full_name,
            private: r.private,
            defaultBranch: r.default_branch,
          }))
        },
        catch: toGitHubApiError,
      }),

    getRepo: (token: string, owner: string, repo: string, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<GitHubRepo> => {
          const API_BASE = apiBaseFor(host)
          const data = await githubJson<{
            id: number
            name: string
            full_name: string
            private: boolean
            default_branch: string
            owner: { id: number }
          }>(`${API_BASE}/repos/${owner}/${repo}`, { token })
          return {
            id: data.id,
            ownerId: data.owner.id,
            name: data.name,
            fullName: data.full_name,
            private: data.private,
            defaultBranch: data.default_branch,
          }
        },
        catch: toGitHubApiError,
      }),

    listRefs: (token: string, owner: string, repo: string, query?: string, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<GitHubRef[]> => {
          const API_BASE = apiBaseFor(host)
          const [branches, tags] = await Promise.all([
            paginateAll<{ name: string }>(`${API_BASE}/repos/${owner}/${repo}/branches`, token),
            paginateAll<{ name: string }>(`${API_BASE}/repos/${owner}/${repo}/tags`, token),
          ])

          const refs: GitHubRef[] = [
            ...branches.map((b) => ({ ref: b.name, type: "branch" as const })),
            ...tags.map((t) => ({ ref: t.name, type: "tag" as const })),
          ]

          if (query) {
            const q = query.toLowerCase()
            return refs.filter((r) => r.ref.toLowerCase().includes(q))
          }
          return refs
        },
        catch: toGitHubApiError,
      }),

    listLabels: (token: string, owner: string, repo: string, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<string[]> => {
          const API_BASE = apiBaseFor(host)
          const labels = await paginateAll<{ name: string }>(
            `${API_BASE}/repos/${owner}/${repo}/labels`,
            token,
          )
          return labels.map((l) => l.name)
        },
        catch: toGitHubApiError,
      }),

    createPullRequest: (token: string, params: CreatePRParams, host?: string) =>
      Effect.tryPromise({
        try: async (): Promise<PullRequestResult> => {
          const API_BASE = apiBaseFor(host)
          const data = await githubJson<{
            html_url: string
            number: number
            head: { ref: string }
          }>(`${API_BASE}/repos/${params.owner}/${params.repo}/pulls`, {
            method: "POST",
            token,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              title: params.title,
              body: params.body,
              base: params.baseBranch,
              head: params.headBranch,
            }),
          })

          return {
            url: data.html_url,
            number: data.number,
            branch: data.head.ref,
          }
        },
        catch: toGitHubApiError,
      }),

    addLabels: (
      token: string,
      owner: string,
      repo: string,
      prNumber: number,
      labels: string[],
      host?: string,
    ) =>
      Effect.tryPromise({
        try: async (): Promise<void> => {
          const API_BASE = apiBaseFor(host)
          await githubJson(`${API_BASE}/repos/${owner}/${repo}/issues/${prNumber}/labels`, {
            method: "POST",
            token,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ labels }),
          })
        },
        catch: toGitHubApiError,
      }),
  }
}

export const GitHubHttpClientLive = Layer.succeed(GitHubClient, makeGitHubHttpClient())
