import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useApi } from "@/contexts/ApiContext"
import { extractTemplateDependenciesFromString } from "@/lib/extractTemplateDependencies"
import { resolveTemplateReferences, type TemplateContext } from "@/lib/templateUtils"
import { normalizeBlockId } from "@/lib/utils"
import type { OutputValues } from "@/lib/outputValues"
import {
  encodeTenantRows,
  roleEnvVar,
  sameRole,
  TENANT_BLOCK_TITLE_OUTPUT,
  TENANT_ROWS_OUTPUT,
  type TenantRole,
  type TenantRow,
  type TenantStatus,
} from "../../../../../../src/domain/azure/tenantRoles.ts"
import type { AzureSignInInfo } from "../types"
import { registerTenantRecheck } from "../tenantRecheck"

/** Where a role's tenant ID stands before any token is asked for. */
export interface ResolvedRole {
  readonly role: TenantRole
  /** The tenant ID, once it is known. */
  readonly tenantId?: string | undefined
  /** The blocks, or inputs, the ID waits for; empty when it waits for nothing. */
  readonly pendingOn: readonly string[]
  readonly notNeeded: boolean
}

/**
 * Resolve each role's tenant ID against the runbook's values. A role without
 * an `id` is the tenant the block signs in to. An ID that reads a block output
 * or input that has no value yet is pending on it. An optional role whose ID
 * comes out empty isn't needed in this run.
 */
export function resolveTenantRoles(
  roles: readonly TenantRole[],
  ctx: TemplateContext,
  signedInTenantId: string | undefined,
  blockName: (blockId: string) => string = (blockId) => blockId,
): ResolvedRole[] {
  return roles.map((role) => {
    if (role.id === undefined) {
      return signedInTenantId
        ? { role, tenantId: signedInTenantId, pendingOn: [], notNeeded: false }
        : { role, pendingOn: ["the sign-in below"], notNeeded: false }
    }
    const pendingOn: string[] = []
    for (const dep of extractTemplateDependenciesFromString(role.id)) {
      if (dep.type === "output") {
        if (ctx.outputs[normalizeBlockId(dep.blockId)]?.[dep.outputName] === undefined) {
          const name = blockName(dep.blockId)
          if (!pendingOn.includes(name)) pendingOn.push(name)
        }
      } else {
        const value = ctx.inputs[dep.name.split(".")[0]!]
        if (value === undefined || value === null || value === "") {
          pendingOn.push(`the ${dep.name} input`)
        }
      }
    }
    if (pendingOn.length > 0) return { role, pendingOn, notNeeded: false }
    const tenantId = resolveTemplateReferences(role.id, ctx).trim()
    if (tenantId === "") return { role, pendingOn: [], notNeeded: !!role.optional }
    return { role, tenantId, pendingOn: [], notNeeded: false }
  })
}

interface Check {
  readonly status: Exclude<TenantStatus, "pending" | "not_needed">
  readonly error?: string | undefined
  /** Asked again; `status` is the last answer until the new one lands. */
  readonly rechecking?: boolean | undefined
  readonly name?: string | undefined
  readonly domain?: string | undefined
}

const tenantKey = (tenantId: string) => tenantId.trim().toLowerCase()

/** The rows the block shows and publishes, from the resolved roles and the checks made. */
export function tenantRows(
  resolved: readonly ResolvedRole[],
  checks: ReadonlyMap<string, Check>,
  signedIn: boolean,
): TenantRow[] {
  return resolved.map(({ role, tenantId, pendingOn, notNeeded }) => {
    const base = {
      role: role.role,
      ...(role.label ? { label: role.label } : {}),
      ...(role.when ? { when: role.when } : {}),
      envVar: roleEnvVar(role.role),
    }
    if (notNeeded) return { ...base, status: "not_needed" as const }
    if (!tenantId) {
      return { ...base, status: "pending" as const, ...(pendingOn.length ? { pendingOn } : {}) }
    }
    const check = checks.get(tenantKey(tenantId))
    return {
      ...base,
      tenantId,
      ...(check?.name ? { name: check.name } : {}),
      ...(check?.domain ? { domain: check.domain } : {}),
      status: signedIn ? (check?.status ?? "checking") : ("needs_sign_in" as const),
      ...(signedIn && check?.error ? { error: check.error } : {}),
      ...(signedIn && check?.rechecking ? { rechecking: true } : {}),
    }
  })
}

