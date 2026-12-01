/**
 * Live implementation of the GitLabClient service using fetch.
 *
 * Mirrors GitHubHttpClient, but targets GitLab's REST API. The instance origin
 * is per-call (`baseUrl`: gitlab.com when omitted, an error when it doesn't
 * parse — see resolveBaseUrl) so a self-hosted GitLab is
 * supported — the auth block supplies either a picked host or a manually-entered
 * instance URL, and operations on a cloned repo derive it from the repo's own
 * remote. A bare host or a full URL is accepted; the client normalizes it.
 * Auth is Bearer-FIRST: `Authorization: Bearer`
 * works for both `glpat-` PATs and glab's unprefixed OAuth tokens (which
 * `PRIVATE-TOKEN` rejects), so the common case is one round trip; we retry
 * once with `PRIVATE-TOKEN` on a 401 for old self-hosted instances.
 * Unlike GitHub, `GET /user` exposes no scope header, so a token's scopes and
 * expiry are introspected with a second, best-effort call keyed on token shape
 * (`glpat-` → `/personal_access_tokens/self`, otherwise `/oauth/token/info`).
 */
import { Effect, Layer } from "effect"
import { GitLabClient } from "../services/GitLabClient.ts"
import type {
  GitLabClientShape,
  GitLabTokenValidation,
  CreateMRParams,
  FindOpenMRParams,
  MergeRequestResult,
  GitLabNamespace,
  GitLabProject,
  GitLabProjectList,
  GitLabRef,
} from "../services/GitLabClient.ts"
import { GitLabApiError } from "../errors/index.ts"
import { errorMessage } from "../errors/message.ts"
import {
  DEFAULT_GITLAB_BASE_URL,
  gitlabApiBase,
  tryNormalizeGitLabBaseUrl,
} from "../domain/git/gitlab-host.ts"
import { classifyTlsError } from "../domain/tls/system-ca.ts"

type AuthScheme = "private" | "bearer"

// status 0 = no HTTP response; `kind` carries the transport classification.
const toGitLabApiError = (err: unknown): GitLabApiError =>
  err instanceof GitLabApiError
    ? err
    : new GitLabApiError({ status: 0, message: errorMessage(err), kind: classifyTlsError(err) })

/**
 * Resolve the caller's `baseUrl` (default gitlab.com) with the STRICT parse,
 * as GitHubHttpClient resolves its host: one that was given but doesn't parse
 * throws instead of falling back to gitlab.com, so a token meant for a
 * self-hosted instance is never sent to gitlab.com (status 400 — a caller
 * error, not a transport failure).
 */
function resolveBaseUrl(baseUrl?: string): string {
  if (baseUrl === undefined) return DEFAULT_GITLAB_BASE_URL
  const normalized = tryNormalizeGitLabBaseUrl(baseUrl)
  if (!normalized) {
    throw new GitLabApiError({
      status: 400,
      message: `invalid GitLab instance URL: ${JSON.stringify(baseUrl)}`,
    })
  }
  return normalized
}

async function assertOk(resp: Response): Promise<void> {
  if (!resp.ok) {
    const body = await resp.text().catch(() => "")
    throw new GitLabApiError({ status: resp.status, message: body || resp.statusText })
  }
}

function authHeaders(token: string, scheme: AuthScheme): Record<string, string> {
  return scheme === "private"
    ? { Accept: "application/json", "PRIVATE-TOKEN": token }
    : { Accept: "application/json", Authorization: `Bearer ${token}` }
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const scopes = value.filter((v): v is string => typeof v === "string")
  return scopes.length > 0 ? scopes : undefined
}

/**
 * When a PAT expires: GitLab gives the date (`expires_at`, "2026-12-31"), and
 * the token stops working at the start of it, UTC.
 */
function patExpiry(data: Record<string, unknown>): string | undefined {
  const date = data.expires_at
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined
  const at = new Date(`${date}T00:00:00Z`)
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString()
}

/** When an OAuth token expires, from the seconds `/oauth/token/info` says it has left. */
function oauthExpiry(data: Record<string, unknown>): string | undefined {
  const seconds = data.expires_in_seconds ?? data.expires_in
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined
  return new Date(Date.now() + seconds * 1000).toISOString()
}

