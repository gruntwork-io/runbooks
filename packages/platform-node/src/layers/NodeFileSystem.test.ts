import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as fsPromises from "node:fs/promises"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Deferred, Effect, Option, Predicate, Result, Stream } from "effect"
import { passedBound } from "@runbooks/core/domain/git/cloneBounds"
import {
  FileSystem,
  type FileSystemShape,
  type WatchEvent,
} from "@runbooks/core/services/FileSystem"
import {
  caseFoldingContract,
  fileSystemContract,
  type VolumeFolds,
  WATCH_EVENT_MILLIS,
} from "@runbooks/core/test-utils/fileSystemContract"
import { eventually } from "@runbooks/core/test-utils/eventually"
import {
  type FolderReader,
  folderUse,
  MEASURE_POOL,
  NodeFileSystemLive,
  WALK_BUFFER,
  type WalkReader,
  walkFolder,
  watchErrorOf,
} from "./NodeFileSystem.ts"

let root = ""

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-fs-")))
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

fileSystemContract("on disk", (links = {}) => {
  for (const [at, to] of Object.entries(links)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(root, at)), { recursive: true })
    nodeFs.symlinkSync(nodePath.join(root, to), nodePath.join(root, at))
  }
  return {
    fs: Effect.runSync(Effect.provide(FileSystem, NodeFileSystemLive)),
    root,
    ignoresModes: process.getuid?.() === 0,
  }
})

const volumeFolds = (): VolumeFolds => {
  const probe = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-fold-"))
  try {
    nodeFs.writeFileSync(nodePath.join(probe, "Probe.txt"), "")
    nodeFs.writeFileSync(nodePath.join(probe, "caf\u00e9.txt"), "")
    return {
      case: nodeFs.existsSync(nodePath.join(probe, "probe.txt")),
      unicode: nodeFs.existsSync(nodePath.join(probe, "cafe\u0301.txt")),
    }
  } finally {
    nodeFs.rmSync(probe, { recursive: true, force: true })
  }
}

caseFoldingContract(
  "on disk",
  () => ({ fs: Effect.runSync(Effect.provide(FileSystem, NodeFileSystemLive)), root }),
  volumeFolds(),
)

it("reads no device or folder as a file's bytes when it reads up to a bound", async () => {
  const fs = Effect.runSync(Effect.provide(FileSystem, NodeFileSystemLive))
  for (const at of ["/dev/zero", root]) {
    const read = await Effect.runPromise(Effect.result(fs.readFileBuffer(at, { upTo: 4 })))
    expect(Result.isFailure(read) && read.failure._tag).toBe("FileReadError")
  }
})

const readUpTo = (path: string, maxBytes: number) =>
  Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return yield* fs.readFileUpTo(path, maxBytes)
      }).pipe(Effect.provide(NodeFileSystemLive)),
    ),
  )

describe("readFileUpTo", () => {
  it("says a path below a file is missing", async () => {
    const file = nodePath.join(root, "f")
    nodeFs.writeFileSync(file, "")
    const below = await readUpTo(nodePath.join(file, "under"), 10)
    expect(Result.isFailure(below) && below.failure._tag).toBe("FileNotFoundError")
  })

  it("reads a file whole when it fits, and says when it was cut off", async () => {
    const file = nodePath.join(root, "f")
    nodeFs.writeFileSync(file, "0123456789")
    expect(await readUpTo(file, 10)).toEqual(
      Result.succeed({ text: "0123456789", truncated: false }),
    )
    expect(await readUpTo(file, 4)).toEqual(Result.succeed({ text: "0123", truncated: true }))
  })

  it("reads nothing that is not a regular file, and says a missing file is missing", async () => {
    const folder = await readUpTo(root, 10)
    expect(Result.isFailure(folder) && folder.failure._tag).toBe("FileReadError")
    const missing = await readUpTo(nodePath.join(root, "none"), 10)
    expect(Result.isFailure(missing) && missing.failure._tag).toBe("FileNotFoundError")
  })
})

const withFs = <A, E>(f: (fs: FileSystemShape) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* FileSystem)
    }).pipe(Effect.provide(NodeFileSystemLive)),
  )

const modeOf = (path: string) => nodeFs.statSync(path).mode & 0o777

