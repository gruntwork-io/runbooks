import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { BlockId, type ResumedCheck } from "@runbooks/blocks-core/contract"
import { GitError, GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import type { PullRequestRef, PullRequestState } from "@runbooks/core/services/ForgeClient"
import {
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { gitPullRequest } from "./block.ts"

const blockId = Schema.decodeSync(BlockId)
const FOLDER = "/work/s/infra"
const TOKEN = "fake-github-token-5d1e"
const decodeProps = Schema.decodeUnknownSync(gitPullRequest.props)

const EARLIER = {
  provider: "github",
  number: 7,
  url: "https://github.com/acme/infra/pull/7",
  branch: "add-vpc",
  alreadyOpen: false,
  changed: true,
} as const

interface Given {
  readonly findings?: unknown
  readonly named?: boolean
  readonly env?: Record<string, string>
  readonly remote?: string
  readonly branches?: ReadonlySet<string> | "unreadable"
  readonly state?: PullRequestState | "unreadable"
}

const check = async (given: Given) => {
  const asked: PullRequestRef[] = []
  const answered =
    <E>(failure: () => E) =>
    (_token: string, request: PullRequestRef) =>
      Effect.suspend(() => {
        asked.push(request)
        return given.state === "unreadable"
          ? Effect.fail(failure())
          : Effect.succeed<PullRequestState>(given.state ?? "open")
      })
  const layer = Layer.mergeAll(
    makeTestGitClient({
      getRemoteUrl: () => Effect.succeed(given.remote ?? "https://github.com/acme/infra.git"),
      hasLocalBranch: (_folder, branch) =>
        given.branches === "unreadable"
          ? Effect.fail(new GitError({ command: "git rev-parse", stderr: "fatal", exitCode: 128 }))
          : Effect.succeed((given.branches ?? new Set(["main", "add-vpc"])).has(branch)),
    }),
    makeTestGitHubClient({
      pullRequestState: answered(() => new GitHubApiError({ status: 500, message: "no" })),
    }),
    makeTestGitLabClient({
      pullRequestState: answered(() => new GitLabApiError({ status: 500, message: "no" })),
    }),
    Layer.succeed(FileSystem, testFileSystem({}, [])),
  )
  const resumed = gitPullRequest.checkResumed
  if (resumed === undefined) throw new Error("GitPullRequest checks no resumed run.")
  const found = await Effect.runPromise(
    resumed(decodeProps({ title: "Open", repository: "infra" }), {
      env: Object.fromEntries(
        Object.entries({ GITHUB_TOKEN: TOKEN, ...given.env }).map(([name, value]) => [
          name,
          Redacted.make(value),
        ]),
      ),
      repository: Option.none(),
      ...("findings" in given ? { findings: given.findings as never } : { findings: EARLIER }),
      ...(given.named === false
        ? {}
        : {
            namedRepository: {
              block: blockId("infra"),
              path: FOLDER,
              remoteUrl: Option.none(),
              branch: Option.none(),
            },
          }),
    }).pipe(Effect.provide(layer)),
  )
  return { found: Option.getOrUndefined(found) as ResumedCheck | undefined, asked }
}

describe("a resumed GitPullRequest's check (checkResumed)", () => {
  it("says a request that was merged, or closed without being merged, can't be added to, and keeps the run", async () => {
    const merged = await check({ state: "merged" })
    const closed = await check({ state: "closed" })
    expect(merged.found).toMatchObject({
      _tag: "Changed",
      notice: {
        heading: "PR #7 was merged",
        message: expect.stringContaining(
          "PR #7, from add-vpc, was merged, so Git Push can't add to it.",
        ),
      },
    })
    expect(closed.found).toMatchObject({
      _tag: "Changed",
      notice: {
        heading: "PR #7 was closed",
        message: expect.stringContaining("was closed without being merged"),
      },
    })
    expect(merged.asked).toEqual([{ owner: "acme", repo: "infra", number: 7 }])
  })

  it("adds that the branch is gone too, when it is", async () => {
    const { found } = await check({ state: "merged", branches: new Set(["main"]) })
    expect(found?.notice.message).toContain("add-vpc isn't a branch of this repository either.")
  })

  it("says nothing of an open request whose branch is in the repository", async () => {
    const { found, asked } = await check({ state: "open" })
    expect(found).toBeUndefined()
    expect(asked).toHaveLength(1)
  })

  it("says the branch of an open request isn't in the repository, and what to do", async () => {
    const { found } = await check({ state: "open", branches: new Set(["main"]) })
    expect(found).toMatchObject({
      _tag: "Changed",
      notice: {
        heading: "The branch of PR #7 isn't in this repository",
        message: expect.stringContaining("Fetch it from origin and check it out"),
      },
    })
  })

  it("says the branch isn't there when the state can't be read, and nothing when it is there", async () => {
    const gone = await check({ state: "unreadable", branches: new Set(["main"]) })
    expect(gone.found?.notice.heading).toBe("The branch of PR #7 isn't in this repository")
    const there = await check({ state: "unreadable" })
    expect(there.found).toBeUndefined()
  })

  it("takes a branch git can't be asked about as there, and a merge request on GitLab in its words", async () => {
    const unknown = await check({ state: "open", branches: "unreadable" })
    expect(unknown.found).toBeUndefined()
    const gitlab = await check({
      state: "merged",
      remote: "https://gitlab.com/acme/infra.git",
      env: { GITLAB_TOKEN: "fake-gitlab-token-77b0" },
      findings: {
        ...EARLIER,
        provider: "gitlab",
        number: 3,
        url: "https://gitlab.com/acme/infra/-/merge_requests/3",
      },
    })
    expect(gitlab.found?.notice.heading).toBe("MR !3 was merged")
  })

  it("asks nothing and finds nothing for a run with no findings, findings of no shape of its own, or no repository the block names", async () => {
    for (const given of [
      { findings: undefined },
      { findings: {} },
      { findings: { ...EARLIER, number: "7" } },
      { named: false },
    ] as const) {
      const { found, asked } = await check({ state: "merged", ...given })
      expect(found, JSON.stringify(given)).toBeUndefined()
      expect(asked, JSON.stringify(given)).toEqual([])
    }
  })

  it("reads no state with no token for the request's provider, and still says its branch is gone", async () => {
    const { found, asked } = await check({
      state: "merged",
      env: { GITHUB_TOKEN: "" },
      branches: new Set(["main"]),
    })
    expect(asked).toEqual([])
    expect(found?.notice.heading).toBe("The branch of PR #7 isn't in this repository")
  })
})