/**
 * Best-effort token introspection: the token's scopes, and when it expires.
 * GitLab's `GET /user` exposes neither, so we introspect separately: PATs via
 * `/api/v4/personal_access_tokens/self` (`scopes`; the `self` keyword landed
 * in GitLab 15.5, and older instances 404, which is silently "no scope info"),
 * OAuth tokens via `/oauth/token/info` (`scope`, Bearer). Which shape we hold
 * is decided by the scheme that just VALIDATED the token, not the `glpat-`
 * prefix alone: PRIVATE-TOKEN only ever validates PATs, and self-managed
 * instances can configure a custom PAT prefix, so a non-glpat
 * Bearer-validated token may be either shape. We try the likelier endpoint
 * first and fall back to the other.
 *
 * Both are undefined when the scopes can't be determined (e.g. a
 * project/group token, a non-200 response, or a network error).
 * Introspection is enrichment and must never block validation.
 */
async function fetchTokenInfo(
  token: string,
  scheme: AuthScheme,
  baseUrl: string,
): Promise<{ scopes?: string[] | undefined; expiresAt?: string | undefined }> {
  const patProbe = [
    `${gitlabApiBase(baseUrl)}/personal_access_tokens/self`,
    "scopes",
    authHeaders(token, scheme),
    patExpiry,
  ] as const
  const oauthProbe = [
    `${baseUrl}/oauth/token/info`,
    "scope",
    authHeaders(token, "bearer"),
    oauthExpiry,
  ] as const
  // A known PAT (PRIVATE-TOKEN-validated, or the stock glpat- prefix) can
  // only introspect via the PAT endpoint — /oauth/token/info would 401. A
  // non-glpat Bearer-validated token is EITHER glab's OAuth token or a
  // custom-prefix PAT: try OAuth first, then fall back to the PAT endpoint
  // so custom-prefix PATs keep their scopes (and the missing-scope warning).
  const probes =
    scheme === "private" || token.startsWith("glpat-") ? [patProbe] : [oauthProbe, patProbe]
  for (const [url, field, headers, expiry] of probes) {
    try {
      const resp = await fetch(url, { headers })
      if (!resp.ok) continue
      const data = (await resp.json()) as Record<string, unknown>
      const scopes = toStringArray(data[field])
      if (scopes) return { scopes, expiresAt: expiry(data) }
    } catch {
      /* best-effort */
    }
  }
  return {}
}

/**
 * Authenticated GitLab API request, Bearer-FIRST: Bearer authenticates
 * both `glpat-` PATs and glab's unprefixed OAuth tokens (which PRIVATE-TOKEN
 * rejects), halving the common-case round trips. We retry once with
 * PRIVATE-TOKEN on a 401 only, for old self-hosted instances. Any
 * caller-supplied headers (e.g. Content-Type for a POST body) are merged
 * after the auth headers.
 */
async function gitlabFetch(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  const extra = init.headers as Record<string, string> | undefined
  let scheme: AuthScheme = "bearer"
  let resp = await fetch(url, { ...init, headers: { ...extra, ...authHeaders(token, scheme) } })
  if (resp.status === 401) {
    scheme = "private"
    resp = await fetch(url, { ...init, headers: { ...extra, ...authHeaders(token, scheme) } })
  }
  return resp
}

// Requests in flight at once when the page count is known up front.
const PAGE_CONCURRENCY = 5

/**
 * Up to `maxPages` pages of a GitLab list endpoint, fetched concurrently when
 * GitLab sends `x-total-pages`. It omits that for sets over 10,000 records
 * (GitLab pagination docs), so then the loop follows `x-next-page`.
 */
async function paginate<T>(
  url: string,
  token: string,
  maxPages = Number.POSITIVE_INFINITY,
  perPage = 100,
): Promise<{ items: T[]; truncated: boolean }> {
  const sep = url.includes("?") ? "&" : "?"
  const fetchPage = async (page: number) => {
    const resp = await gitlabFetch(`${url}${sep}per_page=${perPage}&page=${page}`, token)
    await assertOk(resp)
    return { resp, items: (await resp.json()) as T[] }
  }

  const first = await fetchPage(1)
  const results: T[] = [...first.items]
  const totalPages = Number(first.resp.headers.get("x-total-pages") ?? Number.NaN)
  if (Number.isInteger(totalPages) && totalPages >= 1) {
    const last = Math.min(totalPages, maxPages)
    for (let start = 2; start <= last; start += PAGE_CONCURRENCY) {
      const batch = []
      for (let page = start; page <= Math.min(last, start + PAGE_CONCURRENCY - 1); page++) {
        batch.push(fetchPage(page))
      }
      for (const { items } of await Promise.all(batch)) results.push(...items)
    }
    return { items: results, truncated: totalPages > maxPages }
  }

  let page = 1
  let current = first
  while (true) {
    const next = current.resp.headers.get("x-next-page")
    if (!next || current.items.length < perPage) return { items: results, truncated: false }
    const nextPage = Number(next)
    if (!Number.isFinite(nextPage) || nextPage <= page) return { items: results, truncated: false }
    if (nextPage > maxPages) return { items: results, truncated: true }
    page = nextPage
    current = await fetchPage(page)
    results.push(...current.items)
  }
}