describe("modes", () => {
  it("create a folder, and each parent it makes, and a file with the mode asked for", async () => {
    const folder = nodePath.join(root, "state", "s1", "block")
    const file = nodePath.join(folder, "key.json")
    await withFs((fs) =>
      Effect.andThen(
        fs.mkdir(folder, { recursive: true, mode: 0o700 }),
        fs.writeFile(file, "{}", { mode: 0o600 }),
      ),
    )
    expect([modeOf(nodePath.join(root, "state")), modeOf(folder), modeOf(file)]).toEqual([
      0o700, 0o700, 0o600,
    ])
  })

  it("are what stat reports, and never change one that is there", async () => {
    const file = nodePath.join(root, "open.txt")
    nodeFs.writeFileSync(file, "x", { mode: 0o644 })
    const stat = await withFs((fs) =>
      Effect.andThen(fs.writeFile(file, "y", { mode: 0o600 }), fs.stat(file)),
    )
    expect(Option.getOrNull(stat.mode)).toBe(0o644)
    expect(modeOf(file)).toBe(0o644)
  })
})

describe("readFileRange", () => {
  it("reads the bytes from start to end, both included, and says a missing file is missing", async () => {
    const file = nodePath.join(root, "digits")
    nodeFs.writeFileSync(file, "0123456789")
    const text = (start: number, end: number, at = file) =>
      withFs((fs) =>
        Effect.result(
          Stream.runCollect(fs.readFileRange(at, start, end)).pipe(
            Effect.map((chunks) => Buffer.concat(chunks).toString()),
          ),
        ),
      )
    expect(await text(2, 5)).toEqual(Result.succeed("2345"))
    expect(await text(9, 9)).toEqual(Result.succeed("9"))
    expect(await text(0, 9)).toEqual(Result.succeed("0123456789"))
    const missing = await text(0, 1, nodePath.join(root, "none"))
    expect(Result.isFailure(missing) && missing.failure._tag).toBe("FileNotFoundError")
  })

  it("reads a chunk at a time, as the stream is pulled", async () => {
    const file = nodePath.join(root, "large")
    nodeFs.writeFileSync(file, Buffer.alloc(4 * 1024 * 1024, 1))
    const first = await withFs((fs) =>
      Stream.runCollect(Stream.take(fs.readFileRange(file, 0, 4 * 1024 * 1024 - 1), 1)),
    )
    expect(first).toHaveLength(1)
    expect(first[0]?.length).toBeLessThan(1024 * 1024)
  })
})

describe("isSymbolicLink", () => {
  it("says whether a path is a link itself, without following it, and fails where nothing is", async () => {
    nodeFs.mkdirSync(nodePath.join(root, "folder"))
    nodeFs.symlinkSync("folder", nodePath.join(root, "to-folder"))
    nodeFs.symlinkSync("none", nodePath.join(root, "dangling"))
    const link = (name: string) =>
      withFs((fs) => Effect.result(fs.isSymbolicLink(nodePath.join(root, name))))
    expect(await link("to-folder")).toEqual(Result.succeed(true))
    expect(await link("dangling")).toEqual(Result.succeed(true))
    expect(await link("folder")).toEqual(Result.succeed(false))
    const missing = await link("none")
    expect(Result.isFailure(missing) && missing.failure._tag).toBe("FileNotFoundError")
  })
})

describe("stat, realpath and isSymbolicLink", () => {
  const failures = (at: string) =>
    withFs((fs) =>
      Effect.forEach(
        [Effect.asVoid(fs.stat(at)), Effect.asVoid(fs.realpath(at)), fs.isSymbolicLink(at)],
        (call) =>
          Effect.flip(call).pipe(
            Effect.map((error): string =>
              error._tag === "FileReadError" && Predicate.hasProperty(error.cause, "code")
                ? `${error._tag} ${String(error.cause.code)}`
                : error._tag,
            ),
          ),
      ),
    )

  it("say a path where nothing is is not found", async () => {
    expect(await failures(nodePath.join(root, "none"))).toEqual(Array(3).fill("FileNotFoundError"))
  })

  it("fail with a read error, its cause kept, where a path can't be followed", async () => {
    // A link to itself: following it is ELOOP, for root too.
    nodeFs.symlinkSync("loop", nodePath.join(root, "loop"))
    expect(await failures(nodePath.join(root, "loop", "inside"))).toEqual(
      Array(3).fill("FileReadError ELOOP"),
    )
  })

  // CI runs as a user other than root, whom no mode stops.
  it("fail with a read error, its cause kept, in a folder the user can't search", async () => {
    if (process.getuid?.() === 0) return
    const locked = nodePath.join(root, "locked")
    nodeFs.mkdirSync(locked)
    nodeFs.writeFileSync(nodePath.join(locked, "file"), "x")
    nodeFs.chmodSync(locked, 0o000)
    try {
      expect(await failures(nodePath.join(locked, "file"))).toEqual(
        Array(3).fill("FileReadError EACCES"),
      )
    } finally {
      nodeFs.chmodSync(locked, 0o700)
    }
  })
})

