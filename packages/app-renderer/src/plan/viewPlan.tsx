import { ChevronRight, FileDiff, History } from "lucide-react"
import { Fragment, useId, useRef, useState, type ReactElement } from "react"
import {
  markedOneLine,
  type PlanAction,
  type PlanCounts,
  type PlanUnit,
  type PlanView,
} from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"
import { ScriptText } from "../scriptText.tsx"
import { NoneMark, ResultIcon, SegmentFill } from "./actionMarks.tsx"
import {
  barPhrases,
  countPhrases,
  legendPhrases,
  isQuiet,
  REPLACE_HINT,
  rovingMove,
  unitCrumb,
  unitResult,
  unplannedNote,
  type ResultKind,
  type TabKey,
} from "./planView.ts"
import { Tip } from "./tooltip.tsx"
import { UnitDetail } from "./unitDetail.tsx"

interface ViewPlanProps {
  /**
   * What the plans the script wrote to $RUNBOOK_PLAN_DIR will change, and
   * whether it was restored from an earlier run, so what it describes may
   * have changed
   */
  readonly plan: PlanView
  /** Whether the run's log has a line with this text in it, as typed */
  readonly logHas: (text: string) => boolean
  /** Shows the log's lines for a unit: those with `[unit]` in them */
  readonly onShowInLogs: (unit: string) => void
}

/** The overview's chips: how many units ended each way. */
const RESULT_CHIPS: readonly { kind: ResultKind; label: string }[] = [
  { kind: "planned", label: "with changes" },
  { kind: "unchanged", label: "with no changes" },
  { kind: "failed", label: "failed" },
  { kind: "early", label: "stopped early" },
  { kind: "excluded", label: "excluded" },
]

/**
 * The overview's grid: unit, result and bar. The result's column has room to
 * spare for "Planned on retry", whatever the font, and cuts a longer one
 * short. Where the panel is narrow, the unit and the bar share what's left,
 * two to one, and the bar keeps room for seven segments.
 */
const ROW_GRID =
  "grid grid-cols-[minmax(0,2fr)_8rem_minmax(3rem,1fr)] @2xl:grid-cols-[minmax(0,1fr)_8rem_minmax(7.5rem,16rem)] items-center gap-x-3 px-2.5"

const barTotal = (counts: PlanCounts): number =>
  barPhrases(counts).reduce((sum, { count }) => sum + count, 0)

/** A segment is never narrower than this, in pixels, so the smallest can still be seen and hit. */
const SEGMENT_MIN = 6

/**
 * How far a unit bar's tooltip stands off its segment, so that its arrow
 * doesn't sit on the segment's focus ring, which reaches 3px out. The arrow's
 * tip is about 2px out before any offset, so this leaves it about 3px clear.
 */
const UNIT_BAR_TIP_OFFSET = 4

/**
 * SEGMENT_MIN as classes, for the header's bar: as its least width, and as a
 * none line's width. A none line keeps clear of its neighbours, so two in a
 * row don't run together.
 */
const SEGMENT_MIN_WIDTH = "min-w-1.5"
const NONE_WIDTH = "mx-0.5 w-1.5"

/**
 * The block's plan as a stack overview: the stack's totals as one bar, and a
 * row per unit with its result and a bar of what it changes, on one scale for
 * the whole stack. A segment says its count on hover or focus, and a unit's
 * opens the unit on that action. A unit opens under its row, with a tab for
 * each action it changes resources by, which gives the exact counts, and
 * each one's change in plan notation. Units with no changes fold into one
 * line.
 */
