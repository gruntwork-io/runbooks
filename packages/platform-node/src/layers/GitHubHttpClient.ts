/**
 * Live implementation of the GitHubClient service: GitHub's REST API, each
 * request through `forgeHttp` (cancelled with its call, bounded in time and
 * size, its answer decoded by a schema).
 */
import { Effect, Layer, Option, Redacted, Result, Schema, SchemaIssue } from "effect"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import type { GitHubClientShape, GitHubRepo } from "@runbooks/core/services/GitHubClient"
import type { ForgeRef, TokenValidation } from "@runbooks/core/services/ForgeClient"
import { GitHubApiError } from "@runbooks/core/errors"
import {
  DEFAULT_GITHUB_HOST,
  githubEndpoints,
  tryNormalizeGitHubHost,
  type GitHubEndpoints,
} from "@runbooks/core/domain/git/github-host"
import { githubOwnerProblem, githubRepoProblem } from "@runbooks/core/domain/git/github-name"
import { FORGE_HTTP, type ForgeAnswer, makeForgeHttp } from "./forgeHttp.ts"

const http = makeForgeHttp("GitHub", (fields) => new GitHubApiError(fields))

/**
 * A name GitHub never gives, refused before any request is made: status 400,
 * a caller's error, as resolveHost's.
 */
const notGitHubName = (problem: string) =>
  Effect.fail(
    new GitHubApiError({ status: 400, message: `${problem} Runbooks sent GitHub no request.` }),
  )

/**
 * `owner`, as one segment of an API path. Refused when it is no GitHub
 * owner: a raw `..`, `/`, `?` or `#` would take the request, token and all,
 * off the owner's path.
 */
const ownerSegment = (owner: string): Effect.Effect<string, GitHubApiError> => {
  const problem = githubOwnerProblem(owner)
  return problem === undefined ? Effect.succeed(encodeURIComponent(owner)) : notGitHubName(problem)
}

/**
 * `repos/{owner}/{repo}`, the API path of a repository. Refused when the two
 * name no GitHub repository: `repos/../../user/keys/pulls` is `/user/keys/pulls`.
 */
const repoPath = (owner: string, repo: string): Effect.Effect<string, GitHubApiError> => {
  const problem = githubRepoProblem(owner, repo)
  return problem === undefined
    ? Effect.succeed(`repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)
    : notGitHubName(problem)
}

/**
 * Resolve the caller's `host` (default github.com) with the STRICT parse: an
 * unparseable host fails instead of falling back to github.com, so a token
 * meant for an enterprise host can never be sent to github.com (status 400:
 * a caller error, not a transport failure).
 */
const resolveHost = (host?: string): Effect.Effect<string, GitHubApiError> => {
  if (host === undefined) return Effect.succeed(DEFAULT_GITHUB_HOST)
  const normalized = tryNormalizeGitHubHost(host)
  return normalized
    ? Effect.succeed(normalized)
    : Effect.fail(
        new GitHubApiError({
          status: 400,
          message: `invalid GitHub host: ${JSON.stringify(host)}`,
        }),
      )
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
 * A device flow answer as `schema` reads it. A body that is no JSON fails as
 * any other answer does; JSON that `schema` refuses is a GitHubApiError at
 * the answer's HTTP status naming each field it refused. It quotes none of
 * their values: the answer is the host's.
 */
const deviceFlowAnswer = <A>(
  schema: Schema.Decoder<A>,
  answer: ForgeAnswer,
  what: string,
): Effect.Effect<A, GitHubApiError> =>
  Effect.flatMap(http.decode(Schema.Unknown, answer, what), (data) => {
    const decoded = Schema.decodeUnknownResult(schema)(data, { errors: "all" })
    if (Result.isSuccess(decoded)) return Effect.succeed(decoded.success)
    const fields = formatIssue(decoded.failure.issue).issues.map(({ path = [] }) => {
      const [first] = path
      return first === undefined ? "answer" : String(typeof first === "object" ? first.key : first)
    })
    return Effect.fail(
      new GitHubApiError({
        status: answer.status,
        message: `GitHub's device flow answered with a malformed ${[...new Set(fields)].join(", ")}`,
      }),
    )
  })

/** A request that takes JSON, with the token as Bearer when there is one. */
const githubSend = (
  url: string,
  options: RequestInit & { readonly token?: string } = {},
): Effect.Effect<ForgeAnswer, GitHubApiError> => {
  const { token, ...init } = options
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(init.headers as Record<string, string> | undefined),
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return http.send(url, { ...init, headers })
}

