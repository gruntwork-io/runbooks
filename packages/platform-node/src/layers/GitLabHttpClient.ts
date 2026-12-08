/**
 * Live implementation of the GitLabClient service using fetch.
 *
 * Mirrors GitHubHttpClient, but targets GitLab's REST API. The instance
 * is per-call (each method's trailing `host`: gitlab.com when omitted, an
 * error when it doesn't parse: see resolveBaseUrl) so a self-hosted GitLab is
 * supported. The auth block supplies either a picked host or a manually-entered
 * instance URL, and operations on a cloned repo derive it from the repo's own
 * remote. A bare host or a full URL is accepted; the client normalizes it.
 * Auth is Bearer-FIRST: `Authorization: Bearer`
 * works for both `glpat-` PATs and glab's unprefixed OAuth tokens (which
 * `PRIVATE-TOKEN` rejects), so the common case is one round trip; we retry
 * once with `PRIVATE-TOKEN` on a 401 for old self-hosted instances.
 * Unlike GitHub, `GET /user` exposes no scope header, so a token's scopes and
 * expiry are introspected with a second, best-effort call keyed on token shape
 * (`glpat-` → `/personal_access_tokens/self`, otherwise `/oauth/token/info`).
 * Each request goes through `forgeHttp` (cancelled with its call, bounded in
 * time and size, its answer decoded by a schema).
 */
import { Effect, Layer, Option, Schema } from "effect"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import type { GitLabClientShape, GitLabProject } from "@runbooks/core/services/GitLabClient"
import type { ForgeRef, TokenValidation } from "@runbooks/core/services/ForgeClient"
import { GitLabApiError } from "@runbooks/core/errors"
import {
  DEFAULT_GITLAB_BASE_URL,
  gitlabApiBase,
  tryNormalizeGitLabBaseUrl,
} from "@runbooks/core/domain/git/gitlab-host"
import { FORGE_HTTP, type ForgeAnswer, makeForgeHttp } from "./forgeHttp.ts"

type AuthScheme = "private" | "bearer"

const http = makeForgeHttp("GitLab", (fields) => new GitLabApiError(fields))

/**
 * The origin of the caller's `host` (default gitlab.com), with the STRICT parse,
 * as GitHubHttpClient resolves its host: one that was given but doesn't parse
 * fails instead of falling back to gitlab.com, so a token meant for a
 * self-hosted instance is never sent to gitlab.com (status 400: a caller
 * error, not a transport failure).
 */
