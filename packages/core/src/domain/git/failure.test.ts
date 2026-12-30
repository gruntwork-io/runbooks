import { describe, expect, it } from "bun:test"
import {
  ended,
  type GitFailure,
  gitFailureOf,
  lastLineOf,
  reasonLinesOf,
  withFetchHint,
} from "./failure.ts"

const ACCESS_RIGHTS = [
  "fatal: Could not read from remote repository.",
  "",
  "Please make sure you have the correct access rights",
  "and the repository exists.",
]

const LACKING_BLOB = [
  "remote: fatal: unable to read 61780798228d17af2d34fce4cfbdf35556832472",
  "error: git upload-pack: git-pack-objects died with error.",
  "fatal: git upload-pack: aborting due to possible repository corruption on the remote side.",
  "remote: aborting due to possible repository corruption on the remote side.",
  "fatal: early EOF",
  "fatal: fetch-pack: invalid index-pack output",
]

/** "git 2.54" rows are git 2.54.0 (Apple Git-157), OpenSSH on macOS, run by hand with GIT_TERMINAL_PROMPT=0, LC_ALL=C and no config. */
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
  [
    "git 2.54, ls-remote ssh://git@10.255.255.1/o/r with ssh -o ConnectTimeout=1",
    ["ssh: connect to host 10.255.255.1 port 22: Operation timed out", ...ACCESS_RIGHTS].join("\n"),
    "unreachable",
  ],
  [
    "git 2.54, ls-remote ssh://git@runbooks-probe.invalid/o/r",
    [
      "ssh: Could not resolve hostname runbooks-probe.invalid: nodename nor servname provided, or not known",
      ...ACCESS_RIGHTS,
    ].join("\n"),
    "unreachable",
  ],
  [
    "git 2.54, ls-remote git://runbooks-probe.invalid/o/r",
    "fatal: unable to look up runbooks-probe.invalid (port 9418) (nodename nor servname provided, or not known)",
    "unreachable",
  ],
  [
    "curl's message for a proxy name that doesn't resolve (lib/strerror.c, CURLE_COULDNT_RESOLVE_PROXY), as git quotes it",
    "fatal: unable to access 'https://github.com/o/r/': Could not resolve proxy: proxy.corp.invalid",
    "unreachable",
  ],
  [
    "curl's connect timeout (lib/connect.c), as git quotes it",
    "fatal: unable to access 'https://github.com/o/r/': Connection timed out after 300000 milliseconds",
    "unreachable",
  ],
  [
    "curl's resolve timeout (lib/asyn-thread.c), as git quotes it",
    "fatal: unable to access 'https://github.com/o/r/': Resolving timed out after 300000 milliseconds",
    "unreachable",
  ],
  [
    "git 2.54, ls-remote of an unknown host, its repository named with 401",
    "fatal: unable to access 'https://runbooks-probe.invalid/acme/svc-4013.git/': Could not resolve host: runbooks-probe.invalid",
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
  [
    "git 2.54, ls-remote http://u@127.0.0.1:<port>/o/r, answered 401",
    "fatal: could not read Password for 'http://u@127.0.0.1:58932': terminal prompts disabled",
    "authenticationRefused",
  ],
  [
    "git 2.54, ls-remote http://u:p@127.0.0.1:<port>/o/r, answered 401",
    "remote: no\nfatal: Authentication failed for 'http://127.0.0.1:58325/o/r/'",
    "authenticationRefused",
  ],
  [
    "git 2.54, ls-remote http://127.0.0.1:<port>/o/r, answered 403",
    "remote: no\nfatal: unable to access 'http://127.0.0.1:58324/o/r/': The requested URL returned error: 403",
    "authenticationRefused",
  ],
  [
    "git 2.54, ls-remote ssh://git@127.0.0.1:<port>/o/r, the server closing the connection at once",
    ["Connection closed by 127.0.0.1 port 55427", ...ACCESS_RIGHTS].join("\n"),
    "authenticationRefused",
  ],
  [
    "git 2.54, clone of http://127.0.0.1:<port>/o/r, refs listed and the pack request answered 403",
    "Cloning into '/tmp/rows-YRDqgf/c-post403'...\nerror: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nfatal: the remote end hung up unexpectedly",
    "authenticationRefused",
  ],
  [
    "git 2.54 with OpenSSH 10.3, ls-remote git@github.com:o/r.git with no key offered",
    ["git@github.com: Permission denied (publickey).", ...ACCESS_RIGHTS].join("\n"),
    "authenticationRefused",
  ],
  [
    "git 2.54, ls-remote http://127.0.0.1:<port>/o/r, answered 404",
    "remote: no\nfatal: repository 'http://127.0.0.1:58323/o/r/' not found",
    "repositoryNotFound",
  ],
  [
    "git 2.54, ls-remote of a local path with nothing there",
    [
      "fatal: '/tmp/lines-tPYfOe/nothing' does not appear to be a git repository",
      ...ACCESS_RIGHTS,
    ].join("\n"),
    "repositoryNotFound",
  ],
  [
    "git 2.54, clone of a local path with nothing there",
    "fatal: repository '/tmp/lines-tPYfOe/nothing' does not exist",
    "repositoryNotFound",
  ],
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
    "git 2.54, rev-parse in a checkout another user owns (GIT_TEST_ASSUME_DIFFERENT_OWNER=1)",
    "fatal: detected dubious ownership in repository at '/srv/infra'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory /srv/infra",
    "dubiousOwnership",
  ],
  [
    "git 2.54, checkout -b of a branch that is there",
    "fatal: a branch named 'main' already exists",
    "branchExists",
  ],
  [
    "git 2.54, clone --no-local of a checkout that lacks a blob",
    LACKING_BLOB.join("\n"),
    "objectsMissing",
  ],
  [
    "git's fetch-pack.c when index-pack fails, as remoteRunbook.test.ts feeds it",
    "fatal: index-pack failed",
    "objectsMissing",
  ],
  [
    "git 2.54, clone --branch of a branch the remote doesn't have",
    "Cloning into '/tmp/lines-tPYfOe/c3'...\nfatal: Remote branch nope not found in upstream origin",
    "other",
  ],
  ["nothing on standard error, as from a git a signal ended", "", "other"],
  [
    "git 2.54, rev-parse outside any repository",
    "fatal: not a git repository (or any of the parent directories): .git",
    "other",
  ],
  [
    "git 2.54, clone into a folder it may not write: the file system's permission error, not ssh's",
    "fatal: could not create work tree dir '/tmp/rows-YRDqgf/ro/repo': Permission denied",
    "other",
  ],
]

