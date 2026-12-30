import { Context, Effect } from "effect"
import { CliInstallError } from "../../errors/index.ts"
import type { CliState } from "./shapes.ts"

export class CliInstaller extends Context.Service<
  CliInstaller,
  {
    readonly install: Effect.Effect<void, CliInstallError>
    readonly state: Effect.Effect<CliState>
  }
>()("@runbooks/core/domain/system/CliInstaller") {
  static readonly none: CliInstaller["Service"] = {
    install: Effect.fail(
      new CliInstallError({ message: "Only the Runbooks app installs the 'runbooks' command." }),
    ),
    state: Effect.succeed("unknown"),
  }
}
