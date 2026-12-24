import {
  GIT_PROVIDER_FACTS,
  type GitProvider,
  isGitProvider,
} from "@runbooks/core/domain/git/providers"
import { Effect, Option, Redacted } from "effect"
import { defineLookup, type GitCredentialRef, LookupFailed } from "@runbooks/blocks-core/contract"
import type { GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { githubWebBase } from "@runbooks/core/domain/git/github-host"
import { lookupFailureText } from "@runbooks/core/domain/vcs/forge-failure"
import { forgeClientFor } from "@runbooks/core/domain/vcs/forgeClient"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import { SystemTrust } from "@runbooks/core/services/SystemTrust"
import {
  BrowseReply,
  BrowseRequest,
  MAX_LISTED,
  type Owner,
  type Ref,
  type Repository,
} from "./browse.ts"

export type LookupServices = GitHubClient | GitLabClient

interface Account {
  readonly forge: GitProvider
  readonly host: string
  readonly shown: string
  readonly token: Redacted.Redacted<string>
}

const accountOf = (
  credential: GitCredentialRef,
): Effect.Effect<Option.Option<Account>, LookupFailed> => {
  const { provider } = credential
  if (!isGitProvider(provider)) return Effect.succeedNone
  const shown = GIT_PROVIDER_FACTS[provider].bareHost(credential.host)
  return shown === undefined
    ? Effect.fail(
        new LookupFailed({
          message: `${credential.block}'s ${GIT_PROVIDER_FACTS[provider].name} host isn't one Runbooks can reach, so it lists nothing.`,
        }),
      )
    : Effect.succeed(
        Option.some({ forge: provider, host: credential.host, shown, token: credential.token }),
      )
}

const SCOPE_HINTS: Readonly<Record<GitProvider, { readonly scopeHint?: string }>> = {
  github: {},
  gitlab: {
    scopeHint: " Its browser reads GitLab's API, so the token needs the read_api scope.",
  },
}

const failureText = (
  error: GitHubApiError | GitLabApiError,
  { forge, shown, token }: Account,
): Effect.Effect<string> =>
  Effect.map(Effect.serviceOption(SystemTrust), (trust) =>
    lookupFailureText(error, {
      at: `${GIT_PROVIDER_FACTS[forge].name} at ${shown}`,
      secret: Redacted.value(token),
      trust,
      ...SCOPE_HINTS[forge],
    }),
  )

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

const searchOf = (search: string | undefined): string | undefined => {
  const text = search?.trim()
  return text === undefined || text === "" ? undefined : text
}

const cut = <A>(
  items: ReadonlyArray<A>,
): { readonly items: Array<A>; readonly truncated: boolean } => ({
  items: items.slice(0, MAX_LISTED),
  truncated: items.length > MAX_LISTED,
})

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

const listOwners = (
  account: Account,
): Effect.Effect<ReadonlyArray<Owner>, LookupFailed, LookupServices> => {
  const token = Redacted.value(account.token)
  switch (account.forge) {
    case "github":
      return Effect.gen(function* () {
        const listed = yield* asked((yield* GitHubClient).listOrgs(token, account.host), account)
        return listed
          .map(({ id, login }): Owner => ({ id, kind: "organization", path: login }))
          .sort(byPath)
      })
    case "gitlab":
      return Effect.gen(function* () {
        const listed = yield* asked(
          (yield* GitLabClient).listNamespaces(token, account.host),
          account,
        )
        return listed.map(({ id, kind, fullPath }): Owner => ({ id, kind, path: fullPath }))
      })
  }
}

const owners = (account: Account, search: string | undefined) =>
  Effect.gen(function* () {
    const listed = yield* listOwners(account)
    const wanted = search?.toLowerCase()
    const found = listed.filter(
      (owner) => wanted === undefined || owner.path.toLowerCase().includes(wanted),
    )
    const { items, truncated } = cut(found)
    return { _tag: "Owners" as const, owners: items, truncated }
  })

const githubRepositories = (account: Account, owner: Owner, search: string | undefined) =>
  Effect.gen(function* () {
    const token = Redacted.value(account.token)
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
  })

const gitlabProjects = (account: Account, owner: Owner, search: string | undefined) =>
  Effect.gen(function* () {
    const token = Redacted.value(account.token)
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

const repositories = (account: Account, owner: Owner, search: string | undefined) => {
  switch (account.forge) {
    case "github":
      return githubRepositories(account, owner, search)
    case "gitlab":
      return gitlabProjects(account, owner, search)
    default: {
      const unhandled: never = account.forge
      return unhandled
    }
  }
}

const refs = (account: Account, path: string, search: string | undefined) =>
  Effect.gen(function* () {
    const token = Redacted.value(account.token)
    const [owner, repository] = yield* splitPath(path)
    const client = yield* forgeClientFor(account.forge)
    const listed = yield* asked(
      client.listRefs(token, owner, repository, search, account.host),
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
