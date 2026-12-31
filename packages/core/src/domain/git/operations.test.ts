import { describe, it, expect } from "bun:test"
import { Effect, Layer } from "effect"
import {
  couldNotStart,
  deleteBranch,
  gitCouldNotStart,
  gitUnread,
  gitUnreadIn,
  noRepositoryIn,
  openRequest,
} from "./operations.ts"
import { repositoryChangeSummary } from "../files/changes.ts"
import { makeTestLayer } from "../../test-utils/TestLayer.ts"
import {
  type ForgeFailure,
  GitError,
  GitHubApiError,
  GitLabApiError,
  OpenRequestExists,
  PullRequestAlreadyOpen,
  SpawnError,
  type StartFailure,
} from "../../errors/index.ts"
import type { PushAuth, PushOptions } from "../../services/GitClient.ts"

describe("deleteBranch", () => {
  const protectedBranches = [
    "main",
    "master",
    "develop",
    "dev",
    "staging",
    "release",
    "prod",
    "production",
  ]

  it.each(protectedBranches)("rejects deleting protected branch: %s", async (branch) => {
    const layer = makeTestLayer({
      git: {
        deleteBranch: () => Effect.void,
      },
    })

    const result = await Effect.runPromise(
      deleteBranch("/repo", branch).pipe(Effect.result, Effect.provide(layer)),
    )
    expect(result._tag).toBe("Failure")
  })

  it("allows deleting non-protected branch", async () => {
    const layer = makeTestLayer({
      git: {
        deleteBranch: () => Effect.void,
      },
    })

    const result = await Effect.runPromise(
      deleteBranch("/repo", "feature/my-branch").pipe(Effect.result, Effect.provide(layer)),
    )
    expect(result._tag).toBe("Success")
  })

  it("refuses to delete the checked-out branch with a clear message", async () => {
    let deleted = false
    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("runbook/123"),
        deleteBranch: () => Effect.sync(() => void (deleted = true)),
      },
    })

    const result = await Effect.runPromise(
      deleteBranch("/repo", "runbook/123").pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toMatchObject({
        stderr: "Cannot delete branch runbook/123 because it is currently checked out",
      })
    }
    expect(deleted).toBe(false)
  })
})