const resolveBaseUrl = (host?: string): Effect.Effect<string, GitLabApiError> => {
  if (host === undefined) return Effect.succeed(DEFAULT_GITLAB_BASE_URL)
  const normalized = tryNormalizeGitLabBaseUrl(host)
  return normalized
    ? Effect.succeed(normalized)
    : Effect.fail(
        new GitLabApiError({
          status: 400,
          message: `invalid GitLab instance URL: ${JSON.stringify(host)}`,
        }),
      )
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
function patExpiry(data: { readonly [field: string]: unknown }): string | undefined {
  const date = data["expires_at"]
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined
  const at = new Date(`${date}T00:00:00Z`)
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString()
}

/** When an OAuth token expires, from the seconds `/oauth/token/info` says it has left. */
function oauthExpiry(data: { readonly [field: string]: unknown }): string | undefined {
  const seconds = data["expires_in_seconds"] ?? data["expires_in"]
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined
  return new Date(Date.now() + seconds * 1000).toISOString()
}

const TokenInfo = Schema.Record(Schema.String, Schema.Unknown)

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
const fetchTokenInfo = (
  token: string,
  scheme: AuthScheme,
  baseUrl: string,
): Effect.Effect<{ scopes?: string[] | undefined; expiresAt?: string | undefined }> =>
  Effect.gen(function* () {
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
    // only introspect via the PAT endpoint: /oauth/token/info would 401. A
    // non-glpat Bearer-validated token is EITHER glab's OAuth token or a
    // custom-prefix PAT: try OAuth first, then fall back to the PAT endpoint
    // so custom-prefix PATs keep their scopes (and the missing-scope warning).
    const probes =
      scheme === "private" || token.startsWith("glpat-") ? [patProbe] : [oauthProbe, patProbe]
    for (const [url, field, headers, expiry] of probes) {
      const found = yield* http.send(url, { headers }).pipe(
        Effect.flatMap((answer) =>
          answer.ok ? http.decode(TokenInfo, answer, "token details") : Effect.succeed(undefined),
        ),
        // Best-effort: a failed probe is no scope info.
        Effect.orElseSucceed(() => undefined),
      )
      const scopes = found === undefined ? undefined : toStringArray(found[field])
      if (found !== undefined && scopes) return { scopes, expiresAt: expiry(found) }
    }
    return {}
  })

/**
 * Authenticated GitLab API request, Bearer-FIRST: Bearer authenticates
 * both `glpat-` PATs and glab's unprefixed OAuth tokens (which PRIVATE-TOKEN
 * rejects), halving the common-case round trips. We retry once with
 * PRIVATE-TOKEN on a 401 only, for old self-hosted instances. Any
 * caller-supplied headers (e.g. Content-Type for a POST body) are merged
 * after the auth headers. Gives the scheme that got the answer.
 */
const gitlabSendAs = (
  url: string,
  token: string,
  init: RequestInit = {},
): Effect.Effect<{ readonly answer: ForgeAnswer; readonly scheme: AuthScheme }, GitLabApiError> =>
  Effect.gen(function* () {
    const extra = init.headers as Record<string, string> | undefined
    const as = (scheme: AuthScheme) =>
      http.send(url, { ...init, headers: { ...extra, ...authHeaders(token, scheme) } })
    const answer = yield* as("bearer")
    if (answer.status !== 401) return { answer, scheme: "bearer" }
    return { answer: yield* as("private"), scheme: "private" }
  })

const gitlabSend = (url: string, token: string, init: RequestInit = {}) =>
  Effect.map(gitlabSendAs(url, token, init), ({ answer }) => answer)

/** A request whose 2xx answer `schema` reads; `what` names the answer. */
const gitlabJson = <A>(
  url: string,
  token: string,
  schema: Schema.Codec<A, unknown>,
  what: string,
  init: RequestInit = {},
): Effect.Effect<A, GitLabApiError> =>
  gitlabSend(url, token, init).pipe(
    Effect.flatMap(http.ok),
    Effect.flatMap((answer) => http.decode(schema, answer, what)),
  )

// Requests in flight at once when the page count is known up front.
const PAGE_CONCURRENCY = 5

/**
 * Up to `maxPages` pages of a GitLab list endpoint of `what`, holding up to
 * `FORGE_HTTP.maxListBytes` and read within `FORGE_HTTP.listMillis` (a list
 * with more, or slower, fails, in either mode), fetched concurrently when
 * GitLab sends `x-total-pages`. It omits that for sets
 * over 10,000 records (GitLab pagination docs), so then the loop follows
 * `x-next-page`. A list with more pages is `truncated`, or with `past:
 * "fail"` fails as soon as that is known, reading no more. A list cut by
 * time is never `truncated`: read at once, the pages it has need not be
 * the first ones.
 */
const paginate = <A>(
  url: string,
  token: string,
  item: Schema.Codec<A, unknown>,
  what: string,
  { maxPages, past }: { readonly maxPages: number; readonly past: "truncate" | "fail" },
  perPage = 100,
): Effect.Effect<{ items: A[]; truncated: boolean }, GitLabApiError> =>
  http.list(what, item, (readPage) =>
    Effect.gen(function* () {
      const more = (items: A[]) =>
        past === "fail" ? http.tooManyPages(what) : Effect.succeed({ items, truncated: true })
      const sep = url.includes("?") ? "&" : "?"
      const fetchPage = (page: number) =>
        gitlabSend(`${url}${sep}per_page=${perPage}&page=${page}`, token).pipe(
          Effect.flatMap((answer) => Effect.map(readPage(answer), (items) => ({ answer, items }))),
        )

      const first = yield* fetchPage(1)
      const results: A[] = [...first.items]
      const totalPages = Number(first.answer.headers.get("x-total-pages") ?? Number.NaN)
      if (Number.isInteger(totalPages) && totalPages >= 1) {
        if (totalPages > maxPages && past === "fail") return yield* more(results)
        const last = Math.min(totalPages, maxPages)
        const rest = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 2)
        const pages = yield* Effect.forEach(rest, fetchPage, { concurrency: PAGE_CONCURRENCY })
        for (const { items } of pages) results.push(...items)
        return { items: results, truncated: totalPages > maxPages }
      }

      let page = 1
      let current = first
      while (true) {
        const next = current.answer.headers.get("x-next-page")
        if (!next || current.items.length < perPage) return { items: results, truncated: false }
        const nextPage = Number(next)
        if (!Number.isFinite(nextPage) || nextPage <= page)
          return { items: results, truncated: false }
        if (nextPage > maxPages) return yield* more(results)
        page = nextPage
        current = yield* fetchPage(page)
        results.push(...current.items)
      }
    }),
  )