/** Every page of a GitLab list endpoint. */
async function paginateAll<T>(url: string, token: string): Promise<T[]> {
  return (await paginate<T>(url, token)).items
}

// A namespace lists at most this many pages of projects (100 each), most
// recently active first; past that the browser searches on the server.
const MAX_PROJECT_PAGES = 5

type RawProject = {
  id: number
  name: string
  path_with_namespace: string
  http_url_to_repo: string
  default_branch?: string | null
  visibility?: string
}

const toProject = (p: RawProject): GitLabProject => ({
  id: p.id,
  name: p.name,
  pathWithNamespace: p.path_with_namespace,
  httpUrlToRepo: p.http_url_to_repo,
  defaultBranch: p.default_branch ?? undefined,
  visibility: p.visibility ?? "private",
})

/** A numeric id for a URL path segment; anything else fails the call. */
function numericId(id: unknown, what: string): number {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
    throw new GitLabApiError({ status: 400, message: `invalid GitLab ${what} id: ${String(id)}` })
  }
  return id
}

const byPath = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" })

async function validateUserToken(token: string, baseUrl: string): Promise<GitLabTokenValidation> {
  const apiBase = gitlabApiBase(baseUrl)
  // Bearer-first: Bearer accepts both glpat- PATs and glab's
  // unprefixed OAuth tokens (which PRIVATE-TOKEN rejects with 401), so the
  // common case is one round trip. Retry with PRIVATE-TOKEN only on 401 (old
  // self-hosted instances) — a 403 means the token authenticated but lacks
  // the scope to read /user, which a scheme change (same token, same scopes)
  // can't fix.
  let scheme: AuthScheme = "bearer"
  let resp = await fetch(`${apiBase}/user`, { headers: authHeaders(token, scheme) })
  if (resp.status === 401) {
    scheme = "private"
    resp = await fetch(`${apiBase}/user`, { headers: authHeaders(token, scheme) })
  }
  await assertOk(resp)
  const data = (await resp.json()) as {
    username: string
    name?: string
    avatar_url?: string
    email?: string
  }
  // GET /user exposes no scopes; introspect them with the scheme that validated.
  const { scopes, expiresAt } = await fetchTokenInfo(token, scheme, baseUrl)
  return {
    user: {
      login: data.username,
      name: data.name,
      avatarUrl: data.avatar_url,
      email: data.email,
    },
    scopes,
    expiresAt,
  }
}

