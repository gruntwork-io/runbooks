/**
 * What serves `InstallCli`: the app's main, which installs the `runbooks`
 * command as its menu item does and answers why it couldn't
 * (packages/app-main/src/system/cliInstallDialogs.ts `cliActions`). Main
 * provides it to the engine it serves the window. An engine with no
 * window, as the CLI's and the MCP server's, has none, and installs
 * nothing (`CliInstaller.none`).
 */
import { Context, Effect } from "effect"
import { CliInstallError } from "../../errors/index.ts"

export class CliInstaller extends Context.Service<
  CliInstaller,
  {
    /** Installs the command unless it is installed, and answers as `InstallCli` does. */
    readonly install: Effect.Effect<void, CliInstallError>
  }
>()("@runbooks/core/domain/system/CliInstaller") {
  /** For an engine with no app's main: every install is refused, saying so. */
  static readonly none: CliInstaller["Service"] = {
    install: Effect.fail(
      new CliInstallError({ message: "Only the Runbooks app installs the 'runbooks' command." }),
    ),
  }
}