describe("openRequest on GitLab", () => {
  const params = {
    owner: "group/subgroup",
    repo: "project",
    title: "My MR",
    body: "Body",
    baseBranch: "main",
    headBranch: "runbook/123",
    commitMessage: "Changes",
    labels: ["enhancement"],
    repoPath: "/repo",
    remoteUrl: "https://gitlab.com/group/subgroup/project.git",
  }

  it("runs the git steps then opens the MR with labels inline (no separate add-labels call)", async () => {
    const steps: string[] = []
    let mrLabels: ReadonlyArray<string> | undefined

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        getRemoteUrl: () => Effect.succeed("git@gitlab.com:group/subgroup/project.git"),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
      gitlab: {
        createPullRequest: (_token, p) =>
          Effect.sync(() => {
            mrLabels = p.labels
            return {
              url: "https://gitlab.com/group/subgroup/project/-/merge_requests/7",
              number: 7,
              branch: p.headBranch,
            }
          }),
      },
    })

    const result = await Effect.runPromise(
      openRequest("gitlab", "tok", params).pipe(Effect.provide(layer)),
    )

    expect(steps).toEqual(["stageAll", "createBranch", "commit", "push"])
    expect(result.number).toBe(7)
    expect(result.url).toContain("/merge_requests/7")
    expect(mrLabels).toEqual(["enhancement"])
  })

  it("targets the MR at the repo's own GitLab instance (self-hosted), derived from its remote", async () => {
    let mrBaseUrl: string | undefined

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        getRemoteUrl: () => Effect.succeed("https://gitlab.acme.com/group/subgroup/project.git"),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.void,
        stageAll: () => Effect.void,
        commit: () => Effect.void,
        push: () => Effect.void,
      },
      gitlab: {
        createPullRequest: (_token, p, host) =>
          Effect.sync(() => {
            mrBaseUrl = host
            return {
              url: "https://gitlab.acme.com/g/p/-/merge_requests/7",
              number: 7,
              branch: p.headBranch,
            }
          }),
      },
    })

    await Effect.runPromise(openRequest("gitlab", "tok", params).pipe(Effect.provide(layer)))

    expect(mrBaseUrl).toBe("https://gitlab.acme.com")
  })

  it.each([
    ["git@[gitlab.acme.com:2222]:group/subgroup/project.git", "https://gitlab.acme.com"],
    ["ssh://git@gitlab.acme.com:2222/group/subgroup/project.git", "https://gitlab.acme.com"],
    ["https://gitlab.acme.com/group/subgroup\\project.git", "https://gitlab.acme.com"],
  ])("targets the MR for a %s remote at %s", async (remoteUrl, expected) => {
    let mrBaseUrl: string | undefined

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        getRemoteUrl: () => Effect.succeed(remoteUrl),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.void,
        stageAll: () => Effect.void,
        commit: () => Effect.void,
        push: () => Effect.void,
      },
      gitlab: {
        createPullRequest: (_token, p, host) =>
          Effect.sync(() => {
            mrBaseUrl = host
            return { url: `${expected}/g/p/-/merge_requests/7`, number: 7, branch: p.headBranch }
          }),
      },
    })

    await Effect.runPromise(openRequest("gitlab", "tok", params).pipe(Effect.provide(layer)))

    expect(mrBaseUrl).toBe(expected)
  })

  const unnamed = /GitLab instance.*origin.*before creating a merge request/
  it.each([
    ["can't be read", undefined, /could not read this repository's origin.*GitLab token nowhere/],
    ["is a local path", "/srv/git/group/subgroup/project.git", unnamed],
    ["has an IPv6 zone id", "git@[fe80::1%eth0]:group/subgroup/project.git", unnamed],
    ["names a host no URL can carry", "git@ho%st:group/subgroup/project.git", unnamed],
  ])("refuses, without using the token, when the remote %s", async (_, remoteUrl, said) => {
    const used: string[] = []

    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        ...(remoteUrl === undefined ? {} : { getRemoteUrl: () => Effect.succeed(remoteUrl) }),
        status: () => Effect.succeed([]),
        createBranch: () => Effect.sync(() => void used.push("createBranch")),
        stageAll: () => Effect.sync(() => void used.push("stageAll")),
        commit: () => Effect.sync(() => void used.push("commit")),
        push: () => Effect.sync(() => void used.push("push")),
      },
      gitlab: {
        validateToken: (_token, baseUrl) =>
          Effect.sync(() => {
            used.push(`validateToken ${baseUrl}`)
            return { user: { login: "tanuki" } }
          }),
        createPullRequest: (_token, p, host) =>
          Effect.sync(() => {
            used.push(`createPullRequest ${host}`)
            return {
              url: "https://gitlab.com/g/p/-/merge_requests/1",
              number: 1,
              branch: p.headBranch,
            }
          }),
      },
    })

    const result = await Effect.runPromise(
      openRequest("gitlab", "tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitError)
      expect((result.failure as GitError).stderr).toMatch(said)
    }
    expect(used).toEqual([])
  })

  it("keeps GitLab's words of a 409 when the open merge request can't be looked up", async () => {
    const refused = new GitLabApiError({ status: 403, message: "403 Forbidden" })
    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        getRemoteUrl: () => Effect.succeed("git@gitlab.com:group/subgroup/project.git"),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.void,
        stageAll: () => Effect.void,
        commit: () => Effect.void,
        push: () => Effect.void,
      },
      gitlab: {
        createPullRequest: () =>
          Effect.fail(
            new OpenRequestExists({
              refusal: "Cannot Create: This merge request already exists",
            }),
          ),
        findOpenPullRequest: () => Effect.fail(refused),
      },
    })

    const failure = await Effect.runPromise(
      openRequest("gitlab", "tok", params).pipe(Effect.flip, Effect.provide(layer)),
    )

    expect(failure).toEqual(
      new PullRequestAlreadyOpen({
        refusal: "Cannot Create: This merge request already exists",
        lookup: { _tag: "Failed", error: refused },
      }),
    )
  })

  it("excludes embedded git repos from staging and reports them", async () => {
    let stagedExcludes: string[] | undefined
    const logs: string[] = []

    const layer = makeTestLayer({
      files: { "/repo/sub/.git": "gitdir: ..." },
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        getRemoteUrl: () => Effect.succeed("git@gitlab.com:group/subgroup/project.git"),
        status: () =>
          Effect.sync(() => [
            { path: "file.txt", status: stagedExcludes ? "A" : "??" },
            { path: "sub/", status: "??" },
          ]),
        trackedFiles: () => Effect.succeed([]),
        createBranch: () => Effect.void,
        stageAll: (_repoPath, excludePaths) =>
          Effect.sync(() => {
            stagedExcludes = excludePaths
          }),
        commit: () => Effect.void,
        push: () => Effect.void,
      },
      gitlab: {
        createPullRequest: (_token, p) =>
          Effect.succeed({
            url: "https://gitlab.com/group/subgroup/project/-/merge_requests/9",
            number: 9,
            branch: p.headBranch,
          }),
      },
    })

    const result = await Effect.runPromise(
      openRequest("gitlab", "tok", params, (line) => logs.push(line)).pipe(Effect.provide(layer)),
    )

    expect(stagedExcludes).toEqual(["sub"])
    expect(result.number).toBe(9)
    expect(logs.some((l) => /Skipping 1 embedded git repository/.test(l))).toBe(true)
  })

  it("skips the repositories of its own that the summary of its changes leaves out", async () => {
    let stagedExcludes: string[] | undefined
    const layer = makeTestLayer({
      files: {
        "/repo/file.txt": "line\n",
        "/repo/sub/.git": "gitdir: ...",
        "/repo/tools/cli/.git": "gitdir: ...",
      },
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        getRemoteUrl: () => Effect.succeed("git@gitlab.com:group/subgroup/project.git"),
        status: () =>
          Effect.sync(() => [
            { path: "file.txt", status: stagedExcludes ? "A" : "??" },
            { path: "sub/", status: "??" },
            { path: "tools/cli/", status: "??" },
          ]),
        trackedFiles: () => Effect.succeed([]),
        createBranch: () => Effect.void,
        stageAll: (_repoPath, excludePaths) =>
          Effect.sync(() => {
            stagedExcludes = excludePaths
          }),
        commit: () => Effect.void,
        push: () => Effect.void,
      },
      gitlab: {
        createPullRequest: (_token, p) =>
          Effect.succeed({
            url: "https://gitlab.com/g/p/-/merge_requests/9",
            number: 9,
            branch: p.headBranch,
          }),
      },
    })
    const summary = await Effect.runPromise(
      openRequest("gitlab", "tok", params, () => {}).pipe(
        Effect.andThen(repositoryChangeSummary("/repo", undefined)),
        Effect.provide(layer),
      ),
    )
    expect(summary.nested).toEqual(["sub", "tools/cli"])
    expect([...(stagedExcludes ?? [])].sort()).toEqual([...summary.nested])
  })
})

