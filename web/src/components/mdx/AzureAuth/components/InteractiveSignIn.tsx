import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DeviceCodePrompt } from "./DeviceCodePrompt"
import type { AzureTenant } from "../types"
import { TenantField } from "./TenantField"

interface InteractiveSignInProps {
  deviceCodeFlow: boolean
  authenticating: boolean
  tenantId: string
  setTenantId: (value: string) => void
  pinnedTenantId?: string | undefined
  /** The tenants the Azure CLI knows, offered in the tenant field. */
  tenants?: AzureTenant[]
  deviceCode: { verificationUri: string; userCode: string } | null
  onStart: () => void
  onCancel: () => void
}

export function InteractiveSignIn({
  deviceCodeFlow,
  authenticating,
  tenantId,
  setTenantId,
  pinnedTenantId,
  tenants,
  deviceCode,
  onStart,
  onCancel,
}: InteractiveSignInProps) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {deviceCodeFlow
          ? "For a remote or headless machine: open the sign-in page on any device and enter the code shown here."
          : "Signs in with az login, which opens your browser. The sign-in stays with this block and doesn't change your own az login."}
      </p>
      <TenantField
        value={tenantId}
        onChange={setTenantId}
        pinned={pinnedTenantId}
        disabled={authenticating}
        label="Tenant to sign in to"
        {...(tenants ? { tenants } : {})}
        hint="You sign in to this tenant, including any multi-factor authentication it asks for. Choose a tenant the Azure CLI knows, or type a tenant ID or domain."
      />

      {authenticating && deviceCodeFlow && deviceCode && (
        <DeviceCodePrompt deviceCode={deviceCode} />
      )}

      {authenticating && (
        <div className="text-sm text-muted-foreground flex items-center gap-2">
          <Loader2 className="size-4 animate-spin" />
          {deviceCodeFlow && !deviceCode
            ? "Getting a device code..."
            : "Waiting for you to finish signing in..."}
        </div>
      )}

      <div className="flex gap-2">
        {authenticating ? (
          <Button variant="outline" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        ) : (
          <Button size="sm" onClick={onStart}>
            {deviceCodeFlow ? "Get a device code" : "Sign in with browser"}
          </Button>
        )}
      </div>
    </div>
  )
}
