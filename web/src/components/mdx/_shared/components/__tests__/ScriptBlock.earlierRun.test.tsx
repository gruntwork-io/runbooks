import { describe, it, expect, vi } from "vitest"
import { render, screen, within } from "@testing-library/react"
import { TestWrapper } from "@/test/test-utils"
import Command from "@/components/mdx/Command/Command"

// The block shows its outputs restored from an earlier session as such. The
// hook that decides it (useScriptExecution) is mocked; its tests cover when
// outputs are marked and when the mark clears.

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
