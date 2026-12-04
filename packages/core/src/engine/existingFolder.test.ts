/**
 * A run that makes its repository's folder anew (`makesRepository`), when
 * that folder is already there: the engine starts nothing and the block
 * asks the person (`BlockSummary.existingFolder`) until a run answers,
 * CancelBlock withdraws it, or it no longer holds. The run is told the
 * answer (`TaskInput.existingFolder`), and the toy Clone deletes the folder
 * when told to, as GitClone does. An answer that names a folder holds only
 * while the block asks about that folder. An agent never deletes, and a
 * question its run met says so.
 */
import { describe, expect, it } from "bun:test"
import { Clock, Deferred, Effect, Fiber, Layer, Option, Schema } from "effect"
import { BlockId, PathOutsideRoot } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  type RootsSession,
  type UseRootsSession,
  withRootsSession,
} from "../test-utils/rootSessions.ts"
import { Caller, Forbidden, type RunResult } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const done: BlockStatus = { _tag: "Done", outcome: "success" }
const gone: RunResult = { _tag: "Refused", reason: { _tag: "ExistingFolderGone" } }
const unchecked: RunResult = { _tag: "Refused", reason: { _tag: "ExistingFolderUnchecked" } }

/**
 * A trusted session of `runbook`, over an in-memory file system the test
 * reaches too (`reach` gives the engine another view of it), with agent
 * access on, and an agent's runs approved first only when
 * `confirmAgentRuns` says so.
 */
const withSession = <A, E>(
  runbook: string,
  use: (rb: RootsSession, fs: FileSystemShape) => ReturnType<UseRootsSession<A, E>>,
  options: {
    readonly confirmAgentRuns?: boolean
    readonly reach?: (fs: FileSystemShape) => FileSystemShape
    /** What each Clone run does before it ends, to hold it running. */
    readonly cloning?: Effect.Effect<void>
  } = {},
) => {
  const fs = testFileSystem({ [RUNBOOK]: runbook })
  return withRootsSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      fileSystem: Layer.succeed(FileSystem, options.reach?.(fs) ?? fs),
      ...(options.cloning === undefined ? {} : { cloning: options.cloning }),
      settings: { agentAccess: true, confirmAgentRuns: options.confirmAgentRuns ?? false },
    },
    (rb) => use(rb, fs),
  )
}

/** Sends `command` as an agent. */
const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const FRESH = '<Clone id="clone" label="clone" fresh />'

/** Makes `folder` with a file in it that no run makes, and gives that file's path. */
const marked = (fs: FileSystemShape, folder: string) =>
  Effect.gen(function* () {
    yield* fs.mkdir(folder, { recursive: true })
    yield* fs.writeFile(`${folder}/marker.txt`, "kept")
    return `${folder}/marker.txt`
  }).pipe(Effect.orDie)

/** The session's `ExistingFolderChanged` events, each the folder it says, or undefined once withdrawn. */
const questionsOf = (rb: RootsSession, block = "clone") =>
  Effect.map(rb.events, (events) =>
    events.flatMap(({ event }) =>
      event._tag === "ExistingFolderChanged" && event.block === blockId(block)
        ? [event.existingFolder]
        : [],
    ),
  )

