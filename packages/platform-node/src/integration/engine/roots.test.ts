import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect } from "effect"
import { PathOutsideRoot } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { type UseRootsSession, withRootsSession } from "@runbooks/core/test-utils/rootSessions"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

// The engine's roots against the real filesystem, for what only a real
// symbolic link shows. Ported by name from electron/main/ipc/path-guard.test.ts.
// Layout, under a realpath'd temp root (macOS' /var is a symlink):
//   outside/secret.txt
//   outside/Documents/
//   rb/runbook.mdx
//   work/<session>/              <- the session's working folder
//   work/<session>/link -> outside, planted as a cloned repository might ship it
let root = ""
let outside = ""

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-roots-")))
  outside = nodePath.join(root, "outside")
  nodeFs.mkdirSync(nodePath.join(outside, "Documents"), { recursive: true })
  nodeFs.writeFileSync(nodePath.join(outside, "secret.txt"), "secret")
  nodeFs.mkdirSync(nodePath.join(root, "rb"))
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

const RUNBOOK = [
  '<Clone id="clone" label="clone" />',
  '<Touch id="link" label="link" root="working" path="link" />',
  '<Touch id="secret" label="secret" root="working" path="link/secret.txt" />',
].join("\n\n")

/** A trusted session of `RUNBOOK`, its working folder holding `link`, a symbolic link to `outside`. */
const withLinkedSession = <A, E>(use: UseRootsSession<A, E>) => {
  const file = nodePath.join(root, "rb", "runbook.mdx")
  nodeFs.writeFileSync(file, RUNBOOK)
  return withRootsSession(
    { file, workingFolders: nodePath.join(root, "work"), fileSystem: NodeFileSystemLive },
    (rb) =>
      Effect.andThen(
        Effect.sync(() => {
          nodeFs.mkdirSync(rb.working, { recursive: true })
          nodeFs.symlinkSync(outside, nodePath.join(rb.working, "link"))
        }),
        use(rb),
      ),
  )
}

const outsideWorking = (working: string, path: string): BlockStatus => ({
  _tag: "Failed",
  error: new PathOutsideRoot({
    root: "working",
    path,
    message: `${path} is outside the working folder, ${working}.`,
  }),
})

