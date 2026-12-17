import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect } from "effect"
import { gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

let root = ""
let work = ""
let repo = ""

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-gitlinks-")))
  work = nodePath.join(root, "work")
  repo = nodePath.join(work, "repo")
  nodeFs.mkdirSync(nodePath.join(repo, ".git", "hooks"), { recursive: true })
  nodeFs.writeFileSync(nodePath.join(repo, ".git", "config"), "[core]\n")
  nodeFs.mkdirSync(nodePath.join(repo, "sub"))
  nodeFs.symlinkSync(nodePath.join(repo, ".git"), nodePath.join(repo, "x"))
  nodeFs.symlinkSync(nodePath.join(repo, ".git", "hooks"), nodePath.join(repo, "h"))
  nodeFs.symlinkSync(nodePath.join(repo, "sub"), nodePath.join(repo, "ok"))
  nodeFs.symlinkSync(nodePath.join(repo, ".git", "hooks", "pre-commit"), nodePath.join(repo, "hk"))
  nodeFs.symlinkSync(nodePath.join(repo, ".git", "newdir"), nodePath.join(repo, "nd"))
  nodeFs.symlinkSync(nodePath.join(repo, "c2"), nodePath.join(repo, "c1"))
  nodeFs.symlinkSync(nodePath.join(repo, "c1"), nodePath.join(repo, "c2"))
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

const partOf = (written: string, folder = repo) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* gitFolderPartReal(yield* FileSystem, `${folder}/${written}`, folder)
    }).pipe(Effect.provide(NodeFileSystemLive)),
  )

const failureOf = (written: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* Effect.flip(gitFolderPartReal(yield* FileSystem, `${repo}/${written}`, repo))
    }).pipe(Effect.provide(NodeFileSystemLive)),
  )

describe("gitFolderPartReal, on the real file system", () => {
  it("finds .git where a link leads, the file there or not yet", async () => {
    for (const written of ["x/config", "x/hooks/post-commit", "h/post-commit", "x"]) {
      expect(await partOf(written)).toBe(".git")
    }
    expect(await partOf("hk")).toBe(".git")
    expect(await partOf("nd/f")).toBe(".git")
    expect(await partOf("ok/new/GIT~1/.Git/f")).toBe("GIT~1")
  })

  it("finds none where links stay out of .git, and none in the root's own path", async () => {
    for (const written of ["sub/f.txt", "ok/f.txt", "ok/new/f.txt", "a/b"]) {
      expect(await partOf(written)).toBe(undefined)
    }
    expect(await partOf("f", `${repo}/.git`)).toBe(undefined)
  })

  it("fails where the links can't be followed, so the write doesn't go ahead", async () => {
    expect((await failureOf("c1/f"))._tag).toBe("FileReadError")
  })
})
