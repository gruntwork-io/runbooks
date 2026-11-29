import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect } from "effect"
import { gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

// Row 4u (runbooks-reviewer on #831): a cloned repository is no one's
// review, and a link it holds can lead a write into its `.git`, where git
// reads a file as config or runs it as a hook. gitFolderPartReal finds that;
// only a real file system shows a link in the middle of a path. Layout, under a
// realpath'd temp root:
//   work/repo/.git/hooks/
//   work/repo/sub/
//   work/repo/x   -> work/repo/.git        (the clone's own link)
//   work/repo/h   -> work/repo/.git/hooks
//   work/repo/ok  -> work/repo/sub
//   work/repo/hk  -> work/repo/.git/hooks/pre-commit   (not there yet)
//   work/repo/nd  -> work/repo/.git/newdir             (not there yet)
//   work/repo/c1  -> work/repo/c2 -> work/repo/c1      (a cycle)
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

/** `gitFolderPartReal` of `written` under `folder`, on the real file system. */
const partOf = (written: string, folder = repo) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* gitFolderPartReal(yield* FileSystem, `${folder}/${written}`, folder)
    }).pipe(Effect.provide(NodeFileSystemLive)),
  )

/** What `gitFolderPartReal` of `written` under the repository fails with. */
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
    // A link whose target isn't there yet leads to it, as a write makes it there.
    expect(await partOf("hk")).toBe(".git")
    expect(await partOf("nd/f")).toBe(".git")
    // Past what exists, the parts keep their written order: the first git reads as `.git`.
    expect(await partOf("ok/new/GIT~1/.Git/f")).toBe("GIT~1")
  })

  it("finds none where links stay out of .git, and none in the root's own path", async () => {
    for (const written of ["sub/f.txt", "ok/f.txt", "ok/new/f.txt", "a/b"]) {
      expect(await partOf(written)).toBe(undefined)
    }
    // A root inside a folder git would read as `.git` is the root's own business.
    expect(await partOf("f", `${repo}/.git`)).toBe(undefined)
  })

  it("fails where the links can't be followed, so the write doesn't go ahead", async () => {
    expect((await failureOf("c1/f"))._tag).toBe("FileReadError")
  })
})
