import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { ApiProvider } from "@/contexts/ApiContext"
import {
  ExecutableRegistryContext,
  type ExecutableRegistryContextValue,
} from "@/contexts/ExecutableRegistryContext.types"
import { GeneratedFilesProvider } from "@/contexts/GeneratedFilesContext"
import { IpcGitWorkTreeProvider } from "@/contexts/IpcGitWorkTreeContext"
import { IpcSessionHistoryProvider } from "@/contexts/IpcSessionHistoryContext"
import { LogsProvider } from "@/contexts/LogsContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { TestWrapper } from "@/test/test-utils"
import { makeTestApi, type TestApi } from "@/test/test-api"
import type { Executable } from "@/types/executable"
import {
  encodeTenantRows,
  TENANT_BLOCK_TITLE_OUTPUT,
  TENANT_ROWS_OUTPUT,
  type TenantRow,
} from "../../../../../../../src/domain/azure/tenantRoles.ts"
import { registerTenantRecheck } from "../../../AzureAuth/tenantRecheck"
import { useScriptExecution } from "../useScriptExecution"

// A Command or Check that names tenant roles (azureTenants) of an AzureAuth
// block: it waits for each to be ready, has them checked again just before it
// runs, and gets their tenant IDs as AZURE_TENANT_<ROLE>. The AzureAuth block
// is stood in for by the outputs it publishes, and its recheck.

const LZ = "05547fca-944c-4be0-9f4a-fac8b78fb1ab"
const BILLING = "141052b1-f3e4-49c2-91a3-dc349beb66f1"

let testApi: TestApi
let registered: Executable | null = null
const registry: ExecutableRegistryContextValue = {
  getExecutableByComponentId: () => registered,
  registryVersion: 0,
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <ApiProvider api={testApi.api}>
      <IpcSessionHistoryProvider sessionId="s1" blockStates={[]}>
        <TestWrapper>
          <ExecutableRegistryContext.Provider value={registry}>
            <GeneratedFilesProvider>
              <IpcGitWorkTreeProvider>
                <LogsProvider>{children}</LogsProvider>
              </IpcGitWorkTreeProvider>
            </GeneratedFilesProvider>
          </ExecutableRegistryContext.Provider>
        </TestWrapper>
      </IpcSessionHistoryProvider>
    </ApiProvider>
  )
}

const row = (role: string, envVar: string, status: TenantRow["status"], tenantId?: string) =>
  ({
    role,
    envVar,
    status,
    ...(tenantId ? { tenantId, name: `${role} tenant` } : {}),
  }) satisfies TenantRow

/** The outputs an AzureAuth block "azure" titled "Sign in to Azure" publishes. */
const azureOutputs = (rows: TenantRow[]) => ({
  __AUTHENTICATED: "true",
  AZURE_CONFIG_DIR: "/tmp/runbooks-azure-abc",
  [TENANT_ROWS_OUTPUT]: encodeTenantRows(rows),
  [TENANT_BLOCK_TITLE_OUTPUT]: "Sign in to Azure",
})

function renderVend(azureTenants: string[] = ["landing zone", "billing"]) {
  return renderHook(
    () => ({
      exec: useScriptExecution({
        componentId: "vend",
        command: "vend.sh",
        componentType: "command",
        azureAuthId: "azure",
        azureTenants,
      }),
      runbook: useRunbookContext(),
    }),
    { wrapper: ({ children }) => <Providers>{children}</Providers> },
  )
}

beforeEach(() => {
  testApi = makeTestApi({
    "native:set-theme": () => ({ ok: true }),
    "session:record-event": () => ({ ok: true }),
  })
  testApi.hold("exec:run")
  registered = {
    id: "e1",
    type: "inline",
    componentId: "vend",
    componentType: "command",
    contentHash: "hash",
  }
})
afterEach(() => {
  vi.useRealTimers()
})

describe("useScriptExecution — azureTenants", () => {
  it("waits until the AzureAuth block has checked the roles", () => {
    const { result } = renderVend()
    expect(result.current.exec.unmetAzureTenants).toEqual([
      'Waiting for "azure" to check the landing zone tenant',
      'Waiting for "azure" to check the billing tenant',
    ])
  })

  it("names the row to fix, and the block it is in", async () => {
    const { result } = renderVend()
    await act(async () => {
      result.current.runbook.registerOutputs(
        "azure",
        azureOutputs([
          row("landing zone", "AZURE_TENANT_LANDING_ZONE", "ready", LZ),
          row("billing", "AZURE_TENANT_BILLING", "needs_mfa", BILLING),
        ]),
      )
    })
    expect(result.current.exec.unmetAzureTenants).toEqual([
      'Sign in to billing tenant (billing) in "Sign in to Azure"',
    ])
  })

  it("says what a pending role waits for, and names a role the block doesn't declare", async () => {
    const { result } = renderVend(["landing zone", "audit"])
    await act(async () => {
      result.current.runbook.registerOutputs(
        "azure",
        azureOutputs([
          {
            ...row("landing zone", "AZURE_TENANT_LANDING_ZONE", "pending"),
            pendingOn: ["read_lz"],
          },
        ]),
      )
    })
    expect(result.current.exec.unmetAzureTenants).toEqual([
      "The landing zone tenant isn't known yet: it is set by read_lz",
      '"Sign in to Azure" declares no tenant role "audit"',
    ])
  })

  it("runs once the roles are ready, with each role's tenant ID in the env", async () => {
    const rows = [
      row("landing zone", "AZURE_TENANT_LANDING_ZONE", "ready", LZ),
      row("billing", "AZURE_TENANT_BILLING", "ready", BILLING),
      row("audit", "AZURE_TENANT_AUDIT", "not_needed"),
    ]
    const recheck = vi.fn(() => Promise.resolve(rows))
    const unregister = registerTenantRecheck("azure", recheck)
    const { result } = renderVend()
    await act(async () => {
      result.current.runbook.registerOutputs("azure", azureOutputs(rows))
    })
    expect(result.current.exec.unmetAzureTenants).toEqual([])

    await act(async () => {
      result.current.exec.execute()
    })

    expect(recheck).toHaveBeenCalledWith(["landing zone", "billing"])
    const run = testApi.callsTo("exec:run")[0]!
    expect(run.envVarsOverride).toMatchObject({
      AZURE_TENANT_LANDING_ZONE: LZ,
      AZURE_TENANT_BILLING: BILLING,
      AZURE_TENANT_AUDIT: "",
      AZURE_CONFIG_DIR: "/tmp/runbooks-azure-abc",
    })
    unregister()
  })

  it("doesn't run when a role went bad since it was last checked", async () => {
    const ready = [row("billing", "AZURE_TENANT_BILLING", "ready", BILLING)]
    const unregister = registerTenantRecheck("azure", () =>
      Promise.resolve([row("billing", "AZURE_TENANT_BILLING", "needs_mfa", BILLING)]),
    )
    const { result } = renderVend(["billing"])
    await act(async () => {
      result.current.runbook.registerOutputs("azure", azureOutputs(ready))
    })

    await act(async () => {
      result.current.exec.execute()
    })

    expect(testApi.callsTo("exec:run")).toEqual([])
    expect(result.current.exec.execError?.message).toBe(
      "An Azure tenant this block needs isn't ready",
    )
    expect(result.current.exec.execError?.details).toBe(
      'Sign in to billing tenant (billing) in "Sign in to Azure"',
    )
    unregister()
  })
})
