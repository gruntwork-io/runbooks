/**
 * The badge that marks what was restored from an earlier run, a block's
 * outputs or a plan, which may describe Azure, a repository or the
 * infrastructure as they no longer are, as today's EarlierRunBadge.tsx has
 * it. The block under its status, its outputs' bar and a plan view draw this
 * one. Its words have a colon where today's has an em dash. A caller's
 * `className` goes beside the badge's own, as View Plan's keeps it on one line.
 */
import { History } from "lucide-react"
import { cn } from "@runbooks/ui/cn"

export function EarlierRunBadge({ className }: { readonly className?: string }) {
  return (
    <span
      className={cn("earlier-run-badge", className)}
      title="This was restored from an earlier run. What it describes may have changed since."
    >
      <History aria-hidden="true" />
      From an earlier run: run again to refresh
    </span>
  )
}