describe("a run whose folder is already there", () => {
  it("starts nothing, and the block asks what to do with the folder, keeping its status", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        expect(yield* rb.run("clone")).toEqual(done)
        rb.seen.clear()
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder).pipe(Effect.orDie)

        expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: folder })
        const view = yield* rb.view("clone")
        expect(view.existingFolder).toEqual({
          path: folder,
          inWorkingFolder: "repo",
          origin: "person",
        })
        expect(view.status).toEqual(done)
        expect(view.actions).toContain("cancel")
        expect(view.actions).toContain("run")
        expect(rb.seen.size).toBe(0)
        expect(yield* questionsOf(rb)).toEqual([
          { path: folder, inWorkingFolder: "repo", origin: "person" },
        ])
        // Asked again, the same: one question, logged once.
        expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: folder })
        expect(yield* questionsOf(rb)).toHaveLength(1)
      }),
    )
  })

  it("gives the folder no label in the working folder where its text can't: a \\ in its name on macOS or Linux", async () => {
    await withSession(
      String.raw`<Clone id="clone" label="clone" fresh localPath="a\b" />`,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = String.raw`${rb.working}/a\b`
          yield* fs.mkdir(folder).pipe(Effect.orDie)
          expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: folder })
          expect((yield* rb.view("clone")).existingFolder).toEqual({
            path: folder,
            origin: "person",
          })
        }),
    )
  })

  it("runs with delete or use when the person answers the question about that folder, and the question goes; delete deletes it", async () => {
    for (const choice of ["delete", "use"] as const)
      await withSession(FRESH, (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          const marker = yield* marked(fs, folder)
          expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: folder })

          expect((yield* rb.ask("clone", choice, folder))._tag).toBe("Started")
          const ended = yield* rb.wait("clone")
          expect(ended.block.status).toEqual(done)
          expect(ended.block.existingFolder).toBeUndefined()
          expect(ended.block.actions).not.toContain("cancel")
          expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some(choice))
          expect(yield* fs.exists(marker)).toBe(choice === "use")
          expect(yield* questionsOf(rb)).toEqual([
            { path: folder, inWorkingFolder: "repo", origin: "person" },
            undefined,
          ])
        }),
      )
  })

  it("is left as it was when the person cancels: nothing runs, and a done block keeps its outputs", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        expect(yield* rb.run("clone")).toEqual(done)
        const before = yield* rb.view("clone")
        rb.seen.clear()
        yield* fs.mkdir(`${rb.working}/repo`).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")

        expect(yield* rb.cancel("clone")).toBe("cancelled")
        const after = yield* rb.view("clone")
        expect(after.existingFolder).toBeUndefined()
        expect(after.status).toEqual(before.status)
        expect(after.outputs).toEqual(before.outputs)
        expect(after.actions).toEqual(before.actions)
        expect(rb.seen.size).toBe(0)
        expect(yield* fs.exists(`${rb.working}/repo`)).toBe(true)
      }),
    )
  })

  it("goes when the block would no longer start as asked: a value it reads changed, or it was reset", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
        yield* rb.set("clone", { localPath: "other" })
        expect((yield* rb.view("clone")).existingFolder).toBeUndefined()

        yield* rb.set("clone", { localPath: "repo" })
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
        yield* rb.reset("clone")
        expect((yield* rb.view("clone")).existingFolder).toBeUndefined()
        expect(rb.seen.size).toBe(0)
      }),
    )
  })

  it("goes when the runbook is reloaded, even when only another block's label changed", async () => {
    const other = (label: string) =>
      `${FRESH}\n\n<Touch id="other" label="${label}" root="working" path="notes.txt" />`
    await withSession(other("other"), (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")

        yield* fs.writeFile(RUNBOOK, other("renamed")).pipe(Effect.orDie)
        yield* rb.reload
        expect((yield* rb.view("clone")).existingFolder).toBeUndefined()
        expect(yield* questionsOf(rb)).toEqual([
          { path: folder, inWorkingFolder: "repo", origin: "person" },
          undefined,
        ])
        // Asked again, the block asks again, and the answer to that question holds.
        expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: folder })
        expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
        expect((yield* rb.wait("clone")).block.status).toEqual(done)
      }),
    )
  })

  it("runs at once, told nothing, when the folder isn't there; an answer sent ahead is passed on", async () => {
    await withSession(FRESH, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("clone")).toEqual(done)
        expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.none())
        yield* rb.set("clone", { localPath: "elsewhere" })
        expect((yield* rb.ask("clone", "use"))._tag).toBe("Started")
        expect((yield* rb.wait("clone")).block.status).toEqual(done)
        expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some("use"))
      }),
    )
  })

  it("runs with an answer its sender sent ahead, saying so, the folder there: nothing is asked, and delete deletes it", async () => {
    for (const choice of ["delete", "use"] as const)
      await withSession(FRESH, (rb, fs) =>
        Effect.gen(function* () {
          const marker = yield* marked(fs, `${rb.working}/repo`)
          expect((yield* rb.ask("clone", choice))._tag).toBe("Started")
          expect((yield* rb.wait("clone")).block.status).toEqual(done)
          expect(yield* questionsOf(rb)).toEqual([])
          expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some(choice))
          expect(yield* fs.exists(marker)).toBe(choice === "use")
        }),
      )
  })

  it("is never asked of a run that takes the folder that is there", async () => {
    await withSession('<Clone id="clone" label="clone" />', (rb, fs) =>
      Effect.gen(function* () {
        yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
        expect(yield* rb.run("clone")).toEqual(done)
        expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.none())
      }),
    )
  })

  it("is not asked of a folder outside the working folder: the run fails as it would, before anything is deleted, and an answer naming it is refused", async () => {
    await withSession(
      '<Clone id="clone" label="clone" fresh localPath="../elsewhere" />',
      (rb, fs) =>
        Effect.gen(function* () {
          const marker = yield* marked(fs, "/work/elsewhere")
          for (const choice of [undefined, "delete"] as const) {
            expect((yield* rb.ask("clone", choice))._tag).toBe("Started")
            expect((yield* rb.wait("clone")).block.status).toEqual({
              _tag: "Failed",
              error: new PathOutsideRoot({
                root: "working",
                path: "../elsewhere",
                message: `../elsewhere is outside the working folder, ${rb.working}.`,
              }),
            })
          }
          expect(yield* rb.ask("clone", "delete", "/work/elsewhere")).toEqual(gone)
          expect(rb.seen.size).toBe(0)
          expect(yield* fs.exists(marker)).toBe(true)
        }),
    )
  })

  it("waits, for wait_for_block, until the person answers", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
        expect((yield* rb.wait("clone", 50)).timedOut).toBe(true)
        const waiting = yield* Effect.forkChild(rb.wait("clone"))
        expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
        const ended = yield* Fiber.join(waiting)
        expect(ended.timedOut).toBe(false)
        expect(ended.block.status).toEqual(done)
      }),
    )
  })

  it("starts the run when the file system doesn't say in time whether the folder is there: the run looks again", async () => {
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
          const before = yield* Clock.currentTimeMillis
          expect((yield* rb.ask("clone"))._tag).toBe("Started")
          expect((yield* Clock.currentTimeMillis) - before).toBeLessThan(4000)
          expect((yield* rb.wait("clone")).block.status).toEqual(done)
          expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.none())
        }),
      {
        reach: (fs) => ({
          ...fs,
          exists: (at) => (at.endsWith("/repo") ? Effect.never : fs.exists(at)),
        }),
      },
    )
  }, 10_000)

  it("refuses a reply when the file system doesn't say in time whether its folder is still there, keeping the question", async () => {
    let slow = false
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          const marker = yield* marked(fs, folder)
          expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
          slow = true
          expect(yield* rb.ask("clone", "delete", folder)).toEqual(unchecked)
          expect((yield* rb.view("clone")).existingFolder).toEqual({
            path: folder,
            inWorkingFolder: "repo",
            origin: "person",
          })
          expect(rb.seen.size).toBe(0)
          slow = false
          expect(yield* fs.exists(marker)).toBe(true)
        }),
      {
        reach: (fs) => ({
          ...fs,
          exists: (at) => (slow && at.endsWith("/repo") ? Effect.never : fs.exists(at)),
        }),
      },
    )
  }, 10_000)
})

