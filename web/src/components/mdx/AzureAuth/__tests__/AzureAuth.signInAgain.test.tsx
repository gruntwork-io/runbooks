import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { TestWrapper } from "@/test/test-utils"
import { ApiProvider } from "@/contexts/ApiContext"

vi.mock("@/contexts/useSession", () => ({
  useSession: () => ({ isReady: true }),
}))

import AzureAuth from "../AzureAuth"

// A detected az login whose tenant wants MFA: the form signs in to that
// tenant, and Check again goes back to the az login once it works.

type Api = Parameters<typeof ApiProvider>[0]["api"]
type InvokeImpl = (channel: string, params?: Record<string, unknown>) => unknown

const LZ = "05547fca-944c-4be0-9f4a-fac8b78fb1ab"
const BILLING = "141052b1-f3e4-49c2-91a3-dc349beb66f1"

const TENANTS = [
  { tenantId: LZ, displayName: "LZ Testing", defaultDomain: "lztesting.onmicrosoft.com" },
  { tenantId: BILLING, displayName: "Billing" },
]

const MFA_ERROR =
  "AADSTS50076: Due to a configuration change made by your administrator, or because you moved to a new location, you must use multi-factor authentication to access 'LZ'."

const NEEDS_MFA = {
  found: false,
  error: MFA_ERROR,
  tenantId: LZ,
  tenants: TENANTS,
  mfaRequired: true,
}

const PRINCIPAL = { name: "alice@contoso.com", objectId: "oid", type: "user", tenantId: BILLING }

const AUTHENTICATED = {
  status: "authenticated",
  authType: "cli",
  principal: { ...PRINCIPAL, tenantId: LZ },
  tenantId: LZ,
  tenantName: "LZ Testing",
  configDir: "/tmp/runbooks-azure-1",
  env: { AZURE_CONFIG_DIR: "/tmp/runbooks-azure-1", AZURE_TENANT_ID: LZ, ARM_USE_CLI: "true" },
}

function renderBlock(impl: InvokeImpl) {
  const invoke = vi.fn(async (channel: string, params?: Record<string, unknown>) =>
    channel === "azure:cancel" ? { ok: true } : impl(channel, params),
  )
  const api = { invoke, on: () => () => {} } as unknown as Api
  render(
    <TestWrapper>
      <ApiProvider api={api}>
        <AzureAuth id="azure" detectCredentials={["cli"]} />
      </ApiProvider>
    </TestWrapper>,
  )
  return invoke
}

