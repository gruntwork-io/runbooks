import { describe, it, expect, vi, beforeEach } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { useEffect, useRef } from "react"
import { TestWrapper } from "@/test/test-utils"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useComponentIdRegistry, type BlockComponentType } from "@/contexts/ComponentIdRegistry"
import { SimulationContext, type SimulationContextValue } from "@/contexts/SimulationContext.types"
import type { RunbookContextType } from "@/contexts/RunbookContext"
import type { StackUnits, TerragruntPreflight } from "../../../../../../electron/shared/channels"
import type { ApplyResult, PlanResult } from "../../../../../../src/domain/terragrunt/run"
import type { TfModuleSpec } from "../../../../../../src/domain/tf-module/types"
import TerragruntApply from "../TerragruntApply"

const CLONE = {
  id: "repo",
  repoUrl: "https://github.com/acme/infra-live",
  localPath: "/clones/infra-live",
  gitInfo: {
    ref: "main",
    refType: "branch",
    commit: "abc",
    repoOwner: "acme",
    repoName: "infra-live",
  },
}
let workTrees = [CLONE]
vi.mock("@/contexts/useGitWorkTree", () => ({
  useGitWorkTree: () => ({ activeWorkTree: workTrees[0] ?? null, workTrees }),
}))

let preflight: TerragruntPreflight
let planResult: PlanResult = { resources: [] }
/** A stack's plans by unit name, when a test sets them. */
let unitPlans: Record<string, PlanResult> = {}
let stackUnits: StackUnits = { units: [], removed: [] }
let applyResult: ApplyResult = { resources: [], outputs: [] }
let unitsError: string | undefined
let checkState = "ENABLED"
const invoke = vi.fn((channel: string, params?: unknown): Promise<unknown> => {
  const unit = (params as { unit?: string } | undefined)?.unit
  switch (channel) {
    case "terragrunt-apply:preflight":
      return Promise.resolve(preflight)
    case "terragrunt-apply:units":
      return unitsError ? Promise.reject(new Error(unitsError)) : Promise.resolve(stackUnits)
    case "terragrunt-apply:plan":
      return Promise.resolve(unit && unitPlans[unit] ? unitPlans[unit] : planResult)
    case "terragrunt-apply:apply":
      return Promise.resolve(applyResult)
    case "aws:send":
    case "simulation:respond":
      return Promise.resolve({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: checkState }),
      })
    default:
      return Promise.reject(new Error(`unexpected channel ${channel}`))
  }
})
const api = { invoke, on: () => () => {} }
vi.mock("@/contexts/ApiContext", () => ({ useApi: () => api }))

const TOOLS = [
  { command: "terragrunt", found: true, version: "0.99.0", install: "" },
  { command: "tofu", found: true, version: "1.10.0", install: "" },
]

/** A module with one check, in a group AwsAuth sends. */
const moduleWithCheck = {
  title: "Budget",
  providers: [],
  outputs: [],
  variables: [],
  warnings: [],
  authGroups: [],
  definitions: {
    groups: { aws: { name: "aws", auth: "AwsAuth", scopes: [] } },
    lookups: {},
    checks: {
      "aws.enabled": {
        id: "aws.enabled",
        group: "aws",
        name: "enabled",
        params: [],
        request: { method: "GET", url: "https://iam.amazonaws.com/", headers: {} },
        expect: { path: "state", equals: "ENABLED" },
        message: "Budgets are off in {{ .auth.accountId }}.",
        source: "runbook_block.yml",
      },
    },
  },
  preflight: [{ from: "aws.enabled", with: {} }],
} as unknown as TfModuleSpec

/** Stands in for another block, registered under its kind. */
function Fake({ id, kind }: { id: string; kind: BlockComponentType }) {
  const ref = useRef<HTMLDivElement>(null)
  useComponentIdRegistry(id, kind, ref)
  return <div ref={ref} />
}

let ctx: RunbookContextType | undefined
function Capture() {
  const runbook = useRunbookContext()
  useEffect(() => {
    ctx = runbook
  }, [runbook])
  return null
}

const SIMULATING: SimulationContextValue = {
  state: { enabled: true, scenarios: [], active: "happy" },
  setScenario: () => {},
  revision: 1,
}
const NOT_SIMULATING: SimulationContextValue = { ...SIMULATING, state: { enabled: false } }

