import { normalizeBlockId } from "@/lib/utils"
import type { TenantRow } from "../../../../../src/domain/azure/tenantRoles.ts"

type Recheck = (roles: readonly string[]) => Promise<TenantRow[]>

// Each AzureAuth block with tenant roles, by id: a Command or Check that needs
// some of them has them checked again just before it runs, and the block's
// rows show the result.
const rechecks = new Map<string, Recheck>()

/** Let blocks recheck this AzureAuth block's tenant roles. Returns the unregister. */
export function registerTenantRecheck(blockId: string, recheck: Recheck): () => void {
  const key = normalizeBlockId(blockId)
  rechecks.set(key, recheck)
  return () => {
    if (rechecks.get(key) === recheck) rechecks.delete(key)
  }
}

/**
 * Ask the AzureAuth block for a token for each of `roles`' tenants again,
 * and return its rows as they are after. Undefined when no such block is on
 * the page, or it declares no tenant roles.
 */
export function recheckTenantRoles(
  blockId: string,
  roles: readonly string[],
): Promise<TenantRow[]> | undefined {
  return rechecks.get(normalizeBlockId(blockId))?.(roles)
}
