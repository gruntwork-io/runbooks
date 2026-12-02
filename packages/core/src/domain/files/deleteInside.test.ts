import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { FileSystem } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { deleteInside, parentOf } from "./deleteInside.ts"

// What only a real link shows is in platform-node's integration test of the
// same name. Here: which folder it checks, on each platform's separator.
describe("deleteInside", () => {
  it("checks the folder the folder is in, by either separator, before it deletes", async () => {
    const asked: Array<string> = []
    const deleted: Array<string> = []
    const fs = testFileSystem({})
    const recorded = Layer.succeed(FileSystem, {
      ...fs,
      isContainedInReal: (at, container) =>
        Effect.sync(() => {
          asked.push(`${at} in ${container}`)
          return true
        }),
      rm: (at) =>
        Effect.sync(() => {
          deleted.push(at)
        }),
    })
    for (const [folder, container] of [
      ["/work/s/a/infra", "/work/s"],
      ["C:\\work\\s\\a\\infra", "C:\\work\\s"],
    ] as const)
      await Effect.runPromise(deleteInside(folder, container).pipe(Effect.provide(recorded)))
    expect(asked).toEqual(["/work/s/a in /work/s", "C:\\work\\s\\a in C:\\work\\s"])
    expect(deleted).toEqual(["/work/s/a/infra", "C:\\work\\s\\a\\infra"])
  })

  it("takes the root for the folder a folder at the root is in", () => {
    expect([parentOf("/infra"), parentOf("/work/s/infra")]).toEqual(["/", "/work/s"])
  })
})
