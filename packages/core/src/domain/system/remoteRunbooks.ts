import { Context, Effect } from "effect"
import { RemoteSourceError } from "../../errors/index.ts"
import { redactSourceCredentials } from "../../remote-source.ts"

export class RemoteRunbooks extends Context.Service<
  RemoteRunbooks,
  {
    readonly open: (source: string) => Effect.Effect<void, RemoteSourceError>
  }
>()("@runbooks/core/domain/system/RemoteRunbooks") {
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
