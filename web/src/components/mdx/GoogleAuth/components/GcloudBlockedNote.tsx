import { gcloudClientRefuses } from "../../../../../../src/domain/google/scopes"

/**
 * Says, under a gcloud login command that uses gcloud's own OAuth client, that
 * Google blocks that client for some of the scopes, and what to add instead.
 * Nothing when a client file is known, since the command already uses it.
 */
export function GcloudBlockedNote({
  scopes,
  clientFile,
}: {
  scopes: readonly string[]
  clientFile: string | undefined
}) {
  if (clientFile || !gcloudClientRefuses(scopes)) return null
  return (
    <p className="m-0 text-sm text-muted-foreground">
      Google blocks gcloud&apos;s own app for the Workspace scopes here, so this command alone says
      &quot;This app is blocked&quot;. Add <code className="font-mono">--client-id-file</code> and
      the path of your organization&apos;s Desktop OAuth client JSON.
    </p>
  )
}
