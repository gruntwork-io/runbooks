import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { TestWrapper } from "@/test/test-utils"
import { ApiProvider } from "@/contexts/ApiContext"
import { IpcSessionHistoryProvider } from "@/contexts/IpcSessionHistoryContext"
import { useAllOutputs, useRunbookContext } from "@/contexts/useRunbook"
import { makeTestApi, type Params, type Result, type TestApi } from "@/test/test-api"
import type { AzureAuthProps } from "../types"
import type { SavedBlockState } from "../../../../../../src/domain/session/history"
import {
  decodeTenantRows,
  TENANT_ROWS_OUTPUT,
  unmetTenantRoles,
  type TenantRole,
  type TenantRow,
} from "../../../../../../src/domain/azure/tenantRoles.ts"
import { recheckTenantRoles } from "../tenantRecheck"

vi.mock("@/contexts/useSession", () => ({
  useSession: () => ({ isReady: true }),
}))

import AzureAuth from "../AzureAuth"

// AzureAuth's tenant roles: one row per tenant the runbook uses, each checked
// by asking for a token in the block's sign-in dir. The IPC surface is the
// boundary faked; the block starts signed in, restored from the session.

const LZ_TENANT = "05547fca-944c-4be0-9f4a-fac8b78fb1ab"
const BILLING_TENANT = "141052b1-f3e4-49c2-91a3-dc349beb66f1"
const CONFIG_DIR = "/tmp/runbooks-azure-abc"

const SAVED = {
  status: "signed-in",
  block: "azure",
  authType: "cli",
  principal: { name: "alice@contoso.com", objectId: "oid", type: "user", tenantId: LZ_TENANT },
  tenantId: LZ_TENANT,
  tenantName: "Contoso",
  subscriptionId: "sub-1",
  configDir: CONFIG_DIR,
  env: { AZURE_CONFIG_DIR: CONFIG_DIR, ARM_USE_CLI: "true" },
}

const TENANTS: TenantRole[] = [
  { role: "landing zone", id: "{{ .outputs.read_lz.TenantId }}" },
  { role: "billing", id: "{{ .outputs.choose_billing.BillingTenantId }}", optional: true },
]

/** What az says for each tenant: ready unless listed here. */
let tokenFor: Record<string, Result<"azure:check-tenants">["tenants"][number]["status"]>
let testApi: TestApi

beforeEach(() => {
  tokenFor = {}
  testApi = makeTestApi({
    "session:record-event": () => ({ ok: true }),
    "azure:cancel": () => ({ ok: true }),
    "azure:validate-session": () => ({ valid: true }),
    "azure:check-tenants": ({ tenantIds }: Params<"azure:check-tenants">) => ({
      tenants: tenantIds.map((tenantId) => ({
        tenantId,
        status: tokenFor[tenantId] ?? "ready",
        ...(tokenFor[tenantId] === "needs_mfa"
          ? { error: "AADSTS50076: you must use multi-factor authentication" }
          : {}),
        displayName: tenantId === LZ_TENANT ? "Contoso" : "Fabrikam Billing",
        defaultDomain: tenantId === LZ_TENANT ? "contoso.com" : "fabrikam.com",
      })),
    }),
  })
})

afterEach(() => {
  vi.useRealTimers()
})

/** Stands in for the blocks that set the tenant IDs. */
function Producer({
  id,
  outputs,
  label = `run ${id}`,
}: {
  id: string
  outputs: Record<string, string>
  label?: string
}) {
  const { registerOutputs } = useRunbookContext()
  return (
    <button type="button" onClick={() => registerOutputs(id, outputs)}>
      {label}
    </button>
  )
}

function OutputsProbe() {
  const outputs = useAllOutputs().azure?.values ?? {}
  return <pre data-testid="outputs">{JSON.stringify(outputs)}</pre>
}

const outputs = () =>
  JSON.parse(screen.getByTestId("outputs").textContent || "{}") as Record<string, string>

const row = (envVar: string) => screen.getByTestId(`azure-tenant-row-${envVar}`)

