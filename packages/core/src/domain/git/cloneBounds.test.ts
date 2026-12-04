import { describe, expect, it } from "bun:test"
import { Effect, Option } from "effect"
import { FileSystem } from "../../services/FileSystem.ts"
import { CLONE_MAX_FILES } from "../../services/GitClient.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { passedBound } from "./cloneBounds.ts"

describe("passedBound", () => {
  /** What passedBound says of a clone at /c that holds `count` empty files. */
  const holding = (count: number) =>
    Effect.runSync(
      passedBound("/c").pipe(
        Effect.provideService(
          FileSystem,
          testFileSystem(
            Object.fromEntries(Array.from({ length: count }, (_, i) => [`/c/f${i}`, ""])),
            ["/c"],
          ),
        ),
      ),
    )

  it(`takes a clone of ${CLONE_MAX_FILES.toLocaleString("en-US")} files and folders, and not one more`, () => {
    expect([holding(CLONE_MAX_FILES), holding(CLONE_MAX_FILES + 1)]).toEqual([
      Option.none(),
      Option.some({ kind: "entries" }),
    ])
  })
})
