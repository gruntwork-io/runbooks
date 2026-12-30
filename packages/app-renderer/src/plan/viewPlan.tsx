import { ChevronRight, FileDiff } from "lucide-react"
import { Fragment, useId, useRef, useState, type ReactElement } from "react"
import {
  markedOneLine,
  type PlanAction,
  type PlanCounts,
  type PlanUnit,
  type PlanView,
} from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"
import { EarlierRunBadge } from "../earlierRunBadge.tsx"
import { ScriptText } from "../scriptText.tsx"
import { NoneMark, ResultIcon, SegmentFill } from "./actionMarks.tsx"
import {
  barPhrases,
  changedOutputs,
  countPhrases,
  legendPhrases,
  isQuiet,
  REPLACE_HINT,
  rovingMove,
  unitCrumb,
  unitResult,
  type ResultKind,
  type TabKey,
} from "./planView.ts"
import { Tip, tipName } from "./tooltip.tsx"
import { UnitDetail } from "./unitDetail.tsx"

interface ViewPlanProps {
  readonly plan: PlanView
  readonly logHas: (text: string) => boolean
  readonly onShowInLogs: (unit: string) => void
}

const RESULT_CHIPS: readonly { kind: ResultKind; label: string }[] = [
  { kind: "planned", label: "with changes" },
  { kind: "unchanged", label: "with no changes" },
  { kind: "failed", label: "failed" },
  { kind: "early", label: "stopped early" },
  { kind: "excluded", label: "excluded" },
]

const ROW_GRID =
  "grid grid-cols-[minmax(0,2fr)_8rem_minmax(3rem,1fr)] @2xl:grid-cols-[minmax(0,1fr)_8rem_minmax(7.5rem,16rem)] items-center gap-x-3 px-2.5"

const barTotal = (counts: PlanCounts): number =>
  barPhrases(counts).reduce((sum, { count }) => sum + count, 0)

const SEGMENT_MIN = 6

const UNIT_BAR_TIP_OFFSET = 4

const SEGMENT_MIN_WIDTH = "min-w-1.5"
const NONE_WIDTH = "mx-0.5 w-1.5"

function unchangedName(units: readonly PlanUnit[], omittedUnits: number): string {
  const planned = units.filter((u) => ["planned", "unchanged"].includes(unitResult(u).kind))
  if (planned.length === units.length) return "No changes"
  return planned.length + omittedUnits > 0 ? "No changes in the units planned" : "No units planned"
}

export function ViewPlan({
  plan: { summary: plan, fromEarlierRun },
  logHas,
  onShowInLogs,
}: ViewPlanProps) {
  const [open, setOpen] = useState(true)
  const [chosen, setChosen] = useState<string | null | undefined>(undefined)
  const [showQuiet, setShowQuiet] = useState(false)
  const [tabs, setTabs] = useState<Record<string, TabKey>>({})
  const [barStops, setBarStops] = useState<Record<string, PlanAction>>({})
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const detailIds = useId()

  const units = plan.units
  const omittedUnits = plan.omittedUnits ?? 0
  const unitCount = units.length + omittedUnits
  const openUnit = chosen === undefined ? (units.length === 1 ? units[0]!.name : null) : chosen
  const quiet = units.filter(isQuiet)
  const loud = units.filter((u) => !isQuiet(u))
  const scale = Math.max(1, ...units.map((u) => barTotal(u.counts)))
  const hasUnit = (name: string) => units.some((u) => u.name === name)

  const goToUnit = (name: string) => {
    const unit = units.find((u) => u.name === name)
    if (!unit) return
    if (isQuiet(unit)) setShowQuiet(true)
    setChosen(name)
    rows.current.get(name)?.focus()
  }

  const openOn = (name: string, tab: TabKey) => {
    setTabs({ ...tabs, [name]: tab })
    setChosen(name)
  }

  const inLogs = (name: string) => logHas(`[${name}]`)

  const unitRow = (unit: PlanUnit) => {
    const result = unitResult(unit)
    const isOpen = openUnit === unit.name
    const phrases = countPhrases(unit.counts)
    const segments = barPhrases(unit.counts)
    const counted = segments.length > 0
    const crumb = unitCrumb(unit.name)
    const parent = crumb.parent.replace(/ \/ $/, "")
    const label = [`${unit.name}: ${result.text}`, ...phrases.map((p) => p.text)].join(", ")
    const noteSaysMore = !counted && result.kind !== "unchanged"
    const detailId = `${detailIds}-${units.indexOf(unit)}`
    const lastStop = barStops[unit.name]
    const stop = segments.some((s) => s.action === lastStop) ? lastStop : segments[0]?.action
    return (
      <div key={unit.name} className="border-border not-first:border-t">
        <div className="group/row relative">
          <button
            type="button"
            ref={(el) => {
              if (el) rows.current.set(unit.name, el)
              else rows.current.delete(unit.name)
            }}
            aria-expanded={isOpen}
            aria-controls={isOpen ? detailId : undefined}
            aria-label={markedOneLine(noteSaysMore ? `${label}. ${result.note}` : label)}
            onClick={() => setChosen(isOpen ? null : unit.name)}
            className={cn(
              ROW_GRID,
              counted ? "h-9" : "min-h-9 gap-y-0.5 py-1.5 @2xl:h-9 @2xl:gap-y-0 @2xl:py-0",
              "w-full cursor-pointer text-left text-[13px]",
              isOpen ? "bg-panel-selected" : "group-hover/row:bg-foreground/5",
            )}
          >
            <span className="@container/crumb flex min-w-0 font-mono text-xs whitespace-pre">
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
              <span className="col-[1/-1] line-clamp-3 text-xs whitespace-normal text-foreground [overflow-wrap:anywhere] @2xl:col-[3/-1] @2xl:block @2xl:text-ellipsis @2xl:whitespace-nowrap">
                <ScriptText text={result.note} oneLine />
              </span>
            )}
          </button>
          {counted && (
            <div className={cn(ROW_GRID, "pointer-events-none absolute inset-x-0 top-0 h-9")}>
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
                    <BarTip
                      key={action}
                      text={`${text} in ${tipName(unit.name)}`}
                      side="top"
                      sideOffset={UNIT_BAR_TIP_OFFSET}
                    >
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
  const totals = countPhrases(plan.totals)
  const totalsName =
    totals.length === 0
      ? units.some((u) => changedOutputs(u) > 0)
        ? "No resource changes"
        : unchangedName(units, omittedUnits)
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
        {plan.unread && (
          <span className="text-xs text-warning-foreground">
            Some units may be missing: the plan folder held more than Runbooks reads.
          </span>
        )}
        {fromEarlierRun && (
          <span data-testid="plan-earlier-run" className="flex">
            <EarlierRunBadge className="whitespace-nowrap" />
          </span>
        )}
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

function BarTip({
  text,
  side,
  sideOffset,
  children,
}: {
  text: string
  side: "top" | "bottom"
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