function renderBlock(props: Partial<AzureAuthProps> = {}, saved: unknown = SAVED) {
  const blockStates: SavedBlockState[] =
    saved === null ? [] : [{ blockId: "azure", kind: "auth", payload: saved }]
  return render(
    <TestWrapper>
      <ApiProvider api={testApi.api}>
        <IpcSessionHistoryProvider sessionId="s1" blockStates={blockStates}>
          <AzureAuth id="azure" detectCredentials={false} tenants={TENANTS} {...props} />
          <Producer id="read_lz" outputs={{ TenantId: LZ_TENANT }} />
          <Producer id="choose_billing" outputs={{ BillingTenantId: BILLING_TENANT }} />
          <Producer
            id="choose_billing"
            outputs={{ BillingTenantId: "" }}
            label="adopt an existing subscription"
          />
          <OutputsProbe />
        </IpcSessionHistoryProvider>
      </ApiProvider>
    </TestWrapper>,
  )
}

describe("AzureAuth tenant roles", () => {
  it("shows a role whose ID isn't known yet as pending on the block that sets it", async () => {
    renderBlock()
    await waitFor(() =>
      expect(row("AZURE_TENANT_LANDING_ZONE")).toHaveAttribute("data-status", "pending"),
    )
    expect(row("AZURE_TENANT_LANDING_ZONE")).toHaveTextContent("Pending: set by read_lz")
    expect(row("AZURE_TENANT_BILLING")).toHaveTextContent("Pending: set by choose_billing")
    expect(testApi.callsTo("azure:check-tenants")).toEqual([])
  })

  it("checks a role's tenant as soon as its ID resolves, with name, domain and ID", async () => {
    renderBlock()
    fireEvent.click(screen.getByText("run read_lz"))

    await waitFor(() =>
      expect(row("AZURE_TENANT_LANDING_ZONE")).toHaveAttribute("data-status", "ready"),
    )
    expect(testApi.callsTo("azure:check-tenants")).toEqual([
      { blockId: "azure", configDir: CONFIG_DIR, tenantIds: [LZ_TENANT] },
    ])
    const lz = row("AZURE_TENANT_LANDING_ZONE")
    expect(lz).toHaveTextContent("Contoso")
    expect(lz).toHaveTextContent("contoso.com")
    expect(lz).toHaveTextContent(LZ_TENANT)
    expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "pending")
    // Published for other blocks
    await waitFor(() => expect(outputs().AZURE_TENANT_LANDING_ZONE).toBe(LZ_TENANT))
    const rows = decodeTenantRows(outputs()[TENANT_ROWS_OUTPUT])
    expect(rows?.map((r) => [r.role, r.status])).toEqual([
      ["landing zone", "ready"],
      ["billing", "pending"],
    ])
    expect(outputs().__AUTHENTICATED).toBe("true")
  })

  it("says which tenant needs MFA, with a sign-in scoped to it", async () => {
    tokenFor[BILLING_TENANT] = "needs_mfa"
    renderBlock()
    fireEvent.click(screen.getByText("run choose_billing"))

    await waitFor(() =>
      expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "needs_mfa"),
    )
    expect(row("AZURE_TENANT_BILLING")).toHaveTextContent("Needs MFA")
    expect(row("AZURE_TENANT_BILLING")).toHaveTextContent("AADSTS50076")
    expect(screen.getByRole("button", { name: "Sign in to Fabrikam Billing" })).toBeInTheDocument()
  })

  it("marks an optional role whose ID comes out empty as not needed", async () => {
    renderBlock()
    fireEvent.click(screen.getByText("adopt an existing subscription"))
    await waitFor(() =>
      expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "not_needed"),
    )
    expect(row("AZURE_TENANT_BILLING")).toHaveTextContent("Not needed")
  })

  it("signs in to one tenant, then checks every row again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    tokenFor[BILLING_TENANT] = "needs_mfa"
    testApi.handle("azure:tenant-role-login-start", () => ({ flowId: "flow-1" }))
    testApi.handle("azure:tenant-role-login-poll", () => {
      // The sign-in did MFA: the tenant gives tokens now
      delete tokenFor[BILLING_TENANT]
      return { status: "done" }
    })
    renderBlock()
    fireEvent.click(screen.getByText("run read_lz"))
    fireEvent.click(screen.getByText("run choose_billing"))
    await waitFor(() =>
      expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "needs_mfa"),
    )
    const before = testApi.callsTo("azure:check-tenants").length

    fireEvent.click(screen.getByRole("button", { name: "Sign in to Fabrikam Billing" }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    await waitFor(() => expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "ready"))
    expect(testApi.callsTo("azure:tenant-role-login-start")).toEqual([
      {
        blockId: "azure",
        configDir: CONFIG_DIR,
        tenantId: BILLING_TENANT,
        deviceCode: false,
        restoreTenantId: LZ_TENANT,
        restoreSubscriptionId: "sub-1",
      },
    ])
    const after = testApi.callsTo("azure:check-tenants").slice(before)
    expect([...(after.at(-1)?.tenantIds ?? [])].sort()).toEqual([LZ_TENANT, BILLING_TENANT].sort())
  })

  describe("checked again before a block that needs them runs", () => {
    const BOTH: TenantRole[] = [
      { role: "landing zone", id: LZ_TENANT },
      { role: "billing", id: BILLING_TENANT },
    ]
    const NEEDED = ["landing zone", "billing"]
    /** Why a block needing both roles would wait, by the rows the block publishes. */
    const waitingFor = () =>
      unmetTenantRoles(NEEDED, decodeTenantRows(outputs()[TENANT_ROWS_OUTPUT]), '"azure"')

    async function readyBlock() {
      renderBlock({ tenants: BOTH })
      await waitFor(() => {
        expect(row("AZURE_TENANT_LANDING_ZONE")).toHaveAttribute("data-status", "ready")
        expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "ready")
      })
      await waitFor(() => expect(waitingFor()).toEqual([]))
      return testApi.hold("azure:check-tenants")
    }

    it("keeps a ready row ready while it is checked, so the block doesn't show a wait", async () => {
      const held = await readyBlock()
      let after: Promise<TenantRow[]> | undefined
      act(() => {
        after = recheckTenantRoles("azure", NEEDED)
      })
      await waitFor(() => expect(held).toHaveLength(1))

      expect(row("AZURE_TENANT_LANDING_ZONE")).toHaveAttribute("data-status", "ready")
      expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "ready")
      expect(screen.getAllByLabelText("Checking again")).toHaveLength(2)
      expect(waitingFor()).toEqual([])

      await act(async () => {
        held[0]!.resolve({
          tenants: [
            { tenantId: LZ_TENANT, status: "ready" },
            { tenantId: BILLING_TENANT, status: "ready" },
          ],
        })
        await after
      })
      expect(screen.queryByLabelText("Checking again")).not.toBeInTheDocument()
      expect(unmetTenantRoles(NEEDED, await after, '"azure"')).toEqual([])
    })

    it("returns a row that went bad, so the block says why it won't run", async () => {
      const held = await readyBlock()
      let after: Promise<TenantRow[]> | undefined
      act(() => {
        after = recheckTenantRoles("azure", ["billing"])
      })
      await waitFor(() => expect(held).toHaveLength(1))

      await act(async () => {
        held[0]!.resolve({
          tenants: [
            {
              tenantId: BILLING_TENANT,
              status: "needs_mfa",
              error: "AADSTS50076: you must use multi-factor authentication",
              displayName: "Fabrikam Billing",
            },
          ],
        })
        await after
      })

      expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "needs_mfa")
      expect(unmetTenantRoles(NEEDED, await after, '"azure"')).toEqual([
        'Sign in to Fabrikam Billing (billing) in "azure"',
      ])
      expect(waitingFor()).toEqual(['Sign in to Fabrikam Billing (billing) in "azure"'])
    })
  })

  it("checks every row of a restored session again, in its own config dir", async () => {
    renderBlock({
      tenants: [{ role: "landing zone" }, { role: "billing", id: BILLING_TENANT }],
    })
    await waitFor(() => expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "ready"))
    expect(testApi.callsTo("azure:check-tenants")[0]).toEqual({
      blockId: "azure",
      configDir: CONFIG_DIR,
      tenantIds: [LZ_TENANT, BILLING_TENANT].sort(),
    })
    // A role without an id is the tenant the block signed in to
    expect(row("AZURE_TENANT_LANDING_ZONE")).toHaveTextContent(LZ_TENANT)
  })

  it("asks for a sign-in on every row while the block has none", async () => {
    renderBlock({ tenants: [{ role: "billing", id: BILLING_TENANT }] }, null)
    await waitFor(() =>
      expect(row("AZURE_TENANT_BILLING")).toHaveAttribute("data-status", "needs_sign_in"),
    )
    expect(screen.queryByRole("button", { name: /Sign in to/ })).not.toBeInTheDocument()
    expect(testApi.callsTo("azure:check-tenants")).toEqual([])
  })

  it("reports a tenants prop that isn't a list of roles", async () => {
    renderBlock({ tenants: [{ role: "id" }] })
    await waitFor(() => expect(screen.queryByTestId("azure-tenant-rows")).not.toBeInTheDocument())
  })
})
