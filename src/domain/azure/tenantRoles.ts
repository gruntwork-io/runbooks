/**
 * Tenant roles: the Azure tenants a runbook needs, by what each is for. An
 * <AzureAuth> block declares them with its `tenants` prop, and a Command or
 * Check names the ones it needs with `azureTenants`. A role's tenant ID can
 * be a template that a block earlier in the runbook fills in.
 *
 * The renderer bundles this module, so it must stay free of Node.js imports.
 */

export interface TenantRole {
  /** What the tenant is for, e.g. "landing zone" or "billing". */
  readonly role: string
  /** The tenant ID or domain, or a template that resolves to one. */
  readonly id?: string | undefined
  /** Shown in place of the role. */
  readonly label?: string | undefined
  /** An empty ID means this run doesn't need the tenant. */
  readonly optional?: boolean | undefined
  /** When the runbook needs the tenant, in words, e.g. "vending a new subscription". */
  readonly when?: string | undefined
}

/**
 * Where a role's tenant stands. Only `ready` and `not_needed` let a block
 * that needs the role run.
 *
 * - ready: a token was obtained for the tenant
 * - needs_sign_in: the sign-in has no token for it, or one that expired
 * - needs_mfa: the tenant wants multi-factor authentication first
 * - no_access: the signed-in account isn't in the tenant, or is refused
 * - error: the check itself failed (network, az), so the status is unknown
 * - pending: the tenant ID isn't known yet
 * - not_needed: an optional role whose ID is empty
 * - checking: a token is being requested
 */
export type TenantStatus =
  | "ready"
  | "needs_sign_in"
  | "needs_mfa"
  | "no_access"
  | "error"
  | "pending"
  | "not_needed"
  | "checking"

/** A role as the AzureAuth block shows it, and publishes it to other blocks. */
export interface TenantRow {
  readonly role: string
  readonly label?: string | undefined
  /** The env var the tenant ID goes to: AZURE_TENANT_<ROLE>. */
  readonly envVar: string
  readonly tenantId?: string | undefined
  readonly name?: string | undefined
  readonly domain?: string | undefined
  readonly status: TenantStatus
  /** Why the token request failed. */
  readonly error?: string | undefined
  /**
   * A token is being asked for again. The status is still the last answer
   * until the new one lands, so a routine check doesn't hold up other blocks.
   */
  readonly rechecking?: boolean | undefined
  /** The blocks or inputs a pending ID waits for. */
  readonly pendingOn?: readonly string[] | undefined
  readonly when?: string | undefined
}

/** The output an AzureAuth block publishes its rows in, as JSON. */
export const TENANT_ROWS_OUTPUT = "__AZURE_TENANTS"
/** The output an AzureAuth block publishes its title in, for blocked reasons. */
export const TENANT_BLOCK_TITLE_OUTPUT = "__AZURE_TITLE"

/** Env var names a role can't take: AzureAuth sets these itself. */
const RESERVED_SLUGS = new Set(["ID", "NAME"])

/** "landing zone" → "LANDING_ZONE". */
export function roleSlug(role: string): string {
  return role
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

/** The env var a role's tenant ID reaches scripts in. */
export const roleEnvVar = (role: string) => `AZURE_TENANT_${roleSlug(role)}`

/** The same role, however it's spelled: "Landing zone" is "landing-zone". */
export const sameRole = (a: string, b: string) => roleSlug(a) === roleSlug(b)

export type ParsedTenantRoles =
  | { readonly ok: true; readonly roles: readonly TenantRole[] }
  | { readonly ok: false; readonly error: string }

const optionalString = (value: unknown) => value === undefined || typeof value === "string"

/** Check a `tenants` prop as the runbook gives it. An absent prop is no roles. */
export function parseTenantRoles(value: unknown): ParsedTenantRoles {
  if (value === undefined) return { ok: true, roles: [] }
  const shape =
    "tenants must be an array of { role, id?, label?, optional?, when? } objects, with role a non-empty string"
  if (!Array.isArray(value)) return { ok: false, error: shape }
  const roles: TenantRole[] = []
  const seen = new Map<string, string>()
  for (const entry of value as unknown[]) {
    if (typeof entry !== "object" || entry === null) return { ok: false, error: shape }
    const { role, id, label, optional, when } = entry as Record<string, unknown>
    if (typeof role !== "string" || roleSlug(role) === "") return { ok: false, error: shape }
    if (!optionalString(id) || !optionalString(label) || !optionalString(when)) {
      return { ok: false, error: shape }
    }
    if (optional !== undefined && typeof optional !== "boolean") {
      return { ok: false, error: shape }
    }
    const slug = roleSlug(role)
    if (RESERVED_SLUGS.has(slug)) {
      return {
        ok: false,
        error: `tenants: the role "${role}" would set AZURE_TENANT_${slug}, which AzureAuth sets itself. Name it something else.`,
      }
    }
    const clash = seen.get(slug)
    if (clash !== undefined) {
      return {
        ok: false,
        error: `tenants: the roles "${clash}" and "${role}" both set AZURE_TENANT_${slug}. Give each role its own name.`,
      }
    }
    seen.set(slug, role)
    roles.push({
      role,
      ...(typeof id === "string" ? { id } : {}),
      ...(typeof label === "string" && label.trim() ? { label } : {}),
      ...(optional ? { optional: true } : {}),
      ...(typeof when === "string" && when.trim() ? { when } : {}),
    })
  }
  return { ok: true, roles }
}

/** Check an `azureTenants` prop. An absent prop needs no roles. */
export function parseRequiredRoles(
  value: unknown,
): { ok: true; roles: readonly string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, roles: [] }
  if (typeof value === "string" && value.trim()) return { ok: true, roles: [value] }
  if (
    Array.isArray(value) &&
    value.every((role) => typeof role === "string" && roleSlug(role) !== "")
  ) {
    return { ok: true, roles: value as string[] }
  }
  return { ok: false, error: "azureTenants must be a list of tenant role names" }
}