/** The outputs that publish the rows: their tenant IDs, and the rows for other blocks. */
export function tenantRoleOutputs(rows: readonly TenantRow[], title: string): OutputValues {
  const outputs: OutputValues = {
    [TENANT_ROWS_OUTPUT]: encodeTenantRows(rows),
    [TENANT_BLOCK_TITLE_OUTPUT]: title,
  }
  for (const row of rows) {
    if (row.tenantId && row.status !== "not_needed") outputs[row.envVar] = row.tenantId
  }
  return outputs
}

interface UseTenantRolesOptions {
  blockId: string
  roles: readonly TenantRole[]
  templateCtx: TemplateContext
  /** The block's sign-in, with the dir it is in; null while it has none. */
  signIn: (AzureSignInInfo & { configDir: string }) | null
  /** Changes with every new sign-in of the block, so all rows are checked again. */
  signInVersion: number
  blockName?: (blockId: string) => string
}

const POLL_INTERVAL_MS = 2000

/**
 * The block's tenant roles: each one's tenant, and whether the block's
 * sign-in gets a token for it. A row is checked when its tenant ID becomes
 * known, and every row again after any sign-in.
 */
export function useTenantRoles({
  blockId,
  roles,
  templateCtx,
  signIn,
  signInVersion,
  blockName,
}: UseTenantRolesOptions) {
  const api = useApi()
  const resolved = resolveTenantRoles(roles, templateCtx, signIn?.tenantId, blockName)
  const [checks, setChecks] = useState<ReadonlyMap<string, Check>>(new Map())
  const checksRef = useRef<ReadonlyMap<string, Check>>(checks)
  const [roleSignIn, setRoleSignIn] = useState<{
    role: string
    tenantId: string
    deviceCode?: { verificationUri: string; userCode: string } | undefined
  } | null>(null)
  const [roleSignInError, setRoleSignInError] = useState<{ role: string; error: string } | null>(
    null,
  )
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flowRef = useRef(0)
  const checkSeqRef = useRef(0)
  // The latest check of each tenant: an older answer that lands after it is dropped
  const latestCheckRef = useRef(new Map<string, number>())

  const configDir = signIn?.configDir
  const updateChecks = (next: ReadonlyMap<string, Check>) => {
    checksRef.current = next
    setChecks(next)
  }

  /** Ask for a token for each of the tenants, and keep what each needs. */
  async function check(tenantIds: readonly string[], dir: string): Promise<void> {
    const ids = [...new Set(tenantIds.map(tenantKey))].filter(Boolean)
    if (ids.length === 0) return
    const seq = ++checkSeqRef.current
    for (const id of ids) latestCheckRef.current.set(id, seq)
    // A tenant with an answer keeps it while it is asked again: a ready row
    // stays ready, and blocks that need it don't flash a waiting warning
    const checking = new Map(checksRef.current)
    for (const id of ids) {
      const last = checking.get(id)
      checking.set(
        id,
        last && last.status !== "checking"
          ? { ...last, rechecking: true }
          : { ...last, status: "checking" },
      )
    }
    updateChecks(checking)
    const answers = new Map<string, Check>()
    try {
      const result = await api.invoke("azure:check-tenants", {
        blockId,
        configDir: dir,
        tenantIds: ids,
      })
      if (result.ended || result.cliMissing) {
        const error = result.cliMissing
          ? "The Azure CLI isn't installed, or isn't on your PATH."
          : "The sign-in ended. Sign in again."
        for (const id of ids) {
          answers.set(id, { status: result.ended ? "needs_sign_in" : "error", error })
        }
      } else {
        for (const tenant of result.tenants) {
          answers.set(tenantKey(tenant.tenantId), {
            status: tenant.status,
            ...(tenant.error ? { error: tenant.error } : {}),
            ...(tenant.displayName ? { name: tenant.displayName } : {}),
            ...(tenant.defaultDomain ? { domain: tenant.defaultDomain } : {}),
          })
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      for (const id of ids) answers.set(id, { status: "error", error })
    }
    const next = new Map(checksRef.current)
    for (const id of ids) {
      if (latestCheckRef.current.get(id) !== seq) continue
      const answer = answers.get(id)
      const last = next.get(id)
      if (answer) next.set(id, answer)
      else if (last?.rechecking) next.set(id, { ...last, rechecking: false })
    }
    updateChecks(next)
  }

  const resolvedIds = resolved.flatMap((r) => (r.tenantId ? [tenantKey(r.tenantId)] : []))
  const idsKey = [...new Set(resolvedIds)].sort().join(",")
  const signInKey = signIn ? `${signIn.configDir}|${signInVersion}` : ""
  const checkedSignInRef = useRef("")

  // Every row again after a sign-in; a row whose ID is newly known, at once.
  const runChecks = useEffectEvent((all: boolean) => {
    if (!configDir) return
    const ids = idsKey ? idsKey.split(",") : []
    const due = all ? ids : ids.filter((id) => !checksRef.current.has(id))
    if (all) updateChecks(new Map())
    void check(due, configDir)
  })
  useEffect(() => {
    if (!signInKey) {
      checkedSignInRef.current = ""
      return
    }
    const all = checkedSignInRef.current !== signInKey
    checkedSignInRef.current = signInKey
    runChecks(all)
  }, [signInKey, idsKey])

  /** Check the roles' tenants again (all of them with none named), and return the rows after. */
  const recheck = useEffectEvent(async (names: readonly string[]): Promise<TenantRow[]> => {
    const picked = names.length
      ? resolved.filter((r) => names.some((name) => sameRole(name, r.role.role)))
      : resolved
    const ids = picked.flatMap((r) => (r.tenantId ? [r.tenantId] : []))
    if (configDir) await check(ids, configDir)
    return tenantRows(resolved, checksRef.current, !!configDir)
  })

  useEffect(() => {
    if (roles.length === 0) return
    return registerTenantRecheck(blockId, (names) => recheck(names))
  }, [blockId, roles.length])

  function stopPolling() {
    flowRef.current++
    if (pollRef.current) clearTimeout(pollRef.current)
    pollRef.current = null
  }

  useEffect(
    () => () => {
      flowRef.current++
      if (pollRef.current) clearTimeout(pollRef.current)
    },
    [],
  )

  /** Sign in to one role's tenant, in the block's sign-in, then check every row again. */
  async function signInToRole(roleName: string) {
    const row = resolved.find((r) => sameRole(r.role.role, roleName))
    if (!signIn || !row?.tenantId) return
    stopPolling()
    const flow = flowRef.current
    const dir = signIn.configDir
    setRoleSignInError(null)
    setRoleSignIn({ role: row.role.role, tenantId: row.tenantId })
    const finish = (error?: string) => {
      if (flowRef.current !== flow) return
      setRoleSignIn(null)
      if (error) setRoleSignInError({ role: row.role.role, error })
      // Signing in to one tenant can change what the others give
      updateChecks(new Map())
      void check(resolvedIds, dir)
    }
    try {
      const started = await api.invoke("azure:tenant-role-login-start", {
        blockId,
        configDir: dir,
        tenantId: row.tenantId,
        deviceCode: signIn.authType === "device_code",
        restoreTenantId: signIn.tenantId,
        ...(signIn.subscriptionId ? { restoreSubscriptionId: signIn.subscriptionId } : {}),
      })
      if (flowRef.current !== flow) return
      if (!started.flowId) return finish(started.error ?? "Couldn't start az login")
      const flowId = started.flowId
      const poll = async () => {
        try {
          const data = await api.invoke("azure:tenant-role-login-poll", { flowId })
          if (flowRef.current !== flow) return
          if (data.status === "pending") {
            if (data.verificationUri && data.userCode) {
              const deviceCode = { verificationUri: data.verificationUri, userCode: data.userCode }
              setRoleSignIn((current) => current && { ...current, deviceCode })
            }
            pollRef.current = setTimeout(() => void poll(), POLL_INTERVAL_MS)
            return
          }
          finish(data.status === "failed" ? data.error : undefined)
        } catch (err) {
          finish(err instanceof Error ? err.message : String(err))
        }
      }
      pollRef.current = setTimeout(() => void poll(), POLL_INTERVAL_MS / 2)
    } catch (err) {
      finish(err instanceof Error ? err.message : String(err))
    }
  }

  function cancelRoleSignIn() {
    stopPolling()
    setRoleSignIn(null)
    void api.invoke("azure:cancel", { blockId }).catch(() => {})
  }

  const rows = tenantRows(resolved, checks, !!configDir)
  return {
    rows,
    roleSignIn,
    roleSignInError,
    checking: rows.some((row) => row.status === "checking" || row.rechecking),
    signInToRole: (role: string) => void signInToRole(role),
    cancelRoleSignIn,
    recheckAll: () => {
      if (configDir) void check(resolvedIds, configDir)
    },
  }
}