/**
 * Every page of a GitLab list endpoint of `what`, up to `FORGE_HTTP.maxPages`:
 * a list with more fails. One GitLab counts past it fails on its first page.
 */
const paginateAll = <A>(
  url: string,
  token: string,
  item: Schema.Codec<A, unknown>,
  what: string,
): Effect.Effect<A[], GitLabApiError> =>
  Effect.map(
    paginate(url, token, item, what, { maxPages: FORGE_HTTP.maxPages, past: "fail" }),
    ({ items }) => items,
  )

// A namespace lists at most this many pages of projects (100 each), most
// recently active first; past that the browser searches on the server.
const MAX_PROJECT_PAGES = 5

/** A field GitLab sends as null when it is not set. */
const Nullable = <A>(schema: Schema.Codec<A, unknown>) => Schema.optional(Schema.NullOr(schema))

const Named = Schema.Struct({ name: Schema.String })

const User = Schema.Struct({
  username: Schema.String,
  name: Nullable(Schema.String),
  avatar_url: Nullable(Schema.String),
  email: Nullable(Schema.String),
})

const UserNamespace = Schema.Struct({ id: Schema.Number, username: Schema.String })

const MergeRequest = Schema.Struct({
  web_url: Schema.String,
  iid: Schema.Number,
  source_branch: Schema.String,
})

/** A merge request as GitLab lists one: its state, and the branch and project on each side. */
const ListedMergeRequest = Schema.Struct({
  web_url: Schema.String,
  iid: Schema.Number,
  state: Schema.String,
  source_branch: Schema.String,
  target_branch: Schema.String,
  source_project_id: Schema.Number,
  target_project_id: Schema.Number,
})

const Group = Schema.Struct({
  id: Schema.Number,
  full_path: Schema.String,
  marked_for_deletion_on: Nullable(Schema.String),
})

const RawProject = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  path_with_namespace: Schema.String,
  http_url_to_repo: Schema.String,
  default_branch: Nullable(Schema.String),
  visibility: Schema.optional(Schema.String),
})

const toProject = (p: typeof RawProject.Type): GitLabProject => ({
  id: p.id,
  name: p.name,
  pathWithNamespace: p.path_with_namespace,
  httpUrlToRepo: p.http_url_to_repo,
  defaultBranch: p.default_branch ?? undefined,
  visibility: p.visibility ?? "private",
})

