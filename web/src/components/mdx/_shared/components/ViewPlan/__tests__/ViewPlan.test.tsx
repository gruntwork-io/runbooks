import { describe, it, expect, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { render, screen, within } from "@testing-library/react"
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

/** Log lines as Terragrunt's run --all writes them: each tagged with its unit. */
const LOGS: LogEntry[] = [
  "13:01:39.163 INFO   The following units will be run",
  "13:01:39.222 STDOUT [subscriptions/dev] tofu: Plan: 0 to add, 1 to change, 1 to destroy.",
  "13:01:39.223 STDOUT [subscriptions/staging] tofu: Plan: 1 to add, 2 to change, 2 to destroy.",
  "13:01:39.223 STDOUT [subscriptions/prod] tofu: No changes. Your infrastructure matches the configuration.",
].map((line) => ({ line, timestamp: "2026-01-01T00:00:00.000Z" }))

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

async function selectResource(
  user: ReturnType<typeof userEvent.setup>,
  unit: HTMLElement,
  address: RegExp,
) {
  const list = within(unit).getByRole("navigation")
  await user.click(within(list).getByRole("button", { name: address }))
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

    it("jumps from a result chip to the unit with that result", async () => {
      const { user } = renderPlan()
      const results = screen.getByRole("group", { name: "Units by result" })
      await user.click(within(results).getByRole("button", { name: /1 failed/ }))
      expect(unitRow("subscriptions/qa")).toHaveAttribute("aria-expanded", "true")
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

    it("lists its resources by action, most destructive first", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      const list = within(unit).getByRole("navigation")
      const text = list.textContent ?? ""
      const at = (word: string) => text.indexOf(word)
      expect(at("legacy_role_assignment")).toBeGreaterThanOrEqual(0)
      expect(at("legacy_role_assignment")).toBeLessThan(at("managed_identity"))
      expect(at("managed_identity")).toBeLessThan(at("federated_credential"))
    })

    it("lists the outputs that change, by name and action", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      const list = within(unit).getByRole("navigation", {
        name: "Resources in subscriptions/staging",
      })
      expect(within(list).getByText("Outputs")).toBeInTheDocument()
      expect(list.textContent).toMatch(/Outputs.*identity_id\s*Update/)
    })

    it("has no Outputs group for a unit whose outputs don't change", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/dev")
      expect(within(unit).queryByText("Outputs")).toBeNull()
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

    it("shows a replace with ±, since the summary can't tell -/+ from +/-, and marks what forces it", async () => {
      const { user } = renderPlan()
      const unit = await openUnit(user, "subscriptions/staging")
      await selectResource(user, unit, /managed_identity/)
      const lines = tofuLines()
      expect(hasLine(lines, /# terraform_data\.managed_identity must be replaced/)).toBe(true)
      expect(hasLine(lines, /^± resource "terraform_data" "managed_identity" \{$/)).toBe(true)
      expect(hasLine(lines, /triggers_replace.*# forces replacement$/)).toBe(true)
      expect(lines.filter((line) => line.includes("# forces replacement"))).toHaveLength(1)
      expect(hasLine(lines, /^~ location = "eastus" -> "westus2"$/)).toBe(true)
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
