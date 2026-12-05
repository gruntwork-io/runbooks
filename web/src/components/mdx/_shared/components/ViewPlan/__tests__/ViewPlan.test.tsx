import { afterEach, describe, it, expect, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ViewPlan } from "../ViewPlan"
import type { LogEntry } from "@/hooks/useApiExec"
import type { PlanSummary, PlanUnit } from "@/lib/planSummary"
import {
  summarizePlanDir,
  type PlanDirFile,
} from "../../../../../../../../src/domain/exec/planSummary"

// ---------------------------------------------------------------------------
// A stack, summarized by the real summarizer from the real plans of
// testdata/feature-demos/terragrunt-plan, copied under more unit names, with a
// run report in which one unit failed, one stopped early because of it, and
// one was left out.
// ---------------------------------------------------------------------------

const FIXTURES = resolve(
  __dirname,
  "../../../../../../../../testdata/test-fixtures/terragrunt-plans",
)
const planOf = (subscription: string): unknown =>
  JSON.parse(readFileSync(resolve(FIXTURES, `subscriptions/${subscription}/tfplan.json`), "utf8"))

const QA_CAUSE = [
  'Failed to execute "tofu plan -input=false -out=tfplan" in ./.terragrunt-cache/Qx3k/modules/identity',
  "Error: building account: could not acquire access token: HTTP status 401",
  "exit status 1",
].join("\n")

const report = (name: string, result: string, extra: { Reason?: string; Cause?: string } = {}) => ({
  Name: name,
  Started: "",
  Ended: "",
  Result: result,
  Cmd: "plan",
  ...extra,
})

function stack(): PlanSummary {
  const files: PlanDirFile[] = [
    { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
    { relativePath: "subscriptions/staging/tfplan.json", content: { json: planOf("staging") } },
    { relativePath: "subscriptions/prod/tfplan.json", content: { json: planOf("prod") } },
    { relativePath: "regions/eastus/network/tfplan.json", content: { json: planOf("prod") } },
    {
      relativePath: "report.json",
      content: {
        json: [
          report("subscriptions/dev", "succeeded"),
          report("subscriptions/staging", "succeeded"),
          report("subscriptions/prod", "succeeded"),
          report("regions/eastus/network", "succeeded"),
          report("subscriptions/qa", "failed", { Reason: "run error", Cause: QA_CAUSE }),
          report("subscriptions/dr", "early exit", {
            Reason: "ancestor error",
            Cause: "subscriptions/qa",
          }),
          report("subscriptions/sandbox", "excluded", { Reason: "exclude block" }),
        ],
      },
    },
  ]
  return summarizePlanDir(files)!
}

/** dev's plan, these plans, and a run report with these entries after dev's. */
const withReport = (entries: unknown[], plans: PlanDirFile[] = []) =>
  summarizePlanDir([
    { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
    ...plans,
    {
      relativePath: "report.json",
      content: { json: [report("subscriptions/dev", "succeeded"), ...entries] },
    },
  ])!

/** Log lines as Terragrunt's run --all writes them: each tagged with its unit. */
const LOGS: LogEntry[] = [
  "13:01:39.163 INFO   The following units will be run",
  "13:01:39.222 STDOUT [subscriptions/dev] tofu: Plan: 0 to add, 1 to change, 1 to destroy.",
  "13:01:39.223 STDOUT [subscriptions/staging] tofu: Plan: 1 to add, 2 to change, 2 to destroy.",
  "13:01:39.223 STDOUT [subscriptions/prod] tofu: No changes. Your infrastructure matches the configuration.",
].map((line) => ({ line, timestamp: "2026-01-01T00:00:00.000Z" }))

/** Logs with a line tagged with platform/rbac, so its Show in logs is there. */
const LOGS_OF_RBAC: LogEntry[] = [
  {
    line: "13:01:39.222 STDOUT [platform/rbac] tofu: Plan: 24 to add, 1 to change, 1 to destroy.",
    timestamp: "2026-01-01T00:00:00.000Z",
  },
]

function renderPlan(
  plan: PlanSummary | null = stack(),
  logs: readonly LogEntry[] = LOGS,
  { showInLogs = true }: { showInLogs?: boolean } = {},
) {
  const onShowInLogs = vi.fn()
  // setup() installs user-event's clipboard stub, so the real copy helper runs.
  const user = userEvent.setup()
  const view = render(
    <ViewPlan plan={plan} logs={logs} {...(showInLogs ? { onShowInLogs } : {})} />,
  )
  return { ...view, user, onShowInLogs }
}

// ---------------------------------------------------------------------------
// What a reader finds on the page
// ---------------------------------------------------------------------------

/** A unit's row in the stack overview: a button named by the unit's path first. */
const unitRow = (name: string) =>
  screen.getByRole("button", { name: new RegExp(`^${escape(name)}: `) })
const queryUnitRow = (name: string) =>
  screen.queryByRole("button", { name: new RegExp(`^${escape(name)}: `) })
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")

/** The open unit's detail, labelled by the unit. */
const detail = (name: string) => screen.getByRole("region", { name })

/**
 * Hovers an element with the clock stopped, and says whether a tooltip shows
 * just before `ms` and at `ms`. Radix waits on setTimeout, so fake timers pin
 * its delay to the millisecond. The pointer moves by fireEvent: user-event
 * under Testing Library waits on a real setTimeout(0) that vitest's fake
 * clock never fires, since only a `jest` global tells it to advance one.
 */
function tooltipAfter(target: () => HTMLElement, ms: number, plan = stack()) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    render(<ViewPlan plan={plan} logs={LOGS} onShowInLogs={vi.fn()} />)
    fireEvent.pointerMove(target(), { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(ms - 1)
    })
    const before = screen.queryAllByRole("tooltip").length > 0
    act(() => {
      vi.advanceTimersByTime(1)
    })
    const at = screen
      .queryAllByRole("tooltip")
      .map((t) => t.textContent)
      .join("")
    return { before, at }
  } finally {
    vi.useRealTimers()
  }
}
const queryDetail = (name: string) => screen.queryByRole("region", { name })

/** The selected resource, in OpenTofu plan notation, one string per line. */
function tofuLines(): string[] {
  const code = screen.getByLabelText("Change in OpenTofu plan notation")
  const lines = [...code.children].map((line) => line.textContent ?? "")
  return lines.length > 0 ? lines : (code.textContent ?? "").split("\n")
}
/** Whether a line matches, with the runs of spaces tofu aligns keys with collapsed. */
const hasLine = (lines: string[], pattern: RegExp) =>
  lines.some((line) => pattern.test(line.replace(/\s+/g, " ").trim()))

/** Open a unit's detail under its row, unless it's open already, as a plan of one unit is. */
async function openUnit(user: ReturnType<typeof userEvent.setup>, name: string) {
  if (unitRow(name).getAttribute("aria-expanded") !== "true") await user.click(unitRow(name))
  return detail(name)
}

/** The View Plan header: the panel's toggle, with the stack's totals. */
const header = () => screen.getByRole("button", { name: /^View Plan/ })
/** The header's bar of the stack's totals. */
const totalsBar = () => within(header()).getByRole("img")
/** A unit's bar segments, in bar order: buttons named "1 to destroy in <unit>". */
const segmentsOf = (name: string) =>
  screen.queryAllByRole("button", { name: new RegExp(` in ${escape(name)}$`) })
/** A segment's fill: the aria-hidden span inside it. */
const fillOf = (segment: Element) => segment.querySelector('[aria-hidden="true"]')!

/**
 * Interactive elements inside other interactive elements, which a screen
 * reader or a click can't tell apart. None should be.
 */
function nestedInteractive(root: HTMLElement): string[] {
  const INTERACTIVE =
    'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"]), [role="button"], [role="tab"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"]'
  const named = (el: Element) =>
    `${el.tagName.toLowerCase()} "${el.getAttribute("aria-label") ?? el.textContent?.slice(0, 40)}"`
  return [...root.querySelectorAll(INTERACTIVE)].flatMap((el) => {
    const outer = el.parentElement?.closest(INTERACTIVE)
    return outer ? [`${named(el)} in ${named(outer)}`] : []
  })
}

/** A unit's tab, by its words: "1 to destroy", "1 output". */
const tabOf = (unit: HTMLElement, name: string | RegExp) => within(unit).getByRole("tab", { name })
/** The words of a unit's tabs, in order. */
const tabNames = (unit: HTMLElement) =>
  within(unit)
    .queryAllByRole("tab")
    .map((tab) => tab.textContent)

/** A resource's button in the open tab's list, if it's there. */
function resourceButton(unit: HTMLElement, address: RegExp): HTMLElement | null {
  const list = within(unit).queryByRole("navigation")
  return list ? (within(list).queryAllByRole("button", { name: address })[0] ?? null) : null
}

/** Pick a resource, opening the tab that lists it first, as a reader would. */
async function selectResource(
  user: ReturnType<typeof userEvent.setup>,
  unit: HTMLElement,
  address: RegExp,
) {
  for (const tab of [null, ...within(unit).queryAllByRole("tab")]) {
    if (tab) await user.click(tab)
    const button = resourceButton(unit, address)
    if (button) {
      await user.click(button)
      return
    }
  }
  throw new Error(`no tab lists ${address}`)
}

// ---------------------------------------------------------------------------

