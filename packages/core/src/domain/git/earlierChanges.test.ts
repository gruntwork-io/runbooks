import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import {
  changeWord,
  MAX_EARLIER_CHANGES_CHARS,
  stillUncommitted,
  uncommittedFiles,
} from "./earlierChanges.ts"
import type { StatusEntry } from "../../services/GitClient.ts"
import { makeTestLayer } from "../../test-utils/TestLayer.ts"

const uncommittedIn = (entries: ReadonlyArray<StatusEntry>, files: Record<string, string> = {}) => {
  const layer = makeTestLayer({
    files,
    git: { status: () => Effect.succeed([...entries]), trackedFiles: () => Effect.succeed([]) },
  })
  return Effect.runPromise(uncommittedFiles("/repo").pipe(Effect.provide(layer)))
}

describe("uncommittedFiles", () => {
  it.each([
    {
      name: "gives created, then modified, then deleted, each by path in code-unit order",
      entries: [
        { path: "gone.tf", status: " D" },
        { path: "b.tf", status: " M" },
        { path: "a.tf", status: "??" },
        { path: "B.tf", status: "M " },
        { path: "Z.tf", status: "A " },
      ],
      expected: [
        { path: "Z.tf", change: "created" },
        { path: "a.tf", change: "created" },
        { path: "B.tf", change: "modified" },
        { path: "b.tf", change: "modified" },
        { path: "gone.tf", change: "deleted" },
      ],
    },
    {
      name: "gives a rename as the old name deleted and the new one created",
      entries: [{ path: "new.tf", status: "R ", origPath: "old.tf" }],
      expected: [
        { path: "new.tf", change: "created" },
        { path: "old.tf", change: "deleted" },
      ],
    },
    {
      name: "gives once a file that left the index and is still there",
      entries: [
        { path: "kept.tf", status: "D " },
        { path: "kept.tf", status: "??" },
      ],
      expected: [{ path: "kept.tf", change: "modified" }],
    },
  ])("$name", async ({ entries, expected }) => {
    expect<unknown>(await uncommittedIn(entries)).toEqual(expected)
  })

  it("leaves out a repository of its own inside this one", async () => {
    const found = await uncommittedIn(
      [
        { path: "clone/", status: "??" },
        { path: "plain/a.tf", status: "??" },
      ],
      { "/repo/clone/.git": "" },
    )

    expect(found).toEqual([{ path: "plain/a.tf", change: "created" }])
  })

  it("gives the files in order until the next would pass the most characters", async () => {
    const long = Array.from({ length: MAX_EARLIER_CHANGES_CHARS / 1000 }, (_, i) => ({
      path: `${i}`.padStart(1000 - 40, "0"),
      status: " M",
    }))
    const allButLast = long.slice(0, -1)
    const oneTooLong = { path: "1".repeat(1000 - 40 + 1), status: " M" }
    const short = { path: "short.tf", status: " D" }

    expect(await uncommittedIn(long)).toHaveLength(long.length)
    expect((await uncommittedIn([short, oneTooLong, ...allButLast])).map((f) => f.path)).toEqual(
      allButLast.map((f) => f.path),
    )
  })
})

describe("stillUncommitted", () => {
  it("gives the recorded files that status still names, as they are now, and no other", () => {
    const found = stillUncommitted(
      [
        { path: "committed.tf", change: "modified" },
        { path: "edited.tf", change: "created" },
        { path: "old.tf", change: "modified" },
      ],
      [
        { path: "edited.tf", status: " M" },
        { path: "new.tf", status: "R ", origPath: "old.tf" },
        { path: "later.tf", status: "??" },
      ],
    )

    expect(found).toEqual([
      { path: "edited.tf", change: "modified" },
      { path: "old.tf", change: "deleted" },
    ])
  })
})

describe("changeWord", () => {
  it("says a created file was added", () => {
    expect((["created", "modified", "deleted"] as const).map(changeWord)).toEqual([
      "added",
      "modified",
      "deleted",
    ])
  })
})