/**
 * A project's `:id` in an API path: its full path, `owner/repo`, as one
 * segment. encodeURIComponent turns the slashes of a nested group path
 * (group/subgroup/project) into %2F, so the segment always holds one and
 * is never a dot segment.
 */
const projectIdOf = (owner: string, repo: string): string => encodeURIComponent(`${owner}/${repo}`)

/** A numeric id for a URL path segment; anything else fails the call. */
const numericId = (id: unknown, what: string): Effect.Effect<number, GitLabApiError> =>
  typeof id === "number" && Number.isSafeInteger(id) && id >= 0
    ? Effect.succeed(id)
    : Effect.fail(
        new GitLabApiError({ status: 400, message: `invalid GitLab ${what} id: ${String(id)}` }),
      )

const byPath = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" })

const validateUserToken = (
  token: string,
  baseUrl: string,
): Effect.Effect<TokenValidation, GitLabApiError> =>
  Effect.gen(function* () {
    // Bearer-first: Bearer accepts both glpat- PATs and glab's
    // unprefixed OAuth tokens (which PRIVATE-TOKEN rejects with 401), so the
    // common case is one round trip. Retry with PRIVATE-TOKEN only on 401 (old
    // self-hosted instances): a 403 means the token authenticated but lacks
    // the scope to read /user, which a scheme change (same token, same scopes)
    // can't fix.
    const { answer, scheme } = yield* gitlabSendAs(`${gitlabApiBase(baseUrl)}/user`, token)
    const data = yield* http
      .ok(answer)
      .pipe(Effect.flatMap((ok) => http.decode(User, ok, "a user")))
    // GET /user exposes no scopes; introspect them with the scheme that validated.
    const { scopes, expiresAt } = yield* fetchTokenInfo(token, scheme, baseUrl)
    return {
      user: {
        login: data.username,
        name: data.name ?? undefined,
        avatarUrl: data.avatar_url ?? undefined,
        email: data.email ?? undefined,
      },
      scopes,
      expiresAt,
    }
  })

/**
 * The client, sending an instance's requests to `originFor(instanceUrl)`:
 * the instance itself for the live layer, a local stand-in in a test. The
 * resolver is given the strictly parsed instance URL (see resolveBaseUrl),
 * gitlab.com when the caller names none, so one that doesn't parse still
 * fails before any request.
 */
