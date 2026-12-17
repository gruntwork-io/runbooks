import {
  ArrowRight,
  ArrowRightFromLine,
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
import { cn } from "@runbooks/ui/cn"
import type { PlanAction } from "@runbooks/core/protocol"
import type { ResultKind, TabKey } from "./planView.ts"

const ICON: Record<TabKey, LucideIcon> = {
  create: Plus,
  update: Pencil,
  replace: RefreshCw,
  delete: Trash2,
  forget: Unlink,
  import: Import,
  move: ArrowRight,
  read: Eye,
  outputs: ArrowRightFromLine,
}

const ICON_COLOR: Record<TabKey, string> = {
  create: "text-panel-success",
  update: "text-warning-foreground",
  forget: "text-warning-foreground",
  replace: "text-panel-destructive",
  delete: "text-panel-destructive",
  import: "text-panel-info",
  move: "text-panel-info",
  read: "text-panel-muted-foreground",
  outputs: "text-panel-muted-foreground",
}

export const ACTION_FILL: Record<TabKey, string> = {
  create: "shadow-[inset_0_0_0_1.5px_var(--panel-success)]",
  update: "bg-panel-warning shadow-[inset_0_0_0_1px_var(--warning-foreground)]",
  forget:
    "bg-[repeating-linear-gradient(45deg,var(--panel-warning)_0_3px,var(--panel-warning-stripe)_3px_6px)] shadow-[inset_0_0_0_1px_var(--warning-foreground)]",
  replace:
    "bg-[repeating-linear-gradient(135deg,var(--panel-destructive-fill)_0_2px,var(--destructive-muted)_2px_4px)] shadow-[inset_0_0_0_1px_var(--panel-destructive-fill)]",
  delete: "bg-panel-destructive-fill",
  import: "shadow-[inset_0_0_0_1.5px_var(--panel-info)]",
  move: "bg-info",
  read: "shadow-[inset_0_0_0_1.5px_var(--panel-muted-foreground)]",
  outputs: "bg-foreground",
}

export const KEEP_COLORS = "[forced-color-adjust:none]"

const DISPLAY_BLOCK = "[display:block]"

export function SegmentFill({ action }: { action: TabKey }) {
  return (
    <span
      aria-hidden
      className={cn(DISPLAY_BLOCK, "h-2.5 w-full rounded-[1px]", KEEP_COLORS, ACTION_FILL[action])}
    />
  )
}

const NONE_LINE: Partial<Record<PlanAction, string>> = {
  create: "bg-panel-success",
  update: "h-1 rounded-none bg-panel-warning shadow-[inset_0_0_0_1px_var(--warning-foreground)]",
  replace:
    "bg-[repeating-linear-gradient(90deg,var(--panel-destructive)_0_2px,transparent_2px_4px)]",
  delete: "bg-panel-destructive",
}

export function NoneMark({ action }: { action: PlanAction }) {
  return (
    <span
      aria-hidden
      className={cn(DISPLAY_BLOCK, "h-0.5 w-full rounded-full", KEEP_COLORS, NONE_LINE[action])}
    />
  )
}

export function ActionLabel({
  action,
  text,
  strong = false,
}: {
  action: TabKey
  text: string
  strong?: boolean
}) {
  const Icon = ICON[action]
  return (
    <>
      <Icon aria-hidden className={cn("size-3 shrink-0", ICON_COLOR[action])} />
      <span
        data-text={text}
        className={cn(
          "inline-flex flex-col after:invisible after:h-0 after:overflow-hidden after:font-semibold after:content-[attr(data-text)_/_'']",
          strong && "font-semibold",
        )}
      >
        {text}
      </span>
    </>
  )
}

const RESULT_ICON: Record<ResultKind, { icon: LucideIcon; className: string }> = {
  planned: { icon: CircleCheck, className: "text-panel-success" },
  unchanged: { icon: CircleMinus, className: "text-panel-muted-foreground" },
  failed: { icon: CircleX, className: "text-panel-destructive" },
  early: { icon: CirclePause, className: "text-warning-foreground" },
  excluded: { icon: Ban, className: "text-panel-muted-foreground" },
}

export function ResultIcon({ kind }: { kind: ResultKind }) {
  const { icon: Icon, className } = RESULT_ICON[kind]
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />
}
