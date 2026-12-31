import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as nodeNet from "node:net"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Layer } from "effect"
import { GitError } from "@runbooks/core/errors"
import { parseRemoteSource } from "@runbooks/core/remote-source"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  ERROR_TEXT_BOUNDS,
  ProcessSpawner,
  type SpawnOptions,
} from "@runbooks/core/services/ProcessSpawner"
import { PASTE_SHELLS } from "@runbooks/core/test-utils/pasteShells"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { savedEnv } from "@runbooks/core/test-utils/savedEnv"
import { isGit, makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { ProcessEnvironmentLive } from "@runbooks/platform-node/layers/ProcessEnvironment"
import {
  authHintForHost,
  classifyCloneError,
  clonesFolder,
  removeClones,
  resolveRemoteRunbook,
} from "./remoteRunbook.ts"

const GITHUB_NOTE = "(install the GitHub CLI first if you don't have it)"
const GITLAB_NOTE = "(install the GitLab CLI first if you don't have it)"

describe("authHintForHost", () => {
  it.each([
    ["github.com", "GITHUB_TOKEN", "gh auth login"],
    ["gitlab.com", "GITLAB_TOKEN", "glab auth login"],
    ["GitHub.com", "GITHUB_TOKEN", "gh auth login"],
    ["GitLab.com", "GITLAB_TOKEN", "glab auth login"],
  ])("%s → %s / %s", (host, envRemedy, cliCmd) => {
    const installNote = cliCmd.startsWith("glab") ? GITLAB_NOTE : GITHUB_NOTE
    expect(authHintForHost(host)).toEqual({ envRemedy, cliCmd, installNote })
  })

  it("returns undefined (empty hints) for unknown hosts", () => {
    expect(authHintForHost("bitbucket.org")).toBeUndefined()
  })

  it("includes --hostname and the GITLAB_HOST binding for self-hosted GitLab instances", () => {
    expect(authHintForHost("gitlab.corp.example")).toEqual({
      envRemedy: "GITLAB_TOKEN and GITLAB_HOST=gitlab.corp.example",
      cliCmd: "glab auth login --hostname gitlab.corp.example",
      installNote: GITLAB_NOTE,
    })
  })
})

describe("a runbook opened from a URL whose glab login has expired", () => {
  it("says how to sign in when glab can't renew it", async () => {
    const spawner = makeRecordingSpawner((_command, args) =>
      args[0] === "auth"
        ? { lines: [], exitCode: 1 }
        : { lines: [{ line: "fake-expired-token-0001", source: "stdout" }], exitCode: 0 },
    )
    const tokensSent: Array<string | undefined> = []
    const git = makeTestGitClient({
      cloneSimple: (_url, _dest, options) => {
        tokensSent.push(options?.token)
        return Effect.fail(
          new GitError({
            command: "git clone",
            exitCode: 128,
            stderr:
              "fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled",
          }),
        )
      },
    })
    const services = Layer.mergeAll(
      spawner.layer,
      git,
      makeTestEnvironment({ HOME: "/home/person" }),
      makeTestFileSystem({
        "/home/person/.config/glab-cli/config.yml": `hosts:
    gitlab.com:
        is_oauth2: "true"
        oauth2_expiry_date: 2020-01-02 15:04:05 +0000 UTC
`,
      }),
    )
    const error = await Effect.runPromise(
      Effect.flip(resolveRemoteRunbook("https://gitlab.com/group/proj", "/clones")).pipe(
        Effect.provide(services),
      ),
    )
    expect(tokensSent).toEqual([undefined])
    expect(error.message).toBe(
      "authentication required for gitlab.com/group/proj: set GITLAB_TOKEN, or run: glab auth login (install the GitLab CLI first if you don't have it)",
    )
    expect(spawner.calls.map((call) => call.args.join(" "))).toEqual([
      "auth status --hostname gitlab.com",
    ])
  })
})

describe("the host in the command an auth hint names", () => {
  const SHELLS = PASTE_SHELLS.map((shell) => ({
    shell,
    installed: spawnSync("sh", ["-c", `command -v ${shell}`]).status === 0,
  }))

  const hintFor = (source: string, opts: { hadToken: boolean; provider?: "github" | "gitlab" }) => {
    const parsed = Effect.runSync(parseRemoteSource(source))
    return classifyCloneError({
      host: parsed.host,
      owner: parsed.owner ?? "",
      repo: parsed.repo ?? "",
      stderr: "fatal: Authentication failed for 'https://git.example.com/o/r.git/'",
      ...opts,
    }).hint
  }

  const run = (shell: string, command: string) => {
    const home = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "auth-hint-"))
    try {
      const bin = nodePath.join(home, ".bin")
      nodeFs.mkdirSync(bin)
      for (const program of ["gh", "glab"])
        nodeFs.writeFileSync(nodePath.join(bin, program), `#!/bin/sh\nprintf '%s\\0' "$@"\n`, {
          mode: 0o755,
        })
      nodeFs.writeFileSync(nodePath.join(bin, "id"), `#!/bin/sh\ntouch "$HOME/ran-id"\n`, {
        mode: 0o755,
      })
      const proc = spawnSync(shell, ["-c", command], {
        cwd: home,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
      })
      return { args: proc.stdout.split("\0").slice(0, -1), left: nodeFs.readdirSync(home) }
    } finally {
      nodeFs.rmSync(home, { recursive: true, force: true })
    }
  }

  it("quotes a host a shell would read, in the variable and the command", () => {
    expect(hintFor("https://gitlab.evil.com;id/o/r.git", { hadToken: false })).toBe(
      "authentication required for gitlab.evil.com;id/o/r: set GITLAB_TOKEN and GITLAB_HOST='gitlab.evil.com;id', or run: glab auth login --hostname 'gitlab.evil.com;id' (install the GitLab CLI first if you don't have it)",
    )
    expect(
      hintFor("https://ghe.example$(id)/o/r.git", { hadToken: true, provider: "github" }),
    ).toBe(
      "authentication failed for ghe.example$(id)/o/r (token may be invalid or expired): verify GH_ENTERPRISE_TOKEN and GH_HOST='ghe.example$(id)', or re-run: gh auth login --hostname 'ghe.example$(id)'",
    )
  })

  it("names no command for a host that can't be pasted, and the generic hint", () => {
    expect(authHintForHost(`gitlab.${"a".repeat(5000)}.example`)).toBeUndefined()
    expect(authHintForHost("ghes.example.com", "github")).toEqual({
      envRemedy: "GH_ENTERPRISE_TOKEN and GH_HOST=ghes.example.com",
      cliCmd: "gh auth login --hostname ghes.example.com",
      installNote: GITHUB_NOTE,
    })
  })

  for (const { shell, installed } of SHELLS)
    it.skipIf(!installed)(
      `gives the CLI the host exactly, running nothing it holds, in ${shell}${installed ? "" : " (not installed here)"}`,
      () => {
        const cases = [
          [
            hintFor("https://gitlab.evil.com;id/o/r.git", { hadToken: false }),
            "gitlab.evil.com;id",
          ],
          [
            hintFor("https://ghe.example$(id)/o/r.git", { hadToken: true, provider: "github" }),
            "ghe.example$(id)",
          ],
          [
            hintFor("https://[::1]:8443/o/r.git", { hadToken: false, provider: "gitlab" }),
            "[::1]:8443",
          ],
        ] as const
        for (const [hint, host] of cases) {
          const tail = hint.split(/, or (?:re-)?run: /)[1] ?? ""
          const command = tail.replace(GITHUB_NOTE, "").replace(GITLAB_NOTE, "")
          expect({ host, ...run(shell, command) }).toEqual({
            host,
            args: ["auth", "login", "--hostname", host],
            left: [".bin"],
          })
        }
      },
    )
})

