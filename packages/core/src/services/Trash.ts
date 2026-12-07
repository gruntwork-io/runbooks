/**
 * Moves a session's folder to the system's trash (the Recycle Bin on
 * Windows), as today's app does when a session is deleted or expires, so a
 * person can take its files back. The app's layer, over Electron's
 * `shell.trashItem`, is packages/app-main/src/sessions/trash.ts. The CLI
 * and the tests have none: the engine deletes the folder there
 * (`Engine.layer`).
 */
import { Context, Data, type Effect } from "effect"

export class TrashError extends Data.TaggedError("TrashError")<{
  readonly path: string
  readonly cause: unknown
}> {}

export interface TrashShape {
  /** Moves the folder at `path` to the trash. Nothing when there is none there. */
  readonly move: (path: string) => Effect.Effect<void, TrashError>
}

export class Trash extends Context.Service<Trash, TrashShape>()("@runbooks/core/services/Trash") {}