describe("an answer about a folder the block doesn't ask about now", () => {
  it("asks about the folder the run makes now, and is refused when none is in the way: nothing is deleted", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const [repo, repoB] = [`${rb.working}/repo`, `${rb.working}/repo-b`]
        const markers = [yield* marked(fs, repo), yield* marked(fs, repoB)]
        expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: repo })

        yield* rb.set("clone", { localPath: "repo-b" })
        expect(yield* rb.ask("clone", "delete", repo)).toEqual({
          _tag: "ExistingFolder",
          path: repoB,
        })
        expect((yield* rb.view("clone")).existingFolder).toEqual({
          path: repoB,
          inWorkingFolder: "repo-b",
          origin: "person",
        })

        yield* rb.set("clone", { localPath: "repo-c" })
        expect(yield* rb.ask("clone", "delete", repoB)).toEqual(gone)
        expect((yield* rb.view("clone")).existingFolder).toBeUndefined()

        expect(rb.seen.size).toBe(0)
        for (const marker of markers) expect(yield* fs.exists(marker)).toBe(true)
      }),
    )
  })

  it("asks again after Cancel or Reset withdrew the question it answers, and deletes nothing", async () => {
    for (const withdraw of ["cancel", "reset"] as const)
      await withSession(FRESH, (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          const marker = yield* marked(fs, folder)
          expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
          yield* rb[withdraw]("clone")
          expect((yield* rb.view("clone")).existingFolder).toBeUndefined()

          expect(yield* rb.ask("clone", "delete", folder)).toEqual({
            _tag: "ExistingFolder",
            path: folder,
          })
          expect(rb.seen.size).toBe(0)
          expect(yield* fs.exists(marker)).toBe(true)
        }),
      )
  })

  it("asks again when another client answered first: one uses the folder, and the other's delete after it deletes nothing", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        const marker = yield* marked(fs, folder)
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")

        expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
        expect((yield* rb.wait("clone")).block.status).toEqual(done)
        expect(yield* rb.ask("clone", "delete", folder)).toEqual({
          _tag: "ExistingFolder",
          path: folder,
        })
        expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some("use"))
        expect(yield* fs.exists(marker)).toBe(true)
      }),
    )
  })

  it("is refused once the folder is gone, and the question goes", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
        yield* fs.rm(folder, { recursive: true }).pipe(Effect.orDie)

        expect(yield* rb.ask("clone", "use", folder)).toEqual(gone)
        expect((yield* rb.view("clone")).existingFolder).toBeUndefined()
        expect(yield* questionsOf(rb)).toEqual([
          { path: folder, inWorkingFolder: "repo", origin: "person" },
          undefined,
        ])
        expect(rb.seen.size).toBe(0)
      }),
    )
  })
})

