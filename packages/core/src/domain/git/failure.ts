/**
 * Why a git failed, read once from what it said on standard error
 * (`gitFailureOf`). Every caller that tells a person why git failed reads
 * this, and words it in its own terms: a remote runbook's clone, GitClone,
 * GitPullRequest, GitClient itself.
 */

/**
 * Why a git failed. A closed set: each caller words each kind, or says
 * which it words as another.
 *
 * - `stoppedByRunbooks`: git didn't fail; Runbooks stopped it, or stopped
 *   reading it, at a limit of its own (`GitError.stoppedByRunbooks`).
 * - `hostKeyNotTrusted`: ssh refused the host, whose key isn't in
 *   known_hosts.
 * - `stalled`: the remote stopped sending: git's http stall bound
 *   (`seconds`, its window) or ssh's keepalives (`seconds` undefined).
 * - `unreachable`: the host's name didn't resolve, or a connection to it
 *   failed.
 * - `authenticationRefused`: the host refused the credentials sent, or git
 *   needed some and could not ask for them.
 * - `repositoryNotFound`: the host has no such repository, or none this
 *   client may see: a private repository is a 404 to a stranger.
 * - `dubiousOwnership`: the repository belongs to another user, and git
 *   won't open it (`safe.directory`).
 * - `branchExists`: a branch git was asked to make is there.
 * - `objectsMissing`: git could not index or read the objects a fetch
 *   brought, as when its source lacks one.
 * - `sparseUnsupported`: a git older than 2.34, which has no
 *   `add --sparse`.
 * - `other`: none of these.
 */
export type GitFailure =
  | { readonly kind: "stoppedByRunbooks" }
  | { readonly kind: "hostKeyNotTrusted" }
  | { readonly kind: "stalled"; readonly seconds: number | undefined }
  | { readonly kind: "unreachable" }
  | { readonly kind: "authenticationRefused" }
  | { readonly kind: "repositoryNotFound" }
  | { readonly kind: "dubiousOwnership" }
  | { readonly kind: "branchExists" }
  | { readonly kind: "objectsMissing" }
  | { readonly kind: "sparseUnsupported" }
  | { readonly kind: "other" }

/** What gitFailureOf reads of a failed git: a `GitError` gives all of it. */
export interface GitSaid {
  readonly stderr: string
  readonly stoppedByRunbooks?: true | undefined
}

/**
 * git's http stall bound (`http.lowSpeedTime`, "transferred the last 30
 * seconds") or ssh's keepalives giving up ("Timeout, server <host> not
 * responding").
 */
const STALLED = /transferred the last (\d+) seconds|timeout, server \S+ not responding/

/** curl's and ssh's words for a host that can't be reached. */
const UNREACHABLE = [
  "could not resolve host",
  "connection refused",
  "connection timed out",
  "connect to host",
  "couldn't connect to server",
  "network is unreachable",
]

/**
 * An HTTP 401 or 403 as git reports it: "The requested URL returned error:
 * 403", "error: RPC failed; HTTP 401 curl 22 ...". A bare "401" or "403"
 * also matches the `--progress` counters ("Receiving objects: 89%
 * (403/452)"), a clone's path and a repository's name.
 */
const HTTP_AUTH_STATUS = /(?:returned error:\s*|\bhttp\s+)40[13]\b/

/**
 * git's and its hosts' words for credentials refused or missing. "permission
 * denied" counts only in ssh's `Permission denied (<methods>)` form: a file
 * system's ends in `: Permission denied`. "fatal: could not read" is git's
 * line after any transport failure ("Could not read from remote
 * repository."), and reads as this once no line before says more.
 */
const AUTHENTICATION_REFUSED = [
  "authentication failed",
  "could not read username",
  "could not read password",
  "invalid credentials",
  "bad credentials",
  "permission denied (",
  "terminal prompts disabled",
]

/** A host's words for a repository it doesn't have or show: GitHub's, and curl's 404. */
const REPOSITORY_NOT_FOUND = ["repository not found", "http 404"]

/** git refusing a repository another user owns. */
const DUBIOUS_OWNERSHIP = /dubious ownership/

/** git's refusal to make a branch that is there (`checkout -b`, `branch`). */
const BRANCH_EXISTS = /a branch named .* already exists/

/** git failing as it indexes or reads a pack's objects. */
const OBJECTS_MISSING = /index-pack|early eof|repository corruption/

/** A git without `add --sparse`. */
const SPARSE_UNSUPPORTED = /unknown option [`']sparse'/

/**
 * Why git failed, read from `said`. A Runbooks stop is that, whatever its
 * sentence says. Otherwise the first that matches, in this order, so a line
 * git adds after the cause doesn't hide it: the host key (ssh's line comes
 * before git's own about access rights), a stall and an unreachable host
 * (git adds "Could not read from remote repository." after any ssh
 * failure), refused credentials, a repository not found, then the rest.
 * Case doesn't matter.
 */
export const gitFailureOf = (said: GitSaid): GitFailure => {
  if (said.stoppedByRunbooks === true) return { kind: "stoppedByRunbooks" }
  const lower = said.stderr.toLowerCase()
  if (lower.includes("host key verification failed")) return { kind: "hostKeyNotTrusted" }
  const stalled = STALLED.exec(lower)
  if (stalled !== null)
    return { kind: "stalled", seconds: stalled[1] === undefined ? undefined : Number(stalled[1]) }
  if (UNREACHABLE.some((words) => lower.includes(words))) return { kind: "unreachable" }
  if (AUTHENTICATION_REFUSED.some((words) => lower.includes(words)) || HTTP_AUTH_STATUS.test(lower))
    return { kind: "authenticationRefused" }
  if (REPOSITORY_NOT_FOUND.some((words) => lower.includes(words)))
    return { kind: "repositoryNotFound" }
  if (lower.includes("fatal: could not read")) return { kind: "authenticationRefused" }
  if (DUBIOUS_OWNERSHIP.test(lower)) return { kind: "dubiousOwnership" }
  if (BRANCH_EXISTS.test(lower)) return { kind: "branchExists" }
  if (OBJECTS_MISSING.test(lower)) return { kind: "objectsMissing" }
  if (SPARSE_UNSUPPORTED.test(lower)) return { kind: "sparseUnsupported" }
  return { kind: "other" }
}
