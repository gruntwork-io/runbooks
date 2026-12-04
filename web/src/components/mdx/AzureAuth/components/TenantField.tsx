import { useId } from "react"
import type { AzureTenant } from "../types"
import { tenantLabel } from "../utils"

interface TenantFieldProps {
  value: string
  onChange: (value: string) => void
  pinned?: string | undefined
  disabled?: boolean
  required?: boolean
  hint?: string
  /** Tenants to offer; the user can still type any tenant ID or domain. */
  tenants?: AzureTenant[]
  /** The field's label, in place of "Tenant ID". */
  label?: string
}

const INPUT_CLASSES =
  "w-full px-3 py-2 border border-input rounded-md bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-ring font-mono text-sm placeholder-muted-foreground disabled:opacity-60"

export function TenantField({
  value,
  onChange,
  pinned,
  disabled,
  required,
  hint,
  tenants = [],
  label = "Tenant ID",
}: TenantFieldProps) {
  const listId = useId()
  const shown = (pinned ?? value).trim().toLowerCase()
  const chosen = tenants.find(
    (t) => t.tenantId === shown || t.defaultDomain?.toLowerCase() === shown,
  )
  return (
    <div>
      <label className="block text-sm font-medium text-foreground mb-1">
        {label}
        {required ? <span className="text-destructive"> *</span> : " (optional)"}
      </label>
      <input
        type="text"
        aria-label="Tenant ID"
        value={pinned ?? value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="00000000-0000-0000-0000-000000000000 or contoso.onmicrosoft.com"
        className={INPUT_CLASSES}
        disabled={disabled || pinned !== undefined}
        {...(tenants.length > 0 ? { list: listId } : {})}
      />
      {tenants.length > 0 && (
        <datalist id={listId}>
          {tenants.map((tenant) => (
            <option key={tenant.tenantId} value={tenant.tenantId}>
              {tenantLabel(tenant)}
            </option>
          ))}
        </datalist>
      )}
      {chosen && (
        <p className="text-xs text-foreground mt-1" data-testid="tenant-field-chosen">
          {tenantLabel(chosen)}
        </p>
      )}
      {hint && <p className="text-xs text-muted-foreground mt-1">{hint}</p>}
    </div>
  )
}

export { INPUT_CLASSES }