describe("a Cancel on the question about a folder", () => {
  it("withdraws that question only, and is notAsked, changing nothing, when the block asks about another folder or none", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        const marker = yield* marked(fs, folder)
        expect(yield* rb.cancel("clone", folder)).toBe("notAsked")
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
        expect(yield* rb.cancel("clone", `${rb.working}/other`)).toBe("notAsked")
        expect((yield* rb.view("clone")).existingFolder).toEqual({
          path: folder,
          inWorkingFolder: "repo",
          origin: "person",
        })

        expect(yield* rb.cancel("clone", folder)).toBe("cancelled")
        expect((yield* rb.view("clone")).existingFolder).toBeUndefined()
        expect(yield* questionsOf(rb)).toEqual([
          { path: folder, inWorkingFolder: "repo", origin: "person" },
          undefined,
        ])
        expect(rb.seen.size).toBe(0)
        expect(yield* fs.exists(marker)).toBe(true)
      }),
    )
  })

  it("never stops the run another client's answer to that question started", async () => {
    const release = Effect.runSync(Deferred.make<void>())
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          yield* marked(fs, folder)
          expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
          // One window's Use existing starts the run; the other's Cancel, still on the question, comes after.
          expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
          expect(yield* rb.cancel("clone", folder)).toBe("notAsked")
          expect((yield* rb.view("clone")).status?._tag).toBe("Running")

          yield* Deferred.succeed(release, undefined)
          expect((yield* rb.wait("clone")).block.status).toEqual(done)
        }),
      { cloning: Deferred.await(release) },
    )
  })
})

