import { ChevronRight, SquareTerminal } from "lucide-react"
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type Ref,
} from "react"
import {
  markedOneLine,
  type PlanAction,
  type PlanResourceChange,
  type PlanUnit,
} from "@runbooks/core/protocol"
import { cn } from "@runbooks/ui/cn"
import { CopyPath } from "@runbooks/ui/copy-path"
import { ScriptText } from "../scriptText.tsx"
import { ACTION_FILL, ActionLabel, KEEP_COLORS } from "./actionMarks.tsx"
import { CopyButton } from "./copyButton.tsx"
import { Breakable, PlanCode } from "./planCode.tsx"
import {
  ACTION_WORD,
  firstResource,
  groupAddresses,
  resourceGroups,
  rovingMove,
  splitAddress,
  type ResourceGroup,
  type ResourceItem,
  type TabKey,
  groupResource,
  unitTabs,
} from "./planView.ts"
import { Tip } from "./tooltip.tsx"

const HOVER_ON_PANEL = "hover:bg-panel-selected"

const FADE = 24

function fadeEdges(list: HTMLElement) {
  const start = list.scrollLeft > 1
  const end = list.scrollLeft < list.scrollWidth - list.clientWidth - 1
  list.style.maskImage =
    start || end
      ? `linear-gradient(to right, ${start ? "transparent" : "#000"}, #000 ${FADE}px, #000 calc(100% - ${FADE}px), ${end ? "transparent" : "#000"})`
      : ""
}

function keepInView(list: HTMLElement, tab: HTMLElement) {
  const start = tab.offsetLeft - FADE
  const end = tab.offsetLeft + tab.offsetWidth + FADE
  if (start < list.scrollLeft) list.scrollLeft = start
  else if (end > list.scrollLeft + list.clientWidth) list.scrollLeft = end - list.clientWidth
  fadeEdges(list)
}

function outputSign(action: PlanAction): { sign: string; className: string } {
  if (action === "create") return { sign: "+", className: "text-panel-success" }
  if (action === "delete") return { sign: "-", className: "text-panel-destructive" }
  return { sign: "~", className: "text-warning-foreground" }
}

interface UnitDetailProps {
  unit: PlanUnit
  tab?: TabKey | undefined
  onTabChange: (tab: TabKey) => void
  onShowInLogs?: (() => void) | undefined
  onOpenUnit: (name: string) => void
  hasUnit: (name: string) => boolean
}

