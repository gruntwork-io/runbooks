import { Effect } from "effect"
import { GitClient, type RemoteAuth } from "./services/GitClient.ts"
import type { GitError, SpawnError } from "./errors/index.ts"
import { RemoteSourceError } from "./errors/index.ts"
import { isGitLabHost } from "./domain/git/gitlab-host.ts"
import { isGitHubHost } from "./domain/git/github-host.ts"
import {
  hasUnencodedPassword,
  hidesHost,
  parseGitRemoteUrl,
  UNENCODED_PASSWORD,
} from "./domain/git/remote-url.ts"
import type { ParsedRemoteSource } from "./types.ts"

const SCHEME_PREFIX = /^(git::|https?:\/\/|ssh:\/\/)/i

const SCP_LIKE = /^([A-Za-z0-9._~][A-Za-z0-9._~-]*)@([A-Za-z0-9][A-Za-z0-9.-]*):(.+)$/

const SHORTHAND = /^(github\.com|gitlab\.com)\/(.*)$/i

export function isRemoteSource(input: string): boolean {
  const trimmed = input.trim()
  return SCHEME_PREFIX.test(trimmed) || SCP_LIKE.test(trimmed) || SHORTHAND.test(trimmed)
}

const SPECIAL_SCHEME = /^(?:https?|ftp|wss?):/i
const SPECIAL_USERINFO = /^((?:https?|ftp|wss?):[/\\]*)[^/\\]*@/i

const URL_USERINFO = /^(([a-z][a-z0-9+.-]*):\/\/?)([^/]*)@/i

