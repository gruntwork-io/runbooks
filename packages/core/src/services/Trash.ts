import { Context, Data, type Effect } from "effect"

export class TrashError extends Data.TaggedError("TrashError")<{
  readonly path: string
  readonly cause: unknown
}> {}

export interface TrashShape {
  readonly move: (path: string) => Effect.Effect<void, TrashError>
}

export class Trash extends Context.Service<Trash, TrashShape>()("@runbooks/core/services/Trash") {}
