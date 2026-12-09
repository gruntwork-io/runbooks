/**
 * The PR/MR flow: the shared git half (runGitSteps, reached through
 * createPullRequest and createMergeRequest) and GitHub labeling.
 *
 * The resume tests stub GitClient to pin the step sequence; the last block
 * drives the live GitCliClient against real repositories, because the bug it
 * guards (a retry dying on "a branch named … already exists") only shows up
 * with real git state left behind by a failed attempt.
 */
import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Layer, Option } from "effect"
import {
  commitsAheadOfBase,
  createPullRequest,
  createMergeRequest,
} from "@runbooks/core/domain/git/operations"
import type { CreatePullRequestParams } from "@runbooks/core/domain/git/operations"
import { makeTestLayer, makeTestGitHubClient } from "@runbooks/core/test-utils/TestLayer"
import type { PullRequestParams } from "@runbooks/core/services/ForgeClient"
import {
  GitError,
  GitHubApiError,
  GitLabApiError,
  PullRequestAlreadyOpen,
} from "@runbooks/core/errors"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

// These tests spawn real git/ssh processes, which a loaded full-suite run can
// stall past bun's 5 s default; 30 s matches the other real-git tests.
setDefaultTimeout(30_000)

const params: CreatePullRequestParams = {
  owner: "acme",
  repo: "infra",
  title: "My PR",
  body: "Body",
  baseBranch: "main",
  headBranch: "runbook/123",
  commitMessage: "Changes",
  repoPath: "/repo",
  remoteUrl: "https://github.com/acme/infra.git",
}

const openedPr = (p: PullRequestParams) =>
  Effect.succeed({ url: "https://github.com/acme/infra/pull/42", number: 42, branch: p.headBranch })

// ---------------------------------------------------------------------------
// runGitSteps: guard and resume
// ---------------------------------------------------------------------------

