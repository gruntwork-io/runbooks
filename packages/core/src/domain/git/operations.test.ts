import { describe, it, expect } from "bun:test"
import { Effect, Layer } from "effect"
import {
  parseOwnerRepoFromURL,
  isValidGitURL,
  deleteBranch,
  countFiles,
  createPullRequest,
  createMergeRequest,
  seedDefaultBranch,
} from "./operations.ts"
import { makeTestEnvironment } from "../../test-utils/TestEnvironment.ts"
import { makeTestFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeTestLayer } from "../../test-utils/TestLayer.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"
import { GitError, GitHubApiError, GitLabApiError } from "../../errors/index.ts"

// ---------------------------------------------------------------------------
// parseOwnerRepoFromURL
// ---------------------------------------------------------------------------

describe("parseOwnerRepoFromURL", () => {
  it("parses HTTPS URL", () => {
    const result = parseOwnerRepoFromURL("https://github.com/gruntwork-io/runbooks")
    expect(result).toEqual({ owner: "gruntwork-io", repo: "runbooks" })
  })

  it("parses HTTPS URL with .git suffix", () => {
    const result = parseOwnerRepoFromURL("https://github.com/gruntwork-io/runbooks.git")
    expect(result).toEqual({ owner: "gruntwork-io", repo: "runbooks" })
  })

  it("parses SSH URL", () => {
    const result = parseOwnerRepoFromURL("git@github.com:gruntwork-io/runbooks.git")
    expect(result).toEqual({ owner: "gruntwork-io", repo: "runbooks" })
  })

  it("parses SSH URL without .git suffix", () => {
    const result = parseOwnerRepoFromURL("git@github.com:owner/repo")
    expect(result).toEqual({ owner: "owner", repo: "repo" })
  })

  it("returns undefined for invalid URL", () => {
    expect(parseOwnerRepoFromURL("not-a-url")).toBeUndefined()
  })

  it("returns undefined for URL with only owner", () => {
    expect(parseOwnerRepoFromURL("https://github.com/owner")).toBeUndefined()
  })

  it("parses GitLab HTTPS URL", () => {
    const result = parseOwnerRepoFromURL("https://gitlab.com/group/project.git")
    expect(result).toEqual({ owner: "group", repo: "project" })
  })

  it("parses SSH URL with custom host", () => {
    const result = parseOwnerRepoFromURL("git@gitlab.com:group/project.git")
    expect(result).toEqual({ owner: "group", repo: "project" })
  })

  it("parses GitLab HTTPS URL with nested groups (full group path as owner)", () => {
    const result = parseOwnerRepoFromURL("https://gitlab.com/group/subgroup/project.git")
    expect(result).toEqual({ owner: "group/subgroup", repo: "project" })
  })

  it("parses GitLab HTTPS URL with deeply nested groups", () => {
    const result = parseOwnerRepoFromURL("https://gitlab.com/group/subgroup/deeper/project")
    expect(result).toEqual({ owner: "group/subgroup/deeper", repo: "project" })
  })

  it("parses GitLab SSH URL with nested groups", () => {
    const result = parseOwnerRepoFromURL("git@gitlab.com:group/subgroup/project.git")
    expect(result).toEqual({ owner: "group/subgroup", repo: "project" })
  })

  it("parses self-hosted GitLab SSH URL with nested groups", () => {
    const result = parseOwnerRepoFromURL("git@gitlab.example.com:group/subgroup/project.git")
    expect(result).toEqual({ owner: "group/subgroup", repo: "project" })
  })

  it("parses an SSH URL whose user is not git (self-managed GitLab)", () => {
    const result = parseOwnerRepoFromURL("gitlab@gitlab.corp.net:group/proj.git")
    expect(result).toEqual({ owner: "group", repo: "proj" })
  })

  it("does not parse an option-like string as an SSH URL", () => {
    expect(parseOwnerRepoFromURL("--upload-pack=x@h:a/b")).toBeUndefined()
  })

  it("strips .git suffix from HTTPS URL with trailing slash absent", () => {
    const result = parseOwnerRepoFromURL("https://github.com/owner/repo.git")
    expect(result).toEqual({ owner: "owner", repo: "repo" })
  })

  it("handles HTTPS URL with trailing slash", () => {
    const result = parseOwnerRepoFromURL("https://github.com/owner/repo/")
    expect(result).toEqual({ owner: "owner", repo: "repo" })
  })

  it("handles HTTPS URL with .git and trailing slash", () => {
    // Trailing slash after .git keeps the suffix as part of the segment;
    // document the actual behaviour so a future tightening is intentional.
    const result = parseOwnerRepoFromURL("https://github.com/owner/repo.git/")
    expect(result).toEqual({ owner: "owner", repo: "repo" })
  })

  // Every form git accepts goes through the shared parseGitRemoteUrl.
  it.each([
    ["git@[::1]:owner/repo.git", "owner", "repo"],
    ["git@[gitlab.corp:2222]:group/sub/project.git", "group/sub", "project"],
    ["deploy@gitlab.example.com:group/project.git", "group", "project"],
    ["ssh://git@gitlab.example.com:2222/group/project.git", "group", "project"],
  ])("parses %s", (url, owner, repo) => {
    expect(parseOwnerRepoFromURL(url)).toEqual({ owner, repo })
  })
})

