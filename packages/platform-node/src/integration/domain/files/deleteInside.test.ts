import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect } from "effect"
import { deleteInside } from "@runbooks/core/domain/files/deleteInside"
import { PathTraversalError } from "@runbooks/core/errors"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

// Deleting a run's folder against the real filesystem, for what only a real
// symbolic link, made after the run resolved its paths, shows. Layout, under
// a realpath'd temp root:
//   outside/a/infra/precious.txt     <- what a swapped link would lead to
//   work/a/infra/main.tf, .git/HEAD  <- the folder a run deletes
let root = ""
const at = (...parts: string[]) => nodePath.join(root, ...parts)

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-delete-")))
  nodeFs.mkdirSync(at("outside", "a", "infra"), { recursive: true })
  nodeFs.writeFileSync(at("outside", "a", "infra", "precious.txt"), "precious")
  nodeFs.mkdirSync(at("work", "a", "infra", ".git"), { recursive: true })
  nodeFs.writeFileSync(at("work", "a", "infra", "main.tf"), "resource {}\n")
  nodeFs.writeFileSync(at("work", "a", "infra", ".git", "HEAD"), "ref: refs/heads/main\n")
})

afterEach(() => {
  // A test may leave a folder it may not write in.
  if (nodeFs.existsSync(at("work", "a", "infra", "ro")))
    nodeFs.chmodSync(at("work", "a", "infra", "ro"), 0o755)
  nodeFs.rmSync(root, { recursive: true, force: true })
})

const run = (folder: string, container: string) =>
  Effect.runPromise(
    deleteInside(folder, container).pipe(
      Effect.match({ onFailure: (error) => error, onSuccess: () => "deleted" as const }),
      Effect.provide(NodeFileSystemLive),
    ),
  )

describe("deleting a folder only while it is inside its container", () => {
  it("deletes the folder, with everything in it", async () => {
    expect(await run(at("work", "a", "infra"), at("work"))).toBe("deleted")
    expect(nodeFs.existsSync(at("work", "a", "infra"))).toBe(false)
    expect(nodeFs.existsSync(at("work", "a"))).toBe(true)
  })

  it("deletes nothing once a folder on its way was swapped for a link that leads out", async () => {
    // As something did between the run resolving its paths and its delete.
    nodeFs.renameSync(at("work", "a"), at("work", "a-was"))
    nodeFs.symlinkSync(at("outside", "a"), at("work", "a"))
    expect(await run(at("work", "a", "infra"), at("work"))).toEqual(
      new PathTraversalError({
        path: at("work", "a", "infra"),
        message: `Runbooks deleted nothing: ${at("work", "a", "infra")} now leads out of ${at("work")} through a symbolic link, or the links on its way can't be followed.`,
      }),
    )
    expect(nodeFs.readFileSync(at("outside", "a", "infra", "precious.txt"), "utf8")).toBe(
      "precious",
    )
    expect(nodeFs.existsSync(at("work", "a-was", "infra", "main.tf"))).toBe(true)
  })

  it("follows a link on the way that stays inside, and removes the folder, when it is a link, as a link, wherever it leads", async () => {
    nodeFs.renameSync(at("work", "a"), at("work", "b"))
    nodeFs.symlinkSync(at("work", "b"), at("work", "a"))
    nodeFs.mkdirSync(at("work", "kept"))
    nodeFs.writeFileSync(at("work", "kept", "file.txt"), "kept")
    nodeFs.symlinkSync(at("work", "kept"), at("work", "b", "link"))
    expect(await run(at("work", "a", "infra"), at("work"))).toBe("deleted")
    expect(nodeFs.existsSync(at("work", "b", "infra"))).toBe(false)
    expect(await run(at("work", "a", "link"), at("work"))).toBe("deleted")
    expect(nodeFs.existsSync(at("work", "b", "link"))).toBe(false)
    expect(nodeFs.readFileSync(at("work", "kept", "file.txt"), "utf8")).toBe("kept")
    // A link that leads out goes too, as a link: what it leads to stays.
    nodeFs.symlinkSync(at("outside", "a"), at("work", "b", "out"))
    expect(await run(at("work", "a", "out"), at("work"))).toBe("deleted")
    expect(nodeFs.existsSync(at("work", "b", "out"))).toBe(false)
    expect(nodeFs.readFileSync(at("outside", "a", "infra", "precious.txt"), "utf8")).toBe(
      "precious",
    )
  })

  it("follows the container's own links, as the run's paths were resolved", async () => {
    nodeFs.symlinkSync(at("work"), at("work-link"))
    expect(await run(at("work-link", "a", "infra"), at("work-link"))).toBe("deleted")
    expect(nodeFs.existsSync(at("work", "a", "infra"))).toBe(false)
  })

  it("deletes nothing when it can't follow the links on the way", async () => {
    nodeFs.renameSync(at("work", "a"), at("work", "a-was"))
    nodeFs.symlinkSync(at("work", "a"), at("work", "a"))
    const refused = await run(at("work", "a", "infra"), at("work"))
    expect(refused).toEqual(
      new PathTraversalError({
        path: at("work", "a", "infra"),
        message: `Runbooks deleted nothing: ${at("work", "a", "infra")} now leads out of ${at("work")} through a symbolic link, or the links on its way can't be followed.`,
      }),
    )
    expect(nodeFs.existsSync(at("work", "a-was", "infra", "main.tf"))).toBe(true)
  })

  // Root may write anywhere, so the delete can't stop part of the way for it.
  it.skipIf(process.getuid?.() === 0)(
    "fails with the write's own error when it stops part of the way, which may have deleted some of it",
    async () => {
      nodeFs.mkdirSync(at("work", "a", "infra", "ro"))
      nodeFs.writeFileSync(at("work", "a", "infra", "ro", "x.txt"), "x")
      nodeFs.chmodSync(at("work", "a", "infra", "ro"), 0o555)
      const failed = await run(at("work", "a", "infra"), at("work"))
      expect(failed).toMatchObject({ _tag: "FileWriteError" })
      // Node says EACCES of the file it can't delete; Bun, ENOTEMPTY of the folder it can't empty.
      expect(String((failed as { cause: unknown }).cause)).toMatch(/EACCES|ENOTEMPTY/)
      expect(nodeFs.existsSync(at("work", "a", "infra", "ro", "x.txt"))).toBe(true)
    },
  )
})