describe("runGitSteps", () => {
  it("resumes on the head branch when HEAD is already on it: no checkout -b, commits what is staged, pushes", async () => {
    const steps: string[] = []
    const logs: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("runbook/123"),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    const pr = await Effect.runPromise(
      createPullRequest("tok", params, (l) => logs.push(l)).pipe(Effect.provide(layer)),
    )

    expect(steps).toEqual(["stageAll", "commit", "push"])
    expect(pr.number).toBe(42)
    expect(logs).toContain("Resuming on existing branch runbook/123…")
  })

  it("on a resumed branch with nothing staged, skips the commit but still pushes", async () => {
    const steps: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("runbook/123"),
        // An embedded repo left out of staging stays untracked; it must not
        // count as something to commit.
        status: () => Effect.succeed([{ path: "sub/", status: "??" }]),
        // The earlier attempt's commit is still ahead of the base.
        hasCommitsNotIn: () => Effect.succeed(true),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    await Effect.runPromise(createPullRequest("tok", params).pipe(Effect.provide(layer)))

    expect(steps).toEqual(["stageAll", "push"])
  })

  it("on a fresh branch, stages before creating the branch, then commits and pushes", async () => {
    const steps: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    await Effect.runPromise(createPullRequest("tok", params).pipe(Effect.provide(layer)))

    expect(steps).toEqual(["stageAll", "createBranch", "commit", "push"])
  })

  it("with nothing staged, measures HEAD against origin's base, else the local base branch", async () => {
    const steps: string[] = []
    const refs: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("runbook/122"),
        status: () => Effect.succeed([]),
        // No origin/main (e.g. origin was never fetched); the local main is behind HEAD.
        hasCommitsNotIn: (_repoPath, ref) =>
          Effect.suspend(() => {
            refs.push(ref)
            return ref.startsWith("refs/remotes/")
              ? Effect.fail(
                  new GitError({ command: "git rev-list", stderr: "bad revision", exitCode: 128 }),
                )
              : Effect.succeed(true)
          }),
        // A failed push's commits: not on origin.
        hasCommitsNotOnRemote: () => Effect.succeed(true),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    await Effect.runPromise(createPullRequest("tok", params).pipe(Effect.provide(layer)))

    expect(refs).toEqual(["refs/remotes/origin/main", "refs/heads/main"])
    expect(steps).toEqual(["stageAll", "createBranch", "push"])
  })

  it("under a new name with nothing staged, refuses commits that are on origin already, before creating the branch", async () => {
    const steps: string[] = []
    const remotes: string[] = []

    const layer = makeTestLayer({
      git: {
        getRemoteUrl: () => Effect.succeed("https://gitlab.com/acme/infra.git"),
        // HEAD is on the branch an MR was opened from.
        getCurrentBranch: () => Effect.succeed("runbook/122"),
        status: () => Effect.succeed([]),
        hasCommitsNotIn: () => Effect.succeed(true),
        hasCommitsNotOnRemote: (_repoPath, remote) =>
          Effect.sync(() => void remotes.push(remote)).pipe(Effect.as(false)),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      gitlab: {
        createPullRequest: (_token, p) =>
          Effect.sync(() => void steps.push("createPullRequest")).pipe(
            Effect.as({
              url: "https://gitlab.com/acme/infra/-/merge_requests/8",
              number: 8,
              branch: p.headBranch,
            }),
          ),
      },
    })

    const result = await Effect.runPromise(
      createMergeRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toMatchObject({
        stderr: expect.stringMatching(
          /^Nothing to commit: .*commits on runbook\/122 that main doesn't have are already on origin.*merge request open from runbook\/122, make them, then run this block again with runbook\/122 as the Branch Name/,
        ),
      })
    }
    expect(remotes).toEqual(["origin"])
    expect(steps).toEqual(["stageAll"])
  })

  it.each([
    ["the base branch", { headBranch: "release-1", baseBranch: "release-1" }],
    ["a protected branch", { headBranch: "main", baseBranch: "develop" }],
  ])("refuses a head branch that is %s before touching git", async (_label, branches) => {
    const steps: string[] = []

    // HEAD is on the requested head branch, i.e. exactly the state in which
    // resuming would otherwise commit and push straight to it.
    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed(branches.headBranch),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: {
        createPullRequest: (_token, p) =>
          Effect.sync(() => void steps.push("createPullRequest")).pipe(Effect.andThen(openedPr(p))),
      },
    })

    const result = await Effect.runPromise(
      createPullRequest("tok", { ...params, ...branches }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toMatchObject({
        stderr: expect.stringContaining(`Refusing to commit to ${branches.headBranch}`),
      })
    }
    expect(steps).toEqual([])
  })

  it("applies the same resume to merge requests", async () => {
    const steps: string[] = []

    const layer = makeTestLayer({
      git: {
        getRemoteUrl: () => Effect.succeed("https://gitlab.com/acme/infra.git"),
        getCurrentBranch: () => Effect.succeed("runbook/123"),
        status: () => Effect.succeed([]),
        hasCommitsNotIn: () => Effect.succeed(true),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      gitlab: {
        createPullRequest: (_token, p) =>
          Effect.succeed({
            url: "https://gitlab.com/acme/infra/-/merge_requests/7",
            number: 7,
            branch: p.headBranch,
          }),
      },
    })

    await Effect.runPromise(createMergeRequest("tok", params).pipe(Effect.provide(layer)))

    expect(steps).toEqual(["stageAll", "push"])
  })
})

// ---------------------------------------------------------------------------
// A PR/MR that is already open for the head branch
// ---------------------------------------------------------------------------

describe("head branch with an open PR/MR", () => {
  // HEAD is still on the branch a PR/MR was opened from (e.g. "Create another"
  // with the same name), so the run resumes and pushes onto that branch.
  const onOpenBranch = (steps: string[]) => ({
    getRemoteUrl: () => Effect.succeed("https://gitlab.com/acme/infra.git"),
    getCurrentBranch: () => Effect.succeed("runbook/123"),
    status: () => Effect.succeed([{ path: "more.tf", status: "A" }]),
    stageAll: () => Effect.void,
    commit: () => Effect.void,
    push: () => Effect.sync(() => void steps.push("push")),
  })

  const prExists = new GitHubApiError({
    status: 422,
    message:
      '{"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"A pull request already exists for acme:runbook/123."}]}',
  })
  const mrExists = new GitLabApiError({
    status: 409,
    message: '{"message":["Another open merge request already exists for this source branch: !7"]}',
  })
  const lookedFor = {
    owner: "acme",
    repo: "infra",
    baseBranch: "main",
    headBranch: "runbook/123",
  }

  // Since 0.34.0 (main's #1602) the app takes the request already open
  // from the branch.
  it("gives the pull request open from the branch, found on the PR's own host, its labels as they are", async () => {
    const steps: string[] = []
    const logs: string[] = []
    const lookups: unknown[] = []
    const layer = makeTestLayer({
      git: onOpenBranch(steps),
      github: {
        createPullRequest: () => Effect.fail(prExists),
        findOpenPullRequest: (token, query, host) =>
          Effect.sync(() => {
            lookups.push({ token, query, host })
            return Option.some({
              url: "https://ghe.acme.com/acme/infra/pull/20",
              number: 20,
              branch: "runbook/123",
            })
          }),
      },
    })

    const pr = await Effect.runPromise(
      createPullRequest("tok", { ...params, labels: ["upgrade"], host: "ghe.acme.com" }, (l) =>
        logs.push(l),
      ).pipe(Effect.provide(layer)),
    )

    expect(pr).toEqual({
      url: "https://ghe.acme.com/acme/infra/pull/20",
      number: 20,
      branch: "runbook/123",
      alreadyOpen: true,
      changed: true,
    })
    expect(steps).toEqual(["push"])
    expect(lookups).toEqual([{ token: "tok", query: lookedFor, host: "ghe.acme.com" }])
    expect(logs).toContain(
      "A pull request from runbook/123 is already open (#20), so the pushed commits updated it instead of opening a new one. Its title, description and labels were left as they are.",
    )
    expect(logs.filter((line) => line.startsWith("Warning"))).toEqual([])
  })

  it("gives the merge request open from the branch, found on the repository's own instance", async () => {
    const lookups: unknown[] = []
    const logs: string[] = []
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      gitlab: {
        createPullRequest: () => Effect.fail(mrExists),
        findOpenPullRequest: (token, query, host) =>
          Effect.sync(() => {
            lookups.push({ token, query, host })
            return Option.some({
              url: "https://gitlab.com/acme/infra/-/merge_requests/7",
              number: 7,
              branch: "runbook/123",
            })
          }),
      },
    })

    const mr = await Effect.runPromise(
      createMergeRequest("tok", params, (l) => logs.push(l)).pipe(Effect.provide(layer)),
    )

    expect(mr).toEqual({
      url: "https://gitlab.com/acme/infra/-/merge_requests/7",
      number: 7,
      branch: "runbook/123",
      alreadyOpen: true,
      changed: true,
    })
    expect(lookups).toEqual([{ token: "tok", query: lookedFor, host: "https://gitlab.com" }])
    expect(logs).toContain(
      "A merge request from runbook/123 is already open (!7), so the pushed commits updated it instead of opening a new one. Its title, description and labels were left as they are.",
    )
  })

  it("says a request open from the branch got nothing new when the run committed nothing and origin had every commit, and still pushes", async () => {
    const steps: string[] = []
    const logs: string[] = []
    const prs = (remoteLacks: boolean) =>
      makeTestLayer({
        git: {
          ...onOpenBranch(steps),
          // Nothing staged, and the branch's commits are ahead of main.
          status: () => Effect.succeed([]),
          hasCommitsNotIn: () => Effect.succeed(true),
          hasCommitsNotOnRemote: () => Effect.succeed(remoteLacks),
        },
        github: {
          createPullRequest: () => Effect.fail(prExists),
          findOpenPullRequest: () =>
            Effect.succeedSome({
              url: "https://github.com/acme/infra/pull/20",
              number: 20,
              branch: "runbook/123",
            }),
        },
      })
    const unchanged = await Effect.runPromise(
      createPullRequest("tok", params, (l) => logs.push(l)).pipe(Effect.provide(prs(false))),
    )
    expect(unchanged).toEqual({
      url: "https://github.com/acme/infra/pull/20",
      number: 20,
      branch: "runbook/123",
      alreadyOpen: true,
      changed: false,
    })
    expect(steps).toEqual(["push"])
    expect(logs).toContain(
      "A pull request from runbook/123 is already open (#20), and this run had no new changes to commit and no commits to push, so it is as it was.",
    )
    // Commits a failed push left, which origin lacks, are a change.
    const pushed = await Effect.runPromise(
      createPullRequest("tok", params).pipe(Effect.provide(prs(true))),
    )
    expect(pushed.changed).toBe(true)
  })

  it("marks a request it opened as not already open, and looks for none", async () => {
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    const pr = await Effect.runPromise(createPullRequest("tok", params).pipe(Effect.provide(layer)))

    expect(pr.alreadyOpen).toBe(false)
  })

  it("fails with PullRequestAlreadyOpen, NotFound, when none open from the branch of the repository into the base is found, keeping the provider's words", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: onOpenBranch(steps),
      github: {
        createPullRequest: () => Effect.fail(prExists),
        findOpenPullRequest: () => Effect.succeed(Option.none()),
      },
    })

    const result = await Effect.runPromise(
      createPullRequest("tok", params).pipe(Effect.flip, Effect.provide(layer)),
    )

    expect(steps).toEqual(["push"])
    expect(result).toEqual(
      new PullRequestAlreadyOpen({ refusal: prExists.message, lookup: { _tag: "NotFound" } }),
    )
  })

  it("fails with PullRequestAlreadyOpen, Failed, with the lookup's error, when the open merge request can't be looked up", async () => {
    const refused = new GitLabApiError({ status: 403, message: "403 Forbidden" })
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      gitlab: {
        createPullRequest: () => Effect.fail(mrExists),
        findOpenPullRequest: () => Effect.fail(refused),
      },
    })

    const result = await Effect.runPromise(
      createMergeRequest("tok", params).pipe(Effect.flip, Effect.provide(layer)),
    )

    expect(result).toEqual(
      new PullRequestAlreadyOpen({
        refusal: mrExists.message,
        lookup: { _tag: "Failed", error: refused },
      }),
    )
  })

  it("looks for no open request on any other 422", async () => {
    const lookups: unknown[] = []
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      github: {
        createPullRequest: () =>
          Effect.fail(
            new GitHubApiError({ status: 422, message: "Validation Failed: base is invalid" }),
          ),
        findOpenPullRequest: () => Effect.sync(() => (lookups.push("looked"), Option.none())),
      },
    })

    await Effect.runPromise(
      createPullRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(lookups).toEqual([])
  })

  it("leaves other API failures as they are", async () => {
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      github: {
        createPullRequest: () =>
          Effect.fail(
            new GitHubApiError({ status: 422, message: "Validation Failed: base is invalid" }),
          ),
      },
    })

    const result = await Effect.runPromise(
      createPullRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { message: "Validation Failed: base is invalid" },
    })
  })
})