/** A request whose 2xx answer `schema` reads; `what` names the answer. */
const githubJson = <A>(
  url: string,
  schema: Schema.Codec<A, unknown>,
  what: string,
  options: RequestInit & { readonly token?: string } = {},
): Effect.Effect<A, GitHubApiError> =>
  githubSend(url, options).pipe(
    Effect.flatMap(http.ok),
    Effect.flatMap((answer) => http.decode(schema, answer, what)),
  )

const PER_PAGE = 100

/**
 * The pages of a list of `what`, up to `FORGE_HTTP.maxPages` and
 * `FORGE_HTTP.maxListBytes`, read within `FORGE_HTTP.listMillis` (a list
 * with more, or slower, fails, in either mode). A list with more pages is
 * `truncated`, or with `past: "fail"` fails once the last page is full.
 */
const paginate = <A>(
  baseUrl: string,
  token: string,
  item: Schema.Codec<A, unknown>,
  what: string,
  past: "truncate" | "fail",
): Effect.Effect<{ items: A[]; truncated: boolean }, GitHubApiError> =>
  http.list(what, item, (readPage) =>
    Effect.gen(function* () {
      const sep = baseUrl.includes("?") ? "&" : "?"
      const results: A[] = []
      for (let number = 1; number <= FORGE_HTTP.maxPages; number++) {
        const url = `${baseUrl}${sep}per_page=${PER_PAGE}&page=${number}`
        const items = yield* githubSend(url, { token }).pipe(Effect.flatMap(readPage))
        results.push(...items)
        if (items.length < PER_PAGE) return { items: results, truncated: false }
      }
      return past === "fail" ? yield* http.tooManyPages(what) : { items: results, truncated: true }
    }),
  )

/**
 * Every page of a list of `what`, up to `FORGE_HTTP.maxPages` and
 * `FORGE_HTTP.maxListBytes`, read within `FORGE_HTTP.listMillis`: a list
 * with more, or slower, fails.
 */
const paginateAll = <A>(
  baseUrl: string,
  token: string,
  item: Schema.Codec<A, unknown>,
  what: string,
): Effect.Effect<A[], GitHubApiError> =>
  Effect.map(paginate(baseUrl, token, item, what, "fail"), ({ items }) => items)

/** A field GitHub sends as null when it is not set. */
const Nullable = <A>(schema: Schema.Codec<A, unknown>) => Schema.optional(Schema.NullOr(schema))

const Named = Schema.Struct({ name: Schema.String })

const InstallationRepositories = Schema.Struct({
  repositories: Schema.Array(
    Schema.Struct({ owner: Nullable(Schema.Struct({ login: Nullable(Schema.String) })) }),
  ),
})

const User = Schema.Struct({
  login: Schema.String,
  name: Nullable(Schema.String),
  avatar_url: Nullable(Schema.String),
  email: Nullable(Schema.String),
})

const Org = Schema.Struct({
  id: Schema.Number,
  login: Schema.String,
  description: Nullable(Schema.String),
})

/**
 * A GitHub numeric database ID. A host that sends one that is negative,
 * fractional or past the safe integers (`1e+300`) is not one GitHub's:
 * the answer is unreadable, and a block that gives it as an output gives none.
 */
const DatabaseId = Schema.Natural

const Repo = Schema.Struct({
  id: DatabaseId,
  name: Schema.String,
  full_name: Schema.String,
  private: Schema.Boolean,
  default_branch: Schema.String,
  owner: Schema.Struct({ id: DatabaseId, login: Schema.String }),
})

const RepoOfOwner = Schema.Struct({
  ...Repo.fields,
  owner: Schema.Struct({ id: DatabaseId }),
})

const PullRequest = Schema.Struct({
  html_url: Schema.String,
  number: Schema.Number,
  head: Schema.Struct({ ref: Schema.String }),
})

/** A pull request as GitHub lists one: its state, and its head and base, each with its repository. */
const ListedPullRequest = Schema.Struct({
  html_url: Schema.String,
  number: Schema.Number,
  state: Schema.String,
  // Null once the fork it came from is deleted.
  head: Schema.Struct({ ref: Schema.String, repo: Nullable(Schema.Struct({ id: Schema.Number })) }),
  base: Schema.Struct({ ref: Schema.String, repo: Schema.Struct({ id: Schema.Number }) }),
})

const toRepo = (r: typeof RepoOfOwner.Type): GitHubRepo => ({
  id: r.id,
  ownerId: r.owner.id,
  name: r.name,
  fullName: r.full_name,
  private: r.private,
  defaultBranch: r.default_branch,
})