describe("classifyCloneError", () => {
  it("auth error without token gives the exact auth-required hint", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "org",
      repo: "repo",
      stderr: "fatal: Authentication failed for 'https://github.com/org/repo.git'",
      hadToken: false,
    })
    expect(result.kind).toBe("auth")
    expect(result.hint).toBe(
      "authentication required for github.com/org/repo: set GITHUB_TOKEN, or run: gh auth login (install the GitHub CLI first if you don't have it)",
    )
  })

  it("auth error with token suggests the token may be expired", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "org",
      repo: "repo",
      stderr: "fatal: Authentication failed for 'https://git.example.com/o/r.git/'",
      hadToken: true,
    })
    expect(result.hint).toBe(
      "authentication failed for github.com/org/repo (token may be invalid or expired): verify GITHUB_TOKEN, or re-run: gh auth login",
    )
  })

  it("uses the GitLab vocabulary for gitlab.com", () => {
    const result = classifyCloneError({
      host: "gitlab.com",
      owner: "group",
      repo: "proj",
      stderr: "fatal: Authentication failed for 'https://git.example.com/o/r.git/'",
      hadToken: false,
    })
    expect(result.hint).toBe(
      "authentication required for gitlab.com/group/proj: set GITLAB_TOKEN, or run: glab auth login (install the GitLab CLI first if you don't have it)",
    )
  })

  it("names the GITLAB_HOST binding for self-hosted GitLab hosts", () => {
    const result = classifyCloneError({
      host: "gitlab.corp.example",
      owner: "group",
      repo: "proj",
      stderr: "fatal: Authentication failed for 'https://git.example.com/o/r.git/'",
      hadToken: false,
    })
    expect(result.hint).toBe(
      "authentication required for gitlab.corp.example/group/proj: set GITLAB_TOKEN and GITLAB_HOST=gitlab.corp.example, or run: glab auth login --hostname gitlab.corp.example (install the GitLab CLI first if you don't have it)",
    )
  })

  it("falls back to the generic token hint for unknown hosts", () => {
    const result = classifyCloneError({
      host: "bitbucket.org",
      owner: "o",
      repo: "r",
      stderr: "fatal: Authentication failed for 'https://git.example.com/o/r.git/'",
      hadToken: false,
    })
    expect(result.hint).toBe(
      "authentication required for bitbucket.org/o/r: provide an access token for bitbucket.org",
    )
  })

  it("a 404 / repository-not-found is an AUTH signal (private repos present as 404)", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr:
        "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
      hadToken: false,
    })
    expect(result.kind).toBe("auth")
    // git can't tell a private repository from none: the hint says both.
    expect(result.hint).toBe(
      "authentication required for github.com/o/r: set GITHUB_TOKEN, check that the repository exists, or run: gh auth login (install the GitHub CLI first if you don't have it)",
    )
  })

  it("reads a host's plain 404, git's `repository '<url>' not found`, as the same AUTH signal", () => {
    // git 2.54 against a host that answers 404 with no word of its own.
    const result = classifyCloneError({
      host: "git.example.com",
      owner: "o",
      repo: "r",
      stderr: "remote: no\nfatal: repository 'https://git.example.com/o/r.git/' not found",
      hadToken: false,
    })
    expect(result.kind).toBe("auth")
    expect(result.hint).toBe(
      "authentication required for git.example.com/o/r: provide an access token for git.example.com, or check that the repository exists",
    )
  })

  it.each([
    {
      sent: "a token",
      host: "github.com",
      stderr:
        "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
      hadToken: true,
      transport: "https" as const,
      hint: "authentication failed for github.com/o/r (token may be invalid or expired): verify GITHUB_TOKEN, check that the repository exists, or re-run: gh auth login",
    },
    {
      sent: "a token, to a host with no CLI",
      host: "git.example.com",
      stderr: "remote: no\nfatal: repository 'https://git.example.com/o/r.git/' not found",
      hadToken: true,
      transport: "https" as const,
      hint: "authentication failed for git.example.com/o/r (token may be invalid or expired): check that the repository exists",
    },
    {
      sent: "nothing, over http",
      host: "git.example.com",
      stderr: "remote: no\nfatal: repository 'http://git.example.com/o/r.git/' not found",
      hadToken: false,
      transport: "http" as const,
      hint: "authentication required for git.example.com/o/r: access tokens are sent only over https, so use an https:// URL, or check that the repository exists",
    },
    {
      sent: "an ssh key",
      host: "github.com",
      stderr:
        "ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.",
      hadToken: false,
      transport: "ssh" as const,
      hint: "SSH authentication failed for github.com/o/r: check that your SSH key is loaded (ssh-add) and has access to the repository, use an https:// URL, or check that the repository exists",
    },
  ])(
    "says a repository not found may not exist, having sent $sent",
    ({ host, stderr, hadToken, transport, hint }) => {
      expect(
        classifyCloneError({ host, owner: "o", repo: "r", stderr, hadToken, transport }),
      ).toEqual({ kind: "auth", hint })
    },
  )

  it("classifies DNS / network errors", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr:
        "fatal: unable to access 'https://github.com/o/r': Could not resolve host: github.com",
      hadToken: false,
    })
    expect(result.kind).toBe("network")
  })

  it("names the host and the seconds when an http transfer stalls", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr:
        "fatal: unable to access 'https://github.com/o/r/': Operation too slow. Less than 1 bytes/sec transferred the last 30 seconds",
      hadToken: true,
    })
    expect(result).toEqual({
      kind: "network",
      hint: "github.com sent nothing for 30 seconds, so Runbooks gave up. Check your internet connection or proxy.",
    })
  })

  it("names the host when an ssh connection stops answering", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr:
        "Timeout, server github.com not responding.\nfatal: Could not read from remote repository.",
      hadToken: false,
      transport: "ssh",
    })
    expect(result).toEqual({
      kind: "network",
      hint: "github.com stopped answering, so Runbooks gave up. Check your internet connection or proxy.",
    })
  })

  it("classifies curl's failure to connect as network", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr:
        "fatal: unable to access 'https://github.com/o/r/': Failed to connect to github.com port 443 after 75001 ms: Couldn't connect to server",
      hadToken: false,
    })
    expect(result.kind).toBe("network")
  })

  it("classifies a DNS error as network even when the repo name contains 401/403", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "acme",
      repo: "svc-4013",
      stderr:
        "fatal: unable to access 'https://github.com/acme/svc-4013.git/': Could not resolve host: github.com",
      hadToken: false,
    })
    expect(result.kind).toBe("network")
  })

  it("classifies connection refused as network", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr:
        "fatal: unable to access 'https://github.com/o/r': Failed to connect to github.com port 443: Connection refused",
      hadToken: false,
    })
    expect(result.kind).toBe("network")
  })

  it("falls back to the failed-to-download wrapper for unrecognised stderr", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr: "fatal: index-pack failed",
      hadToken: false,
    })
    expect(result.kind).toBe("unknown")
    expect(result.hint).toBe("failed to download runbook: fatal: index-pack failed")
  })
})

