import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import {
  changeWord,
  earlierChangesNow,
  MAX_EARLIER_CHANGES_CHARS,
  stillUncommitted,
  uncommittedFiles,
  withoutCommitted,
} from "./earlierChanges.ts"
import type { StatusEntry } from "../../services/GitClient.ts"
import { makeTestLayer } from "../../test-utils/TestLayer.ts"

const repoWith = (entries: ReadonlyArray<StatusEntry>, files: Record<string, string>) =>
  makeTestLayer({
    files,
    git: { status: () => Effect.succeed([...entries]), trackedFiles: () => Effect.succeed([]) },
  })

const uncommittedIn = (entries: ReadonlyArray<StatusEntry>, files: Record<string, string> = {}) =>
  Effect.runPromise(uncommittedFiles("/repo").pipe(Effect.provide(repoWith(entries, files))))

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
    expect<unknown>(await uncommittedIn(entries)).toEqual({ files: expected })
  })

  it("leaves out a repository of its own inside this one", async () => {
    const found = await uncommittedIn(
      [
        { path: "clone/", status: "??" },
        { path: "plain/a.tf", status: "??" },
      ],
      { "/repo/clone/.git": "" },
    )

    expect(found).toEqual({ files: [{ path: "plain/a.tf", change: "created" }] })
  })

  it("cuts at the file that would pass the most characters, and marks that there were more", async () => {
    const long = Array.from({ length: MAX_EARLIER_CHANGES_CHARS / 1000 }, (_, i) => ({
      path: `${i}`.padStart(1000 - 40, "0"),
      status: " M",
    }))
    const allButLast = long.slice(0, -1)
    const oneTooLong = { path: "1".repeat(1000 - 40 + 1), status: " M" }
    const short = { path: "short.tf", status: " D" }

    const all = await uncommittedIn(long)
    const cut = await uncommittedIn([short, oneTooLong, ...allButLast])

    expect(all.files).toHaveLength(long.length)
    expect(Object.keys(all)).toEqual(["files"])
    expect(cut.files.map((f) => f.path)).toEqual(allButLast.map((f) => f.path))
    expect(cut.more).toBe(true)
  })

  it("records modified and deleted files before added ones, and shows added ones first", async () => {
    const added = Array.from({ length: 10_000 }, (_, i) => ({
      path: `added-${i}.tf`,
      status: "??",
    }))

    const { files, more } = await uncommittedIn([
      ...added,
      { path: "b.tf", status: " M" },
      { path: "gone.tf", status: " D" },
      { path: "a.tf", status: " M" },
    ])

    expect(more).toBe(true)
    expect(files.length).toBeLessThan(added.length)
    expect(files[0]).toEqual({ path: "added-0.tf", change: "created" })
    expect(files.slice(-3)).toEqual([
      { path: "a.tf", change: "modified" },
      { path: "b.tf", change: "modified" },
      { path: "gone.tf", change: "deleted" },
    ])
  })
})

describe("earlierChangesNow", () => {
  const entries = [
    { path: "new.tf", status: "??" },
    { path: "kept.tf", status: " M" },
    { path: "clone/", status: "??" },
  ]
  const now = (recorded: Parameters<typeof earlierChangesNow>[1]) =>
    Effect.runPromise(
      earlierChangesNow("/repo", recorded, entries).pipe(
        Effect.provide(repoWith(entries, { "/repo/clone/.git": "" })),
      ),
    )

  it("gives the recorded files that are still uncommitted, though the list was cut", async () => {
    const found = await now({ files: [{ path: "kept.tf", change: "created" }], more: true })

    expect(found).toEqual({ files: [{ path: "kept.tf", change: "modified" }], toldApart: true })
  })

  it("gives none when no file of a whole list is still uncommitted", async () => {
    const found = await now({ files: [{ path: "committed.tf", change: "modified" }] })

    expect(found).toEqual({ files: [], toldApart: true })
  })

  it("gives all a commit would take in when no file of a cut list is still uncommitted", async () => {
    const found = await now({
      files: [{ path: "committed.tf", change: "modified" }],
      more: true,
    })

    expect(found).toEqual({
      files: [
        { path: "new.tf", change: "created" },
        { path: "kept.tf", change: "modified" },
      ],
      toldApart: false,
    })
  })
})

describe("withoutCommitted", () => {
  it("keeps each file the commit didn't hold, such as one in a stash", () => {
    const left = withoutCommitted(
      {
        files: [
          { path: "committed.tf", change: "modified" },
          { path: "old.tf", change: "deleted" },
          { path: "new.tf", change: "created" },
          { path: "stashed.tf", change: "modified" },
        ],
      },
      [
        { path: "committed.tf", status: "M " },
        { path: "new.tf", status: "R ", origPath: "old.tf" },
      ],
    )

    expect(left).toEqual({ files: [{ path: "stashed.tf", change: "modified" }] })
  })

  it("keeps the mark that there were more, when no file is left", () => {
    const left = withoutCommitted({ files: [{ path: "a.tf", change: "modified" }], more: true }, [
      { path: "a.tf", status: "M " },
    ])

    expect(left).toEqual({ files: [], more: true })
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
