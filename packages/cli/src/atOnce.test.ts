import { describe, expect, it, spyOn } from "bun:test"
import * as nodeFs from "node:fs"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { savedEnv } from "@runbooks/core/test-utils/savedEnv"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { recordingFolders, removeAtOnce, removeIfUnused } from "./atOnce.ts"

const filled = (files: number) => {
  const folder = mkdtempSync(path.join(tmpdir(), "runbooks-at-once-"))
  for (let at = 0; at < files; at++) {
    const inner = path.join(folder, String(at % 40))
    mkdirSync(inner, { recursive: true })
    writeFileSync(path.join(inner, String(at)), "")
  }
  return folder
}

const bitsOf = (at: string) => statSync(at).mode & 0o777

describe("removeAtOnce", () => {
  it("leaves no folder that something else is deleting in at the same time", async () => {
    for (let round = 0; round < 20; round++) {
      const folder = filled(400)
      const other = rm(folder, { recursive: true, force: true }).catch(() => {})
      await Bun.sleep(1)
      removeAtOnce([folder], 10_000)
      expect({ round, there: existsSync(folder) }).toEqual({ round, there: false })
      await other
    }
  })

  it("gives up in time on a folder it can't remove, removes the ones after it, and changes no folder outside", () => {
    const [parent, next] = [filled(0), filled(1)]
    const stuck = path.join(parent, "stuck")
    mkdirSync(stuck)
    chmodSync(parent, 0o500)
    try {
      const started = Date.now()
      removeAtOnce([stuck, next], 200)
      expect(Date.now() - started).toBeWithin(200, 5_000)
      expect([existsSync(stuck), existsSync(next)]).toEqual([true, false])
      expect(bitsOf(parent)).toBe(0o500)
    } finally {
      chmodSync(parent, 0o700)
      removeAtOnce([parent], 1_000)
    }
  })

  it("removes a folder made read-only, leaving alone what a link in it leads to", () => {
    const [folder, outside] = [filled(2), filled(1)]
    const inner = path.join(folder, "0")
    const kept = path.join(outside, "0")
    symlinkSync(outside, path.join(inner, "folder-out"))
    symlinkSync(path.join(kept, "0"), path.join(inner, "file-out"))
    chmodSync(path.join(kept, "0"), 0o444)
    chmodSync(path.join(folder, "1"), 0o000)
    for (const each of [kept, outside, inner, folder]) chmodSync(each, 0o555)
    try {
      removeAtOnce([folder], 10_000)
      expect(existsSync(folder)).toBe(false)
      expect([outside, kept, path.join(kept, "0")].map(bitsOf)).toEqual([0o555, 0o555, 0o444])
    } finally {
      removeAtOnce([folder, outside], 10_000)
    }
  })

  it("stops opening a large folder when its time is up, once it has tried each other one", () => {
    const [large, next] = [filled(40), filled(1)]
    const inner = readdirSync(large).map((name) => path.join(large, name))
    for (const each of [...inner, large]) chmodSync(each, 0o555)
    let now = 0
    const clock = spyOn(Date, "now").mockImplementation(() => now++)
    try {
      removeAtOnce([large, next], 10)
    } finally {
      clock.mockRestore()
    }
    try {
      expect([existsSync(large), existsSync(next)]).toEqual([true, false])
      expect(inner.filter((each) => bitsOf(each) !== 0o555).length).toBeWithin(1, 10)
    } finally {
      removeAtOnce([large], 10_000)
    }
  })
})

const mcpFolder = (...inWorking: ReadonlyArray<string>) => {
  const folder = mkdtempSync(path.join(tmpdir(), "runbooks-at-once-"))
  for (const each of inWorking) mkdirSync(path.join(folder, "working", each), { recursive: true })
  return folder
}

const treeOf = (folder: string) =>
  existsSync(folder) ? readdirSync(folder, { recursive: true }).map(String).sort() : "gone"

