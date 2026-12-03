import { describe, it, expect } from "vitest"
import {
  knownMergeConditions,
  mergeConditionsError,
  pullRequestRepo,
  unmetMergeCondition,
} from "../mergeConditions"

describe("unmetMergeCondition", () => {
  const facts = { uncommittedFiles: 0, unpushedCommits: 0, checking: false }

  it("holds with no conditions, whatever the clone has", () => {
    expect(
      unmetMergeCondition([], { uncommittedFiles: 3, unpushedCommits: 2, checking: true }),
    ).toBeUndefined()
  })

  it("says how many files no-uncommitted-changes is waiting on", () => {
    const condition = ["no-uncommitted-changes"] as const
    expect(unmetMergeCondition(condition, facts)).toBeUndefined()
    expect(unmetMergeCondition(condition, { ...facts, uncommittedFiles: 1 })).toBe(
      "1 file isn't committed yet. Push it to the pull request before merging.",
    )
    expect(unmetMergeCondition(condition, { ...facts, checking: true })).toMatch(/^Checking/)
  })

  it("waits for commits that were committed but never pushed, as when a push failed", () => {
    const condition = ["no-uncommitted-changes"] as const
    expect(unmetMergeCondition(condition, { ...facts, unpushedCommits: 2 })).toBe(
      "2 commits aren't pushed yet. Push them to the pull request before merging.",
    )
    expect(unmetMergeCondition(condition, { ...facts, unpushedCommits: null })).toMatch(/^Checking/)
  })
})

describe("pullRequestRepo", () => {
  it("reads the owner and repository from the pull request's URL", () => {
    expect(pullRequestRepo("https://github.com/acme/infra-live/pull/7")).toEqual({
      owner: "acme",
      repo: "infra-live",
    })
    expect(pullRequestRepo("not a url")).toBeUndefined()
    expect(pullRequestRepo("https://github.com/acme")).toBeUndefined()
  })
})

describe("mergeConditionsError", () => {
  it("accepts known conditions with allowPullRequestMerge, and none at all", () => {
    expect(mergeConditionsError("GitHubPullRequest", true, ["no-uncommitted-changes"])).toBeNull()
    expect(mergeConditionsError("GitHubPullRequest", false, [])).toBeNull()
  })

  it("names every keyword it doesn't know", () => {
    expect(mergeConditionsError("GitHubPullRequest", true, ["a", "b"])?.message).toBe(
      `The <GitHubPullRequest> block's allowPullRequestMergeConditions names "a", "b", which aren't conditions it knows.`,
    )
  })

  it("asks for a list when given one keyword as a string", () => {
    expect(
      mergeConditionsError("GitHubPullRequest", true, "no-uncommitted-changes")?.message,
    ).toMatch(/must be a list/)
    expect(knownMergeConditions("no-uncommitted-changes")).toEqual([])
  })

  it("keeps only the known conditions", () => {
    expect(knownMergeConditions(["no-uncommitted-changes", "a"])).toEqual([
      "no-uncommitted-changes",
    ])
  })
})