describe("an agent and a folder already there", () => {
  it("can't delete it: its delete is Forbidden, approved first or not, the folder there or not, named or not", async () => {
    for (const confirmAgentRuns of [false, true])
      await withSession(
        FRESH,
        (rb, fs) =>
          Effect.gen(function* () {
            const folder = `${rb.working}/repo`
            const forbidden = new Forbidden({
              command: "RunBlock",
              origin: "agent",
              reason: "deletesFolder",
            })
            yield* asAgent(rb.confirm("clone"))
            expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete")))).toEqual(forbidden)
            const marker = yield* marked(fs, folder)
            expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete")))).toEqual(forbidden)
            expect((yield* asAgent(rb.ask("clone")))._tag).toBe("ExistingFolder")
            expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete", folder)))).toEqual(
              forbidden,
            )
            const view = yield* rb.view("clone")
            expect(view.approval).toBeUndefined()
            expect(view.existingFolder).toEqual({
              path: folder,
              inWorkingFolder: "repo",
              origin: "agent",
            })
            expect(rb.seen.size).toBe(0)
            expect(yield* fs.exists(marker)).toBe(true)
          }),
        { confirmAgentRuns },
      )
  })

  it("gets the question for the person when it says nothing, saying an agent asked, and may use the folder", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        yield* asAgent(rb.confirm("clone"))
        expect(yield* asAgent(rb.ask("clone"))).toEqual({ _tag: "ExistingFolder", path: folder })
        expect((yield* rb.view("clone")).existingFolder).toEqual({
          path: folder,
          inWorkingFolder: "repo",
          origin: "agent",
        })

        expect((yield* asAgent(rb.ask("clone", "use", folder)))._tag).toBe("Started")
        expect((yield* rb.wait("clone")).block.status).toEqual(done)
        expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some("use"))
      }),
    )
  })

  it("says who asked last: the person's question, met again by an agent's run, says an agent asked, and is logged again", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        // Its review first: a review changes what the run reads, which withdraws a question.
        yield* asAgent(rb.confirm("clone"))
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
        expect((yield* asAgent(rb.ask("clone")))._tag).toBe("ExistingFolder")
        expect((yield* rb.view("clone")).existingFolder).toEqual({
          path: folder,
          inWorkingFolder: "repo",
          origin: "agent",
        })
        expect(yield* questionsOf(rb)).toEqual([
          { path: folder, inWorkingFolder: "repo", origin: "person" },
          { path: folder, inWorkingFolder: "repo", origin: "agent" },
        ])
      }),
    )
  })

  it("has the person's answer to the question its run met approve that run, with confirmAgentRuns on", async () => {
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          const marker = yield* marked(fs, folder)
          yield* asAgent(rb.confirm("clone"))
          expect((yield* asAgent(rb.ask("clone")))._tag).toBe("ExistingFolder")
          const view = yield* rb.view("clone")
          expect(view.existingFolder).toEqual({
            path: folder,
            inWorkingFolder: "repo",
            origin: "agent",
          })
          expect(view.approval).toBeUndefined()

          expect((yield* rb.ask("clone", "delete", folder))._tag).toBe("Started")
          expect((yield* rb.wait("clone")).block.status).toEqual(done)
          expect(yield* fs.exists(marker)).toBe(false)
        }),
      { confirmAgentRuns: true },
    )
  })

  it("has the question its run met withdrawn when agent access is turned off, as its approvals are; a person's stays", async () => {
    const runbook = [
      '<Clone id="mine" label="mine" fresh localPath="mine" />',
      '<Clone id="theirs" label="theirs" fresh localPath="theirs" />',
    ].join("\n\n")
    await withSession(runbook, (rb, fs) =>
      Effect.gen(function* () {
        for (const folder of ["mine", "theirs"])
          yield* fs.mkdir(`${rb.working}/${folder}`, { recursive: true }).pipe(Effect.orDie)
        expect((yield* rb.ask("mine"))._tag).toBe("ExistingFolder")
        yield* asAgent(rb.confirm("theirs"))
        expect((yield* asAgent(rb.ask("theirs")))._tag).toBe("ExistingFolder")

        yield* rb.changeSettings({ agentAccess: false })
        const ended = yield* rb.wait("theirs")
        expect(ended.timedOut).toBe(false)
        expect(ended.block.existingFolder).toBeUndefined()
        expect((yield* rb.view("mine")).existingFolder).toEqual({
          path: `${rb.working}/mine`,
          inWorkingFolder: "mine",
          origin: "person",
        })
        expect(rb.seen.size).toBe(0)
      }),
    )
  })

  it("asks the person to approve its use in place of the question, saying so; approved, the run uses the folder", async () => {
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
          yield* asAgent(rb.confirm("clone"))
          expect((yield* asAgent(rb.ask("clone")))._tag).toBe("ExistingFolder")

          const asked = yield* asAgent(rb.ask("clone", "use", folder))
          if (asked._tag !== "AwaitingApproval")
            throw new Error(`Expected an approval: ${asked._tag}`)
          const view = yield* rb.view("clone")
          expect(view.approval).toEqual({
            approval: asked.approval,
            block: blockId("clone"),
            action: "run",
            existingFolder: "use",
          })
          expect(view.existingFolder).toBeUndefined()
          expect(rb.seen.size).toBe(0)
          // The window hears the question went, then the approval in its place.
          const asking = (yield* rb.events).flatMap(({ event }) =>
            event._tag === "ExistingFolderChanged" || event._tag === "ApprovalRequested"
              ? [event._tag]
              : [],
          )
          expect(asking).toEqual([
            "ExistingFolderChanged",
            "ExistingFolderChanged",
            "ApprovalRequested",
          ])

          yield* rb.resolve(asked.approval, true)
          expect((yield* rb.wait("clone")).block.status).toEqual(done)
          expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some("use"))
        }),
      { confirmAgentRuns: true },
    )
  })

  it("has its approval for a run replaced when it says another answer, and withdrawn when the run, asked again, meets the folder there", async () => {
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          yield* asAgent(rb.confirm("clone"))
          const first = yield* asAgent(rb.ask("clone"))
          if (first._tag !== "AwaitingApproval")
            throw new Error(`Expected an approval: ${first._tag}`)
          expect((yield* rb.view("clone")).approval?.existingFolder).toBeUndefined()
          // Another request: the person approves what it says, so it replaces the first.
          const asked = yield* asAgent(rb.ask("clone", "use"))
          if (asked._tag !== "AwaitingApproval")
            throw new Error(`Expected an approval: ${asked._tag}`)
          expect(asked.approval).not.toBe(first.approval)
          expect((yield* rb.view("clone")).approval?.existingFolder).toBe("use")

          yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
          expect((yield* asAgent(rb.ask("clone")))._tag).toBe("ExistingFolder")
          const view = yield* rb.view("clone")
          expect(view.approval).toBeUndefined()
          expect(view.existingFolder).toEqual({
            path: `${rb.working}/repo`,
            inWorkingFolder: "repo",
            origin: "agent",
          })
          const resolved = (yield* rb.events).flatMap(({ event }) =>
            event._tag === "ApprovalResolved" ? [event] : [],
          )
          expect(resolved).toEqual([
            { _tag: "ApprovalResolved", approval: first.approval, approved: false },
            { _tag: "ApprovalResolved", approval: asked.approval, approved: false },
          ])
          expect(rb.seen.size).toBe(0)
        }),
      { confirmAgentRuns: true },
    )
  })
})