export function UnitDetail({
  unit,
  tab: lastTab,
  onTabChange,
  onShowInLogs,
  onOpenUnit,
  hasUnit,
}: UnitDetailProps) {
  const tabs = unitTabs(unit)
  const current = tabs.find((t) => t.key === lastTab) ?? tabs[0] ?? null
  const tab = current?.key ?? null
  const firstOf = (key: TabKey | null) =>
    key && key !== "outputs" ? firstResource(unit.resources, key) : null
  const [address, setAddress] = useState(() => firstOf(tab))
  const group = resourceGroups(unit.resources).find((g) => g.action === tab) ?? null
  const listed = group ? groupAddresses(group) : []
  const shown = address && listed.includes(address) ? address : (listed[0] ?? null)
  const resource = group && shown ? groupResource(group, shown) : null
  const listRef = useRef<HTMLElement>(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const tablistRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef(new Map<TabKey, HTMLButtonElement>())
  const ids = useId()
  const tabId = (key: TabKey) => `${ids}-tab-${key}`
  const panelId = `${ids}-panel`

  const pick = (next: string) => {
    setAddress(next)
    const list = listRef.current
    const pane = paneRef.current
    if (
      list &&
      pane &&
      list.offsetHeight > 0 &&
      pane.offsetTop >= list.offsetTop + list.offsetHeight
    ) {
      pane.scrollIntoView({ block: "nearest" })
    }
  }

  const openTab = (key: TabKey) => {
    if (key === tab) return
    onTabChange(key)
    setAddress(firstOf(key))
  }

  useLayoutEffect(() => {
    const list = tablistRef.current
    const open = tab ? tabRefs.current.get(tab) : undefined
    if (list && open) keepInView(list, open)
  }, [tab])

  const tabCount = tabs.length
  useEffect(() => {
    const list = tablistRef.current
    if (!list) return
    const fade = () => fadeEdges(list)
    fade()
    list.addEventListener("scroll", fade, { passive: true })
    const observer = new ResizeObserver(fade)
    observer.observe(list)
    return () => {
      list.removeEventListener("scroll", fade)
      observer.disconnect()
    }
  }, [tabCount])

  const moveFrom = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const to = rovingMove(event.key, index, tabs.length)
    const next = to === null ? undefined : tabs[to]
    if (!next) return
    event.preventDefault()
    openTab(next.key)
    const reached = tabRefs.current.get(next.key)
    reached?.focus({ preventScroll: true })
    if (reached && tablistRef.current) keepInView(tablistRef.current, reached)
  }

  return (
    <section
      aria-label={markedOneLine(unit.name)}
      className="overflow-hidden rounded-sm border border-border bg-panel"
    >
      <div className="flex items-stretch gap-2.5 border-b border-border pr-1.5 pl-1.5">
        {tabs.length > 0 && (
          <div
            ref={tablistRef}
            role="tablist"
            aria-label={`Changes in ${markedOneLine(unit.name)}`}
            className="relative flex min-w-0 flex-1 gap-x-1 overflow-x-auto [scrollbar-width:none]"
          >
            {tabs.map(({ key, text }, index) => {
              const selected = key === tab
              return (
                <button
                  key={key}
                  ref={(el) => {
                    if (el) tabRefs.current.set(key, el)
                    else tabRefs.current.delete(key)
                  }}
                  type="button"
                  role="tab"
                  id={tabId(key)}
                  aria-selected={selected}
                  aria-controls={panelId}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => openTab(key)}
                  onKeyDown={(event) => moveFrom(event, index)}
                  className={cn(
                    "relative inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 px-1.5 text-xs whitespace-nowrap text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground",
                    !selected && "hover:shadow-[inset_0_-2px_0_var(--border)]",
                  )}
                >
                  <ActionLabel action={key} text={text} strong={selected} />
                  {selected && (
                    <span
                      aria-hidden
                      className={cn(
                        "absolute inset-x-0 bottom-0 h-[3px]",
                        KEEP_COLORS,
                        ACTION_FILL[key],
                      )}
                    />
                  )}
                </button>
              )
            })}
          </div>
        )}
        <span
          className={cn(
            "my-1.5 ml-auto flex shrink-0 items-center gap-0.5",
            tabs.length > 0 && "border-l border-border pl-1.5",
          )}
        >
          {onShowInLogs && <ShowInLogsButton onClick={onShowInLogs} />}
          <CopyPath
            path={unit.name}
            shown={markedOneLine(unit.name)}
            label={`Copy unit path ${markedOneLine(unit.name)}`}
            className={cn(
              "shrink-0 cursor-pointer rounded p-1 text-muted-foreground transition-colors hover:text-foreground",
              HOVER_ON_PANEL,
            )}
            iconClassName="size-3.5"
          />
        </span>
      </div>

      {unit.outcome === "failed" && tabs.length > 0 && (
        <div className="flex flex-col gap-2 border-b border-border px-3 py-2.5 text-xs text-foreground">
          <PlanFailed unit={unit} />
        </div>
      )}
      {unit.errored && tabs.length > 0 && (
        <p className="border-b border-border px-3 py-2 text-xs text-foreground">
          The plan errored partway. This is what it got to.
        </p>
      )}
      {unit.outcome === "errorIgnored" && tabs.length > 0 && (
        <p className="border-b border-border px-3 py-2 text-xs text-foreground">
          Its run failed, and <IgnoreBlock cause={unit.cause} /> let the run go on past the error.
          This is the plan it wrote.
        </p>
      )}

      {tab ? (
        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={tabId(tab)}
          tabIndex={group ? undefined : 0}
        >
          {group ? (
            <div className="grid @2xl:grid-cols-[16rem_minmax(0,1fr)]">
              <ResourceList
                ref={listRef}
                unit={unit}
                group={group}
                selected={resource?.address ?? null}
                onSelect={pick}
              />
              {resource && <ResourcePane ref={paneRef} resource={resource} />}
            </div>
          ) : current?.unlisted ? (
            <p className="px-3 py-2.5 text-xs text-foreground">
              {current.text} {current.count === 1 ? "isn't" : "aren't"} listed. The log has the full
              plan.
            </p>
          ) : (
            <OutputList unit={unit} />
          )}
        </div>
      ) : (
        <UnitMessage unit={unit} onOpenUnit={onOpenUnit} hasUnit={hasUnit} />
      )}
    </section>
  )
}

function ShowInLogsButton({ onClick }: { onClick: () => void }) {
  return (
    <Tip text="Show in logs" side="bottom" delay={400}>
      <button
        type="button"
        aria-label="Show in logs"
        onClick={onClick}
        className={cn(
          "shrink-0 cursor-pointer rounded p-1 text-muted-foreground transition-colors hover:text-foreground",
          HOVER_ON_PANEL,
        )}
      >
        <SquareTerminal aria-hidden className="size-3.5" />
      </button>
    </Tip>
  )
}

function IgnoreBlock({ cause }: { cause: string | undefined }) {
  if (!cause) return "an ignore block"
  return (
    <>
      the{" "}
      <span className="font-mono">
        <ScriptText text={cause} oneLine />
      </span>{" "}
      ignore block
    </>
  )
}

