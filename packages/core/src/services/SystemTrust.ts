/**
 * The system's trust store, read again while the app runs, so a CA
 * certificate installed there after Runbooks started is trusted without a
 * restart. The app's main owns the read and what it changes
 * (packages/app-main/src/system/trust.ts), and gives this service to the
 * engine. The engine reads the store again on a sign-in block's Check
 * again, and opens a credential plugin again when what it trusts changed
 * (`caBundleFile`); GitAuth's provider and the pull request blocks read it
 * once after a certificate failure (`withTrustReread`). The `runbooks`
 * command has none: its trust is the one it started with, and its words
 * say so (`certificateFailureText`). The app's engine always has it
 * (`AppEngineOptions.systemTrust`).
 */
import { Context, type Effect, type Option } from "effect"

/** Why the trust store was not read again: the read failed or didn't finish in time. */
export interface TrustNotRead {
  readonly message: string
}

export interface SystemTrustShape {
  /**
   * Reads the OS trust store again, out of process, and trusts what it
   * holds, for main's own connections and the CA bundle runs get. Ends
   * once a read that started after the ask has ended.
   *
   * - One read runs at a time. An ask while one runs waits for the read
   *   queued after it: however many ask, one waits.
   * - A read that fails or takes too long leaves trust as it was, and gives
   *   every asker why (`TrustNotRead`).
   *
   * It never fails.
   */
  readonly reread: Effect.Effect<Option.Option<TrustNotRead>>
  /**
   * The file a credential plugin gets as `caBundleFile`, in place of the
   * custom CA setting's, once a read found a certificate the store lacked
   * at start: the custom CA's certificates and those, which a plugin
   * trusts beside its own roots. Each new set is a new file, so a plugin
   * opened with an older one is opened again on Check again: the engine
   * compares the path, as it does the setting's. None while the reads
   * found nothing new.
   */
  readonly caBundleFile: Effect.Effect<Option.Option<string>>
}

export class SystemTrust extends Context.Service<SystemTrust, SystemTrustShape>()(
  "@runbooks/core/services/SystemTrust",
) {}
