import { Context, Effect } from "effect"
import { OpenFolderError } from "../../errors/index.ts"

export class FolderOpener extends Context.Service<
  FolderOpener,
  {
    readonly open: (folder: string) => Effect.Effect<void, OpenFolderError>
  }
>()("@runbooks/core/domain/system/FolderOpener") {
  static readonly none: FolderOpener["Service"] = {
    open: () =>
      Effect.fail(
        new OpenFolderError({
          message: "Only the Runbooks app opens a folder in the file manager.",
        }),
      ),
  }
}