function Because({ reason }: { reason: string | undefined }) {
  if (!reason) return null
  return (
    <>
      {" ("}
      <ScriptText text={reason} oneLine />
      {")"}
    </>
  )
}

function UnitMessage(props: Pick<UnitDetailProps, "unit" | "onOpenUnit" | "hasUnit">) {
  return (
    <div className="flex flex-col gap-2.5 px-3 py-3.5 text-[13px] text-foreground">
      <WhatBecameOfIt {...props} />
    </div>
  )
}

function WhatBecameOfIt({
  unit,
  onOpenUnit,
  hasUnit,
}: Pick<UnitDetailProps, "unit" | "onOpenUnit" | "hasUnit">): ReactElement {
  switch (unit.outcome) {
    case "failed":
      return <PlanFailed unit={unit} />
    case "stoppedEarly": {
      const failedFirst = unit.cause
      if (!failedFirst) {
        return (
          <p>
            Not planned: the run stopped early
            <Because reason={unit.reason} />.
          </p>
        )
      }
      return (
        <p>
          Not planned: it depends on{" "}
          {hasUnit(failedFirst) ? (
            <button
              type="button"
              onClick={() => onOpenUnit(failedFirst)}
              className="cursor-pointer font-mono underline underline-offset-2"
            >
              <ScriptText text={failedFirst} oneLine />
            </button>
          ) : (
            <span className="font-mono">
              <ScriptText text={failedFirst} oneLine />
            </span>
          )}
          , which failed first
          <Because reason={unit.reason} />.
        </p>
      )
    }
    case "excluded":
      return (
        <p>
          Not planned: an <ScriptText text={unit.reason || "exclude"} oneLine /> leaves it out of
          this run.
        </p>
      )
    case "errorIgnored":
      return (
        <p>
          The plan failed, and <IgnoreBlock cause={unit.cause} /> let the run go on past its error.
        </p>
      )
    case "unreadable":
      return (
        <p>
          The plan file could not be read: <ScriptText text={unit.error ?? ""} oneLine />
        </p>
      )
    case "noPlan":
      return <p>No plan was written for this unit.</p>
    case "erroredPartway":
      return <p>The plan errored before it got to any change.</p>
    case "planned":
    case "plannedOnRetry":
    case "noChanges":
      return <p>Planned. No resource in this unit changes.</p>
  }
}

function PlanFailed({ unit }: { unit: PlanUnit }) {
  return (
    <>
      <p>
        The plan failed
        <Because reason={unit.reason} />.{unit.cause ? " Terragrunt reported:" : ""}
      </p>
      {unit.cause && (
        <pre className="m-0 rounded-sm bg-panel-selected px-3 py-2.5 font-mono text-xs leading-[18px] whitespace-pre-wrap [overflow-wrap:anywhere]">
          <ScriptText text={unit.cause} />
        </pre>
      )}
    </>
  )
}

function ResourceList({
  ref,
  unit,
  group,
  selected,
  onSelect,
}: {
  ref: Ref<HTMLElement>
  unit: PlanUnit
  group: ResourceGroup
  selected: string | null
  onSelect: (address: string) => void
}) {
  const [runsOpen, setRunsOpen] = useState<Record<string, boolean>>({})
  const runIds = useId()
  return (
    <nav
      ref={ref}
      aria-label={`Resources in ${markedOneLine(unit.name)}`}
      className="border-b border-border py-1.5 @2xl:max-h-[28rem] @2xl:overflow-y-auto @2xl:border-r @2xl:border-b-0"
    >
      {group.items.map((item, itemIndex) => {
        if (item.kind === "resource") {
          return (
            <ResourceButton
              key={item.resource.address}
              item={item}
              selected={selected === item.resource.address}
              onSelect={onSelect}
            />
          )
        }
        const holdsSelected = item.members.some((m) => m.resource.address === selected)
        const open = runsOpen[item.id] ?? holdsSelected
        const first = item.members[0]?.parts
        // By position: an address can hold a space, as a module key can, and an element id can't.
        const runId = `${runIds}-${itemIndex}`
        return (
          <div key={item.id}>
            <button
              type="button"
              aria-expanded={open}
              aria-controls={open ? runId : undefined}
              onClick={() => setRunsOpen({ ...runsOpen, [item.id]: !open })}
              className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left font-mono text-xs hover:bg-foreground/5"
            >
              <ChevronRight
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 text-panel-muted-foreground transition-transform",
                  open && "rotate-90",
                )}
              />
              <span className="flex min-w-0 flex-col">
                <span className="text-foreground [overflow-wrap:anywhere]">
                  <Breakable text={first?.name ?? ""} />
                  <span className="font-sans text-panel-muted-foreground">
                    {" "}
                    × {item.members.length}
                  </span>
                </span>
                <span className="text-[11.5px] text-panel-muted-foreground [overflow-wrap:anywhere]">
                  <Breakable text={`${first?.prefix ?? ""}${first?.type ?? ""}`} />
                </span>
              </span>
            </button>
            {open && (
              <div id={runId}>
                {item.members.map((member) => (
                  <ResourceButton
                    key={member.resource.address}
                    item={member}
                    selected={selected === member.resource.address}
                    onSelect={onSelect}
                    inRun
                  />
                ))}
              </div>
            )}
          </div>
        )
      })}
      {!!unit.omittedResources && (
        <p className="px-3 pt-2 text-xs text-panel-muted-foreground">
          {unit.omittedResources} more {unit.omittedResources === 1 ? "change" : "changes"} in this
          unit {unit.omittedResources === 1 ? "isn't" : "aren't"} listed. The log has the full plan.
        </p>
      )}
    </nav>
  )
}

