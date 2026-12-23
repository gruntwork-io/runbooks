import type { GeneratedCounts } from "./generatedFiles.ts"
import { heldTitle, type PendingSummary } from "./pendingText.ts"
import { plural } from "./words.ts"

export type FilesBadge =
  | { readonly tone: "held"; readonly count: number; readonly held: string }
  | { readonly tone: "pending" | "reviewed"; readonly count: number }
  | {
      readonly tone: "unreviewed"
      readonly count: number
      readonly unreviewed: number
      readonly more?: true
    }

export function filesBadge(
  waiting: PendingSummary,
  generated: GeneratedCounts | undefined,
): FilesBadge | undefined {
  const { count } = waiting
  if (count > 0) {
    const held = heldTitle(waiting)
    return held === undefined ? { tone: "pending", count } : { tone: "held", count, held }
  }
  if (generated === undefined) return undefined
  const { files, unreviewed, more } = generated
  if (more === true) return { tone: "unreviewed", count: files, unreviewed, more }
  return unreviewed > 0
    ? { tone: "unreviewed", count: files, unreviewed }
    : { tone: "reviewed", count: files }
}

export const badgeNumber = (badge: FilesBadge): string =>
  badge.tone === "unreviewed" && badge.more === true ? `${badge.count}+` : `${badge.count}`

const stateOf = (badge: FilesBadge): string => {
  switch (badge.tone) {
    case "held":
      return `${plural(badge.count, "change waits", "changes wait")}, ${badge.held}`
    case "pending":
      return plural(badge.count, "change waits", "changes wait")
    case "unreviewed":
      if (badge.more === true)
        return badge.unreviewed === 0
          ? `more than ${badge.count} files`
          : `${badge.unreviewed} of more than ${badge.count} not reviewed`
      return badge.count === 1
        ? "1 file, not reviewed"
        : `${badge.unreviewed} of ${badge.count} not reviewed`
    case "reviewed":
      return plural(badge.count, "file", "files")
    default: {
      const unhandled: never = badge
      throw new Error(`The Files button has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

export function filesWords(shown: boolean, badge: FilesBadge | undefined): string {
  const does = shown ? "Hide files" : "Show files"
  return badge === undefined ? does : `${does}. ${stateOf(badge)}`
}