describe("walk", () => {
  it("reads every entry under a folder, with its size, and a link as neither file nor folder", async () => {
    nodeFs.mkdirSync(nodePath.join(root, "a", "b"), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(root, "a", "b", "f.txt"), "12345")
    nodeFs.symlinkSync(nodePath.join(root, "none"), nodePath.join(root, "a", "link"))
    const entries = await withFs((fs) => Stream.runCollect(fs.walk(root)))
    const brief = entries
      .map((e) => `${e.relativePath} ${e.isFile ? "file" : e.isDirectory ? "folder" : "other"}`)
      .sort()
    expect(brief).toEqual(["a folder", "a/b folder", "a/b/f.txt file", "a/link other"])
    expect(entries.find((e) => e.isFile)).toMatchObject({
      path: nodePath.join(root, "a", "b", "f.txt"),
      size: 5,
    })
  })

  it("skips a file removed after its folder was read, and a folder removed before its own read", async () => {
    nodeFs.mkdirSync(nodePath.join(root, "gone-folder", "inner"), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(root, "gone-folder", "inner", "f.txt"), "1")
    nodeFs.writeFileSync(nodePath.join(root, "gone.txt"), "12")
    nodeFs.writeFileSync(nodePath.join(root, "kept.txt"), "123")
    const reader: WalkReader = {
      readdir: fsPromises.readdir,
      lstat: async (at) => {
        if (at.endsWith("gone.txt")) nodeFs.rmSync(at)
        const stat = await fsPromises.lstat(at)
        if (at.endsWith("gone-folder")) nodeFs.rmSync(at, { recursive: true })
        return stat
      },
    }
    const entries = await Effect.runPromise(Stream.runCollect(walkFolder(root, reader)))
    expect(entries.map((e) => `${e.relativePath} ${e.size}`).sort()).toEqual([
      expect.stringMatching(/^gone-folder \d+$/u),
      "kept.txt 3",
    ])
  })

  it("skips what was in a folder replaced by a file, before its own read or its entries' lstat; a file as the folder walked still fails", async () => {
    for (const folder of ["swapped", "swapped-later"]) {
      nodeFs.mkdirSync(nodePath.join(root, folder))
      nodeFs.writeFileSync(nodePath.join(root, folder, "f.txt"), "1")
    }
    nodeFs.writeFileSync(nodePath.join(root, "kept.txt"), "123")
    const toFile = (at: string) => {
      nodeFs.rmSync(at, { recursive: true })
      nodeFs.writeFileSync(at, "now a file")
    }
    const reader: WalkReader = {
      readdir: async (dir, options) => {
        const entries = await fsPromises.readdir(dir, options)
        if (dir.endsWith("swapped-later")) toFile(dir)
        return entries
      },
      lstat: async (at) => {
        const stat = await fsPromises.lstat(at)
        if (at.endsWith(`${nodePath.sep}swapped`)) toFile(at)
        return stat
      },
    }
    const entries = await Effect.runPromise(Stream.runCollect(walkFolder(root, reader)))
    expect(
      entries.map((e) => `${e.relativePath} ${e.isDirectory ? "folder" : "file"}`).sort(),
    ).toEqual(["kept.txt file", "swapped folder", "swapped-later folder"])
    const walked = await Effect.runPromise(
      Effect.result(Stream.runCollect(walkFolder(nodePath.join(root, "kept.txt")))),
    )
    expect(Result.isFailure(walked) && walked.failure._tag).toBe("FileReadError")
  })

  it("fails on any other error: a file it may not lstat, a folder it may not read", async () => {
    nodeFs.mkdirSync(nodePath.join(root, "sub"))
    nodeFs.writeFileSync(nodePath.join(root, "sub", "f.txt"), "1")
    const denied = (at: string) =>
      Promise.reject(Object.assign(new Error(`EACCES: ${at}`), { code: "EACCES" }))
    const walks = [
      walkFolder(root, { readdir: fsPromises.readdir, lstat: denied }),
      walkFolder(root, {
        readdir: (dir, options) => (dir === root ? fsPromises.readdir(dir, options) : denied(dir)),
        lstat: fsPromises.lstat,
      }),
    ]
    for (const walk of walks) {
      const walked = await Effect.runPromise(Effect.result(Stream.runCollect(walk)))
      expect(Result.isFailure(walked) && walked.failure._tag).toBe("FileReadError")
    }
  })

  it("reads no more than its buffer ahead of a reader that waits", async () => {
    const count = 4 * WALK_BUFFER
    const fill = (text: string) => {
      for (let i = 0; i < count; i++) nodeFs.writeFileSync(nodePath.join(root, `f${i}`), text)
    }
    fill("")
    const sizes: number[] = []
    await withFs((fs) =>
      fs.walk(root).pipe(
        Stream.runForEach((entry) =>
          Effect.gen(function* () {
            if (sizes.length === 0) {
              // Long enough for an unbounded walk to read every entry; any shorter and such a walk passes.
              yield* Effect.sleep("200 millis")
              fill("x")
            }
            sizes.push(entry.size)
          }),
        ),
      ),
    )
    expect(sizes).toHaveLength(count)
    const ahead = sizes.filter((size) => size === 0).length
    expect(ahead).toBeLessThanOrEqual(2 * WALK_BUFFER + 1)
  })
})