describe("AzureAuth — an az login that needs MFA", () => {
  it("fills the tenant field with its tenant, says to sign in there with MFA, and signs in to it", async () => {
    const invoke = renderBlock((channel) => {
      if (channel === "azure:detect") return NEEDS_MFA
      if (channel === "azure:login-start") return { flowId: "f1" }
      if (channel === "azure:login-poll") return AUTHENTICATED
      throw new Error(`unexpected ${channel}`)
    })

    expect(await screen.findByTestId("azure-mfa-hint")).toHaveTextContent(
      "Sign in to LZ Testing with multi-factor authentication below.",
    )
    expect((screen.getByLabelText("Tenant ID") as HTMLInputElement).value).toBe(LZ)
    expect(screen.getByText(/Tenant to sign in to/)).toBeInTheDocument()
    expect(screen.getByTestId("tenant-field-chosen")).toHaveTextContent(
      `LZ Testing · lztesting.onmicrosoft.com (${LZ})`,
    )
    const choices = [...document.querySelectorAll("datalist option")].map((o) => [
      (o as HTMLOptionElement).value,
      o.textContent,
    ])
    expect(choices).toEqual([
      [LZ, `LZ Testing · lztesting.onmicrosoft.com (${LZ})`],
      [BILLING, `Billing (${BILLING})`],
    ])

    fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }))
    await screen.findByText("✓ Signed in to Azure", {}, { timeout: 4000 })
    expect(invoke).toHaveBeenCalledWith("azure:login-start", {
      blockId: "azure",
      deviceCode: false,
      tenantId: LZ,
    })
    expect(invoke).toHaveBeenCalledWith("azure:login-poll", { flowId: "f1", tenantId: LZ })
  })

  it("signs in to the tenant the user chose instead", async () => {
    const invoke = renderBlock((channel) => {
      if (channel === "azure:detect") return NEEDS_MFA
      if (channel === "azure:login-start") return { flowId: "f1" }
      if (channel === "azure:login-poll") return { status: "pending" }
      throw new Error(`unexpected ${channel}`)
    })
    const field = (await screen.findByLabelText("Tenant ID")) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe(LZ))
    fireEvent.change(field, { target: { value: BILLING } })
    fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("azure:login-start", {
        blockId: "azure",
        deviceCode: false,
        tenantId: BILLING,
      }),
    )
  })

  it("goes back to the az login on Check again after a new sign-in failed", async () => {
    let detects = 0
    renderBlock((channel) => {
      if (channel === "azure:detect") {
        detects++
        return detects === 1
          ? NEEDS_MFA
          : { found: true, source: "cli", principalName: "alice", tenantId: LZ, tenants: TENANTS }
      }
      if (channel === "azure:login-start") return { flowId: "f1" }
      if (channel === "azure:login-poll") return { status: "failed", error: MFA_ERROR }
      if (channel === "azure:confirm-detected") return AUTHENTICATED
      throw new Error(`unexpected ${channel}`)
    })

    fireEvent.click(await screen.findByRole("button", { name: "Sign in with browser" }))
    expect(await screen.findByRole("alert", {}, { timeout: 4000 })).toHaveTextContent(
      "Authentication failed",
    )

    fireEvent.click(screen.getByRole("button", { name: "Check again" }))
    await screen.findByText("Existing Azure sign-in found")
    expect(screen.queryByRole("alert")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Use this sign-in" }))
    await screen.findByText("✓ Signed in to Azure")
  })

  it("shows it is checking again while a new sign-in failed", async () => {
    let detects = 0
    let finishSecondDetect: (value: unknown) => void = () => {}
    renderBlock((channel) => {
      if (channel === "azure:detect") {
        detects++
        if (detects === 1) return NEEDS_MFA
        return new Promise((resolve) => {
          finishSecondDetect = resolve
        })
      }
      if (channel === "azure:login-start") return { flowId: "f1" }
      if (channel === "azure:login-poll") return { status: "failed", error: MFA_ERROR }
      throw new Error(`unexpected ${channel}`)
    })

    fireEvent.click(await screen.findByRole("button", { name: "Sign in with browser" }))
    await screen.findByRole("alert", {}, { timeout: 4000 })
    fireEvent.click(screen.getByRole("button", { name: "Check again" }))
    expect(await screen.findByText("Checking for an existing Azure sign-in...")).toBeInTheDocument()
    finishSecondDetect(NEEDS_MFA)
    expect(await screen.findByTestId("azure-mfa-hint")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Sign in with browser" })).toBeEnabled()
  })
})

describe("AzureAuth — the tenant picker after a new sign-in", () => {
  it("opens on the tenant the sign-in was for, and names each tenant with its ID", async () => {
    renderBlock((channel) => {
      if (channel === "azure:detect") return NEEDS_MFA
      if (channel === "azure:login-start") return { flowId: "f1" }
      if (channel === "azure:login-poll") {
        return {
          status: "select_context",
          authType: "cli",
          // A token came from Billing first; the sign-in was for LZ.
          principal: PRINCIPAL,
          defaultTenantId: LZ,
          tenants: [TENANTS[1], TENANTS[0]],
          subscriptions: [
            { id: "sub-1", name: "LZ Sub", tenantId: LZ, isDefault: true, tenantLevel: false },
            { id: "sub-2", name: "Bill", tenantId: BILLING, isDefault: false, tenantLevel: false },
          ],
        }
      }
      throw new Error(`unexpected ${channel}`)
    })

    fireEvent.click(await screen.findByRole("button", { name: "Sign in with browser" }))
    await screen.findByTestId("azure-context-picker", {}, { timeout: 4000 })
    const tenant = screen.getByLabelText("Tenant") as HTMLSelectElement
    expect(tenant.value).toBe(LZ)
    expect(tenant.selectedOptions[0]!.textContent).toBe(
      `LZ Testing · lztesting.onmicrosoft.com (${LZ})`,
    )
    expect((screen.getByLabelText("Subscription") as HTMLSelectElement).value).toBe("sub-1")
  })
})
