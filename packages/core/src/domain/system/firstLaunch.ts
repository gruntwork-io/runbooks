import { Context, Effect } from "effect"
import type { LaunchNotice } from "../../engine/protocol.ts"

export class FirstLaunch extends Context.Service<
  FirstLaunch,
  {
    readonly takeNotice: Effect.Effect<LaunchNotice | null>
  }
>()("@runbooks/core/domain/system/FirstLaunch") {
  static readonly none: FirstLaunch["Service"] = { takeNotice: Effect.succeed(null) }
}
