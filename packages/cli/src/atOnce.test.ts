import { describe, expect, it } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from "node:fs"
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

  it("gives up in time on a folder it can't remove, and removes the ones after it", () => {
    const [stuck, next] = [filled(1), filled(1)]
    const inner = path.join(stuck, "0")
    chmodSync(inner, 0o500)
    try {
      const started = Date.now()
      removeAtOnce([stuck, next], 200)
      expect(Date.now() - started).toBeWithin(200, 5_000)
      expect([existsSync(stuck), existsSync(next)]).toEqual([true, false])
    } finally {
      chmodSync(inner, 0o700)
      removeAtOnce([stuck], 1_000)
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