describe("watch", () => {
  // Past bun's per-test timeout, bun would abandon the test with the watcher still open into the tests after it.
  const BOUND_MILLIS = 2 * WATCH_EVENT_MILLIS
  it(
    "says it is ready once chokidar is, then reports a file written after",
    async () => {
      const file = nodePath.join(root, "runbook.mdx")
      const events = await Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem
          return yield* fs.watch([root], { depth: 0 }).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event.type === "ready") nodeFs.writeFileSync(file, "# Saved\n")
              }),
            ),
            Stream.take(2),
            Stream.runCollect,
            Effect.timeout(BOUND_MILLIS),
          )
        }).pipe(Effect.provide(NodeFileSystemLive)),
      )
      expect(events).toEqual([{ type: "ready" }, { type: "add", path: file }])
    },
    BOUND_MILLIS + 5_000,
  )
})

describe("watches beside each other", () => {
  it(
    "tells a live watch to look again when another opens and when it closes, on macOS only",
    async () => {
      const again = { type: "ready", again: true } as const
      const expected: Array<WatchEvent> = [
        { type: "ready" },
        ...(process.platform === "darwin" ? [again, again] : []),
      ]
      const told = await Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem
          const events: Array<WatchEvent> = []
          const ready = yield* Deferred.make<void>()
          yield* Effect.forkChild(
            Stream.runForEach(fs.watch([root], { depth: 0 }), (event) =>
              Effect.andThen(
                Effect.sync(() => events.push(event)),
                Deferred.succeed(ready, undefined),
              ),
            ),
          )
          yield* Deferred.await(ready)
          yield* Stream.runHead(fs.watch([root], { depth: 0 }))
          yield* eventually(
            Effect.sync(() => events.length),
            (count) => count >= expected.length,
          )
          return events
        }).pipe(Effect.provide(NodeFileSystemLive)),
      )
      expect(told).toEqual(expected)
    },
    WATCH_EVENT_MILLIS,
  )
})