// GitHub App installation tokens (ghs_) can't call /user: GitHub returns
// 403 "Resource not accessible by integration" because the token has no user
// context. Probe /installation/repositories instead and synthesize an
// identity from the installation owner.
const validateInstallationToken = (
  token: string,
  apiBase: string,
): Effect.Effect<TokenValidation, GitHubApiError> =>
  Effect.gen(function* () {
    const answer = yield* githubSend(`${apiBase}/installation/repositories?per_page=1`, {
      token,
    }).pipe(Effect.flatMap(http.ok))
    const data = yield* http.decode(InstallationRepositories, answer, "an installation")
    const ownerLogin = data.repositories[0]?.owner?.login
    return {
      user: {
        login: ownerLogin ? `${ownerLogin}[bot]` : "github-app[bot]",
        name: "GitHub App Installation",
      },
      expiresAt: tokenExpiration(answer.headers),
    }
  })

/**
 * When the request's token expires, from the
 * GitHub-Authentication-Token-Expiration header ("2026-11-30 21:04:01 UTC",
 * or with a "+0000" style offset), as an ISO timestamp. Undefined when the
 * header is missing or unreadable.
 */
function tokenExpiration(headers: Headers): string | undefined {
  const header = headers.get("github-authentication-token-expiration")
  const match = header?.trim().match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/)
  if (!match) return undefined
  const [, date, time, zone] = match
  const offset = zone === "UTC" ? "Z" : `${zone!.slice(0, 3)}:${zone!.slice(3)}`
  const at = new Date(`${date}T${time}${offset}`)
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString()
}

const validateUserToken = (
  token: string,
  apiBase: string,
): Effect.Effect<TokenValidation, GitHubApiError> =>
  Effect.gen(function* () {
    const answer = yield* githubSend(`${apiBase}/user`, { token }).pipe(Effect.flatMap(http.ok))
    const data = yield* http.decode(User, answer, "a user")
    const scopeHeader = answer.headers.get("x-oauth-scopes")
    const scopes = scopeHeader
      ? scopeHeader
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined
    return {
      user: {
        login: data.login,
        name: data.name ?? undefined,
        avatarUrl: data.avatar_url ?? undefined,
        email: data.email ?? undefined,
      },
      scopes,
      expiresAt: tokenExpiration(answer.headers),
    }
  })