/** A slash in a password that isn't encoded ends the host early, and what follows its colon is no port. */
const BROKEN_USERINFO =
  /^([a-z][a-z0-9+.-]*:[/\\]*)([^:/\\?#@[\]]*):(?!\d*(?:[/\\?#]|$))[^/\\?#@]*[/\\?#][^]*@/i

/** `CORP\me:password@host`, whose host is CORP to the URL parser, so only the password goes. */
const DOMAIN_LOGIN = /^((?:https?|ftp|wss?):[/\\]*[^:/\\?#@]+\\[^:/\\?#@]*:)[^/\\?#]*@/i

const SCHEMELESS_USERINFO = /^(?:[^:/@]+:[^/]*@|[^:/@]+@(?![^/]*:))/

const TO_LAST_AT = /^([a-z]+:[/\\]+)[^]*@/i

const QUERY_PARAM = /([?&])([^?&#=]*)=([^&#]*)/g

export function redactSourceCredentials(source: string): string {
  const trimmed = source.replace(/[\t\n\r]/g, "").trim()
  const prefix = /^git::/i.test(trimmed) ? trimmed.slice(0, "git::".length) : ""
  const address = trimmed.slice(prefix.length)
  const redacted = SPECIAL_SCHEME.test(address)
    ? address.replace(SPECIAL_USERINFO, "$1")
    : address
        .replace(URL_USERINFO, (_match, lead: string, scheme: string, userinfo: string) =>
          scheme.toLowerCase() === "ssh" ? `${lead}${userinfo.split(":")[0]}@` : lead,
        )
        .replace(SCHEMELESS_USERINFO, "")
  const shown = redacted
    .replace(BROKEN_USERINFO, (_match, lead: string, user: string) =>
      /^ssh:/i.test(lead) ? `${lead}${user}@` : lead,
    )
    .replace(DOMAIN_LOGIN, "$1[REDACTED]@")
    .replace(QUERY_PARAM, (param, separator: string, name: string) =>
      isSecretParam(name) ? `${separator}${name}=[REDACTED]` : param,
    )
  return prefix + (hasUnencodedPassword(shown) ? shown.replace(TO_LAST_AT, "$1") : shown)
}

const SECRET_PARAM =
  /password|passwd|passphrase|pwd|secret|token|credential|signature|(?:api|access|private|ssh)key|^(?:key|pass|sig|auth|authorization)$/

function isSecretParam(name: string): boolean {
  try {
    const decoded = decodeURIComponent(name.replace(/\+/g, " "))
    return SECRET_PARAM.test(decoded.toLowerCase().replace(/[^a-z0-9]/g, ""))
  } catch {
    return false
  }
}

const GITHUB_BROWSER_PATH = /^\/([^/]+)\/([^/]+)\/(?:tree|blob)\/(.+)$/

const GITLAB_BROWSER_PATH = /^\/(.+?)\/-\/(?:tree|blob)\/(.+)$/

export interface ParseRemoteSourceOptions {
  readonly githubHosts?: readonly string[]
}

const UNSUPPORTED =
  "unsupported URL format: use a GitHub or GitLab link to a runbook directory or runbook.mdx, " +
  "or a source like github.com/org/repo//path/to/runbook?ref=main"

const UNCLEAR_HOST =
  "Runbooks can't tell which host git would connect to with this address: use the repository's https:// address, ending in .git"

class InvalidSource extends Error {}

const lowerCased = (host: string) => host.toLowerCase() as Lowercase<string>

export const sourceHasUnencodedPassword = (source: string): boolean =>
  hasUnencodedPassword(source.trim().replace(/^git::/i, ""))

export const parseRemoteSource = (
  raw: string,
  opts: ParseRemoteSourceOptions = {},
): Effect.Effect<ParsedRemoteSource, RemoteSourceError> =>
  Effect.try({
    try: () => parse(raw.trim(), opts),
    catch: (err) =>
      new RemoteSourceError({
        url: redactSourceCredentials(raw),
        message: err instanceof InvalidSource ? err.message : UNSUPPORTED,
      }),
  })

function parse(input: string, opts: ParseRemoteSourceOptions): ParsedRemoteSource {
  if (!input) throw new InvalidSource("empty URL")
  if (sourceHasUnencodedPassword(input)) throw new InvalidSource(UNENCODED_PASSWORD)

  if (/^git::/i.test(input)) return parseGitSource(input.slice("git::".length))
  if (/^ssh:\/\//i.test(input) || SCP_LIKE.test(input)) return parseGitSource(input)
  if (/^https?:\/\//i.test(input)) return parseHttpSource(input, opts)
  if (SHORTHAND.test(input)) return parseShorthand(input, opts)
  throw new InvalidSource(UNSUPPORTED)
}

function parseHttpSource(input: string, opts: ParseRemoteSourceOptions): ParsedRemoteSource {
  const url = parseUrl(input)
  const host = lowerCased(url.host)

  const github = url.pathname.match(GITHUB_BROWSER_PATH)
  if (github && !isGitLabHost(host)) {
    const [, owner, repo, refAndPath] = github
    return browserSource(host, decodePath(`${owner!}/${repo!}`), refAndPath!)
  }
  const gitlab = url.pathname.match(GITLAB_BROWSER_PATH)
  if (gitlab) {
    const [, ownerRepoPath, refAndPath] = gitlab
    return browserSource(host, decodePath(ownerRepoPath!), refAndPath!)
  }

  const { address, subdir, ref } = splitGoGetter(input)
  if (subdir !== undefined || /\.git\/?$/i.test(parseUrl(address).pathname)) {
    return parseGitSource(input)
  }

  const segments = decodePath(url.pathname).split("/").filter(Boolean)
  if (segments.length === 2 && isGitHubHost(host, opts.githubHosts)) {
    return repoSource(host, segments.join("/"), { ref })
  }
  if (segments.length >= 2 && isGitLabHost(host)) {
    return repoSource(host, gitLabProjectPath(segments), { ref })
  }
  throw new InvalidSource(UNSUPPORTED)
}

function gitLabProjectPath(segments: readonly string[]): string {
  if (segments.includes("-")) throw new InvalidSource(UNSUPPORTED)
  return segments.join("/")
}

function parseShorthand(input: string, opts: ParseRemoteSourceOptions): ParsedRemoteSource {
  const { address, subdir, ref } = splitGoGetter(input)
  if (subdir === undefined && ref === undefined) {
    const url = parseUrl(`https://${input}`)
    if (GITHUB_BROWSER_PATH.test(url.pathname) || GITLAB_BROWSER_PATH.test(url.pathname)) {
      return parseHttpSource(`https://${input}`, opts)
    }
  }

  const [hostPart, ...rest] = address.split("/")
  const host = lowerCased(hostPart!)
  const segments = rest.filter(Boolean)
  if (segments.length < 2) {
    throw new InvalidSource(
      `expected ${host}/<owner>/<repo>, got ${redactSourceCredentials(input)}`,
    )
  }
  if (host === "github.com") {
    const extra = segments.slice(2).join("/")
    const path = [extra, subdir].filter(Boolean).join("/")
    return repoSource(host, segments.slice(0, 2).join("/"), {
      ref,
      path: path || undefined,
    })
  }
  return repoSource(host, gitLabProjectPath(segments), { ref, path: subdir })
}

function parseGitSource(source: string): ParsedRemoteSource {
  const { address, subdir, ref } = splitGoGetter(source)

  const scp = address.match(SCP_LIKE)
  let host: Lowercase<string>
  let repoPath: string
  let cloneURL: string
  let user = ""
  if (scp) {
    host = lowerCased(scp[2]!)
    repoPath = scp[3]!
    cloneURL = address
  } else {
    const url = parseUrl(address)
    const protocol = url.protocol.toLowerCase()
    if (protocol !== "https:" && protocol !== "http:" && protocol !== "ssh:") {
      throw new InvalidSource(
        /^[a-z][a-z0-9+.-]*:\/\//i.test(address)
          ? `unsupported git transport "${url.protocol}" (use https, http or ssh)`
          : UNSUPPORTED,
      )
    }
    host = lowerCased(url.host)
    repoPath = url.pathname
    if (protocol === "ssh:" && url.username) user = `${url.username}@`
    cloneURL = `${protocol}//${user}${host}${url.pathname.replace(/\/+$/, "")}`
  }

  if (hidesHost(user, repoPath) || (!scp && parseGitRemoteUrl(cloneURL) === undefined))
    throw new InvalidSource(UNCLEAR_HOST)
  const { owner, repo } = splitOwnerRepo(decodePath(repoPath))
  if (!repo || !host) throw new InvalidSource(`no repository in ${redactSourceCredentials(source)}`)
  return { host, owner, repo, cloneURL, ref, path: normalizeRepoPath(subdir) }
}

function repoSource(
  host: Lowercase<string>,
  ownerRepoPath: string,
  extra: { ref?: string | undefined; path?: string | undefined } = {},
): ParsedRemoteSource {
  const { owner, repo } = splitOwnerRepo(ownerRepoPath)
  return {
    host,
    owner,
    repo,
    cloneURL: `https://${host}/${owner}/${repo}.git`,
    ref: extra.ref,
    path: normalizeRepoPath(extra.path),
  }
}

function browserSource(
  host: Lowercase<string>,
  ownerRepoPath: string,
  rawRefAndPath: string,
): ParsedRemoteSource {
  const source = repoSource(host, ownerRepoPath)
  const refAndPath = normalizeRepoPath(decodePath(rawRefAndPath))
  return refAndPath ? { ...source, refAndPath } : source
}

function splitGoGetter(raw: string): {
  address: string
  subdir?: string
  ref?: string | undefined
} {
  const hashStart = raw.indexOf("#")
  const source = hashStart === -1 ? raw : raw.slice(0, hashStart)
  const queryStart = source.indexOf("?")
  const beforeQuery = queryStart === -1 ? source : source.slice(0, queryStart)
  const query = new URLSearchParams(
    queryStart === -1 ? "" : source.slice(queryStart + 1).replace(/\+/g, "%2B"),
  )
  const ref = query.get("ref") || undefined

  const schemeEnd = beforeQuery.indexOf("://")
  const separator = beforeQuery.indexOf("//", schemeEnd === -1 ? 0 : schemeEnd + 3)
  if (separator === -1) return { address: beforeQuery, ref }
  return {
    address: beforeQuery.slice(0, separator),
    subdir: beforeQuery.slice(separator + 2).replaceAll("%40", "@"),
    ref,
  }
}

function splitOwnerRepo(ownerRepoPath: string): { owner: string; repo: string } {
  const segments = ownerRepoPath.split("/").filter(Boolean)
  const repo = (segments[segments.length - 1] ?? "").replace(/\.git$/i, "")
  const owner = segments.slice(0, -1).join("/")
  return { owner, repo }
}

function normalizeRepoPath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const segments = raw.split("/").filter((s) => s !== "" && s !== ".")
  for (const segment of segments) {
    if (segment === ".." || segment.includes("\\") || segment.includes("\0")) {
      throw new InvalidSource(`invalid path "${raw}": it must stay inside the repository`)
    }
  }
  return segments.length > 0 ? segments.join("/") : undefined
}

function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function parseUrl(raw: string): URL {
  try {
    return new URL(raw)
  } catch {
    throw new InvalidSource(UNSUPPORTED)
  }
}

export const resolveRef = (
  cloneURL: string,
  rawRefAndPath: string,
  auth?: RemoteAuth,
): Effect.Effect<{ ref: string; path: string | undefined }, GitError | SpawnError, GitClient> =>
  Effect.gen(function* () {
    const knownRefs = new Set(yield* (yield* GitClient).listRemoteRefs(cloneURL, auth))

    const segments = rawRefAndPath.split("/")
    for (let i = segments.length; i >= 1; i--) {
      const candidateRef = segments.slice(0, i).join("/")
      if (knownRefs.has(candidateRef)) {
        const remainingPath = segments.slice(i).join("/") || undefined
        return { ref: candidateRef, path: remainingPath }
      }
    }

    const ref = segments[0]!
    const path = segments.slice(1).join("/") || undefined
    return { ref, path }
  })