describe("ViewPlan", () => {
  it("renders nothing without a plan", () => {
    const { container } = render(<ViewPlan plan={null} logs={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("sums up the stack in its header as one bar, named by the counts it has, most destructive first", () => {
    renderPlan()
    expect(totalsBar()).toHaveAccessibleName(
      "2 to destroy, 1 to replace, 3 to change. OpenTofu's own log counts each replace as 1 to add + 1 to destroy",
    )
    expect(header()).toHaveAccessibleName(
      /^View Plan\s*2 to destroy, 1 to replace, 3 to change\. OpenTofu's .*1 to destroy\s*7 units$/,
    )
    // The counts are the bar's name, not written beside it; none says 0.
    expect(header().textContent).not.toMatch(/to destroy|to replace|to change|to create/)
    expect(totalsBar()).not.toHaveAccessibleName(/0 to/)
    expect(header()).toHaveTextContent(/7 units$/)
  })

  it("draws the header bar's segments by count, least destructive first, with a stub for a main action at zero", () => {
    renderPlan()
    const [create, update, replace, destroy, ...rest] = [...totalsBar().children] as HTMLElement[]
    expect(rest).toEqual([])
    // No creates: a short line, not a block.
    expect(create).toHaveClass("mx-0.5", "w-1.5", "shrink-0")
    expect(create!.style.flex).toBe("")
    expect(fillOf(create!)).toHaveClass("h-0.5", "bg-panel-success")
    // The rest by count, each at least 6px.
    expect([update, replace, destroy].map((s) => s!.style.flex)).toEqual([
      "3 1 0px",
      "1 1 0px",
      "2 1 0px",
    ])
    for (const segment of [update!, replace!, destroy!]) expect(segment).toHaveClass("min-w-1.5")
    expect(fillOf(update!)).toHaveClass("bg-panel-warning")
    expect(fillOf(replace!).className).toMatch(/repeating-linear-gradient/)
    expect(fillOf(destroy!)).toHaveClass("bg-panel-destructive-fill")
    for (const segment of [create, update, replace, destroy] as HTMLElement[]) {
      expect(segment.tagName).toBe("SPAN")
      expect(segment).not.toHaveAttribute("tabindex")
      expect(segment).not.toHaveAttribute("role")
    }
    // The bar is a picture in the header's button: nothing in it to click.
    expect(within(header()).queryAllByRole("button")).toEqual([])
  })

  it.each([
    [0, "0 to create"],
    [1, "3 to change in 2 units"],
    [
      2,
      "1 to replace in 1 unit. OpenTofu's own log counts each replace as 1 to add + 1 to destroy",
    ],
    [3, "2 to destroy in 2 units"],
  ])("says header segment %i's count after a moment's hover: %s", async (index, says) => {
    const { user } = renderPlan()
    await user.hover(totalsBar().children[index]!)
    // Not at once: the pointer may only be passing.
    expect(screen.queryByRole("tooltip")).toBeNull()
    const tips = await screen.findAllByRole("tooltip")
    expect(tips.map((t) => t.textContent).join("")).toBe(says)
    // Below the header, and out of the pointer's way.
    const content = tips[0]!.closest("[data-side]")!
    expect(content).toHaveAttribute("data-side", "bottom")
    expect(content).toHaveClass("pointer-events-none", "px-2", "py-1", "text-xs")
    // No title: the tooltip says it.
    expect(header().querySelector("[title]")).toBeNull()
  })

  it("draws a plan's moves and imports first in its header bar, then stubs for the main actions it has none of", () => {
    renderPlan(
      summarizePlanDir([
        {
          relativePath: "live/app/tfplan.json",
          content: {
            json: {
              format_version: "1.2",
              resource_changes: [
                {
                  address: "aws_iam_role.ci",
                  change: {
                    actions: ["no-op"],
                    importing: { id: "ci" },
                    before: { n: 1 },
                    after: { n: 1 },
                  },
                },
                {
                  address: "aws_s3_bucket.logs",
                  previous_address: "aws_s3_bucket.log",
                  change: { actions: ["no-op"], before: { id: "b" }, after: { id: "b" } },
                },
              ],
            },
          },
        },
      ])!,
      [],
    )
    expect(totalsBar()).toHaveAccessibleName("1 to import, 1 to move")
    const parts = [...totalsBar().children] as HTMLElement[]
    expect(parts).toHaveLength(6)
    // Move, then import, as blocks; then the four main actions as stubs.
    expect(fillOf(parts[0]!)).toHaveClass("bg-info")
    expect(fillOf(parts[1]!).className).toMatch(/shadow-\[inset_0_0_0_1\.5px_var\(--panel-info\)\]/)
    const [create, update, replace, destroy] = parts.slice(2) as HTMLElement[]
    for (const stub of [create!, update!, replace!, destroy!]) expect(stub).toHaveClass("w-1.5")
    // A line 2px thick; update's is a cell 4px tall, ringed as its fill is, so
    // it reads in the amber a deuteranope can't tell from the red beside it.
    for (const stub of [create!, replace!, destroy!]) expect(fillOf(stub)).toHaveClass("h-0.5")
    expect(fillOf(update!)).toHaveClass(
      "h-1",
      "rounded-none",
      "bg-panel-warning",
      "shadow-[inset_0_0_0_1px_var(--warning-foreground)]",
    )
    expect(fillOf(update!)).not.toHaveClass("h-0.5")
    expect(header().textContent).not.toMatch(/to import|to move/)
  })

  describe("the header bar of a plan that changes only outputs", () => {
    const outputsPlan = (extra: PlanDirFile[] = []) =>
      summarizePlanDir([
        {
          relativePath: "live/outputs/tfplan.json",
          content: {
            json: {
              format_version: "1.2",
              resource_changes: [],
              output_changes: { endpoint: { actions: ["create"] } },
            },
          },
        },
        ...extra,
      ])!

    it("is named No resource changes, as a unit's outputs do change", () => {
      renderPlan(outputsPlan(), [])
      expect(totalsBar()).toHaveAccessibleName("No resource changes")
      expect(header()).toHaveAccessibleName(/^View Plan\s*No resource changes\s*1 unit$/)
      expect(totalsBar()).not.toHaveAccessibleName("No changes")
    })

    it("is named No resource changes beside a unit that changes nothing", () => {
      renderPlan(
        outputsPlan([
          { relativePath: "subscriptions/prod/tfplan.json", content: { json: planOf("prod") } },
        ]),
        [],
      )
      expect(totalsBar()).toHaveAccessibleName("No resource changes")
    })

    it("is still named No changes when no unit has an output change, as plans that change nothing are", () => {
      renderPlan(
        summarizePlanDir([
          { relativePath: "subscriptions/prod/tfplan.json", content: { json: planOf("prod") } },
        ])!,
        [],
      )
      expect(totalsBar()).toHaveAccessibleName("No changes")
    })

    it("is named by its counts, not by that, when a resource changes beside the outputs", () => {
      renderPlan(
        outputsPlan([
          { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
        ]),
        [],
      )
      expect(totalsBar()).toHaveAccessibleName(/^1 to destroy, 1 to change$/)
    })
  })

  it("names the header bar of a plan that changes nothing No changes, with a stub for each main action", () => {
    renderPlan(
      summarizePlanDir([
        { relativePath: "subscriptions/prod/tfplan.json", content: { json: planOf("prod") } },
      ])!,
      [],
    )
    expect(totalsBar()).toHaveAccessibleName("No changes")
    expect(header()).toHaveAccessibleName(/^View Plan\s*No changes\s*1 unit$/)
    const stubs = [...totalsBar().children] as HTMLElement[]
    expect(stubs.map((stub) => fillOf(stub).className.match(/bg-\S+/)?.[0])).toEqual([
      "bg-panel-success",
      "bg-panel-warning",
      "bg-[repeating-linear-gradient(90deg,var(--panel-destructive)_0_2px,transparent_2px_4px)]",
      "bg-panel-destructive",
    ])
  })

  it("opens a plan of one unit on that unit", () => {
    const vpc: PlanUnit = {
      name: "vpc",
      planned: true,
      counts: { add: 1, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
      resources: [{ address: "aws_vpc.main", action: "create", attributes: [] }],
      outputs: [],
    }
    renderPlan({ totals: vpc.counts, units: [vpc] }, [])
    expect(unitRow("vpc")).toHaveAttribute("aria-expanded", "true")
    expect(detail("vpc")).toBeInTheDocument()
  })

  describe("the stack overview", () => {
    it("has one row per unit that changes or didn't plan, and folds the units with no changes into one line", async () => {
      const { user } = renderPlan()
      for (const name of [
        "subscriptions/dev",
        "subscriptions/staging",
        "subscriptions/qa",
        "subscriptions/dr",
        "subscriptions/sandbox",
      ]) {
        expect(unitRow(name)).toHaveAttribute("aria-expanded", "false")
      }
      expect(queryUnitRow("subscriptions/prod")).toBeNull()
      expect(queryUnitRow("regions/eastus/network")).toBeNull()

      const fold = screen.getByRole("button", { name: /2 units have no changes/ })
      expect(fold).toHaveAttribute("aria-expanded", "false")
      await user.click(fold)
      expect(fold).toHaveAttribute("aria-expanded", "true")
      expect(unitRow("subscriptions/prod")).toBeInTheDocument()
      expect(unitRow("regions/eastus/network")).toBeInTheDocument()
    })

    it("names each row by its unit, result and changes", () => {
      renderPlan()
      expect(unitRow("subscriptions/staging")).toHaveAccessibleName(
        /^subscriptions\/staging: .*1 to destroy, 1 to replace, 2 to change$/,
      )
    })

    it("heads its columns Unit, Result and Changes, with no count columns and no legend", () => {
      renderPlan()
      const units = screen.getByRole("region", { name: "Units" })
      const head = units.firstElementChild as HTMLElement
      expect(head).toHaveAttribute("aria-hidden", "true")
      expect([...head.children].map((c) => c.textContent)).toEqual(["Unit", "Result", "Changes"])
      // A row writes no count: its name and its segments' names say them.
      expect(unitRow("subscriptions/staging").textContent).not.toMatch(/\d/)
      // No legend's words anywhere on the panel.
      expect(screen.queryAllByText(/^(Create|Update|Replace|Destroy)$/)).toEqual([])
      expect(screen.getByTestId("view-plan").querySelector("i")).toBeNull()
    })

    it("says in the row why a failed, stopped-early or excluded unit has no plan", () => {
      renderPlan()
      expect(unitRow("subscriptions/qa")).toHaveTextContent(/failed/i)
      expect(unitRow("subscriptions/qa")).toHaveTextContent(/run error/)
      expect(unitRow("subscriptions/dr")).toHaveTextContent(/subscriptions\/qa/)
      expect(unitRow("subscriptions/sandbox")).toHaveTextContent(/exclude block/)
    })

    it("says in a row's name why its unit didn't plan, as the row shows it", () => {
      renderPlan()
      expect(unitRow("subscriptions/qa")).toHaveAccessibleName(
        "subscriptions/qa: Failed. Plan failed: run error. Open it to see why.",
      )
      expect(unitRow("subscriptions/dr")).toHaveAccessibleName(
        "subscriptions/dr: Stopped early. Skipped: subscriptions/qa failed first",
      )
      for (const name of ["subscriptions/qa", "subscriptions/dr", "subscriptions/sandbox"]) {
        const row = unitRow(name)
        const [, result, note] = [...row.children].map((cell) => cell.textContent)
        expect(row).toHaveAccessibleName(`${name}: ${result}. ${note}`)
      }
    })

    it("names a row that shows counts by them alone, with no note", async () => {
      const { user } = renderPlan()
      expect(unitRow("subscriptions/dev")).toHaveAccessibleName(
        "subscriptions/dev: Planned, 1 to destroy, 1 to change",
      )
      await user.click(screen.getByRole("button", { name: /2 units have no changes/ }))
      expect(unitRow("subscriptions/prod").getAttribute("aria-label")).not.toMatch(/\. /)
      expect(unitRow("subscriptions/prod")).not.toHaveAccessibleName(/Nothing changes/)
    })

    it("names a failed unit that has counts by them, as a planned one", () => {
      const files: PlanDirFile[] = [
        { relativePath: "subscriptions/qa/tfplan.json", content: { json: planOf("dev") } },
        { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
        {
          relativePath: "report.json",
          content: {
            json: [
              report("subscriptions/qa", "failed", { Reason: "run error", Cause: QA_CAUSE }),
              report("subscriptions/dev", "succeeded"),
            ],
          },
        },
      ]
      renderPlan(summarizePlanDir(files)!)
      expect(unitRow("subscriptions/qa")).toHaveAccessibleName(
        /^subscriptions\/qa: Failed, 1 to destroy, 1 to change$/,
      )
    })

    it("points an open row at its detail, and a closed one at nothing", async () => {
      const { user } = renderPlan()
      for (const name of ["subscriptions/dev", "subscriptions/staging", "subscriptions/qa"]) {
        expect(unitRow(name)).not.toHaveAttribute("aria-controls")
      }

      await user.click(unitRow("subscriptions/dev"))
      const devId = unitRow("subscriptions/dev").getAttribute("aria-controls")
      expect(devId).toBeTruthy()
      expect(document.getElementById(devId!)).toContainElement(detail("subscriptions/dev"))

      await user.click(unitRow("subscriptions/staging"))
      expect(unitRow("subscriptions/dev")).not.toHaveAttribute("aria-controls")
      const stagingId = unitRow("subscriptions/staging").getAttribute("aria-controls")
      expect(stagingId).toBeTruthy()
      expect(stagingId).not.toBe(devId)
      expect(document.getElementById(stagingId!)).toContainElement(detail("subscriptions/staging"))

      await user.click(unitRow("subscriptions/staging"))
      expect(unitRow("subscriptions/staging")).not.toHaveAttribute("aria-controls")
    })

    it("gives each detail an id of its own, in two plans on one page", async () => {
      const user = userEvent.setup()
      render(
        <>
          <ViewPlan plan={stack()} logs={LOGS} />
          <ViewPlan plan={stack()} logs={LOGS} />
        </>,
      )
      const [first, second] = screen.getAllByRole("button", { name: /^subscriptions\/dev: / })
      await user.click(first!)
      await user.click(second!)
      const ids = [first!, second!].map((row) => row.getAttribute("aria-controls"))
      expect(ids[0]).toBeTruthy()
      expect(ids[0]).not.toBe(ids[1])
      expect(document.querySelectorAll(`[id="${ids[0]}"]`)).toHaveLength(1)
    })

    it("jumps from a result chip to the unit with that result", async () => {
      const { user } = renderPlan()
      const results = screen.getByRole("group", { name: "Units by result" })
      await user.click(within(results).getByRole("button", { name: /1 failed/ }))
      expect(unitRow("subscriptions/qa")).toHaveAttribute("aria-expanded", "true")
    })

    it("writes the result chips as plain icon and words, with no pill", () => {
      renderPlan()
      const results = screen.getByRole("group", { name: "Units by result" })
      const chips = within(results).getAllByRole("button")
      expect(chips.map((c) => c.textContent)).toEqual([
        "2 with changes",
        "2 with no changes",
        "1 failed",
        "1 stopped early",
        "1 excluded",
      ])
      for (const chip of chips) {
        expect(chip).toHaveClass("h-7", "rounded", "px-1", "text-xs")
        expect(chip).not.toHaveClass("rounded-full")
        expect(chip.className).not.toMatch(/(^|\s)border(\s|$|-)/)
        expect(chip.querySelector("svg")).not.toBeNull()
      }
    })
  })

  describe("the bars", () => {
    /** A unit's bar: the span holding its segments. */
    const bar = (name: string) => segmentsOf(name)[0]!.parentElement as HTMLElement
    function plan(): PlanSummary {
      const resource = (address: string, actions: string[]) => ({
        address,
        change: {
          actions,
          before: actions[0] === "create" ? null : { v: 1 },
          after: actions[0] === "delete" ? null : { v: 2 },
        },
      })
      const big = [
        ...Array.from({ length: 40 }, (_, i) => resource(`terraform_data.new[${i}]`, ["create"])),
        resource("terraform_data.changed", ["update"]),
        resource("terraform_data.gone", ["delete"]),
      ]
      return summarizePlanDir([
        {
          relativePath: "live/big/tfplan.json",
          content: { json: { format_version: "1.2", resource_changes: big } },
        },
        {
          relativePath: "live/small/tfplan.json",
          content: {
            json: {
              format_version: "1.2",
              resource_changes: [resource("terraform_data.changed", ["update"])],
            },
          },
        },
      ])!
    }

    it("is as long as its unit's share of the largest total, but never shorter than its segments", () => {
      renderPlan(plan())
      // Three segments at 6px with 1px gaps: 20px at least.
      expect(bar("live/big").style.width).toBe("max(20px, 100%)")
      // 1/42 of the scale; jsdom keeps five decimals of the percentage.
      expect(bar("live/small").style.width).toMatch(/^max\(6px, 2\.38\d*%\)$/)
    })

    it("splits its length among its segments by count, each at least 6px and as tall as the row", () => {
      renderPlan(plan())
      const segments = segmentsOf("live/big")
      expect(segments.map((s) => s.style.flex)).toEqual(["40 1 0px", "1 1 0px", "1 1 0px"])
      for (const segment of segments) {
        expect(segment.style.minWidth).toBe("6px")
        // Stretched to the bar's height, the row's.
        expect(segment.className).not.toMatch(/(^|\s)(h-|self-)/)
      }
      expect(bar("live/big")).toHaveClass("flex", "h-9")
      expect(bar("live/big")).not.toHaveClass("items-center")
      expect(unitRow("live/big")).toHaveClass("h-9")
      // The bar doesn't clip a segment that runs past it: none does.
      expect(bar("live/big")).not.toHaveClass("overflow-hidden")
    })

    it("has a segment only for the actions with a count, least destructive first, each in its action's fill", () => {
      renderPlan(plan())
      const segments = segmentsOf("live/big")
      expect(segments.map((s) => s.getAttribute("aria-label"))).toEqual([
        "40 to create in live/big",
        "1 to change in live/big",
        "1 to destroy in live/big",
      ])
      // Create is an outline, update solid amber, destroy solid red; the fill is drawn, not read.
      expect(fillOf(segments[0]!).className).toMatch(
        /shadow-\[inset_0_0_0_1\.5px_var\(--panel-success\)\]/,
      )
      // Update is a solid amber with a ring in a dark amber, which the panel
      // can see where the pale amber alone can't.
      expect(fillOf(segments[1]!)).toHaveClass(
        "bg-panel-warning",
        "shadow-[inset_0_0_0_1px_var(--warning-foreground)]",
      )
      expect(fillOf(segments[2]!)).toHaveClass("bg-panel-destructive-fill")
      for (const segment of segments) expect(segment).toHaveTextContent(/^$/)
    })

    it("draws a segment for every kind of change, moves first and destroys last", () => {
      const unit: PlanUnit = {
        name: "live/every",
        planned: true,
        counts: { add: 1, change: 2, destroy: 3, replace: 4, import: 5, forget: 6, move: 7 },
        resources: [],
        outputs: [],
      }
      renderPlan({ totals: unit.counts, units: [unit] }, [])
      const segments = segmentsOf("live/every")
      expect(segments.map((s) => s.getAttribute("aria-label"))).toEqual([
        "7 to move in live/every",
        "5 to import in live/every",
        "1 to create in live/every",
        "2 to change in live/every",
        "6 to forget in live/every",
        "4 to replace in live/every",
        "3 to destroy in live/every",
      ])
      expect(segments.map((s) => s.style.flex)).toEqual(
        ["7", "5", "1", "2", "6", "4", "3"].map((n) => `${n} 1 0px`),
      )
      expect(fillOf(segments[0]!)).toHaveClass("bg-info")
      expect(fillOf(segments[1]!).className).toMatch(/var\(--panel-info\)/)
      // Forget is the amber hatch, as replace is the red one, each ringed in
      // its own color. The hatch's angle isn't pinned.
      // Forget's strong stripe is update's fill, so the two read as one family.
      const forget = fillOf(segments[4]!).className
      expect(forget).toMatch(/repeating-linear-gradient\(\d+deg,var\(--panel-warning\)_/)
      expect(forget).toMatch(/shadow-\[inset_0_0_0_1px_var\(--warning-foreground\)\]/)
      // Replace's is destroy's.
      const replace = fillOf(segments[5]!).className
      expect(replace).toMatch(/repeating-linear-gradient\(\d+deg,var\(--panel-destructive-fill\)_/)
      expect(replace).toMatch(/shadow-\[inset_0_0_0_1px_var\(--panel-destructive-fill\)\]/)
    })

    it("hatches a replace", () => {
      renderPlan()
      const replace = screen.getByRole("button", { name: "1 to replace in subscriptions/staging" })
      expect(fillOf(replace).className).toMatch(/repeating-linear-gradient/)
    })

    it("sits beside its row's button, not in it, and lets a click beside the bar through to the row", () => {
      renderPlan()
      const row = unitRow("subscriptions/staging")
      const segments = segmentsOf("subscriptions/staging")
      expect(segments).toHaveLength(3)
      const overlay = bar("subscriptions/staging").parentElement!
      for (const segment of segments) {
        expect(row).not.toContainElement(segment)
        expect(segment).toHaveClass("pointer-events-auto")
      }
      expect(overlay).toHaveClass("pointer-events-none", "absolute", "inset-x-0", "top-0", "h-9")
      expect(overlay.parentElement).toBe(row.parentElement)
      expect(row.parentElement).toHaveClass("relative")
    })
  })

  describe("a unit's row", () => {
    it("lays out its unit, result and bar on the same columns as the bar's overlay, with the result at 8rem", () => {
      renderPlan()
      const row = unitRow("subscriptions/staging")
      const overlay = segmentsOf("subscriptions/staging")[0]!.closest("div")!
      const columns = (el: Element) =>
        [...el.classList]
          .filter((c) => /grid-cols-|gap-x-|^px-/.test(c))
          .sort((a, b) => a.localeCompare(b))
      expect(row).toHaveClass(
        "grid-cols-[minmax(0,2fr)_8rem_minmax(3rem,1fr)]",
        "@2xl:grid-cols-[minmax(0,1fr)_8rem_minmax(7.5rem,16rem)]",
      )
      expect(columns(overlay)).toEqual(columns(row))
    })

    it("gives a row with a note room to wrap it, under the unit's name when narrow and beside it when wide", () => {
      renderPlan()
      const row = unitRow("subscriptions/qa")
      const note = [...row.children].at(-1)!
      expect(note).toHaveTextContent(/\S/)
      // Narrow: the whole row's width on a second grid row, up to three lines,
      // breaking inside a word if it must.
      expect(note).toHaveClass(
        "col-[1/-1]",
        "line-clamp-3",
        "whitespace-normal",
        "[overflow-wrap:anywhere]",
      )
      // From @2xl: in the bar's column, on one line, as a row's bar is.
      expect(note).toHaveClass(
        "@2xl:col-[3/-1]",
        "@2xl:block",
        "@2xl:text-ellipsis",
        "@2xl:whitespace-nowrap",
      )
      expect(note.className).not.toMatch(/(^|\s)truncate(\s|$)/)
      // The row grows to fit it when narrow, and is a row's height when wide.
      expect(row).toHaveClass(
        "min-h-9",
        "gap-y-0.5",
        "py-1.5",
        "@2xl:h-9",
        "@2xl:gap-y-0",
        "@2xl:py-0",
      )
      expect(row).not.toHaveClass("h-9")
      // The row's name carries the whole note, whatever is cut on screen.
      expect(row.getAttribute("aria-label")).toContain(note.textContent!)
    })

    it("keeps a row with a bar one row high, with no note beside its bar", () => {
      renderPlan()
      const row = unitRow("subscriptions/staging")
      expect(row).toHaveClass("h-9")
      expect(row.className).not.toMatch(/min-h-9|@2xl:h-9/)
      expect(row.children).toHaveLength(2)
    })

    it("cuts a long result rather than wrap it, keeping its icon", () => {
      renderPlan()
      const result = within(unitRow("subscriptions/qa")).getByText("Failed")
      expect(result).toHaveClass("min-w-0", "truncate")
      expect(result.parentElement).toHaveClass("flex", "min-w-0")
      expect(result.parentElement!.children).toHaveLength(2)
    })

    it("cuts a long parent path from its start, keeping the part by the leaf, and the leaf whole", () => {
      renderPlan(
        summarizePlanDir([
          {
            relativePath: "live/prod/us-east-1/networking/vpc/tfplan.json",
            content: { json: planOf("dev") },
          },
          { relativePath: "solo/tfplan.json", content: { json: planOf("staging") } },
        ])!,
      )
      const row = unitRow("live/prod/us-east-1/networking/vpc")
      expect(row).toHaveTextContent(/^live \/ prod \/ us-east-1 \/ networking \/ vpc/)
      const bdi = row.querySelector("bdi")!
      expect(bdi.textContent).toBe("live / prod / us-east-1 / networking")
      expect(bdi.parentElement).toHaveClass(
        "[direction:rtl]",
        "min-w-0",
        "overflow-hidden",
        "text-ellipsis",
      )
      // The crumb is a container, so the parent can go when the cell is narrow.
      const crumb = bdi.parentElement!.parentElement!
      expect(crumb).toHaveClass("@container/crumb", "flex", "min-w-0", "whitespace-pre")
      expect(bdi.parentElement).toHaveClass("@max-[5.5rem]/crumb:hidden")
      // The leaf and the " / " before it are one tail, cut at the cell's end
      // with an ellipsis when the leaf alone is longer than the cell. It leaves
      // the parent 5 characters, no more, so a long leaf can't push the parent
      // out, but is never cut below 11: an 8-character leaf ("identity") and
      // the " / " before it, plus 1px, since an 11ch box can come out a
      // fraction narrower than its text and take an ellipsis anyway. Below
      // 5.5rem, where the parent and the " / " are hidden, it has the cell.
      const tail = bdi.parentElement!.nextElementSibling!
      expect(tail).toHaveClass(
        "shrink-0",
        "overflow-hidden",
        "text-ellipsis",
        "whitespace-pre",
        "max-w-[max(calc(100%-5ch),calc(11ch+1px))]",
        "@max-[5.5rem]/crumb:max-w-full",
      )
      expect(tail).not.toHaveClass("max-w-full")
      expect(tail.children[0]).toHaveClass("@max-[5.5rem]/crumb:hidden")
      expect(tail.textContent).toBe(" / vpc")
      expect(tail.children).toHaveLength(2)
      // textContent, not toHaveTextContent, which collapses the spaces.
      expect(tail.children[0]!.textContent).toBe(" / ")
      expect(tail.children[1]!.textContent).toBe("vpc")
      expect(tail.children[1]).toHaveClass("font-semibold")

      // A unit at the top has no parent to cut.
      const solo = unitRow("solo")
      expect(solo.querySelector("bdi")).toBeNull()
      expect(solo.querySelector(".\\[direction\\:rtl\\]")).toBeNull()
      expect(solo).toHaveTextContent(/^solo/)
      // Its leaf is cut the same way, with no separator before it.
      const soloTail = within(solo).getByText("solo").parentElement!
      expect(soloTail).toHaveClass("max-w-full", "shrink-0", "overflow-hidden", "text-ellipsis")
      expect(soloTail.className).not.toMatch(/calc|crumb/)
      expect(soloTail.children).toHaveLength(1)
    })

    it("shows the row as hovered while the pointer is on its bar, and as picked when open", async () => {
      const { user } = renderPlan()
      const row = unitRow("subscriptions/staging")
      const group = row.parentElement!
      expect(group).toHaveClass("group/row", "relative")
      expect(group).toContainElement(segmentsOf("subscriptions/staging")[0]!)
      // Hovered through its group, which holds the bar, not by its own :hover.
      expect(row).toHaveClass("group-hover/row:bg-foreground/5")
      expect(row.className).not.toMatch(/(^|\s)hover:bg-/)
      await user.click(row)
      expect(row).toHaveClass("bg-panel-selected")
      expect(row).not.toHaveClass("group-hover/row:bg-foreground/5")
      // The detail sits outside the group: hovering it doesn't light the row.
      expect(group).not.toContainElement(detail("subscriptions/staging"))
    })
  })

  describe("a unit bar's segments", () => {
    /** The open unit's selected resource, by its list button's text. */
    const currentIn = (unit: HTMLElement) =>
      within(within(unit).getByRole("navigation"))
        .getAllByRole("button")
        .filter((b) => b.getAttribute("aria-current") === "true")
        .map((b) => b.textContent)
    const selectedIn = (unit: HTMLElement) =>
      within(unit)
        .getAllByRole("tab")
        .filter((t) => t.getAttribute("aria-selected") === "true")
        .map((t) => t.textContent)

    it("names each segment by its count, action and unit, in bar order", () => {
      renderPlan()
      expect(segmentsOf("subscriptions/staging").map((s) => s.getAttribute("aria-label"))).toEqual([
        "2 to change in subscriptions/staging",
        "1 to replace in subscriptions/staging",
        "1 to destroy in subscriptions/staging",
      ])
      expect(segmentsOf("subscriptions/dev").map((s) => s.getAttribute("aria-label"))).toEqual([
        "1 to change in subscriptions/dev",
        "1 to destroy in subscriptions/dev",
      ])
      // Units with nothing to draw have none.
      for (const name of ["subscriptions/qa", "subscriptions/dr", "subscriptions/sandbox"]) {
        expect(segmentsOf(name)).toEqual([])
      }
    })

    it("says a segment's name in a tooltip at once when the keyboard reaches it", async () => {
      const { user } = renderPlan()
      act(() => unitRow("subscriptions/staging").focus())
      await user.tab()
      for (const [i, name] of ["2 to change", "1 to replace", "1 to destroy"].entries()) {
        if (i > 0) await user.keyboard("{ArrowRight}")
        const segment = screen.getByRole("button", { name: `${name} in subscriptions/staging` })
        expect(segment).toHaveFocus()
        // No delay for the keyboard.
        const tips = screen.getAllByRole("tooltip")
        expect(tips.map((t) => t.textContent).join("")).toBe(`${name} in subscriptions/staging`)
        expect(tips[0]!.closest("[data-side]")).toHaveAttribute("data-side", "top")
      }
    })

    it("says a segment's name in a tooltip on hover", async () => {
      const { user } = renderPlan()
      await user.hover(
        screen.getByRole("button", { name: "1 to replace in subscriptions/staging" }),
      )
      const tips = await screen.findAllByRole("tooltip")
      expect(tips.map((t) => t.textContent).join("")).toBe("1 to replace in subscriptions/staging")
    })

    it("opens its unit on its action's tab, at the tab's first resource, and the unit keeps that tab", async () => {
      const { user } = renderPlan()
      await user.click(screen.getByRole("button", { name: "2 to change in subscriptions/staging" }))
      expect(unitRow("subscriptions/staging")).toHaveAttribute("aria-expanded", "true")
      const unit = detail("subscriptions/staging")
      expect(selectedIn(unit)).toEqual(["2 to change"])
      expect(currentIn(unit)).toEqual(["federated_credentialterraform_data"])
      expect(tofuLines()[0]).toBe(
        "  # terraform_data.federated_credential will be updated in-place",
      )

      // Closed and opened again by its row, it's on the tab the segment opened.
      await user.click(unitRow("subscriptions/staging"))
      await user.click(unitRow("subscriptions/staging"))
      expect(selectedIn(detail("subscriptions/staging"))).toEqual(["2 to change"])
    })

    it("moves an open unit to another tab without closing it", async () => {
      const { user } = renderPlan()
      await user.click(
        screen.getByRole("button", { name: "1 to destroy in subscriptions/staging" }),
      )
      expect(selectedIn(detail("subscriptions/staging"))).toEqual(["1 to destroy"])
      await user.click(
        screen.getByRole("button", { name: "1 to replace in subscriptions/staging" }),
      )
      expect(unitRow("subscriptions/staging")).toHaveAttribute("aria-expanded", "true")
      expect(selectedIn(detail("subscriptions/staging"))).toEqual(["1 to replace"])
      expect(tofuLines()[1]).toBe('-/+ resource "terraform_data" "managed_identity" {')
      // A second click on the same segment leaves it open.
      await user.click(
        screen.getByRole("button", { name: "1 to replace in subscriptions/staging" }),
      )
      expect(unitRow("subscriptions/staging")).toHaveAttribute("aria-expanded", "true")
    })

    it("opens another unit in place of the open one", async () => {
      const { user } = renderPlan()
      await openUnit(user, "subscriptions/dev")
      await user.click(
        screen.getByRole("button", { name: "1 to destroy in subscriptions/staging" }),
      )
      expect(unitRow("subscriptions/dev")).toHaveAttribute("aria-expanded", "false")
      expect(selectedIn(detail("subscriptions/staging"))).toEqual(["1 to destroy"])
    })

    it("opens its tab from the keyboard, with Enter or Space", async () => {
      const { user } = renderPlan()
      act(() =>
        screen.getByRole("button", { name: "1 to replace in subscriptions/staging" }).focus(),
      )
      await user.keyboard("{Enter}")
      expect(selectedIn(detail("subscriptions/staging"))).toEqual(["1 to replace"])
      act(() => screen.getByRole("button", { name: "1 to change in subscriptions/dev" }).focus())
      await user.keyboard(" ")
      expect(selectedIn(detail("subscriptions/dev"))).toEqual(["1 to change"])
    })

    describe("as a toolbar", () => {
      const STAGING = "subscriptions/staging"
      const toolbar = (name: string) => screen.getByRole("toolbar", { name: `Changes in ${name}` })
      /** The segments a Tab reaches: one per bar. */
      const stopsOf = (name: string) =>
        segmentsOf(name)
          .filter((segment) => segment.getAttribute("tabindex") === "0")
          .map((segment) => segment.getAttribute("aria-label"))
      const segment = (name: string) =>
        screen.getByRole("button", { name: `${name} in ${STAGING}` })

      it("is a toolbar named for its unit, holding its segments, with only its first a Tab stop", () => {
        renderPlan()
        expect(within(toolbar(STAGING)).getAllByRole("button")).toEqual(segmentsOf(STAGING))
        expect(segmentsOf(STAGING).map((s) => s.getAttribute("tabindex"))).toEqual([
          "0",
          "-1",
          "-1",
        ])
        // A bar per unit with counts, none for the rest.
        const bars = screen.getAllByRole("toolbar").map((t) => t.getAttribute("aria-label"))
        expect(bars).toContain("Changes in subscriptions/dev")
        expect(bars).not.toContain("Changes in subscriptions/qa")
        for (const bar of screen.getAllByRole("toolbar")) {
          const name = bar.getAttribute("aria-label")!.replace(/^Changes in /, "")
          expect(stopsOf(name), name).toHaveLength(1)
        }
      })

      it("shares its name with the open unit's tabs, as a different element", async () => {
        const { user } = renderPlan()
        await openUnit(user, STAGING)
        const tabs = within(detail(STAGING)).getByRole("tablist")
        expect(tabs).toHaveAccessibleName(`Changes in ${STAGING}`)
        expect(toolbar(STAGING)).not.toBe(tabs)
        expect(toolbar(STAGING)).not.toContainElement(tabs)
      })

      it("moves along its segments with the arrows, wrapping at the ends, and to the ends with Home and End", async () => {
        const { user } = renderPlan()
        act(() => segment("2 to change").focus())
        for (const [key, to] of [
          ["ArrowRight", "1 to replace"],
          ["ArrowRight", "1 to destroy"],
          ["ArrowRight", "2 to change"],
          ["ArrowLeft", "1 to destroy"],
          ["ArrowLeft", "1 to replace"],
          ["Home", "2 to change"],
          ["Home", "2 to change"],
          ["End", "1 to destroy"],
          ["End", "1 to destroy"],
        ] as const) {
          await user.keyboard(`{${key}}`)
          expect(segment(to), `${key} to ${to}`).toHaveFocus()
          // The stop goes with the focus.
          expect(stopsOf(STAGING)).toEqual([`${to} in ${STAGING}`])
        }
        // Moving along opens nothing.
        expect(unitRow(STAGING)).toHaveAttribute("aria-expanded", "false")
      })

      it("takes only the arrows, Home and End, leaving every other key to the page", () => {
        renderPlan()
        act(() => segment("1 to replace").focus())
        // fireEvent returns false when a handler prevented the key's default.
        for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
          expect(fireEvent.keyDown(document.activeElement!, { key }), key).toBe(false)
        }
        act(() => segment("1 to replace").focus())
        for (const key of ["ArrowDown", "ArrowUp", "PageDown", "a", "Tab", "Enter", " "]) {
          expect(fireEvent.keyDown(segment("1 to replace"), { key }), key).toBe(true)
          expect(segment("1 to replace")).toHaveFocus()
        }
      })

      it("leaves the bar with one Tab, and comes back to the segment it left in either direction", async () => {
        const { user } = renderPlan()
        act(() => unitRow(STAGING).focus())
        await user.tab()
        expect(segment("2 to change")).toHaveFocus()
        await user.keyboard("{End}")
        await user.tab()
        // Past the rest of the bar, to the next row.
        const next = document.activeElement as HTMLElement
        expect(next).toHaveAttribute("aria-expanded", "false")
        expect(next).not.toBe(unitRow(STAGING))
        expect(toolbar(STAGING)).not.toContainElement(next)
        await user.tab({ shift: true })
        expect(segment("1 to destroy")).toHaveFocus()
        await user.tab({ shift: true })
        expect(unitRow(STAGING)).toHaveFocus()
        await user.tab()
        expect(segment("1 to destroy")).toHaveFocus()
      })

      it("keeps each bar's stop its own", async () => {
        const { user } = renderPlan()
        act(() => segment("2 to change").focus())
        await user.keyboard("{End}")
        expect(stopsOf(STAGING)).toEqual([`1 to destroy in ${STAGING}`])
        expect(stopsOf("subscriptions/dev")).toEqual(["1 to change in subscriptions/dev"])
      })

      it("keeps a clicked segment as its stop, so Shift+Tab from the unit's tabs comes back to it", async () => {
        const { user } = renderPlan()
        await user.click(segment("1 to replace"))
        expect(segment("1 to replace")).toHaveFocus()
        expect(stopsOf(STAGING)).toEqual([`1 to replace in ${STAGING}`])
        await user.tab()
        expect(within(detail(STAGING)).getByRole("tab", { name: "1 to replace" })).toHaveFocus()
        await user.tab({ shift: true })
        expect(segment("1 to replace")).toHaveFocus()
      })

      it("opens the tab of the segment the arrows reached, with Enter", async () => {
        const { user } = renderPlan()
        act(() => unitRow(STAGING).focus())
        await user.tab()
        await user.keyboard("{ArrowRight}{Enter}")
        expect(within(detail(STAGING)).getByRole("tab", { name: "1 to replace" })).toHaveAttribute(
          "aria-selected",
          "true",
        )
        expect(segment("1 to replace")).toHaveFocus()
      })

      it("falls back to its first segment when the one it kept is gone from a new plan", async () => {
        const { user, rerender } = renderPlan()
        act(() => segment("2 to change").focus())
        await user.keyboard("{End}")
        expect(stopsOf(STAGING)).toEqual([`1 to destroy in ${STAGING}`])
        const next = stack()
        const changed: PlanSummary = {
          ...next,
          units: next.units.map((unit) =>
            unit.name === STAGING ? { ...unit, counts: { ...unit.counts, destroy: 0 } } : unit,
          ),
        }
        rerender(<ViewPlan plan={changed} logs={LOGS} />)
        expect(segmentsOf(STAGING).map((s) => s.getAttribute("aria-label"))).toEqual([
          `2 to change in ${STAGING}`,
          `1 to replace in ${STAGING}`,
        ])
        // Still one stop: a bar a Tab can't reach would be lost to the keyboard.
        expect(stopsOf(STAGING)).toEqual([`2 to change in ${STAGING}`])
      })
    })

    describe("tooltips", () => {
      const replace = () =>
        screen.getByRole("button", { name: "1 to replace in subscriptions/staging" })

      it("waits 300ms into a hover before showing a segment's tooltip", () => {
        expect(tooltipAfter(replace, 300)).toEqual({
          before: false,
          at: "1 to replace in subscriptions/staging",
        })
      })

      it("waits 300ms into a hover on the header's bar too", () => {
        expect(tooltipAfter(() => totalsBar().children[3] as HTMLElement, 300)).toEqual({
          before: false,
          at: "2 to destroy in 2 units",
        })
      })

      it("shows a segment's tooltip above it, out of the pointer's way, and drops it as the pointer leaves", async () => {
        const { user } = renderPlan()
        await user.hover(replace())
        const tips = await screen.findAllByRole("tooltip")
        const content = tips[0]!.closest("[data-side]")!
        expect(content).toHaveAttribute("data-side", "top")
        expect(content).toHaveClass("pointer-events-none", "px-2", "py-1", "text-xs")
        // No grace to move onto it: it can't hold the pointer over the row above.
        await user.unhover(replace())
        expect(screen.queryByRole("tooltip")).toBeNull()
      })

      it("moves its tooltip to the next segment the pointer reaches", async () => {
        const { user } = renderPlan()
        await user.hover(replace())
        await screen.findAllByRole("tooltip")
        await user.hover(screen.getByRole("button", { name: "1 to change in subscriptions/dev" }))
        const tips = await screen.findAllByRole("tooltip")
        expect(tips.map((t) => t.textContent).join("")).toBe("1 to change in subscriptions/dev")
      })
    })

    it("comes in Tab order after its row, as one stop, and before the open unit's tabs", async () => {
      const { user } = renderPlan()
      await user.click(unitRow("subscriptions/staging"))
      expect(unitRow("subscriptions/staging")).toHaveFocus()
      await user.tab()
      expect(
        screen.getByRole("button", { name: "2 to change in subscriptions/staging" }),
      ).toHaveFocus()
      await user.tab()
      expect(
        within(detail("subscriptions/staging")).getByRole("tab", { name: "1 to destroy" }),
      ).toHaveFocus()
      await user.tab()
      expect(
        within(detail("subscriptions/staging")).getByRole("button", { name: "Show in logs" }),
      ).toHaveFocus()
    })

    it("gives a unit with only imports a bar, not a note", () => {
      renderPlan(
        summarizePlanDir([
          { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
          {
            relativePath: "live/app/tfplan.json",
            content: {
              json: {
                format_version: "1.2",
                resource_changes: [
                  {
                    address: "aws_iam_role.ci",
                    change: {
                      actions: ["no-op"],
                      importing: { id: "ci" },
                      before: { n: 1 },
                      after: { n: 1 },
                    },
                  },
                ],
              },
            },
          },
        ])!,
      )
      expect(segmentsOf("live/app").map((s) => s.getAttribute("aria-label"))).toEqual([
        "1 to import in live/app",
      ])
      expect(unitRow("live/app")).toHaveAccessibleName("live/app: Planned, 1 to import")
      expect(unitRow("live/app")).not.toHaveTextContent(/import/)
    })
  })

  describe("the panel's structure", () => {
    it("never puts one control inside another", async () => {
      const { user } = renderPlan()
      const panel = screen.getByTestId("view-plan")
      expect(nestedInteractive(panel)).toEqual([])
      // With a unit open on a resource tab, then its outputs, and the fold open.
      const unit = await openUnit(user, "subscriptions/staging")
      expect(nestedInteractive(panel)).toEqual([])
      await user.click(within(unit).getByRole("tab", { name: "1 output" }))
      expect(nestedInteractive(panel)).toEqual([])
      await user.click(screen.getByRole("button", { name: /2 units have no changes/ }))
      await openUnit(user, "subscriptions/prod")
      expect(nestedInteractive(panel)).toEqual([])
    })

    it("never puts one control inside another in a unit with a folded run", () => {
      const unit: PlanUnit = {
        name: "platform/rbac",
        planned: true,
        counts: { add: 4, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
        resources: ["a", "b", "c", "d"].map((key) => ({
          address: `terraform_data.role_assignment["${key}"]`,
          action: "create" as const,
          attributes: [],
        })),
        outputs: [],
      }
      renderPlan({ totals: unit.counts, units: [unit] }, LOGS)
      expect(screen.getByRole("button", { name: /role_assignment\s*× 4/ })).toBeInTheDocument()
      expect(nestedInteractive(screen.getByTestId("view-plan"))).toEqual([])
    })
  })

  describe("a unit opened under its row", () => {
    it("opens under its row and closes on a second click", async () => {
      const { user } = renderPlan()
      const row = unitRow("subscriptions/dev")
      await user.click(row)

      expect(row).toHaveAttribute("aria-expanded", "true")
      const section = detail("subscriptions/dev")
      // Under its row: after it, and before the next unit's row.
      expect(row.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(
        section.compareDocumentPosition(unitRow("subscriptions/dr")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()

      await user.click(row)
      expect(row).toHaveAttribute("aria-expanded", "false")
      expect(queryDetail("subscriptions/dev")).toBeNull()
    })

    it("opens one unit at a time", async () => {
      const { user } = renderPlan()
      await user.click(unitRow("subscriptions/dev"))
      await user.click(unitRow("subscriptions/staging"))
      expect(unitRow("subscriptions/dev")).toHaveAttribute("aria-expanded", "false")
      expect(queryDetail("subscriptions/dev")).toBeNull()
      expect(detail("subscriptions/staging")).toBeInTheDocument()
    })

    it("lists its resources by action, a tab for each, most destructive first", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      expect(tabNames(unit)).toEqual(["1 to destroy", "1 to replace", "2 to change", "1 output"])
      // It opens on the first, and lists only that tab's resources.
      const list = within(unit).getByRole("navigation", {
        name: "Resources in subscriptions/staging",
      })
      expect(
        within(list)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["legacy_role_assignment[0]terraform_data"])
    })

    it("lists the outputs that change in their own tab, signed as OpenTofu signs them", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await user.click(tabOf(unit, "1 output"))
      const outputs = within(unit).getByRole("list", { name: "Outputs of subscriptions/staging" })
      const item = within(outputs).getByRole("listitem")
      expect(item).toHaveTextContent(/^~Update identity_id$/)
      // The sign is for the eye, the word for a screen reader. No pill, no heading.
      expect(within(item).getByText("~")).toHaveAttribute("aria-hidden", "true")
      expect(within(item).getByText("Update")).toHaveClass("sr-only")
      expect(within(unit).queryByText("Outputs")).toBeNull()
      // Nothing to show in plan notation.
      expect(within(unit).queryByRole("navigation")).toBeNull()
      expect(screen.queryByLabelText("Change in OpenTofu plan notation")).toBeNull()
    })

    it("has no Outputs tab for a unit whose outputs don't change", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/dev")
      expect(tabNames(unit)).toEqual(["1 to destroy", "1 to change"])
      expect(within(unit).queryByRole("tab", { name: /output/ })).toBeNull()
    })

    it("shows a failed unit's cause from Terragrunt", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/qa")
      expect(unit).toHaveTextContent(/run error/)
      expect(unit).toHaveTextContent(/HTTP status 401/)
      expect(unit).toHaveTextContent(/exit status 1/)
    })

    it("links a unit that stopped early to the unit that failed first", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/dr")
      await user.click(within(unit).getByRole("button", { name: "subscriptions/qa" }))
      expect(unitRow("subscriptions/qa")).toHaveAttribute("aria-expanded", "true")
      expect(detail("subscriptions/qa")).toHaveTextContent(/HTTP status 401/)
    })

    it("names a unit that failed first without a link when it isn't in the plan", async () => {
      const dr: PlanUnit = {
        name: "subscriptions/dr",
        planned: false,
        counts: { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
        resources: [],
        outputs: [],
        result: "early exit",
        reason: "ancestor error",
        cause: "../shared/network",
      }
      const { user } = renderPlan({ totals: dr.counts, units: [dr] }, [])
      const unit = await openUnit(user, "subscriptions/dr")
      expect(unit).toHaveTextContent("../shared/network")
      expect(within(unit).queryByRole("button", { name: "../shared/network" })).toBeNull()
    })

    it("says an excluded unit was left out by its exclude block", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/sandbox")
      expect(unit).toHaveTextContent(/exclude block/)
    })

    it("says a unit that planned with no changes has none", async () => {
      const { user } = renderPlan()
      await user.click(screen.getByRole("button", { name: /2 units have no changes/ }))
      const unit = await openUnit(user, "subscriptions/prod")
      expect(within(unit).queryByRole("navigation")).toBeNull()
      expect(unit).toHaveTextContent(/Planned\. No resource in this unit changes/)
    })
  })

  describe("a unit's resources", () => {
    const assignments = (keys: string[]): PlanUnit => ({
      name: "platform/rbac",
      planned: true,
      counts: {
        add: keys.length,
        change: 0,
        destroy: 0,
        replace: 0,
        import: 0,
        forget: 0,
        move: 0,
      },
      resources: keys.map((key) => ({
        address: `terraform_data.role_assignment["${key}"]`,
        action: "create" as const,
        attributes: [{ path: "input.role", after: '"Reader"' }],
      })),
      outputs: [],
    })

    it("folds a run of one resource's instances into one line, in natural key order", async () => {
      const keys = Array.from({ length: 12 }, (_, i) => `team-${i}`)
      const unit = assignments(keys)
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      const list = within(await openUnit(user, "platform/rbac")).getByRole("navigation")

      const run = within(list).getByRole("button", { name: /role_assignment\s*× 12/ })
      // It holds the selected resource, the first, so it starts open.
      expect(run).toHaveAttribute("aria-expanded", "true")
      const members = within(list)
        .getAllByRole("button")
        .filter((b) => b !== run)
        .map((b) => b.textContent)
      expect(members).toEqual(keys.map((key) => `role_assignment["${key}"]`))

      await user.click(run)
      expect(run).toHaveAttribute("aria-expanded", "false")
      expect(within(list).getAllByRole("button")).toEqual([run])
    })

    it("points an open run at the list of its instances, and a closed one at nothing", async () => {
      const keys = Array.from({ length: 4 }, (_, i) => `team-${i}`)
      const unit = assignments(keys)
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      const list = within(await openUnit(user, "platform/rbac")).getByRole("navigation")
      const run = within(list).getByRole("button", { name: /role_assignment\s*× 4/ })

      const id = run.getAttribute("aria-controls")
      expect(id).toBeTruthy()
      const members = document.getElementById(id!)!
      expect(
        within(members)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(keys.map((key) => `role_assignment["${key}"]`))

      await user.click(run)
      expect(run).not.toHaveAttribute("aria-controls")
      expect(document.getElementById(id!)).toBeNull()
    })

    it("gives a run in a module keyed with a space an id a reference can hold", async () => {
      const unit: PlanUnit = {
        ...assignments([]),
        counts: { add: 3, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
        resources: ["a", "b", "c"].map((key) => ({
          address: `module.team["us east"].terraform_data.role_assignment["${key}"]`,
          action: "create" as const,
          attributes: [{ path: "input.role", after: '"Reader"' }],
        })),
      }
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      const list = within(await openUnit(user, "platform/rbac")).getByRole("navigation")
      const run = within(list).getByRole("button", { name: /role_assignment\s*× 3/ })
      const id = run.getAttribute("aria-controls")!
      // aria-controls is a list of ids split at spaces, so one id can't hold a space.
      expect(id).not.toMatch(/\s/)
      expect(document.getElementById(id)).not.toBeNull()
    })

    it("lists two instances of a resource on their own", async () => {
      const unit = assignments(["a", "b"])
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      const list = within(await openUnit(user, "platform/rbac")).getByRole("navigation")
      expect(within(list).queryByRole("button", { name: /×/ })).toBeNull()
      expect(within(list).getAllByRole("button")).toHaveLength(2)
    })

    it("marks the selected resource as current", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /managed_identity/)
      const list = within(unit).getByRole("navigation")
      const current = within(list)
        .getAllByRole("button")
        .filter((b) => b.getAttribute("aria-current") === "true")
      expect(current).toHaveLength(1)
      expect(current[0]).toHaveTextContent(/managed_identity/)
    })
  })

  describe("a unit's tabs", () => {
    const ZERO = { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }
    /** platform/rbac: 24 role assignments to create, a role to change, one to destroy, and an output. */
    function rbac(): PlanSummary {
      const unit: PlanUnit = {
        name: "platform/rbac",
        planned: true,
        counts: { ...ZERO, add: 24, change: 1, destroy: 1 },
        resources: [
          ...Array.from({ length: 24 }, (_, i) => ({
            address: `terraform_data.role_assignment["team-${i}"]`,
            action: "create" as const,
            attributes: [{ path: "input.role", after: '"Reader"' }],
          })),
          {
            address: "terraform_data.role_definition",
            action: "update" as const,
            attributes: [{ path: "input.name", before: '"a"', after: '"b"' }],
          },
          {
            address: "terraform_data.legacy",
            action: "delete" as const,
            attributes: [{ path: "input", before: '"x"' }],
          },
        ],
        outputs: [{ name: "role_ids", action: "update" }],
      }
      return { totals: unit.counts, units: [unit] }
    }
    const selectedTab = (unit: HTMLElement) =>
      within(unit)
        .getAllByRole("tab")
        .filter((tab) => tab.getAttribute("aria-selected") === "true")
    /** The list's selected resource. */
    const current = (unit: HTMLElement) =>
      within(within(unit).getByRole("navigation"))
        .getAllByRole("button")
        .filter((b) => b.getAttribute("aria-current") === "true")
        .map((b) => b.textContent)

    it("names its tab list by the unit, and each tab by what it changes", () => {
      renderPlan(rbac(), [])
      const unit = detail("platform/rbac")
      expect(within(unit).getByRole("tablist")).toHaveAccessibleName("Changes in platform/rbac")
      expect(tabNames(unit)).toEqual(["1 to destroy", "1 to change", "24 to create", "1 output"])
      for (const tab of within(unit).getAllByRole("tab")) {
        expect(tab.tagName).toBe("BUTTON")
        expect(tab).toHaveAttribute("type", "button")
        expect(tab.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
      }
    })

    it("opens on the most destructive tab, marked for the eye and for a screen reader", () => {
      renderPlan(rbac(), [])
      const unit = detail("platform/rbac")
      expect(selectedTab(unit)).toEqual([tabOf(unit, "1 to destroy")])
      for (const tab of within(unit).getAllByRole("tab")) {
        const selected = tab === tabOf(unit, "1 to destroy")
        expect(tab).toHaveAttribute("aria-selected", String(selected))
        expect(tab.tabIndex).toBe(selected ? 0 : -1)
        const label = tab.querySelector("span[data-text]")!
        expect(label).toHaveAttribute("data-text", tab.textContent)
        const underline = tab.querySelectorAll("span.absolute.inset-x-0.bottom-0")
        if (selected) {
          expect(label).toHaveClass("font-semibold")
          expect(underline).toHaveLength(1)
          expect(underline[0]).toHaveAttribute("aria-hidden", "true")
          expect(underline[0]).toHaveClass("h-[3px]", "bg-panel-destructive-fill")
        } else {
          expect(label).not.toHaveClass("font-semibold")
          expect(underline).toHaveLength(0)
        }
      }
      expect(current(unit)).toEqual(["legacyterraform_data"])
      expect(tofuLines()[0]).toBe("  # terraform_data.legacy will be destroyed")
    })

    it("labels its one panel by the open tab, which every tab controls", async () => {
      const { user } = renderPlan(rbac(), [])
      const unit = detail("platform/rbac")
      const panel = within(unit).getByRole("tabpanel")
      expect(panel.id).toBeTruthy()
      for (const tab of within(unit).getAllByRole("tab")) {
        expect(tab).toHaveAttribute("aria-controls", panel.id)
      }
      expect(panel).toHaveAttribute("aria-labelledby", tabOf(unit, "1 to destroy").id)
      expect(panel).toHaveAccessibleName("1 to destroy")

      await user.click(tabOf(unit, "24 to create"))
      expect(within(unit).getByRole("tabpanel")).toHaveAccessibleName("24 to create")
      // A resource tab's panel holds buttons to focus; the outputs' holds none, so it takes the focus.
      expect(within(unit).getByRole("tabpanel")).not.toHaveAttribute("tabindex")
      await user.click(tabOf(unit, "1 output"))
      expect(within(unit).getByRole("tabpanel")).toHaveAttribute("tabindex", "0")
    })

    it("gives each panel's tabs ids of their own", () => {
      render(
        <>
          <ViewPlan plan={rbac()} logs={[]} />
          <ViewPlan plan={rbac()} logs={[]} />
        </>,
      )
      const ids = [...screen.getAllByRole("tab"), ...screen.getAllByRole("tabpanel")].map(
        (el) => el.id,
      )
      expect(ids).toHaveLength(10)
      expect(new Set(ids).size).toBe(10)
      for (const id of ids) expect(id).not.toMatch(/\s/)
    })

    it("switches the list and the code to a tab's resources, on its first", async () => {
      const { user } = renderPlan(rbac(), [])
      const unit = detail("platform/rbac")
      await user.click(tabOf(unit, "24 to create"))
      expect(selectedTab(unit)).toEqual([tabOf(unit, "24 to create")])
      expect(current(unit)).toEqual(['role_assignment["team-0"]'])
      expect(tofuLines()[0]).toBe('  # terraform_data.role_assignment["team-0"] will be created')

      await user.click(tabOf(unit, "1 to change"))
      const list = within(unit).getByRole("navigation")
      expect(
        within(list)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["role_definitionterraform_data"])
      expect(current(unit)).toEqual(["role_definitionterraform_data"])
      expect(tofuLines()[0]).toBe("  # terraform_data.role_definition will be updated in-place")
    })

    it("opens a tab on the first resource its list shows, each time, not the one picked there before", async () => {
      // Keys out of order in the plan: the list sorts them, so team-1 is first.
      const unit: PlanUnit = {
        ...rbac().units[0]!,
        counts: { ...ZERO, add: 3, destroy: 1 },
        resources: [
          ...["team-2", "team-10", "team-1"].map((key) => ({
            address: `terraform_data.role_assignment["${key}"]`,
            action: "create" as const,
            attributes: [],
          })),
          { address: "terraform_data.legacy", action: "delete" as const, attributes: [] },
        ],
        outputs: [],
      }
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      const opened = detail("platform/rbac")
      await user.click(tabOf(opened, "3 to create"))
      expect(current(opened)).toEqual(['role_assignment["team-1"]'])
      expect(tofuLines()[0]).toBe('  # terraform_data.role_assignment["team-1"] will be created')

      await selectResource(user, opened, /team-10/)
      await user.click(tabOf(opened, "1 to destroy"))
      await user.click(tabOf(opened, "3 to create"))
      expect(current(opened)).toEqual(['role_assignment["team-1"]'])
    })

    it("keeps a folded run inside its tab", async () => {
      const { user } = renderPlan(rbac(), [])
      const unit = detail("platform/rbac")
      // Not in the Destroy tab.
      expect(within(unit).queryByRole("button", { name: /×/ })).toBeNull()

      await user.click(tabOf(unit, "24 to create"))
      const list = within(unit).getByRole("navigation")
      const run = within(list).getByRole("button", { name: /role_assignment\s*× 24/ })
      expect(run).toHaveAttribute("aria-expanded", "true")
      const members = document.getElementById(run.getAttribute("aria-controls")!)!
      expect(within(unit).getByRole("tabpanel")).toContainElement(members)
      expect(within(members).getAllByRole("button")).toHaveLength(24)
      // Only the run and its members: the other tabs' resources aren't listed.
      expect(within(list).getAllByRole("button")).toHaveLength(25)
      expect(list).not.toHaveTextContent(/legacy|role_definition/)
    })

    it("moves along its tabs with the arrow keys, Home and End, opening the tab it reaches", async () => {
      const { user } = renderPlan(rbac(), [])
      const unit = detail("platform/rbac")
      const tab = (name: string) => tabOf(unit, name)
      const expectOn = (name: string) => {
        expect(tab(name)).toHaveFocus()
        expect(tab(name)).toHaveAttribute("aria-selected", "true")
        expect(tab(name).tabIndex).toBe(0)
        expect(
          within(unit)
            .getAllByRole("tab")
            .filter((t) => t.tabIndex === 0),
        ).toHaveLength(1)
        expect(within(unit).getByRole("tabpanel")).toHaveAccessibleName(name)
      }
      await user.click(tab("1 to destroy"))
      expectOn("1 to destroy")

      await user.keyboard("{ArrowRight}")
      expectOn("1 to change")
      // It opens on the tab's first resource.
      expect(tofuLines()[0]).toBe("  # terraform_data.role_definition will be updated in-place")
      await user.keyboard("{End}")
      expectOn("1 output")
      expect(
        within(unit).getByRole("list", { name: "Outputs of platform/rbac" }),
      ).toBeInTheDocument()
      // Around the end, both ways.
      await user.keyboard("{ArrowRight}")
      expectOn("1 to destroy")
      await user.keyboard("{ArrowLeft}")
      expectOn("1 output")
      await user.keyboard("{Home}")
      expectOn("1 to destroy")
      await user.keyboard("{ArrowLeft}{ArrowLeft}")
      expectOn("24 to create")

      // Other keys leave it be.
      await user.keyboard("{ArrowDown}{ArrowUp}a{PageDown}")
      expectOn("24 to create")
    })

    it("takes the arrow keys from the page, and leaves it every other key", () => {
      renderPlan(rbac(), [])
      const tab = tabOf(detail("platform/rbac"), "1 to destroy")
      for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
        // fireEvent gives false where the handler called preventDefault.
        expect(fireEvent.keyDown(tab, { key })).toBe(false)
      }
      for (const key of ["ArrowDown", "ArrowUp", "a", "Enter", "Tab"]) {
        expect(fireEvent.keyDown(tab, { key })).toBe(true)
      }
    })

    it("is one Tab stop: Tab leaves the tabs for the buttons beside them", async () => {
      const { user } = renderPlan(rbac(), LOGS_OF_RBAC)
      const unit = detail("platform/rbac")
      await user.click(tabOf(unit, "24 to create"))
      await user.tab()
      expect(within(unit).getByRole("button", { name: "Show in logs" })).toHaveFocus()
      await user.tab({ shift: true })
      expect(tabOf(unit, "24 to create")).toHaveFocus()
      // Back to the row's bar, one stop, then the row.
      await user.tab({ shift: true })
      expect(screen.getByRole("button", { name: "24 to create in platform/rbac" })).toHaveFocus()
      await user.tab({ shift: true })
      expect(unitRow("platform/rbac")).toHaveFocus()
    })

    it("keeps each unit's tab while the panel is open, and opens it on that tab's first resource", async () => {
      const { user } = renderPlan()
      let unit = await openUnit(user, "subscriptions/staging")
      await user.click(tabOf(unit, "2 to change"))
      await selectResource(user, unit, /role_definition/)
      expect(current(unit)).toEqual(["role_definitionterraform_data"])

      unit = await openUnit(user, "subscriptions/dev")
      // dev has a tab of its own.
      expect(selectedTab(unit)).toEqual([tabOf(unit, "1 to destroy")])
      await user.click(tabOf(unit, "1 to change"))

      unit = await openUnit(user, "subscriptions/staging")
      expect(selectedTab(unit)).toEqual([tabOf(unit, "2 to change")])
      expect(current(unit)).toEqual(["federated_credentialterraform_data"])
      unit = await openUnit(user, "subscriptions/dev")
      expect(selectedTab(unit)).toEqual([tabOf(unit, "1 to change")])
    })

    it("signs each output as OpenTofu does: + to create, ~ to update, - to destroy", async () => {
      const { user } = renderPlan(
        summarizePlanDir([
          {
            relativePath: "live/outputs/tfplan.json",
            content: {
              json: {
                format_version: "1.2",
                resource_changes: [],
                output_changes: {
                  added: { actions: ["create"] },
                  changed: { actions: ["update"] },
                  removed: { actions: ["delete"] },
                  same: { actions: ["no-op"] },
                },
              },
            },
          },
        ])!,
        [],
      )
      const unit = detail("live/outputs")
      // Its only tab, open on its own.
      expect(tabNames(unit)).toEqual(["3 outputs"])
      expect(selectedTab(unit)).toEqual([tabOf(unit, "3 outputs")])
      expect(unit).not.toHaveTextContent(/No resource in this unit changes/)
      const items = within(within(unit).getByRole("list", { name: "Outputs of live/outputs" }))
        .getAllByRole("listitem")
        .map((item) => {
          const sign = item.querySelector("[aria-hidden]")!
          return [
            item.textContent,
            sign.className.match(/text-panel-\S+|text-warning-\S+/)?.[0],
            sign.classList.contains("font-bold"),
          ]
        })
      // In any order: by name, each with its sign.
      expect(items).toHaveLength(3)
      expect(items).toEqual(
        expect.arrayContaining([
          ["+Create added", "text-panel-success", true],
          ["-Destroy removed", "text-panel-destructive", true],
          ["~Update changed", "text-warning-foreground", true],
        ]),
      )
      await user.click(tabOf(unit, "3 outputs"))
      expect(within(unit).getByRole("tabpanel")).toHaveAttribute("tabindex", "0")
    })

    it("has no tabs for a unit with nothing to list, only its buttons", async () => {
      const { user } = renderPlan()
      await user.click(screen.getByRole("button", { name: /2 units have no changes/ }))
      for (const name of [
        "subscriptions/qa",
        "subscriptions/dr",
        "subscriptions/sandbox",
        "subscriptions/prod",
      ]) {
        const unit = await openUnit(user, name)
        expect(within(unit).queryByRole("tablist")).toBeNull()
        expect(within(unit).queryByRole("tabpanel")).toBeNull()
        expect(
          within(unit).getByRole("button", { name: `Copy unit path ${name}` }),
        ).toBeInTheDocument()
      }
    })

    it("puts a partway or error-ignored plan's line between the tabs and the panel", async () => {
      const lineBetween = (unit: HTMLElement, text: string) => {
        // The paragraph, whose words can be split across a name in mono.
        const line = within(unit).getByText(
          (_, el) => el?.tagName === "P" && !!el.textContent?.startsWith(text),
        )
        const follows = (a: Node, b: Node) =>
          !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
        expect(follows(within(unit).getByRole("tablist"), line)).toBe(true)
        expect(follows(line, within(unit).getByRole("tabpanel"))).toBe(true)
      }
      const half = renderPlan(
        summarizePlanDir([
          {
            relativePath: "live/half/tfplan.json",
            content: {
              json: {
                format_version: "1.2",
                errored: true,
                resource_changes: [
                  {
                    address: "a.b",
                    change: { actions: ["update"], before: { n: 1 }, after: { n: 2 } },
                  },
                ],
              },
            },
          },
        ])!,
        [],
      )
      lineBetween(detail("live/half"), "The plan errored partway. This is what it got to.")
      half.unmount()

      const { user } = renderPlan(
        withReport(
          [
            report("subscriptions/qa", "succeeded", {
              Reason: "error ignored",
              Cause: "ignore_all",
            }),
          ],
          [{ relativePath: "subscriptions/qa/tfplan.json", content: { json: planOf("staging") } }],
        ),
      )
      const unit = await openUnit(user, "subscriptions/qa")
      lineBetween(unit, "Its run failed, and the")
    })

    it("counts a tab by the plan's counts, or by what it lists where they have none", () => {
      const unit: PlanUnit = {
        name: "live/odd",
        planned: true,
        // As a hand-made summary might: counts that leave the updates out.
        counts: { ...ZERO, add: 5 },
        resources: [
          { address: "a.one", action: "create", attributes: [] },
          { address: "a.two", action: "create", attributes: [] },
          { address: "b.one", action: "update", attributes: [] },
          { address: "b.two", action: "update", attributes: [] },
          { address: "data.c.one", action: "read", attributes: [] },
        ],
        omittedResources: 3,
        outputs: [],
      }
      renderPlan({ totals: unit.counts, units: [unit] }, [])
      // A read has no count of its own, and comes last.
      expect(tabNames(detail("live/odd"))).toEqual(["2 to change", "5 to create", "1 to read"])
    })

    it("ends every resource tab's list with how many more the plan holds", async () => {
      const unit: PlanUnit = {
        name: "live/many",
        planned: true,
        counts: { ...ZERO, add: 4, change: 1 },
        resources: [
          { address: "a.one", action: "create", attributes: [] },
          { address: "b.one", action: "update", attributes: [] },
        ],
        omittedResources: 3,
        outputs: [{ name: "o", action: "create" }],
      }
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      const detailOf = detail("live/many")
      for (const name of ["1 to change", "4 to create"]) {
        await user.click(tabOf(detailOf, name))
        expect(within(detailOf).getByRole("navigation")).toHaveTextContent(
          /3 more changes in this unit aren't listed\. The log has the full plan\.$/,
        )
      }
      await user.click(tabOf(detailOf, "1 output"))
      expect(within(detailOf).getByRole("tabpanel")).not.toHaveTextContent(/more/)
    })

    it("says it of one change in the singular", async () => {
      const unit: PlanUnit = {
        name: "live/many",
        planned: true,
        counts: { ...ZERO, add: 2 },
        resources: [{ address: "a.one", action: "create", attributes: [] }],
        omittedResources: 1,
        outputs: [],
      }
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      await openUnit(user, "live/many")
      const list = within(detail("live/many")).getByRole("navigation")
      expect(list).toHaveTextContent(
        /1 more change in this unit isn't listed\. The log has the full plan\.$/,
      )
      expect(list).not.toHaveTextContent(/aren't|changes in/)
    })

    describe("a unit with two changes at one address", () => {
      // As a destroyed deposed object and its replacement's update are.
      const destroy = (address: string): PlanUnit["resources"][number] => ({
        address,
        action: "delete",
        attributes: [],
      })
      const update = (address: string): PlanUnit["resources"][number] => ({
        address,
        action: "update",
        attributes: [{ path: "name", before: '"old"', after: '"new"' }],
      })
      const unit: PlanUnit = {
        name: "live/app",
        planned: true,
        counts: { ...ZERO, change: 2, destroy: 2 },
        // alpha's destroy is ahead of its update in the unit, and beta's behind it.
        resources: [
          destroy("aws_instance.alpha"),
          update("aws_instance.alpha"),
          update("aws_instance.beta"),
          destroy("aws_instance.beta"),
        ],
        outputs: [],
      }

      it("shows the change of the tab each is picked in, not the first at the address", async () => {
        const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
        await openUnit(user, "live/app")
        const open = detail("live/app")
        expect(tabNames(open)).toEqual(["2 to destroy", "2 to change"])

        // Each tab opens on its first: alpha's update is the change tab's, not its destroy.
        expect(tofuLines()[0]).toBe("  # aws_instance.alpha will be destroyed")
        await user.click(tabOf(open, "2 to change"))
        expect(tofuLines()[0]).toBe("  # aws_instance.alpha will be updated in-place")

        await user.click(resourceButton(open, /beta/)!)
        expect(tofuLines()[0]).toBe("  # aws_instance.beta will be updated in-place")
        await user.click(tabOf(open, "2 to destroy"))
        await user.click(resourceButton(open, /beta/)!)
        expect(tofuLines()[0]).toBe("  # aws_instance.beta will be destroyed")
        await user.click(resourceButton(open, /alpha/)!)
        expect(tofuLines()[0]).toBe("  # aws_instance.alpha will be destroyed")
      })

      it("shows the update's attributes under the change tab, and none under the destroy tab", async () => {
        const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
        await openUnit(user, "live/app")
        const open = detail("live/app")

        await user.click(tabOf(open, "2 to change"))
        expect(hasLine(tofuLines(), /~ name = "old" -> "new"/)).toBe(true)
        await user.click(tabOf(open, "2 to destroy"))
        expect(hasLine(tofuLines(), /name = /)).toBe(false)
      })
    })

    describe("an action the plan counts but the unit lists none of", () => {
      // Past the 500 resources a unit lists, the most destructive first: here 3 destroys
      // listed, and 3 creates the plan has and the unit doesn't.
      const big = (add: number): PlanUnit => ({
        name: "live/big",
        planned: true,
        counts: { ...ZERO, destroy: 3, add },
        resources: ["a", "b", "c"].map((key) => ({
          address: `terraform_data.old_${key}`,
          action: "delete" as const,
          attributes: [],
        })),
        omittedResources: add,
        outputs: [],
      })

      it("has a tab for it after the ones that list, which says so", async () => {
        const unit = big(3)
        const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
        await openUnit(user, "live/big")
        const open = detail("live/big")

        expect(tabNames(open)).toEqual(["3 to destroy", "3 to create"])
        await user.click(tabOf(open, "3 to create"))
        expect(tabOf(open, "3 to create")).toHaveAttribute("aria-selected", "true")
        const panel = within(open).getByRole("tabpanel")
        expect(panel).toHaveTextContent("3 to create aren't listed. The log has the full plan.")
        // No list to pick from, and no resource of the destroy tab's.
        expect(within(open).queryByRole("navigation")).toBeNull()
        expect(open).not.toHaveTextContent(/terraform_data\.old/)
      })

      it("is the one a click on its segment in the unit's bar opens, not the destroy tab", async () => {
        const unit = big(3)
        const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
        expect(segmentsOf("live/big").map((s) => s.getAttribute("aria-label"))).toEqual([
          "3 to create in live/big",
          "3 to destroy in live/big",
        ])

        await user.click(segmentsOf("live/big")[0]!)
        const open = detail("live/big")
        expect(tabOf(open, "3 to create")).toHaveAttribute("aria-selected", "true")
        expect(tabOf(open, "3 to destroy")).toHaveAttribute("aria-selected", "false")
        expect(open).toHaveTextContent("3 to create aren't listed.")
      })

      it("says it in the singular of one", async () => {
        const unit = big(1)
        const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
        await user.click(segmentsOf("live/big")[0]!)
        expect(within(detail("live/big")).getByRole("tabpanel")).toHaveTextContent(
          "1 to create isn't listed. The log has the full plan.",
        )
      })

      it("goes back to the list when the destroy tab is picked after it", async () => {
        const unit = big(3)
        const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
        await user.click(segmentsOf("live/big")[0]!)
        const open = detail("live/big")
        await user.click(tabOf(open, "3 to destroy"))
        expect(within(open).getByRole("navigation")).toHaveTextContent("old_a")
        expect(within(open).getByRole("tabpanel")).not.toHaveTextContent(/3 to create/)
        expect(tofuLines()[0]).toBe("  # terraform_data.old_a will be destroyed")
      })

      it("happens to a unit past the real 500-resource cap, with its creates left to the log", async () => {
        const destroys = Array.from({ length: 500 }, (_, i) => ({
          address: `terraform_data.old[${i}]`,
          change: { actions: ["delete"], before: { input: i }, after: null },
        }))
        const creates = [0, 1, 2].map((i) => ({
          address: `terraform_data.new_${i}`,
          change: { actions: ["create"], before: null, after: { input: i } },
        }))
        const { user } = renderPlan(
          summarizePlanDir([
            {
              relativePath: "live/big/tfplan.json",
              content: {
                json: { format_version: "1.2", resource_changes: [...creates, ...destroys] },
              },
            },
          ])!,
        )
        const row = unitRow("live/big")
        expect(row).toHaveAccessibleName("live/big: Planned, 500 to destroy, 3 to create")

        await user.click(
          segmentsOf("live/big").find((s) => (s.ariaLabel ?? "").startsWith("3 to create"))!,
        )
        const open = detail("live/big")
        expect(tabNames(open)).toEqual(["500 to destroy", "3 to create"])
        expect(within(open).getByRole("tabpanel")).toHaveTextContent(
          "3 to create aren't listed. The log has the full plan.",
        )
      })
    })

    it("gives the code pane's header only the address and its copy button", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /managed_identity/)
      const copy = within(unit).getByRole("button", {
        name: "Copy address terraform_data.managed_identity",
      })
      const paneHeader = copy.parentElement!
      expect(paneHeader.children).toHaveLength(2)
      expect(paneHeader).toHaveTextContent(/^terraform_data\.managed_identity$/)
    })

    it("shows Show in logs' tooltip to the keyboard too, when Tab reaches it", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await user.click(tabOf(unit, "1 to destroy"))
      await user.tab()
      expect(within(unit).getByRole("button", { name: "Show in logs" })).toHaveFocus()
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Show in logs")
    })

    it("has Show in logs and Copy unit path as icon buttons beside the tabs, not in them", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      const logs = within(unit).getByRole("button", { name: "Show in logs" })
      const copy = within(unit).getByRole("button", {
        name: "Copy unit path subscriptions/staging",
      })
      const tablist = within(unit).getByRole("tablist")
      for (const button of [logs, copy]) {
        expect(button).toHaveTextContent(/^$/)
        expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
        expect(tablist).not.toContainElement(button)
        expect(
          tablist.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy()
      }
      // Together, in one row with the tabs.
      expect(logs.parentElement).toBe(copy.parentElement)
      expect(logs.parentElement!.parentElement).toBe(tablist.parentElement)
      expect(logs.parentElement).toHaveClass("shrink-0")
      expect(tablist).toHaveClass("overflow-x-auto", "min-w-0", "flex-1")
      expect(tablist.parentElement).not.toHaveClass("flex-wrap")

      await user.hover(logs)
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Show in logs")
    })

    it("opens a tab clicked again as it was: the same resource, the same marks", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await user.click(tabOf(unit, "2 to change"))
      await selectResource(user, unit, /role_definition/)
      await user.click(tabOf(unit, "2 to change"))
      expect(current(unit)).toEqual(["role_definitionterraform_data"])
      expect(tofuLines()[0]).toBe("  # terraform_data.role_definition will be updated in-place")
      const tab = tabOf(unit, "2 to change")
      expect(tab.querySelector("span[data-text]")).toHaveClass("font-semibold")
      expect(tab.querySelectorAll("span.absolute.inset-x-0.bottom-0")).toHaveLength(1)
    })

    it("keeps every tab as wide as its bold words, so opening one moves none", () => {
      renderPlan(rbac(), [])
      for (const tab of within(detail("platform/rbac")).getAllByRole("tab")) {
        const label = tab.querySelector("span[data-text]")!
        expect(label).toHaveAttribute("data-text", tab.textContent)
        // A hidden bold copy of the words, which the browser sizes the label by.
        expect(label).toHaveClass(
          "inline-flex",
          "flex-col",
          "after:invisible",
          "after:h-0",
          "after:font-semibold",
          "after:content-[attr(data-text)_/_'']",
        )
      }
    })

    it("draws a tab's focus ring inside it, where the scrolling row can't cut it off", () => {
      renderPlan(rbac(), [])
      for (const tab of within(detail("platform/rbac")).getAllByRole("tab")) {
        expect(tab).toHaveClass("focus-visible:outline-2", "focus-visible:-outline-offset-2")
      }
    })

    it("shows a failed unit's error above its tabs' panel", async () => {
      const { user } = renderPlan(
        withReport(
          [report("subscriptions/qa", "failed", { Reason: "run error", Cause: QA_CAUSE })],
          [{ relativePath: "subscriptions/qa/tfplan.json", content: { json: planOf("staging") } }],
        ),
      )
      const unit = await openUnit(user, "subscriptions/qa")
      const said = within(unit).getByText("The plan failed (run error). Terragrunt reported:")
      const cause = within(unit).getByText(/HTTP status 401/)
      expect(cause.tagName).toBe("PRE")
      expect(cause).toHaveTextContent(/exit status 1$/)
      const follows = (a: Node, b: Node) =>
        !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
      expect(follows(within(unit).getByRole("tablist"), said)).toBe(true)
      expect(follows(said, cause)).toBe(true)
      expect(follows(cause, within(unit).getByRole("tabpanel"))).toBe(true)
      // Once.
      expect(within(unit).getAllByText(/HTTP status 401/)).toHaveLength(1)
    })

    it("puts a failed unit's error before the note that its plan errored partway", async () => {
      const { user } = renderPlan(
        withReport(
          [report("live/half", "failed", { Reason: "run error", Cause: "Error: boom" })],
          [
            {
              relativePath: "live/half/tfplan.json",
              content: {
                json: {
                  format_version: "1.2",
                  errored: true,
                  resource_changes: [
                    {
                      address: "a.b",
                      change: { actions: ["update"], before: { n: 1 }, after: { n: 2 } },
                    },
                  ],
                },
              },
            },
          ],
        ),
      )
      const unit = await openUnit(user, "live/half")
      const failed = within(unit).getByText("The plan failed (run error). Terragrunt reported:")
      const partway = within(unit).getByText("The plan errored partway. This is what it got to.")
      expect(
        failed.compareDocumentPosition(partway) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    })

    describe("where the tabs are wider than the row", () => {
      // jsdom has no layout: each tab is laid out 100px wide, 10px apart, in a
      // tablist `width` wide, and the tablist keeps the scrollLeft it's given,
      // within its range. The open tab is kept 24px clear of a fading edge.
      const width = { current: 250 }
      const restore: (() => void)[] = []
      function stub(proto: object, name: string, descriptor: PropertyDescriptor) {
        const original = Object.getOwnPropertyDescriptor(proto, name)
        Object.defineProperty(proto, name, { configurable: true, ...descriptor })
        restore.push(() =>
          original
            ? Object.defineProperty(proto, name, original)
            : delete (proto as Record<string, unknown>)[name],
        )
      }
      const resized: (() => void)[] = []
      function layOut() {
        width.current = 250
        const scrolled = new WeakMap<Element, number>()
        const isTab = (el: Element) => el.getAttribute("role") === "tab"
        const isList = (el: Element) => el.getAttribute("role") === "tablist"
        stub(HTMLElement.prototype, "offsetLeft", {
          get(this: HTMLElement) {
            return isTab(this) ? [...this.parentElement!.children].indexOf(this) * 110 : 0
          },
        })
        stub(HTMLElement.prototype, "offsetWidth", {
          get(this: HTMLElement) {
            return isTab(this) ? 100 : 0
          },
        })
        stub(Element.prototype, "clientWidth", {
          get(this: Element) {
            return isList(this) ? width.current : 0
          },
        })
        stub(Element.prototype, "scrollWidth", {
          get(this: Element) {
            return isList(this) ? this.querySelectorAll('[role="tab"]').length * 110 - 10 : 0
          },
        })
        stub(Element.prototype, "scrollLeft", {
          get(this: Element) {
            return scrolled.get(this) ?? 0
          },
          // As a browser does: never past either end.
          set(this: Element, value: number) {
            const max = this.scrollWidth - this.clientWidth
            scrolled.set(this, Math.max(0, Math.min(value, max)))
          },
        })
        resized.length = 0
        vi.stubGlobal(
          "ResizeObserver",
          class {
            constructor(callback: () => void) {
              resized.push(callback)
            }
            observe() {}
            disconnect() {}
          },
        )
      }
      afterEach(() => {
        while (restore.length) restore.pop()!()
        vi.unstubAllGlobals()
      })
      const tablist = () => within(detail("platform/rbac")).getByRole("tablist")
      /** Which of the tablist's edges fade, for more tabs past them. */
      const fades = () => {
        const mask = tablist().style.maskImage
        return {
          start: mask.startsWith("linear-gradient(to right, transparent"),
          end: mask.endsWith("transparent)"),
          none: mask === "",
        }
      }

      it("scrolls the open tab into view as it opens, and fades the edges with more past them", async () => {
        layOut()
        // Four tabs, 430px, in 250px.
        const { user } = renderPlan(rbac(), [])
        const unit = detail("platform/rbac")
        expect(tablist().scrollLeft).toBe(0)
        expect(fades()).toEqual({ start: false, end: true, none: false })

        await user.click(tabOf(unit, "1 output"))
        // Its end, 430, 24px past the row's end: as far as the row goes.
        expect(tablist().scrollLeft).toBe(180)
        expect(fades()).toEqual({ start: true, end: false, none: false })

        await user.click(tabOf(unit, "1 to destroy"))
        expect(tablist().scrollLeft).toBe(0)

        await user.click(tabOf(unit, "24 to create"))
        // 220 to 320, and 24px clear of the end's fade: 344 - 250.
        expect(tablist().scrollLeft).toBe(94)
        expect(fades()).toEqual({ start: true, end: true, none: false })
        // 110, 24px clear of the start's fade: 86.
        await user.click(tabOf(unit, "1 to change"))
        expect(tablist().scrollLeft).toBe(86)
      })

      it("leaves the row where it is for a tab well inside it", async () => {
        layOut()
        width.current = 300
        const { user } = renderPlan(rbac(), [])
        const unit = detail("platform/rbac")
        await user.click(tabOf(unit, "24 to create"))
        // 344 - 300.
        expect(tablist().scrollLeft).toBe(44)
        // 110 to 210 sits inside 44 to 344, clear of both fades.
        await user.click(tabOf(unit, "1 to change"))
        expect(tablist().scrollLeft).toBe(44)
      })

      it("moves focus along the tabs without scrolling the page, keeping the tab it reaches in view", async () => {
        layOut()
        const { user } = renderPlan(rbac(), [])
        const unit = detail("platform/rbac")
        await user.click(tabOf(unit, "1 to destroy"))
        const focus = vi.spyOn(HTMLElement.prototype, "focus")
        await user.keyboard("{End}")
        expect(tabOf(unit, "1 output")).toHaveFocus()
        expect(focus).toHaveBeenCalledWith({ preventScroll: true })
        expect(tablist().scrollLeft).toBe(180)
        await user.keyboard("{ArrowLeft}")
        // 220, 24px clear of the start's fade.
        expect(tablist().scrollLeft).toBe(180)
        await user.keyboard("{ArrowLeft}")
        expect(tablist().scrollLeft).toBe(86)
        focus.mockRestore()
      })

      it("scrolls a tab the reader left past the edge into view when the unit opens again", async () => {
        layOut()
        const { user } = renderPlan(rbac(), [])
        await user.click(tabOf(detail("platform/rbac"), "1 output"))
        await user.click(unitRow("platform/rbac"))
        expect(queryDetail("platform/rbac")).toBeNull()
        await user.click(unitRow("platform/rbac"))
        // A new tablist, scrolled as it mounts.
        expect(tablist().scrollLeft).toBe(180)
        expect(fades()).toEqual({ start: true, end: false, none: false })
      })

      it("scrolls only the tab row, never the page", async () => {
        layOut()
        const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView")
        const { user } = renderPlan(rbac(), [])
        await user.click(tabOf(detail("platform/rbac"), "1 output"))
        await user.keyboard("{Home}{End}{ArrowLeft}")
        expect(scrollIntoView).not.toHaveBeenCalled()
        scrollIntoView.mockRestore()
      })

      it("fades its edges again as the reader scrolls it", () => {
        layOut()
        renderPlan(rbac(), [])
        tablist().scrollLeft = 100
        fireEvent.scroll(tablist())
        expect(fades()).toEqual({ start: true, end: true, none: false })
        tablist().scrollLeft = 180
        fireEvent.scroll(tablist())
        expect(fades()).toEqual({ start: true, end: false, none: false })
        tablist().scrollLeft = 0
        fireEvent.scroll(tablist())
        expect(fades()).toEqual({ start: false, end: true, none: false })
      })

      it("fades nothing once the row is wide enough for every tab, and fades again when it isn't", () => {
        layOut()
        renderPlan(rbac(), [])
        expect(resized.length).toBeGreaterThan(0)
        width.current = 500
        act(() => resized.forEach((callback) => callback()))
        expect(fades()).toEqual({ start: false, end: false, none: true })
        width.current = 250
        act(() => resized.forEach((callback) => callback()))
        expect(fades()).toEqual({ start: false, end: true, none: false })
      })
    })
  })

  describe("a resource in OpenTofu plan notation", () => {
    it("shows an update in place with ~, and each changed value as before -> after", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /role_definition/)
      const lines = tofuLines()
      expect(hasLine(lines, /# terraform_data\.role_definition will be updated in-place/)).toBe(
        true,
      )
      expect(hasLine(lines, /^~ resource "terraform_data" "role_definition" \{$/)).toBe(true)
      expect(hasLine(lines, /^\+ "Microsoft\.Authorization\/roleAssignments\/write",?$/)).toBe(true)
    })

    it("shows a replace that destroys first as -/+, as tofu does, and marks what forces it", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /managed_identity/)
      const lines = tofuLines()
      expect(hasLine(lines, /# terraform_data\.managed_identity must be replaced/)).toBe(true)
      // At the line's start, as tofu prints a replace's sign.
      expect(lines).toContain('-/+ resource "terraform_data" "managed_identity" {')
      expect(lines.join("\n")).not.toContain("±")
      expect(hasLine(lines, /triggers_replace.*# forces replacement$/)).toBe(true)
      expect(lines.filter((line) => line.includes("# forces replacement"))).toHaveLength(1)
      expect(hasLine(lines, /^~ location = "eastus" -> "westus2"$/)).toBe(true)
    })

    it("shows a create_before_destroy replace as +/-", async () => {
      const files: PlanDirFile[] = [
        {
          relativePath: "web/tfplan.json",
          content: {
            json: {
              format_version: "1.2",
              resource_changes: [
                {
                  address: "aws_instance.web",
                  change: {
                    actions: ["create", "delete"],
                    before: { ami: "ami-1", id: "i-1" },
                    after: { ami: "ami-2" },
                    after_unknown: { id: true },
                    replace_paths: [["ami"]],
                  },
                },
              ],
            },
          },
        },
      ]
      renderPlan(summarizePlanDir(files)!)
      const lines = tofuLines()
      expect(lines).toContain('+/- resource "aws_instance" "web" {')
      expect(hasLine(lines, /^~ ami = "ami-1" -> "ami-2" # forces replacement$/)).toBe(true)
    })

    it("shows a change past a long value's first 300 characters, cut around it", async () => {
      const policy = (effect: string) =>
        JSON.stringify({
          Version: "2012-10-17",
          Statement: Array.from({ length: 12 }, (_, i) => ({
            Sid: `S${i}`,
            Effect: i === 6 ? effect : "Allow",
            Action: ["s3:GetObject", "s3:PutObject"],
            Resource: `arn:aws:s3:::bucket-${i}/*`,
          })),
        })
      renderPlan(
        summarizePlanDir([
          {
            relativePath: "live/iam/tfplan.json",
            content: {
              json: {
                format_version: "1.2",
                resource_changes: [
                  {
                    address: "aws_iam_policy.read",
                    change: {
                      actions: ["update"],
                      before: { name: "read", policy: policy("Allow") },
                      after: { name: "read", policy: policy("Deny") },
                    },
                  },
                ],
              },
            },
          },
        ])!,
      )
      expect(unitRow("live/iam")).toHaveAccessibleName("live/iam: Planned, 1 to change")
      const lines = tofuLines()
      const change = lines.find((line) => line.includes("~ policy = "))!
      expect(change).toMatch(
        /= …\S*"Sid\\":\\"S6\\",\\"Effect\\":\\"Allow\S* -> …\S*"Effect\\":\\"Deny/,
      )
      expect(lines.map((line) => line.trim())).toContain(
        "# (values cut to the 300 characters around the first change)",
      )
    })

    it("shows a value only known after apply", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /managed_identity/)
      expect(
        hasLine(
          tofuLines(),
          /^~ id = "e275d528-422f-8900-f22a-cfa3ab5bf0a9" -> \(known after apply\)$/,
        ),
      ).toBe(true)
    })

    it("hides a sensitive value", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /federated_credential/)
      const lines = tofuLines()
      expect(hasLine(lines, /output = \(sensitive value\)/)).toBe(true)
      expect(lines.join("\n")).not.toContain("s3cr3t")
    })

    it("says why a resource is destroyed, and that a destroy lists no attributes", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /legacy_role_assignment/)
      const lines = tofuLines()
      expect(
        hasLine(lines, /# terraform_data\.legacy_role_assignment\[0\] will be destroyed/),
      ).toBe(true)
      expect(hasLine(lines, /# \(because index \[0\] is out of range for count\)/)).toBe(true)
      expect(hasLine(lines, /^- resource "terraform_data" "legacy_role_assignment" \{$/)).toBe(true)
      expect(hasLine(lines, /# \(attributes not shown for a destroy\)/)).toBe(true)
    })

    it("shows a value cut at 300 characters as it is, and says it was cut", async () => {
      const cut =
        `{"actions":["${"Microsoft.Storage/storageAccounts/read,".repeat(10)}`.slice(0, 300) + "…"
      const unit: PlanUnit = {
        name: "platform/rbac",
        planned: true,
        counts: { add: 0, change: 1, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
        resources: [
          {
            address: "terraform_data.role_definition",
            action: "update",
            attributes: [{ path: "output", before: cut, unknownAfter: true }],
          },
        ],
        outputs: [],
      }
      const { user } = renderPlan({ totals: unit.counts, units: [unit] }, [])
      await openUnit(user, "platform/rbac")
      const lines = tofuLines()
      expect(lines.join("\n")).toContain(cut)
      expect(hasLine(lines, /# \(value cut at 300 characters\)/)).toBe(true)
    })
  })

  describe("units an ignore block let through, and units whose only changes are outputs", () => {
    it("shows a unit whose error an ignore block let through as failed, naming the block", async () => {
      // As Terragrunt's run report has it: the unit succeeded, its reason is
      // "error ignored", and its cause is the ignore block's name.
      const { user } = renderPlan(
        withReport([
          report("subscriptions/qa", "succeeded", { Reason: "error ignored", Cause: "ignore_all" }),
        ]),
      )
      const row = unitRow("subscriptions/qa")
      expect(row).toHaveAccessibleName(
        "subscriptions/qa: Failed. Plan failed; error ignored by ignore_all",
      )
      expect(row.children[1]).toHaveTextContent("Failed")
      expect(row.children[1]!.querySelector("svg.lucide-circle-x")).not.toBeNull()
      const results = screen.getByRole("group", { name: "Units by result" })
      expect(within(results).getByRole("button", { name: /1 failed/ })).toBeInTheDocument()

      await user.click(row)
      expect(detail("subscriptions/qa")).toHaveTextContent(
        "The plan failed, and the ignore_all ignore block let the run go on past its error.",
      )
    })

    it("shows the plan an error-ignored unit wrote, saying why it's failed", async () => {
      const { user } = renderPlan(
        withReport(
          [
            report("subscriptions/qa", "succeeded", {
              Reason: "error ignored",
              Cause: "ignore_all",
            }),
          ],
          [{ relativePath: "subscriptions/qa/tfplan.json", content: { json: planOf("staging") } }],
        ),
      )
      const row = unitRow("subscriptions/qa")
      // It has counts, so its name gives them, not a note.
      expect(row).toHaveAccessibleName(
        "subscriptions/qa: Failed, 1 to destroy, 1 to replace, 2 to change",
      )
      await user.click(row)
      const unit = detail("subscriptions/qa")
      expect(unit).toHaveTextContent(
        "Its run failed, and the ignore_all ignore block let the run go on past the error. This is the plan it wrote.",
      )
      expect(within(unit).getByText("ignore_all")).toHaveClass("font-mono")
      // And its resources, as any planned unit's.
      await selectResource(user, unit, /managed_identity/)
      expect(tofuLines()[1]).toBe('-/+ resource "terraform_data" "managed_identity" {')
    })

    it("says an ignore block let a unit with a plan through when the report doesn't name one", async () => {
      const { user } = renderPlan(
        withReport(
          [report("subscriptions/qa", "succeeded", { Reason: "error ignored" })],
          [{ relativePath: "subscriptions/qa/tfplan.json", content: { json: planOf("dev") } }],
        ),
      )
      await user.click(unitRow("subscriptions/qa"))
      expect(detail("subscriptions/qa")).toHaveTextContent(
        "Its run failed, and an ignore block let the run go on past the error. This is the plan it wrote.",
      )
    })

    it("says nothing of an ignore block for a unit that planned on its own", async () => {
      const { user } = renderPlan(withReport([]))
      const unit = await openUnit(user, "subscriptions/dev")
      expect(unit).not.toHaveTextContent(/ignore block/)
    })

    it("says an ignore block let it through when the report doesn't name one", async () => {
      const { user } = renderPlan(
        withReport([report("subscriptions/qa", "succeeded", { Reason: "error ignored" })]),
      )
      const row = unitRow("subscriptions/qa")
      expect(row).toHaveAccessibleName("subscriptions/qa: Failed. Plan failed; error ignored")
      await user.click(row)
      expect(detail("subscriptions/qa")).toHaveTextContent(
        "The plan failed, and an ignore block let the run go on past its error.",
      )
    })

    it("doesn't fold a unit whose only changes are outputs with those that change nothing", () => {
      renderPlan(
        withReport(
          [report("live/outputs", "succeeded"), report("subscriptions/prod", "succeeded")],
          [
            {
              relativePath: "live/outputs/tfplan.json",
              content: {
                json: {
                  format_version: "1.2",
                  resource_changes: [],
                  output_changes: { endpoint: { actions: ["create"] } },
                },
              },
            },
            { relativePath: "subscriptions/prod/tfplan.json", content: { json: planOf("prod") } },
          ],
        ),
      )
      const row = unitRow("live/outputs")
      expect(row).toHaveAccessibleName("live/outputs: Planned. Only outputs change")
      expect(row).toHaveTextContent("Only outputs change")
      expect(row.children[1]!.querySelector("svg.lucide-circle-check")).not.toBeNull()
      // prod changes nothing and folds; the outputs-only unit doesn't.
      expect(screen.getByRole("button", { name: /1 unit has no changes/ })).toHaveTextContent(
        "subscriptions/prod",
      )
      const results = screen.getByRole("group", { name: "Units by result" })
      expect(within(results).getByRole("button", { name: /2 with changes/ })).toBeInTheDocument()
      expect(within(results).getByRole("button", { name: /1 with no changes/ })).toBeInTheDocument()
    })
  })

  describe("units whose plans aren't whole", () => {
    /** A plan file as `show -json` writes it. */
    const planJson = (resourceChanges: unknown[], extra: Record<string, unknown> = {}) => ({
      format_version: "1.2",
      resource_changes: resourceChanges,
      ...extra,
    })
    const updated = (address: string) => ({
      address,
      change: { actions: ["update"], before: { name: "a" }, after: { name: "b" } },
    })

    it("shows a plan file it couldn't read, or too big to read, as a failed unit that says why", async () => {
      // As readPlanDir hands them on (see planDir.test.ts).
      const { user } = renderPlan(
        summarizePlanDir([
          { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
          {
            relativePath: "live/broken/tfplan.json",
            content: { error: "The file isn't valid JSON." },
          },
          {
            relativePath: "live/huge/tfplan.json",
            content: { error: "The plan file is 65 MiB, over the 64 MiB Runbooks reads." },
          },
        ])!,
      )
      expect(unitRow("live/broken")).toHaveAccessibleName(
        "live/broken: Failed. The file isn't valid JSON.",
      )
      expect(unitRow("live/huge")).toHaveAccessibleName(
        "live/huge: Failed. The plan file is 65 MiB, over the 64 MiB Runbooks reads.",
      )
      const results = screen.getByRole("group", { name: "Units by result" })
      expect(within(results).getByRole("button", { name: /2 failed/ })).toBeInTheDocument()

      await user.click(unitRow("live/huge"))
      expect(detail("live/huge")).toHaveTextContent(
        "The plan file could not be read: The plan file is 65 MiB, over the 64 MiB Runbooks reads.",
      )
    })

    it("shows what a plan that errored partway got to, as a failure with its counts", async () => {
      const { user } = renderPlan(
        summarizePlanDir([
          { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
          {
            relativePath: "live/partial/tfplan.json",
            content: { json: planJson([updated("a.first")], { errored: true }) },
          },
        ])!,
      )
      const row = unitRow("live/partial")
      expect(row).toHaveAccessibleName("live/partial: Failed, 1 to change")
      expect(segmentsOf("live/partial").map((s) => s.getAttribute("aria-label"))).toEqual([
        "1 to change in live/partial",
      ])

      await user.click(row)
      const unit = detail("live/partial")
      expect(unit).toHaveTextContent("The plan errored partway. This is what it got to.")
      expect(
        within(within(unit).getByRole("navigation")).getByRole("button", { name: /first/ }),
      ).toBeInTheDocument()
    })

    it("says a plan that errored before any change got to none", async () => {
      const { user } = renderPlan(
        summarizePlanDir([
          { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
          {
            relativePath: "live/early/tfplan.json",
            content: { json: planJson([], { errored: true }) },
          },
        ])!,
      )
      const row = unitRow("live/early")
      // The row says what the detail does: there's nothing to open it for.
      expect(row).toHaveAccessibleName(
        "live/early: Failed. The plan errored before it got to any change.",
      )
      await user.click(row)
      const unit = detail("live/early")
      expect(unit).toHaveTextContent("The plan errored before it got to any change.")
      expect(within(unit).queryByRole("navigation")).toBeNull()
    })

    it("says how many changes past the first 500 it leaves to the log, and counts them all", async () => {
      const many = Array.from({ length: 503 }, (_, i) => ({
        address: `terraform_data.item[${i}]`,
        change: { actions: ["create"], before: null, after: { input: i } },
      }))
      const { user } = renderPlan(
        summarizePlanDir([
          { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
          { relativePath: "live/many/tfplan.json", content: { json: planJson(many) } },
        ])!,
      )
      const row = unitRow("live/many")
      expect(row).toHaveAccessibleName("live/many: Planned, 503 to create")
      await user.click(row)
      const list = within(detail("live/many")).getByRole("navigation")
      expect(list).toHaveTextContent(
        "3 more changes in this unit aren't listed. The log has the full plan.",
      )
      expect(within(list).getByRole("button", { name: /item\s*× 500/ })).toBeInTheDocument()
    })

    it("names a unit that planned on its retry", () => {
      renderPlan(
        summarizePlanDir([
          { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
          {
            relativePath: "subscriptions/staging/tfplan.json",
            content: { json: planOf("staging") },
          },
          {
            relativePath: "report.json",
            content: {
              json: [
                report("subscriptions/dev", "succeeded", { Reason: "retry succeeded" }),
                report("subscriptions/staging", "succeeded"),
              ],
            },
          },
        ])!,
      )
      expect(unitRow("subscriptions/dev")).toHaveAccessibleName(
        "subscriptions/dev: Planned on retry, 1 to destroy, 1 to change",
      )
      expect(unitRow("subscriptions/dev")).toHaveTextContent("Planned on retry")
      expect(unitRow("subscriptions/staging")).toHaveAccessibleName(
        /^subscriptions\/staging: Planned, /,
      )
    })
  })

  describe("moves, imports and forgets", () => {
    function plan(): PlanSummary {
      return summarizePlanDir([
        {
          relativePath: "live/app/tfplan.json",
          content: {
            json: {
              format_version: "1.2",
              resource_changes: [
                {
                  address: "aws_s3_bucket.logs",
                  previous_address: "aws_s3_bucket.log",
                  change: { actions: ["no-op"], before: { id: "b" }, after: { id: "b" } },
                },
                {
                  address: "aws_s3_bucket.assets",
                  previous_address: "aws_s3_bucket.static",
                  change: {
                    actions: ["update"],
                    before: { id: "s", acl: "private" },
                    after: { id: "s", acl: "public-read" },
                  },
                },
                {
                  address: "aws_iam_role.ci",
                  change: {
                    actions: ["no-op"],
                    importing: { id: "ci" },
                    before: { name: "ci" },
                    after: { name: "ci" },
                  },
                },
                {
                  address: "aws_iam_role.deploy",
                  change: {
                    actions: ["update"],
                    importing: { id: "deploy" },
                    before: { name: "deploy", path: "/" },
                    after: { name: "deploy", path: "/ci/" },
                  },
                },
                {
                  address: "aws_instance.legacy",
                  change: { actions: ["forget"], before: { id: "i-1" }, after: null },
                },
              ],
            },
          },
        },
      ])!
    }

    it("counts a moved or imported resource that also changes under both", () => {
      renderPlan(plan())
      // As tofu's Plan: line counts an import that also changes in both.
      expect(totalsBar()).toHaveAccessibleName("1 to forget, 2 to change, 2 to import, 2 to move")
    })

    it("says where a moved resource moved from", async () => {
      const { user } = renderPlan(plan())
      const unit = detail("live/app")
      await selectResource(user, unit, /^logs/)
      expect(tofuLines()[0]).toBe("  # aws_s3_bucket.log has moved to aws_s3_bucket.logs")

      await selectResource(user, unit, /^assets/)
      const lines = tofuLines()
      expect(lines[0]).toBe("  # aws_s3_bucket.assets will be updated in-place")
      expect(lines[1]).toBe("  # (moved from aws_s3_bucket.static)")
    })

    it("says a resource is imported, alone or with a change", async () => {
      const { user } = renderPlan(plan())
      const unit = detail("live/app")
      await selectResource(user, unit, /^ci/)
      expect(tofuLines()[0]).toBe("  # aws_iam_role.ci will be imported")

      await selectResource(user, unit, /^deploy/)
      const lines = tofuLines()
      expect(lines[0]).toBe("  # aws_iam_role.deploy will be updated in-place")
      expect(lines[1]).toBe("  # (imported)")
    })

    it("writes a forget with tofu's . sign", async () => {
      const { user } = renderPlan(plan())
      const unit = detail("live/app")
      await selectResource(user, unit, /^legacy/)
      const lines = tofuLines()
      expect(lines[0]).toBe(
        "  # aws_instance.legacy will be removed from the OpenTofu state but will not be destroyed",
      )
      expect(lines[1]).toBe('  . resource "aws_instance" "legacy" {')
    })

    /** The list of a tab of live/app, by each button's text, in the summary's order: sorted here. */
    async function listOf(user: ReturnType<typeof userEvent.setup>, tab: string) {
      const unit = detail("live/app")
      await user.click(tabOf(unit, tab))
      return within(within(unit).getByRole("navigation"))
        .getAllByRole("button")
        .map((b) => b.textContent ?? "")
        .sort((a, b) => a.localeCompare(b))
    }

    it("lists a resource imported or moved as well as changed under both tabs, saying what else happens", async () => {
      const { user } = renderPlan(plan())
      expect(tabNames(detail("live/app"))).toEqual([
        "1 to forget",
        "2 to change",
        "2 to import",
        "2 to move",
      ])
      expect(await listOf(user, "2 to change")).toEqual([
        "assetsaws_s3_bucket · also moved",
        "deployaws_iam_role · also imported",
      ])
      expect(await listOf(user, "2 to import")).toEqual([
        "ciaws_iam_role",
        "deployaws_iam_role · also updated",
      ])
      expect(await listOf(user, "2 to move")).toEqual([
        "assetsaws_s3_bucket · also updated",
        "logsaws_s3_bucket",
      ])
      expect(await listOf(user, "1 to forget")).toEqual(["legacyaws_instance"])
    })

    it("lists as many resources under each tab as the tab counts", async () => {
      const { user } = renderPlan(plan())
      for (const tab of tabNames(detail("live/app"))) {
        expect((await listOf(user, tab!)).length).toBe(Number(tab!.split(" ")[0]))
      }
    })

    it("opens the same list from the bar's segment as from the tab", async () => {
      const { user } = renderPlan(plan())
      await user.click(screen.getByRole("button", { name: "2 to change in live/app" }))
      const unit = detail("live/app")
      expect(within(unit).getByRole("tab", { name: "2 to change" })).toHaveAttribute(
        "aria-selected",
        "true",
      )
      expect(
        within(within(unit).getByRole("navigation"))
          .getAllByRole("button")
          .map((b) => b.textContent ?? "")
          .sort((a, b) => a.localeCompare(b)),
      ).toEqual(["assetsaws_s3_bucket · also moved", "deployaws_iam_role · also imported"])
    })

    it("opens each rare action's tab from its segment, at its first resource", async () => {
      const { user } = renderPlan(plan())
      for (const name of ["2 to move", "2 to import", "1 to forget"]) {
        await user.click(screen.getByRole("button", { name: `${name} in live/app` }))
        const unit = detail("live/app")
        expect(within(unit).getByRole("tab", { name })).toHaveAttribute("aria-selected", "true")
        const items = within(within(unit).getByRole("navigation")).getAllByRole("button")
        expect(items[0], name).toHaveAttribute("aria-current", "true")
      }
    })

    it("names both other actions of a resource imported, moved and changed, and notes a run's members after their keys", async () => {
      const both = (key: string) => ({
        address: `aws_iam_role.team["${key}"]`,
        previous_address: `aws_iam_role.old["${key}"]`,
        change: {
          actions: ["update"],
          importing: { id: key },
          before: { name: key, path: "/" },
          after: { name: key, path: "/ci/" },
        },
      })
      const { user } = renderPlan(
        summarizePlanDir([
          {
            relativePath: "live/team/tfplan.json",
            content: {
              json: {
                format_version: "1.2",
                resource_changes: [
                  {
                    address: "aws_iam_role.lead",
                    previous_address: "aws_iam_role.boss",
                    change: {
                      actions: ["update"],
                      importing: { id: "lead" },
                      before: { name: "lead", path: "/" },
                      after: { name: "lead", path: "/ci/" },
                    },
                  },
                  ...["a", "b", "c"].map(both),
                ],
              },
            },
          },
        ])!,
        [],
      )
      const unit = detail("live/team")
      const listed = async (tab: string) => {
        await user.click(within(unit).getByRole("tab", { name: tab }))
        return within(within(unit).getByRole("navigation"))
          .getAllByRole("button")
          .map((b) => b.textContent)
      }
      expect(await listed("4 to change")).toEqual([
        "leadaws_iam_role · also imported and moved",
        "team × 3aws_iam_role",
      ])
      // Its members, once it's open: the note after each key.
      await user.click(within(unit).getByRole("button", { name: /team\s*× 3/ }))
      expect(
        within(within(unit).getByRole("navigation"))
          .getAllByRole("button")
          .map((b) => b.textContent)
          .slice(2),
      ).toEqual([
        'team["a"] · also imported and moved',
        'team["b"] · also imported and moved',
        'team["c"] · also imported and moved',
      ])
      expect((await listed("4 to import"))[0]).toBe("leadaws_iam_role · also updated and moved")
      expect((await listed("4 to move"))[0]).toBe("leadaws_iam_role · also updated and imported")
      for (const note of within(unit).getAllByText(/^· also /)) {
        expect(note).toHaveClass("font-sans", "text-panel-muted-foreground")
      }
    })
  })

  describe("on the panel's surface", () => {
    it("writes the header's unit count in the panel's gray", () => {
      renderPlan()
      const count = within(header()).getByText("7 units")
      expect(count).toHaveClass("text-panel-muted-foreground")
    })

    it("gives the detail's copy buttons a hover that shows on the panel, not the title bar's", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/dev")
      for (const name of [/^Copy unit path /, /^Copy address /]) {
        const button = within(unit).getByRole("button", { name })
        expect(button).toHaveClass("hover:bg-panel-selected")
        expect(button).not.toHaveClass("hover:bg-accent")
      }
    })

    it("lets a long resource list scroll on its own beside the pane", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/dev")
      expect(within(unit).getByRole("navigation")).toHaveClass(
        "@2xl:max-h-[28rem]",
        "@2xl:overflow-y-auto",
      )
    })
  })

  describe("picking a resource", () => {
    /** Lay out a unit's list and pane as the browser would, for jsdom, which has no layout. */
    function layOut(unit: HTMLElement, { paneUnderList }: { paneUnderList: boolean }) {
      const list = within(unit).getByRole("navigation")
      const pane = within(unit).getByRole("group", {
        name: "Change in OpenTofu plan notation",
      }).parentElement!
      const box = (el: HTMLElement, top: number, height: number) => {
        Object.defineProperty(el, "offsetTop", { configurable: true, get: () => top })
        Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => height })
      }
      box(list, 40, 300)
      box(pane, paneUnderList ? 340 : 40, 400)
      const scrollIntoView = vi.fn()
      pane.scrollIntoView = scrollIntoView
      return { pane, scrollIntoView }
    }

    it("brings the pane into view where it's under the list", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      const { pane, scrollIntoView } = layOut(unit, { paneUnderList: true })
      expect(pane).toHaveClass("scroll-mt-14")
      await selectResource(user, unit, /role_definition/)
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" })
    })

    it("leaves the page where it is when the pane is beside the list", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      const { scrollIntoView } = layOut(unit, { paneUnderList: false })
      await selectResource(user, unit, /role_definition/)
      expect(scrollIntoView).not.toHaveBeenCalled()
    })
  })

  describe("long names", () => {
    const LONG_ADDRESS =
      'module.network.aws_subnet.private_subnet_for_availability_zone["us-east-1a"]'
    const LONG_OUTPUT = "private_subnet_ids_for_each_availability_zone"
    function longNames(): PlanSummary {
      return summarizePlanDir([
        {
          relativePath: "live/network/tfplan.json",
          content: {
            json: {
              format_version: "1.2",
              resource_changes: [
                {
                  address: LONG_ADDRESS,
                  module_address: "module.network",
                  change: {
                    actions: ["update"],
                    before: { cidr_block: "10.0.1.0/24" },
                    after: { cidr_block: "10.0.2.0/24" },
                  },
                },
              ],
              output_changes: { [LONG_OUTPUT]: { actions: ["update"] } },
            },
          },
        },
      ])!
    }

    it("lets a long resource name wrap at its separators in the list and the pane", async () => {
      const { user } = renderPlan(longNames())
      const unit = detail("live/network")
      const item = within(within(unit).getByRole("navigation")).getByRole("button", {
        name: /private_subnet_for_availability_zone/,
      })
      expect(item.querySelectorAll("wbr").length).toBeGreaterThan(0)
      // The name reads the same with its breaks.
      expect(item).toHaveTextContent(/private_subnet_for_availability_zone\["us-east-1a"\]/)

      const copy = within(unit).getByRole("button", { name: `Copy address ${LONG_ADDRESS}` })
      const heading = copy.previousElementSibling!
      expect(heading.querySelectorAll("wbr").length).toBeGreaterThan(1)
      expect(heading.textContent).toBe(LONG_ADDRESS)
      await user.click(copy)
      expect(await navigator.clipboard.readText()).toBe(LONG_ADDRESS)
    })

    it("lets a long output name wrap at its separators", async () => {
      const { user } = renderPlan(longNames())
      const unit = detail("live/network")
      await user.click(tabOf(unit, "1 output"))
      const name = within(unit).getByText(
        (_, el) =>
          el?.textContent === LONG_OUTPUT &&
          el.tagName === "SPAN" &&
          el.querySelector("wbr") !== null,
      )
      expect(name.querySelectorAll("wbr").length).toBeGreaterThan(0)
    })

    it("always lets the pane's address break between its type and its name", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/dev")
      const copy = within(unit).getByRole("button", { name: /^Copy address / })
      const heading = copy.previousElementSibling!
      // terraform_data. and role_definition are short: one break, between them.
      expect(heading.querySelectorAll("wbr")).toHaveLength(1)
      expect(heading.textContent).toMatch(/^terraform_data\./)
    })
  })

  describe("copying", () => {
    it("copies the selected resource's address", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /managed_identity/)
      await user.click(
        within(unit).getByRole("button", { name: "Copy address terraform_data.managed_identity" }),
      )
      expect(await navigator.clipboard.readText()).toBe("terraform_data.managed_identity")
    })

    it("copies the unit's path", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await user.click(
        within(unit).getByRole("button", { name: "Copy unit path subscriptions/staging" }),
      )
      expect(await navigator.clipboard.readText()).toBe("subscriptions/staging")
    })
  })

  describe("Show in logs", () => {
    it("shows the unit's lines in the logs when they are tagged with it", async () => {
      const { user, onShowInLogs } = renderPlan()
      const unit = await openUnit(user, "subscriptions/dev")
      await user.click(within(unit).getByRole("button", { name: "Show in logs" }))
      expect(onShowInLogs).toHaveBeenCalledWith("subscriptions/dev")
    })

    it("isn't offered for a unit no log line is tagged with", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/sandbox")
      expect(within(unit).queryByRole("button", { name: /Show in logs/ })).toBeNull()
    })

    it("isn't offered for a single plan, whose log lines carry no unit tag", async () => {
      const vpc: PlanUnit = {
        name: "vpc",
        planned: true,
        counts: { add: 1, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
        resources: [{ address: "aws_vpc.main", action: "create", attributes: [] }],
        outputs: [],
      }
      const logs = ["aws_vpc.main: Creating...", "Plan: 1 to add, 0 to change, 0 to destroy."].map(
        (line) => ({ line, timestamp: "2026-01-01T00:00:00.000Z" }),
      )
      const { user } = renderPlan({ totals: vpc.counts, units: [vpc] }, logs)
      const unit = await openUnit(user, "vpc")
      expect(within(unit).queryByRole("button", { name: /Show in logs/ })).toBeNull()
    })

    it("doesn't take a nested unit's lines for its parent's", async () => {
      const unit = (name: string): PlanUnit => ({
        name,
        planned: true,
        counts: { add: 1, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
        resources: [{ address: "a.b", action: "create", attributes: [] }],
        outputs: [],
      })
      const plan = { totals: { ...unit("x").counts, add: 2 }, units: [unit("app"), unit("app/db")] }
      const logs = [
        { line: "STDOUT [app/db] tofu: Plan: 1 to add", timestamp: "2026-01-01T00:00:00.000Z" },
      ]
      const { user } = renderPlan(plan, logs)
      const app = await openUnit(user, "app")
      expect(within(app).queryByRole("button", { name: /Show in logs/ })).toBeNull()
      const db = await openUnit(user, "app/db")
      expect(within(db).getByRole("button", { name: "Show in logs" })).toBeInTheDocument()
    })

    it("finds a unit's tag in a line Terragrunt colored", async () => {
      const colored = [
        {
          line: "\u001b[32m13:01:39.222 STDOUT [subscriptions/dev]\u001b[0m tofu: Plan: 0 to add",
          timestamp: "2026-01-01T00:00:00.000Z",
        },
      ]
      const { user } = renderPlan(stack(), colored)
      const unit = await openUnit(user, "subscriptions/dev")
      expect(within(unit).getByRole("button", { name: "Show in logs" })).toBeInTheDocument()
    })

    it("isn't offered when the block has no logs to show it in", async () => {
      const { user } = renderPlan(stack(), LOGS, { showInLogs: false })
      const unit = await openUnit(user, "subscriptions/dev")
      expect(within(unit).queryByRole("button", { name: /Show in logs/ })).toBeNull()
    })

    it("looks for the unit's tag as text, not a pattern", async () => {
      // "[subscriptions/dev]" as a pattern is a character class, which a line
      // tagged with another unit would match.
      const { user } = renderPlan(stack(), [LOGS[2]!])
      const unit = await openUnit(user, "subscriptions/dev")
      expect(within(unit).queryByRole("button", { name: /Show in logs/ })).toBeNull()
    })
  })
})

// A plan restored from a run in an earlier session says so in its header, which
// stays when the panel is folded. Whether a plan is restored is the hook's to
// say (useScriptExecution); the panel only shows what it is told.
describe("ViewPlan from an earlier run", () => {
  const BADGE = "From an earlier run — run again to refresh"

  function renderRestored(fromEarlierRun?: boolean, plan: PlanSummary | null = stack()) {
    const user = userEvent.setup()
    const view = render(
      <ViewPlan
        plan={plan}
        logs={LOGS}
        {...(fromEarlierRun === undefined ? {} : { fromEarlierRun })}
      />,
    )
    return { ...view, user }
  }

  it("shows no badge unless it is told the plan is from an earlier run", () => {
    const omitted = renderRestored()
    expect(screen.queryByTestId("plan-earlier-run")).toBeNull()
    omitted.unmount()

    renderRestored(false)
    expect(screen.queryByTestId("plan-earlier-run")).toBeNull()
    expect(header()).not.toHaveTextContent(/earlier run/i)
  })

  it("puts the badge in the header, after the unit count", () => {
    renderRestored(true)

    const badge = screen.getByTestId("plan-earlier-run")
    expect(badge).toHaveTextContent(BADGE)
    expect(header()).toContainElement(badge)
    expect(header()).toHaveTextContent(new RegExp(`7 units\\s*${BADGE}$`))
    // On one line, whatever width the header has.
    expect(badge).toHaveClass("whitespace-nowrap")
  })

  it("has the header's accessible name end with what the badge says, for a screen reader", () => {
    renderRestored(true)

    expect(header()).toHaveAccessibleName(new RegExp(`7 units\\s*${BADGE}$`))
    // Unchanged otherwise: still names the panel and its totals first.
    expect(header()).toHaveAccessibleName(/^View Plan\s*2 to destroy, 1 to replace, 3 to change/)
  })

  it("keeps the badge when the panel is folded, with the units gone, and when it opens again", async () => {
    const { user } = renderRestored(true)
    expect(queryUnitRow("subscriptions/dev")).not.toBeNull()

    await user.click(header())
    expect(header()).toHaveAttribute("aria-expanded", "false")
    expect(queryUnitRow("subscriptions/dev")).toBeNull()
    expect(screen.getByTestId("plan-earlier-run")).toHaveTextContent(BADGE)

    await user.click(header())
    expect(queryUnitRow("subscriptions/dev")).not.toBeNull()
    expect(screen.getAllByTestId("plan-earlier-run")).toHaveLength(1)
  })

  it("keeps the badge while a unit is open, and as its tabs are picked", async () => {
    const { user } = renderRestored(true)
    const unit = await openUnit(user, "subscriptions/staging")

    await user.click(tabOf(unit, "1 output"))
    expect(screen.getByTestId("plan-earlier-run")).toHaveTextContent(BADGE)
  })

  it("puts no control inside the header's button for the badge", () => {
    renderRestored(true)

    expect(nestedInteractive(screen.getByTestId("view-plan"))).toEqual([])
    expect(
      screen.getByTestId("plan-earlier-run").querySelectorAll("button, a[href], [tabindex]"),
    ).toHaveLength(0)
  })

  it("follows the flag as the plan is replaced by a run, and back", () => {
    const { rerender } = renderRestored(true)
    expect(screen.getByTestId("plan-earlier-run")).toBeInTheDocument()

    rerender(<ViewPlan plan={stack()} fromEarlierRun={false} logs={LOGS} />)
    expect(screen.queryByTestId("plan-earlier-run")).toBeNull()

    rerender(<ViewPlan plan={stack()} fromEarlierRun logs={LOGS} />)
    expect(screen.getByTestId("plan-earlier-run")).toBeInTheDocument()
  })

  it("shows nothing at all without a plan, even when told it is from an earlier run", () => {
    const { container } = renderRestored(true, null)

    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByTestId("plan-earlier-run")).toBeNull()
  })

  it("doesn't use the outputs' badge ids, which main's block and its outputs have", () => {
    renderRestored(true)

    expect(screen.queryByTestId("outputs-earlier-run")).toBeNull()
    expect(screen.queryByTestId("deploy-earlier-run")).toBeNull()
    expect(screen.getAllByTestId(/earlier-run$/).map((el) => el.dataset.testid)).toEqual([
      "plan-earlier-run",
    ])
  })
})
