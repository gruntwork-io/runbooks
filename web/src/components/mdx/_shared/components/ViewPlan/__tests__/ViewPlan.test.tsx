import { describe, it, expect, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent, render, screen, within } from "@testing-library/react"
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

  it("sums up the stack in its header, most destructive first and without zeros", () => {
    renderPlan()
    const header = screen.getByRole("button", { name: /View Plan/ })
    const text = header.textContent ?? ""
    expect(text).toMatch(/2 to destroy/)
    expect(text).toMatch(/1 to replace/)
    expect(text).toMatch(/3 to change/)
    expect(text).not.toMatch(/to create/)
    expect(text.indexOf("to destroy")).toBeLessThan(text.indexOf("to replace"))
    expect(text.indexOf("to replace")).toBeLessThan(text.indexOf("to change"))
    expect(text).toMatch(/7 units/)
  })

  it("explains in the replace count's tooltip that OpenTofu's log counts a replace as an add and a destroy", () => {
    renderPlan()
    const replace = within(screen.getByRole("button", { name: /View Plan/ })).getByText(
      /1 to replace/,
    )
    const titled = replace.closest("[title]")
    expect(titled?.getAttribute("title")).toMatch(/add/)
    expect(titled?.getAttribute("title")).toMatch(/destroy/)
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

    it("shows each unit's counts in its Create, Update, Replace and Destroy columns, leaving zeros blank", () => {
      renderPlan()
      const row = unitRow("subscriptions/staging")
      const cells = [...row.children].slice(-4).map((cell) => cell.textContent)
      // Create is blank; Update 2, Replace 1, Destroy 1.
      expect(cells).toEqual(["", "2", "1", "1"])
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
  })

  describe("the bars", () => {
    /** A unit's bar: the cell after its result, holding a segment per column with a count. */
    const bar = (name: string) => unitRow(name).children[2] as HTMLElement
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
      // Three segments at 3px with 1px gaps: 11px at least.
      expect(bar("live/big").style.width).toBe("max(11px, 100%)")
      // 1/42 of the scale; jsdom keeps five decimals of the percentage.
      expect(bar("live/small").style.width).toMatch(/^max\(3px, 2\.38\d*%\)$/)
    })

    it("splits its length among its segments by count, each at least 3px", () => {
      renderPlan(plan())
      const segments = [...bar("live/big").children] as HTMLElement[]
      expect(segments.map((s) => s.style.flex)).toEqual(["40 1 0px", "1 1 0px", "1 1 0px"])
      for (const segment of segments) {
        expect(segment).toHaveClass("min-w-[3px]")
        expect(segment).not.toHaveClass("shrink-0")
      }
      // The bar doesn't clip a segment that runs past it: none does.
      expect(bar("live/big")).not.toHaveClass("overflow-hidden")
    })

    it("has a segment only for the columns with a count, in the columns' order", () => {
      renderPlan(plan())
      const segments = [...bar("live/big").children] as HTMLElement[]
      expect(segments).toHaveLength(3)
      // Create is an outline, update solid amber, destroy solid red.
      expect(segments[0]!.className).toMatch(/shadow-\[inset/)
      expect(segments[1]).toHaveClass("bg-warning")
      expect(segments[2]).toHaveClass("bg-destructive")
    })
  })

  describe("the bars' legend", () => {
    /** The legend: the hidden key with a swatch per column. */
    const legend = (container: HTMLElement) =>
      [...container.querySelectorAll<HTMLElement>('[aria-hidden="true"]')].find((el) =>
        el.querySelector("i"),
      ) ?? null

    it("keys the bars above the units, beside the result chips, at the right", () => {
      const { container } = renderPlan()
      const key = legend(container)!
      expect(key).not.toBeNull()
      expect([...key.children].map((item) => item.textContent)).toEqual([
        "Create",
        "Update",
        "Replace",
        "Destroy",
      ])
      const units = screen.getByRole("region", { name: "Units" })
      expect(key.compareDocumentPosition(units) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const chips = screen.getByRole("group", { name: "Units by result" })
      expect(key.parentElement).toBe(chips.parentElement)
      expect(key).toHaveClass("ml-auto")
      // Only where the bars show: a wide block.
      expect(key).toHaveClass("hidden", "@2xl:flex")
    })

    it("has no legend when no unit has a bar", () => {
      const files: PlanDirFile[] = [
        { relativePath: "subscriptions/prod/tfplan.json", content: { json: planOf("prod") } },
        {
          relativePath: "report.json",
          content: {
            json: [
              report("subscriptions/prod", "succeeded"),
              report("subscriptions/qa", "failed", { Reason: "run error", Cause: QA_CAUSE }),
              report("subscriptions/sandbox", "excluded", { Reason: "exclude block" }),
            ],
          },
        },
      ]
      const { container } = renderPlan(summarizePlanDir(files)!)
      expect(legend(container)).toBeNull()
      expect(screen.getByRole("group", { name: "Units by result" })).toBeInTheDocument()
    })

    it("shows a one-unit plan's legend where the bars show, without result chips", () => {
      const files: PlanDirFile[] = [
        { relativePath: "subscriptions/dev/tfplan.json", content: { json: planOf("dev") } },
      ]
      const { container } = renderPlan(summarizePlanDir(files)!)
      const key = legend(container)!
      expect(key).not.toBeNull()
      expect(screen.queryByRole("group", { name: "Units by result" })).toBeNull()
      expect(key.parentElement).toHaveClass("hidden", "@2xl:flex")
    })

    it("shows nothing in that row for a one-unit plan with no bars", () => {
      const files: PlanDirFile[] = [
        { relativePath: "subscriptions/prod/tfplan.json", content: { json: planOf("prod") } },
      ]
      const { container } = renderPlan(summarizePlanDir(files)!)
      expect(legend(container)).toBeNull()
      expect(screen.queryByRole("group", { name: "Units by result" })).toBeNull()
      const units = screen.getByRole("region", { name: "Units" })
      const row = units.previousElementSibling as HTMLElement
      expect(row).toHaveClass("hidden")
      expect(row).not.toHaveClass("@2xl:flex")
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
        if (selected) {
          expect(tab).toHaveClass("font-semibold")
          expect(tab.className).toMatch(
            /shadow-\[inset_0_-2px_0_var\(--color-panel-destructive\)\]/,
          )
        } else {
          expect(tab).not.toHaveClass("font-semibold")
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
          /…and 3 more\. The log has the full plan\.$/,
        )
      }
      await user.click(tabOf(detailOf, "1 output"))
      expect(within(detailOf).getByRole("tabpanel")).not.toHaveTextContent(/more/)
    })

    it("gives the code pane's header only the address and its copy button", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /managed_identity/)
      const copy = within(unit).getByRole("button", {
        name: "Copy address terraform_data.managed_identity",
      })
      const header = copy.parentElement!
      expect(header.children).toHaveLength(2)
      expect(header).toHaveTextContent(/^terraform_data\.managed_identity$/)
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
      const cells = [...row.children].slice(-4).map((cell) => cell.textContent)
      expect(cells).toEqual(["", "1", "", ""])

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
      expect(list).toHaveTextContent("…and 3 more. The log has the full plan.")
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
      expect(screen.getByRole("button", { name: /View Plan/ })).toHaveTextContent(
        /1 to forget.*2 to change.*2 to import.*2 to move/,
      )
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
  })

  describe("on the panel's surface", () => {
    it("writes the header's unit count in the panel's gray", () => {
      renderPlan()
      const count = within(screen.getByRole("button", { name: /View Plan/ })).getByText("· 7 units")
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
