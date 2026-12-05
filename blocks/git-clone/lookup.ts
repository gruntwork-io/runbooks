/**
 * GitClone's lookup (`TaskBlock.lookup`): what its repository browsers ask,
 * which repositories the account its git credential names can see. The
 * forge is the provider the credential names, `github` or `gitlab`, and
 * its token goes only to the host the credential is for (`host`): a
 * token is found by provider, never by a remote's host name, since a
 * self-hosted instance has any host. The window never gets the token, and
 * the reply holds none.
 *
 * - Source: the forge and host, or that there is none to browse: the block
 *   names no git credential, or one for another provider.
 * - Owners, an owner's repositories, and a repository's refs, in the order
 *   GitLab's client gives (the personal namespace, then each group by path)
 *   and by name for GitHub's, each at most
 *   `MAX_LISTED` (the refs, that many branches and that many tags): the
 *   reply says when a list was cut (`truncated`), and a `search` narrows it
 *   again from the forge's whole list, as the forge's own search does for
 *   GitLab's projects.
 * - A forge's failure is its words, quoted with no token in them, and for
 *   a rate limit or a certificate what to do (`failureText`).
 */
import { Effect, Option, Redacted } from "effect"
import { defineLookup, type GitCredentialRef, LookupFailed } from "@runbooks/blocks-core/contract"
import type { GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { githubWebBase, tryNormalizeGitHubHost } from "@runbooks/core/domain/git/github-host"
import { tryNormalizeGitLabHost } from "@runbooks/core/domain/git/gitlab-host"
import {
  certificateFailureText,
  quoted,
  rateLimitText,
} from "@runbooks/core/domain/vcs/forge-failure"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import { SystemTrust } from "@runbooks/core/services/SystemTrust"
import {
  BrowseReply,
  BrowseRequest,
  type Forge,
  MAX_LISTED,
  type Owner,
  type Ref,
  type Repository,
} from "./browse.ts"

/**
 * What the lookup asks for. A block's services are those of every function it
 * declares, which `defineTask` takes from the widest, so the block types its
 * `run` as asking for these too.
 */
export type LookupServices = GitHubClient | GitLabClient

/** The account a lookup acts as: the forge its credential is for, and the host its token goes to. */
interface Account {
  readonly forge: Forge
  /** As the credential gave it, which a forge's client parses strictly. */
  readonly host: string
  /** The host as `host[:port]`, which the window shows and compares. */
  readonly shown: string
  readonly token: Redacted.Redacted<string>
}

const NAMES: Readonly<Record<Forge, string>> = { github: "GitHub", gitlab: "GitLab" }

/** The forge `credential` is for, by its provider, or undefined for a provider GitClone has no browser for. */
const accountOf = (
  credential: GitCredentialRef,
): Effect.Effect<Option.Option<Account>, LookupFailed> => {
  const { provider } = credential
  if (provider !== "github" && provider !== "gitlab") return Effect.succeedNone
  const shown =
    provider === "github"
      ? tryNormalizeGitHubHost(credential.host)
      : tryNormalizeGitLabHost(credential.host)
  return shown === undefined
    ? Effect.fail(
        new LookupFailed({
          message: `${credential.block}'s ${NAMES[provider]} host isn't one Runbooks can reach, so it lists nothing.`,
        }),
      )
    : Effect.succeed(
        Option.some({ forge: provider, host: credential.host, shown, token: credential.token }),
      )
}

/** `error`, a forge's failure, in words the person acts on, with no token in them. */
const failureText = (
  error: GitHubApiError | GitLabApiError,
  { forge, shown, token }: Account,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const secret = Redacted.value(token)
    const at = `${NAMES[forge]} at ${shown}`
    const limited = rateLimitText(error, at, "try again", { secret })
    if (limited !== undefined) return limited
    const trust = yield* Effect.serviceOption(SystemTrust)
    const certificate = certificateFailureText(error, at, "try again", trust, secret)
    if (certificate !== undefined) return certificate
    const said = quoted(error.message, secret)
    const scope =
      forge === "gitlab" && (error.status === 401 || error.status === 403)
        ? " Its browser reads GitLab's API, so the token needs the read_api scope."
        : ""
    return error.status === 0
      ? `${at} could not be reached: ${said}`
      : `${at} answered ${error.status}${said === "" ? "" : `: ${said}`}${scope}`
  })

/** `call` of a forge's client, its failure as the lookup's. */
const asked = <A>(
  call: Effect.Effect<A, GitHubApiError | GitLabApiError>,
  account: Account,
): Effect.Effect<A, LookupFailed> =>
  call.pipe(
    Effect.catch((error) =>
      Effect.flatMap(failureText(error, account), (message) =>
        Effect.fail(new LookupFailed({ message })),
      ),
    ),
  )

const byPath = (a: { readonly path: string }, b: { readonly path: string }): number =>
  a.path.localeCompare(b.path, undefined, { sensitivity: "base" })

/** `search`, trimmed, or undefined when it holds nothing to search for. */
const searchOf = (search: string | undefined): string | undefined => {
  const text = search?.trim()
  return text === undefined || text === "" ? undefined : text
}

