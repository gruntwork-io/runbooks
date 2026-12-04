import { describe, expect, it } from "bun:test"
import { type GitFailure, gitFailureOf } from "./failure.ts"

/** ssh's and git's lines after a failure over ssh. */
const ACCESS_RIGHTS = [
  "fatal: Could not read from remote repository.",
  "",
  "Please make sure you have the correct access rights",
  "and the repository exists.",
]

/**
 * What git said, with where it came from, and the failure it reads as. "git
 * 2.54" rows are git 2.54.0 with OpenSSH on macOS, run by hand with
 * GIT_TERMINAL_PROMPT=0 and no config; "golang" rows are the Go CLI's
 * isAuthError table (beta-v0.9.0 cmd/remote_open_test.go TestIsAuthError).
 */
const SAID: ReadonlyArray<readonly [source: string, stderr: string, kind: GitFailure["kind"]]> = [
  [
    "git 2.54, ls-remote git@github.com:o/r.git with an empty known_hosts",
    [
      "No ED25519 host key is known for github.com and you have requested strict checking.",
      "Host key verification failed.",
      ...ACCESS_RIGHTS,
    ].join("\n"),
    "hostKeyNotTrusted",
  ],
  [
    "git 2.54, ls-remote of an unknown host",
    "fatal: unable to access 'https://runbooks-probe.invalid/o/r/': Could not resolve host: runbooks-probe.invalid",
    "unreachable",
  ],
  [
    "git 2.54, ls-remote http://127.0.0.1:1/o/r",
    "fatal: unable to access 'http://127.0.0.1:1/o/r/': Failed to connect to 127.0.0.1 port 1 after 0 ms: Couldn't connect to server",
    "unreachable",
  ],
  [
    "git 2.54, ls-remote ssh://git@127.0.0.1:1/o/r",
    ["ssh: connect to host 127.0.0.1 port 1: Connection refused", ...ACCESS_RIGHTS].join("\n"),
    "unreachable",
  ],
  ["golang, a timeout", "fatal: unable to access: connection timed out", "unreachable"],
  [
    "golang, a DNS failure for a repository named with 401",
    "fatal: unable to access 'https://github.com/acme/svc-4013.git/': Could not resolve host: github.com",
    "unreachable",
  ],
  [
    "curl's low-speed bound through git (http.lowSpeedTime 30), as remoteRunbook.test.ts's stalled server gets",
    "fatal: unable to access 'https://github.com/o/r/': Operation too slow. Less than 1 bytes/sec transferred the last 30 seconds",
    "stalled",
  ],
  [
    "OpenSSH's ServerAliveCountMax giving up",
    "Timeout, server github.com not responding.\nfatal: Could not read from remote repository.",
    "stalled",
  ],
  [
    "git 2.54, ls-remote of a GitHub repository with no credentials",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "authenticationRefused",
  ],
  ["golang", "fatal: Authentication failed for 'https://...'", "authenticationRefused"],
  ["golang, any case", "AUTHENTICATION FAILED", "authenticationRefused"],
  ["golang", "fatal: could not read from remote repository", "authenticationRefused"],
  ["golang", "The requested URL returned error: 403", "authenticationRefused"],
  [
    "golang",
    "fatal: unable to access 'https://...': The requested URL returned error: 401",
    "authenticationRefused",
  ],
  ["golang", "remote: Invalid credentials", "authenticationRefused"],
  ["golang", "fatal: Permission denied (publickey)", "authenticationRefused"],
  [
    "golang",
    "error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403",
    "authenticationRefused",
  ],
  ["golang", "git@github.com: Permission denied (publickey,password).", "authenticationRefused"],
  [
    "golang",
    "fatal: repository 'https://github.com/...' not found (HTTP 404)",
    "repositoryNotFound",
  ],
  ["golang", "remote: Repository not found.", "repositoryNotFound"],
  [
    "GitHub over https, a repository the token can't see",
    "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
    "repositoryNotFound",
  ],
  [
    "GitHub over ssh, a repository the key can't see",
    ["ERROR: Repository not found.", ...ACCESS_RIGHTS].join("\n"),
    "repositoryNotFound",
  ],
  [
    "git's setup.c, a repository another user owns",
    "fatal: detected dubious ownership in repository at '/srv/infra'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory /srv/infra",
    "dubiousOwnership",
  ],
  [
    "git 2.54, checkout -b of a branch that is there",
    "fatal: a branch named 'master' already exists",
    "branchExists",
  ],
  [
    "git 2.54, clone --no-local of a checkout that lacks a blob",
    [
      "remote: fatal: unable to read 61780798228d17af2d34fce4cfbdf35556832472",
      "error: git upload-pack: git-pack-objects died with error.",
      "fatal: git upload-pack: aborting due to possible repository corruption on the remote side.",
      "remote: aborting due to possible repository corruption on the remote side.",
      "fatal: early EOF",
      "fatal: fetch-pack: invalid index-pack output",
    ].join("\n"),
    "objectsMissing",
  ],
  [
    "golang, 403 in the progress counters, not an HTTP status",
    "Cloning into '/tmp/runbooks-remote-ab403c/repo'...\nReceiving objects:  89% (403/452)\nfatal: early EOF",
    "objectsMissing",
  ],
  [
    "git before 2.34's parse-options, add --sparse",
    "error: unknown option `sparse'",
    "sparseUnsupported",
  ],
  ["golang, nothing said", "", "other"],
  ["golang", "fatal: not a git repository", "other"],
  ["golang", "fatal: unable to find a suitable file for index pack", "other"],
  [
    "golang, a file system's permission error, not ssh's",
    "fatal: could not create work tree dir '/tmp/x/repo': Permission denied",
    "other",
  ],
]

describe("gitFailureOf", () => {
  it.each(SAID)("reads %s as its failure: %s", (_source, stderr, kind) => {
    expect(gitFailureOf({ stderr }).kind).toBe(kind)
  })

  it("gives the seconds an http stall waited, and none for ssh's", () => {
    expect(
      gitFailureOf({ stderr: "Less than 1 bytes/sec transferred the last 45 seconds" }),
    ).toEqual({ kind: "stalled", seconds: 45 })
    expect(gitFailureOf({ stderr: "Timeout, server gitlab.com not responding." })).toEqual({
      kind: "stalled",
      seconds: undefined,
    })
  })

  it("reads a Runbooks stop as that, whatever its sentence says", () => {
    expect(
      gitFailureOf({
        stderr: "Runbooks stopped the clone: Could not resolve host, Authentication failed",
        stoppedByRunbooks: true,
      }),
    ).toEqual({ kind: "stoppedByRunbooks" })
  })
})