function renderBlock(
  props: Partial<React.ComponentProps<typeof TerragruntApply>> = {},
  blocks: { id: string; kind: BlockComponentType }[] = [
    { id: "repo", kind: "GitClone" },
    { id: "prod", kind: "AwsAuth" },
  ],
  below: { id: string; kind: BlockComponentType }[] = [],
  simulating: boolean | SimulationContextValue = false,
) {
  const simulation =
    typeof simulating === "object" ? simulating : simulating ? SIMULATING : NOT_SIMULATING
  return render(
    <TestWrapper>
      <SimulationContext.Provider value={simulation}>
        <Capture />
        {blocks.map((block) => (
          <Fake key={block.id} {...block} />
        ))}
        <TerragruntApply
          id="apply-budget"
          path="aws/prod/global/budget"
          auth={["prod"]}
          {...props}
        />
        {below.map((block) => (
          <Fake key={block.id} {...block} />
        ))}
      </SimulationContext.Provider>
    </TestWrapper>,
  )
}

async function signIn() {
  await waitFor(() => expect(ctx).toBeDefined())
  act(() => {
    ctx!.registerOutputs("prod", {
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_REGION: "us-east-2",
      AWS_SESSION_TOKEN: "",
      AWS_ACCOUNT_ID: "111122223333",
    })
  })
}

const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel)