export function ViewPlan({
  plan: { summary: plan, fromEarlierRun },
  logHas,
  onShowInLogs,
}: ViewPlanProps) {
  const [open, setOpen] = useState(true)
  // The open unit: undefined until the reader picks one, null once they close it.
  const [chosen, setChosen] = useState<string | null | undefined>(undefined)
  const [showQuiet, setShowQuiet] = useState(false)
  // Each unit's open tab, so a unit opened again shows the tab the reader left.
  const [tabs, setTabs] = useState<Record<string, TabKey>>({})
  // Each bar's Tab stop: the segment the reader last moved to, else its first.
  const [barStops, setBarStops] = useState<Record<string, PlanAction>>({})
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const detailIds = useId()

  const units = plan.units
  // Units left out, from the end, to fit the plan's size: the header counts
  // them, and a line under the list says the log has them.
  const omittedUnits = plan.omittedUnits ?? 0
  const unitCount = units.length + omittedUnits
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

  // Only a unit whose name the log has in `[unit]` offers Show in logs.
  const inLogs = (name: string) => logHas(`[${name}]`)

  const unitRow = (unit: PlanUnit) => {
    const result = unitResult(unit)
    const isOpen = openUnit === unit.name
    const phrases = countPhrases(unit.counts)
    const segments = barPhrases(unit.counts)
    const counted = segments.length > 0
    // In place of a bar: a planned unit with no counts can still change its outputs.
    const note =
      result.kind === "planned"
        ? "Only outputs change"
        : result.kind === "unchanged"
          ? "Nothing changes"
          : unplannedNote(unit)
    const crumb = unitCrumb(unit.name)
    // The parent without the " / " before the leaf, which stays whole.
    const parent = crumb.parent.replace(/ \/ $/, "")
    const label = [`${unit.name}: ${result.text}`, ...phrases.map((p) => p.text)].join(", ")
    // A note that says more than the label (why a unit didn't plan, or that
    // only its outputs change) ends the label too.
    const noteSaysMore = !counted && result.kind !== "unchanged"
    const detailId = `${detailIds}-${units.indexOf(unit)}`
    const lastStop = barStops[unit.name]
    const stop = segments.some((s) => s.action === lastStop) ? lastStop : segments[0]?.action
    return (
      <div key={unit.name} className="border-border not-first:border-t">
        {/* The row and its bar: hovering either shows the row as hovered. */}
        <div className="group/row relative">
          <button
            type="button"
            ref={(el) => {
              if (el) rows.current.set(unit.name, el)
              else rows.current.delete(unit.name)
            }}
            aria-expanded={isOpen}
            aria-controls={isOpen ? detailId : undefined}
            aria-label={markedOneLine(noteSaysMore ? `${label}. ${note}` : label)}
            onClick={() => setChosen(isOpen ? null : unit.name)}
            className={cn(
              ROW_GRID,
              // A row with a bar is as tall as the bar's segments. One with a
              // note grows with it.
              counted ? "h-9" : "min-h-9 gap-y-0.5 py-1.5 @2xl:h-9 @2xl:gap-y-0 @2xl:py-0",
              "w-full cursor-pointer text-left text-[13px]",
              isOpen ? "bg-panel-selected" : "group-hover/row:bg-foreground/5",
            )}
          >
            <span className="@container/crumb flex min-w-0 font-mono text-xs whitespace-pre">
              {/* Not truncate: its nowrap would drop the space before the leaf.
              The parent is cut from the left, so the part next to the leaf
              stays, and two leaves of one name ("eastus / identity",
              "westus2 / identity") still differ. The leaf with its " / " is
              capped to leave it 5 characters, and is cut at the end beyond
              that, but not below 11 and a pixel, the pixel being what a rounded
              "ch" can overflow by: a leaf of 8 characters stays whole.
              Where the cell has no room for even those, the parent and its
              " / " go and the leaf has the cell. */}
              {parent && (
                <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre text-panel-muted-foreground [direction:rtl] @max-[5.5rem]/crumb:hidden">
                  <bdi>
                    <ScriptText text={parent} oneLine />
                  </bdi>
                </span>
              )}
              <span
                className={cn(
                  "max-w-full shrink-0 overflow-hidden text-ellipsis whitespace-pre",
                  parent &&
                    "max-w-[max(calc(100%-5ch),calc(11ch+1px))] @max-[5.5rem]/crumb:max-w-full",
                )}
              >
                {parent && (
                  <span className="text-panel-muted-foreground @max-[5.5rem]/crumb:hidden">
                    {" "}
                    /{" "}
                  </span>
                )}
                <span className="font-semibold text-foreground">
                  <ScriptText text={crumb.leaf} oneLine />
                </span>
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-foreground">
              <ResultIcon kind={result.kind} />
              <span className="min-w-0 truncate">{result.text}</span>
            </span>
            {!counted && (
              // Under the unit's name, across the row, where the bar's column is
              // too narrow for it. In the wide layout it's in the bar's column.
              <span className="col-[1/-1] line-clamp-3 text-xs whitespace-normal text-foreground [overflow-wrap:anywhere] @2xl:col-[3/-1] @2xl:block @2xl:text-ellipsis @2xl:whitespace-nowrap">
                <ScriptText text={note} oneLine />
              </span>
            )}
          </button>
          {counted && (
            // Over the row's bar column, beside the row's button rather than in
            // it. Only the segments take clicks: one beside the bar reaches the row.
            <div className={cn(ROW_GRID, "pointer-events-none absolute inset-x-0 top-0 h-9")}>
              {/* As long as the unit's share of the largest total, and its
              segments share that by count. One too small to see or hit keeps
              SEGMENT_MIN, which the larger ones give up, so the bar never
              runs past its column. Each segment is as tall as the row.
              The bar is one Tab stop, a toolbar: the arrows, Home and End
              move along its segments. */}
              <span
                role="toolbar"
                aria-label={`Changes in ${markedOneLine(unit.name)}`}
                className="col-start-3 flex h-9 gap-px"
                style={{
                  width: `max(${segments.length * (SEGMENT_MIN + 1) - 1}px, ${(barTotal(unit.counts) / scale) * 100}%)`,
                }}
              >
                {segments.map(({ action, count, text }, index) => {
                  const says = `${text} in ${markedOneLine(unit.name)}`
                  return (
                    <BarTip key={action} text={says} side="top" sideOffset={UNIT_BAR_TIP_OFFSET}>
                      <button
                        type="button"
                        aria-label={says}
                        tabIndex={action === stop ? 0 : -1}
                        onFocus={() => {
                          if (action !== stop) setBarStops({ ...barStops, [unit.name]: action })
                        }}
                        onKeyDown={(event) => {
                          const to = rovingMove(event.key, index, segments.length)
                          if (to === null) return
                          event.preventDefault()
                          const next = event.currentTarget.parentElement?.children[to]
                          if (next instanceof HTMLElement) next.focus()
                        }}
                        onClick={() => openOn(unit.name, action)}
                        className={cn(
                          "pointer-events-auto flex cursor-pointer items-center rounded-[2px] hover:brightness-125",
                          // The focus ring is between two halos in the row's own
                          // surface: segments are 1px apart, so a ring on its
                          // own would touch a neighbour's fill, and the ring
                          // itself never touches a fill. Raised, so a later
                          // segment or row doesn't paint over the halo.
                          "focus-visible:relative focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-foreground",
                          isOpen
                            ? "focus-visible:shadow-[0_0_0_4px_var(--panel-selected,var(--surface-neutral-selected))]"
                            : "focus-visible:shadow-[0_0_0_4px_var(--panel,var(--muted))]",
                        )}
                        style={{ flex: `${count} 1 0`, minWidth: `${SEGMENT_MIN}px` }}
                      >
                        <SegmentFill action={action} />
                      </button>
                    </BarTip>
                  )
                })}
              </span>
            </div>
          )}
        </div>
        {isOpen && (
          <div id={detailId} className="bg-panel-selected px-2 pb-2.5">
            <UnitDetail
              key={unit.name}
              unit={unit}
              tab={tabs[unit.name]}
              onTabChange={(tab) => setTabs({ ...tabs, [unit.name]: tab })}
              onShowInLogs={inLogs(unit.name) ? () => onShowInLogs(unit.name) : undefined}
              onOpenUnit={goToUnit}
              hasUnit={hasUnit}
            />
          </div>
        )}
      </div>
    )
  }

  const legend = legendPhrases(plan.totals)
  // The bar's name: what the plan does, without the main actions it has none
  // of, and why its replace count isn't OpenTofu's, as its tooltip can't take
  // the focus.
  const totals = countPhrases(plan.totals)
  const totalsName =
    totals.length === 0
      ? // A unit can change only its outputs, which the row says.
        units.some((u) => u.outputs.length > 0)
        ? "No resource changes"
        : "No changes"
      : `${totals.map((p) => p.text).join(", ")}${plan.totals.replace > 0 ? `. ${REPLACE_HINT}` : ""}`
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
        {/* The stack's totals as one bar, in the units' fills, and so its
          legend: create, update, replace and destroy always, a line where
          there are none, and the rarer actions where the plan has them. Each
          segment says its count on hover. */}
        <span role="img" aria-label={totalsName} className="flex h-2.5 w-44 gap-px">
          {[...legend].reverse().map(({ action, count, text }) => {
            const n = unitsWith(action)
            const tip =
              count === 0
                ? text
                : `${text} in ${n} ${n === 1 ? "unit" : "units"}${action === "replace" ? `. ${REPLACE_HINT}` : ""}`
            return (
              <BarTip key={action} text={tip} side="bottom">
                {count === 0 ? (
                  <span className={`flex shrink-0 items-center ${NONE_WIDTH}`}>
                    <NoneMark action={action} />
                  </span>
                ) : (
                  <span className={`flex ${SEGMENT_MIN_WIDTH}`} style={{ flex: `${count} 1 0` }}>
                    <SegmentFill action={action} />
                  </span>
                )}
              </BarTip>
            )
          })}
        </span>
        <span className="text-xs text-panel-muted-foreground">
          {unitCount} {unitCount === 1 ? "unit" : "units"}
        </span>
        {/* In the header, so a folded panel says it too. */}
        {plan.unread && (
          <span className="text-xs text-warning-foreground">
            Some units may be missing: the plan folder held more than Runbooks reads.
          </span>
        )}
        {fromEarlierRun && <EarlierRunBadge />}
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
                    {quiet.map((u, i) => (
                      <Fragment key={u.name}>
                        {i > 0 && ", "}
                        <ScriptText text={u.name} oneLine />
                      </Fragment>
                    ))}
                  </span>
                </button>
              </div>
            )}
            {showQuiet && quiet.map(unitRow)}
          </section>
          {omittedUnits > 0 && (
            <p className="text-xs text-panel-muted-foreground">
              {omittedUnits} more {omittedUnits === 1 ? "unit" : "units"}{" "}
              {omittedUnits === 1 ? "isn't" : "aren't"} listed. The log has the full plan.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * A bar segment's count, as a tooltip: after a moment on hover, so a sweep
 * across the rows doesn't flash one on each, and at once on focus. It takes
 * no pointer and closes as the pointer leaves its segment, so it never
 * covers the bar of the row it sits over.
 */
function BarTip({
  text,
  side,
  sideOffset,
  children,
}: {
  text: string
  side: "top" | "bottom"
  /** How far the arrow stands off the segment. For one with a focus ring, past the ring. */
  sideOffset?: number
  children: ReactElement
}) {
  return (
    <Tip
      text={text}
      side={side}
      sideOffset={sideOffset}
      delay={300}
      passThrough
      className="px-2 py-1 text-xs"
    >
      {children}
    </Tip>
  )
}

/**
 * Marks a plan restored from an earlier run, which may describe the
 * infrastructure as it no longer is: today's EarlierRunBadge
 * (web/src/components/mdx/_shared/components/EarlierRunBadge.tsx), in the
 * plan's folder. Its words have a colon where today's have a dash.
 */
function EarlierRunBadge() {
  return (
    <span
      data-testid="plan-earlier-run"
      title="This was restored from an earlier run. What it describes may have changed since."
      className="inline-flex items-center gap-1 rounded-sm border border-warning/30 bg-warning-muted px-1.5 py-0.5 text-xs whitespace-nowrap text-warning-foreground"
    >
      <History className="size-3" aria-hidden="true" />
      From an earlier run: run again to refresh
    </span>
  )
}