describe("a new branch with nothing new", () => {
  it("refuses, and says to run the block again with the open request's branch as the Branch Name", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: {
        getRemoteUrl: () => Effect.succeed("git@github.com:acme/infra.git"),
        getCurrentBranch: () => Effect.succeed("runbook/1"),
        status: () => Effect.succeed([]),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
        hasRef: () => Effect.succeed(true),
        hasCommitsNotIn: () => Effect.succeed(true),
        hasCommitsNotOnRemote: () => Effect.succeed(false),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
    })
    const params = {
      owner: "acme",
      repo: "infra",
      title: "Change",
      baseBranch: "main",
      headBranch: "runbook/2",
      commitMessage: "Change",
      repoPath: "/repo",
      remoteUrl: "https://github.com/acme/infra.git",
    }

    const result = await Effect.runPromise(
      openRequest("github", "tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitError)
      expect((result.failure as GitError).stderr).toBe(
        "Nothing to commit: no files changed, and the commits on runbook/1 that main doesn't have are already on origin, so a pull request from runbook/2 would only repeat them. " +
          "To add changes to the pull request open from runbook/1, make them, then run this block again with runbook/1 as the Branch Name: that also opens a pull request from runbook/1 if there is none yet.",
      )
    }
    expect(steps).toEqual(["stageAll"])
  })
})