// ---------------------------------------------------------------------------
// isValidGitURL
// ---------------------------------------------------------------------------

describe("isValidGitURL", () => {
  it.each([
    "https://github.com/owner/repo",
    "https://github.com/owner/repo.git",
    "http://github.com/owner/repo",
    "git@github.com:owner/repo.git",
    "git@github.com:owner/repo",
    "git@gitlab.com:group/project",
    "gitlab@gitlab.corp.net:group/proj.git",
  ])("returns true for %s", (url) => {
    expect(isValidGitURL(url)).toBe(true)
  })

  it.each([
    "",
    "not-a-url",
    "https://github.com",
    "https://github.com/owner",
    "ftp://github.com/owner/repo",
    "gitlab@gitlab.corp.net:proj.git",
    // Option-like and remote-helper strings must never reach `git clone`.
    "--upload-pack=x@h:a/b",
    "-oProxyCommand=x@h:a/b",
    "ext::sh@h:a/b",
    // Option-like or malformed hosts and users
    "-u@github.com:owner/repo",
    "git@-oProxyCommand=evil:owner/repo",
    "https://-evil.example.com/owner/repo",
    "git@github.com@evil.example:owner/repo",
    "git@[evil:owner/repo",
    "git@github.com]:owner/repo",
    // The scp-like form needs a user (any user, not only git@)
    "github.com:owner/repo",
  ])("returns false for %s", (url) => {
    expect(isValidGitURL(url)).toBe(false)
  })

  it.each([
    "git@[::1]:owner/repo.git",
    "git@[gitlab.corp:2222]:group/project.git",
    "https://gitlab.example.com:8443/group/sub/project.git",
  ])("returns true for %s", (url) => {
    expect(isValidGitURL(url)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// deleteBranch — protected branch guard
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// countFiles
// ---------------------------------------------------------------------------

describe("countFiles", () => {
  it("runs git with the app's environment, from Environment", async () => {
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    const environment = makeTestEnvironment({ PATH: "/test/bin" })
    await Effect.runPromise(
      countFiles("/repo").pipe(
        Effect.provide(Layer.mergeAll(spawner.layer, environment, makeTestFileSystem())),
      ),
    )

    expect(spawner.calls.map(({ args, env }) => [args.join(" "), env?.PATH])).toEqual([
      ["config --list --show-scope -z", "/test/bin"],
      ["ls-files --stage -z -- :/", "/test/bin"],
      ["ls-files", "/test/bin"],
    ])
  })

  it("counts files excluding .git", async () => {
    const layer = makeTestLayer({
      commands: [
        {
          command: "git",
          args: ["ls-files"],
          outputLines: ["file1.txt", "file2.txt"],
          exitCode: 0,
        },
      ],
    })
    const count = await Effect.runPromise(countFiles("/repo").pipe(Effect.provide(layer)))
    expect(count).toBe(2)
  })

  it("returns 0 for empty directory", async () => {
    const layer = makeTestLayer({ files: {} })
    const count = await Effect.runPromise(countFiles("/empty").pipe(Effect.provide(layer)))
    expect(count).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// createMergeRequest
// ---------------------------------------------------------------------------

describe("createMergeRequest", () => {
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
  }

  it("runs the git steps then opens the MR with labels inline (no separate add-labels call)", async () => {
    const steps: string[] = []
    let mrLabels: ReadonlyArray<string> | undefined

    const layer = makeTestLayer({
      git: {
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
      createMergeRequest("tok", params).pipe(Effect.provide(layer)),
    )

    // git half ran in order, then the MR was opened
    expect(steps).toEqual(["stageAll", "createBranch", "commit", "push"])
    // iid surfaces as the user-facing number
    expect(result.number).toBe(7)
    expect(result.url).toContain("/merge_requests/7")
    // labels are passed to the MR create itself, not a follow-up call
    expect(mrLabels).toEqual(["enhancement"])
  })

  it("targets the MR at the repo's own GitLab instance (self-hosted), derived from its remote", async () => {
    let mrBaseUrl: string | undefined

    const layer = makeTestLayer({
      git: {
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

    await Effect.runPromise(createMergeRequest("tok", params).pipe(Effect.provide(layer)))

    expect(mrBaseUrl).toBe("https://gitlab.acme.com")
  })

  it.each([
    // An SSH port is not the API port
    ["git@[gitlab.acme.com:2222]:group/subgroup/project.git", "https://gitlab.acme.com"],
    ["ssh://git@gitlab.acme.com:2222/group/subgroup/project.git", "https://gitlab.acme.com"],
    // git pushes to this URL, so its MR must not go to gitlab.com
    ["https://gitlab.acme.com/group/subgroup\\project.git", "https://gitlab.acme.com"],
  ])("targets the MR for a %s remote at %s", async (remoteUrl, expected) => {
    let mrBaseUrl: string | undefined

    const layer = makeTestLayer({
      git: {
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

    await Effect.runPromise(createMergeRequest("tok", params).pipe(Effect.provide(layer)))

    expect(mrBaseUrl).toBe(expected)
  })

  // With no instance to read from origin the token has nowhere safe to go:
  // gitlab.com is not a default, it is somebody else's server.
  it.each([
    ["can't be read", undefined],
    ["is a local path", "/srv/git/group/subgroup/project.git"],
    ["has an IPv6 zone id", "git@[fe80::1%eth0]:group/subgroup/project.git"],
    ["names a host no URL can carry", "git@ho%st:group/subgroup/project.git"],
  ])("refuses, without using the token, when the remote %s", async (_, remoteUrl) => {
    const used: string[] = []

    const layer = makeTestLayer({
      git: {
        // undefined leaves getRemoteUrl at the test layer's default, which fails.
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
      createMergeRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitError)
      expect((result.failure as GitError).stderr).toMatch(
        /GitLab instance.*origin.*before creating a merge request/,
      )
    }
    expect(used).toEqual([])
  })

  it("propagates a non-empty message when GitLab rejects with a 409", async () => {
    const layer = makeTestLayer({
      git: {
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
            new GitLabApiError({
              status: 409,
              message: "Cannot Create: This merge request already exists",
            }),
          ),
      },
    })

    const result = await Effect.runPromise(
      createMergeRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(GitLabApiError)
      expect((result.failure as GitLabApiError).status).toBe(409)
      expect(result.failure.message).toContain("already exists")
    }
  })

  it("excludes embedded git repos from staging and reports them", async () => {
    let stagedExcludes: string[] | undefined
    const logs: string[] = []

    const layer = makeTestLayer({
      // The nested .git makes detectEmbeddedRepos flag `sub/` as an embedded repo.
      files: { "/repo/sub/.git": "gitdir: ..." },
      git: {
        getRemoteUrl: () => Effect.succeed("git@gitlab.com:group/subgroup/project.git"),
        // stageAll adds file.txt; the embedded repo stays untracked.
        status: () =>
          Effect.sync(() => [
            { path: "file.txt", status: stagedExcludes ? "A" : "??" },
            { path: "sub/", status: "??" },
          ]),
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
      createMergeRequest("tok", params, (line) => logs.push(line)).pipe(Effect.provide(layer)),
    )

    expect(stagedExcludes).toEqual(["sub"])
    expect(result.number).toBe(9)
    expect(logs.some((l) => /Skipping 1 embedded git repository/.test(l))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// seedDefaultBranch
// ---------------------------------------------------------------------------

describe("seedDefaultBranch", () => {
  const params = {
    repoPath: "/repo",
    branch: "main",
    provider: "github" as const,
  }

  it("creates the branch, commits an empty commit, and pushes it", async () => {
    const steps: string[] = []
    let commitOptions: { allowEmpty?: boolean } | undefined
    let pushedBranch: string | undefined

    const layer = makeTestLayer({
      git: {
        hasCommits: () => Effect.succeed(false),
        createBranch: (_repo, branch) =>
          Effect.sync(() => void steps.push(`createBranch:${branch}`)),
        commit: (_repo, _message, options) =>
          Effect.sync(() => {
            steps.push("commit")
            commitOptions = options
          }),
        push: (_repo, _remote, branch) =>
          Effect.sync(() => {
            steps.push("push")
            pushedBranch = branch
          }),
      },
    })

    const result = await Effect.runPromise(
      seedDefaultBranch("tok", params).pipe(Effect.provide(layer)),
    )

    expect(steps).toEqual(["createBranch:main", "commit", "push"])
    // The commit has to be allowed to be empty — that is the entire point of it.
    expect(commitOptions?.allowEmpty).toBe(true)
    expect(pushedBranch).toBe("main")
    expect(result.branch).toBe("main")
  })

  it("refuses to touch a repo that already has commits", async () => {
    const steps: string[] = []

    const layer = makeTestLayer({
      git: {
        hasCommits: () => Effect.succeed(true),
        createBranch: () => Effect.sync(() => void steps.push("createBranch")),
        commit: () => Effect.sync(() => void steps.push("commit")),
        push: () => Effect.sync(() => void steps.push("push")),
      },
    })

    const result = await Effect.runPromise(
      seedDefaultBranch("tok", params).pipe(Effect.result, Effect.provide(layer)),
    )

    expect(result._tag).toBe("Failure")
    // Nothing was written: a repo with history already has a base branch.
    expect(steps).toEqual([])
  })

  it("seeds whatever branch name it is given, not just main", async () => {
    let pushedBranch: string | undefined

    const layer = makeTestLayer({
      git: {
        hasCommits: () => Effect.succeed(false),
        createBranch: () => Effect.void,
        commit: () => Effect.void,
        push: (_repo, _remote, branch) =>
          Effect.sync(() => {
            pushedBranch = branch
          }),
      },
    })

    await Effect.runPromise(
      seedDefaultBranch("tok", { ...params, branch: "master" }).pipe(Effect.provide(layer)),
    )

    expect(pushedBranch).toBe("master")
  })

  it("pushes with the caller's token so a private remote accepts it", async () => {
    let pushToken: string | undefined

    const layer = makeTestLayer({
      git: {
        hasCommits: () => Effect.succeed(false),
        createBranch: () => Effect.void,
        commit: () => Effect.void,
        push: (_repo, _remote, _branch, options) =>
          Effect.sync(() => {
            pushToken = options?.token
          }),
      },
    })

    await Effect.runPromise(seedDefaultBranch("ghp_secret", params).pipe(Effect.provide(layer)))

    expect(pushToken).toBe("ghp_secret")
  })

  it.each([
    ["[git@gitlab.corp:2222]:platform/infra.git", "https://gitlab.corp"],
    // A self-managed instance whose SSH server runs as `gitlab`, not `git`
    ["gitlab@gitlab.corp.net:group/project.git", "https://gitlab.corp.net"],
  ])(
    "validates a GitLab token at the instance its origin names (%s)",
    async (remoteUrl, expected) => {
      let validatedAt: string | undefined

      const layer = makeTestLayer({
        git: {
          getRemoteUrl: () => Effect.succeed(remoteUrl),
          hasCommits: () => Effect.succeed(false),
          createBranch: () => Effect.void,
          commit: () => Effect.void,
          push: () => Effect.void,
        },
        gitlab: {
          validateToken: (_token, baseUrl) =>
            Effect.sync(() => {
              validatedAt = baseUrl
              return { user: { login: "tanuki" } }
            }),
        },
      })

      await Effect.runPromise(
        seedDefaultBranch("glpat-secret", { ...params, provider: "gitlab" }).pipe(
          Effect.provide(layer),
        ),
      )

      expect(validatedAt).toBe(expected)
    },
  )

  it.each([
    ["can't be read", undefined],
    ["is a local path", "/srv/git/platform/infra.git"],
    ["has an IPv6 zone id", "git@[fe80::1%eth0]:platform/infra.git"],
  ])("refuses a GitLab seed, without using the token, when the remote %s", async (_, remoteUrl) => {
    const used: string[] = []

    const layer = makeTestLayer({
      git: {
        ...(remoteUrl === undefined ? {} : { getRemoteUrl: () => Effect.succeed(remoteUrl) }),
        hasCommits: () => Effect.succeed(false),
        createBranch: () => Effect.sync(() => void used.push("createBranch")),
        commit: () => Effect.sync(() => void used.push("commit")),
        push: () => Effect.sync(() => void used.push("push")),
      },
      gitlab: {
        validateToken: (_token, baseUrl) =>
          Effect.sync(() => {
            used.push(`validateToken ${baseUrl}`)
            return { user: { login: "tanuki" } }
          }),
      },
    })

    const result = await Effect.runPromise(
      seedDefaultBranch("glpat-secret", { ...params, provider: "gitlab" }).pipe(
        Effect.result,
        Effect.provide(layer),
      ),
    )

    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") {
      expect((result.failure as GitError).stderr).toMatch(
        /GitLab instance.*origin.*before creating the default branch/,
      )
    }
    expect(used).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Nothing new to open a request with
// ---------------------------------------------------------------------------

describe("a new branch with nothing new", () => {
  // The block's run again with an empty Branch Name after a request was
  // opened: HEAD is on the request's branch, every commit of it is on
  // origin, and no file changed.
  it("refuses, and says to run the block again with the open request's branch as the Branch Name", async () => {
    const steps: string[] = []
    const layer = makeTestLayer({
      git: {
        getRemoteUrl: () => Effect.succeed("git@github.com:acme/infra.git"),
        getCurrentBranch: () => Effect.succeed("runbook/1"),
        status: () => Effect.succeed([]),
        stageAll: () => Effect.sync(() => void steps.push("stageAll")),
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
    }

    const result = await Effect.runPromise(
      createPullRequest("tok", params).pipe(Effect.result, Effect.provide(layer)),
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

// ---------------------------------------------------------------------------
// The commit's fallback author
// ---------------------------------------------------------------------------

describe("the commit's fallback author", () => {
  // Looked up with the token, so the token goes only where the request goes:
  // a GitHub Enterprise token never to github.com, a GitLab one only to the
  // instance origin is on.
  const checkedAt: string[] = []
  const git = {
    getRemoteUrl: () => Effect.succeed("git@gitlab.acme.com:group/project.git"),
    status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
    hasCommits: () => Effect.succeed(false),
    createBranch: () => Effect.void,
    stageAll: () => Effect.void,
    commit: () => Effect.void,
    push: () => Effect.void,
  }
  const layer = makeTestLayer({
    git,
    github: {
      validateToken: (_token, host) =>
        Effect.sync(() => {
          checkedAt.push(`github ${host}`)
          return { user: { login: "octocat" } }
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
          return { user: { login: "tanuki" } }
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
    host: "ghes.acme.com",
  }

  const flows: ReadonlyArray<readonly [string, () => Promise<unknown>, string]> = [
    [
      "a pull request",
      () => Effect.runPromise(createPullRequest("tok", request).pipe(Effect.provide(layer))),
      "github ghes.acme.com",
    ],
    [
      "a merge request",
      () => Effect.runPromise(createMergeRequest("tok", request).pipe(Effect.provide(layer))),
      "gitlab https://gitlab.acme.com",
    ],
    [
      "a GitHub default branch",
      () =>
        Effect.runPromise(
          seedDefaultBranch("tok", {
            repoPath: "/repo",
            branch: "main",
            provider: "github",
            host: "ghes.acme.com",
          }).pipe(Effect.provide(layer)),
        ),
      "github ghes.acme.com",
    ],
  ]

  it.each(flows)("for %s is checked at its host", async (_, flow, expected) => {
    checkedAt.length = 0
    await flow()
    expect(checkedAt).toEqual([expected])
  })
})

describe("the commit's fallback author, when the token's check fails", () => {
  // What each flow did, in order, when GitHub's and GitLab's check of the
  // token fails with `status` (and `kind`).
  const flowWith = async (
    flow:
      | "a pull request"
      | "a merge request"
      | "a GitHub default branch"
      | "a GitLab default branch",
    status: number,
    kind?: "network",
  ) => {
    const used: string[] = []
    const failure = { status, message: "Bad credentials", ...(kind === undefined ? {} : { kind }) }
    const opened = (p: { readonly headBranch: string }) =>
      Effect.sync(() => {
        used.push("open")
        return { url: "https://ghes.acme.com/o/r/pull/1", number: 1, branch: p.headBranch }
      })
    const layer = makeTestLayer({
      git: {
        getRemoteUrl: () => Effect.succeed("git@gitlab.acme.com:group/project.git"),
        status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
        hasCommits: () => Effect.succeed(false),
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
      host: "ghes.acme.com",
    }
    const seed = (provider: "github" | "gitlab") =>
      seedDefaultBranch("tok", {
        repoPath: "/repo",
        branch: "main",
        provider,
        host: "ghes.acme.com",
      })
    const effect: Effect.Effect<unknown, unknown, Layer.Success<typeof layer>> = flow ===
    "a pull request"
      ? createPullRequest("tok", request)
      : flow === "a merge request"
        ? createMergeRequest("tok", request)
        : seed(flow === "a GitHub default branch" ? "github" : "gitlab")
    const result = await Effect.runPromise(effect.pipe(Effect.result, Effect.provide(layer)))
    return { result, used }
  }

  const flows = [
    ["a pull request", "GitHubApiError"],
    ["a merge request", "GitLabApiError"],
    ["a GitHub default branch", "GitHubApiError"],
    ["a GitLab default branch", "GitLabApiError"],
  ] as const

  // A token the forge refuses would be refused by the request too, and on a
  // machine with no git identity the commit would fail first, in git's
  // words: the forge's 401 is what the caller is given.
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
        expect(used.at(-1)).toBe(flow.endsWith("request") ? "open" : "push")
      }
    },
  )
})

// ---------------------------------------------------------------------------
// Push credential username
// ---------------------------------------------------------------------------

describe("push credential username", () => {
  // Every PR/MR/seed push authenticates with its provider's username, the same
  // one git:clone uses: GitLab 16.x and older reject an OAuth token sent with
  // any username but `oauth2`.
  const prParams = {
    owner: "acme",
    repo: "infra",
    title: "Change",
    baseBranch: "main",
    headBranch: "runbook/1",
    commitMessage: "Change",
    repoPath: "/repo",
  }

  const recordPush = (onPush: (username: string | undefined) => void) => ({
    getRemoteUrl: () => Effect.succeed("git@gitlab.com:acme/infra.git"),
    status: () => Effect.succeed([{ path: "new.tf", status: "A" }]),
    hasCommits: () => Effect.succeed(false),
    createBranch: () => Effect.void,
    stageAll: () => Effect.void,
    commit: () => Effect.void,
    push: (_repo: string, _remote: string, _branch: string, options?: { username?: string }) =>
      Effect.sync(() => onPush(options?.username)),
  })

  it("createPullRequest pushes as `x-access-token`", async () => {
    let username: string | undefined
    const layer = makeTestLayer({
      git: recordPush((u) => (username = u)),
      github: {
        createPullRequest: (_token, p) =>
          Effect.succeed({
            url: "https://github.com/acme/infra/pull/1",
            number: 1,
            branch: p.headBranch,
          }),
      },
    })

    await Effect.runPromise(createPullRequest("tok", prParams).pipe(Effect.provide(layer)))

    expect(username).toBe("x-access-token")
  })

  it("createMergeRequest pushes as `oauth2`", async () => {
    let username: string | undefined
    const layer = makeTestLayer({
      git: recordPush((u) => (username = u)),
      gitlab: {
        createPullRequest: (_token, p) =>
          Effect.succeed({
            url: "https://gitlab.com/acme/infra/-/merge_requests/1",
            number: 1,
            branch: p.headBranch,
          }),
      },
    })

    await Effect.runPromise(createMergeRequest("tok", prParams).pipe(Effect.provide(layer)))

    expect(username).toBe("oauth2")
  })

  it("seedDefaultBranch pushes as the repo's provider", async () => {
    const usernames: Array<string | undefined> = []
    const layer = makeTestLayer({ git: recordPush((u) => usernames.push(u)) })

    for (const provider of ["gitlab", "github"] as const) {
      await Effect.runPromise(
        seedDefaultBranch("tok", { repoPath: "/repo", branch: "main", provider }).pipe(
          Effect.provide(layer),
        ),
      )
    }

    expect(usernames).toEqual(["oauth2", "x-access-token"])
  })
})
