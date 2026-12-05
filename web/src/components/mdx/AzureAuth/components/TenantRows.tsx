import {
  AlertTriangle,
  CheckCircle,
  CircleDashed,
  KeyRound,
  Loader2,
  MinusCircle,
  XCircle,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  rowTenantName,
  signInFixes,
  tenantStatusLabel,
  type TenantRow,
  type TenantStatus,
} from "../../../../../../src/domain/azure/tenantRoles.ts"

interface TenantRowsProps {
  rows: readonly TenantRow[]
  /** Whether the block has a sign-in a row's own sign-in can add to. */
  canSignIn: boolean
  /** Why a row can't be signed in to on its own, when it can't. */
  signInHint?: string | undefined
  roleSignIn: {
    role: string
    tenantId: string
    deviceCode?: { verificationUri: string; userCode: string } | undefined
  } | null
  roleSignInError: { role: string; error: string } | null
  onSignIn: (role: string) => void
  onCancelSignIn: () => void
  onCheckAgain: () => void
  checking: boolean
  /** Whether the block has a sign-in to check the rows with. */
  signedIn: boolean
}

const STATUS_STYLE: Record<TenantStatus, { icon: typeof CheckCircle; className: string }> = {
  ready: { icon: CheckCircle, className: "text-success" },
  needs_sign_in: { icon: KeyRound, className: "text-warning" },
  needs_mfa: { icon: KeyRound, className: "text-warning" },
  no_access: { icon: XCircle, className: "text-destructive" },
  error: { icon: AlertTriangle, className: "text-warning" },
  pending: { icon: CircleDashed, className: "text-muted-foreground" },
  not_needed: { icon: MinusCircle, className: "text-muted-foreground" },
  checking: { icon: Loader2, className: "text-info animate-spin" },
}

function statusText(row: TenantRow): string {
  if (row.status === "pending" && row.pendingOn?.length) {
    return `Pending: set by ${row.pendingOn.join(", ")}`
  }
  return tenantStatusLabel(row.status)
}

/** One row per tenant role the block declares, with its tenant and whether it is ready. */
export function TenantRows({
  rows,
  canSignIn,
  signInHint,
  roleSignIn,
  roleSignInError,
  onSignIn,
  onCancelSignIn,
  onCheckAgain,
  checking,
  signedIn,
}: TenantRowsProps) {
  return (
    <div className="mb-4" data-testid="azure-tenant-rows">
      <div className="flex items-center justify-between mb-2">
        <div className="text-sm font-semibold text-foreground">Tenants this runbook uses</div>
        <Button
          variant="ghost"
          size="sm"
          onClick={onCheckAgain}
          disabled={checking || !!roleSignIn || !signedIn}
        >
          Check again
        </Button>
      </div>
      <ul className="grid gap-2">
        {rows.map((row) => {
          const { icon: Icon, className } = STATUS_STYLE[row.status]
          const signingIn = roleSignIn?.role === row.role
          const error = roleSignInError?.role === row.role ? roleSignInError.error : row.error
          return (
            <li
              key={row.role}
              data-testid={`azure-tenant-row-${row.envVar}`}
              data-status={row.status}
              className="rounded border border-border bg-background/60 p-2 text-sm"
            >
              <div className="flex items-start gap-2">
                <Icon className={`size-4 mt-0.5 flex-shrink-0 ${className}`} aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium text-foreground">{row.label ?? row.role}</span>
                    {row.tenantId && (
                      <span className="text-foreground">
                        {row.name ?? row.domain ?? ""}
                        {row.name && row.domain && (
                          <span className="text-muted-foreground"> · {row.domain}</span>
                        )}
                      </span>
                    )}
                    <span className={`text-xs ${className.replace("animate-spin", "")}`}>
                      {statusText(row)}
                    </span>
                    {row.rechecking && (
                      <Loader2
                        className="size-3 self-center animate-spin text-muted-foreground"
                        aria-label="Checking again"
                      />
                    )}
                  </div>
                  {row.tenantId && (
                    <div className="font-mono text-xs text-muted-foreground">{row.tenantId}</div>
                  )}
                  {row.when && (
                    <div className="text-xs text-muted-foreground">Needed when {row.when}</div>
                  )}
                  {error && row.status !== "ready" && (
                    <div className="text-xs text-muted-foreground mt-1 break-words">{error}</div>
                  )}
                  {signingIn && (
                    <div className="mt-2 text-xs text-info" role="status">
                      {roleSignIn.deviceCode ? (
                        <>
                          Open{" "}
                          <a
                            className="underline"
                            href={roleSignIn.deviceCode.verificationUri}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {roleSignIn.deviceCode.verificationUri}
                          </a>{" "}
                          and enter the code{" "}
                          <code className="font-mono font-semibold">
                            {roleSignIn.deviceCode.userCode}
                          </code>
                          .
                        </>
                      ) : (
                        <>Finish signing in to {rowTenantName(row)} in the browser window.</>
                      )}
                    </div>
                  )}
                </div>
                {signingIn ? (
                  <Button variant="outline" size="sm" onClick={onCancelSignIn}>
                    Cancel
                  </Button>
                ) : (
                  canSignIn &&
                  row.tenantId &&
                  signInFixes(row.status) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onSignIn(row.role)}
                      disabled={!!roleSignIn}
                    >
                      Sign in to {rowTenantName(row)}
                    </Button>
                  )
                )}
              </div>
            </li>
          )
        })}
      </ul>
      {signInHint && <div className="mt-2 text-xs text-muted-foreground">{signInHint}</div>}
    </div>
  )
}
