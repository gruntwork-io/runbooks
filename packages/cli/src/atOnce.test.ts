import { describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { Effect, Layer } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { recordingFolders } from "./atOnce.ts"

describe("recordingFolders", () => {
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
