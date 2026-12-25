import { Context, Effect } from "effect"
import type { PathKind } from "@runbooks/blocks-core/form"
import { PickPathError } from "../../errors/index.ts"
import type { PickedPath } from "./shapes.ts"

export class PathPicker extends Context.Service<
  PathPicker,
  {
    readonly pick: (request: {
      readonly kind: PathKind
      readonly startIn?: string
    }) => Effect.Effect<PickedPath, PickPathError>
  }
>()("@runbooks/core/domain/system/PathPicker") {
  static readonly none: PathPicker["Service"] = {
    pick: () =>
      Effect.fail(
        new PickPathError({ message: "Only the Runbooks app shows a dialog to pick a path." }),
      ),
  }
}