/** A POST of `body` as JSON. */
const postJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
})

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
  const endpoints = (host?: string) => Effect.map(resolveHost(host), endpointsFor)
  /** The REST API base for the caller's `host`. */
  const apiBaseFor = (host?: string) => Effect.map(endpoints(host), ({ api }) => api)
  return {
    validateToken: (token, host) =>
      Effect.flatMap(apiBaseFor(host), (apiBase) =>
        token.startsWith("ghs_")
          ? validateInstallationToken(token, apiBase)
          : validateUserToken(token, apiBase),
      ),

    startOAuthDeviceFlow: (clientId, scopes, host) =>
      Effect.gen(function* () {
        const url = `${(yield* endpoints(host)).web}/login/device/code`
        const answer = yield* githubSend(
          url,
          postJson({ client_id: clientId, scope: scopes.join(" ") }),
        ).pipe(Effect.flatMap(http.ok))
        const data = yield* deviceFlowAnswer(DeviceCodeAnswer, answer, "a device code")
        return {
          deviceCode: data.device_code,
          userCode: data.user_code,
          verificationUri: data.verification_uri,
          interval: data.interval ?? DEFAULT_POLL_SECONDS,
          expiresIn: data.expires_in ?? DEFAULT_CODE_SECONDS,
        }
      }),

    pollOAuthToken: (clientId, deviceCode, host) =>
      Effect.gen(function* () {
        const url = `${(yield* endpoints(host)).web}/login/oauth/access_token`
        const answer = yield* githubSend(url, {
          ...postJson({
            client_id: clientId,
            device_code: deviceCode,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          }),
        }).pipe(Effect.flatMap(http.ok))
        const data = yield* deviceFlowAnswer(PollAnswer, answer, "a token")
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
            return yield* new GitHubApiError({
              status: answer.status,
              message: "GitHub answered the device flow with neither a token nor an error",
            })
          default:
            return yield* new GitHubApiError({ status: 400, message: data.error })
        }
      }),

    listOrgs: (token, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        const orgs = yield* paginateAll(`${API_BASE}/user/orgs`, token, Org, "organizations")
        return orgs.map((o) => ({ id: o.id, login: o.login, name: o.description ?? undefined }))
      }),

    listRepos: (token, owner, query, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        // Determine if owner is an org or user. Only a 404 means "not an
        // org"; any other failure is reported rather than listing some other
        // owner's repos under this one.
        const ownerPath = yield* ownerSegment(owner)
        const probe = yield* githubSend(`${API_BASE}/orgs/${ownerPath}`, { token })
        let repos: ReadonlyArray<typeof RepoOfOwner.Type>
        if (probe.ok) {
          repos = yield* paginateAll(
            `${API_BASE}/orgs/${ownerPath}/repos`,
            token,
            RepoOfOwner,
            "repositories",
          )
        } else if (probe.status === 404) {
          // A user account. /user/repos covers the caller's own private repos
          // plus every repo they can reach elsewhere, so keep only the ones
          // this owner owns. For another user those are just the repos shared
          // with the caller, so add the owner's public repos, each repo once.
          const o = owner.toLowerCase()
          const [reachable, pub] = yield* Effect.all(
            [
              paginateAll(`${API_BASE}/user/repos`, token, Repo, "repositories"),
              paginateAll(`${API_BASE}/users/${ownerPath}/repos`, token, Repo, "repositories"),
            ],
            { concurrency: 2 },
          )
          const owned = reachable.filter((r) => r.owner.login.toLowerCase() === o)
          const ownedIds = new Set(owned.map((r) => r.id))
          repos = [...owned, ...pub.filter((r) => !ownedIds.has(r.id))]
        } else {
          yield* http.ok(probe)
          repos = []
        }

        let filtered = repos
        if (query) {
          const q = query.toLowerCase()
          filtered = repos.filter((r) => r.name.toLowerCase().includes(q))
        }
        return filtered.map(toRepo)
      }),

    getRepo: (token, owner, repo, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        const path = yield* repoPath(owner, repo)
        return toRepo(
          yield* githubJson(`${API_BASE}/${path}`, RepoOfOwner, "a repository", { token }),
        )
      }),

    listRefs: (token, owner, repo, query, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        const path = yield* repoPath(owner, repo)
        const [branches, tags] = yield* Effect.all(
          [
            paginateAll(`${API_BASE}/${path}/branches`, token, Named, "branches"),
            paginateAll(`${API_BASE}/${path}/tags`, token, Named, "tags"),
          ],
          { concurrency: 2 },
        )

        const refs: ForgeRef[] = [
          ...branches.map((b) => ({ ref: b.name, type: "branch" as const })),
          ...tags.map((t) => ({ ref: t.name, type: "tag" as const })),
        ]

        if (query) {
          const q = query.toLowerCase()
          return refs.filter((r) => r.ref.toLowerCase().includes(q))
        }
        return refs
      }),

    listLabels: (token, owner, repo, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        const path = yield* repoPath(owner, repo)
        const { items, truncated } = yield* paginate(
          `${API_BASE}/${path}/labels`,
          token,
          Named,
          "labels",
          "truncate",
        )
        return { names: items.map((l) => l.name), truncated }
      }),

    createPullRequest: (token, params, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        const path = yield* repoPath(params.owner, params.repo)
        const data = yield* githubJson(`${API_BASE}/${path}/pulls`, PullRequest, "a pull request", {
          token,
          ...postJson({
            title: params.title,
            body: params.body,
            base: params.baseBranch,
            head: params.headBranch,
          }),
        })
        const opened = { url: data.html_url, number: data.number, branch: data.head.ref }
        const labels = params.labels ?? []
        if (labels.length === 0) return opened
        // GitHub's pulls endpoint takes no labels: a pull request is labelled
        // as its issue. It is open by now, so a refusal is part of the answer.
        return yield* githubSend(`${API_BASE}/${path}/issues/${data.number}/labels`, {
          token,
          ...postJson({ labels }),
        }).pipe(
          Effect.flatMap(http.ok),
          Effect.as(opened),
          Effect.catch((refused) =>
            Effect.succeed({
              ...opened,
              labelsRefused: refused.message || `status ${refused.status}`,
            }),
          ),
        )
      }),
    findOpenPullRequest: (token, query, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        const path = yield* repoPath(query.owner, query.repo)
        const search = new URLSearchParams({
          head: `${query.owner}:${query.headBranch}`,
          base: query.baseBranch,
          state: "open",
        })
        const pulls = yield* paginateAll(
          `${API_BASE}/${path}/pulls?${search.toString()}`,
          token,
          ListedPullRequest,
          "pull requests",
        )
        // The head's repository by id, as the base's: a fork in the same
        // owner has the owner's name and the branch's, and another id.
        const open = pulls.find(
          (pull) =>
            pull.state === "open" &&
            pull.head.ref === query.headBranch &&
            pull.base.ref === query.baseBranch &&
            pull.head.repo?.id === pull.base.repo.id,
        )
        return Option.map(Option.fromUndefinedOr(open), (pull) => ({
          url: pull.html_url,
          number: pull.number,
          branch: pull.head.ref,
        }))
      }),
  }
}

export const GitHubHttpClientLive = Layer.succeed(GitHubClient, makeGitHubHttpClient())
