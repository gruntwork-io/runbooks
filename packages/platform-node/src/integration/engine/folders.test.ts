import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect } from "effect"
import type { FolderView } from "@runbooks/core/protocol"
import { type RootsSession, withRootsSession } from "@runbooks/core/test-utils/rootSessions"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

// A form's folders against the real filesystem, for what only a real
// symbolic link shows. Layout, under a realpath'd temp root:
//   outside/Documents/
//   rb/runbook.mdx
//   rb/envs/prod/
//   rb/envs/inside -> rb/envs/prod, a link to a folder in the runbook's
//   rb/linked -> outside
let root = ""

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-folders-")))
  nodeFs.mkdirSync(nodePath.join(root, "outside", "Documents"), { recursive: true })
  nodeFs.mkdirSync(nodePath.join(root, "rb", "envs", "prod"), { recursive: true })
  nodeFs.symlinkSync(
    nodePath.join(root, "rb", "envs", "prod"),
    nodePath.join(root, "rb", "envs", "inside"),
  )
  nodeFs.symlinkSync(nodePath.join(root, "outside"), nodePath.join(root, "rb", "linked"))
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

/** The block's folders, once they are listed. */
const listed = (rb: RootsSession, block: string) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 5000; tries++) {
      const folders = yield* rb.folders(block)
      if (folders !== undefined) return folders
      yield* Effect.sleep("1 millis")
    }
    return yield* Effect.die(new Error(`${block}'s folders never came.`))
  })

const withPickers = <A, E>(use: (rb: RootsSession) => Effect.Effect<A, E, never>) => {
  const file = nodePath.join(root, "rb", "runbook.mdx")
  nodeFs.writeFileSync(
    file,
    [
      '<Picker id="envs" root="envs" />',
      '<Picker id="linked" root="linked" />',
      '<Picker id="up" root="../outside" />',
    ].join("\n\n"),
  )
  return withRootsSession(
    { file, workingFolders: nodePath.join(root, "work"), fileSystem: NodeFileSystemLive },
    use,
  )
}

describe("a form's folders, on the real filesystem", () => {
  it("list no symbolic link, as today's app lists none", async () => {
    await withPickers((rb) =>
      Effect.gen(function* () {
        expect(yield* listed(rb, "envs")).toEqual({
          path: "",
          levels: [{ _tag: "Listed", folders: ["prod"] }],
        } satisfies FolderView)
      }),
    )
  })

  it("refuse a folder whose real path leaves the runbook's, through a link or `..`, and read nothing in it", async () => {
    await withPickers((rb) =>
      Effect.gen(function* () {
        expect(yield* listed(rb, "linked")).toEqual({
          path: "",
          levels: [
            { _tag: "Outside", message: `linked leads outside ${nodePath.join(root, "rb")}.` },
          ],
        } satisfies FolderView)
        expect(yield* listed(rb, "up")).toEqual({
          path: "",
          levels: [
            { _tag: "Outside", message: `../outside leads outside ${nodePath.join(root, "rb")}.` },
          ],
        } satisfies FolderView)
      }),
    )
  })
})
