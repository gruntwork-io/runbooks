import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { PlanAndApply, splitAddress } from "../components/PlanAndApply"
import type { RunPhase } from "../runMachine"

const RESOURCE = {
  address: "google_cloud_identity_group.group",
  type: "google_cloud_identity_group",
  name: "group",
  properties: {},
}
const PLAN = { resources: [{ ...RESOURCE, action: "create" as const }] }

function renderPhase(phase: RunPhase, preflightStopped = false) {
  return render(
    <PlanAndApply
      blockId="apply-group"
      state={{ phase, log: [] }}
      status={phase.kind === "applied" ? "current" : "ready"}
      outputs={[]}
      preflightStep={{ kind: "passed" }}
      preflight={<p>Preflight passed: 2 checks.</p>}
      holding={false}
      preflightStopped={preflightStopped}
      onPlan={() => {}}
      onApply={() => {}}
      onCancel={() => {}}
    />,
  )
}

describe("PlanAndApply", () => {
  it("shows the steps and the preflight while a run is under way", () => {
    renderPhase({ kind: "planned", inputs: "{}", plan: PLAN })
    expect(screen.getByRole("list", { name: "Steps" })).toBeInTheDocument()
    expect(screen.getByText("Preflight passed: 2 checks.")).toBeInTheDocument()
  })

  it("shows a stop under way until the run ends, with no second Stop", () => {
    renderPhase({
      kind: "applying",
      inputs: "{}",
      plan: PLAN,
      progress: {},
      step: "apply",
      stopping: true,
    })
    expect(screen.getByRole("button", { name: /Stopping/ })).toBeDisabled()
  })

  it("says it applied in one line, under the steps, without the preflight or a mark on each resource", () => {
    renderPhase({
      kind: "applied",
      inputs: "{}",
      plan: PLAN,
      result: { resources: [RESOURCE], outputs: [] },
    })
    expect(screen.getByText("Applied")).toBeInTheDocument()
    expect(screen.getByText("1 resource in the state")).toBeInTheDocument()
    expect(screen.getByRole("list", { name: "Steps" })).toHaveTextContent("Outputs")
    expect(screen.queryByText("Preflight passed: 2 checks.")).toBeNull()
    expect(screen.queryByLabelText("Done")).toBeNull()
  })

  it("offers a new plan after an apply, for a change to the unit it can't see", () => {
    renderPhase({
      kind: "applied",
      inputs: "{}",
      plan: PLAN,
      result: { resources: [RESOURCE], outputs: [] },
    })
    expect(screen.getByRole("button", { name: /Plan again/ })).toBeEnabled()
  })

  it("shows what stopped a new plan after an apply, such as changes to push", () => {
    renderPhase(
      { kind: "applied", inputs: "{}", plan: PLAN, result: { resources: [RESOURCE], outputs: [] } },
      true,
    )
    expect(screen.getByText("Preflight passed: 2 checks.")).toBeInTheDocument()
  })

  it("shows the outputs before the resources, with each output's name a hover away", () => {
    render(
      <PlanAndApply
        blockId="apply-group"
        preflightStep={{ kind: "passed" }}
        state={{
          phase: {
            kind: "applied",
            inputs: "{}",
            plan: PLAN,
            result: {
              resources: [RESOURCE],
              outputs: [{ name: "email", value: "a@example.com", sensitive: false }],
            },
          },
          log: [],
        }}
        status="current"
        outputs={[{ name: "email", label: "Group email", description: "", sensitive: false }]}
        preflight={null}
        holding={false}
        onPlan={() => {}}
        onApply={() => {}}
        onCancel={() => {}}
      />,
    )
    const label = screen.getByText("Group email")
    expect(label).toHaveAttribute("title", "email")
    const headings = screen.getAllByRole("heading").map((h) => h.textContent)
    expect(headings.indexOf("Outputs")).toBeLessThan(headings.indexOf("Resources1"))
  })
})

describe("splitAddress", () => {
  it("says a plan that changes only outputs changes them, and offers to apply it", () => {
    renderPhase({
      kind: "planned",
      inputs: "{}",
      plan: { resources: [], outputChanges: ["url", "id"] },
    })
    expect(
      screen.getByText(/No resources change, but 2 outputs change \(url, id\)/),
    ).toBeInTheDocument()
    expect(screen.queryByText("No changes")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /apply/i })).toBeInTheDocument()
  })

  it("sets a resource's name apart from its module path and type", () => {
    expect(splitAddress("google_cloud_identity_group.group")).toEqual({
      prefix: "google_cloud_identity_group.",
      name: "group",
    })
    expect(splitAddress('module.a["x.y"].aws_s3_bucket.b["k.v"]')).toEqual({
      prefix: 'module.a["x.y"].aws_s3_bucket.',
      name: 'b["k.v"]',
    })
    expect(splitAddress("data.aws_caller_identity.current").name).toBe("current")
  })
})