describe("watch with skipped names", () => {
  const BOUND_MILLIS = 2 * WATCH_EVENT_MILLIS
  it(
    "reports a watched link to a folder under the link's path, skips the names, follows no link below it, and takes a name that starts with two dots as any other",
    async () => {
      const real = nodePath.join(root, "real")
      const link = nodePath.join(root, "link")
      const away = nodePath.join(root, "away")
      for (const skipped of ["node_modules", "..cache/node_modules"])
        nodeFs.mkdirSync(nodePath.join(real, skipped), { recursive: true })
      nodeFs.mkdirSync(away)
      nodeFs.writeFileSync(nodePath.join(away, "outside.sh"), "one")
      nodeFs.symlinkSync(away, nodePath.join(real, "below"))
      nodeFs.symlinkSync(real, link)
      const save = (text: string) => {
        nodeFs.writeFileSync(nodePath.join(away, "outside.sh"), text)
        for (const skipped of ["node_modules", "..cache/node_modules"])
          nodeFs.writeFileSync(nodePath.join(real, skipped, "index.js"), text)
        for (const kept of ["..env", "helper.sh"])
          nodeFs.writeFileSync(nodePath.join(real, kept), text)
      }
      const reported = new Set<string>()
      let saves = 0
      await Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem
          const ready = yield* Deferred.make<void>()
          // macOS can drop a save made just after its watch is ready, so each is made again.
          yield* Effect.forkChild(
            Effect.andThen(
              Deferred.await(ready),
              Effect.forever(
                Effect.andThen(
                  Effect.sync(() => save(`${++saves}`)),
                  Effect.sleep("1 second"),
                ),
              ),
            ),
          )
          yield* fs.watch([link], { depth: 16, skipNames: ["node_modules"] }).pipe(
            Stream.tap((event) =>
              event.type === "ready"
                ? Effect.asVoid(Deferred.succeed(ready, undefined))
                : Effect.sync(() => void reported.add(nodePath.relative(link, event.path))),
            ),
            Stream.takeUntil(() => reported.has("..env") && reported.has("helper.sh")),
            Stream.runDrain,
            Effect.timeout(BOUND_MILLIS),
          )
        }).pipe(Effect.provide(NodeFileSystemLive)),
      )
      // chokidar can report the link itself once, when the folder it is in changes.
      reported.delete("below")
      expect(reported).toEqual(new Set(["..env", "helper.sh"]))
    },
    BOUND_MILLIS + 5_000,
  )
})

describe("rm of a tree made read-only", () => {
  const fs = Effect.runSync(Effect.provide(FileSystem, NodeFileSystemLive))
  const remove = (at: string, evenReadOnly: boolean) =>
    Effect.runPromise(
      Effect.result(
        fs.rm(at, { recursive: true, force: true, ...(evenReadOnly && { evenReadOnly }) }),
      ),
    )
  const bitsOf = (at: string) => nodeFs.statSync(at).mode & 0o777

  it.skipIf(process.getuid?.() === 0)(
    "refuses with the system's own reason a file in a folder that can't be written",
    async () => {
      const locked = nodePath.join(root, "locked")
      nodeFs.mkdirSync(locked)
      nodeFs.writeFileSync(nodePath.join(locked, "kept.txt"), "kept")
      nodeFs.chmodSync(locked, 0o500)
      try {
        const refused = await remove(nodePath.join(locked, "kept.txt"), false)
        const why = Result.isFailure(refused) ? refused.failure : undefined
        expect([why?._tag, String(why?.cause)]).toEqual([
          "FileWriteError",
          expect.stringMatching(/^Error: EACCES/),
        ])
      } finally {
        nodeFs.chmodSync(locked, 0o700)
      }
    },
  )

  it.skipIf(process.getuid?.() === 0)(
    "deletes it only with `evenReadOnly`, leaving alone what a link in it leads to",
    async () => {
      const tree = nodePath.join(root, "tree")
      const outside = nodePath.join(root, "outside")
      for (const folder of [nodePath.join(tree, "a/locked"), nodePath.join(tree, "b"), outside])
        nodeFs.mkdirSync(folder, { recursive: true })
      for (const file of ["tree/a/locked/x", "tree/a/y", "tree/b/z", "outside/kept"])
        nodeFs.writeFileSync(nodePath.join(root, file), "x", { mode: 0o444 })
      nodeFs.symlinkSync(outside, nodePath.join(tree, "out"))
      nodeFs.symlinkSync(nodePath.join(outside, "kept"), nodePath.join(tree, "b/file-out"))
      nodeFs.chmodSync(nodePath.join(tree, "a/locked"), 0o000)
      for (const folder of [outside, nodePath.join(tree, "a"), nodePath.join(tree, "b"), tree])
        nodeFs.chmodSync(folder, 0o555)
      try {
        expect(Result.isFailure(await remove(tree, false))).toBe(true)
        expect(nodeFs.existsSync(nodePath.join(tree, "b/z"))).toBe(true)
        expect(Result.isSuccess(await remove(tree, true))).toBe(true)
        expect(nodeFs.existsSync(tree)).toBe(false)
        expect([bitsOf(outside), bitsOf(nodePath.join(outside, "kept"))]).toEqual([0o555, 0o444])
        expect(nodeFs.readFileSync(nodePath.join(outside, "kept"), "utf8")).toBe("x")
      } finally {
        execFileSync("chmod", ["-R", "u+rwx", root])
      }
    },
  )
})

