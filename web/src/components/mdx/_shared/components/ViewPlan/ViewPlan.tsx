import { ChevronRight, FileDiff } from "lucide-react"
import { useId, useRef, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { LogEntry } from "@/hooks/useApiExec"
import { shownText } from "@/lib/logs"
import type { PlanAction, PlanCounts, PlanSummary, PlanUnit } from "@/lib/planSummary"
import { cn } from "@/lib/utils"
import { ResultIcon, SegmentFill } from "./ActionMarks"
import {
  barPhrases,
  countPhrases,
  isQuiet,
  REPLACE_HINT,
  unitCrumb,
  unitResult,
  unplannedNote,
  type ResultKind,
  type TabKey,
} from "./planView"
import { UnitDetail } from "./UnitDetail"

interface ViewPlanProps {
  /** What the plans the script wrote to $RUNBOOK_PLAN_DIR will change */
  plan: PlanSummary | null
  /** The run's log, to tell which units have lines in it */
  logs: readonly LogEntry[]
  /** Shows the log's lines for a unit: those with `[unit]` in them */
  onShowInLogs?: (unit: string) => void
}

/** The overview's chips: how many units ended each way. */
const RESULT_CHIPS: readonly { kind: ResultKind; label: string }[] = [
  { kind: "planned", label: "with changes" },
  { kind: "unchanged", label: "with no changes" },
  { kind: "failed", label: "failed" },
  { kind: "early", label: "stopped early" },
  { kind: "excluded", label: "excluded" },
]

/** The overview's grid: unit, result (as wide as "Planned on retry") and bar. */
const ROW_GRID =
  "grid grid-cols-[minmax(0,1fr)_7rem_7.5rem] @2xl:grid-cols-[minmax(0,1fr)_7rem_minmax(7.5rem,16rem)] items-center gap-x-2 px-2.5"

const barTotal = (counts: PlanCounts): number =>
  barPhrases(counts).reduce((sum, { count }) => sum + count, 0)

/** A segment is never narrower than this, in pixels, so the smallest can still be seen and hit. */
const SEGMENT_MIN = 6

/**
 * The block's plan as a stack overview: the stack's totals as one bar, and a
 * row per unit with its result and a bar of what it changes, on one scale for
 * the whole stack. A segment says its count on hover or focus, and a unit's
 * opens the unit on that action. A unit opens under its row, with a tab for
 * each action it changes resources by, which gives the exact counts, and
 * each one's change in plan notation. Units with no changes fold into one
 * line.
 */
export function ViewPlan({ plan, logs, onShowInLogs }: ViewPlanProps) {
  const [open, setOpen] = useState(true)
  // The open unit: undefined until the reader picks one, null once they close it.
  const [chosen, setChosen] = useState<string | null | undefined>(undefined)
  const [showQuiet, setShowQuiet] = useState(false)
  // Each unit's open tab, so a unit opened again shows the tab the reader left.
  const [tabs, setTabs] = useState<Record<string, TabKey>>({})
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const detailIds = useId()
  if (!plan) return null

  const units = plan.units
  // A plan of one unit opens on it.
  const openUnit = chosen === undefined ? (units.length === 1 ? units[0]!.name : null) : chosen
  const quiet = units.filter(isQuiet)
  const loud = units.filter((u) => !isQuiet(u))
  const scale = Math.max(1, ...units.map((u) => barTotal(u.counts)))
  const hasUnit = (name: string) => units.some((u) => u.name === name)

  /** Open a unit, showing it if it's folded away, and move to its row. */
  const goToUnit = (name: string) => {
    const unit = units.find((u) => u.name === name)
    if (!unit) return
    if (isQuiet(unit)) setShowQuiet(true)
    setChosen(name)
    rows.current.get(name)?.focus()
  }

  /** Open a unit on one action's tab, as a segment of its bar does. */
  const openOn = (name: string, tab: TabKey) => {
    setTabs({ ...tabs, [name]: tab })
    setChosen(name)
  }

  const inLogs = (name: string) => logs.some((entry) => shownText(entry.line).includes(`[${name}]`))

  const unitRow = (unit: PlanUnit) => {
    const result = unitResult(unit)
    const isOpen = openUnit === unit.name
    const phrases = countPhrases(unit.counts)
    // Imports, moves and forgets have no segment, so a unit with only those says them.
    const segments = barPhrases(unit.counts)
    const counted = segments.length > 0
    const note =
      result.kind === "planned"
        ? phrases.length > 0
          ? phrases.map((p) => p.text).join(", ")
          : "Only outputs change"
        : result.kind === "unchanged"
          ? "Nothing changes"
          : unplannedNote(unit)
    const crumb = unitCrumb(unit.name)
    const label = [`${unit.name}: ${result.text}`, ...phrases.map((p) => p.text)].join(", ")
    // A note in place of the bar that says more than the label (why a unit
    // didn't plan, or that only its outputs change) ends the label too.
    const noteSaysMore =
      !counted && (result.kind === "planned" ? phrases.length === 0 : result.kind !== "unchanged")
    const detailId = `${detailIds}-${units.indexOf(unit)}`
    return (
      <div key={unit.name} className="relative border-border not-first:border-t">
        <button
          type="button"
          ref={(el) => {
            if (el) rows.current.set(unit.name, el)
            else rows.current.delete(unit.name)
          }}
          aria-expanded={isOpen}
          aria-controls={isOpen ? detailId : undefined}
          aria-label={noteSaysMore ? `${label}. ${note}` : label}
          onClick={() => setChosen(isOpen ? null : unit.name)}
          className={cn(
            ROW_GRID,
            "h-9 w-full cursor-pointer text-left text-[13px] hover:bg-foreground/5",
            isOpen && "bg-panel-selected hover:bg-panel-selected",
          )}
        >
          <span className="flex min-w-0 font-mono text-xs whitespace-pre">
            {/* Not truncate: its nowrap would drop the space before the leaf. */}
            <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre text-panel-muted-foreground">
              {crumb.parent}
            </span>
            <span className="shrink-0 font-semibold text-foreground">{crumb.leaf}</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-foreground">
            <ResultIcon kind={result.kind} />
            {result.text}
          </span>
          {!counted && <span className="col-[3/-1] truncate text-xs text-foreground">{note}</span>}
        </button>
        {counted && (
          // Over the row's bar column, beside the row's button rather than in
          // it. Only the segments take clicks: one beside the bar reaches the row.
          <div className={cn(ROW_GRID, "pointer-events-none absolute inset-x-0 top-0 h-9")}>
            {/* As long as the unit's share of the largest total, and its
              segments share that by count. One too small to see or hit keeps
              SEGMENT_MIN, which the larger ones give up, so the bar never
              runs past its column. Each segment is as tall as the row. */}
            <span
              className="col-start-3 flex h-9 gap-px"
              style={{
                width: `max(${segments.length * (SEGMENT_MIN + 1) - 1}px, ${(barTotal(unit.counts) / scale) * 100}%)`,
              }}
            >
              {segments.map(({ action, count, text }) => {
                const says = `${text} in ${unit.name}`
                return (
                  <Tooltip key={action}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label={says}
                        onClick={() => openOn(unit.name, action)}
                        className="pointer-events-auto flex cursor-pointer items-center rounded-[2px] hover:brightness-125 focus-visible:outline-2 focus-visible:outline-offset-0"
                        style={{ flex: `${count} 1 0`, minWidth: `${SEGMENT_MIN}px` }}
                      >
                        <SegmentFill action={action} />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">{says}</TooltipContent>
                  </Tooltip>
                )
              })}
            </span>
          </div>
        )}
        {isOpen && (
          <div id={detailId} className="bg-panel-selected px-2 pb-2.5">
            <UnitDetail
              key={unit.name}
              unit={unit}
              tab={tabs[unit.name]}
              onTabChange={(tab) => setTabs({ ...tabs, [unit.name]: tab })}
              onShowInLogs={
                onShowInLogs && inLogs(unit.name) ? () => onShowInLogs(unit.name) : undefined
              }
              onOpenUnit={goToUnit}
              hasUnit={hasUnit}
            />
          </div>
        )}
      </div>
    )
  }

  const totals = countPhrases(plan.totals)
  const totalSegments = barPhrases(plan.totals)
  const unitsWith = (action: PlanAction) =>
    units.filter((u) => countPhrases(u.counts).some((p) => p.action === action)).length

  return (
    <div className="rounded-sm border border-border" data-testid="view-plan">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 text-left transition-colors hover:bg-accent"
      >
        <span className="flex items-center gap-2">
          <ChevronRight
            aria-hidden
            className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")}
          />
          <FileDiff aria-hidden className="size-4 text-muted-foreground" />
          <span className="text-sm text-foreground">View Plan</span>
        </span>
        {/* The stack's totals as one bar, in the units' fills. Its name says
          every count, and each segment says its own on hover. A plan with only
          imports, moves or forgets has no bar, so it says them. */}
        {totalSegments.length > 0 ? (
          <span
            role="img"
            aria-label={totals.map((p) => p.text).join(", ")}
            className="flex h-2.5 w-44 gap-px"
          >
            {totalSegments.map(({ action, count, text }) => {
              const n = unitsWith(action)
              const tip = `${text} in ${n} ${n === 1 ? "unit" : "units"}${action === "replace" ? `. ${REPLACE_HINT}` : ""}`
              return (
                <Tooltip key={action}>
                  <TooltipTrigger asChild>
                    <span className="flex min-w-1" style={{ flex: `${count} 1 0` }}>
                      <SegmentFill action={action} />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{tip}</TooltipContent>
                </Tooltip>
              )
            })}
          </span>
        ) : (
          totals.length > 0 && (
            <span className="text-xs text-foreground">{totals.map((p) => p.text).join(", ")}</span>
          )
        )}
        <span className="text-xs text-panel-muted-foreground">
          {units.length} {units.length === 1 ? "unit" : "units"}
        </span>
      </button>

      {open && (
        <div className="@container flex flex-col gap-3 rounded-b-sm border-t border-border bg-panel p-3">
          {units.length > 1 && (
            <div
              role="group"
              aria-label="Units by result"
              className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5"
            >
              {RESULT_CHIPS.map(({ kind, label }) => {
                const ofKind = units.filter((u) => unitResult(u).kind === kind)
                if (ofKind.length === 0) return null
                return (
                  <button
                    key={kind}
                    type="button"
                    aria-expanded={kind === "unchanged" ? showQuiet : undefined}
                    onClick={() =>
                      kind === "unchanged" ? setShowQuiet(!showQuiet) : goToUnit(ofKind[0]!.name)
                    }
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded px-1 text-xs whitespace-nowrap text-foreground hover:bg-foreground/5"
                  >
                    <ResultIcon kind={kind} />
                    {ofKind.length} {label}
                  </button>
                )
              })}
            </div>
          )}

          <section aria-label="Units" className="overflow-hidden rounded-sm border border-border">
            <div
              aria-hidden
              className={cn(
                ROW_GRID,
                "h-[30px] border-b border-border text-xs text-panel-muted-foreground",
              )}
            >
              <span>Unit</span>
              <span>Result</span>
              <span>Changes</span>
            </div>
            {loud.map(unitRow)}
            {quiet.length > 0 && (
              <div className="border-border not-first:border-t">
                <button
                  type="button"
                  aria-expanded={showQuiet}
                  onClick={() => setShowQuiet(!showQuiet)}
                  className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-2 text-left text-xs text-foreground hover:bg-foreground/5"
                >
                  <ChevronRight
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0 text-panel-muted-foreground transition-transform",
                      showQuiet && "rotate-90",
                    )}
                  />
                  <ResultIcon kind="unchanged" />
                  <span className="whitespace-nowrap">
                    {quiet.length === 1 ? "1 unit has" : `${quiet.length} units have`} no changes
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-panel-muted-foreground">
                    {quiet.map((u) => u.name).join(", ")}
                  </span>
                </button>
              </div>
            )}
            {showQuiet && quiet.map(unitRow)}
          </section>
        </div>
      )}
    </div>
  )
}
