import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Result, Stream } from "effect"
import type { WatchEvent } from "../services/FileSystem.ts"
import { fileSystemContract } from "./fileSystemContract.ts"
import { testFileSystem } from "./TestFileSystem.ts"

const seen = (
  watch: Stream.Stream<WatchEvent, unknown>,
  count: number,
  change: Effect.Effect<unknown, unknown>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const watching = yield* Effect.forkChild(Stream.runCollect(Stream.take(watch, count)), {
        startImmediately: true,
      })
      yield* change
      return yield* Fiber.join(watching)
    }),
  )

describe("the in-memory file system's watch, as chokidar's", () => {
  it("says it is ready, then reports a file added, changed and removed directly in a folder watched at depth 0, and none deeper", async () => {
    const fs = testFileSystem({ "/rb/deploy.sh": "echo hi\n" }, ["/rb"])
    const events = await seen(
      fs.watch(["/rb"], { depth: 0 }),
      5,
      Effect.all([
        fs.writeFile("/rb/lib/deep.sh", "deep"),
        fs.writeFile("/rb/new.sh", "new"),
        fs.writeFile("/rb/deploy.sh", "echo there\n"),
        fs.appendFile("/rb/deploy.sh", "echo again\n"),
        fs.rm("/rb/new.sh"),
      ]),
    )
    expect(events).toEqual([
      { type: "ready" },
      { type: "add", path: "/rb/new.sh" },
      { type: "change", path: "/rb/deploy.sh" },
      { type: "change", path: "/rb/deploy.sh" },
      { type: "unlink", path: "/rb/new.sh" },
    ])
  })

  it("says it is ready, then reports a file at any depth in a folder watched with no depth, and each file a removed folder held", async () => {
    const fs = testFileSystem({ "/rb/lib/a.sh": "a" }, ["/rb", "/rb/lib"])
    const events = await seen(
      fs.watch(["/rb/lib"]),
      4,
      Effect.all([
        fs.writeFile("/rb/other.sh", "not watched"),
        fs.writeFile("/rb/libs.sh", "not in the folder, though its name starts with it"),
        fs.writeFile("/rb/lib/deep/b.sh", "b"),
        fs.copyFile("/rb/lib/a.sh", "/rb/lib/c.sh"),
        fs.rm("/rb/lib/deep", { recursive: true }),
      ]),
    )
    expect(events).toEqual([
      { type: "ready" },
      { type: "add", path: "/rb/lib/deep/b.sh" },
      { type: "add", path: "/rb/lib/c.sh" },
      { type: "unlink", path: "/rb/lib/deep/b.sh" },
    ])
  })
})

describe("the in-memory file system's folders that hold a file", () => {
  it("exist while a file given, written, appended, copied or moved there is in them, and not once it is removed", async () => {
    const fs = testFileSystem({ "/given/a.txt": "a" })
    const exists = (folders: ReadonlyArray<string>) =>
      Effect.all(folders.map((folder) => fs.exists(folder)))
    const found = await Effect.runPromise(
      Effect.gen(function* () {
        yield* fs.writeFile("/written/deep/b.txt", "b")
        yield* fs.appendFile("/appended/c.txt", "c")
        yield* fs.copyFile("/given/a.txt", "/copied/a.txt")
        yield* fs.writeFile("/from/d.txt", "d")
        yield* fs.rename("/from", "/moved")
        const FOLDERS = ["/given", "/written", "/written/deep", "/appended", "/copied", "/moved"]
        const held = yield* exists([...FOLDERS, "/from", "/writ", "/given/a"])
        yield* fs.rm("/given/a.txt")
        yield* fs.rm("/written", { recursive: true })
        yield* fs.rm("/moved/d.txt")
        return { held, after: yield* exists(["/given", "/written/deep", "/moved", "/copied"]) }
      }),
    )
    expect(found).toEqual({
      held: [true, true, true, true, true, true, false, false, false],
      after: [false, false, false, true],
    })
  })
})

describe("the in-memory file system's modes", () => {
  it("cannot list a folder made without the owner's read bit", async () => {
    const fs = testFileSystem()
    await Effect.runPromise(fs.mkdir("/write-only", { mode: 0o300 }))
    const error = await Effect.runPromise(Effect.flip(fs.readdir("/write-only")))
    expect(error._tag).toBe("FileReadError")
  })
})

fileSystemContract("in memory", (links = {}) => ({
  fs: testFileSystem(
    {},
    ["/rb"],
    Object.fromEntries(Object.entries(links).map(([at, to]) => [`/rb/${at}`, `/rb/${to}`])),
  ),
  root: "/rb",
}))

describe("the in-memory file system's canonicalPath, as the kernel walks links", () => {
  const canonical = (links: Record<string, string>, path: string) =>
    Effect.runPromise(
      Effect.result(
        testFileSystem({ "/r/README.md": "" }, ["/r", "/r/.git"], links).canonicalPath(path),
      ),
    )

  it("follows a link at every part, its target there or not", async () => {
    expect(await canonical({ "/r/x": "/r/.git/hooks/pre-commit" }, "/r/x")).toEqual(
      Result.succeed("/r/.git/hooks/pre-commit"),
    )
    expect(await canonical({ "/r/d": "/r/.git" }, "/r/d/hooks/pre-commit")).toEqual(
      Result.succeed("/r/.git/hooks/pre-commit"),
    )
    expect(await canonical({}, "/")).toEqual(Result.succeed("/"))
  })

  it("walks a link's target the same way: through a folder link, and relative to the link's folder", async () => {
    const throughFolder = { "/r/rel": "/r/.git", "/r/main.tf": "/r/rel/hooks/pre-commit" }
    expect(await canonical(throughFolder, "/r/main.tf")).toEqual(
      Result.succeed("/r/.git/hooks/pre-commit"),
    )
    expect(await canonical({ "/r/x": "../.git/./config" }, "/r/sub/../x")).toEqual(
      Result.succeed("/.git/config"),
    )
    expect(await canonical({ "/r/x": ".git/config" }, "/r/x")).toEqual(
      Result.succeed("/r/.git/config"),
    )
  })

  it("fails on links that go round, as the Node layer's walk does", async () => {
    const result = await canonical({ "/r/x": "/r/y", "/r/y": "x" }, "/r/x/f")
    expect(Result.isFailure(result) && result.failure._tag).toBe("FileReadError")
  })
})
