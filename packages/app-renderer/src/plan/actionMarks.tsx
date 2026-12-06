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

/** Each action's icon, and the outputs', as a unit's tabs show them. */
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

/**
 * Each action's fill, the one mark of an action wherever the panel shows it:
 * a bar's segment and an open tab's underline. Fills differ by pattern as
 * well as hue: Create is an outline, Update and Destroy are solid, Replace
 * is hatched. Each one's edge is 3:1 or more on the panel in both themes.
 *
 * Update and Forget are light amber, so they differ in lightness from the
 * reds of Destroy and Replace for a reader who can't tell the hues apart.
 * Their edge, in warning-foreground, is what meets 3:1. Forget's hatch is
 * wider and slopes the other way from Replace's, so the two differ in shape
 * as well as in color.
 *
 * The colors are the themes' own variables, not the --color-* ones: those
 * are set where they're declared, at the root, so they'd miss a value that's
 * set below it, such as a theme on a wrapper, or a panel's tone.
 */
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

/**
 * What a forced-colors theme, such as Windows high contrast, leaves of an
 * action's mark: with its colors, gradient and ring set aside, every fill is
 * the page's color. The marks keep their own, as a chart's would.
 */
export const KEEP_COLORS = "[forced-color-adjust:none]"

/**
 * Tailwind's `block`, by its property: app.css's `.block` is a block's
 * frame, which would draw a mark as a padded, bordered card.
 */
const DISPLAY_BLOCK = "[display:block]"

/** A bar segment's fill: as tall as the bar, whatever the height of what holds it. */
export function SegmentFill({ action }: { action: TabKey }) {
  return (
    <span
      aria-hidden
      className={cn(DISPLAY_BLOCK, "h-2.5 w-full rounded-[1px]", KEEP_COLORS, ACTION_FILL[action])}
    />
  )
}

/**
 * The header bar's line for a main action the plan has none of: across the
 * bar's middle in the action's icon color, at 3:1 or more on the panel, and
 * thin, so it can't pass for a small count. Replace's is broken, as its fill
 * is hatched, and Update's is its fill in its edge, so neither is Destroy's:
 * dark ambers and reds are close for a reader who can't tell hues apart.
 */
const NONE_LINE: Partial<Record<PlanAction, string>> = {
  create: "bg-panel-success",
  update: "h-1 rounded-none bg-panel-warning shadow-[inset_0_0_0_1px_var(--warning-foreground)]",
  replace:
    "bg-[repeating-linear-gradient(90deg,var(--panel-destructive)_0_2px,transparent_2px_4px)]",
  delete: "bg-panel-destructive",
}

/** An action with none, as the header's bar shows it. */
export function NoneMark({ action }: { action: PlanAction }) {
  return (
    <span
      aria-hidden
      className={cn(DISPLAY_BLOCK, "h-0.5 w-full rounded-full", KEEP_COLORS, NONE_LINE[action])}
    />
  )
}

/**
 * An action's icon and words, such as "24 to create". Strong, the words are
 * bold. They take their bold width either way, so a tab doesn't grow when
 * it's picked: a hidden bold copy, with no text of its own for a screen
 * reader, holds the width.
 */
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

/** A unit's result as an icon, which differs by shape as well as color. */
export function ResultIcon({ kind }: { kind: ResultKind }) {
  const { icon: Icon, className } = RESULT_ICON[kind]
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />
}
