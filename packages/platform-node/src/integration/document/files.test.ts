// The unreadable cases need a user other than root, as CI's.
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Schema } from "effect"
import { RunbookPath } from "@runbooks/blocks-core/contract"
import {
  RUNBOOK_FILE_LIMITS,
  readRunbookFile,
  readRunbookFolder,
} from "@runbooks/core/document/files"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  runbookFilesContract,
  type Tree,
  treeEntries,
} from "@runbooks/core/test-utils/runbookFilesContract"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

const worlds: string[] = []
const locked: string[] = []

afterAll(() => {
  for (const folder of locked) nodeFs.chmodSync(folder, 0o700)
  for (const world of worlds) nodeFs.rmSync(world, { recursive: true, force: true })
})

const fileSystem = Effect.runSync(Effect.provide(FileSystem, NodeFileSystemLive))

runbookFilesContract("on disk", {
  lay: (tree: Tree) => {
    const world = nodeFs.realpathSync(
      nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbook-files-")),
    )
    worlds.push(world)
    const folder = nodePath.join(world, "rb")
    nodeFs.mkdirSync(folder)
    const entries = treeEntries(tree)
    for (const [relative, entry] of entries) {
      const at = nodePath.resolve(folder, relative)
      nodeFs.mkdirSync(nodePath.dirname(at), { recursive: true })
      switch (entry.kind) {
        case "file":
          nodeFs.writeFileSync(at, entry.content)
          nodeFs.chmodSync(at, entry.mode ?? 0o644)
          break
        case "link":
          nodeFs.symlinkSync(nodePath.resolve(folder, entry.to), at)
          break
        case "folder":
          nodeFs.mkdirSync(at, { recursive: true })
          break
        case "special":
          if (spawnSync("mkfifo", [at]).status !== 0) throw new Error(`mkfifo ${at} failed`)
          break
      }
    }
    for (const [relative, entry] of entries) {
      if (entry.kind !== "folder") continue
      const at = nodePath.resolve(folder, relative)
      locked.push(at)
      nodeFs.chmodSync(at, entry.mode ?? 0o755)
    }
    return Promise.resolve({ folder, fileSystem })
  },
})

test("keeps no more memory behind a file's bytes than the file holds, read alone, in a named folder or in the scripts' copy", async () => {
  const world = nodeFs.realpathSync(
    nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbook-files-")),
  )
  worlds.push(world)
  const folder = nodePath.join(world, "rb")
  const sizes = { "lib/greet.sh": 15, "lib/big.bin": 100_000 }
  nodeFs.mkdirSync(nodePath.join(folder, "lib"), { recursive: true })
  for (const [file, size] of Object.entries(sizes))
    nodeFs.writeFileSync(nodePath.join(folder, file), "x".repeat(size))
  const read = await Effect.runPromise(
    Effect.gen(function* () {
      const bytesOf = (
        fact: Effect.Success<ReturnType<typeof readRunbookFile>>,
      ): ReadonlyArray<readonly [string, Uint8Array]> =>
        fact._tag === "Found" ? fact.texts.map((text) => [text.path, text.bytes]) : []
      const copy = yield* readRunbookFolder(folder, {})
      return [
        [
          "the layer",
          yield* fileSystem.readFileBuffer(nodePath.join(folder, "lib/greet.sh"), {
            upTo: RUNBOOK_FILE_LIMITS.fileBytes + 1,
          }),
        ],
        ...bytesOf(yield* readRunbookFile(folder, Schema.decodeSync(RunbookPath)("lib/greet.sh"))),
        ...bytesOf(yield* readRunbookFile(folder, Schema.decodeSync(RunbookPath)("lib"))),
        ...(copy._tag === "Read"
          ? [...copy.files].map(([file, { bytes }]) => [`the copy's ${file}`, bytes] as const)
          : []),
      ] as const
    }).pipe(Effect.provideService(FileSystem, fileSystem)),
  )
  const kept = read.map(
    ([label, bytes]) =>
      [
        label,
        bytes.byteLength,
        bytes.buffer.byteLength <= bytes.byteLength + Buffer.poolSize,
      ] as const,
  )
  expect(kept).toEqual([
    ["the layer", 15, true],
    ["lib/greet.sh", 15, true],
    ["lib/big.bin", 100_000, true],
    ["lib/greet.sh", 15, true],
    ["the copy's lib/big.bin", 100_000, true],
    ["the copy's lib/greet.sh", 15, true],
  ])
})
