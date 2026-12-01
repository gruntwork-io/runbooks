import { Effect } from "effect"
import type { SystemTrustShape } from "../services/SystemTrust.ts"

/** The app's trust in a test that reads no store: each read again finds nothing new. */
export const unchangedSystemTrust: SystemTrustShape = {
  reread: Effect.succeedNone,
  caBundleFile: Effect.succeedNone,
}