const ECHOED: ReadonlyArray<
  readonly [where: string, said: (echoed: string) => string, kind: GitFailure["kind"]]
> = [
  [
    "the folder of a checkout another user owns",
    (echoed) =>
      `fatal: detected dubious ownership in repository at '/srv/${echoed}/w'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory /srv/${echoed}/w`,
    "dubiousOwnership",
  ],
  [
    "the folder a clone that lacks a blob goes in",
    (echoed) => [`Cloning into '/work/${echoed}/c'...`, ...LACKING_BLOB].join("\n"),
    "objectsMissing",
  ],
  [
    "the URL of a repository the host doesn't have",
    (echoed) =>
      `remote: no\nfatal: repository 'https://git.example.com/${echoed}/r.git/' not found`,
    "repositoryNotFound",
  ],
  [
    "the URL of a host that answered 500 (git 2.54)",
    (echoed) =>
      `remote: no\nfatal: unable to access 'https://git.example.com/${echoed}/r/': The requested URL returned error: 500`,
    "other",
  ],
  [
    "a branch to switch to that isn't there, which ends git's line (git 2.54 switch)",
    (echoed) => `fatal: invalid reference: ${echoed}`,
    "other",
  ],
  [
    "a branch the remote doesn't have",
    (echoed) =>
      `Cloning into '/work/c'...\nfatal: Remote branch ${echoed} not found in upstream origin`,
    "other",
  ],
]

const KNOWN_LIMIT: ReadonlyArray<
  readonly [path: string, stderr: string, kind: GitFailure["kind"]]
> = [
  [
    "a path with a line break, which splits git's line",
    [
      "fatal: '/tmp/rows-YRDqgf/a",
      "b' does not appear to be a git repository",
      ...ACCESS_RIGHTS,
    ].join("\n"),
    "authenticationRefused",
  ],
  [
    "a path that holds ssh's host key line",
    [
      "fatal: '/tmp/rows-YRDqgf/x",
      "Host key verification failed.",
      "y' does not appear to be a git repository",
      ...ACCESS_RIGHTS,
    ].join("\n"),
    "hostKeyNotTrusted",
  ],
]

type ReadKind = Exclude<GitFailure["kind"], "other" | "stoppedByRunbooks">

const READ_KINDS: Record<ReadKind, true> = {
  hostKeyNotTrusted: true,
  stalled: true,
  unreachable: true,
  authenticationRefused: true,
  repositoryNotFound: true,
  dubiousOwnership: true,
  branchExists: true,
  objectsMissing: true,
}

// The last is git's line after any ssh failure, read only when no other says more.
const PRECEDENCE: ReadonlyArray<readonly [kind: GitFailure["kind"], line: string]> = [
  ["dubiousOwnership", "fatal: detected dubious ownership in repository at '/srv/infra'"],
  ["branchExists", "fatal: a branch named 'main' already exists"],
  ["hostKeyNotTrusted", "Host key verification failed."],
  ["stalled", "Timeout, server github.com not responding."],
  ["unreachable", "ssh: connect to host 127.0.0.1 port 1: Connection refused"],
  ["authenticationRefused", "git@github.com: Permission denied (publickey)."],
  ["repositoryNotFound", "ERROR: Repository not found."],
  ["objectsMissing", "fatal: early EOF"],
  ["authenticationRefused", "fatal: Could not read from remote repository."],
]

const kindOf = (stderr: string) => gitFailureOf({ stderr }).kind

