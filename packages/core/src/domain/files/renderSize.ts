import { Effect } from "effect"
import { TaskFailed } from "@runbooks/blocks-core/contract"
import { LIMITS } from "../../engine/protocol.ts"
import { FileSystem } from "../../services/FileSystem.ts"

export const RENDER_SIZE_POLL_MILLIS = 100

const bytesText = (bytes: number): string => `${bytes.toLocaleString("en-US")} bytes`

export const renderTooLarge = (
  bytes: number,
  limit: number = LIMITS.maxRenderedBytes,
): TaskFailed =>
  new TaskFailed({
    message: `The template rendered at least ${bytesText(bytes)}, more than the ${bytesText(limit)}${limit % 1024 ** 2 === 0 ? ` (${limit / 1024 ** 2} MiB)` : ""} Runbooks takes from one render.`,
  })

export interface RenderSizeBounds {
  readonly maxBytes: number
  readonly pollMillis: number
}

const RENDER_SIZE: RenderSizeBounds = {
  maxBytes: LIMITS.maxRenderedBytes,
  pollMillis: RENDER_SIZE_POLL_MILLIS,
}

export const withinRenderSize = <A, E, R>(
  into: string,
  render: Effect.Effect<A, E, R>,
  bounds: RenderSizeBounds = RENDER_SIZE,
): Effect.Effect<A, E | TaskFailed, R | FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const measured = Effect.map(
      fs.folderUse(into, { bytes: bounds.maxBytes, entries: Infinity }),
      ({ bytes }) => bytes,
    )
    const watch = Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(bounds.pollMillis)
        const bytes = yield* measured
        if (bytes > bounds.maxBytes) return yield* renderTooLarge(bytes, bounds.maxBytes)
      }
    })
    const result = yield* Effect.raceFirst(render, watch)
    const bytes = yield* measured
    if (bytes > bounds.maxBytes) return yield* renderTooLarge(bytes, bounds.maxBytes)
    return result
  })
