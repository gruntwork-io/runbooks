/**
 * What serves `TakeLaunchNotice`: the app's main, which opens the runbook
 * its own command line names before it serves the window, and keeps why
 * it did not open for the window to take once
 * (packages/app-main/src/launch.ts `firstLaunchNotice`). Main provides it
 * to the engine it serves the window. An engine with no window, as the
 * CLI's and the MCP server's, has none, and gives none
 * (`FirstLaunch.none`).
 */
import { Context, Effect } from "effect"
import type { LaunchNotice } from "../../engine/protocol.ts"

export class FirstLaunch extends Context.Service<
  FirstLaunch,
  {
    /** Why the app's own launch did not open, the first time it is asked; `null` then, and before. */
    readonly takeNotice: Effect.Effect<LaunchNotice | null>
  }
>()("@runbooks/core/domain/system/FirstLaunch") {
  /** For an engine with no app's main: no launch, so nothing to take. */
  static readonly none: FirstLaunch["Service"] = { takeNotice: Effect.succeed(null) }
}
