import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Layer, Option } from "effect"
import { commitsAheadOfBase, openRequest } from "@runbooks/core/domain/git/operations"
import type { CreatePullRequestParams } from "@runbooks/core/domain/git/operations"
import {
  makeTestLayer,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import type { PullRequestParams } from "@runbooks/core/services/ForgeClient"
import {
  GitError,
  GitHubApiError,
  GitLabApiError,
  OpenRequestExists,
  PullRequestAlreadyOpen,
} from "@runbooks/core/errors"
import { REAL_GIT_TEST_TIMEOUT_MS } from "@runbooks/core/test-utils/realProcessTimeout"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

setDefaultTimeout(REAL_GIT_TEST_TIMEOUT_MS)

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
      openRequest("github", "tok", params, (l) => logs.push(l)).pipe(Effect.provide(layer)),
    )

    expect(steps).toEqual(["stageAll", "commit", "push"])
    expect(pr.number).toBe(42)
    expect(logs).toContain("runbook/123 is already checked out, so this run adds to it…")
  })

  it.each([
    { staged: [{ path: "new.tf", status: "A" }], expected: ["commit", "committed", "push"] },
    { staged: [], expected: ["push"] },
  ])("says it has committed before the push, and only if it did", async ({ staged, expected }) => {
    const steps: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("runbook/123"),
        status: () => Effect.succeed([...staged]),
        hasRef: () => Effect.succeed(true),
        hasCommitsNotIn: () => Effect.succeed(true),
        stageAll: () => Effect.void,
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    await Effect.runPromise(
      openRequest("github", "tok", params, undefined, () => steps.push("committed")).pipe(
        Effect.provide(layer),
      ),
    )

    expect<unknown>(steps).toEqual(expected)
  })

  it("on a resumed branch with nothing staged, skips the commit but still pushes", async () => {
    const steps: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("runbook/123"),
        status: () => Effect.succeed([{ path: "sub/", status: "??" }]),
        hasRef: () => Effect.succeed(true),
        hasCommitsNotIn: () => Effect.succeed(true),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    await Effect.runPromise(openRequest("github", "tok", params).pipe(Effect.provide(layer)))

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

    await Effect.runPromise(openRequest("github", "tok", params).pipe(Effect.provide(layer)))

    expect(steps).toEqual(["stageAll", "createBranch", "commit", "push"])
  })

  it("with nothing staged, measures HEAD against the local base branch where origin has none", async () => {
    const steps: string[] = []
    const refs: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("runbook/122"),
        status: () => Effect.succeed([]),
        hasRef: (_repoPath, ref) => Effect.succeed(ref === "refs/heads/main"),
        hasCommitsNotIn: (_repoPath, ref) => Effect.sync(() => refs.push(ref) > 0),
        hasCommitsNotOnRemote: () => Effect.succeed(true),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    await Effect.runPromise(openRequest("github", "tok", params).pipe(Effect.provide(layer)))

    expect(refs).toEqual(["refs/heads/main"])
    expect(steps).toEqual(["stageAll", "createBranch", "push"])
  })

  it("under a new name with nothing staged, refuses commits that are on origin already, before creating the branch", async () => {
    const steps: string[] = []
    const remotes: string[] = []

    const layer = makeTestLayer({
      git: {
        getRemoteUrl: () => Effect.succeed("https://gitlab.com/acme/infra.git"),
        getCurrentBranch: () => Effect.succeed("runbook/122"),
        status: () => Effect.succeed([]),
        hasRef: () => Effect.succeed(true),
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
      openRequest("gitlab", "tok", params).pipe(Effect.result, Effect.provide(layer)),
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
      openRequest("github", "tok", { ...params, ...branches }).pipe(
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
        hasRef: () => Effect.succeed(true),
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

    await Effect.runPromise(openRequest("gitlab", "tok", params).pipe(Effect.provide(layer)))

    expect(steps).toEqual(["stageAll", "push"])
  })
})

describe("head branch with an open PR/MR", () => {
  const onOpenBranch = (steps: string[]) => ({
    getRemoteUrl: () => Effect.succeed("https://gitlab.com/acme/infra.git"),
    getCurrentBranch: () => Effect.succeed("runbook/123"),
    status: () => Effect.succeed([{ path: "more.tf", status: "A" }]),
    stageAll: () => Effect.void,
    commit: () => Effect.void,
    push: () => Effect.sync(() => void steps.push("push")),
  })

  const prExists = new OpenRequestExists({
    refusal:
      '{"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"A pull request already exists for acme:runbook/123."}]}',
  })
  const mrExists = new OpenRequestExists({
    refusal: '{"message":["Another open merge request already exists for this source branch: !7"]}',
  })
  const lookedFor = {
    owner: "acme",
    repo: "infra",
    baseBranch: "main",
    headBranch: "runbook/123",
  }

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
      openRequest("github", "tok", { ...params, labels: ["upgrade"], host: "ghe.acme.com" }, (l) =>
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
      openRequest("gitlab", "tok", params, (l) => logs.push(l)).pipe(Effect.provide(layer)),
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
          status: () => Effect.succeed([]),
          hasRef: () => Effect.succeed(true),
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
      openRequest("github", "tok", params, (l) => logs.push(l)).pipe(Effect.provide(prs(false))),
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
    const pushed = await Effect.runPromise(
      openRequest("github", "tok", params).pipe(Effect.provide(prs(true))),
    )
    expect(pushed.changed).toBe(true)
  })

  it("marks a request it opened as not already open, and looks for none", async () => {
    const layer = makeTestLayer({
      git: onOpenBranch([]),
      github: { createPullRequest: (_token, p) => openedPr(p) },
    })

    const pr = await Effect.runPromise(
      openRequest("github", "tok", params).pipe(Effect.provide(layer)),
    )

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
      openRequest("github", "tok", params).pipe(Effect.flip, Effect.provide(layer)),
    )

    expect(steps).toEqual(["push"])
    expect(result).toEqual(
      new PullRequestAlreadyOpen({ refusal: prExists.refusal, lookup: { _tag: "NotFound" } }),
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
      openRequest("gitlab", "tok", params).pipe(Effect.flip, Effect.provide(layer)),
    )

    expect(result).toEqual(
      new PullRequestAlreadyOpen({
        refusal: mrExists.refusal,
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
      openRequest("github", "tok", params).pipe(Effect.result, Effect.provide(layer)),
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
      openRequest("github", "tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { message: "Validation Failed: base is invalid" },
    })
  })
})

describe("createPullRequest labels", () => {
  const gitOk = {
    getCurrentBranch: () => Effect.succeed("main"),
    status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
    createBranch: () => Effect.void,
    stageAll: () => Effect.void,
    commit: () => Effect.void,
    push: () => Effect.void,
  }

  it("asks for the pull request with its labels, on the PR's own host (GitHub Enterprise)", async () => {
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
      openRequest("github", "tok", {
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
      openRequest("github", "tok", { ...params, labels: ["enhancement"] }, (l) =>
        logs.push(l),
      ).pipe(Effect.result, Effect.provide(layer)),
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
      openRequest("github", "tok", { ...params, labels: ["enhancement"] }, (l) =>
        logs.push(l),
      ).pipe(Effect.provide(layer)),
    )

    expect(logs.filter((l) => l.startsWith("Warning:"))).toEqual([])
  })
})

describe("createPullRequest retry (real git)", () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    }).toString()

  let tmp: string
  let work: string
  let remote: string
  let hosted: string
  let fakeSsh: string

  const SANDBOX_VARS = ["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const
  const originalEnv: Record<string, string | undefined> = {}

  let opened: string[] = []
  let failNextPr = false

  const layer = Layer.mergeAll(
    GitCliClientLive.pipe(Layer.provide(ChildProcessSpawnerLive)),
    NodeFileSystemLive,
    makeTestGitLabClient(),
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

  it("leaves a folder with a .git entry that git takes for no repository out of the commit", async () => {
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")
    const half = path.join(work, "modules", "half")
    fs.mkdirSync(path.join(half, ".git"), { recursive: true })
    fs.writeFileSync(path.join(half, ".git", "HEAD"), "")
    fs.mkdirSync(path.join(half, "src"))
    fs.writeFileSync(path.join(half, "src", "main.tf"), "resource {}\n")
    git(work, "remote", "add", "origin", hosted)

    const logs: string[] = []
    await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }, (l) => logs.push(l)).pipe(
        Effect.provide(layer),
      ),
    )

    expect(logs).toContain(
      "Skipping 1 embedded git repository (cloned into the workspace; not committed as submodules): modules/half",
    )
    expect(git(remote, "show", "--name-only", "--format=", "runbook/123").trim()).toBe(
      "generated.tf",
    )
  })

  const halfClone = (folder: string) => {
    fs.mkdirSync(path.join(folder, ".git"), { recursive: true })
    fs.writeFileSync(path.join(folder, ".git", "HEAD"), "")
  }

  it("commits the changes under a folder with a .git in which the repository tracks a file", async () => {
    const modules = path.join(work, "modules")
    fs.mkdirSync(modules)
    fs.writeFileSync(path.join(modules, "vpc.tf"), "# vpc\n")
    fs.writeFileSync(path.join(modules, "b.tf"), "# b\n")
    git(work, "add", "modules")
    git(work, "commit", "-m", "add modules")
    halfClone(modules)
    fs.writeFileSync(path.join(modules, "vpc.tf"), "# changed\n")
    fs.writeFileSync(path.join(modules, "new.tf"), "# new\n")
    fs.renameSync(path.join(modules, "b.tf"), path.join(modules, "renamed.tf"))
    const half = path.join(modules, "half")
    halfClone(half)
    fs.writeFileSync(path.join(half, "main.tf"), "resource {}\n")
    git(work, "remote", "add", "origin", hosted)

    const logs: string[] = []
    await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }, (l) => logs.push(l)).pipe(
        Effect.provide(layer),
      ),
    )

    expect(logs).toContain(
      "Skipping 1 embedded git repository (cloned into the workspace; not committed as submodules): modules/half",
    )
    expect(
      git(remote, "show", "--name-status", "--no-renames", "--format=", "runbook/123").trim(),
    ).toBe("D\tmodules/b.tf\nA\tmodules/new.tf\nA\tmodules/renamed.tf\nM\tmodules/vpc.tf")
  })

  it("says nothing changed when the only change is a folder with a .git entry", async () => {
    const half = path.join(work, "half")
    halfClone(half)
    fs.writeFileSync(path.join(half, "main.tf"), "resource {}\n")
    git(work, "remote", "add", "origin", hosted)

    const result = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(
        Effect.provide(layer),
        Effect.result,
      ),
    )

    expect(result).toMatchObject({
      failure: {
        stderr:
          "Nothing to commit: no files changed, and there are no commits that main doesn't already have.",
      },
    })
  })

  it("commits a submodule's new commit", async () => {
    const dep = path.join(work, "dep")
    git(work, "init", dep)
    git(dep, "config", "user.name", "Test")
    git(dep, "config", "user.email", "test@example.com")
    git(dep, "commit", "--allow-empty", "-m", "first")
    git(work, "add", "dep")
    git(work, "commit", "-m", "add dep")
    git(dep, "commit", "--allow-empty", "-m", "second")
    git(work, "remote", "add", "origin", hosted)

    await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(Effect.provide(layer)),
    )

    expect(git(remote, "rev-parse", "runbook/123:dep")).toBe(git(dep, "rev-parse", "HEAD"))
  })

  it("resumes on the branch a failed push left behind and pushes it", async () => {
    const retryParams = { ...params, repoPath: work }
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    git(work, "remote", "add", "origin", `ssh://runbooks.test${path.join(tmp, "missing.git")}`)
    const first = await Effect.runPromise(
      openRequest("github", "tok", retryParams).pipe(Effect.result, Effect.provide(layer)),
    )
    expect(first._tag).toBe("Failure")
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("runbook/123")

    git(work, "remote", "set-url", "origin", hosted)
    const logs: string[] = []
    const second = await Effect.runPromise(
      openRequest("github", "tok", retryParams, (l) => logs.push(l)).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(second).toMatchObject({ _tag: "Success", success: { number: 42 } })
    expect(logs).toContain("runbook/123 is already checked out, so this run adds to it…")
    expect(git(remote, "show", "--name-only", "--format=", "runbook/123").trim()).toBe(
      "generated.tf",
    )
  })

  it("commits and pushes a repository with no commit yet whose branch already has the head branch's name", async () => {
    const fresh = path.join(tmp, "fresh")
    fs.mkdirSync(fresh)
    git(fresh, "init")
    git(fresh, "checkout", "-b", "runbook/123")
    git(fresh, "config", "user.name", "Test")
    git(fresh, "config", "user.email", "test@example.com")
    git(fresh, "remote", "add", "origin", hosted)
    fs.writeFileSync(path.join(fresh, "generated.tf"), "resource {}\n")

    const outcome = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: fresh }).pipe(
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

    git(work, "remote", "add", "origin", `ssh://runbooks.test${path.join(tmp, "missing.git")}`)
    const first = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )
    expect(first._tag).toBe("Failure")

    git(work, "remote", "set-url", "origin", hosted)
    const logs: string[] = []
    const second = await Effect.runPromise(
      openRequest("github", "tok", { ...params, headBranch: "runbook/124", repoPath: work }, (l) =>
        logs.push(l),
      ).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(second).toMatchObject({
      _tag: "Success",
      success: { number: 42, branch: "runbook/124" },
    })
    expect(logs).toContain(
      "Nothing new to commit, but the commits already on this branch aren't on origin yet, so this run pushes them…",
    )
    expect(git(remote, "show", "--name-only", "--format=", "runbook/124").trim()).toBe(
      "generated.tf",
    )
  })

  it("after a PR was opened, refuses a new branch name with nothing new instead of repeating its commits", async () => {
    git(work, "remote", "add", "origin", hosted)
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "main")
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    const first = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )
    expect(first).toMatchObject({ _tag: "Success", success: { branch: "runbook/123" } })

    const second = await Effect.runPromise(
      openRequest("github", "tok", { ...params, headBranch: "runbook/124", repoPath: work }).pipe(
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
      expect(stderr).toContain("run this block again with runbook/123 as the Branch Name")
      expect(stderr).not.toContain("Git Push")
    }
    expect(opened).toEqual(["runbook/123"])
    expect(git(remote, "branch", "--list", "runbook/124").trim()).toBe("")
    expect(git(work, "branch", "--list", "runbook/124").trim()).toBe("")
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("runbook/123")
  })

  it("opens the PR on a same-name retry after the push landed but the API call failed", async () => {
    git(work, "remote", "add", "origin", hosted)
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "main")
    fs.writeFileSync(path.join(work, "generated.tf"), "resource {}\n")

    failNextPr = true
    const first = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )
    expect(first._tag).toBe("Failure")
    expect(git(remote, "show", "--name-only", "--format=", "runbook/123").trim()).toBe(
      "generated.tf",
    )

    const second = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(second).toMatchObject({ _tag: "Success", success: { branch: "runbook/123" } })
    expect(opened).toEqual(["runbook/123"])
  })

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
      openRequest("github", "tok", { ...params, repoPath: work }, (l) => logs.push(l)).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result).toMatchObject({ _tag: "Success", success: { branch: "runbook/123" } })
    expect(opened).toEqual(["runbook/123"])
    expect(logs).toContain(
      "Nothing new to commit, and the commits on this branch are already on origin…",
    )
    expect(git(work, "rev-parse", "HEAD").trim()).toBe(head)
    expect(git(remote, "rev-parse", "runbook/123").trim()).toBe(head)
  })

  it("pushes commits on the head branch that never reached origin, without an empty commit", async () => {
    git(work, "remote", "add", "origin", hosted)
    git(work, "-c", `core.sshCommand=${fakeSsh}`, "push", "-u", "origin", "main")
    const head = commitOnHeadBranch()

    const result = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(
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

    commitOnHeadBranch()
    expect(await count("main")).toBe(2)

    git(work, "remote", "add", "origin", remote)
    git(work, "push", "origin", "runbook/123:main")
    git(work, "fetch", "-q", "origin")
    expect(await count("main")).toBe(0)

    expect(await count("no-such-branch")).toBe(0)
  })

  it("with nothing new, fails with nothing to commit before creating the branch", async () => {
    git(work, "remote", "add", "origin", remote)
    git(work, "push", "origin", "main")
    git(work, "fetch", "origin")

    const result = await Effect.runPromise(
      openRequest("github", "tok", { ...params, repoPath: work }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toMatchObject({ stderr: expect.stringContaining("Nothing to commit") })
    }
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main")
    expect(git(work, "branch", "--list", "runbook/123").trim()).toBe("")
  })
})
