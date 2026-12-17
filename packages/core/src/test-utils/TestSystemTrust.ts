import { Effect } from "effect"
import type { SystemTrustShape } from "../services/SystemTrust.ts"

export const unchangedSystemTrust: SystemTrustShape = {
  reread: Effect.succeedNone,
  caBundleFile: Effect.succeedNone,
}