describe("the commit's fallback author", () => {
  const checkedAt: string[] = []
  const authors: Array<string | undefined> = []
  let displayName: string | undefined
  const layer = makeTestLayer({
    git: {
      getCurrentBranch: () => Effect.succeed("main"),
      getRemoteUrl: () => Effect.succeed("git@gitlab.acme.com:group/project.git"),
      status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
      createBranch: () => Effect.void,
      stageAll: () => Effect.void,
      commit: (_path, _message, options) =>
        Effect.sync(() => void authors.push(options?.author?.name)),
      push: () => Effect.void,
    },
    github: {
      validateToken: (_token, host) =>
        Effect.sync(() => {
          checkedAt.push(`github ${host}`)
          return { user: { login: "octocat", name: displayName } }
        }),
      createPullRequest: (_token, p) =>
        Effect.succeed({
          url: "https://ghes.acme.com/o/r/pull/1",
          number: 1,
          branch: p.headBranch,
        }),
    },
    gitlab: {
      validateToken: (_token, host) =>
        Effect.sync(() => {
          checkedAt.push(`gitlab ${host}`)
          return { user: { login: "tanuki", name: displayName } }
        }),
      createPullRequest: (_token, p) =>
        Effect.succeed({
          url: "https://gitlab.acme.com/g/p/-/merge_requests/1",
          number: 1,
          branch: p.headBranch,
        }),
    },
  })
  const request = {
    owner: "group",
    repo: "project",
    title: "T",
    baseBranch: "main",
    headBranch: "runbook/1",
    commitMessage: "Change",
    repoPath: "/repo",
    remoteUrl: "https://github.com/acme/infra.git",
    host: "ghes.acme.com",
  }

  const flows: ReadonlyArray<readonly [string, () => Promise<unknown>, string, string]> = [
    [
      "a pull request",
      () => Effect.runPromise(openRequest("github", "tok", request).pipe(Effect.provide(layer))),
      "github ghes.acme.com",
      "octocat",
    ],
    [
      "a merge request",
      () => Effect.runPromise(openRequest("gitlab", "tok", request).pipe(Effect.provide(layer))),
      "gitlab https://gitlab.acme.com",
      "tanuki",
    ],
  ]

  it.each(flows)("for %s is checked at its host", async (_, flow, expected) => {
    checkedAt.length = 0
    await flow()
    expect(checkedAt).toEqual([expected])
  })

  it.each(flows)(
    "for %s is the user's login when their display name is missing or only spaces",
    async (_, flow, _host, login) => {
      authors.length = 0
      for (const name of [undefined, "  "]) {
        displayName = name
        await flow()
      }
      expect(authors).toEqual([login, login])
    },
  )
})