describe("watchErrorOf", () => {
  const failed = (message: string, code: string) => Object.assign(new Error(message), { code })

  it("says a watch past the OS's limit on watches failed for that, by its code", () => {
    const cause = failed("System limit for number of file watchers reached", "ENOSPC")
    expect(watchErrorOf(cause)).toMatchObject({ _tag: "FileWatchLimitError", cause })
  })

  it("says any other failure failed, whatever its message names", () => {
    const cause = failed("ENOSPC: not the limit", "EPERM")
    expect(watchErrorOf(cause)).toMatchObject({ _tag: "FileWatchError", cause })
    expect(watchErrorOf("ENOSPC")).toMatchObject({ _tag: "FileWatchError", cause: "ENOSPC" })
  })
})

describe("folderUse", () => {
  type Tree = { readonly [name: string]: number | Tree }

  const readerOf = (tree: Tree) => {
    const seen = { opened: 0, open: 0, mostOpen: 0, stats: 0, statting: 0, mostStatting: 0 }
    const at = (p: string) => {
      let node: number | Tree | undefined = tree
      for (const part of nodePath.relative("/root", p).split(nodePath.sep).filter(Boolean))
        node = typeof node === "object" ? node[part] : undefined
      return node
    }
    const tick = () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 0)
      })
    const reader: FolderReader = {
      opendir: async (dir) => {
        const node = at(dir)
        if (typeof node !== "object") throw new Error(`ENOENT: ${dir}`)
        seen.opened++
        seen.open++
        seen.mostOpen = Math.max(seen.mostOpen, seen.open)
        return (async function* () {
          try {
            for (const [name, child] of Object.entries(node)) {
              await tick()
              yield { name, isDirectory: () => typeof child === "object" }
            }
          } finally {
            seen.open--
          }
        })()
      },
      lstat: async (p) => {
        seen.stats++
        seen.statting++
        seen.mostStatting = Math.max(seen.mostStatting, seen.statting)
        await tick()
        seen.statting--
        const node = at(p)
        if (typeof node !== "number") throw new Error(`ENOENT: ${p}`)
        return { size: node }
      },
    }
    return { reader, seen }
  }
  const NO_BOUND = { bytes: Infinity, entries: Infinity }
  const files = (count: number, bytes: number): Tree =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, bytes]))

  it("counts each file's bytes and each entry, folders too, all the way down", async () => {
    const { reader, seen } = readerOf({ a: 1, b: { c: 2, d: { e: 3 } }, f: {} })
    expect(await folderUse("/root", NO_BOUND, reader)).toEqual({
      bytes: 6,
      entries: 6,
      tooLong: Option.none(),
    })
    expect(seen.open).toBe(0)
  })

  it(`reads ${MEASURE_POOL} folders at once, each statting ${MEASURE_POOL} files at once`, async () => {
    const tree = Object.fromEntries(
      Array.from({ length: 64 }, (_d, i) => [
        `d${i}`,
        Object.fromEntries(Array.from({ length: 4 }, (_e, j) => [`e${j}`, files(8, 1)])),
      ]),
    )
    const { reader, seen } = readerOf(tree)
    expect(await folderUse("/root", NO_BOUND, reader)).toEqual({
      bytes: 64 * 4 * 8,
      entries: 64 + 64 * 4 + 64 * 4 * 8,
      tooLong: Option.none(),
    })
    expect(seen.mostOpen).toBe(MEASURE_POOL)
    expect(seen.mostStatting).toBeLessThanOrEqual(MEASURE_POOL ** 2)
    expect(seen.open).toBe(0)

    const flat = readerOf(files(1_000, 1))
    expect(await folderUse("/root", NO_BOUND, flat.reader)).toEqual({
      bytes: 1_000,
      entries: 1_000,
      tooLong: Option.none(),
    })
    expect([flat.seen.mostOpen, flat.seen.mostStatting]).toEqual([1, MEASURE_POOL])
  })

  it("stops reading, and closes the folder, once it holds more entries than its bound", async () => {
    const { reader, seen } = readerOf(files(1_000, 0))
    expect(await folderUse("/root", { bytes: Infinity, entries: 100 }, reader)).toEqual({
      bytes: 0,
      entries: 101,
      tooLong: Option.none(),
    })
    expect(seen.stats).toBeLessThanOrEqual(100)
    expect(seen.open).toBe(0)
  })

  it("stops reading once it holds more bytes than its bound", async () => {
    const { reader, seen } = readerOf(files(1_000, 10))
    expect(await folderUse("/root", { bytes: 50, entries: Infinity }, reader)).toEqual({
      bytes: 10 * MEASURE_POOL,
      entries: MEASURE_POOL + 1,
      tooLong: Option.none(),
    })
    expect([seen.stats, seen.open]).toEqual([MEASURE_POOL, 0])
  })

  it("reads nothing once its signal has aborted", async () => {
    const { reader, seen } = readerOf(files(10, 1))
    expect(await folderUse("/root", NO_BOUND, reader, AbortSignal.abort())).toEqual({
      bytes: 0,
      entries: 0,
      tooLong: Option.none(),
    })
    expect(seen.opened).toBe(0)
  })

  it("finds nothing in a folder not there yet, and counts an entry that went as 0 bytes", async () => {
    expect(await folderUse("/root/missing", NO_BOUND, readerOf({}).reader)).toEqual({
      bytes: 0,
      entries: 0,
      tooLong: Option.none(),
    })
    const { reader } = readerOf({ a: 5, gone: {} })
    const going: FolderReader = {
      opendir: reader.opendir,
      lstat: (p) => (p.endsWith("a") ? Promise.reject(new Error("ENOENT")) : reader.lstat(p)),
    }
    expect(await folderUse("/root", NO_BOUND, going)).toEqual({
      bytes: 0,
      entries: 2,
      tooLong: Option.none(),
    })
  })

  it("stops at the first path too long to open, a folder or a file, and names it", async () => {
    const refused = (code: string) => Promise.reject(Object.assign(new Error(code), { code }))
    const folder = readerOf({ deep: { b: 2 } }).reader
    const deepFolder: FolderReader = {
      opendir: (p) => (p.endsWith("/deep") ? refused("ENAMETOOLONG") : folder.opendir(p)),
      lstat: folder.lstat,
    }
    expect(await folderUse("/root", NO_BOUND, deepFolder)).toEqual({
      bytes: 0,
      entries: 1,
      tooLong: Option.some("/root/deep"),
    })
    const file = readerOf({ a: 5, b: 1 }).reader
    const deepFile: FolderReader = {
      opendir: file.opendir,
      lstat: (p) => (p.endsWith("/a") ? refused("ENAMETOOLONG") : file.lstat(p)),
    }
    expect(await folderUse("/root", NO_BOUND, deepFile)).toEqual({
      bytes: 1,
      entries: 2,
      tooLong: Option.some("/root/a"),
    })
  })

  it("counts a folder it may not read as an entry that holds nothing, as git, writing as the user, makes none", async () => {
    const { reader } = readerOf({ locked: { c: 3 }, d: 1 })
    const locked: FolderReader = {
      opendir: (p) =>
        p.endsWith("/locked")
          ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
          : reader.opendir(p),
      lstat: reader.lstat,
    }
    expect(await folderUse("/root", NO_BOUND, locked)).toEqual({
      bytes: 1,
      entries: 2,
      tooLong: Option.none(),
    })
  })
})

