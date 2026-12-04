import {
  ArrowRight,
  Ban,
  CircleCheck,
  CircleMinus,
  CirclePause,
  CircleX,
  Eye,
  Import,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Unlink,
  type LucideIcon,
} from "lucide-react"
import type { ReactNode } from "react"
import type { PlanAction } from "@/lib/planSummary"
import { cn } from "@/lib/utils"
import type { ResultKind } from "./planView"

export const ACTION_ICON: Record<PlanAction, LucideIcon> = {
  create: Plus,
  update: Pencil,
  replace: RefreshCw,
  delete: Trash2,
  forget: Unlink,
  import: Import,
  move: ArrowRight,
  read: Eye,
}

/**
 * Each action's pill. Destroy is the only solid one, so it stands apart by
 * lightness as well as hue; create is an outline; replace has an outline
 * where update has none.
 */
const PILL: Record<PlanAction, string> = {
  create: "border-panel-success/60 text-panel-success",
  update: "bg-warning-muted text-warning-foreground",
  forget: "bg-warning-muted text-warning-foreground",
  replace: "border-panel-destructive bg-destructive-muted text-panel-destructive",
  delete: "bg-destructive text-background",
  import: "bg-info-muted text-panel-info",
  move: "bg-info-muted text-panel-info",
  read: "border-border text-panel-muted-foreground",
}

/** The color of an action's icon where it stands alone, as in a unit's count phrases. */
export const ACTION_TEXT: Record<PlanAction, string> = {
  create: "text-panel-success",
  update: "text-warning-foreground",
  forget: "text-warning-foreground",
  replace: "text-panel-destructive",
  delete: "text-panel-destructive",
  import: "text-panel-info",
  move: "text-panel-info",
  read: "text-panel-muted-foreground",
}

/** An action's icon and a word or phrase for it, as a pill. */
export function ActionPill({
  action,
  title,
  children,
}: {
  action: PlanAction
  title?: string | undefined
  children: ReactNode
}) {
  const Icon = ACTION_ICON[action]
  return (
    <span
      title={title}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border border-transparent px-1.5 text-xs font-semibold",
        PILL[action],
      )}
    >
      <Icon aria-hidden className="size-3" />
      {children}
    </span>
  )
}

const RESULT_ICON: Record<ResultKind, { icon: LucideIcon; className: string }> = {
  planned: { icon: CircleCheck, className: "text-panel-success" },
  unchanged: { icon: CircleMinus, className: "text-panel-muted-foreground" },
  failed: { icon: CircleX, className: "text-panel-destructive" },
  early: { icon: CirclePause, className: "text-warning-foreground" },
  excluded: { icon: Ban, className: "text-panel-muted-foreground" },
}

/** A unit's result as an icon, which differs by shape as well as color. */
export function ResultIcon({ kind }: { kind: ResultKind }) {
  const { icon: Icon, className } = RESULT_ICON[kind]
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />
}