describe("the commit's fallback author, when the token's check fails", () => {
  const flowWith = async (
    flow: "a pull request" | "a merge request",
    status: number,
    kind?: "network",
  ) => {
    const used: string[] = []
    const message = "Bad credentials"
    const failure: ForgeFailure =
      kind === undefined ? { status, message } : { status: 0, message, kind }
    const opened = (p: { readonly headBranch: string }) =>
      Effect.sync(() => {
        used.push("open")
        return { url: "https://ghes.acme.com/o/r/pull/1", number: 1, branch: p.headBranch }
      })
    const layer = makeTestLayer({
      git: {
        getCurrentBranch: () => Effect.succeed("main"),
        getRemoteUrl: () => Effect.succeed("git@gitlab.acme.com:group/project.git"),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        createBranch: () => Effect.sync(() => void used.push("branch")),
        stageAll: () => Effect.sync(() => void used.push("stage")),
        commit: (_path, _message, options) =>
          Effect.sync(() => void used.push(`commit as ${options?.author?.name ?? "git's own"}`)),
        push: () => Effect.sync(() => void used.push("push")),
      },
      github: {
        validateToken: () => Effect.fail(new GitHubApiError(failure)),
        createPullRequest: (_token, p) => opened(p),
      },
      gitlab: {
        validateToken: () => Effect.fail(new GitLabApiError(failure)),
        createPullRequest: (_token, p) => opened(p),
      },
    })
    const request = {
      owner: "group",
      repo: "project",
      title: "T",
      baseBranch: "main",
      headBranch: "runbook/1",
      commitMessage: "Change",
      repoPath: "/repo",
      remoteUrl: "https://github.com/acme/infra.git",
      host: "ghes.acme.com",
    }
    const effect: Effect.Effect<unknown, unknown, Layer.Success<typeof layer>> = flow ===
    "a pull request"
      ? openRequest("github", "tok", request)
      : openRequest("gitlab", "tok", request)
    const result = await Effect.runPromise(effect.pipe(Effect.result, Effect.provide(layer)))
    return { result, used }
  }

  const flows = [
    ["a pull request", "GitHubApiError"],
    ["a merge request", "GitLabApiError"],
  ] as const

  it.each(flows)(
    "for %s, a token the forge refuses (401) fails the flow with its %s, before anything is committed or pushed",
    async (flow, tag) => {
      const { result, used } = await flowWith(flow, 401)
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure")
        expect(result.failure).toMatchObject({ _tag: tag, status: 401, message: "Bad credentials" })
      expect(used).toEqual([])
    },
  )

  it.each(flows)(
    "for %s, a check that fails any other way (no answer, a 403, a 500) commits as git's own identity",
    async (flow) => {
      for (const [status, kind] of [[0, "network"], [403], [500]] as const) {
        const { result, used } = await flowWith(flow, status, kind)
        expect(result._tag).toBe("Success")
        expect(used).toContain("commit as git's own")
        expect(used.at(-1)).toBe("open")
      }
    },
  )
})

describe("push credential username, and the URL its token is for", () => {
  // GitLab 16.x and older reject an OAuth token sent with any username but `oauth2`.
  const prParams = {
    owner: "acme",
    repo: "infra",
    title: "Change",
    baseBranch: "main",
    headBranch: "runbook/1",
    commitMessage: "Change",
    repoPath: "/repo",
    remoteUrl: "https://github.com/acme/infra.git",
  }

  const recordPush = (onPush: (options: PushOptions | undefined) => void) => ({
    getCurrentBranch: () => Effect.succeed("main"),
    getRemoteUrl: () => Effect.succeed("git@gitlab.com:acme/infra.git"),
    status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
    createBranch: () => Effect.void,
    stageAll: () => Effect.void,
    commit: () => Effect.void,
    push: (_repo: string, _remote: string, _branch: string, options?: PushOptions) =>
      Effect.sync(() => onPush(options)),
  })

  it("openRequest on GitHub pushes as `x-access-token`, its token for origin's URL", async () => {
    let auth: PushAuth | undefined
    const layer = makeTestLayer({
      git: recordPush((options) => (auth = options?.auth)),
      github: {
        createPullRequest: (_token, p) =>
          Effect.succeed({
            url: "https://github.com/acme/infra/pull/1",
            number: 1,
            branch: p.headBranch,
          }),
      },
    })

    await Effect.runPromise(openRequest("github", "tok", prParams).pipe(Effect.provide(layer)))

    expect(auth).toEqual({
      token: "tok",
      username: "x-access-token",
      url: "https://github.com/acme/infra.git",
    })
  })

  it("openRequest on GitLab pushes as `oauth2`, its token for origin's URL", async () => {
    let auth: PushAuth | undefined
    const layer = makeTestLayer({
      git: recordPush((options) => (auth = options?.auth)),
      gitlab: {
        createPullRequest: (_token, p) =>
          Effect.succeed({
            url: "https://gitlab.com/acme/infra/-/merge_requests/1",
            number: 1,
            branch: p.headBranch,
          }),
      },
    })

    await Effect.runPromise(
      openRequest("gitlab", "tok", {
        ...prParams,
        remoteUrl: "https://gitlab.com/acme/infra.git",
      }).pipe(Effect.provide(layer)),
    )

    expect(auth).toEqual({
      token: "tok",
      username: "oauth2",
      url: "https://gitlab.com/acme/infra.git",
    })
  })
})

