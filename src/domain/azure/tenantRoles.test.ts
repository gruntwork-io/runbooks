import { describe, it, expect } from "bun:test"
import {
  classifyTokenError,
  decodeTenantRows,
  encodeTenantRows,
  parseRequiredRoles,
  parseTenantRoles,
  roleEnvVar,
  tenantRoleEnv,
  unmetTenantRoles,
  type TenantRow,
} from "./tenantRoles.ts"
import { disallowedEnvVars } from "../exec/authEnv.ts"

describe("parseTenantRoles", () => {
  it("takes roles with an ID, a template, or neither", () => {
    expect(
      parseTenantRoles([
        { role: "landing zone", id: "{{ .outputs.read_lz.TenantId }}" },
        { role: "billing", id: "", optional: true, when: "vending a new subscription" },
        { role: "home", label: "Your home tenant" },
      ]),
    ).toEqual({
      ok: true,
      roles: [
        { role: "landing zone", id: "{{ .outputs.read_lz.TenantId }}" },
        { role: "billing", id: "", optional: true, when: "vending a new subscription" },
        { role: "home", label: "Your home tenant" },
      ],
    })
    expect(parseTenantRoles(undefined)).toEqual({ ok: true, roles: [] })
  })

  it("refuses what isn't a list of roles", () => {
    for (const value of [
      "billing",
      [{}],
      [{ role: "" }],
      [{ role: "x", id: 3 }],
      [{ role: "x", optional: "yes" }],
    ]) {
      expect(parseTenantRoles(value).ok).toBe(false)
    }
  })

  it("refuses two roles that would set the same env var, and the ones AzureAuth sets", () => {
    expect(parseTenantRoles([{ role: "landing zone" }, { role: "Landing-Zone" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("AZURE_TENANT_LANDING_ZONE"),
    })
    expect(parseTenantRoles([{ role: "id" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("AZURE_TENANT_ID"),
    })
  })
})

describe("parseRequiredRoles", () => {
  it("takes a list of role names, or one", () => {
    expect(parseRequiredRoles(["landing zone", "billing"])).toEqual({
      ok: true,
      roles: ["landing zone", "billing"],
    })
    expect(parseRequiredRoles("billing")).toEqual({ ok: true, roles: ["billing"] })
    expect(parseRequiredRoles([3]).ok).toBe(false)
  })
})

describe("roleEnvVar", () => {
  it("slugifies the role and upper-cases it", () => {
    expect(roleEnvVar("landing zone")).toBe("AZURE_TENANT_LANDING_ZONE")
    expect(roleEnvVar(" Billing (EA) ")).toBe("AZURE_TENANT_BILLING_EA")
  })

  it("names a var a script run may be given", () => {
    expect(disallowedEnvVars({ AZURE_TENANT_LANDING_ZONE: "x", PATH: "/bin" })).toEqual(["PATH"])
  })
})

describe("classifyTokenError", () => {
  it("tells MFA apart from no access and an ended sign-in", () => {
    expect(
      classifyTokenError(
        "AADSTS50076: Due to a configuration change made by your administrator, or because you moved to a new location, you must use multi-factor authentication to access 'x'.",
      ),
    ).toBe("needs_mfa")
    expect(
      classifyTokenError("AADSTS50079: The user is required to use multi-factor authentication."),
    ).toBe("needs_mfa")
    expect(
      classifyTokenError("AADSTS50072: User needs to enroll for second factor authentication."),
    ).toBe("needs_mfa")
    expect(
      classifyTokenError(
        "AADSTS50020: User account 'a@b.com' from identity provider 'live.com' does not exist in tenant 'Fabrikam'.",
      ),
    ).toBe("no_access")
    expect(classifyTokenError("AADSTS90002: Tenant 'x' not found.")).toBe("no_access")
    expect(
      classifyTokenError("AADSTS700082: The refresh token has expired due to inactivity."),
    ).toBe("needs_sign_in")
    expect(classifyTokenError("Please run 'az login' to setup account.")).toBe("needs_sign_in")
    expect(classifyTokenError("HTTPSConnectionPool: Max retries exceeded")).toBe("error")
  })
})

const row = (patch: Partial<TenantRow> & Pick<TenantRow, "role" | "status">): TenantRow => ({
  envVar: roleEnvVar(patch.role),
  ...patch,
})

describe("unmetTenantRoles", () => {
  const block = '"Sign in to Azure"'

  it("lets ready and not-needed roles through", () => {
    expect(
      unmetTenantRoles(
        ["landing zone", "billing"],
        [
          row({ role: "landing zone", status: "ready", tenantId: "t1" }),
          row({ role: "billing", status: "not_needed" }),
        ],
        block,
      ),
    ).toEqual([])
  })

  it("names the row to fix, by its tenant and role", () => {
    expect(
      unmetTenantRoles(
        ["billing", "landing zone", "audit"],
        [
          row({ role: "billing", status: "needs_mfa", tenantId: "t2", name: "Fabrikam" }),
          row({ role: "landing zone", status: "no_access", tenantId: "t1" }),
        ],
        block,
      ),
    ).toEqual([
      'Sign in to Fabrikam (billing) in "Sign in to Azure"',
      'The sign-in in "Sign in to Azure" has no access to t1 (landing zone). Sign in with an account that does.',
      '"Sign in to Azure" declares no tenant role "audit"',
    ])
  })

  it("matches roles however they're spelled", () => {
    expect(
      unmetTenantRoles(
        ["Landing-Zone"],
        [row({ role: "landing zone", status: "ready", tenantId: "t" })],
        block,
      ),
    ).toEqual([])
  })

  it("waits for a block that hasn't published its rows", () => {
    expect(unmetTenantRoles(["billing"], undefined, block)).toEqual([
      'Waiting for "Sign in to Azure" to check the billing tenant',
    ])
  })
})

describe("tenantRoleEnv", () => {
  it("gives each role's tenant ID, and an empty one for a role not needed or pending", () => {
    const rows = [
      row({ role: "landing zone", status: "ready", tenantId: "t1" }),
      row({ role: "billing", status: "not_needed" }),
      row({ role: "audit", status: "pending" }),
    ]
    expect(tenantRoleEnv(decodeTenantRows(encodeTenantRows(rows)))).toEqual({
      AZURE_TENANT_LANDING_ZONE: "t1",
      AZURE_TENANT_BILLING: "",
      AZURE_TENANT_AUDIT: "",
    })
  })
})