describe("folderUse, under a path longer than the system opens", () => {
  const deepTree = (top: string, name: string, levels: number, bytes: number) => {
    let made = nodePath.join(top, "0")
    nodeFs.mkdirSync(made)
    nodeFs.writeFileSync(nodePath.join(made, "big"), Buffer.alloc(bytes))
    for (let level = 1; level <= levels; level++) {
      const next = nodePath.join(top, String(level))
      nodeFs.mkdirSync(next)
      nodeFs.renameSync(made, nodePath.join(next, name))
      made = next
    }
    return made
  }

  it("says the folder is past a bound, as what is under it can't be measured", async () => {
    // 25 folders of 200 characters: past the longest path Linux (4,096) and macOS (1,024) open.
    const top = nodePath.join(root, "deep")
    nodeFs.mkdirSync(top)
    try {
      const deep = deepTree(top, "d".repeat(200), 25, 4_096)
      const passed = await Effect.runPromise(
        passedBound(deep).pipe(Effect.provide(NodeFileSystemLive)),
      )
      expect(
        Option.map(
          passed,
          (bound) => bound.kind === "tooLong" && bound.path.startsWith(`${deep}/`),
        ),
      ).toEqual(Option.some(true))
    } finally {
      // rm walks the tree a folder at a time, where Node's rmSync opens each whole path.
      execFileSync("rm", ["-rf", top])
    }
  })
})
