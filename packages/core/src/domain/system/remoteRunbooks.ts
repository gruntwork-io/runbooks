/**
 * What serves `OpenFromUrl`: the app's main, which clones a remote source
 * and opens the runbook it names in the window
 * (packages/app-main/src/launch.ts `openFromUrl`). Main provides it to the
 * engine it serves the window. An engine with no window, as the CLI's and
 * the MCP server's, has none, and opens nothing (`RemoteRunbooks.none`).
 */
import { Context, Effect } from "effect"
import { RemoteSourceError } from "../../errors/index.ts"
import { redactSourceCredentials } from "../../remote-source.ts"

export class RemoteRunbooks extends Context.Service<
  RemoteRunbooks,
  {
    /**
     * Clones the repository `source` names and has the runbook it names
     * there open in the window, in place of the one it shows. Succeeds once
     * the runbook waits to open.
     */
    readonly open: (source: string) => Effect.Effect<void, RemoteSourceError>
  }
>()("@runbooks/core/domain/system/RemoteRunbooks") {
  /** For an engine with no app's main: every source is refused, saying so. */
  static readonly none: RemoteRunbooks["Service"] = {
    open: (source) =>
      Effect.fail(
        new RemoteSourceError({
          url: redactSourceCredentials(source),
          message: "only the Runbooks app opens a runbook from a URL",
        }),
      ),
  }
}
