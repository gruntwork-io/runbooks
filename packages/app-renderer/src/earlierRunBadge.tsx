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