// Entra errors, by what fixes them. AADSTS codes are documented at
// https://learn.microsoft.com/entra/identity-platform/reference-error-codes
const MFA = /\bAADSTS(50072|50074|50076|50078|50079|50158)\b/
const SIGN_IN =
  /\bAADSTS(50132|50173|65001|70043|700082|500133)\b|Interactive authentication is needed|az login|not logged in|No subscription found|refresh token has expired|Please run 'az login'/i
const NO_ACCESS =
  /\bAADSTS(50020|50034|50053|50057|50059|50128|53003|90002|500011|530003|530032)\b|does not exist in tenant|not found in the directory/i

/** What fixes a failed token request, from az's error. */
export function classifyTokenError(
  message: string,
): "needs_sign_in" | "needs_mfa" | "no_access" | "error" {
  if (MFA.test(message)) return "needs_mfa"
  if (NO_ACCESS.test(message)) return "no_access"
  if (SIGN_IN.test(message)) return "needs_sign_in"
  return "error"
}

/** Whether signing in to the role's tenant could fix it. */
export const signInFixes = (status: TenantStatus) =>
  status === "needs_sign_in" || status === "needs_mfa" || status === "error"

export function tenantStatusLabel(status: TenantStatus): string {
  switch (status) {
    case "ready":
      return "Ready"
    case "needs_sign_in":
      return "Needs sign-in"
    case "needs_mfa":
      return "Needs MFA"
    case "no_access":
      return "No access"
    case "error":
      return "Couldn't check"
    case "pending":
      return "Pending"
    case "not_needed":
      return "Not needed"
    case "checking":
      return "Checking..."
  }
}

/** How a row names its tenant: its name, else its domain, else its ID. */
export const rowTenantName = (row: TenantRow) =>
  row.name ?? row.domain ?? row.tenantId ?? row.label ?? row.role

/** Rows as published in TENANT_ROWS_OUTPUT. */
export const encodeTenantRows = (rows: readonly TenantRow[]) => JSON.stringify(rows)

export function decodeTenantRows(value: string | undefined): TenantRow[] | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? (parsed as TenantRow[]) : undefined
  } catch {
    return undefined
  }
}

/**
 * Why a block that needs `required` roles from an AzureAuth block can't run
 * yet, one sentence each; empty when every role is ready or not needed.
 * `rows` is undefined when the AzureAuth block hasn't published any.
 */
export function unmetTenantRoles(
  required: readonly string[],
  rows: readonly TenantRow[] | undefined,
  authBlock: string,
): string[] {
  const reasons: string[] = []
  for (const role of required) {
    const row = rows?.find((candidate) => sameRole(candidate.role, role))
    if (!rows) {
      reasons.push(`Waiting for ${authBlock} to check the ${role} tenant`)
      continue
    }
    if (!row) {
      reasons.push(`${authBlock} declares no tenant role "${role}"`)
      continue
    }
    if (row.status === "ready" || row.status === "not_needed") continue
    const what = row.label ?? row.role
    switch (row.status) {
      case "pending":
        reasons.push(
          row.pendingOn && row.pendingOn.length > 0
            ? `The ${what} tenant isn't known yet: it is set by ${row.pendingOn.join(", ")}`
            : `The ${what} tenant isn't known yet`,
        )
        break
      case "checking":
        reasons.push(`Checking the sign-in to ${rowTenantName(row)} (${what}) in ${authBlock}`)
        break
      case "no_access":
        reasons.push(
          `The sign-in in ${authBlock} has no access to ${rowTenantName(row)} (${what}). Sign in with an account that does.`,
        )
        break
      case "needs_sign_in":
      case "needs_mfa":
      case "error":
        reasons.push(`Sign in to ${rowTenantName(row)} (${what}) in ${authBlock}`)
        break
    }
  }
  return reasons
}

/** The env vars a block gets for the roles' tenant IDs: AZURE_TENANT_<ROLE>. */
export function tenantRoleEnv(rows: readonly TenantRow[] | undefined): Record<string, string> {
  const env: Record<string, string> = {}
  for (const row of rows ?? []) {
    if (row.tenantId && row.status !== "not_needed") env[row.envVar] = row.tenantId
    else env[row.envVar] = ""
  }
  return env
}