describe("a git command that fails", () => {
  const params = {
    owner: "acme",
    repo: "infra",
    title: "Change",
    baseBranch: "main",
    headBranch: "runbook/2",
    commitMessage: "Change",
    repoPath: "/repo",
    remoteUrl: "https://github.com/acme/infra.git",
  }
  const broke = (command: string) =>
    new GitError({ command, stderr: "fatal: revision walk setup failed", exitCode: 128 })
  const unchanged = {
    getCurrentBranch: () => Effect.succeed("main"),
    status: () => Effect.succeed([]),
    stageAll: () => Effect.void,
    hasRef: () => Effect.succeed(true),
  }
  const refusalOf = async (
    layers: Parameters<typeof makeTestLayer>[0],
    open: "pull" | "merge" = "pull",
  ) => {
    const layer = makeTestLayer(layers)
    const failed =
      open === "pull"
        ? openRequest("github", "tok", params).pipe(Effect.flip, Effect.provide(layer))
        : openRequest("gitlab", "tok", params).pipe(Effect.flip, Effect.provide(layer))
    return (await Effect.runPromise(failed)) as GitError
  }

  const gone = Effect.fail(
    new GitError({
      command: "git rev-parse --resolve-git-dir .git",
      stderr: "fatal: not a git repository",
      exitCode: 128,
      noRepository: true,
    }),
  )
  const statusAfterStaging = () => {
    let asked = 0
    return () => (asked++ === 0 ? Effect.succeed([]) : gone)
  }

  it.each([
    ["the folders that are repositories of their own", "pull", () => ({ status: () => gone })],
    ["GitLab's origin", "merge", () => ({ getRemoteUrl: () => gone })],
    ["the branch checked out", "pull", () => ({ getCurrentBranch: () => gone })],
    ["the status after staging", "pull", () => ({ status: statusAfterStaging() })],
    ["the commits not on the base", "pull", () => ({ hasCommitsNotIn: () => gone })],
  ] as const)(
    "says there is no repository where git finds none reading %s",
    async (_read, open, git) => {
      const failure = await refusalOf({ git: { ...unchanged, ...git() } }, open)
      expect(failure).toMatchObject({ noRepository: true, stderr: noRepositoryIn("/repo") })
    },
  )

  it("keeps its lead and git's words where the branch can't be read for another reason", async () => {
    const failure = await refusalOf({
      git: { ...unchanged, getCurrentBranch: () => Effect.fail(broke("git rev-parse")) },
    })
    expect(failure.stderr).toBe(
      "Runbooks could not read which branch is checked out, so it committed nothing. git rev-parse failed:\nfatal: revision walk setup failed",
    )
  })

  it("is told with git's words where the commits not on the base can't be counted", async () => {
    const failure = await refusalOf({
      git: { ...unchanged, hasCommitsNotIn: () => Effect.fail(broke("git rev-list")) },
    })
    expect(failure.stderr).toContain("git rev-list failed:\nfatal: revision walk setup failed")
    expect(failure.stderr).not.toContain("Nothing to commit")
  })

  it("is told with git's words where git can't say either whether the repository has a commit", async () => {
    const failure = await refusalOf({
      git: {
        ...unchanged,
        hasRef: (_folder, ref) =>
          ref === "HEAD" ? Effect.fail(broke("git rev-parse")) : Effect.succeed(true),
        hasCommitsNotIn: () => Effect.fail(broke("git rev-list")),
      },
    })
    expect(failure.stderr).toContain("git rev-parse failed:\nfatal: revision walk setup failed")
    expect(failure.stderr).not.toContain("Nothing to commit")
  })

  it("is not what a base branch that is nowhere is told as", async () => {
    const failure = await refusalOf({
      git: {
        ...unchanged,
        hasRef: () => Effect.succeed(false),
        hasCommitsNotIn: () => Effect.fail(broke("git rev-list")),
      },
    })
    expect(failure.stderr).toBe(
      "Nothing to commit: no files changed. Runbooks found no branch main in this repository, neither origin's copy nor a local one, so it has no commits to compare with it. Check Base Branch.",
    )
  })

  it("is not what a repository with no commit yet is told as", async () => {
    const failure = await refusalOf({
      git: {
        ...unchanged,
        hasRef: (_folder, ref) => Effect.succeed(ref !== "HEAD"),
        hasCommitsNotIn: () => Effect.fail(broke("git rev-list")),
      },
    })
    expect(failure.stderr).toBe(
      "Nothing to commit: no files changed, and there are no commits that main doesn't already have.",
    )
  })

  it("stages nothing where git can't say which folders are repositories of their own", async () => {
    let asked = 0
    const staged: string[] = []
    const failure = await refusalOf({
      git: {
        ...unchanged,
        status: () =>
          asked++ === 0
            ? Effect.fail(broke("git status"))
            : Effect.succeed([
                { path: "file.txt", status: "A" },
                { path: "sub/", status: "??" },
              ]),
        stageAll: () => Effect.sync(() => void staged.push("stageAll")),
        createBranch: () => Effect.void,
        commit: () => Effect.void,
        push: () => Effect.void,
      },
    })
    expect(staged).toEqual([])
    expect(failure.stderr).toContain("git status failed:\nfatal: revision walk setup failed")
  })

  it("stages nothing where git can't say which branch is checked out", async () => {
    const staged: string[] = []
    const failure = await refusalOf({
      git: {
        ...unchanged,
        getCurrentBranch: () => Effect.fail(broke("git rev-parse")),
        stageAll: () => Effect.sync(() => void staged.push("stageAll")),
        hasCommitsNotIn: () => Effect.succeed(true),
        hasCommitsNotOnRemote: () => Effect.succeed(false),
      },
    })
    expect(failure.stderr).toContain("git rev-parse failed:\nfatal: revision walk setup failed")
    expect(staged).toEqual([])
  })

  it("is not told as a missing origin where git can't read the origin", async () => {
    const failure = await refusalOf(
      { git: { getRemoteUrl: () => Effect.fail(broke("git remote get-url origin")) } },
      "merge",
    )
    expect(failure.stderr).toContain(
      "git remote get-url origin failed:\nfatal: revision walk setup failed",
    )
    expect(failure.stderr).not.toContain("no origin remote")
  })

  it("is told as a missing origin where git says there is no such remote", async () => {
    const failure = await refusalOf(
      {
        git: {
          getRemoteUrl: () =>
            Effect.fail(
              new GitError({
                command: "git remote get-url origin",
                stderr: "error: No such remote 'origin'",
                exitCode: 2,
              }),
            ),
        },
      },
      "merge",
    )
    expect(failure.stderr).toContain("This repository has no origin remote")
  })
})

