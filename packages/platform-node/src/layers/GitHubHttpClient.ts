import { Effect, Layer, Option, Predicate, Redacted, Result, Schema, SchemaIssue } from "effect"
import { DEVICE_CODE_SECONDS, GitHubClient } from "@runbooks/core/services/GitHubClient"
import type { GitHubClientShape, GitHubRepo } from "@runbooks/core/services/GitHubClient"
import type { ForgeRef, TokenValidation } from "@runbooks/core/services/ForgeClient"
import { GitHubApiError, OpenRequestExists } from "@runbooks/core/errors"
import {
  DEFAULT_GITHUB_HOST,
  githubEndpoints,
  tryNormalizeGitHubHost,
  type GitHubEndpoints,
} from "@runbooks/core/domain/git/github-host"
import { githubOwnerProblem, githubRepoProblem } from "@runbooks/core/domain/git/github-name"
import { FORGE_HTTP, type ForgeAnswer, makeForgeHttp } from "./forgeHttp.ts"

const http = makeForgeHttp("GitHub", (fields) => new GitHubApiError(fields))

const notGitHubName = (problem: string) =>
  Effect.fail(
    new GitHubApiError({
      status: 0,
      answer: "neverAsked",
      message: `${problem} Runbooks sent GitHub no request.`,
    }),
  )

const ownerSegment = (owner: string): Effect.Effect<string, GitHubApiError> => {
  const problem = githubOwnerProblem(owner)
  return problem === undefined ? Effect.succeed(encodeURIComponent(owner)) : notGitHubName(problem)
}

const repoPath = (owner: string, repo: string): Effect.Effect<string, GitHubApiError> => {
  const problem = githubRepoProblem(owner, repo)
  return problem === undefined
    ? Effect.succeed(`repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)
    : notGitHubName(problem)
}

const resolveHost = (host?: string): Effect.Effect<string, GitHubApiError> => {
  if (host === undefined) return Effect.succeed(DEFAULT_GITHUB_HOST)
  const normalized = tryNormalizeGitHubHost(host)
  return normalized
    ? Effect.succeed(normalized)
    : Effect.fail(
        new GitHubApiError({
          status: 0,
          answer: "neverAsked",
          message: `invalid GitHub host: ${JSON.stringify(host)}`,
        }),
      )
}

/** RFC 8628 §3.2: with no interval given, a client polls every 5 seconds. */
const DEFAULT_POLL_SECONDS = 5

const PollSeconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

const DeviceCodeAnswer = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  interval: Schema.optionalKey(PollSeconds),
  expires_in: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
})

const PollAnswer = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  interval: Schema.optionalKey(PollSeconds),
})

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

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
      return first === undefined
        ? "answer"
        : String(Predicate.hasProperty(first, "key") ? first.key : first)
    })
    return Effect.fail(
      new GitHubApiError({
        status: answer.status,
        message: `GitHub's device flow answered with a malformed ${[...new Set(fields)].join(", ")}`,
      }),
    )
  })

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

const paginate = <A>(
  baseUrl: string,
  token: string,
  item: Schema.Codec<A, unknown>,
  what: string,
  past: "truncate" | "fail",
): Effect.Effect<{ items: A[]; truncated: boolean }, GitHubApiError> =>
  http.list(what, item, (readPage, tooManyPages) =>
    Effect.gen(function* () {
      const sep = baseUrl.includes("?") ? "&" : "?"
      const results: A[] = []
      for (let number = 1; number <= FORGE_HTTP.maxPages; number++) {
        const url = `${baseUrl}${sep}per_page=${PER_PAGE}&page=${number}`
        const items = yield* githubSend(url, { token }).pipe(Effect.flatMap(readPage))
        results.push(...items)
        if (items.length < PER_PAGE) return { items: results, truncated: false }
      }
      return past === "fail" ? yield* tooManyPages : { items: results, truncated: true }
    }),
  )

const paginateAll = <A>(
  baseUrl: string,
  token: string,
  item: Schema.Codec<A, unknown>,
  what: string,
): Effect.Effect<A[], GitHubApiError> =>
  Effect.map(paginate(baseUrl, token, item, what, "fail"), ({ items }) => items)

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

const ListedPullRequest = Schema.Struct({
  html_url: Schema.String,
  number: Schema.Number,
  state: Schema.String,
  // GitHub sends null once the fork it came from is deleted.
  head: Schema.Struct({ ref: Schema.String, repo: Nullable(Schema.Struct({ id: Schema.Number })) }),
  base: Schema.Struct({ ref: Schema.String, repo: Schema.Struct({ id: Schema.Number }) }),
})

const PullRequestStatus = Schema.Struct({
  state: Schema.String,
  merged: Schema.optionalKey(Schema.Boolean),
})

const toRepo = (r: typeof RepoOfOwner.Type): GitHubRepo => ({
  id: r.id,
  ownerId: r.owner.id,
  name: r.name,
  fullName: r.full_name,
  private: r.private,
  defaultBranch: r.default_branch,
})

// A GitHub App installation token (ghs_) gets 403 from /user: it has no user context.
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

const postJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
})

export const makeGitHubHttpClient = (
  endpointsFor: (host: string) => GitHubEndpoints = githubEndpoints,
): GitHubClientShape => {
  const endpoints = (host?: string) => Effect.map(resolveHost(host), endpointsFor)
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
          expiresIn: data.expires_in ?? DEVICE_CODE_SECONDS,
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
          // /user/repos has every repo the caller reaches; /users/<owner>/repos only public ones.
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
        }).pipe(
          Effect.catchIf(
            (error) => error.status === 422 && /pull request already exists/i.test(error.message),
            (error) => Effect.fail(new OpenRequestExists({ refusal: error.message })),
          ),
        )
        const opened = { url: data.html_url, number: data.number, branch: data.head.ref }
        const labels = params.labels ?? []
        if (labels.length === 0) return opened
        // GitHub's pulls endpoint takes no labels: a pull request is labelled as its issue.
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

    pullRequestState: (token, request, host) =>
      Effect.gen(function* () {
        const API_BASE = yield* apiBaseFor(host)
        const path = yield* repoPath(request.owner, request.repo)
        const pull = yield* githubJson(
          `${API_BASE}/${path}/pulls/${request.number}`,
          PullRequestStatus,
          "a pull request",
          { token },
        )
        return pull.merged === true ? "merged" : pull.state === "open" ? "open" : "closed"
      }),
  }
}

export const GitHubHttpClientLive = Layer.succeed(GitHubClient, makeGitHubHttpClient())
