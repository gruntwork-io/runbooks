/**
 * How much a task's render of its output may give (`TaskBlock.renderOutput`
 * in the block contract), `LIMITS.maxRenderedBytes` in all its files: a
 * template that repeats its text can write a gigabyte inside the time limit
 * (`RENDER_TIME_LIMIT_MILLIS`), which the render's folder, the output
 * folder and the diff of the two would each hold. Template's and
 * TemplateInline's, for Generate, Update and the next files the engine
 * shows.
 *
 * The folder a render fills is measured as it renders (`withinRenderSize`),
 * so a render that writes past the limit is stopped when it is measured,
 * and once more as it ends, so one that ends between two measures is
 * caught too. Each fails the block, naming the limit and the size it
 * reached.
 */
import { Effect } from "effect"
import { TaskFailed } from "@runbooks/blocks-core/contract"
import { LIMITS } from "../../engine/protocol.ts"
import { FileSystem } from "../../services/FileSystem.ts"

/**
 * How often a render's folder is measured while it renders. A render that
 * writes 400 MB/s, as the CLI does to a fast disk, is 40 MB past the limit
 * when it is stopped, and a measure that stops at the limit costs a
 * millisecond or two for the files a render holds.
 */
export const RENDER_SIZE_POLL_MILLIS = 100

/** A count of bytes as a message writes it, in full: `67,108,864 bytes`. */
const bytesText = (bytes: number): string => `${bytes.toLocaleString("en-US")} bytes`

/**
 * Why a render that gave at least `bytes` failed the block: it names the
 * limit and the size, which is the most the measure had counted when it
 * passed the limit, so the render may be larger.
 */
export const renderTooLarge = (
  bytes: number,
  limit: number = LIMITS.maxRenderedBytes,
): TaskFailed =>
  new TaskFailed({
    message: `The template rendered at least ${bytesText(bytes)}, more than the ${bytesText(limit)}${limit % 1024 ** 2 === 0 ? ` (${limit / 1024 ** 2} MiB)` : ""} Runbooks takes from one render.`,
  })

/** What a render of one folder is held to: its bytes, and how often they are counted. */
export interface RenderSizeBounds {
  readonly maxBytes: number
  readonly pollMillis: number
}

const RENDER_SIZE: RenderSizeBounds = {
  maxBytes: LIMITS.maxRenderedBytes,
  pollMillis: RENDER_SIZE_POLL_MILLIS,
}

/**
 * `render`, which fills the folder `into`, stopped at the first measure of
 * `into` past `bounds.maxBytes`, and failed if `into` holds more once it
 * ends, with `renderTooLarge`. What `render` wrote stays: the engine's own
 * folder for it goes with the render's scope.
 */
export const withinRenderSize = <A, E, R>(
  into: string,
  render: Effect.Effect<A, E, R>,
  bounds: RenderSizeBounds = RENDER_SIZE,
): Effect.Effect<A, E | TaskFailed, R | FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    /** The bytes in `into`, counted until they pass the limit. */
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
    // Whichever ends first: the render, or a measure past the limit.
    const result = yield* Effect.raceFirst(render, watch)
    const bytes = yield* measured
    if (bytes > bounds.maxBytes) return yield* renderTooLarge(bytes, bounds.maxBytes)
    return result
  })
