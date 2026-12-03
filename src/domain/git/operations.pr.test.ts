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
import { Effect, Layer } from "effect"
import {
  commitAndPush,
  commitsAheadOfBase,
  createPullRequest,
  createMergeRequest,
} from "./operations.ts"
import type { CreatePullRequestParams } from "./operations.ts"
import { makeTestLayer, makeTestGitHubClient } from "../../test-utils/TestLayer.ts"
import type { CreatePRParams } from "../../services/GitHubClient.ts"
import type { CommitOptions, StatusEntry } from "../../services/GitClient.ts"
import { GitError, GitHubApiError, GitLabApiError } from "../../errors/index.ts"
import { GitCliClientLive } from "../../layers/GitCliClient.ts"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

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
}

const openedPr = (p: CreatePRParams) =>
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
        createMergeRequest: (_token, p) =>
          Effect.sync(() => void steps.push("createMergeRequest")).pipe(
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
          /^Nothing to commit: .*commits on runbook\/122 that main doesn't have are already on origin.*merge request open from runbook\/122.*Git Push/,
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
        createMergeRequest: (_token, p) =>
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
// commitAndPush: commit the clone's changes onto a branch, then push it
// ---------------------------------------------------------------------------

describe("commitAndPush", () => {
  const pushParams = { repoPath: "/repo", branch: "runbook/123", commitMessage: "More changes" }

  const recordingGit = (steps: string[], current: string, status: StatusEntry[]) => ({
    getRemoteUrl: () => Effect.succeed("https://gitlab.com/acme/infra.git"),
    getCurrentBranch: () => Effect.succeed(current),
    status: () => Effect.succeed(status),
    stageAll: () => Effect.sync(() => void steps.push("stageAll")),
    stagePaths: (_repo: string, paths: readonly string[]) =>
      Effect.sync(() => void steps.push(`stagePaths ${paths.join(",")}`)),
    commit: (_repo: string, message: string, options?: CommitOptions) =>
      Effect.sync(
        () =>
          void steps.push(
            options?.paths === undefined
              ? `commit ${message}`
              : `commit ${message} -- ${options.paths.join(",")}`,
          ),
      ),
    push: (_repo: string, _remote: string, branch: string) =>
      Effect.sync(() => void steps.push(`push ${branch}`)),
    getInfo: () =>
      Effect.succeed({ branch: current, refType: "branch" as const, commitSha: "abc1234" }),
  })

  it.each(["github", "gitlab"] as const)(
    "%s: commits the changes made since the PR/MR opened, then pushes its branch",
    async (provider) => {
      const steps: string[] = []
      const logs: string[] = []
      const layer = makeTestLayer({
        git: recordingGit(steps, "runbook/123", [{ path: "new.tf", status: "A" }]),
      })

      await Effect.runPromise(
        commitAndPush("tok", provider, pushParams, (l) => logs.push(l)).pipe(Effect.provide(layer)),
      )

      expect(steps).toEqual(["stageAll", "commit More changes", "push runbook/123"])
      expect(logs).toContain("Committing changes…")
    },
  )

  it("with nothing to commit, pushes the commits already made", async () => {
    const steps: string[] = []
    const logs: string[] = []
    const layer = makeTestLayer({
      git: recordingGit(steps, "runbook/123", [{ path: "sub/", status: "??" }]),
    })

    await Effect.runPromise(
      commitAndPush("tok", "github", pushParams, (l) => logs.push(l)).pipe(Effect.provide(layer)),
    )

    expect(steps).toEqual(["stageAll", "push runbook/123"])
    expect(logs).toContain("No new changes to commit; pushing the existing commits…")
  })

  it("refuses when the clone is on another branch, before staging anything", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: recordingGit(steps, "main", [{ path: "new.tf", status: "A" }]),
    })

    const error = await Effect.runPromise(
      commitAndPush("tok", "github", pushParams).pipe(Effect.flip, Effect.provide(layer)),
    )

    expect(steps).toEqual([])
    expect((error as GitError).stderr).toContain("The clone is on main, not runbook/123")
  })

  it("without a branch, commits on the branch the clone is on and reports the commit", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: recordingGit(steps, "feature", [{ path: "new.tf", status: "A" }]),
    })

    const result = await Effect.runPromise(
      commitAndPush("tok", "github", { repoPath: "/repo", commitMessage: "Add unit" }).pipe(
        Effect.provide(layer),
      ),
    )

    expect(steps).toEqual(["stageAll", "commit Add unit", "push feature"])
    expect(result).toEqual({ branch: "feature", commitSha: "abc1234", committed: true })
  })

  it("refuses a detached HEAD, before staging anything", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: recordingGit(steps, "HEAD", [{ path: "new.tf", status: "A" }]),
    })

    const error = await Effect.runPromise(
      commitAndPush("tok", "github", { repoPath: "/repo", commitMessage: "Add unit" }).pipe(
        Effect.flip,
        Effect.provide(layer),
      ),
    )

    expect(steps).toEqual([])
    expect((error as GitError).stderr).toContain("isn't on a branch")
  })

  it("with paths, stages and commits only those paths", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: recordingGit(steps, "runbook/123", [
        { path: "a.tf", status: "A" },
        { path: "b.tf", status: "M" },
        { path: "c.tf", status: "??" },
      ]),
    })

    const result = await Effect.runPromise(
      commitAndPush("tok", "github", { ...pushParams, paths: ["a.tf", "b.tf"] }).pipe(
        Effect.provide(layer),
      ),
    )

    expect(steps).toEqual([
      "stagePaths a.tf,b.tf",
      "commit More changes -- a.tf,b.tf",
      "push runbook/123",
    ])
    expect(result.committed).toBe(true)
  })

  it("with paths none of which changed, pushes without committing what else is staged", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      // Staged by someone else, and not among the chosen paths.
      git: recordingGit(steps, "runbook/123", [{ path: "other.tf", status: "M" }]),
    })

    const result = await Effect.runPromise(
      commitAndPush("tok", "github", { ...pushParams, paths: [] }).pipe(Effect.provide(layer)),
    )

    expect(steps).toEqual(["push runbook/123"])
    expect(result.committed).toBe(false)
  })

  it("leaves a chosen embedded git repo out, rather than staging it as a broken gitlink", async () => {
    const steps: string[] = []
    const logs: string[] = []
    const layer = makeTestLayer({
      files: { "/repo/vendor/lib/.git": "gitdir: ..." },
      git: recordingGit(steps, "runbook/123", [
        { path: "a.tf", status: "A" },
        { path: "vendor/lib/", status: "??" },
      ]),
    })

    await Effect.runPromise(
      commitAndPush("tok", "github", { ...pushParams, paths: ["a.tf", "vendor/lib/"] }, (l) =>
        logs.push(l),
      ).pipe(Effect.provide(layer)),
    )

    expect(steps).toEqual(["stagePaths a.tf", "commit More changes -- a.tf", "push runbook/123"])
    expect(logs.some((l) => /Skipping 1 embedded git repository.*vendor\/lib/.test(l))).toBe(true)
  })

  it("commits a chosen path staged as a rename together with the path it came from", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: recordingGit(steps, "runbook/123", [
        { path: "new-name.tf", status: "R", origPath: "old-name.tf" },
      ]),
    })

    await Effect.runPromise(
      commitAndPush("tok", "github", { ...pushParams, paths: ["new-name.tf"] }).pipe(
        Effect.provide(layer),
      ),
    )

    expect(steps).toContain("commit More changes -- new-name.tf,old-name.tf")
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

  it("adopts the open pull request: returns it as the result, and leaves its labels alone", async () => {
    const steps: string[] = []
    const logs: string[] = []
    const lookups: unknown[][] = []
    const layer = makeTestLayer({
      git: onOpenBranch(steps),
      github: {
        createPullRequest: () => Effect.fail(prExists),
        findOpenPullRequest: (...args) =>
          Effect.sync(() => {
            lookups.push(args)
            return {
              url: "https://ghe.acme.com/acme/infra/pull/20",
              number: 20,
              branch: "runbook/123",
            }
          }),
        addLabels: () => Effect.sync(() => void steps.push("addLabels")),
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
    })
    expect(steps).toEqual(["push"])
    expect(lookups).toEqual([
      [
        "tok",
        expect.objectContaining({
          owner: "acme",
          repo: "infra",
          baseBranch: "main",
          headBranch: "runbook/123",
        }),
        "ghe.acme.com",
      ],
    ])
    expect(logs).toContain(
      "A pull request from runbook/123 is already open (#20), so the pushed commits updated it instead of opening a new one. Its title, description and labels were left as they are.",
    )
  })

  it("adopts the open merge request on the repo's own instance", async () => {
    const lookups: unknown[] = []
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      gitlab: {
        createMergeRequest: () => Effect.fail(mrExists),
        findOpenMergeRequest: (_token, p) =>
          Effect.sync(() => {
            lookups.push(p)
            return {
              url: "https://gitlab.com/acme/infra/-/merge_requests/7",
              number: 7,
              branch: "runbook/123",
            }
          }),
      },
    })

    const mr = await Effect.runPromise(
      createMergeRequest("tok", params).pipe(Effect.provide(layer)),
    )

    expect(mr).toEqual({
      url: "https://gitlab.com/acme/infra/-/merge_requests/7",
      number: 7,
      branch: "runbook/123",
      alreadyOpen: true,
    })
    expect(lookups).toEqual([
      expect.objectContaining({
        owner: "acme",
        repo: "infra",
        baseBranch: "main",
        headBranch: "runbook/123",
        baseUrl: "https://gitlab.com",
      }),
    ])
  })

  it("marks a newly opened pull request as not already open", async () => {
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    const pr = await Effect.runPromise(createPullRequest("tok", params).pipe(Effect.provide(layer)))

    expect(pr.alreadyOpen).toBe(false)
  })

  it("when no open pull request can be found, says it already exists and that the commits went to its branch", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: onOpenBranch(steps),
      github: {
        // GitHub found one; the lookup doesn't (closed meanwhile, or from a fork).
        findOpenPullRequest: () => Effect.succeed(undefined),
        createPullRequest: () =>
          Effect.fail(
            new GitHubApiError({
              status: 422,
              message:
                '{"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"A pull request already exists for acme:runbook/123."}]}',
            }),
          ),
      },
    })

    const result = await Effect.runPromise(
      createPullRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(steps).toEqual(["push"])
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitHubApiError)
      expect(result.failure.message).toStartWith(
        "A pull request for runbook/123 already exists. The commits were pushed to its branch, so they are part of it now.",
      )
    }
  })

  it("when the open merge request can't be looked up, says it already exists and that the commits went to its branch", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: onOpenBranch(steps),
      gitlab: {
        findOpenMergeRequest: () =>
          Effect.fail(new GitLabApiError({ status: 403, message: "403 Forbidden" })),
        createMergeRequest: () =>
          Effect.fail(
            new GitLabApiError({
              status: 409,
              message:
                '{"message":["Another open merge request already exists for this source branch: !7"]}',
            }),
          ),
      },
    })

    const result = await Effect.runPromise(
      createMergeRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(steps).toEqual(["push"])
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitLabApiError)
      expect(result.failure.message).toStartWith(
        "A merge request for runbook/123 already exists. The commits were pushed to its branch, so they are part of it now.",
      )
      // GitLab's own text still names the open MR.
      expect(result.failure.message).toContain("!7")
    }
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

  it("opens the PR without labels, then adds them exactly once", async () => {
    let prParams: CreatePRParams | undefined
    const labelCalls: unknown[][] = []

    const layer = makeTestLayer({
      git: gitOk,
      github: {
        createPullRequest: (_token, p) => {
          prParams = p
          return openedPr(p)
        },
        addLabels: (...args) => Effect.sync(() => void labelCalls.push(args)),
      },
    })

    const pr = await Effect.runPromise(
      createPullRequest("tok", { ...params, labels: ["enhancement", "terraform"] }).pipe(
        Effect.provide(layer),
      ),
    )

    expect(pr.number).toBe(42)
    expect(prParams).toBeDefined()
    expect(prParams && "labels" in prParams).toBe(false)
    expect(labelCalls).toEqual([["tok", "acme", "infra", 42, ["enhancement", "terraform"]]])
  })

  it("adds the labels on the PR's own host (GitHub Enterprise)", async () => {
    // Without the host, addLabels would POST the GHES token to api.github.com.
    const hosts: Array<string | undefined> = []

    const layer = makeTestLayer({
      git: gitOk,
      github: {
        createPullRequest: (_token, p, host) =>
          Effect.sync(() => void hosts.push(`pulls ${host}`)).pipe(Effect.andThen(openedPr(p))),
        addLabels: (_token, _owner, _repo, _number, _labels, host) =>
          Effect.sync(() => void hosts.push(`labels ${host}`)),
      },
    })

    await Effect.runPromise(
      createPullRequest("tok", {
        ...params,
        labels: ["enhancement"],
        host: "github.example.com",
      }).pipe(Effect.provide(layer)),
    )

    expect(hosts).toEqual(["pulls github.example.com", "labels github.example.com"])
  })

  it("makes no label call when there are no labels", async () => {
    let labelCalls = 0

    const layer = makeTestLayer({
      git: gitOk,
      github: {
        createPullRequest: (_token, p) => openedPr(p),
        addLabels: () => Effect.sync(() => void labelCalls++),
      },
    })

    await Effect.runPromise(
      createPullRequest("tok", { ...params, labels: [] }).pipe(Effect.provide(layer)),
    )

    expect(labelCalls).toBe(0)
  })

  it("still returns the PR when labeling fails, and reports a warning", async () => {
    const logs: string[] = []

    const layer = makeTestLayer({
      git: gitOk,
      github: {
        createPullRequest: (_token, p) => openedPr(p),
        addLabels: () => Effect.fail(new GitHubApiError({ status: 502, message: "Bad Gateway" })),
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
    process.env.GIT_CONFIG_GLOBAL = "/dev/null"
    process.env.GIT_CONFIG_SYSTEM = "/dev/null"

    remote = path.join(tmp, "remote.git")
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
    git(work, "remote", "add", "origin", path.join(tmp, "missing.git"))
    const first = await Effect.runPromise(
      createPullRequest("tok", retryParams).pipe(Effect.result, Effect.provide(layer)),
    )
    expect(first._tag).toBe("Failure")
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("runbook/123")

    // Attempt 2: same branch name, remote fixed, nothing new to stage.
    git(work, "remote", "set-url", "origin", remote)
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

  it("pushes the failed attempt's commit under a new branch name", async () => {
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    // Attempt 1 fails at the push, leaving the change committed on runbook/123.
    git(work, "remote", "add", "origin", path.join(tmp, "missing.git"))
    const first = await Effect.runPromise(
      createPullRequest("tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )
    expect(first._tag).toBe("Failure")

    // Attempt 2: a new name, with nothing left to stage.
    git(work, "remote", "set-url", "origin", remote)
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
    git(work, "remote", "add", "origin", remote)
    git(work, "push", "-u", "origin", "main")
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
      // Points at the open PR's branch and at Git Push.
      expect(stderr).toContain("runbook/123")
      expect(stderr).toContain("Git Push")
    }
    // No second PR, nothing pushed, and HEAD where it was.
    expect(opened).toEqual(["runbook/123"])
    expect(git(remote, "branch", "--list", "runbook/124").trim()).toBe("")
    expect(git(work, "branch", "--list", "runbook/124").trim()).toBe("")
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("runbook/123")
  })

  it("opens the PR on a same-name retry after the push landed but the API call failed", async () => {
    git(work, "remote", "add", "origin", remote)
    git(work, "push", "-u", "origin", "main")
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
    git(work, "remote", "add", "origin", remote)
    git(work, "push", "-u", "origin", "main")
    const head = commitOnHeadBranch()
    git(work, "push", "-u", "origin", "runbook/123")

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
    git(work, "remote", "add", "origin", remote)
    git(work, "push", "-u", "origin", "main")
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
