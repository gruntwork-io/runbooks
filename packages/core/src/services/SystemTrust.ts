import { Context, type Effect, type Option } from "effect"

export interface TrustNotRead {
  readonly message: string
}

export interface SystemTrustShape {
  readonly reread: Effect.Effect<Option.Option<TrustNotRead>>
  readonly caBundleFile: Effect.Effect<Option.Option<string>>
}

export class SystemTrust extends Context.Service<SystemTrust, SystemTrustShape>()(
  "@runbooks/core/services/SystemTrust",
) {}
