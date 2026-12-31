import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Option, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  PathOutsideRoot,
  type Root,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { type UseRootsSession, withRootsSession } from "../test-utils/rootSessions.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { makeTestFileSystem, testFileSystem } from "../test-utils/TestFileSystem.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { revealed } from "../test-utils/envSessions.ts"
import { statusOf } from "../test-utils/views.ts"
import { Caller } from "./protocol.ts"
import { Engine } from "./engine.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const withSession = <A, E>(runbook: string, use: UseRootsSession<A, E>) =>
  withRootsSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
    },
    use,
  )

const done: BlockStatus = { _tag: "Done", outcome: "success" }

const Hollow = defineTask({
  name: "Hollow",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({}),
  repository: { path: "target" },
  run: () => Stream.empty,
  instruction: () => [],
})

const failedOn = (root: Root, path: string, message: string): BlockStatus => ({
  _tag: "Failed",
  error: new PathOutsideRoot({ root, path, message }),
})
const outside = (root: Root, folder: string, path: string) =>
  failedOn(root, path, `${path} is outside the ${root} folder, ${folder}.`)
const gitFolder = (root: Root, path: string, part: string) =>
  failedOn(
    root,
    path,
    `${path} names ${part}, which git reads as a repository's own folder (.git): name another folder.`,
  )
const itself = (path: string) =>
  failedOn(
    "working",
    path,
    `${path} is the working folder itself; a repository goes in a folder inside it.`,
  )

describe("the roots", () => {
  it("are the runbook's folder and the session's own working folder, which the engine sets", async () => {
    const runbook = '<Touch id="a" label="a" root="working" path="out.txt" />'
    const runOnce = () =>
      withSession(runbook, (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("a")).toEqual(done)
          const input = rb.seen.get("a")
          if (input === undefined) throw new Error("a did not run")
          return { working: rb.working, input }
        }),
      )
    const one = await runOnce()
    const two = await runOnce()
    expect(one.input.roots).toEqual({
      runbook: "/rb",
      working: one.working,
      generated: `${one.working}/generated`,
    })
    expect(one.input.cwd).toBe(one.working)
    expect(one.input.paths).toEqual({ target: `${one.working}/out.txt` })
    expect(two.working).not.toBe(one.working)
    expect(two.input.cwd).toBe(two.working)
  })

  it("refuses a runbook opened by a relative path, which would make its folder the engine's", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* Engine
        return yield* Effect.flip(
          engine
            .openSession({ path: "rb/runbook.mdx" })
            .pipe(Effect.provideService(Caller, { origin: "person" })),
        )
      }).pipe(
        Effect.provide(
          Engine.layer({
            registry: TOY_REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestFileSystem({ "rb/runbook.mdx": '<Run id="a" />' })),
      ),
    )
    expect(result).toMatchObject({
      _tag: "RunbookUnreadable",
      path: "rb/runbook.mdx",
      message: "rb/runbook.mdx is not an absolute path.",
    })
  })
})

describe("a path a task names", () => {
  it("resolves inside its root, absolute or not", async () => {
    const runbook = [
      '<Touch id="script" label="script" root="runbook" path="scripts/a.sh" />',
      '<Touch id="plan" label="plan" root="generated" path="infra/main.tf" />',
      '<Touch id="here" label="here" root="working" path="/work" />',
    ].join("\n\n")
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("script")).toEqual(done)
        expect(yield* rb.run("plan")).toEqual(done)
        expect(rb.seen.get("script")?.paths).toEqual({ target: "/rb/scripts/a.sh" })
        expect(rb.seen.get("plan")?.paths).toEqual({
          target: `${rb.working}/generated/infra/main.tf`,
        })
        expect(yield* rb.run("here")).toEqual(outside("working", rb.working, "/work"))
      }),
    )
  })

  it("fails the run when it leaves its root, saying which root and which path", async () => {
    const runbook = [
      '<Touch id="up" label="up" root="working" path="../other" />',
      '<Touch id="etc" label="etc" root="runbook" path="/etc/passwd" />',
      '<Touch id="lost" label="lost" root="repository" path="README.md" />',
    ].join("\n\n")
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("up")).toEqual(outside("working", rb.working, "../other"))
        expect(yield* rb.run("etc")).toEqual(outside("runbook", "/rb", "/etc/passwd"))
        expect(yield* rb.run("lost")).toEqual(
          failedOn(
            "repository",
            "README.md",
            "README.md is in a repository, and the block names none.",
          ),
        )
        expect(rb.seen.size).toBe(0)
      }),
    )
  })

  it("fails the run when it names a folder git reads as a repository's own, in any root, before the task runs", async () => {
    const runbook = [
      '<Touch id="hook" label="hook" root="working" path="infra/.git/hooks/pre-commit" />',
      '<Touch id="short" label="short" root="generated" path="out\\GIT~1\\config" />',
      '<Touch id="dots" label="dots" root="runbook" path=".Git. /config" />',
    ].join("\n\n")
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("hook")).toEqual(
          gitFolder("working", "infra/.git/hooks/pre-commit", ".git"),
        )
        expect(yield* rb.run("short")).toEqual(
          gitFolder("generated", "out\\GIT~1\\config", "GIT~1"),
        )
        expect(yield* rb.run("dots")).toEqual(gitFolder("runbook", ".Git. /config", ".Git. "))
        expect(rb.seen.size).toBe(0)
      }),
    )
  })
})

