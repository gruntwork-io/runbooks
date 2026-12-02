/**
 * A run that makes its repository's folder anew (`makesRepository`), when
 * that folder is already there: the engine starts nothing and the block
 * asks the person (`BlockSummary.existingFolder`) until a run answers,
 * CancelBlock withdraws it, or it no longer holds. The run is told the
 * answer (`TaskInput.existingFolder`). An agent never deletes.
 */
import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Layer, Option, Schema } from "effect"
import { BlockId, PathOutsideRoot } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  type RootsSession,
  type UseRootsSession,
  withRootsSession,
} from "../test-utils/rootSessions.ts"
import { Caller, Forbidden } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const done: BlockStatus = { _tag: "Done", outcome: "success" }

/**
 * A trusted session of `runbook`, over an in-memory file system the test
 * reaches too, with agent access on, and an agent's runs approved first
 * only when `confirmAgentRuns` says so.
 */
const withSession = <A, E>(
  runbook: string,
  use: (rb: RootsSession, fs: FileSystemShape) => ReturnType<UseRootsSession<A, E>>,
  confirmAgentRuns = false,
) => {
  const fs = testFileSystem({ [RUNBOOK]: runbook })
  return withRootsSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      fileSystem: Layer.succeed(FileSystem, fs),
      settings: { agentAccess: true, confirmAgentRuns },
    },
    (rb) => use(rb, fs),
  )
}

/** Sends `command` as an agent. */
const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const FRESH = '<Clone id="clone" label="clone" fresh />'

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
        expect(view.existingFolder).toEqual({ path: folder })
        expect(view.status).toEqual(done)
        expect(view.actions).toContain("cancel")
        expect(view.actions).toContain("run")
        expect(rb.seen.size).toBe(0)
        const asked = (yield* rb.events).flatMap(({ event }) =>
          event._tag === "ExistingFolderChanged" ? [event] : [],
        )
        expect(asked).toEqual([
          {
            _tag: "ExistingFolderChanged",
            block: blockId("clone"),
            existingFolder: { path: folder },
          },
        ])
        // Asked again, the same: one question, logged once.
        expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: folder })
        expect(
          (yield* rb.events).filter(({ event }) => event._tag === "ExistingFolderChanged"),
        ).toHaveLength(1)
      }),
    )
  })

  it("runs with delete or use when the person says so, and the question goes", async () => {
    for (const choice of ["delete", "use"] as const)
      await withSession(FRESH, (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
          expect(yield* rb.ask("clone")).toEqual({ _tag: "ExistingFolder", path: folder })

          expect((yield* rb.ask("clone", choice))._tag).toBe("Started")
          const ended = yield* rb.wait("clone")
          expect(ended.block.status).toEqual(done)
          expect(ended.block.existingFolder).toBeUndefined()
          expect(ended.block.actions).not.toContain("cancel")
          expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some(choice))
          const changes = (yield* rb.events).flatMap(({ event }) =>
            event._tag === "ExistingFolderChanged" ? [event.existingFolder] : [],
          )
          expect(changes).toEqual([{ path: folder }, undefined])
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

  it("is never asked of a run that takes the folder that is there", async () => {
    await withSession('<Clone id="clone" label="clone" />', (rb, fs) =>
      Effect.gen(function* () {
        yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
        expect(yield* rb.run("clone")).toEqual(done)
        expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.none())
      }),
    )
  })

  it("is not asked of a folder outside the working folder: the run fails as it would, before anything is deleted", async () => {
    await withSession(
      '<Clone id="clone" label="clone" fresh localPath="../elsewhere" />',
      (rb, fs) =>
        Effect.gen(function* () {
          yield* fs.mkdir("/work/elsewhere", { recursive: true }).pipe(Effect.orDie)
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
          expect(rb.seen.size).toBe(0)
          expect(yield* fs.exists("/work/elsewhere")).toBe(true)
        }),
    )
  })

  it("waits, for wait_for_block, until the person answers", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("ExistingFolder")
        expect((yield* rb.wait("clone", 50)).timedOut).toBe(true)
        const waiting = yield* Effect.forkChild(rb.wait("clone"))
        expect((yield* rb.ask("clone", "use"))._tag).toBe("Started")
        const ended = yield* Fiber.join(waiting)
        expect(ended.timedOut).toBe(false)
        expect(ended.block.status).toEqual(done)
      }),
    )
  })
})

describe("an agent and a folder already there", () => {
  it("can't delete it: its delete is Forbidden, whether or not the folder is there", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const forbidden = new Forbidden({
          command: "RunBlock",
          origin: "agent",
          reason: "deletesFolder",
        })
        expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete")))).toEqual(forbidden)
        yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
        expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete")))).toEqual(forbidden)
        expect(rb.seen.size).toBe(0)
        expect((yield* rb.view("clone")).existingFolder).toBeUndefined()
      }),
    )
  })

  it("gets the question for the person when it says nothing, and may use the folder", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        yield* asAgent(rb.confirm("clone"))
        expect(yield* asAgent(rb.ask("clone"))).toEqual({ _tag: "ExistingFolder", path: folder })
        expect((yield* rb.view("clone")).existingFolder).toEqual({ path: folder })

        expect((yield* asAgent(rb.ask("clone", "use")))._tag).toBe("Started")
        expect((yield* rb.wait("clone")).block.status).toEqual(done)
        expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some("use"))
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

          const asked = yield* asAgent(rb.ask("clone", "use"))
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

          yield* rb.resolve(asked.approval, true)
          expect((yield* rb.wait("clone")).block.status).toEqual(done)
          expect(rb.seen.get("clone")?.existingFolder).toEqual(Option.some("use"))
        }),
      true,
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
          expect(view.existingFolder).toEqual({ path: `${rb.working}/repo` })
          const resolved = (yield* rb.events).flatMap(({ event }) =>
            event._tag === "ApprovalResolved" ? [event] : [],
          )
          expect(resolved).toEqual([
            { _tag: "ApprovalResolved", approval: first.approval, approved: false },
            { _tag: "ApprovalResolved", approval: asked.approval, approved: false },
          ])
          expect(rb.seen.size).toBe(0)
        }),
      true,
    )
  })
})
