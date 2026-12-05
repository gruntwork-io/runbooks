import { describe, it, expect, vi } from "vitest"
import { render, screen, within } from "@testing-library/react"
import { TestWrapper } from "@/test/test-utils"
import Command from "@/components/mdx/Command/Command"
import { summarizePlanDir } from "../../../../../../../src/domain/exec/planSummary"

// The block shows its outputs, and its plan, restored from an earlier session
// as such. The hook that decides it (useScriptExecution) is mocked; its tests
// cover when each is marked and when the mark clears.

/** The summary of one unit's plan to update a resource: what a run leaves in the plan dir. */
const PLAN = summarizePlanDir([
  {
    relativePath: "live/app/tfplan.json",
    content: {
      json: {
        format_version: "1.2",
        resource_changes: [
          {
            address: "terraform_data.app",
            change: { actions: ["update"], before: { n: 1 }, after: { n: 2 } },
          },
        ],
      },
    },
  },
])!

function makeExecution(overrides: Record<string, unknown> = {}) {
  return {
    sourceCode: "true",
    rawScriptContent: "true",
    language: "bash",
    fileError: null,
    envTemplates: {},
    envVars: [],
    envError: null,
    inputDependencies: [] as string[],
    unmetInputDependencies: [],
    hasAllInputDependencies: true,
    inlineInputsId: null,
    outputDependencyBlockIds: [] as string[],
    unmetOutputDependencies: [],
    hasAllOutputDependencies: true,
    templateContext: { inputs: {}, outputs: {} },
    unmetAwsAuthDependency: null,
    hasAwsAuthDependency: true,
    unmetGitHubAuthDependency: null,
    hasGitHubAuthDependency: true,
    unmetGoogleAuthDependency: null,
    hasGoogleAuthDependency: true,
    unmetAzureAuthDependency: null,
    hasAzureAuthDependency: true,
    unmetAzureTenants: [],
    checkingAzureTenants: false,
    isRendering: false,
    renderError: null,
    status: "pending",
    logs: [],
    logFilePath: null,
    execError: null,
    execute: vi.fn(),
    cancel: vi.fn(),
    outputs: null,
    outputsFromEarlierRun: false,
    plan: null,
    planFromEarlierRun: false,
    hasScriptDrift: false,
    ...overrides,
  }
}

let execution = makeExecution()

vi.mock("@/components/mdx/_shared/hooks/useScriptExecution", () => ({
  useScriptExecution: () => execution,
}))

vi.mock("@/contexts/useLogs", () => ({
  useLogs: () => ({ registerLogs: vi.fn() }),
}))

const renderBlock = () =>
  render(
    <TestWrapper>
      <Command id="read-landing-zone" command="true" />
    </TestWrapper>,
  )

describe("ScriptBlock outputs from an earlier run", () => {
  it("shows a badge on the block and its outputs, and still lets it run", () => {
    execution = makeExecution({
      status: "success",
      outputs: { subscription: "sub-old" },
      outputsFromEarlierRun: true,
    })
    renderBlock()

    const block = screen.getByTestId("read-landing-zone")
    expect(within(block).getByTestId("read-landing-zone-earlier-run")).toHaveTextContent(
      "From an earlier run — run again to refresh",
    )
    expect(within(block).getByTestId("outputs-earlier-run")).toBeInTheDocument()
    expect(within(block).getByRole("button", { name: /^Run$/ })).toBeEnabled()
  })

  it("shows no badge for outputs of a run in this session", () => {
    execution = makeExecution({ status: "success", outputs: { subscription: "sub-new" } })
    renderBlock()

    expect(screen.queryByTestId("read-landing-zone-earlier-run")).toBeNull()
    expect(screen.queryByTestId("outputs-earlier-run")).toBeNull()
  })
})

describe("ScriptBlock plan from an earlier run", () => {
  /** The badge, in View Plan's header: within the panel, not the block's own. */
  const planBadge = () => within(screen.getByTestId("view-plan")).queryByTestId("plan-earlier-run")

  it("marks a restored plan in View Plan's header, with no outputs, and still lets the block run", () => {
    execution = makeExecution({ status: "success", plan: PLAN, planFromEarlierRun: true })
    renderBlock()

    const block = screen.getByTestId("read-landing-zone")
    expect(planBadge()).toHaveTextContent("From an earlier run — run again to refresh")
    expect(within(block).getByRole("button", { name: /^Run$/ })).toBeEnabled()
    // Outputs aren't marked: this plan is all the block has from the earlier run.
    expect(screen.queryByTestId("read-landing-zone-earlier-run")).toBeNull()
    expect(screen.queryByTestId("outputs-earlier-run")).toBeNull()
  })

  it("shows no badge for a plan from a run in this session", () => {
    execution = makeExecution({ status: "success", plan: PLAN, planFromEarlierRun: false })
    renderBlock()

    expect(screen.getByTestId("view-plan")).toBeInTheDocument()
    expect(planBadge()).toBeNull()
  })

  it("marks the plan and the outputs on their own: a restored plan beside outputs from this run, and the reverse", () => {
    execution = makeExecution({
      status: "success",
      plan: PLAN,
      planFromEarlierRun: true,
      outputs: { subscription: "sub-new" },
      outputsFromEarlierRun: false,
    })
    const { unmount } = renderBlock()
    expect(planBadge()).not.toBeNull()
    expect(screen.queryByTestId("read-landing-zone-earlier-run")).toBeNull()
    expect(screen.queryByTestId("outputs-earlier-run")).toBeNull()
    unmount()

    execution = makeExecution({
      status: "success",
      plan: PLAN,
      planFromEarlierRun: false,
      outputs: { subscription: "sub-old" },
      outputsFromEarlierRun: true,
    })
    renderBlock()
    expect(planBadge()).toBeNull()
    expect(screen.getByTestId("read-landing-zone-earlier-run")).toBeInTheDocument()
    expect(screen.getByTestId("outputs-earlier-run")).toBeInTheDocument()
  })

  it("marks both a restored plan and restored outputs, each where it is", () => {
    execution = makeExecution({
      status: "success",
      plan: PLAN,
      planFromEarlierRun: true,
      outputs: { subscription: "sub-old" },
      outputsFromEarlierRun: true,
    })
    renderBlock()

    const panel = screen.getByTestId("view-plan")
    expect(planBadge()).not.toBeNull()
    // The block's and the outputs' badges stay where they were, outside the plan's panel.
    expect(screen.getByTestId("read-landing-zone-earlier-run")).toBeInTheDocument()
    expect(screen.getByTestId("outputs-earlier-run")).toBeInTheDocument()
    expect(within(panel).queryByTestId("read-landing-zone-earlier-run")).toBeNull()
    expect(within(panel).queryByTestId("outputs-earlier-run")).toBeNull()
    expect(screen.getAllByTestId("plan-earlier-run")).toHaveLength(1)
  })

  it("shows no panel and no badge for a block with no plan, whatever its outputs say", () => {
    execution = makeExecution({
      status: "success",
      outputs: { subscription: "sub-old" },
      outputsFromEarlierRun: true,
      planFromEarlierRun: true,
    })
    renderBlock()

    expect(screen.queryByTestId("view-plan")).toBeNull()
    expect(screen.queryByTestId("plan-earlier-run")).toBeNull()
  })
})