export const makeGitLabHttpClient = (
  originFor: (instanceUrl: string) => string = (instanceUrl) => instanceUrl,
): GitLabClientShape => {
  const reach = (host?: string) => Effect.map(resolveBaseUrl(host), originFor)
  const apiBaseFor = (host?: string) => Effect.map(reach(host), gitlabApiBase)
  return {
    validateToken: (token, host) =>
      Effect.flatMap(reach(host), (origin) => validateUserToken(token, origin)),

    createPullRequest: (token, params, host) =>
      Effect.gen(function* () {
        const apiBase = yield* apiBaseFor(host)
        const projectId = projectIdOf(params.owner, params.repo)
        const body: Record<string, unknown> = {
          source_branch: params.headBranch,
          target_branch: params.baseBranch,
          title: params.title,
        }
        if (params.body) body.description = params.body
        // On create, `labels` is a comma-separated STRING (the response returns
        // them as an array). Set inline: no separate add-labels round-trip.
        if (params.labels && params.labels.length > 0) {
          body.labels = params.labels.join(",")
        }
        // `iid` is the project-scoped, user-facing number (!42); `id` is the
        // global DB id: never surface that one.
        const data = yield* gitlabJson(
          `${apiBase}/projects/${projectId}/merge_requests`,
          token,
          MergeRequest,
          "a merge request",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
        )
        return { url: data.web_url, number: data.iid, branch: data.source_branch }
      }),

    listLabels: (token, owner, repo, host) =>
      Effect.gen(function* () {
        const apiBase = yield* apiBaseFor(host)
        const projectId = projectIdOf(owner, repo)
        const { items, truncated } = yield* paginate(
          `${apiBase}/projects/${projectId}/labels?include_ancestor_groups=true`,
          token,
          Named,
          "labels",
          { maxPages: FORGE_HTTP.maxPages, past: "truncate" },
        )
        return { names: items.map((l) => l.name), truncated }
      }),

    listNamespaces: (token, host) =>
      Effect.gen(function* () {
        const apiBase = yield* apiBaseFor(host)
        // min_access_level=10 (Guest) keeps groups the user is a member of,
        // directly or through a parent group; all_available=false drops the
        // public groups they merely can see.
        const [user, groups] = yield* Effect.all(
          [
            gitlabJson(`${apiBase}/user`, token, UserNamespace, "a user"),
            paginateAll(
              `${apiBase}/groups?min_access_level=10&all_available=false`,
              token,
              Group,
              "groups",
            ),
          ],
          { concurrency: 2 },
        )
        return [
          { id: user.id, kind: "user" as const, fullPath: user.username },
          ...groups
            .filter((g) => !g.marked_for_deletion_on)
            .map((g) => ({ id: g.id, kind: "group" as const, fullPath: g.full_path }))
            .sort((a, b) => byPath(a.fullPath, b.fullPath)),
        ]
      }),

    listProjects: (token, namespace, search, host) =>
      Effect.gen(function* () {
        const apiBase = yield* apiBaseFor(host)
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
            ? `${apiBase}/groups/${yield* numericId(namespace.id, "group")}/projects`
            : `${apiBase}/users/${yield* numericId(namespace.id, "user")}/projects`
        const { items, truncated } = yield* paginate(
          `${base}?${params.toString()}`,
          token,
          RawProject,
          "projects",
          { maxPages: MAX_PROJECT_PAGES, past: "truncate" },
        )
        const projects = items
          .map(toProject)
          .sort((a, b) => byPath(a.pathWithNamespace, b.pathWithNamespace))
        return { projects, truncated }
      }),

    listRefs: (token, owner, repo, query, host) =>
      Effect.gen(function* () {
        const repoBase = `${yield* apiBaseFor(host)}/projects/${projectIdOf(owner, repo)}/repository`
        const [branches, tags] = yield* Effect.all(
          [
            paginateAll(`${repoBase}/branches`, token, Named, "branches"),
            paginateAll(`${repoBase}/tags`, token, Named, "tags"),
          ],
          { concurrency: 2 },
        )
        const refs: ForgeRef[] = [
          ...branches.map((b) => ({ ref: b.name, type: "branch" as const })),
          ...tags.map((t) => ({ ref: t.name, type: "tag" as const })),
        ]
        if (!query) return refs
        const q = query.toLowerCase()
        return refs.filter((r) => r.ref.toLowerCase().includes(q))
      }),
    findOpenPullRequest: (token, query, host) =>
      Effect.gen(function* () {
        const apiBase = yield* apiBaseFor(host)
        const projectId = projectIdOf(query.owner, query.repo)
        const search = new URLSearchParams({
          state: "opened",
          source_branch: query.headBranch,
          target_branch: query.baseBranch,
        })
        // A project's merge requests are those into it, a fork's among them.
        const requests = yield* paginateAll(
          `${apiBase}/projects/${projectId}/merge_requests?${search.toString()}`,
          token,
          ListedMergeRequest,
          "merge requests",
        )
        const open = requests.find(
          (request) =>
            request.state === "opened" &&
            request.source_branch === query.headBranch &&
            request.target_branch === query.baseBranch &&
            request.source_project_id === request.target_project_id,
        )
        // `iid` is the project's own number (!42), as createPullRequest's.
        return Option.map(Option.fromUndefinedOr(open), (request) => ({
          url: request.web_url,
          number: request.iid,
          branch: request.source_branch,
        }))
      }),
  }
}

export const GitLabHttpClientLive = Layer.succeed(GitLabClient, makeGitLabHttpClient())
