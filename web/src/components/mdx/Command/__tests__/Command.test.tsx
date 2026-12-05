import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { RunbookProgressProbe, TestWrapper } from "@/test/test-utils"
import Command from "../Command"
import { sensitiveOutput, type OutputValues } from "@/lib/outputValues"
import type { LogEntry } from "@/hooks/useApiExec"
import type { PlanSummary } from "@/lib/planSummary"

// ---------------------------------------------------------------------------
// Mock useScriptExecution — controls all script-related state for Command
// ---------------------------------------------------------------------------

const defaultScriptExecution = {
  sourceCode: 'echo "hello"',
  rawScriptContent: 'echo "hello"',
  language: "bash",
  fileError: null as { message: string; details?: string } | null,
  envTemplates: {} as Record<string, string>,
  envVars: [] as Array<{ name: string; value: string }>,
  envError: null as string | null,
  inputValues: {},
  inputDependencies: [] as string[],
  unmetInputDependencies: [],
  hasAllInputDependencies: true,
  inlineInputsId: null,
  outputDependencies: [],
  outputDependencyBlockIds: [] as string[],
  unmetOutputDependencies: [],
  hasAllOutputDependencies: true,
  templateContext: { inputs: {}, outputs: {} },
  unmetAwsAuthDependency: null as { blockId: string } | null,
  hasAwsAuthDependency: true,
  unmetGitHubAuthDependency: null as { blockId: string } | null,
  hasGitHubAuthDependency: true,
  unmetGoogleAuthDependency: null as { blockId: string } | null,
  hasGoogleAuthDependency: true,
  unmetAzureAuthDependency: null as { blockId: string } | null,
  hasAzureAuthDependency: true,
  unmetAzureTenants: [],
  checkingAzureTenants: false,
  isRendering: false,
  renderError: null as { message: string; details?: string } | null,
  status: "pending" as string,
  logs: [] as LogEntry[],
  execError: null as { message: string; details?: string } | null,
  execute: vi.fn(),
  cancel: vi.fn(),
  outputs: null as OutputValues | null,
  plan: null as PlanSummary | null,
  hasScriptDrift: false,
  scriptFileChange: null as {
    registeredContent: string
    diskContent: string
    diskContentHash: string
  } | null,
  reloadScript: vi.fn(),
  isReloadingScript: false,
  scriptReloadError: null as { message: string; details: string } | null,
}

let mockScriptExecution = { ...defaultScriptExecution }

vi.mock("@/components/mdx/_shared/hooks/useScriptExecution", () => ({
  useScriptExecution: () => mockScriptExecution,
}))

