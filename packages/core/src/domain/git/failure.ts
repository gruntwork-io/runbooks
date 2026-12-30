import { withFullStop } from "../../cut-text.ts"
import type { GitError, SpawnError } from "../../errors/index.ts"

export type GitFailure =
  | { readonly kind: "stoppedByRunbooks" }
  | { readonly kind: "hostKeyNotTrusted" }
  | { readonly kind: "stalled"; readonly seconds: number | undefined }
  | { readonly kind: "unreachable" }
  | { readonly kind: "authenticationRefused"; readonly forbidden?: true }
  | { readonly kind: "repositoryNotFound" }
  | { readonly kind: "dubiousOwnership" }
  | { readonly kind: "branchExists" }
  | { readonly kind: "objectsMissing" }
  | { readonly kind: "other" }

interface GitSaid {
  readonly stderr: string
  readonly stoppedByRunbooks?: true | undefined
}

export const isNoOrigin = (error: GitError | SpawnError): boolean =>
  error._tag === "GitError" && error.exitCode === 2

export const isNoRepository = (error: GitError | SpawnError): boolean =>
  error._tag === "GitError" && error.noRepository === true

export const isNoCheckout = ({ stderr }: Pick<GitSaid, "stderr">): boolean =>
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository: |this operation must be run in a work tree|cannot use bare repository )/im.test(
    stderr,
  )

export const isUnreadableFolder = ({ stderr }: Pick<GitSaid, "stderr">): boolean =>
  /^fatal: Unable to read current working directory: /m.test(stderr)

export const lastLineOf = ({ stderr }: Pick<GitSaid, "stderr">): string =>
  stderr
    .split("\n")
    .filter((line) => line.trim() !== "")
    .at(-1) ?? ""

export const isRemoteLine = (line: string): boolean => line.startsWith("remote:")

const REASON_LINES = 5

export const reasonLinesOf = (said: Pick<GitSaid, "stderr">): ReadonlyArray<string> => {
  const lines = said.stderr.split("\n").map((line) => line.trim())
  if (!lines.some((line) => /^(?:remote|error|fatal):/.test(line))) return [lastLineOf(said)]
  return lines
    .filter(
      (line) => /^(?:remote|error|fatal|gpg):/.test(line) && !/^remote:\s*(?:$|--|——)/.test(line),
    )
    .slice(-REASON_LINES)
}

/** What git said, already quoted, as the end of a sentence. */
export const ended = (said: string): string => (said === "" ? "." : `: ${withFullStop(said)}`)

export const withFetchHint = (stderr: string): string => {
  const held = /^fatal: transport '([a-z]+)' not allowed$/im.exec(stderr)?.[1]
  return held === undefined
    ? stderr
    : `${stderr}\nRunbooks lets git fetch nothing over ${held} here: this is a partial clone, and its own git config could choose the server or a program for that. If you trust this checkout, run "git fetch --refetch --no-filter" in it, then try again.`
}

const curlReason = (line: string): string | undefined => {
  if (line.startsWith("fatal: unable to access '")) {
    const at = line.lastIndexOf("': ")
    return at < 0 ? undefined : line.slice(at + 3)
  }
  return /^error: rpc failed; (?:http \d+ )?curl \d+ (.*)$/.exec(line)?.[1]
}

type Reader = (line: string) => GitFailure | undefined

const shaped =
  (failure: GitFailure, ...shapes: ReadonlyArray<RegExp>): Reader =>
  (line) =>
    shapes.some((shape) => shape.test(line)) ? failure : undefined

const curl =
  (failure: GitFailure, reason: RegExp): Reader =>
  (line) => {
    const said = curlReason(line)
    return said !== undefined && reason.test(said) ? failure : undefined
  }

const READERS: ReadonlyArray<Reader> = [
  shaped({ kind: "dubiousOwnership" }, /^fatal: detected dubious ownership in repository at '/),
  shaped({ kind: "branchExists" }, /^fatal: a branch named '.*' already exists\.?$/),
  shaped({ kind: "hostKeyNotTrusted" }, /^host key verification failed\.$/),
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
    /^\S+: permission denied \([^\s)]+\)\.?$/,
  ),
  curl(
    { kind: "authenticationRefused", forbidden: true },
    /^the requested url returned error: 403$/,
  ),
  shaped(
    { kind: "repositoryNotFound" },
    /^fatal: repository '.*' (?:not found|does not exist)$/,
    /^fatal: '.*' does not appear to be a git repository$/,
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