describe("why git could not start", () => {
  const folder = "/work/repo"
  const LEAD = "Runbooks could not read the origin."
  const reasons: ReadonlyArray<readonly [string, StartFailure, string]> = [
    [
      "a file is in the folder's place",
      { why: "folderMissing", folder, fileInItsPlace: true },
      "Move away the file that is in the place of the repository's folder, clone the repository again, then try again: the folder was /work/repo.",
    ],
    [
      "the folder is gone",
      { why: "folderMissing", folder, fileInItsPlace: false },
      "The repository's folder is gone. Clone the repository again, then try again. The folder was /work/repo.",
    ],
    [
      "git may not enter the folder",
      { why: "notPermitted", folder },
      "Check that you can read the repository's folder and the folders above it, then try again: the folder was /work/repo.",
    ],
    [
      "git is missing",
      { why: "programMissing" },
      "Runbooks could not start git. Install Git and try again.",
    ],
    [
      "git may not be run",
      { why: "notPermitted" },
      "Runbooks could not start git: you aren't allowed to run it.",
    ],
    ["there is another reason", { why: "other" }, "Runbooks could not start git: EAGAIN."],
  ]
  const notStarted = (failure: StartFailure) =>
    new SpawnError({ command: "git", cause: { code: "EAGAIN" }, failure })

  it.each(reasons)("is told where %s", (_reason, failure, told) => {
    expect(couldNotStart(notStarted(failure))).toBe(told)
  })

  it.each([
    [
      { why: "folderMissing", folder, fileInItsPlace: true },
      ": a file is in the place of the folder it runs in: /work/repo.",
    ],
    [
      { why: "folderMissing", folder, fileInItsPlace: false },
      ": the folder it runs in is gone: /work/repo.",
    ],
    [
      { why: "notPermitted", folder },
      ": it can't open the folder it runs in: /work/repo. Check that you can read it and the folders above it, then try again.",
    ],
    [{ why: "notPermitted" }, ": you aren't allowed to run it."],
    [{ why: "programMissing" }, ". Install Git and try again."],
    [{ why: "other" }, ": EAGAIN."],
  ] satisfies ReadonlyArray<readonly [StartFailure, string]>)(
    "is told of what git was to do, for %p",
    (failure, told) => {
      const lead = "Runbooks could not start git to clone acme/infra"
      expect(gitCouldNotStart(notStarted(failure), lead)).toBe(`${lead}${told}`)
    },
  )

  it.each(reasons)("follows the lead of a read where %s", (_reason, failure, told) => {
    expect(gitUnread(LEAD, [])(notStarted(failure))).toBe(`${LEAD} ${told}`)
  })

  it.each(reasons)("follows the lead of a read in a folder where %s", (_reason, failure, told) => {
    expect(gitUnreadIn("/work", LEAD, [])(notStarted(failure))).toBe(`${LEAD} ${told}`)
  })
})

