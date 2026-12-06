import { describe, expect, it } from "bun:test"
import { Effect, Exit, Layer, Option } from "effect"
import { TaskFailed } from "@runbooks/blocks-core/contract"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { renderTooLarge, withinRenderSize } from "./renderSize.ts"

const FOLDER = "/state/s1/renders/r1"

/** Small bounds a test fills: 100 bytes, measured every 5 ms. */
const BOUNDS = { maxBytes: 100, pollMillis: 5 }

/** `render` over a file system holding `files`, as it ends: its result or why it failed. */
const within = <A, E>(
  files: Record<string, string>,
  render: (fs: FileSystemShape) => Effect.Effect<A, E>,
) => {
  const fs = testFileSystem(files, [FOLDER])
  return Effect.runPromise(
    Effect.exit(withinRenderSize(FOLDER, render(fs), BOUNDS)).pipe(
      Effect.provide(Layer.succeed(FileSystem, fs)),
    ),
  )
}

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined

describe("a render's size", () => {
  it("gives what a render of at most the limit gives", async () => {
    const exit = await within({}, (fs) =>
      Effect.as(fs.writeFile(`${FOLDER}/a.txt`, "x".repeat(100)), "rendered"),
    )
    expect(exit).toEqual(Exit.succeed("rendered"))
  })

  it("fails a render that ends over the limit, naming the limit and the size it reached", async () => {
    const exit = await within({}, (fs) =>
      Effect.all([
        fs.writeFile(`${FOLDER}/a.txt`, "x".repeat(60)),
        fs.writeFile(`${FOLDER}/sub/b.txt`, "y".repeat(60)),
      ]),
    )
    expect(failure(exit)).toEqual(renderTooLarge(120, BOUNDS.maxBytes))
    expect(failure(exit)).toBeInstanceOf(TaskFailed)
    expect(renderTooLarge(120, BOUNDS.maxBytes).message).toBe(
      "The template rendered at least 120 bytes, more than the 100 bytes Runbooks takes from one render.",
    )
  })

  it("names the default limit in MiB as well, as bytes", () => {
    expect(renderTooLarge(67_108_865).message).toBe(
      "The template rendered at least 67,108,865 bytes, more than the 67,108,864 bytes (64 MiB) Runbooks takes from one render.",
    )
  })

  it("stops a render that is still running once a measure finds it over the limit", async () => {
    let interrupted = false
    const exit = await within({}, (fs) =>
      Effect.andThen(
        fs.writeFile(`${FOLDER}/a.txt`, "x".repeat(150)),
        // A render that never ends on its own.
        Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true
            }),
          ),
        ),
      ),
    )
    expect(failure(exit)).toEqual(renderTooLarge(150, BOUNDS.maxBytes))
    expect(interrupted).toBe(true)
  })

  it("measures what is there as each measure runs, a file a render writes after the first included", async () => {
    const exit = await within({}, (fs) =>
      Effect.gen(function* () {
        yield* fs.writeFile(`${FOLDER}/a.txt`, "x".repeat(60))
        yield* Effect.sleep("30 millis")
        yield* fs.writeFile(`${FOLDER}/b.txt`, "x".repeat(60))
        return yield* Effect.never
      }),
    )
    expect(failure(exit)).toEqual(renderTooLarge(120, BOUNDS.maxBytes))
  })
})
