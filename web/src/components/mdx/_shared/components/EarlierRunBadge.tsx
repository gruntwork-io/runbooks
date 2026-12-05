import { History } from "lucide-react"
import { cn } from "@/lib/utils"

/** What the badge says. */
const EARLIER_RUN_TEXT = "From an earlier run — run again to refresh"

/**
 * Marks a block's outputs, or its plan, restored from an earlier run, which
 * may describe Azure, the repository or the infrastructure as they no longer
 * are.
 */
export function EarlierRunBadge({
  className,
  "data-testid": testId,
}: {
  className?: string
  "data-testid"?: string
}) {
  return (
    <span
      data-testid={testId}
      title="This was restored from an earlier run. What it describes may have changed since."
      className={cn(
        "inline-flex items-center gap-1 rounded-sm border border-warning/30 bg-warning-muted px-1.5 py-0.5 text-xs text-warning-foreground",
        className,
      )}
    >
      <History className="size-3" aria-hidden="true" />
      {EARLIER_RUN_TEXT}
    </span>
  )
}