function ResourceButton({
  item,
  selected,
  onSelect,
  inRun = false,
}: {
  item: ResourceItem
  selected: boolean
  onSelect: (address: string) => void
  inRun?: boolean
}) {
  const { parts, resource } = item
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(resource.address)}
      className={cn(
        "flex w-full cursor-pointer flex-col py-1.5 pr-3 text-left font-mono hover:bg-foreground/5",
        inRun ? "pl-[34px]" : "pl-3.5",
        selected && "bg-panel-selected shadow-[inset_2px_0_0_var(--foreground)]",
      )}
    >
      {inRun ? (
        <span className="text-xs [overflow-wrap:anywhere]">
          <span className="text-panel-muted-foreground">
            <Breakable text={parts.name} />
          </span>
          <span className="text-foreground">
            <Breakable text={parts.key} />
          </span>
          {item.also && <AlsoNote text={item.also} />}
        </span>
      ) : (
        <>
          <span className="text-xs text-foreground [overflow-wrap:anywhere]">
            <Breakable text={parts.name} />
            <span className="text-panel-muted-foreground">
              <Breakable text={parts.key} />
            </span>
          </span>
          <span className="text-[11.5px] text-panel-muted-foreground [overflow-wrap:anywhere]">
            <Breakable text={`${parts.prefix}${parts.type}`} />
            {item.also && <AlsoNote text={item.also} />}
          </span>
        </>
      )}
    </button>
  )
}

function AlsoNote({ text }: { text: string }) {
  return <span className="font-sans text-panel-muted-foreground"> · {text}</span>
}

function OutputList({ unit }: { unit: PlanUnit }) {
  const omitted = unit.omittedOutputs ?? 0
  return (
    <>
      {unit.outputs.length > 0 && <OutputItems unit={unit} />}
      {omitted > 0 && (
        <p className="px-3 py-2.5 text-xs text-panel-muted-foreground">
          {omitted} more {omitted === 1 ? "output" : "outputs"} in this unit{" "}
          {omitted === 1 ? "isn't" : "aren't"} listed. The log has the full plan.
        </p>
      )}
    </>
  )
}

function OutputItems({ unit }: { unit: PlanUnit }) {
  return (
    <ul aria-label={`Outputs of ${markedOneLine(unit.name)}`} className="py-1.5">
      {unit.outputs.map((output) => {
        const { sign, className } = outputSign(output.action)
        return (
          <li
            key={output.name}
            className="flex gap-2 py-1.5 pr-3 pl-3.5 font-mono text-xs text-foreground"
          >
            <span aria-hidden className={cn("font-bold", className)}>
              {sign}
            </span>
            <span className="sr-only">{ACTION_WORD[output.action]} </span>
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <Breakable text={output.name} />
            </span>
          </li>
        )
      })}
    </ul>
  )
}

function ResourcePane({
  ref,
  resource,
}: {
  ref: Ref<HTMLDivElement>
  resource: PlanResourceChange
}) {
  const parts = splitAddress(resource.address)
  return (
    <div ref={ref} className="flex min-w-0 scroll-mt-14 flex-col">
      <div className="flex items-center gap-2 border-b border-border py-1.5 pr-2 pl-3">
        <span className="min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere]">
          <span className="text-panel-muted-foreground">
            <Breakable text={`${parts.prefix}${parts.type}.`} />
          </span>
          <wbr />
          <span className="font-semibold text-foreground">
            <Breakable text={parts.name} />
          </span>
          <span className="text-panel-muted-foreground">
            <Breakable text={parts.key} />
          </span>
        </span>
        <CopyButton value={resource.address} what="address" className={HOVER_ON_PANEL} />
      </div>
      <PlanCode resource={resource} />
    </div>
  )
}