describe("authHintForHost: GitHub enterprise hosts", () => {
  it("GHES (provider github): GH_ENTERPRISE_TOKEN + GH_HOST binding and gh --hostname", () => {
    expect(authHintForHost("ghes.example.com", "github")).toEqual({
      envRemedy: "GH_ENTERPRISE_TOKEN and GH_HOST=ghes.example.com",
      cliCmd: "gh auth login --hostname ghes.example.com",
      installNote: GITHUB_NOTE,
    })
    expect(authHintForHost("GHES.example.com:8443", "github")).toEqual({
      envRemedy: "GH_ENTERPRISE_TOKEN and GH_HOST=ghes.example.com:8443",
      cliCmd: "gh auth login --hostname ghes.example.com:8443",
      installNote: GITHUB_NOTE,
    })
  })

  it("GHES without provider detection gets no hint (an arbitrary name can't be placed)", () => {
    expect(authHintForHost("ghes.example.com")).toBeUndefined()
  })

  it("ghe.com tenant (by name, or provider github): GITHUB_TOKEN + GH_HOST binding", () => {
    const expected = {
      envRemedy: "GITHUB_TOKEN and GH_HOST=acme.ghe.com",
      cliCmd: "gh auth login --hostname acme.ghe.com",
      installNote: GITHUB_NOTE,
    }
    expect(authHintForHost("acme.ghe.com")).toEqual(expected)
    expect(authHintForHost("acme.ghe.com", "github")).toEqual(expected)
  })

  it("github.com keeps its plain hint regardless of provider", () => {
    expect(authHintForHost("github.com", "github")).toEqual({
      envRemedy: "GITHUB_TOKEN",
      cliCmd: "gh auth login",
      installNote: GITHUB_NOTE,
    })
  })

  it("provider gitlab places an arbitrary host as GitLab", () => {
    expect(authHintForHost("git.corp.net", "gitlab")).toEqual({
      envRemedy: "GITLAB_TOKEN and GITLAB_HOST=git.corp.net",
      cliCmd: "glab auth login --hostname git.corp.net",
      installNote: GITLAB_NOTE,
    })
  })
})

describe("classifyCloneError: threads provider", () => {
  const authFail = "fatal: Authentication failed for 'https://git.example.com/o/r.git/'"

  it("GHES with provider github, no token → GitHub enterprise hint", () => {
    const result = classifyCloneError({
      host: "ghes.example.com",
      owner: "o",
      repo: "r",
      stderr: authFail,
      hadToken: false,
      provider: "github",
    })
    expect(result).toEqual({
      kind: "auth",
      hint: "authentication required for ghes.example.com/o/r: set GH_ENTERPRISE_TOKEN and GH_HOST=ghes.example.com, or run: gh auth login --hostname ghes.example.com (install the GitHub CLI first if you don't have it)",
    })
  })

  it("GHES with provider github, with token → verify hint", () => {
    const result = classifyCloneError({
      host: "ghes.example.com",
      owner: "o",
      repo: "r",
      stderr: authFail,
      hadToken: true,
      provider: "github",
    })
    expect(result.hint).toBe(
      "authentication failed for ghes.example.com/o/r (token may be invalid or expired): verify GH_ENTERPRISE_TOKEN and GH_HOST=ghes.example.com, or re-run: gh auth login --hostname ghes.example.com",
    )
  })

  it("GHES without provider → generic hint", () => {
    const result = classifyCloneError({
      host: "ghes.example.com",
      owner: "o",
      repo: "r",
      stderr: authFail,
      hadToken: false,
    })
    expect(result.hint).toBe(
      "authentication required for ghes.example.com/o/r: provide an access token for ghes.example.com",
    )
  })

  it("ghe.com tenant", () => {
    const result = classifyCloneError({
      host: "acme.ghe.com",
      owner: "o",
      repo: "r",
      stderr: authFail,
      hadToken: false,
      provider: "github",
    })
    expect(result.hint).toBe(
      "authentication required for acme.ghe.com/o/r: set GITHUB_TOKEN and GH_HOST=acme.ghe.com, or run: gh auth login --hostname acme.ghe.com (install the GitHub CLI first if you don't have it)",
    )
  })
})

