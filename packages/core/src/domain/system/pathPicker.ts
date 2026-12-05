/**
 * What serves `PickPath`: the app's main, which shows the OS's dialog over
 * its window for a person to pick a folder or a file
 * (packages/app-main/src/system/pathPicker.ts `dialogPathPicker`). Main
 * provides it to the engine it serves the window. An engine with no
 * window, as the CLI's and the MCP server's, has none, and shows no dialog
 * (`PathPicker.none`).
 */
import { Context, Effect } from "effect"
import { PickPathError } from "../../errors/index.ts"
import type { PathKind, PickedPath } from "../../engine/protocol.ts"

export class PathPicker extends Context.Service<
  PathPicker,
  {
    /**
     * Shows the dialog for `kind`, starting in `startIn` when given, and
     * answers as `PickPath` does: the path picked, absolute and bounded,
     * or that the person cancelled.
     */
    readonly pick: (request: {
      readonly kind: PathKind
      readonly startIn?: string
    }) => Effect.Effect<PickedPath, PickPathError>
  }
>()("@runbooks/core/domain/system/PathPicker") {
  /** For an engine with no app's main: every pick is refused, saying so. */
  static readonly none: PathPicker["Service"] = {
    pick: () =>
      Effect.fail(
        new PickPathError({ message: "Only the Runbooks app shows a dialog to pick a path." }),
      ),
  }
}
