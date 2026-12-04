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
interface GitSaid {
  readonly stderr: string
  readonly stoppedByRunbooks?: true | undefined
}

/**
 * What curl said went wrong, from git's line that quotes it, or undefined
 * for another line: `fatal: unable to access '<url>': <reason>`, the reason
 * after the URL's last `': ` (curl's reasons hold none), or `error: RPC
 * failed; [HTTP <status> ]curl <code> <reason>`.
 */
const curlReason = (line: string): string | undefined => {
  if (line.startsWith("fatal: unable to access '")) {
    const at = line.lastIndexOf("': ")
    return at < 0 ? undefined : line.slice(at + 3)
  }
  return /^error: rpc failed; (?:http \d+ )?curl \d+ (.*)$/.exec(line)?.[1]
}

/** How one kind of failure reads a line (lowercase, its end trimmed): the failure, or undefined. */
type Reader = (line: string) => GitFailure | undefined

/** A reader that matches any of `shapes`, and reads as `failure`. */
const shaped =
  (failure: GitFailure, ...shapes: ReadonlyArray<RegExp>): Reader =>
  (line) =>
    shapes.some((shape) => shape.test(line)) ? failure : undefined

/** A reader of curl's reason (curlReason), for a line that quotes one. */
const curl =
  (failure: GitFailure, reason: RegExp): Reader =>
  (line) => {
    const said = curlReason(line)
    return said !== undefined && reason.test(said) ? failure : undefined
  }

/**
 * Each kind's readers, in the order gitFailureOf reads them. Each reads
 * only the lines git, curl, ssh or the remote print for that failure, by
 * their shape from the start of the line to its end, so text git quotes in
 * a line of its own (a folder, a URL, a branch) never reads as another
 * kind, as long as it holds no line break. git echoes one as is, so a path
 * or name that holds one can split git's line or add a line of its own,
 * which no reader can tell from git's: a known limit. A stderr with lines
 * of two kinds reads as the earlier here:
 *
 *  - A checkout another user owns, an existing branch and a git without
 *    `add --sparse` first: git stops at them, and their lines quote a
 *    folder or a name.
 *  - Then the host, in the order a connection fails: ssh's host key (it
 *    comes before git's own lines about access rights), a stall (the host
 *    was reached), an unreachable host, refused credentials, a repository
 *    not found (a host hides a private repository from a client it didn't
 *    accept), objects missing (a remote hanging up for any of these ends
 *    the pack early).
 *  - Last, git's line after any ssh failure, `Could not read from remote
 *    repository.`, as refused credentials when no line says more.
 */
const READERS: ReadonlyArray<Reader> = [
  shaped({ kind: "dubiousOwnership" }, /^fatal: detected dubious ownership in repository at '/),
  shaped({ kind: "branchExists" }, /^fatal: a branch named '.*' already exists\.?$/),
  shaped({ kind: "sparseUnsupported" }, /^error: unknown option [`']sparse'$/),
  shaped({ kind: "hostKeyNotTrusted" }, /^host key verification failed\.$/),
  // ssh's keepalives, then curl's low-speed bound (`http.lowSpeedTime`).
  shaped({ kind: "stalled", seconds: undefined }, /^timeout, server \S+ not responding\.$/),
  (line) => {
    const seconds = curlReason(line)?.match(
      /^operation too slow\. less than \d+ bytes\/sec transferred the last (\d+) seconds$/,
    )?.[1]
    return seconds === undefined ? undefined : { kind: "stalled", seconds: Number(seconds) }
  },
  curl(
    { kind: "unreachable" },
    /^(?:could not resolve (?:host|proxy): \S+|failed to connect to \S+ port \d+\b.*|connection timed out after \d+ milliseconds|resolving timed out after \d+ milliseconds)$/,
  ),
  shaped(
    { kind: "unreachable" },
    /^ssh: (?:connect to host \S+ port \d+|could not resolve hostname \S+): /,
    /^fatal: unable to look up \S+ \(port \d+\)/,
  ),
  shaped(
    { kind: "authenticationRefused" },
    /^fatal: authentication failed for '/,
    /^fatal: could not read (?:username|password) for '/,
    // ssh: `<user>@<host>: Permission denied (<methods>).`
    /^\S+: permission denied \([^\s)]+\)\.?$/,
    /^remote: invalid credentials$/,
  ),
  curl({ kind: "authenticationRefused" }, /^the requested url returned error: 40[13]$/),
  shaped(
    { kind: "repositoryNotFound" },
    /^fatal: repository '.*' (?:not found|does not exist)$/,
    /^fatal: '.*' does not appear to be a git repository$/,
    // GitHub's, over https (`remote:`) and over ssh.
    /^(?:remote|error): repository not found\.?$/,
  ),
  shaped(
    { kind: "objectsMissing" },
    /^fatal: early eof$/,
    /^fatal: (?:fetch-pack: invalid index-pack output|index-pack failed)$/,
    /^(?:fatal: git upload-pack: |remote: )aborting due to possible repository corruption on the remote side\.$/,
  ),
  shaped({ kind: "authenticationRefused" }, /^fatal: could not read from remote repository\.?$/),
]

/**
 * Why git failed, read from `said`. A Runbooks stop is that, whatever its
 * sentence says. Otherwise the first kind in READERS that one of git's lines
 * reads as, or `other`. Case doesn't matter.
 */
export const gitFailureOf = (said: GitSaid): GitFailure => {
  if (said.stoppedByRunbooks === true) return { kind: "stoppedByRunbooks" }
  const lines = said.stderr
    .toLowerCase()
    .split("\n")
    .map((line) => line.trimEnd())
  for (const read of READERS) {
    for (const line of lines) {
      const failure = read(line)
      if (failure !== undefined) return failure
    }
  }
  return { kind: "other" }
}