describe("classifyCloneError: SSH and owner-less sources", () => {
  it("an SSH auth failure points at the user's keys, not a token", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr:
        "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
      hadToken: false,
      provider: "github",
      transport: "ssh",
    })
    expect(result).toEqual({
      kind: "auth",
      hint: "SSH authentication failed for github.com/o/r: check that your SSH key is loaded (ssh-add) and has access to the repository, or use an https:// URL",
    })
  })

  it("an unknown SSH host key gets its own hint", () => {
    const result = classifyCloneError({
      host: "git.corp.net",
      owner: "o",
      repo: "r",
      stderr: "Host key verification failed.\nfatal: Could not read from remote repository.",
      hadToken: false,
      transport: "ssh",
    })
    expect(result.kind).toBe("auth")
    expect(result.hint).toContain("SSH host key for git.corp.net is not trusted yet")
  })

  it.each([
    "ssh: Could not resolve hostname git.corp.net: nodename nor servname provided, or not known",
    "ssh: connect to host git.corp.net port 22: Connection refused",
  ])("an SSH network failure is a network error, not a key problem: %s", (sshStderr) => {
    // After any ssh failure git adds "Could not read from remote repository", which alone reads as an auth failure.
    const result = classifyCloneError({
      host: "git.corp.net",
      owner: "o",
      repo: "r",
      stderr:
        `${sshStderr}\nfatal: Could not read from remote repository.\n\n` +
        "Please make sure you have the correct access rights\nand the repository exists.",
      hadToken: false,
      transport: "ssh",
    })
    expect(result).toEqual({
      kind: "network",
      hint: "Could not reach git.corp.net. Check your internet connection.",
    })
  })

  it("scrubs tokens from git's stderr before showing it", () => {
    // Assembled at runtime so no credential-shaped literal sits in the source.
    const token = "ghp_" + "a".repeat(36)
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr: `fatal: unable to update url base from redirection: https://${["x-access-token", token].join(":")}@github.com/o/r.git`,
      hadToken: true,
    })
    expect(result.kind).toBe("unknown")
    expect(result.hint).not.toContain(token)
    expect(result.hint).toContain("[REDACTED]")
  })

  it("an http:// source, which never gets a token, is not told to set one", () => {
    const result = classifyCloneError({
      host: "github.com",
      owner: "o",
      repo: "r",
      stderr: "fatal: Authentication failed for 'http://github.com/o/r.git/'",
      hadToken: false,
      provider: "github",
      transport: "http",
    })
    expect(result).toEqual({
      kind: "auth",
      hint: "authentication required for github.com/o/r: access tokens are sent only over https, so use an https:// URL",
    })
  })

  it("a repo with no owner reads host/repo", () => {
    const result = classifyCloneError({
      host: "git.corp.net",
      owner: "",
      repo: "infra",
      stderr: "fatal: Authentication failed for 'https://git.example.com/o/r.git/'",
      hadToken: false,
    })
    expect(result.hint).toBe(
      "authentication required for git.corp.net/infra: provide an access token for git.corp.net",
    )
  })
})

describe("clonesFolder", () => {
  it("is v1/clones in the user data folder", () => {
    expect(clonesFolder("/data/runbooks")).toBe(nodePath.join("/data/runbooks", "v1", "clones"))
  })
})

describe("removeClones", () => {
  let folder = ""
  beforeEach(() => {
    folder = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-clones-")))
  })
  afterEach(() => nodeFs.rmSync(folder, { recursive: true, force: true }))

  const remove = (clones: string) =>
    Effect.runPromise(removeClones(clones).pipe(Effect.provide(NodeFileSystemLive)))

  it("removes every clone, and does nothing when there are none", async () => {
    const clones = nodePath.join(folder, "clones")
    nodeFs.mkdirSync(nodePath.join(clones, "one", "repo"), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(clones, "one", "repo", "runbook.mdx"), "# One\n")
    nodeFs.mkdirSync(nodePath.join(clones, "two"))

    await remove(clones)
    expect(nodeFs.readdirSync(folder)).toEqual([])
    await remove(clones)
    expect(nodeFs.readdirSync(folder)).toEqual([])
  })
})