const impl: GitLabClientShape = {
  validateToken: (token: string, baseUrl?: string) =>
    Effect.tryPromise({
      try: (): Promise<GitLabTokenValidation> => validateUserToken(token, resolveBaseUrl(baseUrl)),
      catch: toGitLabApiError,
    }),

  createMergeRequest: (token: string, params: CreateMRParams) =>
    Effect.tryPromise({
      try: async (): Promise<MergeRequestResult> => {
        const apiBase = gitlabApiBase(resolveBaseUrl(params.baseUrl))
        // `:id` is the URL-encoded full project path; encodeURIComponent turns
        // the slashes of a nested group path (group/subgroup/project) into %2F.
        const projectId = encodeURIComponent(`${params.owner}/${params.repo}`)
        const body: Record<string, unknown> = {
          source_branch: params.headBranch,
          target_branch: params.baseBranch,
          title: params.title,
        }
        if (params.body) body.description = params.body
        // On create, `labels` is a comma-separated STRING (the response returns
        // them as an array). Set inline — no separate add-labels round-trip.
        if (params.labels && params.labels.length > 0) {
          body.labels = params.labels.join(",")
        }
        const resp = await gitlabFetch(`${apiBase}/projects/${projectId}/merge_requests`, token, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
        await assertOk(resp)
        // `iid` is the project-scoped, user-facing number (!42); `id` is the
        // global DB id — never surface that one.
        const data = (await resp.json()) as {
          web_url: string
          iid: number
          source_branch: string
        }
        return { url: data.web_url, number: data.iid, branch: data.source_branch }
      },
      catch: toGitLabApiError,
    }),

  findOpenMergeRequest: (token: string, params: FindOpenMRParams) =>
    Effect.tryPromise({
      try: async (): Promise<MergeRequestResult | undefined> => {
        const apiBase = gitlabApiBase(resolveBaseUrl(params.baseUrl))
        const projectId = encodeURIComponent(`${params.owner}/${params.repo}`)
        const query = new URLSearchParams({
          state: "opened",
          source_branch: params.headBranch,
          target_branch: params.baseBranch,
        })
        const resp = await gitlabFetch(
          `${apiBase}/projects/${projectId}/merge_requests?${query.toString()}`,
          token,
        )
        await assertOk(resp)
        const mrs = (await resp.json()) as Array<{
          web_url: string
          iid: number
          state: string
          source_branch: string
          target_branch: string
          source_project_id: number
          target_project_id: number
        }>
        const mr = mrs.find(
          (m) =>
            m.state === "opened" &&
            m.source_branch === params.headBranch &&
            m.target_branch === params.baseBranch &&
            m.source_project_id === m.target_project_id,
        )
        return mr && { url: mr.web_url, number: mr.iid, branch: mr.source_branch }
      },
      catch: toGitLabApiError,
    }),

  listLabels: (token: string, owner: string, repo: string, baseUrl?: string) =>
    Effect.tryPromise({
      try: async (): Promise<string[]> => {
        const apiBase = gitlabApiBase(resolveBaseUrl(baseUrl))
        const projectId = encodeURIComponent(`${owner}/${repo}`)
        const labels = await paginateAll<{ name: string }>(
          `${apiBase}/projects/${projectId}/labels?include_ancestor_groups=true`,
          token,
        )
        return labels.map((l) => l.name)
      },
      catch: toGitLabApiError,
    }),

  listNamespaces: (token: string, baseUrl?: string) =>
    Effect.tryPromise({
      try: async (): Promise<GitLabNamespace[]> => {
        const apiBase = gitlabApiBase(resolveBaseUrl(baseUrl))
        const fetchUser = async () => {
          const resp = await gitlabFetch(`${apiBase}/user`, token)
          await assertOk(resp)
          return (await resp.json()) as { id: number; username: string }
        }
        // min_access_level=10 (Guest) keeps groups the user is a member of,
        // directly or through a parent group; all_available=false drops the
        // public groups they merely can see.
        const [user, groups] = await Promise.all([
          fetchUser(),
          paginateAll<{ id: number; full_path: string; marked_for_deletion_on?: string | null }>(
            `${apiBase}/groups?min_access_level=10&all_available=false`,
            token,
          ),
        ])
        return [
          { id: user.id, kind: "user" as const, fullPath: user.username },
          ...groups
            .filter((g) => !g.marked_for_deletion_on)
            .map((g) => ({ id: g.id, kind: "group" as const, fullPath: g.full_path }))
            .sort((a, b) => byPath(a.fullPath, b.fullPath)),
        ]
      },
      catch: toGitLabApiError,
    }),

  listProjects: (
    token: string,
    namespace: Pick<GitLabNamespace, "id" | "kind">,
    search?: string,
    baseUrl?: string,
  ) =>
    Effect.tryPromise({
      try: async (): Promise<GitLabProjectList> => {
        const apiBase = gitlabApiBase(resolveBaseUrl(baseUrl))
        const params = new URLSearchParams({ simple: "true", order_by: "last_activity_at" })
        if (namespace.kind === "group") {
          // with_shared=false keeps projects from other namespaces that are
          // only shared with the group out of its tree.
          params.set("include_subgroups", "true")
          params.set("with_shared", "false")
        }
        const query = search?.trim()
        if (query) params.set("search", query)
        const base =
          namespace.kind === "group"
            ? `${apiBase}/groups/${numericId(namespace.id, "group")}/projects`
            : `${apiBase}/users/${numericId(namespace.id, "user")}/projects`
        const { items, truncated } = await paginate<RawProject>(
          `${base}?${params.toString()}`,
          token,
          MAX_PROJECT_PAGES,
        )
        const projects = items
          .map(toProject)
          .sort((a, b) => byPath(a.pathWithNamespace, b.pathWithNamespace))
        return { projects, truncated }
      },
      catch: toGitLabApiError,
    }),

  listRefs: (token: string, projectPath: string, baseUrl?: string) =>
    Effect.tryPromise({
      try: async (): Promise<GitLabRef[]> => {
        const projectId = encodeURIComponent(projectPath)
        const repoBase = `${gitlabApiBase(resolveBaseUrl(baseUrl))}/projects/${projectId}/repository`
        const [branches, tags] = await Promise.all([
          paginateAll<{ name: string }>(`${repoBase}/branches`, token),
          paginateAll<{ name: string }>(`${repoBase}/tags`, token),
        ])
        return [
          ...branches.map((b) => ({ ref: b.name, type: "branch" as const })),
          ...tags.map((t) => ({ ref: t.name, type: "tag" as const })),
        ]
      },
      catch: toGitLabApiError,
    }),
}

export const GitLabHttpClientLive = Layer.succeed(GitLabClient, impl)