describe("removeIfUnused", () => {
  it("removes a folder with no working folder, and one whose sessions' folders are empty", () => {
    for (const folder of [mcpFolder(), mcpFolder("a", "b")]) {
      removeIfUnused(folder)
      expect(treeOf(folder)).toBe("gone")
    }
  })

  const used: ReadonlyArray<readonly [string, (working: string) => void]> = [
    ["an empty file in a session's folder", (w) => writeFileSync(path.join(w, "b", "made"), "")],
    ["an empty folder in a session's folder", (w) => mkdirSync(path.join(w, "b", "made"))],
    ["a file in working", (w) => writeFileSync(path.join(w, "c"), "")],
    ["a link in working", (w) => symlinkSync(path.join(w, "a"), path.join(w, "c"))],
  ]
  for (const [what, write] of used)
    it(`changes nothing beside ${what}, the empty folders too`, () => {
      const folder = mcpFolder("a", "b")
      write(path.join(folder, "working"))
      const before = treeOf(folder)
      removeIfUnused(folder)
      expect(treeOf(folder)).toEqual(before)
    })

  it.skipIf(process.getuid?.() === 0)("keeps a session's folder it can't read", () => {
    const folder = mcpFolder("a", "b")
    const locked = path.join(folder, "working", "b")
    chmodSync(locked, 0o000)
    try {
      removeIfUnused(folder)
      expect([bitsOf(locked), readdirSync(path.join(folder, "working")).sort()]).toEqual([
        0,
        ["a", "b"],
      ])
    } finally {
      chmodSync(locked, 0o700)
    }
  })

  it("follows no link in place of working, so the empty folders it leads to stay", () => {
    const [folder, outside] = [mcpFolder(), mcpFolder("a", "b")]
    const working = path.join(folder, "working")
    symlinkSync(path.join(outside, "working"), working)
    removeIfUnused(folder)
    expect([
      treeOf(path.join(outside, "working")),
      nodeFs.lstatSync(working).isSymbolicLink(),
    ]).toEqual([["a", "b"], true])
  })

  it("keeps what is written after it has looked", () => {
    const folder = mcpFolder("a")
    const written = path.join(folder, "working", "a", "made")
    const session = path.dirname(written)
    const real = nodeFs.readdirSync
    const look = spyOn(nodeFs, "readdirSync").mockImplementation(((
      ...args: Parameters<typeof real>
    ) => {
      const found = real(...args)
      if (args[0] === session) writeFileSync(written, "")
      return found
    }) as typeof real)
    try {
      removeIfUnused(folder)
    } finally {
      look.mockRestore()
    }
    expect(existsSync(written)).toBe(true)
  })
})

describe("recordingFolders", () => {
  it("makes and lists a temporary folder in one synchronous step, so no signal comes between", () => {
    const folders = new Set<string>()
    const files = Effect.runSync(
      Effect.provide(FileSystem, recordingFolders(folders).pipe(Layer.provide(NodeFileSystemLive))),
    )
    const folder = Effect.runSync(files.mkdtemp("runbooks-at-once-"))
    try {
      expect([...folders]).toEqual([folder])
    } finally {
      rmdirSync(folder)
    }
  })

  it.each([
    ["a file", "ENOTDIR", (at: string) => writeFileSync(at, "")],
    ["a folder that can't be written to", "EACCES", (at: string) => mkdirSync(at, 0o500)],
    ["a folder that isn't there", "ENOENT", () => {}],
  ] as const)("says why it can't make one with TMPDIR %s", async (_what, code, make) => {
    const env = savedEnv(process.env)
    const parent = filled(0)
    const at = path.join(parent, "tmp")
    make(at)
    env.set("TMPDIR", at)
    try {
      const folders = new Set<string>()
      const failed = await Effect.gen(function* () {
        return yield* Effect.flip((yield* FileSystem).mkdtemp("runbooks-at-once-"))
      }).pipe(
        Effect.provide(recordingFolders(folders).pipe(Layer.provide(NodeFileSystemLive))),
        Effect.runPromise,
      )
      expect(failed.cause).toMatchObject({ code })
      expect(String(failed.cause)).toContain(path.join(at, "runbooks-at-once-"))
      expect([...folders]).toEqual([])
    } finally {
      env.restore()
      removeAtOnce([parent], 1_000)
    }
  })

  it("keeps a folder on the list while it is still there, though its removal said it went well", async () => {
    const folders = new Set<string>()
    const removesNothing = Layer.effect(
      FileSystem,
      Effect.map(FileSystem, (files) => FileSystem.of({ ...files, rm: () => Effect.void })),
    ).pipe(Layer.provide(NodeFileSystemLive))
    const folder = await Effect.gen(function* () {
      const fs = yield* FileSystem
      const made = yield* fs.mkdtemp("runbooks-at-once-")
      yield* fs.rm(made, { recursive: true })
      return made
    }).pipe(
      Effect.provide(recordingFolders(folders).pipe(Layer.provide(removesNothing))),
      Effect.runPromise,
    )
    expect([...folders]).toEqual([folder])
    rmdirSync(folder)
  })

  it("lists a temporary folder from when it is made until it is removed, and keeps one it could not remove", async () => {
    const folders = new Set<string>()
    await Effect.gen(function* () {
      const fs = yield* FileSystem
      const folder = yield* fs.mkdtemp("runbooks-at-once-")
      expect([...folders]).toEqual([folder])
      expect(existsSync(folder)).toBe(true)

      yield* Effect.flip(fs.rm(folder))
      expect([...folders]).toEqual([folder])

      yield* fs.rm(folder, { recursive: true })
      expect([...folders]).toEqual([])
      expect(existsSync(folder)).toBe(false)
    }).pipe(
      Effect.provide(recordingFolders(folders).pipe(Layer.provide(NodeFileSystemLive))),
      Effect.runPromise,
    )
  })
})