describe("a clone's target", () => {
  const cloneTo = (localPath: string) =>
    withSession('<Clone id="clone" label="clone" />', (rb) =>
      Effect.gen(function* () {
        const written = localPath.replace("<working>", rb.working)
        yield* rb.set("clone", { localPath: written })
        return { status: yield* rb.run("clone"), working: rb.working, written }
      }),
    )

  it.each([".", "./", "sub/..", "nested/../."])(
    "rejects %p, which resolves to the working directory itself",
    async (localPath) => {
      expect((await cloneTo(localPath)).status).toEqual(itself(localPath))
    },
  )

  it.each([
    [".git", ".git"],
    [".GIT", ".GIT"],
    ["other/.git", ".git"],
    ["git~1", "git~1"],
  ])("rejects %p, which makes a folder above it a repository", async (localPath, part) => {
    expect((await cloneTo(localPath)).status).toEqual(gitFolder("working", localPath, part))
  })

  it("rejects the working directory's absolute path", async () => {
    const { status, working } = await cloneTo("<working>")
    expect(status).toEqual(itself(working))
  })

  it("rejects a destination outside the working directory", async () => {
    for (const localPath of ["../outside", "/outside"]) {
      const { status, working } = await cloneTo(localPath)
      expect(status).toEqual(outside("working", working, localPath))
    }
  })

  it.each(["repo", "nested/repo", "<working>/repo"])("accepts %p", async (localPath) => {
    expect((await cloneTo(localPath)).status).toEqual(done)
  })

  it("is the repository a task that names it starts in, and resolves its paths inside", async () => {
    const runbook = [
      '<Clone id="clone" label="clone" localPath="infra" />',
      '<Touch id="read" label="read" root="repository" path="README.md" repository="clone" />',
      '<Touch id="escape" label="escape" root="repository" path="../secret" repository="clone" />',
    ].join("\n\n")
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("clone")).toEqual(done)
        expect(yield* rb.run("read")).toEqual(done)
        const repository = `${rb.working}/infra`
        expect(rb.seen.get("read")?.cwd).toBe(repository)
        expect(rb.seen.get("read")?.paths).toEqual({ target: `${repository}/README.md` })
        expect(rb.seen.get("read")?.repository).toEqual({
          block: blockId("clone"),
          path: repository,
          remoteUrl: Option.none(),
          branch: Option.none(),
        })
        expect(yield* rb.run("escape")).toEqual(outside("repository", repository, "../secret"))
      }),
    )
  })

  it("gives a task that names it the branch its latest run said it checked out, and none when it said none", async () => {
    const runbook = [
      '<Clone id="clone" label="clone" localPath="infra" branch="release/1.2" />',
      '<Clone id="detached" label="detached" localPath="other" />',
      '<Touch id="read" label="read" root="repository" path="README.md" repository="clone" />',
      '<Touch id="plain" label="plain" root="repository" path="README.md" repository="detached" />',
    ].join("\n\n")
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("clone")).toEqual(done)
        expect(yield* rb.run("detached")).toEqual(done)
        expect(yield* rb.run("read")).toEqual(done)
        expect(yield* rb.run("plain")).toEqual(done)
        expect(rb.seen.get("read")?.repository?.branch).toEqual(Option.some("release/1.2"))
        expect(rb.seen.get("plain")?.repository).toEqual({
          block: blockId("detached"),
          path: `${rb.working}/other`,
          remoteUrl: Option.none(),
          branch: Option.none(),
        })
      }),
    )
  })

  it("fails a task whose optional prop names a done block that made no repository, saying which, before anything of the task runs", async () => {
    const runbook = [
      '<Hollow id="hollow" />',
      '<Touch id="read" label="read" root="repository" path="README.md" repository="hollow" />',
    ].join("\n\n")
    await withRootsSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
        blocks: { Hollow },
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("hollow")).toEqual(done)
          expect(yield* rb.run("read")).toEqual({
            _tag: "Failed",
            error: new TaskFailed({
              message:
                "The block hollow, which this block names as its repository, made no repository, so nothing of this block's ran.",
              neverStarted: { why: "other" },
            }),
          })
          expect(rb.seen.has("read")).toBe(false)
        }),
    )
  })

  it("fails a task whose required prop names a done block that made no repository, as an optional one does", async () => {
    const seen: string[] = []
    const Pull = defineTask({
      name: "Pull",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ repository: BlockId }),
      children: { kind: "none" },
      references: { repository: "repository" },
      effects: [],
      outputs: () => ({}),
      run: (_p, input) =>
        Stream.fromEffectDrain(Effect.sync(() => seen.push(input.repository.path))),
      instruction: () => [],
    })
    await withRootsSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        fileSystem: makeTestFileSystem({
          [RUNBOOK]: '<Hollow id="hollow" />\n\n<Pull id="pull" repository="hollow" />',
        }),
        blocks: { Hollow, Pull },
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("hollow")).toEqual(done)
          expect(yield* rb.run("pull")).toEqual({
            _tag: "Failed",
            error: new TaskFailed({
              message:
                "The block hollow, which this block names as its repository, made no repository, so nothing of this block's ran.",
              neverStarted: { why: "other" },
            }),
          })
          expect(seen).toEqual([])
        }),
    )
  })

  it("is the session's repository once its run is done, and its changes are what git says of that folder, until it is reset", async () => {
    const asked: string[] = []
    await withRootsSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        fileSystem: makeTestFileSystem({
          [RUNBOOK]:
            '<Clone id="clone" label="clone" localPath="infra" />\n\n<Touch id="touch" label="touch" root="working" path="a" />',
        }),
        git: {
          status: (folder) => {
            asked.push(folder)
            return Effect.succeed([{ path: "old.txt", status: "D" }])
          },
          diff: (folder) =>
            Effect.succeed([
              {
                path: "old.txt",
                changeType: "modified",
                additions: 0,
                deletions: 1,
                originalContent: `remove me in ${folder}\n`,
                isBinary: false,
              },
            ]),
        },
      },
      (rb) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const [opened] = yield* engine.listSessions
          if (opened === undefined) return yield* Effect.die("The session is not open.")
          const { session } = opened
          const clone = { session, block: blockId("clone") }
          const noRepository = { _tag: "NoRepository", session, block: "clone" }
          expect(yield* engine.getRepositories({ session })).toEqual([])
          expect(yield* Effect.flip(engine.getRepositoryChanges(clone))).toMatchObject(noRepository)

          expect(yield* rb.run("clone")).toEqual(done)
          expect(yield* rb.run("touch")).toEqual(done)
          const folder = `${rb.working}/infra`
          expect(yield* engine.getRepositories({ session })).toEqual([
            { block: blockId("clone"), folder },
          ])
          expect(yield* engine.getRepositoryChanges(clone)).toEqual({
            folder,
            files: [
              {
                path: "old.txt",
                change: "deleted",
                additions: 0,
                deletions: 1,
                diff: {
                  _tag: "Lines",
                  lines: [{ kind: "deletion", text: `remove me in ${folder}` }],
                },
              },
            ],
            total: 1,
          })
          expect(asked).toEqual([folder])
          expect(
            yield* Effect.flip(engine.getRepositoryChanges({ session, block: blockId("touch") })),
          ).toMatchObject({ _tag: "NoRepository", block: "touch" })

          yield* engine.resetBlock(clone)
          expect(yield* engine.getRepositories({ session })).toEqual([])
          expect(yield* Effect.flip(engine.getRepositoryChanges(clone))).toMatchObject(noRepository)
        }),
    )
  })

  it("leaves a repository its block keeps out of the Files panel out of the list, though a task that names it starts there and it stays registered", async () => {
    const runbook = [
      '<Clone id="shown" label="shown" localPath="infra" />',
      '<Clone id="helper" label="helper" localPath="helper" listed={false} />',
      '<Touch id="read" label="read" root="repository" path="README.md" repository="helper" />',
      '<Clone id="again" label="again" localPath="helper" />',
    ].join("\n\n")
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const [opened] = yield* engine.listSessions
        if (opened === undefined) return yield* Effect.die("The session is not open.")
        const { session } = opened
        expect(yield* rb.run("helper")).toEqual(done)
        expect(yield* engine.getRepositories({ session })).toEqual([])
        expect(yield* rb.run("shown")).toEqual(done)
        expect(yield* engine.getRepositories({ session })).toEqual([
          { block: blockId("shown"), folder: `${rb.working}/infra` },
        ])
        expect(yield* rb.run("read")).toEqual(done)
        expect(rb.seen.get("read")?.cwd).toBe(`${rb.working}/helper`)
        expect(rb.seen.get("read")?.repository).toEqual({
          block: blockId("helper"),
          path: `${rb.working}/helper`,
          remoteUrl: Option.none(),
          branch: Option.none(),
          unlisted: true,
        })
        expect(revealed(rb.seen.get("read")?.env ?? {}).REPO_FILES).toBe(`${rb.working}/helper`)
        expect(yield* rb.run("again")).toEqual(done)
        expect(yield* engine.getRepositories({ session })).toEqual([
          { block: blockId("shown"), folder: `${rb.working}/infra` },
          { block: blockId("again"), folder: `${rb.working}/helper` },
        ])
      }),
    )
  })

  it("is no repository of the session's while its run is running, though its folder is resolved", async () => {
    const started = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    await withRootsSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        fileSystem: makeTestFileSystem({
          [RUNBOOK]: '<Clone id="clone" label="clone" localPath="infra" />',
        }),
        git: { status: () => Effect.die("no repository to read while it runs") },
        cloning: Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release)),
      },
      (rb) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const [opened] = yield* engine.listSessions
          if (opened === undefined) return yield* Effect.die("The session is not open.")
          const { session } = opened
          const clone = { session, block: blockId("clone") }
          yield* engine.runBlock(clone)
          yield* Deferred.await(started)
          expect(statusOf(yield* engine.getBlock(clone))._tag).toBe("Running")
          expect(yield* engine.getRepositories({ session })).toEqual([])
          expect(yield* Effect.flip(engine.getRepositoryChanges(clone))).toMatchObject({
            _tag: "NoRepository",
            block: "clone",
          })
          yield* Deferred.succeed(release, undefined)
          yield* engine.waitForBlock({ ...clone, timeoutMillis: 5000 })
          expect(yield* engine.getRepositories({ session })).toEqual([
            { block: blockId("clone"), folder: `${rb.working}/infra` },
          ])
        }),
    )
  })

  it("gives the repository's checkout, folders and files from its folder, until it is reset", async () => {
    const disk = testFileSystem({
      [RUNBOOK]: '<Clone id="clone" label="clone" localPath="infra" />',
    })
    await withRootsSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        fileSystem: Layer.succeed(FileSystem, disk),
        git: {
          getInfo: (folder) =>
            Effect.succeed({
              branch: "main",
              refType: "branch",
              remoteUrl: `file://${folder}.git`,
            }),
          checkIgnored: () => Effect.succeed(new Set<string>()),
        },
      },
      (rb) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const [opened] = yield* engine.listSessions
          if (opened === undefined) return yield* Effect.die("The session is not open.")
          const { session } = opened
          const clone = { session, block: blockId("clone") }
          const noRepository = { _tag: "NoRepository", session, block: "clone" }
          const file = { ...clone, path: "modules/vpc.tf" }
          expect(yield* Effect.flip(engine.getRepositoryInfo(clone))).toMatchObject(noRepository)
          expect(yield* Effect.flip(engine.getRepositoryFolder(clone))).toMatchObject(noRepository)
          expect(yield* Effect.flip(engine.getRepositoryFile(file))).toMatchObject(noRepository)

          expect(yield* rb.run("clone")).toEqual(done)
          const folder = `${rb.working}/infra`
          yield* disk.mkdir(folder)
          yield* disk.mkdir(`${folder}/modules`)
          yield* disk.writeFile(`${folder}/main.tf`, "# main\n")
          yield* disk.writeFile(`${folder}/modules/vpc.tf`, "# vpc\n")
          expect(yield* engine.getRepositoryInfo(clone)).toEqual({
            folder,
            ref: "main",
            refType: "branch",
            remoteUrl: `file://${folder}.git`,
          })
          expect(yield* engine.getRepositoryFolder(clone)).toEqual({
            folder,
            entries: [
              { name: "main.tf", kind: "file" },
              { name: "modules", kind: "folder" },
            ],
          })
          expect(yield* engine.getRepositoryFolder({ ...clone, path: "modules" })).toEqual({
            folder,
            path: "modules",
            entries: [{ name: "vpc.tf", kind: "file" }],
          })
          expect(yield* engine.getRepositoryFile(file)).toEqual({
            path: "modules/vpc.tf",
            size: 6,
            content: { _tag: "Text", text: "# vpc\n" },
          })

          yield* engine.resetBlock(clone)
          expect(yield* Effect.flip(engine.getRepositoryInfo(clone))).toMatchObject(noRepository)
          expect(yield* Effect.flip(engine.getRepositoryFolder(clone))).toMatchObject(noRepository)
          expect(yield* Effect.flip(engine.getRepositoryFile(file))).toMatchObject(noRepository)
        }),
    )
  })
})