// ---------------------------------------------------------------------------
// createPullRequest: labels
// ---------------------------------------------------------------------------

describe("createPullRequest labels", () => {
  const gitOk = {
    status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
    createBranch: () => Effect.void,
    stageAll: () => Effect.void,
    commit: () => Effect.void,
    push: () => Effect.void,
  }

  it("asks for the pull request with its labels, on the PR's own host (GitHub Enterprise)", async () => {
    // Without the host, the labels' request would take the GHES token to api.github.com.
    const asked: Array<{ labels: ReadonlyArray<string> | undefined; host: string | undefined }> = []

    const layer = makeTestLayer({
      git: gitOk,
      github: {
        createPullRequest: (_token, p, host) =>
          Effect.sync(() => void asked.push({ labels: p.labels, host })).pipe(
            Effect.andThen(openedPr(p)),
          ),
      },
    })

    await Effect.runPromise(
      createPullRequest("tok", {
        ...params,
        labels: ["enhancement", "terraform"],
        host: "github.example.com",
      }).pipe(Effect.provide(layer)),
    )

    expect(asked).toEqual([{ labels: ["enhancement", "terraform"], host: "github.example.com" }])
  })

  it("still returns the PR when GitHub refuses its labels, and reports a warning", async () => {
    const logs: string[] = []

    const layer = makeTestLayer({
      git: gitOk,
      github: {
        createPullRequest: (_token, p) =>
          Effect.map(openedPr(p), (pr) => ({ ...pr, labelsRefused: "Bad Gateway" })),
      },
    })

    const result = await Effect.runPromise(
      createPullRequest("tok", { ...params, labels: ["enhancement"] }, (l) => logs.push(l)).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result._tag).toBe("Success")
    if (result._tag === "Success") {
      expect(result.success.url).toBe("https://github.com/acme/infra/pull/42")
    }
    expect(logs).toContain(
      "Warning: PR #42 was created but labels could not be applied: Bad Gateway",
    )
  })

  it("reports no warning when GitHub takes the labels", async () => {
    const logs: string[] = []

    const layer = makeTestLayer({
      git: gitOk,
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    await Effect.runPromise(
      createPullRequest("tok", { ...params, labels: ["enhancement"] }, (l) => logs.push(l)).pipe(
        Effect.provide(layer),
      ),
    )

    expect(logs.filter((l) => l.startsWith("Warning:"))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Real git: a retry after a failed push
// ---------------------------------------------------------------------------

/** Run git with deterministic config, independent of the machine's. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: ["pipe", "pipe", "pipe"] },
  ).toString()
}

describe("createPullRequest retry (real git)", () => {
  let tmp: string
  let work: string
  let remote: string
  /** `remote` as a hosted remote: Runbooks refuses to push to one on this machine. */
  let hosted: string
  /** Stands in for ssh to the host: runs the command git asks the remote to run, here. */
  let fakeSsh: string

  // git (the helper above and the live GitCliClient alike) runs with a
  // sandboxed HOME and no global or system config.
  const SANDBOX_VARS = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const
  const originalEnv: Record<string, string | undefined> = {}

  // The head branch of each PR the stubbed GitHub API opened, in order.
  let opened: string[] = []
  // Makes the next PR call fail, as a flaky API would, after the push.
  let failNextPr = false

  // Live git and filesystem; only the GitHub API is stubbed. validateToken is
  // left unconfigured, so the commit uses the repo's own identity below.
  const layer = Layer.mergeAll(
    GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
    NodeFileSystemLive,
    makeTestGitHubClient({
      createPullRequest: (_token, p) =>
        Effect.suspend(() => {
          if (failNextPr) {
            failNextPr = false
            return Effect.fail(new GitHubApiError({ status: 502, message: "Bad Gateway" }))
          }
          opened.push(p.headBranch)
          return openedPr(p)
        }),
    }),
  )

  beforeEach(() => {
    opened = []
    failNextPr = false
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-pr-retry-"))
    for (const name of SANDBOX_VARS) originalEnv[name] = process.env[name]
    const home = path.join(tmp, "home")
    fs.mkdirSync(home)
    process.env.HOME = home
    fakeSsh = path.join(tmp, "ssh")
    fs.writeFileSync(fakeSsh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "git ${last#git-}"\n', {
      mode: 0o755,
    })
    const globalConfig = path.join(tmp, "gitconfig")
    fs.writeFileSync(globalConfig, `[core]\n\tsshCommand = ${fakeSsh}\n`)
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"

    remote = path.join(tmp, "remote.git")
    hosted = `ssh://runbooks.test${remote}`
    work = path.join(tmp, "work")
    fs.mkdirSync(work)
    git(tmp, "init", "--bare", remote)
    git(work, "init")
    git(work, "config", "user.name", "Test")
    git(work, "config", "user.email", "test@example.com")
    git(work, "config", "commit.gpgsign", "false")
    fs.writeFileSync(path.join(work, "README.md"), "hello\n")
    git(work, "add", "README.md")
    git(work, "commit", "-m", "initial")
  })

  afterEach(() => {
    for (const name of SANDBOX_VARS) {
      if (originalEnv[name] === undefined) delete process.env[name]
      else process.env[name] = originalEnv[name]
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it("resumes on the branch a failed push left behind and pushes it", async () => {
    const retryParams = { ...params, repoPath: work }
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    // Attempt 1: origin points nowhere, so the push fails after the branch was
    // created and the change committed on it.
    git(work, "remote", "add", "origin", `ssh://runbooks.test${path.join(tmp, "missing.git")}`)
    const first = await Effect.runPromise(
      createPullRequest("tok", retryParams).pipe(Effect.result, Effect.provide(layer)),
    )
    expect(first._tag).toBe("Failure")
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("runbook/123")

    // Attempt 2: same branch name, remote fixed, nothing new to stage.
    git(work, "remote", "set-url", "origin", hosted)
    const logs: string[] = []
    const second = await Effect.runPromise(
      createPullRequest("tok", retryParams, (l) => logs.push(l)).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(second).toMatchObject({ _tag: "Success", success: { number: 42 } })
    expect(logs).toContain("Resuming on existing branch runbook/123…")
    // The commit from attempt 1 reached the remote.
    expect(git(remote, "show", "--name-only", "--format=", "runbook/123").trim()).toBe(
      "generated.tf",
    )
  })

  it("commits and pushes a repository with no commit yet whose branch already has the head branch's name", async () => {
    // `git init`, then the branch HEAD names is the head branch: nothing to resume, nothing to create.
    const fresh = path.join(tmp, "fresh")
    fs.mkdirSync(fresh)
    git(fresh, "init")
    git(fresh, "checkout", "-b", "runbook/123")
    git(fresh, "config", "user.name", "Test")
    git(fresh, "config", "user.email", "test@example.com")
    git(fresh, "remote", "add", "origin", hosted)
    fs.writeFileSync(path.join(fresh, "generated.tf"), "resource {}\n")

    const outcome = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: fresh }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(outcome).toMatchObject({ _tag: "Success", success: { number: 42 } })
    expect(opened).toEqual(["runbook/123"])
    expect(git(remote, "show", "--name-only", "--format=", "runbook/123").trim()).toBe(
      "generated.tf",
    )
    expect(git(fresh, "symbolic-ref", "--short", "HEAD").trim()).toBe("runbook/123")
  })

  it("pushes the failed attempt's commit under a new branch name", async () => {
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    // Attempt 1 fails at the push, leaving the change committed on runbook/123.
    git(work, "remote", "add", "origin", `ssh://runbooks.test${path.join(tmp, "missing.git")}`)
    const first = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )
    expect(first._tag).toBe("Failure")

    // Attempt 2: a new name, with nothing left to stage.
    git(work, "remote", "set-url", "origin", hosted)
    const logs: string[] = []
    const second = await Effect.runPromise(
      createPullRequest("tok", { ...params, headBranch: "runbook/124", repoPath: work }, (l) =>
        logs.push(l),
      ).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(second).toMatchObject({
      _tag: "Success",
      success: { number: 42, branch: "runbook/124" },
    })
    expect(logs).toContain("No new changes to commit; pushing the existing commits…")
    expect(git(remote, "show", "--name-only", "--format=", "runbook/124").trim()).toBe(
      "generated.tf",
    )
  })

  it("after a PR was opened, refuses a new branch name with nothing new instead of repeating its commits", async () => {
    git(work, "remote", "add", "origin", hosted)
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "main")
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    // Attempt 1 succeeds: runbook/123 is pushed and its PR opened. HEAD stays
    // on runbook/123.
    const first = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )
    expect(first).toMatchObject({ _tag: "Success", success: { branch: "runbook/123" } })

    // "Create another" fills in a new name; nothing changed since.
    const second = await Effect.runPromise(
      createPullRequest("tok", { ...params, headBranch: "runbook/124", repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(second._tag).toBe("Failure")
    if (second._tag === "Failure") {
      expect(second.failure).toBeInstanceOf(GitError)
      const stderr = (second.failure as GitError).stderr
      expect(stderr).toStartWith("Nothing to commit")
      expect(stderr).toContain("already on origin")
      // Says to run the block again with the open PR's branch.
      expect(stderr).toContain("run this block again with runbook/123 as the Branch Name")
      expect(stderr).not.toContain("Git Push")
    }
    // No second PR, nothing pushed, and HEAD where it was.
    expect(opened).toEqual(["runbook/123"])
    expect(git(remote, "branch", "--list", "runbook/124").trim()).toBe("")
    expect(git(work, "branch", "--list", "runbook/124").trim()).toBe("")
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("runbook/123")
  })

  it("opens the PR on a same-name retry after the push landed but the API call failed", async () => {
    git(work, "remote", "add", "origin", hosted)
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "main")
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    // Attempt 1: the push lands on origin, then opening the PR fails.
    failNextPr = true
    const first = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )
    expect(first._tag).toBe("Failure")
    expect(git(remote, "show", "--name-only", "--format=", "runbook/123").trim()).toBe(
      "generated.tf",
    )

    // Attempt 2, same name: nothing to commit and nothing unpushed, yet the PR
    // still has to be opened.
    const second = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(second).toMatchObject({ _tag: "Success", success: { branch: "runbook/123" } })
    expect(opened).toEqual(["runbook/123"])
  })

  // Commits made on the head branch outside this flow (e.g. a runbook step that
  // saves progress), with a clean working tree.
  const commitOnHeadBranch = () => {
    git(work, "checkout", "-q", "-b", "runbook/123")
    for (const name of ["a.tf", "b.tf"]) {
      fs.writeFileSync(path.join(work, name), "resource {}\n")
      git(work, "add", name)
      git(work, "commit", "-q", "-m", `add ${name}`)
    }
    return git(work, "rev-parse", "HEAD").trim()
  }

  it("opens the PR from commits already pushed to the head branch, without an empty commit", async () => {
    git(work, "remote", "add", "origin", hosted)
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "main")
    const head = commitOnHeadBranch()
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "runbook/123")

    const logs: string[] = []
    const result = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }, (l) => logs.push(l)).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result).toMatchObject({ _tag: "Success", success: { branch: "runbook/123" } })
    expect(opened).toEqual(["runbook/123"])
    expect(logs).toContain("No new changes to commit; pushing the existing commits…")
    expect(git(work, "rev-parse", "HEAD").trim()).toBe(head)
    expect(git(remote, "rev-parse", "runbook/123").trim()).toBe(head)
  })

  it("pushes commits on the head branch that never reached origin, without an empty commit", async () => {
    git(work, "remote", "add", "origin", hosted)
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "main")
    const head = commitOnHeadBranch()

    const result = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result).toMatchObject({ _tag: "Success", success: { branch: "runbook/123" } })
    expect(git(work, "rev-parse", "HEAD").trim()).toBe(head)
    expect(git(remote, "rev-parse", "runbook/123").trim()).toBe(head)
  })

  it("commitsAheadOfBase counts HEAD's commits over origin's base, else the local base, else 0", async () => {
    const count = (base: string) =>
      Effect.runPromise(commitsAheadOfBase(work, base).pipe(Effect.provide(layer)))

    // No origin/main yet: measured against the local main.
    commitOnHeadBranch()
    expect(await count("main")).toBe(2)

    // origin/main ahead of the local main: origin's copy is the one measured.
    git(work, "remote", "add", "origin", remote)
    git(work, "push", "origin", "runbook/123:main")
    git(work, "fetch", "-q", "origin")
    expect(await count("main")).toBe(0)

    expect(await count("no-such-branch")).toBe(0)
  })

  it("with nothing new, fails with nothing to commit before creating the branch", async () => {
    // origin's main is the same commit as HEAD: there is nothing for a PR.
    git(work, "remote", "add", "origin", remote)
    git(work, "push", "origin", "main")
    git(work, "fetch", "origin")

    const result = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toMatchObject({ stderr: expect.stringContaining("Nothing to commit") })
    }
    // HEAD stayed put, so the next attempt starts from the same place.
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main")
    expect(git(work, "branch", "--list", "runbook/123").trim()).toBe("")
  })
})