describe("gitFailureOf", () => {
  it("has a line in the precedence and a row in what git said for each kind it reads", () => {
    const kinds = Object.keys(READ_KINDS).sort()
    const kindsIn = (found: ReadonlyArray<string>) =>
      [...new Set(found)].filter((kind) => kind !== "other").sort()
    expect(kindsIn(PRECEDENCE.map(([kind]) => kind))).toEqual(kinds)
    expect(kindsIn(SAID.map(([, , kind]) => kind))).toEqual(kinds)
  })

  it.each(SAID)("reads %s as its failure: %s", (_source, stderr, kind) => {
    expect(kindOf(stderr)).toBe(kind)
  })

  describe.each(ECHOED)("with any row's line echoed in %s", (_where, said, kind) => {
    const lines = [
      ...new Set(SAID.flatMap(([, stderr]) => stderr.split("\n")).filter((l) => l.trim())),
    ]
    it.each(lines)("still reads its own failure: %s", (line) => {
      expect(kindOf(said(line))).toBe(kind)
    })
  })

  it.each(KNOWN_LIMIT)(
    "reads git's not-found line for %s as another kind, a known limit",
    (_path, stderr, kind) => {
      expect(kindOf(stderr)).toBe(kind)
    },
  )

  const pairs = PRECEDENCE.flatMap(([first, firstLine], i) =>
    PRECEDENCE.slice(i + 1).map(
      ([later, laterLine]) => [first, later, firstLine, laterLine] as const,
    ),
  )
  it.each(pairs)("reads %s before %s, either line first", (first, _later, firstLine, laterLine) => {
    expect(kindOf(`${laterLine}\n${firstLine}`)).toBe(first)
    expect(kindOf(`${firstLine}\n${laterLine}`)).toBe(first)
  })

  it("gives the seconds an http stall waited, and none for ssh's", () => {
    expect(
      gitFailureOf({
        stderr:
          "fatal: unable to access 'https://h/o/r/': Operation too slow. Less than 1 bytes/sec transferred the last 45 seconds",
      }),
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

describe("gitFailureOf's authentication refusals", () => {
  it("say forbidden for a server's 403, in a clone's and a clone's pack request, and for no other refusal", () => {
    const refused = SAID.filter(([, , kind]) => kind === "authenticationRefused")
    expect(refused.length).toBeGreaterThan(0)
    const forbidden = refused.flatMap(([source, stderr]) =>
      "forbidden" in gitFailureOf({ stderr }) ? [source] : [],
    )
    expect(forbidden).toEqual(
      refused.filter(([, stderr]) => /error: 403/.test(stderr)).map(([source]) => source),
    )
    expect(forbidden).toHaveLength(2)
  })

  it("keeps the 403 a refusal of access, not of sign-in, whatever the text around it", () => {
    expect(
      gitFailureOf({
        stderr:
          "fatal: unable to access 'https://github.com/acme/infra/': The requested URL returned error: 403",
      }),
    ).toEqual({ kind: "authenticationRefused", forbidden: true })
    expect(
      gitFailureOf({
        stderr:
          "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/acme/infra/'",
      }),
    ).toEqual({ kind: "authenticationRefused" })
  })
})

describe("lastLineOf", () => {
  it("is git's last line that isn't blank, and empty when it said nothing", () => {
    for (const [stderr, last] of [
      ["", ""],
      ["\n  \n", ""],
      ["fatal: one", "fatal: one"],
      ["warning: first\nfatal: last", "fatal: last"],
      ["fatal: last\n\n   \n", "fatal: last"],
    ] as const)
      expect(lastLineOf({ stderr }), JSON.stringify(stderr)).toBe(last)
  })
})

describe("reasonLinesOf", () => {
  it("is the last five lines that give a reason, leaving out empty and banner remote lines", () => {
    const stderr = [
      "remote: one",
      "remote: two",
      "remote:        ",
      "remote: --------",
      "remote: —— Scanning ——",
      "remote: - three",
      "hint: not this",
      "error: four",
      "gpg: five",
      "fatal: six",
      "To https://example.com/r.git",
    ].join("\n")
    expect(reasonLinesOf({ stderr })).toEqual([
      "remote: two",
      "remote: - three",
      "error: four",
      "gpg: five",
      "fatal: six",
    ])
  })

  it("is git's last line where no line names the remote, an error or a fatal one", () => {
    expect(reasonLinesOf({ stderr: "gpg: one\nHost key verification failed.\n" })).toEqual([
      "Host key verification failed.",
    ])
    expect(reasonLinesOf({ stderr: "" })).toEqual([""])
  })
})

describe("ended", () => {
  it("ends a sentence with what git said, adding no full stop to words that end one", () => {
    expect(ended("")).toBe(".")
    expect(ended("fatal: no")).toBe(": fatal: no.")
    for (const end of [".", "!", "?", "…"]) expect(ended(`no${end}`)).toBe(`: no${end}`)
  })
})

describe("withFetchHint", () => {
  it.each(["https", "HTTPS"])(
    "says how to fetch it all where git names the transport %s",
    (name) => {
      expect(withFetchHint(`fatal: transport '${name}' not allowed`)).toContain(
        `fetch nothing over ${name} here`,
      )
    },
  )
})
