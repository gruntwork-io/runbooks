import { Context, Effect } from "effect"
import { OpenFolderError, type RunbookFileGone } from "../../errors/index.ts"

const onlyTheApp = () =>
  Effect.fail(
    new OpenFolderError({
      message: "Only the Runbooks app opens a folder in the file manager.",
    }),
  )

export class FolderOpener extends Context.Service<
  FolderOpener,
  {
    readonly open: (folder: string) => Effect.Effect<void, OpenFolderError>
    readonly showFile: (file: string) => Effect.Effect<void, OpenFolderError | RunbookFileGone>
  }
>()("@runbooks/core/domain/system/FolderOpener") {
  static readonly none: FolderOpener["Service"] = { open: onlyTheApp, showFile: onlyTheApp }
}