describe("the engine's roots, on the real filesystem", () => {
  it("rejects a path in the session that is a symlink to outside it", async () => {
    await withLinkedSession((rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("link")).toEqual(outsideWorking(rb.working, "link"))
        expect(yield* rb.run("secret")).toEqual(outsideWorking(rb.working, "link/secret.txt"))
        expect(rb.seen.size).toBe(0)
      }),
    )
  })

  it("says why a destination is no file name, where the file system alone would only fail to find it", async () => {
    await withLinkedSession((rb) =>
      Effect.gen(function* () {
        for (const [localPath, why] of [
          ["a\0b", "holds a NUL character, which no file name can"],
          ["x".repeat(256), "has a name of 256 bytes, past the 255 a file system takes"],
        ] as const) {
          yield* rb.set("clone", { localPath })
          const ended = yield* rb.run("clone")
          expect(ended, localPath).toMatchObject({
            _tag: "Failed",
            error: { _tag: "PathOutsideRoot", path: localPath },
          })
          expect(
            ended._tag === "Failed" && "message" in ended.error ? ended.error.message : "",
          ).toContain(why)
        }
        expect(rb.seen.size).toBe(0)
      }),
    )
  })

  it("rejects a destination reached through a symlink that points outside", async () => {
    await withLinkedSession((rb) =>
      Effect.gen(function* () {
        for (const localPath of ["link/Documents", "link"]) {
          yield* rb.set("clone", { localPath })
          expect(yield* rb.run("clone")).toEqual(outsideWorking(rb.working, localPath))
        }
      }),
    )
  })

  it("never asks to delete a folder a symlink leads outside to, and a delete sent ahead fails the run before it deletes", async () => {
    const file = nodePath.join(root, "rb", "runbook.mdx")
    nodeFs.writeFileSync(file, '<Clone id="clone" label="clone" localPath="link" fresh />')
    await withRootsSession(
      { file, workingFolders: nodePath.join(root, "work"), fileSystem: NodeFileSystemLive },
      (rb) =>
        Effect.gen(function* () {
          nodeFs.mkdirSync(rb.working, { recursive: true })
          nodeFs.symlinkSync(outside, nodePath.join(rb.working, "link"))
          for (const choice of [undefined, "delete"] as const) {
            expect((yield* rb.ask("clone", choice))._tag).toBe("Started")
            const ended = asTask((yield* rb.wait("clone")).block)
            expect(ended.status).toEqual(outsideWorking(rb.working, "link"))
            expect(ended.question).toBeUndefined()
          }
          expect(rb.seen.size).toBe(0)
          expect(nodeFs.readFileSync(nodePath.join(outside, "secret.txt"), "utf8")).toBe("secret")
        }),
    )
  })

  it("deletes, on disk, only the folder the person answered about: a stale answer asks again, and a second client's delete after a use deletes nothing", async () => {
    const file = nodePath.join(root, "rb", "runbook.mdx")
    nodeFs.writeFileSync(file, '<Clone id="clone" label="clone" fresh />')
    await withRootsSession(
      { file, workingFolders: nodePath.join(root, "work"), fileSystem: NodeFileSystemLive },
      (rb) =>
        Effect.gen(function* () {
          const repo = nodePath.join(rb.working, "repo")
          const repoB = nodePath.join(rb.working, "repo-b")
          const marker = (folder: string) => nodePath.join(folder, "marker.txt")
          for (const folder of [repo, repoB]) {
            nodeFs.mkdirSync(folder, { recursive: true })
            nodeFs.writeFileSync(marker(folder), "kept")
          }
          expect(yield* rb.ask("clone")).toEqual({ _tag: "Asked", subject: repo })
          // The folder changed after the question: its answer asks about the new one.
          yield* rb.set("clone", { localPath: "repo-b" })
          expect(yield* rb.ask("clone", "delete", repo)).toEqual({ _tag: "Asked", subject: repoB })
          expect([marker(repo), marker(repoB)].map((at) => nodeFs.existsSync(at))).toEqual([
            true,
            true,
          ])
          // One client uses repo-b; another's delete, answering the same question after, asks again.
          expect((yield* rb.ask("clone", "use", repoB))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual({
            _tag: "Done",
            outcome: "success",
          })
          expect(yield* rb.ask("clone", "delete", repoB)).toEqual({ _tag: "Asked", subject: repoB })
          expect(nodeFs.existsSync(marker(repoB))).toBe(true)
          // Answered, the delete deletes repo-b, and only repo-b.
          expect((yield* rb.ask("clone", "delete", repoB))._tag).toBe("Started")
          yield* rb.wait("clone")
          expect(nodeFs.existsSync(repoB)).toBe(false)
          expect(nodeFs.readFileSync(marker(repo), "utf8")).toBe("kept")
        }),
    )
  })

  // Row 4u: a link a cloned repository holds
  // can lead a path a block names into the repository's `.git`, where a file
  // written becomes config, or a hook git runs at the next commit.
  it("rejects a path in a repository that a link it holds leads into its .git, the file there or not yet", async () => {
    const file = nodePath.join(root, "rb", "runbook.mdx")
    const written = ["x/config", "x/hooks/new", "h/new", "ok/f.txt"]
    nodeFs.writeFileSync(
      file,
      [
        '<Clone id="clone" label="clone" />',
        ...written.map(
          (at, i) =>
            `<Touch id="t${i}" label="t${i}" root="repository" path="${at}" repository="clone" />`,
        ),
      ].join("\n\n"),
    )
    await withRootsSession(
      { file, workingFolders: nodePath.join(root, "work"), fileSystem: NodeFileSystemLive },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("clone")
          const repo = nodePath.join(rb.working, "repo")
          nodeFs.mkdirSync(nodePath.join(repo, ".git", "hooks"), { recursive: true })
          nodeFs.mkdirSync(nodePath.join(repo, "sub"))
          nodeFs.symlinkSync(nodePath.join(repo, ".git"), nodePath.join(repo, "x"))
          nodeFs.symlinkSync(nodePath.join(repo, ".git", "hooks"), nodePath.join(repo, "h"))
          nodeFs.symlinkSync(nodePath.join(repo, "sub"), nodePath.join(repo, "ok"))
          for (const [i, at] of written.slice(0, 3).entries())
            expect(yield* rb.run(`t${i}`)).toEqual({
              _tag: "Failed",
              error: new PathOutsideRoot({
                root: "repository",
                path: at,
                message: `${at} leads into .git through a symbolic link, which git reads as a repository's own folder: name another folder.`,
              }),
            })
          // A link that stays out of .git is followed, as before.
          expect(yield* rb.run("t3")).toEqual({ _tag: "Done", outcome: "success" })
          expect([...rb.seen.keys()]).toEqual(["clone", "t3"])
        }),
    )
  })

  it("makes the working folder in the folder the entry point names, and clones inside it", async () => {
    const file = nodePath.join(root, "rb", "runbook.mdx")
    nodeFs.writeFileSync(file, '<Clone id="clone" label="clone" />')
    const working = await withRootsSession(
      { file, workingFolders: nodePath.join(root, "work"), fileSystem: NodeFileSystemLive },
      (rb) =>
        Effect.gen(function* () {
          expect(nodeFs.existsSync(rb.working)).toBe(false)
          const done: BlockStatus = { _tag: "Done", outcome: "success" }
          expect(yield* rb.run("clone")).toEqual(done)
          expect(rb.seen.get("clone")?.paths).toEqual({ target: nodePath.join(rb.working, "repo") })
          return rb.working
        }),
    )
    expect(nodeFs.statSync(working).isDirectory()).toBe(true)
    expect(nodePath.dirname(working)).toBe(nodePath.join(root, "work"))
  })
})
