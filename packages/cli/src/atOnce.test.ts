import { describe, expect, it } from "bun:test"
import { existsSync, rmdirSync } from "node:fs"
import { Effect, Layer } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { recordingFolders } from "./atOnce.ts"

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