describe("resolveRemoteRunbook (real git)", () => {
  const TOKEN = "ghp_REMOTE_OPEN_TEST_TOKEN"
  const AUTH_HEADER = `Authorization: Basic ${btoa(`x-access-token:${TOKEN}`)}`
  const GIT = [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "-c",
    "commit.gpgsign=false",
  ]
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", [...GIT, ...args], { cwd, stdio: "pipe", env: process.env })

  let root = ""
  let clones = ""
  const env = savedEnv(process.env)
  const spawns: Array<{ args: string[]; env?: Record<string, string | undefined> | undefined }> = []
  const others: string[] = []

  const spawnerLayer = Layer.effect(
    ProcessSpawner,
    Effect.map(ProcessSpawner, (live) => ({
      spawn: (command: string, args: string[], options?: SpawnOptions) => {
        if (isGit(command)) spawns.push({ args, env: options?.env })
        else others.push(command)
        return live.spawn(command, args, options)
      },
    })),
  ).pipe(Layer.provide(ChildProcessSpawnerLive))
  const testLayer = Layer.mergeAll(
    GitCliClientLive.pipe(Layer.provide(spawnerLayer)),
    spawnerLayer,
    NodeFileSystemLive,
    ProcessEnvironmentLive,
  )

  const openIn = (folder: string, source: string) =>
    Effect.runPromise(resolveRemoteRunbook(source, folder).pipe(Effect.provide(testLayer)))
  const open = (source: string) => openIn(clones, source)
  const openErrorIn = (folder: string, source: string) =>
    Effect.runPromise(
      Effect.flip(resolveRemoteRunbook(source, folder)).pipe(Effect.provide(testLayer)),
    )
  const openError = (source: string) => openErrorIn(clones, source)
  const sentToken = (subcommand: string) =>
    spawns.some(
      (s) =>
        s.args[0] === subcommand &&
        s.env?.RUNBOOKS_GIT_USERNAME === "x-access-token" &&
        s.env.RUNBOOKS_GIT_TOKEN === TOKEN,
    )
  const tokenInAnyArg = () => spawns.some((s) => s.args.some((arg) => arg.includes(TOKEN)))

  const setEnv = env.set

  beforeAll(() => {
    root = nodeFs.realpathSync(
      nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-remote-open-")),
    )
    clones = nodePath.join(root, "user data", "v1", "clones")

    const home = nodePath.join(root, "home")
    nodeFs.mkdirSync(home)
    const remotes = nodePath.join(root, "remotes")
    const gitconfig = nodePath.join(root, "gitconfig")
    nodeFs.writeFileSync(
      gitconfig,
      `[url "file://${remotes}/"]\n` +
        "\tinsteadOf = https://git.example.com/\n" +
        "\tinsteadOf = http://git.example.com/\n" +
        "\tinsteadOf = https://github.com/\n" +
        "\tinsteadOf = https://ghe.example/\n" +
        "\tinsteadOf = https://code.example/\n",
    )
    setEnv("HOME", home)
    setEnv("GIT_CONFIG_GLOBAL", gitconfig)
    setEnv("GIT_CONFIG_NOSYSTEM", "1")
    setEnv("GIT_ALLOW_PROTOCOL", "file:ssh")
    for (const name of [
      "GIT_SSH_COMMAND",
      "GIT_SSH",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CEILING_DIRECTORIES",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GH_CONFIG_DIR",
      "GLAB_CONFIG_DIR",
      "XDG_CONFIG_HOME",
      "GITHUB_HOST",
      "GITLAB_HOST",
      "GITLAB_URI",
      "GL_HOST",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "GITLAB_TOKEN",
      "GITLAB_ACCESS_TOKEN",
      "OAUTH_TOKEN",
    ])
      setEnv(name, undefined)
    setEnv("GH_HOST", "git.example.com")
    setEnv("GH_ENTERPRISE_TOKEN", TOKEN)

    const bin = nodePath.join(root, "bin")
    nodeFs.mkdirSync(bin)
    nodeFs.writeFileSync(
      nodePath.join(bin, "ssh"),
      '#!/bin/sh\necho "$FAKE_SSH_STDERR" >&2\nexit 255\n',
      { mode: 0o755 },
    )
    for (const cli of ["gh", "glab"])
      nodeFs.writeFileSync(nodePath.join(bin, cli), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    setEnv("PATH", `${bin}${nodePath.delimiter}${process.env.PATH ?? ""}`)

    nodeFs.mkdirSync(nodePath.join(root, "outside"))
    nodeFs.writeFileSync(nodePath.join(root, "outside", "runbook.mdx"), "# outside\n")

    const repo = nodePath.join(remotes, "org", "repo.git")
    nodeFs.mkdirSync(nodePath.join(repo, "runbooks", "vpc"), { recursive: true })
    nodeFs.mkdirSync(nodePath.join(repo, "docs"))
    nodeFs.writeFileSync(nodePath.join(repo, "README.md"), "readme\n")
    nodeFs.writeFileSync(nodePath.join(repo, "runbooks", "vpc", "runbook.mdx"), "# VPC\n")
    nodeFs.writeFileSync(nodePath.join(repo, "docs", "guide.md"), "# guide\n")
    nodeFs.writeFileSync(nodePath.join(repo, "docs", "todo.txt"), "# todo\n")
    nodeFs.symlinkSync(nodePath.join(root, "outside"), nodePath.join(repo, "runbooks", "escape"))
    git(repo, "init", "-b", "main")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "initial")

    // org/aux.git is there because Windows reserves the name aux for a device.
    for (const [name, heading] of [
      ["setup-vpc", "Setup VPC"],
      ["aux", "Aux"],
    ]) {
      const rootRunbookRepo = nodePath.join(remotes, "org", `${name}.git`)
      nodeFs.mkdirSync(rootRunbookRepo)
      nodeFs.writeFileSync(nodePath.join(rootRunbookRepo, "runbook.mdx"), `# ${heading}\n`)
      git(rootRunbookRepo, "init", "-b", "main")
      git(rootRunbookRepo, "add", ".")
      git(rootRunbookRepo, "commit", "-m", "initial")
    }
  })

  afterAll(() => {
    env.restore()
    nodeFs.rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    spawns.length = 0
    others.length = 0
  })

  it("https: the ref lookup and the clone send the token, in the environment only", async () => {
    const runbook = await open("https://git.example.com/org/repo/tree/main/runbooks/vpc")

    expect(runbook.endsWith(nodePath.join("runbooks", "vpc", "runbook.mdx"))).toBe(true)
    expect(nodeFs.readFileSync(runbook, "utf8")).toBe("# VPC\n")
    expect(sentToken("ls-remote")).toBe(true)
    expect(sentToken("clone")).toBe(true)
    expect(tokenInAnyArg()).toBe(false)
  }, 30_000)

  it("asks the host for an address, never cloning a folder of its name where Runbooks was started", async () => {
    const started = nodePath.join(root, "started")
    const planted = nodePath.join(started, "git@git.example.com:org", "repo.git")
    nodeFs.mkdirSync(nodePath.dirname(planted), { recursive: true })
    git(root, "clone", "--bare", nodePath.join(root, "remotes", "org", "repo.git"), planted)
    const before = process.cwd()
    process.chdir(started)
    try {
      const error = await openError("git@git.example.com:org/repo.git//runbooks/vpc")
      expect(error._tag).toBe("RemoteSourceError")
    } finally {
      process.chdir(before)
    }
  }, 30_000)

  it.each([
    "ssh://git@github.com%40evil.example/org/repo.git//runbooks/vpc",
    "ssh://git@evil.example%2f.github.com/org/repo.git//runbooks/vpc",
  ])("runs no git for %s, where it can't tell which host git would reach", async (source) => {
    const error = await openError(source)

    expect(error.message).toContain("can't tell which host")
    expect(spawns).toEqual([])
  })

  it.each([
    ["go-getter subdirectory", "git::https://git.example.com/org/repo.git//runbooks/vpc?ref=main"],
    ["browser directory URL", "https://git.example.com/org/repo/tree/main/runbooks/vpc"],
  ])(
    "a %s checks out the whole repo, so the runbook can use files outside its directory",
    async (_kind, source) => {
      const runbook = await open(source)

      const repoRoot = nodePath.resolve(nodePath.dirname(runbook), "..", "..")
      expect(nodeFs.readFileSync(nodePath.join(repoRoot, "docs", "guide.md"), "utf8")).toBe(
        "# guide\n",
      )
      expect(nodeFs.readFileSync(nodePath.join(repoRoot, "README.md"), "utf8")).toBe("readme\n")
    },
    30_000,
  )

  it("clones into a folder named after the repo, so a runbook at its root is named after it", async () => {
    const runbook = await open("git::https://git.example.com/org/setup-vpc.git")

    expect(nodePath.basename(nodePath.dirname(runbook))).toBe("setup-vpc")
    expect(nodeFs.readFileSync(runbook, "utf8")).toBe("# Setup VPC\n")
  }, 30_000)

  it("clones a repo named for a Windows device into a folder named repo, which Windows allows", async () => {
    const runbook = await open("git::https://git.example.com/org/aux.git")

    expect(nodePath.basename(nodePath.dirname(runbook))).toBe("repo")
    expect(nodeFs.readFileSync(runbook, "utf8")).toBe("# Aux\n")
  }, 30_000)

  it.each([
    ["a go-getter source", "git::https://git.example.com/org/repo.git//docs/todo.txt?ref=main"],
    ["a browser URL", "https://git.example.com/org/repo/blob/main/docs/todo.txt"],
  ])(
    "refuses %s of a file that isn't a runbook once it is downloaded, and deletes that download only",
    async (_kind, source) => {
      const folder = nodeFs.mkdtempSync(nodePath.join(root, "refused-"))
      const earlier = await openIn(
        folder,
        "git::https://git.example.com/org/repo.git//runbooks/vpc",
      )
      nodeFs.writeFileSync(nodePath.join(folder, "kept.txt"), "kept\n")
      const before = nodeFs.readdirSync(folder).sort()
      spawns.length = 0

      const error = await openErrorIn(folder, source)

      expect(error).toMatchObject({
        _tag: "RemoteSourceError",
        message:
          "This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a runbook.mdx.",
      })
      expect(spawns.some((spawn) => spawn.args[0] === "clone")).toBe(true)
      expect(nodeFs.readdirSync(folder).sort()).toEqual(before)
      expect(nodeFs.readFileSync(earlier, "utf8")).toBe("# VPC\n")
    },
    30_000,
  )

  it("clones into a folder of its own in the clones folder, readable by its owner only", async () => {
    const source = "git::https://git.example.com/org/setup-vpc.git"
    const first = await open(source)
    const second = await open(source)

    expect(second).not.toBe(first)
    for (const runbook of [first, second]) {
      const own = nodePath.dirname(nodePath.dirname(runbook))
      expect(nodePath.dirname(own)).toBe(clones)
      expect(nodeFs.statSync(own).mode & 0o777).toBe(0o700)
    }
  }, 30_000)

  it("a failed open leaves nothing in the clones folder", async () => {
    const folder = nodePath.join(root, "failing clones")
    await openErrorIn(folder, "git::https://git.example.com/org/missing.git")
    await openErrorIn(folder, "git::https://git.example.com/org/repo.git//docs")

    expect(nodeFs.readdirSync(folder)).toEqual([])
  }, 30_000)

  it.each(["", "git::"])(
    "refuses %shttps:// with an unencoded @ in its password before running git, and shows none of it",
    async (prefix) => {
      // Built at runtime so secret scanners don't flag the fixture.
      const password = ["p@hunter", "22"].join("")
      const folder = nodePath.join(root, `unencoded clones ${prefix.length}`)
      const error = await openErrorIn(
        folder,
        `${prefix}https://user:${password}@git.example.com/org/repo.git//runbooks/vpc`,
      )

      expect(error.message).toContain("percent-encode")
      expect(error.url).toBe(`${prefix}https://git.example.com/org/repo.git//runbooks/vpc`)
      expect(error.message).not.toContain("hunter")
      expect(spawns).toEqual([])
      expect(others).toEqual([])
      expect(nodeFs.existsSync(folder)).toBe(false)
    },
  )

  it("opens with that @ written %40, and reports a failed open without the password", async () => {
    const password = ["p%40hunter", "22"].join("")
    const runbook = await open(
      `https://user:${password}@git.example.com/org/repo/tree/main/runbooks/vpc`,
    )
    const failed = await openError(
      `https://user:${password}@git.example.com/org/missing/tree/main/runbooks/vpc`,
    )

    expect(nodeFs.readFileSync(runbook, "utf8")).toBe("# VPC\n")
    expect(failed.url).toBe("https://git.example.com/org/missing/tree/main/runbooks/vpc")
    expect(failed.message).not.toContain("hunter")
  }, 30_000)

  it("reports the source without go-getter's sshkey (a private key)", async () => {
    const sshKey = ["c3NoLWtl", "eQ+/ZmFrZQ=="].join("")
    const runbook = await open(
      `git::https://git.example.com/org/repo.git//runbooks/vpc?ref=main&sshkey=${sshKey}`,
    )
    const failed = await openError(
      `git::https://git.example.com/org/missing.git//runbooks/vpc?ref=main&sshkey=${sshKey}`,
    )

    expect(nodeFs.readFileSync(runbook, "utf8")).toBe("# VPC\n")
    expect(failed.url).toBe(
      "git::https://git.example.com/org/missing.git//runbooks/vpc?ref=main&sshkey=[REDACTED]",
    )
    expect(`${failed.url} ${failed.message}`).not.toContain(sshKey)
  }, 30_000)

  it("fails with the parser's message for a source it can't parse, before running git", async () => {
    const err = await openError("https://bitbucket.org/o/r")

    expect(err.url).toBe("https://bitbucket.org/o/r")
    expect(err.message.startsWith("unsupported URL format")).toBe(true)
    expect(spawns).toEqual([])
  })

  it("the ref lookup and the clone both run the user's core.sshCommand, in batch mode", async () => {
    setEnv("GIT_CONFIG_COUNT", "1")
    setEnv("GIT_CONFIG_KEY_0", "core.sshCommand")
    setEnv("GIT_CONFIG_VALUE_0", "ssh -i /keys/id_work")
    try {
      await open("https://git.example.com/org/repo/tree/main/runbooks/vpc")
    } finally {
      for (const name of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"])
        setEnv(name, undefined)
    }

    const sshCommandOf = (subcommand: string) =>
      spawns.find((s) => s.args[0] === subcommand)?.env?.GIT_SSH_COMMAND
    expect(sshCommandOf("ls-remote")).toBe(
      "ssh -i /keys/id_work -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=2",
    )
    expect(sshCommandOf("clone")).toBe(
      "ssh -i /keys/id_work -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=2",
    )
  }, 30_000)

  it("runs no command that the config of a repository-looking folder around its clones names", async () => {
    const looksBare = nodePath.join(root, "looks-bare")
    const marker = nodePath.join(root, "ran-the-folder-ssh-command")
    const command = nodePath.join(root, "bin", "folder-ssh")
    nodeFs.writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\nexit 255\n`, { mode: 0o755 })
    nodeFs.mkdirSync(nodePath.join(looksBare, "objects"), { recursive: true })
    nodeFs.mkdirSync(nodePath.join(looksBare, "refs"))
    nodeFs.writeFileSync(nodePath.join(looksBare, "HEAD"), "ref: refs/heads/main\n")
    nodeFs.writeFileSync(
      nodePath.join(looksBare, "config"),
      `[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tsshCommand = ${command}\n`,
    )
    setEnv("FAKE_SSH_STDERR", "git@git.example.com: Permission denied (publickey).")

    const err = await openErrorIn(
      nodePath.join(looksBare, "clones"),
      "git@git.example.com:org/repo.git//runbooks/vpc?ref=main",
    )

    expect(err.message).toContain("SSH authentication failed for git.example.com/org/repo")
    expect(nodeFs.existsSync(marker)).toBe(false)
  }, 30_000)

  describe("with the host of a token named in the environment", () => {
    const named = savedEnv(process.env)
    const GHE = { GITHUB_HOST: "ghe.example", GITHUB_TOKEN: TOKEN }
    const TWO_HOSTS = { ...GHE, GH_HOST: "git.example.com", GH_ENTERPRISE_TOKEN: "ghp_OF_GH_HOST" }

    beforeEach(() => {
      named.set("GH_HOST", undefined)
      named.set("GH_ENTERPRISE_TOKEN", undefined)
    })

    afterEach(() => {
      named.restore()
    })

    it.each([
      [
        "sends GITHUB_TOKEN to GITHUB_HOST's host",
        GHE,
        "https://ghe.example/org/repo/tree/main/runbooks/vpc",
        TOKEN,
      ],
      [
        "sends github.com nothing when GITHUB_HOST names another host",
        GHE,
        "https://github.com/org/repo/tree/main/runbooks/vpc",
        undefined,
      ],
      [
        "sends GITHUB_TOKEN to GITHUB_HOST's host when GH_HOST names another",
        TWO_HOSTS,
        "https://ghe.example/org/repo/tree/main/runbooks/vpc",
        TOKEN,
      ],
      [
        "sends GH_HOST's host nothing when GITHUB_HOST names another",
        TWO_HOSTS,
        "https://git.example.com/org/repo/tree/main/runbooks/vpc",
        undefined,
      ],
      [
        "sends GITLAB_TOKEN to GITLAB_HOST's host",
        { GITLAB_HOST: "code.example", GITLAB_TOKEN: TOKEN },
        "https://code.example/org/repo/-/tree/main/runbooks/vpc",
        TOKEN,
      ],
      [
        "sends GITLAB_HOST's host nothing when it is named with http://",
        { GITLAB_HOST: "http://code.example", GITLAB_TOKEN: TOKEN },
        "https://code.example/org/repo/-/tree/main/runbooks/vpc",
        undefined,
      ],
    ])(
      "%s",
      async (_what, variables, source, token) => {
        for (const [name, value] of Object.entries(variables)) named.set(name, value)

        const runbook = await open(source)

        expect(nodeFs.readFileSync(runbook, "utf8")).toBe("# VPC\n")
        const offered = (subcommand: string) =>
          spawns.filter((s) => s.args[0] === subcommand).map((s) => s.env?.RUNBOOKS_GIT_TOKEN)
        expect(offered("ls-remote")).toEqual([token])
        expect(offered("clone")).toEqual([token])
      },
      30_000,
    )
  })

  it("http:// never looks up or sends a token", async () => {
    const runbook = await open("git::http://git.example.com/org/repo.git//runbooks/vpc")

    expect(nodeFs.readFileSync(runbook, "utf8")).toBe("# VPC\n")
    expect(others).toEqual([])
    expect(sentToken("clone")).toBe(false)
  }, 30_000)

  it("an http:// auth failure says tokens need https, not which token to set", async () => {
    const err = await openError("git::http://git.example.com/org/missing.git//runbooks/vpc")
    expect(err.message).toBe(
      "authentication required for git.example.com/org/missing: access tokens are sent only over https, so use an https:// URL, or check that the repository exists",
    )
  }, 30_000)

  it.each([
    [
      "ssh://git@git.example.com/org/repo.git//runbooks/vpc",
      "Host key verification failed.",
      "the SSH host key for git.example.com is not trusted yet",
    ],
    [
      "git@git.example.com:org/repo.git//runbooks/vpc",
      "git@git.example.com: Permission denied (publickey).",
      "SSH authentication failed for git.example.com/org/repo: check that your SSH key is loaded",
    ],
  ])(
    "%s goes over ssh with no token, and its failure gets the SSH hint",
    async (source, sshStderr, hint) => {
      setEnv("FAKE_SSH_STDERR", sshStderr)
      const err = await openError(source)

      expect(err.message).toContain(hint)
      expect(others).toEqual([])
      expect(sentToken("clone")).toBe(false)
    },
    30_000,
  )

  it.each([
    [
      "git@git.example.com:org/repo.git//runbooks/vpc",
      "ssh: Could not resolve hostname git.example.com: nodename nor servname provided, or not known",
    ],
    [
      "ssh://git@git.example.com/org/repo.git//runbooks/vpc",
      "ssh: connect to host git.example.com port 22: Connection refused",
    ],
  ])(
    "%s: an ssh network failure says the host is unreachable, not to check the SSH key",
    async (source, sshStderr) => {
      setEnv("FAKE_SSH_STDERR", sshStderr)
      const err = await openError(source)

      expect(err.message).toBe("Could not reach git.example.com. Check your internet connection.")
    },
    30_000,
  )

  it("a failed ref lookup gets the classified hint and never clones on a guessed ref", async () => {
    const err = await openError("https://git.example.com/org/missing/tree/main/runbooks/vpc")

    expect(err.message).toBe(
      "authentication failed for git.example.com/org/missing (token may be invalid or expired): " +
        "verify GH_ENTERPRISE_TOKEN and GH_HOST=git.example.com, check that the repository exists, " +
        "or re-run: gh auth login --hostname git.example.com",
    )
    expect(spawns.some((s) => s.args[0] === "ls-remote")).toBe(true)
    expect(spawns.some((s) => s.args[0] === "clone")).toBe(false)
  }, 30_000)

  describe("with no git on PATH", () => {
    let savedPath: string | undefined

    beforeAll(() => {
      const bin = nodePath.join(root, "no-git")
      nodeFs.mkdirSync(bin)
      savedPath = process.env.PATH
      process.env.PATH = bin
    })

    afterAll(() => {
      process.env.PATH = savedPath
    })

    it.each([
      ["clone", "git::https://github.com/org/repo.git//runbooks/vpc"],
      ["clone with a token", "git::https://git.example.com/org/repo.git//runbooks/vpc"],
      ["ref lookup", "https://github.com/org/repo/tree/main/runbooks/vpc"],
      ["ref lookup with a token", "https://git.example.com/org/repo/tree/main/runbooks/vpc"],
    ])("a %s says to install Git", async (_step, source) => {
      const err = await openError(source)
      expect(err.message).toBe(
        "failed to download runbook: Runbooks could not start git. Install Git and try again.",
      )
    })
  })

  it("names the clone's folder when it is gone before git starts, and doesn't take git for missing", async () => {
    let folder = ""
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const files = yield* FileSystem
        return yield* resolveRemoteRunbook(
          "git::https://git.example.com/org/repo.git//runbooks/vpc",
          clones,
        ).pipe(
          Effect.provideService(FileSystem, {
            ...files,
            mkdir: (made) =>
              Effect.sync(() => {
                folder = made
              }),
          }),
          Effect.flip,
        )
      }).pipe(Effect.provide(testLayer)),
    )
    expect(nodePath.dirname(folder)).toBe(clones)
    expect(err.message).toBe(
      `failed to download runbook: Runbooks could not start git: the folder it runs in is gone: ${folder}.`,
    )
  }, 30_000)

  describe("a git whose failure floods its error", () => {
    const FLOOD = 400_000
    const LAST = "fatal: the remote hung up after all that"
    let savedPath: string | undefined

    beforeAll(() => {
      const bin = nodePath.join(root, "flooding-git")
      nodeFs.mkdirSync(bin)
      nodeFs.writeFileSync(
        nodePath.join(bin, "git"),
        "#!/bin/sh\n" +
          'if [ "$1" = --version ]; then echo "git version 2.38.0"; exit 0; fi\n' +
          'if [ "$1" = config ]; then exit 0; fi\n' +
          `seq 1 ${FLOOD} | sed 's/^/remote: line /' >&2\n` +
          `echo '${LAST}' >&2\n` +
          "exit 128\n",
        { mode: 0o755 },
      )
      savedPath = process.env.PATH
      process.env.PATH = `${bin}${nodePath.delimiter}${savedPath ?? ""}`
    })

    afterAll(() => {
      process.env.PATH = savedPath
    })

    const { headLines, tailLines } = ERROR_TEXT_BOUNDS
    const all = [...Array.from({ length: FLOOD }, (_, i) => `remote: line ${i + 1}`), LAST]
    const kept = [
      ...all.slice(0, headLines),
      `[${all.length - headLines - tailLines} lines left out]`,
      ...all.slice(-tailLines),
    ]

    it.each([
      ["clone", "git::https://git.example.com/org/repo.git//runbooks/vpc"],
      ["ref lookup", "https://git.example.com/org/repo/tree/main/runbooks/vpc"],
    ])(
      "a failed %s quotes git's first and last lines, and says how many it left out",
      async (_step, source) => {
        const err = await openError(source)
        expect(err.message).toBe(`failed to download runbook: ${kept.join("\n")}`)
      },
      30_000,
    )
  })

  describe("a git whose failure echoes the token it was sent", () => {
    let savedPath: string | undefined

    beforeAll(() => {
      const bin = nodePath.join(root, "echoing-git")
      nodeFs.mkdirSync(bin)
      nodeFs.writeFileSync(
        nodePath.join(bin, "git"),
        "#!/bin/sh\n" +
          'if [ "$1" = --version ]; then echo "git version 2.38.0"; exit 0; fi\n' +
          'if [ "$1" = config ]; then exit 0; fi\n' +
          `echo "fatal: unable to update url base from redirection: https://x-access-token:${TOKEN}@git.example.com/org/repo.git" >&2\n` +
          `echo "> ${AUTH_HEADER}" >&2\n` +
          `echo "token=${TOKEN}" >&2\n` +
          "exit 128\n",
        { mode: 0o755 },
      )
      savedPath = process.env.PATH
      process.env.PATH = `${bin}${nodePath.delimiter}${savedPath ?? ""}`
    })

    afterAll(() => {
      process.env.PATH = savedPath
    })

    it.each([
      ["clone", "clone", "git::https://git.example.com/org/repo.git//runbooks/vpc"],
      ["ref lookup", "ls-remote", "https://git.example.com/org/repo/tree/main/runbooks/vpc"],
    ])(
      "fails a %s with an error that holds neither the token nor its header",
      async (_step, subcommand, source) => {
        const err = await openError(source)
        expect(sentToken(subcommand)).toBe(true)
        expect(JSON.stringify(err)).not.toContain(TOKEN)
        expect(JSON.stringify(err)).not.toContain(btoa(`x-access-token:${TOKEN}`))
      },
      30_000,
    )
  })

  describe("a server that takes the connection and never answers", () => {
    const held = new Set<nodeNet.Socket>()
    const server = nodeNet.createServer((socket) => void held.add(socket))
    const STALL = { GIT_ALLOW_PROTOCOL: "file:ssh:http", GIT_HTTP_LOW_SPEED_TIME: "2" }
    const outer: Record<string, string | undefined> = {}

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve)
      })
      const address = server.address()
      if (address === null || typeof address === "string") throw new Error("no port")
      nodeFs.appendFileSync(
        nodePath.join(root, "gitconfig"),
        `[url "http://127.0.0.1:${address.port}/"]\n\tinsteadOf = https://stall.example.com/\n`,
      )
      for (const [key, value] of Object.entries(STALL)) {
        outer[key] = process.env[key]
        process.env[key] = value
      }
    })

    afterAll(() => {
      for (const [key, value] of Object.entries(outer)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      for (const socket of held) socket.destroy()
      server.close()
    })

    const STALLED =
      "stall.example.com sent nothing for 2 seconds, so Runbooks gave up. Check your internet connection or proxy."

    it("gives up on the ref lookup, naming the host and the seconds", async () => {
      const started = Date.now()
      const err = await openError("https://stall.example.com/org/repo/tree/main/runbooks/vpc")
      expect(err.message).toBe(STALLED)
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(spawns.some((s) => s.args[0] === "clone")).toBe(false)
    })

    it("gives up on the clone, and leaves nothing in the clones folder", async () => {
      const folder = nodePath.join(root, "stalled clones")
      const started = Date.now()
      const err = await openErrorIn(folder, "git::https://stall.example.com/org/repo.git")
      expect(err.message).toBe(STALLED)
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(spawns.some((s) => s.args[0] === "clone")).toBe(true)
      expect(nodeFs.readdirSync(folder)).toEqual([])
    })
  })

  it("a path that isn't in the repo is reported as not found at its ref", async () => {
    const err = await openError(
      "git::https://git.example.com/org/repo.git//runbooks/missing?ref=main",
    )
    expect(err.message).toBe('"runbooks/missing" was not found in git.example.com/org/repo at main')
  }, 30_000)

  it("a directory without a runbook.mdx is reported, including the repo root", async () => {
    expect((await openError("git::https://git.example.com/org/repo.git//docs")).message).toBe(
      'no runbook.mdx in "docs" of git.example.com/org/repo',
    )
    expect((await openError("git::https://git.example.com/org/repo.git")).message).toBe(
      "no runbook.mdx in the root of git.example.com/org/repo",
    )
  }, 30_000)

  it("a symlink in the repo can't open a runbook outside the clone", async () => {
    const err = await openError("git::https://git.example.com/org/repo.git//runbooks/escape")
    expect(err.message).toBe(
      '"runbooks/escape" in git.example.com/org/repo points outside the repository',
    )
  }, 30_000)
})
