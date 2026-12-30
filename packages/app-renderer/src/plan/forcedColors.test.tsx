import { afterAll, afterEach, describe, expect, it } from "bun:test"
import type {
  PlanAction,
  PlanCounts,
  PlanResourceChange,
  PlanSummary,
  PlanUnit,
} from "@runbooks/core/protocol"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { ViewPlan } = await import("./viewPlan.tsx")
afterEach(cleanup)

// jsdom can't emulate forced-color-adjust: these read the class every mark carries.

const KEEP_COLORS = "[forced-color-adjust:none]"

const ZERO: PlanCounts = {
  add: 0,
  change: 0,
  destroy: 0,
  replace: 0,
  import: 0,
  forget: 0,
  move: 0,
}
const resource = (action: PlanResourceChange["action"], n: number): PlanResourceChange => ({
  address: `terraform_data.${action}_${n}`,
  action,
  attributes: [],
})

async function renderWithoutCreates() {
  const counts: PlanCounts = { ...ZERO, change: 1, replace: 1, destroy: 1 }
  const unit: PlanUnit = {
    name: "live/app",
    planned: true,
    outcome: "planned",
    counts,
    resources: [resource("update", 0), resource("replace", 0), resource("delete", 0)],
    outputs: [],
  }
  const plan: PlanSummary = { totals: counts, units: [unit] }
  render(<ViewPlan plan={{ summary: plan }} logHas={() => false} onShowInLogs={() => {}} />)
  return { user: userEvent.setup() }
}

const BAR_ACTIONS: Record<Exclude<PlanAction, "read">, true> = {
  create: true,
  update: true,
  delete: true,
  replace: true,
  import: true,
  forget: true,
  move: true,
}
const BAR_KINDS = Object.keys(BAR_ACTIONS) as ReadonlyArray<keyof typeof BAR_ACTIONS>

const marksOf = (root: Element) => Array.from(root.querySelectorAll("span[aria-hidden]"))
const keepsColors = (el: Element) => el.classList.contains(KEEP_COLORS)

describe("the action marks in a forced-colors theme", () => {
  it("keeps the colors of the header bar's fills and of its lines for an action the plan has none of", async () => {
    await renderWithoutCreates()
    const header = screen.getAllByRole("img")[0]!
    const marks = marksOf(header)
    const lines = marks.filter((el) => el.classList.contains("h-0.5"))
    const fills = marks.filter((el) => !el.classList.contains("h-0.5"))
    expect(fills).toHaveLength(3)
    expect(lines).toHaveLength(1)
    for (const mark of marks) expect(keepsColors(mark), mark.className).toBe(true)
  })

  it("keeps the colors of every segment in a unit's bar", async () => {
    await renderWithoutCreates()
    const bar = screen.getByRole("toolbar", { name: "Changes in live/app" })
    const marks = marksOf(bar)
    expect(marks).toHaveLength(3)
    for (const mark of marks) expect(keepsColors(mark), mark.className).toBe(true)
  })

  it("keeps the colors of a segment of every kind a bar can hold", async () => {
    const counts: PlanCounts = {
      add: 1,
      change: 1,
      destroy: 1,
      replace: 1,
      import: 1,
      forget: 1,
      move: 1,
    }
    const unit: PlanUnit = {
      name: "live/all",
      planned: true,
      outcome: "planned",
      counts,
      resources: BAR_KINDS.map((action) => resource(action, 0)),
      outputs: [],
    }
    render(
      <ViewPlan
        plan={{ summary: { totals: counts, units: [unit] } }}
        logHas={() => false}
        onShowInLogs={() => {}}
      />,
    )
    const bar = screen.getByRole("toolbar", { name: "Changes in live/all" })
    const segments = within(bar).getAllByRole("button")
    expect(segments).toHaveLength(BAR_KINDS.length)
    for (const segment of segments) {
      const marks = marksOf(segment)
      expect(marks, segment.ariaLabel ?? "").toHaveLength(1)
      expect(keepsColors(marks[0]!), `${segment.ariaLabel}: ${marks[0]!.className}`).toBe(true)
    }
  })

  it("keeps the color of the open tab's underline, whichever tab is open", async () => {
    const { user } = await renderWithoutCreates()
    const tabs = within(screen.getByRole("region", { name: "live/app" })).getAllByRole("tab")
    expect(tabs).toHaveLength(3)
    for (const tab of tabs) {
      await user.click(tab)
      expect(tab.getAttribute("aria-selected")).toBe("true")
      const underline = tab.querySelector("span.absolute")
      expect(underline, tab.textContent ?? "").not.toBeNull()
      expect(keepsColors(underline!), underline!.className).toBe(true)
      for (const other of tabs.filter((t) => t !== tab)) {
        expect(other.querySelector("span.absolute")).toBeNull()
      }
    }
  })
})