/** The first `MAX_LISTED` of `items`, and whether there were more. */
const cut = <A>(
  items: ReadonlyArray<A>,
): { readonly items: Array<A>; readonly truncated: boolean } => ({
  items: items.slice(0, MAX_LISTED),
  truncated: items.length > MAX_LISTED,
})

/** `owner/repo` split at its last `/`: GitLab's owner is a group path of any depth. */
const splitPath = (path: string): Effect.Effect<readonly [string, string], LookupFailed> => {
  const at = path.lastIndexOf("/")
  return at <= 0 || at === path.length - 1
    ? Effect.fail(
        new LookupFailed({
          message: `${JSON.stringify(path)} isn't a repository's path: it is owner/repository.`,
        }),
      )
    : Effect.succeed([path.slice(0, at), path.slice(at + 1)] as const)
}

const owners = (account: Account, search: string | undefined) =>
  Effect.gen(function* () {
    const token = Redacted.value(account.token)
    const listed: ReadonlyArray<Owner> =
      account.forge === "github"
        ? (yield* asked((yield* GitHubClient).listOrgs(token, account.host), account))
            .map(({ id, login }): Owner => ({ id, kind: "organization", path: login }))
            .sort(byPath)
        : (yield* asked((yield* GitLabClient).listNamespaces(token, account.host), account)).map(
            ({ id, kind, fullPath }): Owner => ({ id, kind, path: fullPath }),
          )
    const wanted = search?.toLowerCase()
    const found = listed.filter(
      (owner) => wanted === undefined || owner.path.toLowerCase().includes(wanted),
    )
    const { items, truncated } = cut(found)
    return { _tag: "Owners" as const, owners: items, truncated }
  })

const repositories = (account: Account, owner: Owner, search: string | undefined) =>
  Effect.gen(function* () {
    const token = Redacted.value(account.token)
    if (account.forge === "github") {
      const listed = yield* asked(
        (yield* GitHubClient).listRepos(token, owner.path, search, account.host),
        account,
      )
      const { items, truncated } = cut(
        listed
          .map(({ id, fullName, private: hidden, defaultBranch }): Repository => ({
            id,
            path: fullName,
            url: `${githubWebBase(account.shown)}/${fullName}`,
            private: hidden,
            defaultBranch,
          }))
          .sort(byPath),
      )
      return { _tag: "Repositories" as const, repositories: items, truncated }
    }
    if (owner.kind === "organization")
      return yield* new LookupFailed({
        message:
          "GitLab has groups and users, not organizations: list a group's or a user's projects.",
      })
    const listed = yield* asked(
      (yield* GitLabClient).listProjects(
        token,
        { id: owner.id, kind: owner.kind },
        search,
        account.host,
      ),
      account,
    )
    const { items, truncated } = cut(
      listed.projects.map(
        ({ id, pathWithNamespace, httpUrlToRepo, visibility, defaultBranch }): Repository => ({
          id,
          path: pathWithNamespace,
          url: httpUrlToRepo,
          private: visibility !== "public",
          ...(defaultBranch === undefined ? {} : { defaultBranch }),
        }),
      ),
    )
    return {
      _tag: "Repositories" as const,
      repositories: items,
      truncated: truncated || listed.truncated,
    }
  })

const refs = (account: Account, path: string, search: string | undefined) =>
  Effect.gen(function* () {
    const token = Redacted.value(account.token)
    const [owner, repository] = yield* splitPath(path)
    const listed =
      account.forge === "github"
        ? yield* asked(
            (yield* GitHubClient).listRefs(token, owner, repository, search, account.host),
            account,
          )
        : yield* asked(
            (yield* GitLabClient).listRefs(token, owner, repository, search, account.host),
            account,
          )
    const branches = cut(listed.filter(({ type }) => type === "branch"))
    const tags = cut(listed.filter(({ type }) => type === "tag"))
    return {
      _tag: "Refs" as const,
      refs: [...branches.items, ...tags.items].map(({ ref, type }): Ref => ({ name: ref, type })),
      truncated: branches.truncated || tags.truncated,
    }
  })

export const browseLookup = defineLookup({
  does: "list the organizations, groups, repositories, branches and tags of the account its git credential is signed in as",
  request: BrowseRequest,
  reply: BrowseReply,
  answer: (_p: unknown, { gitCredential }, request) =>
    Effect.gen(function* () {
      const account = yield* Option.match(gitCredential, {
        onNone: () => Effect.succeedNone,
        onSome: accountOf,
      })
      if (request._tag === "Source")
        return Option.match(account, {
          onNone: () => ({ _tag: "NoForge" as const }),
          onSome: ({ forge, shown }) => ({ _tag: "Forge" as const, forge, host: shown }),
        })
      if (Option.isNone(account))
        return yield* new LookupFailed({
          message: Option.isNone(gitCredential)
            ? "This block names no git credential, so there is no account to list."
            : `${gitCredential.value.block} is signed in to ${gitCredential.value.provider}, which GitClone can't list.`,
        })
      switch (request._tag) {
        case "Owners":
          return yield* owners(account.value, searchOf(request.search))
        case "Repositories":
          return yield* repositories(account.value, request.owner, searchOf(request.search))
        case "Refs":
          return yield* refs(account.value, request.path, searchOf(request.search))
        default: {
          const unhandled: never = request
          return unhandled
        }
      }
    }),
})
