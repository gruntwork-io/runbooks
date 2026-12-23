import { describe, expect, it, spyOn } from "bun:test"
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
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { recordingFolders, removeAtOnce } from "./atOnce.ts"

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