// Mock useLogs since it's used indirectly
vi.mock("@/contexts/useLogs", () => ({
  useLogs: () => ({ registerLogs: vi.fn() }),
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function renderCommand(props: Partial<React.ComponentProps<typeof Command>> = {}) {
  return render(
    <TestWrapper>
      <Command id="test-cmd" command='echo "hello"' {...props} />
    </TestWrapper>,
  )
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Command", () => {
  beforeEach(() => {
    mockScriptExecution = { ...defaultScriptExecution, execute: vi.fn(), cancel: vi.fn() }
  })

  // --- Rendering ---

  it("renders with minimal valid props", () => {
    renderCommand()
    expect(screen.getByTestId("test-cmd")).toBeInTheDocument()
  })

  it("renders title and description", () => {
    renderCommand({ title: "My Command", description: "Does something useful" })
    expect(screen.getByText("My Command")).toBeInTheDocument()
    expect(screen.getByText("Does something useful")).toBeInTheDocument()
  })

  it("shows default 'Run a command' label when no title and inline command", () => {
    renderCommand({ title: undefined })
    expect(screen.getByText("Run a command")).toBeInTheDocument()
  })

  it("shows default 'Run a script' label when no title and path-based", () => {
    mockScriptExecution = { ...defaultScriptExecution, execute: vi.fn(), cancel: vi.fn() }
    renderCommand({ command: undefined, path: "scripts/test.sh", title: undefined })
    expect(screen.getByText("Run a script")).toBeInTheDocument()
  })

  it("displays inline command content", () => {
    renderCommand({ command: 'echo "hello world"' })
    expect(screen.getByText('echo "hello"')).toBeInTheDocument() // sourceCode from mock
  })

  // --- Buttons ---

  it("has a Run button", () => {
    renderCommand()
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument()
  })

  it("Run button is enabled in pending state", () => {
    renderCommand()
    expect(screen.getByRole("button", { name: "Run" })).not.toBeDisabled()
  })

  it("Stop button is disabled in pending state", () => {
    renderCommand()
    expect(screen.getByRole("button", { name: /Stop/ })).toBeDisabled()
  })

  it("Run button is disabled while running", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "running",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  it("Stop button is enabled while running", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "running",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByRole("button", { name: /Stop/ })).not.toBeDisabled()
  })

  it("clicking Run calls execute", async () => {
    const executeFn = vi.fn()
    mockScriptExecution = { ...defaultScriptExecution, execute: executeFn, cancel: vi.fn() }
    renderCommand()
    await userEvent.click(screen.getByRole("button", { name: "Run" }))
    expect(executeFn).toHaveBeenCalledOnce()
  })

  // --- Status messages ---

  it("shows success message on success", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "success",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ successMessage: "Command completed!" })
    expect(screen.getByText("Command completed!")).toBeInTheDocument()
  })

  it("shows fail message on failure", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "fail",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ failMessage: "Command failed!" })
    expect(screen.getByText("Command failed!")).toBeInTheDocument()
  })

  it("shows running message while running", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "running",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ runningMessage: "Please wait..." })
    expect(screen.getByText("Please wait...")).toBeInTheDocument()
  })

  // --- Status icons ---

  it("shows pending icon initially", () => {
    renderCommand()
    expect(screen.getByTestId("icon-pending")).toBeInTheDocument()
  })

  it("shows running icon when running", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "running",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByTestId("icon-running")).toBeInTheDocument()
  })

  it("shows success icon on success", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "success",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByTestId("icon-success")).toBeInTheDocument()
  })

  it("shows fail icon on failure", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "fail",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByTestId("icon-fail")).toBeInTheDocument()
  })

  // --- Error states ---

  it("shows error display for missing id", () => {
    render(
      <TestWrapper>
        <Command id="" command="echo hi" />
      </TestWrapper>,
    )
    expect(screen.getByText(/requires a non-empty 'id' prop/)).toBeInTheDocument()
  })

  it("shows file error when script fails to load", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      fileError: { message: "File not found: scripts/missing.sh" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ path: "scripts/missing.sh", command: undefined })
    expect(screen.getByText(/File not found/)).toBeInTheDocument()
  })

  it("shows the env vars the script will get, before Run", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      envVars: [
        { name: "BUCKET", value: "my-bucket" },
        { name: "PR_TITLE", value: "Fix typo $(touch /tmp/x)" },
      ],
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    const env = within(screen.getByTestId("test-cmd-env"))
    expect(env.getByText("BUCKET")).toBeInTheDocument()
    expect(env.getByText("my-bucket")).toBeInTheDocument()
    expect(env.getByText("Fix typo $(touch /tmp/x)")).toBeInTheDocument()
  })

  it("shows no env section for a block without env vars", () => {
    renderCommand()
    expect(screen.queryByTestId("test-cmd-env")).toBeNull()
  })

  it("notes a script that inserts inputs or outputs into its source, and still runs it", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      rawScriptContent: 'gh pr edit --title "{{ .outputs.fetch_pr.title }}"',
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByTestId("test-cmd-template-warning")).toHaveTextContent(
      "This script inserts {{ .outputs.fetch_pr.title }} into its source. Pass values in the block's env prop instead",
    )
    expect(screen.getByRole("button", { name: "Run" })).toBeEnabled()
  })

  it("has no note for a script that reads its values from env", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      rawScriptContent: 'gh pr edit --title "$PR_TITLE"',
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.queryByTestId("test-cmd-template-warning")).toBeNull()
  })

  it("shows why an env prop isn't valid, with no Run button", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      envError:
        "RUNBOOK_OUTPUT in env is a variable Runbooks sets for every script. Pick another name.",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(
      screen.getByText(/RUNBOOK_OUTPUT in env is a variable Runbooks sets/),
    ).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull()
  })

  it("shows render error when template substitution fails", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      renderError: { message: "Variable 'region' is not defined" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByText(/Variable 'region' is not defined/)).toBeInTheDocument()
  })

  it("shows exec error when script execution fails", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      execError: { message: "Script timed out" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByText("Script timed out")).toBeInTheDocument()
  })

  // --- Dependencies ---

  it("disables Run when input dependencies are unmet", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      inputDependencies: ["region"],
      hasAllInputDependencies: false,
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    // Must provide inputsId to avoid the "Configuration Required" early return
    renderCommand({ inputsId: "some-inputs" })
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  // An auth block supplies credentials, never `.inputs` values, so referencing
  // one doesn't stand in for an Inputs configuration.
  it.each([
    ["awsAuthId", { awsAuthId: "aws-auth" }],
    ["githubAuthId", { githubAuthId: "gh-auth" }],
    ["gitAuthId", { gitAuthId: "git-auth" }],
    ["googleAuthId", { googleAuthId: "gcp-auth" }],
  ])("shows Configuration Required for input references with only %s", (_prop, authProps) => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      inputDependencies: ["region"],
      hasAllInputDependencies: false,
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand(authProps)
    expect(screen.getByText(/Configuration Required/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull()
  })

  it("disables Run when output dependencies are unmet", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasAllOutputDependencies: false,
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  it("disables Run when AWS auth dependency is unmet", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasAwsAuthDependency: false,
      unmetAwsAuthDependency: { blockId: "aws-auth" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ awsAuthId: "aws-auth" })
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  it("disables Run when GitHub auth dependency is unmet", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasGitHubAuthDependency: false,
      unmetGitHubAuthDependency: { blockId: "gh-auth" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ githubAuthId: "gh-auth" })
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  it("disables Run and warns when the Google Cloud auth dependency is unmet", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasGoogleAuthDependency: false,
      unmetGoogleAuthDependency: { blockId: "gcp-auth" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ googleAuthId: "gcp-auth" })
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled()
    expect(screen.getByText(/Waiting for Google Cloud authentication/)).toBeInTheDocument()
  })

  it("disables Run and warns when the Azure auth dependency is unmet", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasAzureAuthDependency: false,
      unmetAzureAuthDependency: { blockId: "azure-auth" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ azureAuthId: "azure-auth" })
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled()
    expect(screen.getByText(/Waiting for Azure authentication/)).toBeInTheDocument()
  })

  // --- Script metadata ---

  it("shows script metadata for path-based scripts", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      sourceCode: "#!/bin/bash\necho hello\necho world",
      language: "bash",
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ path: "scripts/test.sh", command: undefined })
    expect(screen.getByText("bash")).toBeInTheDocument()
    expect(screen.getByText("3")).toBeInTheDocument() // 3 lines
    expect(screen.getByText("scripts/test.sh")).toBeInTheDocument()
  })

  // --- Script drift ---

  it("shows drift warning when script changed on disk", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasScriptDrift: true,
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ path: "scripts/test.sh", command: undefined })
    expect(screen.getByText("Script changed")).toBeInTheDocument()
  })

  it("shows how a changed script file differs and reloads it on request", async () => {
    const reloadScript = vi.fn()
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasScriptDrift: true,
      scriptFileChange: {
        registeredContent: "#!/bin/bash\necho before\n",
        diskContent: "#!/bin/bash\necho after\n",
        diskContentHash: "hash-after",
      },
      reloadScript,
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ path: "scripts/test.sh", command: undefined })

    // One notice, with the removed and the added line of the diff
    expect(screen.getAllByText("Script changed")).toHaveLength(1)
    const diff = screen.getByTestId("script-change-diff")
    expect(diff).toHaveTextContent("-echo before")
    expect(diff).toHaveTextContent("+echo after")

    await userEvent.click(screen.getByRole("button", { name: "Reload script" }))
    expect(reloadScript).toHaveBeenCalledTimes(1)
  })

  it("says so when a changed script file has no changed lines to show", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasScriptDrift: true,
      scriptFileChange: {
        registeredContent: "echo same\n",
        diskContent: "echo same\r\n",
        diskContentHash: "hash-crlf",
      },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ path: "scripts/test.sh", command: undefined })

    expect(screen.queryByTestId("script-change-diff")).not.toBeInTheDocument()
    expect(screen.getByText(/differ only in line endings or a final newline/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reload script" })).toBeEnabled()
  })

  it("shows why a script reload failed and disables the button while one is running", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      hasScriptDrift: true,
      scriptFileChange: {
        registeredContent: "echo a\n",
        diskContent: "echo b\n",
        diskContentHash: "hash-b",
      },
      isReloadingScript: true,
      scriptReloadError: {
        message: "scripts/test.sh changed again after you reviewed it.",
        details: "",
      },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ path: "scripts/test.sh", command: undefined })

    expect(
      screen.getByText("scripts/test.sh changed again after you reviewed it."),
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reload script" })).toBeDisabled()
  })

  // --- Outputs ---

  it("masks outputs the script marked sensitive", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      status: "success",
      outputs: { TOKEN: sensitiveOutput("topsecret"), user: "demo" },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand()
    expect(screen.getByText("TOKEN")).toBeInTheDocument()
    expect(screen.queryByText("topsecret")).toBeNull()
    expect(screen.getByText("demo")).toBeInTheDocument()
  })

  // --- Progress ---

  it.each(["pending", "running", "success", "fail"])(
    "counts as a step of the runbook, done only once it succeeds (%s)",
    (status) => {
      mockScriptExecution = { ...defaultScriptExecution, status, execute: vi.fn(), cancel: vi.fn() }
      render(
        <TestWrapper>
          <Command id="test-cmd" command='echo "hello"' />
          <RunbookProgressProbe />
        </TestWrapper>,
      )
      expect(screen.getByTestId("runbook-progress")).toHaveTextContent(
        status === "success" ? "1/1" : "0/1",
      )
    },
  )

  it("doesn't count as a step while a configuration error shows in its place", async () => {
    render(
      <TestWrapper>
        <Command id="deploy" command="echo one" />
        <Command id="deploy" command="echo two" />
        <Command id="" command="echo three" />
        <RunbookProgressProbe />
      </TestWrapper>,
    )
    expect(await screen.findAllByText("Duplicate Component ID:")).toHaveLength(2)
    // Each duplicate counted until it found the other, and stops a render later.
    await waitFor(() => expect(screen.getByTestId("runbook-progress")).toHaveTextContent("0/0"))
  })

  // --- autoCollapse ---

  it("with autoCollapse, folds down to its title once it succeeds, still a done step", async () => {
    mockScriptExecution = { ...defaultScriptExecution, status: "success" }
    render(
      <TestWrapper>
        <Command id="test-cmd" title="Install the tools" command='echo "hello"' autoCollapse />
        <RunbookProgressProbe />
      </TestWrapper>,
    )

    expect(screen.getByText("Install the tools")).toBeVisible()
    expect(screen.getByTestId("icon-success")).toBeVisible()
    expect(screen.getByText("Success")).not.toBeVisible()
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull()
    expect(screen.getByTestId("runbook-progress")).toHaveTextContent("1/1")

    await userEvent.click(screen.getByRole("button", { name: "Expand block" }))
    expect(screen.getByText("Success")).toBeVisible()
    expect(screen.getByRole("button", { name: "Run" })).toBeVisible()
  })

  it("with autoCollapse, shows what an untitled command runs in place of a title once folded", async () => {
    mockScriptExecution = { ...defaultScriptExecution, status: "success" }
    renderCommand({ title: undefined, autoCollapse: true })

    // The command box with it is hidden
    const [title, box] = screen.getAllByText('echo "hello"')
    expect(title).toBeVisible()
    expect(box).not.toBeVisible()

    await userEvent.click(screen.getByRole("button", { name: "Expand block" }))
    expect(screen.getAllByText('echo "hello"')).toHaveLength(1)
  })

  it.each(["pending", "running", "fail"])("with autoCollapse, stays in full while %s", (status) => {
    mockScriptExecution = { ...defaultScriptExecution, status }
    renderCommand({ autoCollapse: true })
    expect(screen.getByRole("button", { name: "Run" })).toBeVisible()
    expect(screen.queryByRole("button", { name: "Expand block" })).toBeNull()
  })

  it("without autoCollapse, stays in full once it succeeds", () => {
    mockScriptExecution = { ...defaultScriptExecution, status: "success" }
    renderCommand()
    expect(screen.getByRole("button", { name: "Run" })).toBeVisible()
    expect(screen.queryByRole("button", { name: /^(Expand|Collapse) block$/ })).toBeNull()
  })

  // --- View Plan ---

  describe("with a plan", () => {
    const counts = { add: 0, change: 1, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }
    const unit = (name: string) => ({
      name,
      planned: true,
      counts,
      resources: [
        {
          address: "terraform_data.role_definition",
          action: "update" as const,
          attributes: [{ path: "input.name", before: '"a"', after: '"b"' }],
        },
      ],
      outputs: [],
      result: "succeeded" as const,
    })
    const plan = {
      totals: { ...counts, change: 2 },
      units: [unit("subscriptions/dev"), unit("subscriptions/staging")],
    }
    const logs = [
      "13:01:39.163 INFO   The following units will be run",
      "13:01:39.222 STDOUT [subscriptions/dev] tofu: Plan: 0 to add, 1 to change, 0 to destroy.",
      "13:01:39.223 STDOUT [subscriptions/staging] tofu: Plan: 0 to add, 1 to change, 0 to destroy.",
    ].map((line) => ({ line, timestamp: "2026-01-01T00:00:00.000Z" }))

    async function openUnit(user: ReturnType<typeof userEvent.setup>, name: string) {
      const row = () => screen.queryByRole("button", { name: new RegExp(`^${name}: `) })
      if (!row()) await user.click(screen.getByRole("button", { name: /View Plan/ }))
      await user.click(row()!)
      return screen.getByRole("region", { name })
    }

    it("shows a unit's lines in the logs from its Show in logs, and only those", async () => {
      mockScriptExecution = { ...defaultScriptExecution, status: "success", logs, plan }
      const user = userEvent.setup()
      renderCommand()
      const unitDetail = await openUnit(user, "subscriptions/dev")

      await user.click(within(unitDetail).getByRole("button", { name: "Show in logs" }))

      expect(screen.getByRole("button", { name: "View Logs" })).toHaveAttribute(
        "aria-expanded",
        "true",
      )
      expect(screen.getByRole("textbox", { name: "Find in logs" })).toHaveValue(
        "[subscriptions/dev]",
      )
      expect(screen.getByText("Showing 1 of 3 lines")).toBeInTheDocument()
      expect(
        screen.queryByText(
          "13:01:39.223 STDOUT [subscriptions/staging] tofu: Plan: 0 to add, 1 to change, 0 to destroy.",
        ),
      ).not.toBeInTheDocument()
    })

    it.each([
      ["success", "success"],
      ["warn", "warn"],
      ["fail", "fail"],
    ])("tints the panels by a %s run", (status, tone) => {
      mockScriptExecution = { ...defaultScriptExecution, status, logs, plan }
      renderCommand()
      const plans = screen.getByTestId("view-plan")
      expect(plans.closest("[data-panel-tone]")).toHaveAttribute("data-panel-tone", tone)
    })

    it.each(["success", "warn", "fail"])(
      "tints View Outputs and View Source Code with View Plan by a %s run",
      async (status) => {
        mockScriptExecution = {
          ...defaultScriptExecution,
          status,
          logs,
          plan,
          outputs: { region: "us-west-2" },
        }
        const user = userEvent.setup()
        renderCommand({ path: "scripts/test.sh", command: undefined })
        // The panel's own toggle, after the metadata row's link of the same name.
        await user.click(screen.getAllByRole("button", { name: "View Source Code" }).at(-1)!)

        // Each panel's body is the tinted surface, inside the toned wrapper.
        const outputsBody = screen.getByRole("table").parentElement!
        const code = screen.getByTestId("code-file-scripts/test.sh")
        const sourceBody = code.parentElement!
        for (const body of [outputsBody, sourceBody]) {
          expect(body).toHaveClass("bg-panel")
          expect(body).not.toHaveClass("bg-muted")
          expect(body.closest("[data-panel-tone]")).toHaveAttribute("data-panel-tone", status)
        }
        // The same wrapper as View Plan's.
        expect(outputsBody.closest("[data-panel-tone]")).toBe(
          screen.getByTestId("view-plan").closest("[data-panel-tone]"),
        )
        // The source's file header sits on the same surface, its path in the panel's gray.
        expect(code.firstElementChild).toHaveClass("bg-panel", "text-panel-muted-foreground")
        expect(code.firstElementChild).not.toHaveClass("bg-muted")
        expect(code.firstElementChild).not.toHaveClass("text-muted-foreground")
        expect(
          within(code.firstElementChild as HTMLElement).getByText("scripts/test.sh"),
        ).toBeInTheDocument()
      },
    )

    it("writes View Outputs' secondary text in the panel's muted color", () => {
      mockScriptExecution = {
        ...defaultScriptExecution,
        status: "success",
        logs,
        outputs: { region: "us-west-2" },
      }
      renderCommand()
      const table = screen.getByRole("table")
      for (const header of within(table).getAllByRole("columnheader")) {
        expect(header).toHaveClass("text-panel-muted-foreground")
        expect(header).not.toHaveClass("text-muted-foreground")
      }
      expect(within(table).getByText("us-west-2").closest("td")).toHaveClass(
        "text-panel-muted-foreground",
      )
      expect(within(table).getByRole("button", { name: "Copy value of region" })).toHaveClass(
        "text-panel-muted-foreground",
      )
    })

    it.each(["pending", "running"])("leaves the panels untinted while %s", (status) => {
      mockScriptExecution = { ...defaultScriptExecution, status, logs }
      const { container } = renderCommand()
      expect(container.querySelector("[data-panel-tone]")).toBeNull()
    })
  })

  // --- Template resolution ---

  it("resolves template expressions in title", () => {
    mockScriptExecution = {
      ...defaultScriptExecution,
      templateContext: { inputs: { env: "staging" }, outputs: {} },
      execute: vi.fn(),
      cancel: vi.fn(),
    }
    renderCommand({ title: "Deploy to {{ .inputs.env }}" })
    expect(screen.getByText("Deploy to staging")).toBeInTheDocument()
  })
})