describe("the commit's author, when the answer to the token's check can't be used", () => {
  const unusable = { status: 401, message: "Not JSON", answer: "unusable" } as const
  const request = {
    owner: "acme",
    repo: "infra",
    title: "Change",
    baseBranch: "main",
    headBranch: "runbook/1",
    commitMessage: "Change",
    repoPath: "/repo",
    remoteUrl: "https://github.com/acme/infra.git",
  }

  it.each(["github", "gitlab"] as const)(
    "is git's own identity for %s, though the answer's status is 401",
    async (provider) => {
      const authors: Array<string | undefined> = []
      const opened = () =>
        Effect.succeed({ url: "https://forge/1", number: 1, branch: "runbook/1" })
      const layer = makeTestLayer({
        git: {
          getCurrentBranch: () => Effect.succeed("main"),
          getRemoteUrl: () => Effect.succeed("git@gitlab.com:acme/infra.git"),
          status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
          createBranch: () => Effect.void,
          stageAll: () => Effect.void,
          commit: (_path, _message, options) =>
            Effect.sync(() => void authors.push(options?.author?.name)),
          push: () => Effect.void,
        },
        github: {
          validateToken: () => Effect.fail(new GitHubApiError(unusable)),
          createPullRequest: opened,
        },
        gitlab: {
          validateToken: () => Effect.fail(new GitLabApiError(unusable)),
          createPullRequest: opened,
        },
      })
      await Effect.runPromise(openRequest(provider, "tok", request).pipe(Effect.provide(layer)))
      expect(authors).toEqual([undefined])
    },
  )
})
