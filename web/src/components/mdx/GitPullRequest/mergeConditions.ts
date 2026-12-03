import type { AppError } from "@/types/error"

/**
 * The conditions a runbook can add, by keyword, before a block enables
 * Merge, on top of GitHub's own rules. Each is logic the block checks, so a
 * runbook names one instead of writing an expression.
 */
export const PULL_REQUEST_MERGE_CONDITIONS = ["no-uncommitted-changes"] as const

export type PullRequestMergeCondition = (typeof PULL_REQUEST_MERGE_CONDITIONS)[number]

/** What the conditions read about the block's clone. */
export interface MergeConditionFacts {
  /** Files the clone has changed and not committed. */
  readonly uncommittedFiles: number
  /** Commits on the clone's branch that the pull request's branch lacks; null while unknown. */
  readonly unpushedCommits: number | null
  /** Whether the clone's changes are still being read. */
  readonly checking: boolean
}

/** Why a condition in `conditions` doesn't hold, or undefined when they all do. */
export function unmetMergeCondition(
  conditions: readonly PullRequestMergeCondition[],
  facts: MergeConditionFacts,
): string | undefined {
  if (conditions.includes("no-uncommitted-changes")) {
    if (facts.checking) return "Checking the clone for changes that aren't committed..."
    const n = facts.uncommittedFiles
    if (n > 0) {
      return `${n === 1 ? "1 file isn't" : `${n} files aren't`} committed yet. Push ${n === 1 ? "it" : "them"} to the pull request before merging.`
    }
    const c = facts.unpushedCommits
    if (c === null) return "Checking the clone for commits that aren't pushed..."
    if (c > 0) {
      return `${c === 1 ? "1 commit isn't" : `${c} commits aren't`} pushed yet. Push ${c === 1 ? "it" : "them"} to the pull request before merging.`
    }
  }
  return undefined
}

const isCondition = (name: string): name is PullRequestMergeCondition =>
  (PULL_REQUEST_MERGE_CONDITIONS as readonly string[]).includes(name)

/**
 * The configuration error for merge conditions a block can't use: ones it
 * doesn't know, or any without `allowPullRequestMerge`. Null when they're fine.
 */
export function mergeConditionsError(
  blockType: string,
  allowPullRequestMerge: boolean,
  conditions: unknown,
): AppError | null {
  if (!Array.isArray(conditions)) {
    return {
      message: `The <${blockType}> block's allowPullRequestMergeConditions must be a list.`,
      details:
        'Write it as a list, such as allowPullRequestMergeConditions={["no-uncommitted-changes"]}.',
    }
  }
  if (conditions.length === 0) return null
  if (!allowPullRequestMerge) {
    return {
      message: `The <${blockType}> block's allowPullRequestMergeConditions needs allowPullRequestMerge.`,
      details: "Add allowPullRequestMerge, or remove allowPullRequestMergeConditions.",
    }
  }
  const unknown = conditions.filter((name) => !isCondition(String(name))).map(String)
  if (unknown.length === 0) return null
  return {
    message: `The <${blockType}> block's allowPullRequestMergeConditions names ${unknown.map((name) => `"${name}"`).join(", ")}, which ${unknown.length === 1 ? "isn't a condition" : "aren't conditions"} it knows.`,
    details: `The conditions are: ${PULL_REQUEST_MERGE_CONDITIONS.join(", ")}.`,
  }
}

/** The conditions as the block checks them, once mergeConditionsError has found none it doesn't know. */
export const knownMergeConditions = (conditions: unknown) =>
  Array.isArray(conditions) ? conditions.filter(isCondition) : []

/** The owner and repository of a GitHub pull request's URL, such as `https://github.com/acme/live/pull/7`. */
export function pullRequestRepo(url: string): { owner: string; repo: string } | undefined {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean)
    const pull = parts.lastIndexOf("pull")
    if (pull < 2) return undefined
    return { owner: parts.slice(0, pull - 1).join("/"), repo: parts[pull - 1]! }
  } catch {
    return undefined
  }
}