describe("TerragruntApply", () => {
  beforeEach(() => {
    ctx = undefined
    workTrees = [CLONE]
    checkState = "ENABLED"
    preflight = { kind: "ready", tools: TOOLS, inputs: {} }
    planResult = { resources: [] }
    unitPlans = {}
    stackUnits = { units: [], removed: [] }
    applyResult = { resources: [], outputs: [] }
    unitsError = undefined
    invoke.mockClear()
  })

  it("waits for the outputs its path reads", () => {
    renderBlock({ path: "{{ .outputs.group.CODE_PATH }}" })
    expect(screen.getByText("Waiting for outputs from:")).toBeInTheDocument()
  })

  it("needs a GitClone block, and a gitCloneId when there are several", async () => {
    renderBlock({}, [{ id: "prod", kind: "AwsAuth" }])
    expect(await screen.findByText(/needs a <GitClone> block/)).toBeInTheDocument()
  })

  it("needs a gitCloneId when none of several clones is above it", async () => {
    renderBlock(
      {},
      [{ id: "prod", kind: "AwsAuth" }],
      [
        { id: "repo", kind: "GitClone" },
        { id: "other", kind: "GitClone" },
      ],
    )
    expect(await screen.findByText(/needs a gitCloneId/)).toBeInTheDocument()
  })

  it("takes the nearest clone above it when there are several", async () => {
    renderBlock(
      {},
      [
        { id: "repo", kind: "GitClone" },
        { id: "prod", kind: "AwsAuth" },
      ],
      [{ id: "other", kind: "GitClone" }],
    )
    expect(await screen.findByTestId("apply-budget")).toBeInTheDocument()
    expect(screen.queryByText(/needs a gitCloneId/)).not.toBeInTheDocument()
  })

  it("refuses an auth list with a block that isn't an auth block, or two of one kind", async () => {
    const { unmount } = renderBlock({ auth: ["repo"] })
    expect(await screen.findByText(/"repo", which isn't an auth block/)).toBeInTheDocument()
    unmount()
    renderBlock({ auth: ["prod", "staging"] }, [
      { id: "repo", kind: "GitClone" },
      { id: "prod", kind: "AwsAuth" },
      { id: "staging", kind: "AwsAuth" },
    ])
    expect(await screen.findByText(/two AwsAuth blocks/)).toBeInTheDocument()
  })

  it("asks for a sign-in before it plans", async () => {
    renderBlock()
    expect(await screen.findByText(/above to plan/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Plan/ })).not.toBeInTheDocument()
  })

  it("runs the preflight, then plans with the auth block's credentials, and says who it runs as", async () => {
    renderBlock()
    await signIn()
    expect(await screen.findByText("AWS account 111122223333 in us-east-2")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Plan" }))

    await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(1))
    expect(calls("terragrunt-apply:preflight")[0]![1]).toEqual({
      blockId: "apply-budget",
      worktreePath: "/clones/infra-live",
      path: "aws/prod/global/budget",
      env: {
        AWS_ACCESS_KEY_ID: "AKIA",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_REGION: "us-east-2",
        AWS_SESSION_TOKEN: "",
      },
    })
    expect(await screen.findByTitle(/1 check passed|Passed/)).toHaveTextContent("Preflight")
  })

  it("publishes the state's outputs when a plan changes nothing", async () => {
    planResult = {
      resources: [],
      outputs: [
        { name: "budget_name", value: "prod-monthly", sensitive: false },
        { name: "token", value: "t0k3n", sensitive: true },
      ],
    }
    renderBlock()
    await signIn()
    fireEvent.click(await screen.findByRole("button", { name: "Plan" }))
    await waitFor(() => expect(ctx!.blockOutputs["apply_budget"]).toBeDefined())
    expect(ctx!.blockOutputs["apply_budget"]!.values.budget_name).toBe("prod-monthly")
    expect(ctx!.blockOutputs["apply_budget"]!.values.token).not.toBe("t0k3n")
  })

  it("doesn't plan while the clone has changes that aren't pushed", async () => {
    preflight = {
      kind: "unpushed",
      tools: TOOLS,
      message: "The clone has a change that isn't pushed.",
    }
    renderBlock()
    await signIn()
    fireEvent.click(await screen.findByRole("button", { name: "Plan" }))
    expect(await screen.findByText("Push the changes first")).toBeInTheDocument()
    expect(calls("terragrunt-apply:plan")).toHaveLength(0)
  })

  it("runs the module's checks through the auth block of their kind, and stops on a failure", async () => {
    checkState = "DISABLED"
    preflight = { kind: "ready", tools: TOOLS, inputs: {}, module: moduleWithCheck }
    renderBlock()
    await signIn()
    fireEvent.click(await screen.findByRole("button", { name: "Plan" }))

    expect(await screen.findByText("Budgets are off in 111122223333.")).toBeInTheDocument()
    expect(calls("aws:send")).toHaveLength(1)
    expect(calls("terragrunt-apply:plan")).toHaveLength(0)
  })

  it("says when the auth list has no block of the kind a check needs", async () => {
    preflight = { kind: "ready", tools: TOOLS, inputs: {}, module: moduleWithCheck }
    renderBlock({ auth: [] })
    fireEvent.click(await screen.findByRole("button", { name: "Plan" }))
    expect(await screen.findByText(/need an AwsAuth block/)).toBeInTheDocument()
    expect(calls("terragrunt-apply:plan")).toHaveLength(0)
  })

  it("in simulation, plans with no clone and no sign-in, and answers checks from simulation.yml", async () => {
    workTrees = []
    preflight = { kind: "ready", tools: [], inputs: {}, module: moduleWithCheck }
    renderBlock({}, undefined, undefined, true)
    expect(await screen.findByText(/simulated for/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Plan" }))

    await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(1))
    expect(calls("simulation:respond")[0]![1]).toEqual({ id: "aws.enabled", with: {} })
    expect(await screen.findByTitle("1 check passed")).toHaveTextContent("Preflight")
    expect(calls("aws:send")).toHaveLength(0)
    expect(calls("terragrunt-apply:preflight")[0]![1]).toMatchObject({
      worktreePath: "",
      blockInputs: {},
    })
  })

  it("runs for real, sign-in and checks included, when the scenario runs what it doesn't answer", async () => {
    preflight = { kind: "ready", tools: TOOLS, inputs: {}, module: moduleWithCheck }
    const realRun = (units: string[], responses: string[]): SimulationContextValue =>
      ({
        ...SIMULATING,
        state: {
          ...SIMULATING.state,
          answers: { runUnanswered: true, units, responses, scripts: [] },
        },
      }) as SimulationContextValue
    renderBlock({}, undefined, undefined, realRun(["apply-account"], ["google.domains"]))
    expect(await screen.findByText(/above to plan/)).toBeInTheDocument()
    await signIn()
    fireEvent.click(await screen.findByRole("button", { name: "Plan" }))

    await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(1))
    expect(calls("aws:send")).toHaveLength(1)
    expect(calls("simulation:respond")).toHaveLength(0)
    expect(screen.queryByText(/simulated for/)).not.toBeInTheDocument()
    expect(screen.getByText(/Runs for real/)).toBeInTheDocument()
  })

  it("is simulated, checks included, when the scenario answers it, though it runs the rest for real", async () => {
    workTrees = []
    preflight = { kind: "ready", tools: [], inputs: {}, module: moduleWithCheck }
    renderBlock({}, undefined, undefined, {
      ...SIMULATING,
      state: {
        ...SIMULATING.state,
        answers: { runUnanswered: true, units: ["apply-budget"], responses: [], scripts: [] },
      },
    } as SimulationContextValue)
    expect(await screen.findByText(/simulated for/)).toBeInTheDocument()
    expect(screen.queryByText(/Runs for real/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Plan" }))

    await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(1))
    expect(calls("simulation:respond")[0]![1]).toMatchObject({ id: "aws.enabled" })
    expect(calls("aws:send")).toHaveLength(0)
  })

  it("takes path or stack, and unit only with stack", async () => {
    const { unmount } = renderBlock({ stack: "live/dev" })
    expect(await screen.findByText(/takes 'path' or 'stack', not both/)).toBeInTheDocument()
    unmount()
    const second = renderBlock({ path: "" })
    expect(await screen.findByText(/requires a 'path' or a 'stack' prop/)).toBeInTheDocument()
    second.unmount()
    renderBlock({ unit: "budget" })
    expect(await screen.findByText(/'unit' prop needs a 'stack' prop/)).toBeInTheDocument()
  })

  it("plans a unit of a stack by its name, and shows the stack and unit", async () => {
    preflight = { kind: "ready", tools: TOOLS, inputs: {}, removed: ["old-budget"] }
    renderBlock({ path: "", stack: "accounts/dev", unit: "account/budget" })
    await signIn()
    expect(await screen.findByText("accounts/dev")).toBeInTheDocument()
    expect(screen.getByText("account/budget")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Plan" }))
    await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(1))
    expect(calls("terragrunt-apply:plan")[0]![1]).toMatchObject({
      stack: "accounts/dev",
      unit: "account/budget",
    })
    expect(calls("terragrunt-apply:plan")[0]![1]).not.toHaveProperty("path")
    expect(await screen.findByText("A unit left the stack")).toBeInTheDocument()
    expect(screen.getByText("old-budget")).toBeInTheDocument()
  })

  describe("a whole stack", () => {
    const change = (address: string) => ({
      address,
      type: "aws_x",
      name: "x",
      action: "create" as const,
      properties: {},
    })
    beforeEach(() => {
      stackUnits = {
        units: [
          { name: "group", dependencies: [] },
          { name: "account", dependencies: ["group"] },
        ],
        removed: ["old"],
      }
      unitPlans = {
        group: { resources: [change("aws_x.group")] },
        account: { resources: [change("aws_x.account")] },
      }
    })

    const renderStack = () => renderBlock({ path: "", stack: "accounts/dev" })

    const openUnit = (name: string) =>
      fireEvent.click(
        within(screen.getByTestId(`unit-${name}`)).getByRole("button", {
          name: new RegExp(`^${name}`),
        }),
      )

    it("plans every unit in the order they apply, with a row for each that opens to its plan", async () => {
      renderStack()
      await signIn()
      fireEvent.click(await screen.findByRole("button", { name: "Plan stack" }))
      await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(2))
      expect(calls("terragrunt-apply:plan").map(([, p]) => (p as { unit: string }).unit)).toEqual([
        "group",
        "account",
      ])
      expect(calls("terragrunt-apply:units")[0]![1]).toMatchObject({ stack: "accounts/dev" })
      expect(await screen.findByText("A unit left the stack")).toBeInTheDocument()
      expect(await screen.findByText("2 have changes")).toBeInTheDocument()
      // Closed, each row says where its unit is.
      expect(screen.getByTestId("unit-status-group")).toHaveTextContent("1 to create")
      expect(screen.getByTestId("unit-status-account")).toHaveTextContent("1 to create")
      expect(screen.queryByRole("button", { name: /^Apply (group|account)$/ })).toBeNull()
      expect(screen.getByRole("button", { name: "Apply stack" })).toBeInTheDocument()

      openUnit("account")
      expect(await screen.findByText(/Apply "group" first/)).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: /^Apply (group|account)$/ })).toBeNull()
      openUnit("group")
      expect(screen.getAllByRole("button", { name: /^Apply (group|account)$/ })).toHaveLength(1)
    })

    it("plans the units that depend on an applied unit again, and publishes outputs by unit", async () => {
      applyResult = {
        resources: [],
        outputs: [{ name: "group_id", value: "g-123", sensitive: false }],
      }
      renderStack()
      await signIn()
      fireEvent.click(await screen.findByRole("button", { name: "Plan stack" }))
      await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(2))
      openUnit("group")
      const apply = await screen.findByRole("button", { name: /^Apply (group|account)$/ })
      unitPlans.account = { resources: [] }
      fireEvent.click(apply)
      await waitFor(() => expect(calls("terragrunt-apply:apply")).toHaveLength(1))
      expect(calls("terragrunt-apply:apply")[0]![1]).toMatchObject({ unit: "group" })
      // The account is planned again after the group's apply, and now changes nothing.
      await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(3))
      expect((calls("terragrunt-apply:plan")[2]![1] as { unit: string }).unit).toBe("account")
      expect(await screen.findByText("all up to date")).toBeInTheDocument()
      expect(ctx!.blockOutputs["apply_budget"]!.values.group__group_id).toBe("g-123")
      expect(screen.getByRole("region", { name: "Outputs by unit" })).toBeInTheDocument()
    })

    it("applies the whole stack in order, planning a dependent unit again first", async () => {
      renderStack()
      await signIn()
      fireEvent.click(await screen.findByRole("button", { name: "Plan stack" }))
      await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(2))
      fireEvent.click(await screen.findByRole("button", { name: "Apply stack" }))
      await waitFor(() => expect(calls("terragrunt-apply:apply")).toHaveLength(2))
      expect(calls("terragrunt-apply:apply").map(([, p]) => (p as { unit: string }).unit)).toEqual([
        "group",
        "account",
      ])
      // The account's plan read the group's mocked outputs, so it's planned again before its apply.
      expect((calls("terragrunt-apply:plan")[2]![1] as { unit: string }).unit).toBe("account")
      expect(await screen.findByText("all up to date")).toBeInTheDocument()
    })

    it("stops the stack's apply at a unit whose plan changed, and opens it for review", async () => {
      renderStack()
      await signIn()
      fireEvent.click(await screen.findByRole("button", { name: "Plan stack" }))
      await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(2))
      unitPlans.account = { resources: [change("aws_x.other")] }
      fireEvent.click(await screen.findByRole("button", { name: "Apply stack" }))
      expect(await screen.findByText("Review this unit")).toBeInTheDocument()
      expect(screen.getByText(/Its plan changed once "group" applied/)).toBeInTheDocument()
      expect(screen.getByTestId("unit-status-account")).toHaveTextContent("Needs review")
      expect(calls("terragrunt-apply:apply").map(([, p]) => (p as { unit: string }).unit)).toEqual([
        "group",
      ])
    })

    it("plans every unit again after a stop, in the same rows", async () => {
      preflight = {
        kind: "unpushed",
        tools: TOOLS,
        message: "The clone has a change that isn't pushed.",
      }
      renderStack()
      await signIn()
      fireEvent.click(await screen.findByRole("button", { name: "Plan stack" }))
      // A stopped preflight opens its unit.
      expect(await screen.findByText("Push the changes first")).toBeInTheDocument()
      expect(calls("terragrunt-apply:plan")).toHaveLength(0)

      preflight = { kind: "ready", tools: TOOLS, inputs: {} }
      fireEvent.click(screen.getByRole("button", { name: "Plan stack" }))
      await waitFor(() => expect(calls("terragrunt-apply:plan")).toHaveLength(2))
      const group = screen.getByTestId("unit-group")
      expect(
        await within(group).findByText("1 to create", { selector: "h4 span" }),
      ).toBeInTheDocument()
      expect(
        within(group).getByRole("button", { name: /^Apply (group|account)$/ }),
      ).toBeInTheDocument()
    })

    it("says what went wrong when the stack doesn't generate", async () => {
      unitsError = "There's no terragrunt.stack.hcl in accounts/dev."
      renderStack()
      await signIn()
      fireEvent.click(await screen.findByRole("button", { name: "Plan stack" }))
      expect(await screen.findByText("Couldn't generate the stack")).toBeInTheDocument()
      expect(screen.getByText(/no terragrunt.stack.hcl in accounts\/dev/)).toBeInTheDocument()
      expect(calls("terragrunt-apply:plan")).toHaveLength(0)
    })
  })
})
