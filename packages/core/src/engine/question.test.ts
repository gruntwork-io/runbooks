import { describe, expect, it } from "bun:test"
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask, PathOutsideRoot, TaskFailed } from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  CLONE_QUESTION,
  type RootsSession,
  type UseRootsSession,
  withRootsSession,
} from "../test-utils/rootSessions.ts"
import { asTask, statusOf } from "../test-utils/views.ts"
import { Caller, Forbidden, LIMITS, type Origin, type RunResult } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const done: BlockStatus = { _tag: "Done", outcome: "success" }
const gone: RunResult = { _tag: "Refused", reason: { _tag: "QuestionGone" } }
const unchecked: RunResult = { _tag: "Refused", reason: { _tag: "QuestionUnchecked" } }

const asked = (subject: string): RunResult => ({ _tag: "Asked", subject })

const questionAbout = (folder: string, origin: Origin) => ({
  subject: folder,
  heading: CLONE_QUESTION.heading,
  message: CLONE_QUESTION.message,
  choices: CLONE_QUESTION.choices,
  origin,
})

const USES = { choice: "use", does: CLONE_QUESTION.choices[1].does }

const withSession = <A, E>(
  runbook: string,
  use: (rb: RootsSession, fs: FileSystemShape) => ReturnType<UseRootsSession<A, E>>,
  options: {
    readonly confirmAgentRuns?: boolean
    readonly reach?: (fs: FileSystemShape) => FileSystemShape
    readonly cloning?: Effect.Effect<void>
    readonly blocks?: Registry
  } = {},
) => {
  const fs = testFileSystem({ [RUNBOOK]: runbook })
  return withRootsSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      fileSystem: Layer.succeed(FileSystem, options.reach?.(fs) ?? fs),
      ...(options.cloning === undefined ? {} : { cloning: options.cloning }),
      ...(options.blocks === undefined ? {} : { blocks: options.blocks }),
      settings: { agentAccess: true, confirmAgentRuns: options.confirmAgentRuns ?? false },
      quickClock: true,
    },
    (rb) => use(rb, fs),
  )
}

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const FRESH = '<Clone id="clone" label="clone" fresh />'

const marked = (fs: FileSystemShape, folder: string) =>
  Effect.gen(function* () {
    yield* fs.mkdir(folder, { recursive: true })
    yield* fs.writeFile(`${folder}/marker.txt`, "kept")
    return `${folder}/marker.txt`
  }).pipe(Effect.orDie)

const heldLook = () => {
  const reached = Deferred.makeUnsafe<void>()
  let gate: Deferred.Deferred<void> | undefined
  return {
    hold: Effect.sync(() => void (gate = Deferred.makeUnsafe())),
    reached: Deferred.await(reached),
    answer: Effect.suspend(() =>
      gate === undefined ? Effect.void : Deferred.succeed(gate, undefined),
    ),
    reach: (fs: FileSystemShape): FileSystemShape => ({
      ...fs,
      exists: (at) =>
        Effect.suspend(() => {
          if (gate === undefined || !at.endsWith("/repo")) return fs.exists(at)
          return Effect.andThen(
            Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(gate)),
            fs.exists(at),
          )
        }),
    }),
  }
}

const questionsOf = (rb: RootsSession, block = "clone") =>
  Effect.map(rb.events, (events) =>
    events.flatMap(({ event }) =>
      event._tag === "QuestionChanged" && event.block === blockId(block)
        ? [
            event.question === undefined
              ? undefined
              : { subject: event.question.subject, origin: event.question.origin },
          ]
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

        expect(yield* rb.ask("clone")).toEqual(asked(folder))
        const view = asTask(yield* rb.view("clone"))
        expect(view.question).toEqual(questionAbout(folder, "person"))
        expect(view.status).toEqual(done)
        expect(view.actions).toContain("cancel")
        expect(view.actions).toContain("run")
        expect(rb.seen.size).toBe(0)
        expect(yield* questionsOf(rb)).toEqual([{ subject: folder, origin: "person" }])
        expect(yield* rb.ask("clone")).toEqual(asked(folder))
        expect(yield* questionsOf(rb)).toHaveLength(1)
      }),
    )
  })

  it("runs with delete or use when the person answers the question about that folder, and the question goes; delete deletes it", async () => {
    for (const choice of ["delete", "use"] as const)
      await withSession(FRESH, (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          const marker = yield* marked(fs, folder)
          expect(yield* rb.ask("clone")).toEqual(asked(folder))

          expect((yield* rb.ask("clone", choice, folder))._tag).toBe("Started")
          const ended = yield* rb.wait("clone")
          expect(statusOf(ended.block)).toEqual(done)
          expect(asTask(ended.block).question).toBeUndefined()
          expect(ended.block.actions).not.toContain("cancel")
          expect(rb.seen.get("clone")?.answer).toEqual(Option.some(choice))
          expect(yield* fs.exists(marker)).toBe(choice === "use")
          expect(yield* questionsOf(rb)).toEqual([{ subject: folder, origin: "person" }, undefined])
          yield* rb.reset("clone")
          yield* marked(fs, folder)
          expect(yield* rb.ask("clone")).toEqual(asked(folder))
        }),
      )
  })

  it("leaves nothing to cancel once it is refused, for a cancel sent while it still looks for the folder", async () => {
    const looking = heldLook()
    await withSession(
      FRESH,
      (rb) =>
        Effect.gen(function* () {
          yield* looking.hold
          const running = yield* Effect.forkChild(rb.ask("clone", "use", `${rb.working}/repo`))
          yield* looking.reached
          const cancelling = yield* Effect.forkChild(rb.cancel("clone"))
          yield* settle
          yield* looking.answer
          expect(yield* Fiber.join(running)).toEqual(gone)
          expect(yield* Fiber.join(cancelling)).toBe("notRunning")
        }),
      { reach: looking.reach },
    )
  })

  it("is reset by a reset sent while it still looks for the folder: nothing of it runs on", async () => {
    const looking = heldLook()
    await withSession(
      FRESH,
      (rb) =>
        Effect.gen(function* () {
          yield* looking.hold
          const running = yield* Effect.forkChild(rb.ask("clone"))
          yield* looking.reached
          const resetting = yield* Effect.forkChild(rb.reset("clone"))
          yield* settle
          yield* looking.answer
          expect((yield* Fiber.join(running))._tag).toBe("Started")
          expect(yield* Fiber.join(resetting)).toBe("reset")
          expect(statusOf(yield* rb.view("clone"))).toEqual({ _tag: "Idle" })
        }),
      { reach: looking.reach, cloning: Effect.never },
    )
  })

  it("is left as it was when the person cancels: nothing runs, and a done block keeps its outputs", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        expect(yield* rb.run("clone")).toEqual(done)
        const before = asTask(yield* rb.view("clone"))
        rb.seen.clear()
        yield* fs.mkdir(`${rb.working}/repo`).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")

        expect(yield* rb.cancel("clone")).toBe("cancelled")
        const after = asTask(yield* rb.view("clone"))
        expect(after.question).toBeUndefined()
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
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")
        yield* rb.set("clone", { localPath: "other" })
        expect(asTask(yield* rb.view("clone")).question).toBeUndefined()

        yield* rb.set("clone", { localPath: "repo" })
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")
        yield* rb.reset("clone")
        expect(asTask(yield* rb.view("clone")).question).toBeUndefined()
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
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")

        yield* fs.writeFile(RUNBOOK, other("renamed")).pipe(Effect.orDie)
        yield* rb.reload
        expect(asTask(yield* rb.view("clone")).question).toBeUndefined()
        expect(yield* questionsOf(rb)).toEqual([{ subject: folder, origin: "person" }, undefined])
        expect(yield* rb.ask("clone")).toEqual(asked(folder))
        expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
        expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
      }),
    )
  })

  it("runs at once, told nothing, when the folder isn't there; an answer sent ahead is passed on", async () => {
    await withSession(FRESH, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("clone")).toEqual(done)
        expect(rb.seen.get("clone")?.answer).toEqual(Option.none())
        yield* rb.set("clone", { localPath: "elsewhere" })
        expect((yield* rb.ask("clone", "use"))._tag).toBe("Started")
        expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
        expect(rb.seen.get("clone")?.answer).toEqual(Option.some("use"))
      }),
    )
  })

  it("runs with an answer its sender sent ahead, saying so, the folder there: nothing is asked, and delete deletes it", async () => {
    for (const choice of ["delete", "use"] as const)
      await withSession(FRESH, (rb, fs) =>
        Effect.gen(function* () {
          const marker = yield* marked(fs, `${rb.working}/repo`)
          expect((yield* rb.ask("clone", choice))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
          expect(yield* questionsOf(rb)).toEqual([])
          expect(rb.seen.get("clone")?.answer).toEqual(Option.some(choice))
          expect(yield* fs.exists(marker)).toBe(choice === "use")
        }),
      )
  })

  it("is never asked of a run that takes the folder that is there", async () => {
    await withSession('<Clone id="clone" label="clone" />', (rb, fs) =>
      Effect.gen(function* () {
        yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
        expect(yield* rb.run("clone")).toEqual(done)
        expect(rb.seen.get("clone")?.answer).toEqual(Option.none())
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
            expect(statusOf((yield* rb.wait("clone")).block)).toEqual({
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
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")
        expect((yield* rb.wait("clone", 50)).timedOut).toBe(true)
        const waiting = yield* Effect.forkChild(rb.wait("clone"))
        expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
        const ended = yield* Fiber.join(waiting)
        expect(ended.timedOut).toBe(false)
        expect(statusOf(ended.block)).toEqual(done)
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
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
          expect(rb.seen.get("clone")?.answer).toEqual(Option.none())
        }),
      {
        reach: (fs) => ({
          ...fs,
          exists: (at) => (at.endsWith("/repo") ? Effect.never : fs.exists(at)),
        }),
      },
    )
  })

  it("takes a check of the folder that dies as one that doesn't say in time: a reply is refused, keeping the question, and a run with no answer starts and looks again", async () => {
    let dies = false
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          const marker = yield* marked(fs, folder)
          expect((yield* rb.ask("clone"))._tag).toBe("Asked")
          dies = true
          expect(yield* rb.ask("clone", "delete", folder)).toEqual(unchecked)
          expect(asTask(yield* rb.view("clone")).question).toEqual(questionAbout(folder, "person"))
          expect(rb.seen.size).toBe(0)
          expect(yield* fs.exists(marker)).toBe(true)
          expect((yield* rb.ask("clone"))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
          expect(rb.seen.get("clone")?.answer).toEqual(Option.none())
          expect(yield* fs.exists(marker)).toBe(true)
        }),
      {
        reach: (fs) => ({
          ...fs,
          exists: (at) =>
            dies && at.endsWith("/repo") ? Effect.die(new Error("disk gone")) : fs.exists(at),
        }),
      },
    )
  })

  it("refuses a reply when the file system doesn't say in time whether its folder is still there, keeping the question", async () => {
    let slow = false
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = `${rb.working}/repo`
          const marker = yield* marked(fs, folder)
          expect((yield* rb.ask("clone"))._tag).toBe("Asked")
          slow = true
          expect(yield* rb.ask("clone", "delete", folder)).toEqual(unchecked)
          expect(asTask(yield* rb.view("clone")).question).toEqual(questionAbout(folder, "person"))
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
  })
})

describe("a block's question check that throws as it is asked, before it makes an effect", () => {
  it("is taken as one that dies: a reply is refused, and a run with no answer starts", async () => {
    const Throws = defineTask({
      name: "Throws",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ label: Schema.String }),
      children: { kind: "none" },
      references: {},
      effects: ["files"],
      outputs: () => ({}),
      question: {
        choices: [{ key: "go", label: "Go", does: "It goes." }],
        ask: () => {
          throw new Error("The check broke.")
        },
      },
      run: () => Stream.empty,
      instruction: () => [],
    })
    await withSession(
      '<Throws id="throws" label="throws" />',
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.ask("throws", "go", "anything")).toEqual(unchecked)
          expect(asTask(yield* rb.view("throws")).question).toBeUndefined()
          expect((yield* rb.ask("throws"))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("throws")).block)).toEqual(done)
        }),
      { blocks: { Throws } },
    )
  })
})

describe("an answer about a folder the block doesn't ask about now", () => {
  it("asks about the folder the run makes now, and is refused when none is in the way: nothing is deleted", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const [repo, repoB] = [`${rb.working}/repo`, `${rb.working}/repo-b`]
        const markers = [yield* marked(fs, repo), yield* marked(fs, repoB)]
        expect(yield* rb.ask("clone")).toEqual(asked(repo))

        yield* rb.set("clone", { localPath: "repo-b" })
        expect(yield* rb.ask("clone", "delete", repo)).toEqual(asked(repoB))
        expect(asTask(yield* rb.view("clone")).question).toEqual(questionAbout(repoB, "person"))

        yield* rb.set("clone", { localPath: "repo-c" })
        expect(yield* rb.ask("clone", "delete", repoB)).toEqual(gone)
        expect(asTask(yield* rb.view("clone")).question).toBeUndefined()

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
          expect((yield* rb.ask("clone"))._tag).toBe("Asked")
          yield* rb[withdraw]("clone")
          expect(asTask(yield* rb.view("clone")).question).toBeUndefined()

          expect(yield* rb.ask("clone", "delete", folder)).toEqual(asked(folder))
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
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")

        expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
        expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
        expect(yield* rb.ask("clone", "delete", folder)).toEqual(asked(folder))
        expect(rb.seen.get("clone")?.answer).toEqual(Option.some("use"))
        expect(yield* fs.exists(marker)).toBe(true)
      }),
    )
  })

  it("is refused once the folder is gone, and the question goes", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")
        yield* fs.rm(folder, { recursive: true }).pipe(Effect.orDie)

        expect(yield* rb.ask("clone", "use", folder)).toEqual(gone)
        expect(asTask(yield* rb.view("clone")).question).toBeUndefined()
        expect(yield* questionsOf(rb)).toEqual([{ subject: folder, origin: "person" }, undefined])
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
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")
        expect(yield* rb.cancel("clone", `${rb.working}/other`)).toBe("notAsked")
        expect(asTask(yield* rb.view("clone")).question).toEqual(questionAbout(folder, "person"))

        expect(yield* rb.cancel("clone", folder)).toBe("cancelled")
        expect(asTask(yield* rb.view("clone")).question).toBeUndefined()
        expect(yield* questionsOf(rb)).toEqual([{ subject: folder, origin: "person" }, undefined])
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
          expect((yield* rb.ask("clone"))._tag).toBe("Asked")
          expect((yield* rb.ask("clone", "use", folder))._tag).toBe("Started")
          expect(yield* rb.cancel("clone", folder)).toBe("notAsked")
          expect(statusOf(yield* rb.view("clone"))?._tag).toBe("Running")

          yield* Deferred.succeed(release, undefined)
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
        }),
      { cloning: Deferred.await(release) },
    )
  })
})

describe("an agent and a folder already there", () => {
  it("can't give a choice only the person gives, Delete & Clone: it is Forbidden, approved first or not, the folder there or not, named or not", async () => {
    for (const confirmAgentRuns of [false, true])
      await withSession(
        FRESH,
        (rb, fs) =>
          Effect.gen(function* () {
            const folder = `${rb.working}/repo`
            const forbidden = new Forbidden({
              command: "RunBlock",
              origin: "agent",
              reason: "personOnlyChoice",
            })
            yield* asAgent(rb.confirm("clone"))
            expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete")))).toEqual(forbidden)
            const marker = yield* marked(fs, folder)
            expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete")))).toEqual(forbidden)
            expect((yield* asAgent(rb.ask("clone")))._tag).toBe("Asked")
            expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete", folder)))).toEqual(
              forbidden,
            )
            const view = asTask(yield* rb.view("clone"))
            expect(view.approval).toBeUndefined()
            expect(view.question).toEqual(questionAbout(folder, "agent"))
            expect(rb.seen.size).toBe(0)
            expect(yield* fs.exists(marker)).toBe(true)
          }),
        { confirmAgentRuns },
      )
  })

  it("can't give it while the block runs either: nothing the session holds comes first", async () => {
    const release = Effect.runSync(Deferred.make<void>())
    await withSession(
      FRESH,
      (rb) =>
        Effect.gen(function* () {
          yield* asAgent(rb.confirm("clone"))
          expect((yield* rb.ask("clone"))._tag).toBe("Started")
          expect(yield* Effect.flip(asAgent(rb.ask("clone", "delete")))).toEqual(
            new Forbidden({ command: "RunBlock", origin: "agent", reason: "personOnlyChoice" }),
          )
          yield* Deferred.succeed(release, undefined)
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
        }),
      { cloning: Deferred.await(release) },
    )
  })

  it("gets the question for the person when it says nothing, saying an agent asked, and may use the folder", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        yield* asAgent(rb.confirm("clone"))
        expect(yield* asAgent(rb.ask("clone"))).toEqual(asked(folder))
        expect(asTask(yield* rb.view("clone")).question).toEqual(questionAbout(folder, "agent"))

        expect((yield* asAgent(rb.ask("clone", "use", folder)))._tag).toBe("Started")
        expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
        expect(rb.seen.get("clone")?.answer).toEqual(Option.some("use"))
      }),
    )
  })

  it("says who asked last: the person's question, met again by an agent's run, says an agent asked, and is logged again", async () => {
    await withSession(FRESH, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        yield* fs.mkdir(folder, { recursive: true }).pipe(Effect.orDie)
        yield* asAgent(rb.confirm("clone"))
        expect((yield* rb.ask("clone"))._tag).toBe("Asked")
        expect((yield* asAgent(rb.ask("clone")))._tag).toBe("Asked")
        expect(asTask(yield* rb.view("clone")).question).toEqual(questionAbout(folder, "agent"))
        expect(yield* questionsOf(rb)).toEqual([
          { subject: folder, origin: "person" },
          { subject: folder, origin: "agent" },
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
          expect((yield* asAgent(rb.ask("clone")))._tag).toBe("Asked")
          const view = asTask(yield* rb.view("clone"))
          expect(view.question).toEqual(questionAbout(folder, "agent"))
          expect(view.approval).toBeUndefined()

          expect((yield* rb.ask("clone", "delete", folder))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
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
        expect((yield* rb.ask("mine"))._tag).toBe("Asked")
        yield* asAgent(rb.confirm("theirs"))
        expect((yield* asAgent(rb.ask("theirs")))._tag).toBe("Asked")

        yield* rb.changeSettings({ agentAccess: false })
        const ended = yield* rb.wait("theirs")
        expect(ended.timedOut).toBe(false)
        expect(asTask(ended.block).question).toBeUndefined()
        expect(asTask(yield* rb.view("mine")).question).toEqual(
          questionAbout(`${rb.working}/mine`, "person"),
        )
        expect(rb.seen.size).toBe(0)
      }),
    )
  })

  it("leaves no approval open when agent access is turned off while its run looks for the folder", async () => {
    const looking = heldLook()
    await withSession(
      FRESH,
      (rb, fs) =>
        Effect.gen(function* () {
          yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
          yield* asAgent(rb.confirm("clone"))
          yield* looking.hold
          const asking = yield* Effect.forkChild(asAgent(rb.ask("clone", "use")))
          yield* looking.reached
          yield* rb.changeSettings({ agentAccess: false })
          yield* settle
          yield* looking.answer
          expect((yield* Fiber.join(asking))._tag).toBe("AwaitingApproval")
          const { block } = yield* rb.wait("clone")
          expect(asTask(block).approval).toBeUndefined()
        }),
      { confirmAgentRuns: true, reach: looking.reach },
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
          expect((yield* asAgent(rb.ask("clone")))._tag).toBe("Asked")

          const awaiting = yield* asAgent(rb.ask("clone", "use", folder))
          if (awaiting._tag !== "AwaitingApproval")
            throw new Error(`Expected an approval: ${awaiting._tag}`)
          const view = asTask(yield* rb.view("clone"))
          expect(view.approval).toEqual({
            approval: awaiting.approval,
            block: blockId("clone"),
            action: "run",
            answer: USES,
          })
          expect(view.question).toBeUndefined()
          expect(rb.seen.size).toBe(0)
          const asking = (yield* rb.events).flatMap(({ event }) =>
            event._tag === "QuestionChanged" || event._tag === "ApprovalRequested"
              ? [event._tag]
              : [],
          )
          expect(asking).toEqual(["QuestionChanged", "QuestionChanged", "ApprovalRequested"])

          yield* rb.resolve(awaiting.approval, true)
          expect(statusOf((yield* rb.wait("clone")).block)).toEqual(done)
          expect(rb.seen.get("clone")?.answer).toEqual(Option.some("use"))
        }),
      { confirmAgentRuns: true },
    )
  })

  it("leaves nothing to cancel once its approved run has ended, for a cancel sent as it was approved", async () => {
    const looking = heldLook()
    await withSession(
      FRESH,
      (rb) =>
        Effect.gen(function* () {
          yield* asAgent(rb.confirm("clone"))
          const awaiting = yield* asAgent(rb.ask("clone"))
          if (awaiting._tag !== "AwaitingApproval")
            throw new Error(`Expected an approval: ${awaiting._tag}`)
          yield* looking.hold
          const approving = yield* Effect.forkChild(rb.resolve(awaiting.approval, true))
          yield* looking.reached
          const cancelling = yield* Effect.forkChild(rb.cancel("clone"))
          yield* settle
          yield* looking.answer
          yield* Fiber.join(approving)
          expect(yield* Fiber.join(cancelling)).toBe("notRunning")
          expect(statusOf(yield* rb.view("clone"))).toEqual(done)
        }),
      { confirmAgentRuns: true, reach: looking.reach },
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
          expect(asTask(yield* rb.view("clone")).approval).not.toHaveProperty("answer")
          const awaiting = yield* asAgent(rb.ask("clone", "use"))
          if (awaiting._tag !== "AwaitingApproval")
            throw new Error(`Expected an approval: ${awaiting._tag}`)
          expect(awaiting.approval).not.toBe(first.approval)
          expect(asTask(yield* rb.view("clone")).approval).toMatchObject({ answer: USES })

          yield* fs.mkdir(`${rb.working}/repo`, { recursive: true }).pipe(Effect.orDie)
          expect((yield* asAgent(rb.ask("clone")))._tag).toBe("Asked")
          const view = asTask(yield* rb.view("clone"))
          expect(view.approval).toBeUndefined()
          expect(view.question).toEqual(questionAbout(`${rb.working}/repo`, "agent"))
          const resolved = (yield* rb.events).flatMap(({ event }) =>
            event._tag === "ApprovalResolved" ? [event] : [],
          )
          expect(resolved).toEqual([
            { _tag: "ApprovalResolved", approval: first.approval, approved: false },
            { _tag: "ApprovalResolved", approval: awaiting.approval, approved: false },
          ])
          expect(rb.seen.size).toBe(0)
        }),
      { confirmAgentRuns: true },
    )
  })
})

describe("an agent's choice only the person gives, and a reload that swaps the block", () => {
  it("is looked for again in the block the lock then finds: a delete the block it found offered an agent is Forbidden once a reload put one that offers it to the person only in its place, and deletes nothing", async () => {
    const stopping = Effect.runSync(Deferred.make<void>())
    const stopped = Effect.runSync(Deferred.make<void>())
    const taking = Effect.runSync(Deferred.make<void>())
    const taken = Effect.runSync(Deferred.make<void>())
    const shell = {
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ label: Schema.String }),
      children: { kind: "none" },
      references: {},
      outputs: () => ({}),
      instruction: () => [],
    } as const
    const Hold = defineTask({
      ...shell,
      name: "Hold",
      effects: ["files"],
      run: () =>
        Stream.never.pipe(
          Stream.ensuring(
            Effect.andThen(Deferred.succeed(stopping, undefined), Deferred.await(stopped)),
          ),
        ),
    })
    const Keep = defineTask({
      ...shell,
      name: "Keep",
      effects: ["files"],
      question: {
        choices: [{ key: "delete", label: "Delete", does: "It deletes nothing." }],
        ask: () => Effect.succeed(Option.none()),
      },
      run: () => Stream.empty,
    })
    const Wipe = defineTask({
      ...shell,
      name: "Wipe",
      effects: ["files"],
      question: {
        choices: [{ key: "delete", label: "Delete", personOnly: true, destructive: true }],
        ask: () => Effect.succeed(Option.none()),
      },
      fields: () =>
        Effect.as(Effect.andThen(Deferred.succeed(taking, undefined), Deferred.await(taken)), {
          fields: [],
          sections: [],
        }),
      run: (_p, input) =>
        Stream.fromEffectDrain(
          Effect.gen(function* () {
            if (Option.contains(input.answer, "delete"))
              yield* (yield* FileSystem)
                .rm(`${input.cwd}/repo`, { recursive: true, force: true })
                .pipe(Effect.orDie)
          }),
        ),
    })
    const runbook = (x: string) => `<Hold id="hold" label="hold" />\n\n<${x} id="x" label="x" />`
    await withSession(
      runbook("Keep"),
      (rb, fs) =>
        Effect.gen(function* () {
          const marker = yield* marked(fs, `${rb.working}/repo`)
          expect((yield* rb.ask("hold"))._tag).toBe("Started")
          const cancelling = yield* Effect.forkChild(rb.cancel("hold"))
          yield* Deferred.await(stopping)
          yield* fs.writeFile(RUNBOOK, runbook("Wipe")).pipe(Effect.orDie)
          expect(yield* Effect.timeoutOption(rb.reload, "1 second")).toEqual(
            Option.some({ _tag: "Running", blocks: [blockId("hold")] }),
          )
          yield* Deferred.succeed(stopped, undefined)
          expect(yield* Fiber.join(cancelling)).toBe("cancelled")
          yield* Deferred.await(taking)
          const agent = yield* Effect.forkChild(
            Effect.match(asAgent(rb.ask("x", "delete")), {
              onFailure: (refused) => refused,
              onSuccess: (result) => result,
            }),
          )
          yield* settle
          expect(agent.pollUnsafe()).toBeUndefined()
          yield* Deferred.succeed(taken, undefined)
          const answered = yield* Fiber.join(agent)
          yield* rb.wait("x")
          expect({ answered, kept: yield* fs.exists(marker) }).toEqual({
            answered: new Forbidden({
              command: "RunBlock",
              origin: "agent",
              reason: "personOnlyChoice",
            }),
            kept: true,
          })
          expect((yield* rb.view("x")).tag).toBe("Wipe")
        }).pipe(
          Effect.ensuring(
            Effect.andThen(
              Deferred.succeed(stopped, undefined),
              Deferred.succeed(taken, undefined),
            ),
          ),
        ),
      { blocks: { Hold, Keep, Wipe } },
    )
  })
})

describe("an answer and the choices the block offers", () => {
  it("refuses a choice the block's question doesn't offer, naming the ones it does, and any answer to a block that asks none: nothing starts, and the question stays", async () => {
    const runbook = `${FRESH}\n\n<Touch id="other" label="other" root="working" path="notes.txt" />`
    await withSession(runbook, (rb, fs) =>
      Effect.gen(function* () {
        const folder = `${rb.working}/repo`
        const marker = yield* marked(fs, folder)
        const notOffered = (offered: ReadonlyArray<string>): RunResult => ({
          _tag: "Refused",
          reason: { _tag: "NotOffered", offered },
        })
        expect(yield* rb.ask("clone")).toEqual(asked(folder))
        expect(yield* rb.ask("clone", "keep", folder)).toEqual(notOffered(["delete", "use"]))
        expect(yield* rb.ask("clone", "keep")).toEqual(notOffered(["delete", "use"]))
        expect(yield* asAgent(rb.ask("clone", "keep"))).toEqual(notOffered(["delete", "use"]))
        expect(asTask(yield* rb.view("clone")).question).toEqual(questionAbout(folder, "person"))
        expect(yield* rb.ask("other", "use")).toEqual(notOffered([]))
        expect(yield* rb.ask("other", "use", folder)).toEqual(notOffered([]))
        expect(rb.seen.size).toBe(0)
        expect(yield* fs.exists(marker)).toBe(true)
      }),
    )
  })

  it("refuses an answer sent to a form, which asks no question, and leaves it unsubmitted: Run with no answer submits it", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: Name",
      "  type: string",
      "  default: web",
      "```",
      "</Form>",
    ].join("\n")
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        const before = statusOf(yield* rb.view("config"))
        for (const about of [undefined, "/work/elsewhere"])
          expect(yield* rb.ask("config", "use", about)).toEqual({
            _tag: "Refused",
            reason: { _tag: "NotOffered", offered: [] },
          })
        expect(statusOf(yield* rb.view("config"))).toEqual(before)
        expect(yield* rb.ask("config")).toEqual({ _tag: "Submitted" })
        expect(statusOf(yield* rb.view("config"))).not.toEqual(before)
      }),
    )
  })
})

describe("a question's words, as the view shows them", () => {
  it("mark each invisible character, tab and line break of its subject, its label and heading, and a reply names the subject so marked: one naming the subject as the block wrote it is asked again", async () => {
    const written = "ok\u202eevil"
    const shown = "ok[U+202E]evil"
    await withSession(
      `<Asks id="asks" label="asks" subject="${written}" subjectLabel={"Its\\u202e\\nlabel"} heading={"One\\ttwo"} message={"Line\\u200b one\\nline two"} />`,
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.ask("asks")).toEqual(asked(shown))
          const question = asTask(yield* rb.view("asks")).question
          expect([
            question?.subject,
            question?.subjectLabel,
            question?.heading,
            question?.message,
          ]).toEqual([
            shown,
            "Its[U+202E][U+000A]label",
            "One[U+0009]two",
            "Line[U+200B] one\nline two",
          ])
          expect(yield* rb.ask("asks", "go", written)).toEqual(asked(shown))
          expect(rb.seen.size).toBe(0)
          expect((yield* rb.ask("asks", "go", shown))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("asks")).block)).toEqual(done)
          expect(rb.seen.get("asks")?.answer).toEqual(Option.some("go"))
        }),
    )
  })
})

describe("a question whose subject is past the limit", () => {
  const ASKS = (repeat: number, more = "") =>
    `<Asks id="asks" label="asks" subject="x" repeat={${repeat}}${more} />`
  const tooLongOf = (length: string) =>
    new TaskFailed({
      message: `The block asked a question about a subject of ${length} characters, more than the ${LIMITS.maxQuestionChars.toLocaleString("en-US")} a question's subject may have, so nothing of the block's ran. A subject is never cut, as an answer names it.`,
      neverStarted: { why: "other" },
    })
  const tooLong = tooLongOf("4,097")

  it("asks a question whose subject is at the limit, whole", async () => {
    await withSession(ASKS(LIMITS.maxQuestionChars), (rb) =>
      Effect.gen(function* () {
        const subject = "x".repeat(LIMITS.maxQuestionChars)
        expect(yield* rb.ask("asks")).toEqual(asked(subject))
        expect(asTask(yield* rb.view("asks")).question?.subject).toBe(subject)
      }),
    )
  })

  it("is never asked: the run fails, naming the limit, before anything of the block's runs, and no answer is taken for it, ahead or in reply", async () => {
    await withSession(ASKS(LIMITS.maxQuestionChars + 1), (rb) =>
      Effect.gen(function* () {
        const subject = "x".repeat(LIMITS.maxQuestionChars + 1)
        for (const [choice, about] of [
          [undefined, undefined],
          ["go", undefined],
          ["go", subject],
        ] as const) {
          expect((yield* rb.ask("asks", choice, about))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("asks")).block)).toEqual({
            _tag: "Failed",
            error: tooLong,
          })
          expect(asTask(yield* rb.view("asks")).question).toBeUndefined()
        }
        expect(yield* questionsOf(rb, "asks")).toEqual([])
        expect(rb.seen.size).toBe(0)
      }),
    )
  })

  it("waits for the person's approval of an agent's run first, with confirmAgentRuns on: nothing starts until then; denied, nothing ever does, and approved, the run fails so", async () => {
    await withSession(
      ASKS(5_000),
      (rb) =>
        Effect.gen(function* () {
          const statuses = Effect.map(rb.events, (events) =>
            events.flatMap(({ event }) =>
              event._tag === "BlockStatusChanged" && event.block === blockId("asks")
                ? [event.status._tag]
                : [],
            ),
          )
          const before = yield* statuses
          for (const approve of [false, true]) {
            const awaiting = yield* asAgent(rb.ask("asks", "go"))
            if (awaiting._tag !== "AwaitingApproval")
              throw new Error(`Expected an approval: ${awaiting._tag}`)
            expect(asTask(yield* rb.view("asks")).approval).toEqual({
              approval: awaiting.approval,
              block: blockId("asks"),
              action: "run",
            })
            expect((yield* statuses).filter((status) => status === "Running")).toEqual([])
            yield* rb.resolve(awaiting.approval, approve)
          }
          expect(statusOf((yield* rb.wait("asks")).block)).toEqual({
            _tag: "Failed",
            error: tooLongOf("5,000"),
          })
          expect((yield* statuses).slice(before.length).filter((s) => s === "Running")).toEqual([
            "Running",
          ])
          expect(yield* questionsOf(rb, "asks")).toEqual([])
          expect(rb.seen.size).toBe(0)
        }),
      { confirmAgentRuns: true },
    )
  })

  it("cuts a subject's label, a heading or a message past the limit, ending each with an ellipsis", async () => {
    const long = "y".repeat(LIMITS.maxQuestionChars + 10)
    await withSession(
      ASKS(1, ` subjectLabel="${long}" heading="${long}" message="${long}"`),
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.ask("asks")).toEqual(asked("x"))
          const question = asTask(yield* rb.view("asks")).question
          const cut = `${"y".repeat(LIMITS.maxQuestionChars - 1)}…`
          expect(question?.subjectLabel).toBe(cut)
          expect(question?.heading).toBe(cut)
          expect(question?.message).toBe(cut)
        }),
    )
  })

  it("never cuts a mark in two in a subject's label, a heading or a message: one that doesn't fit before the ellipsis goes whole", async () => {
    // Marked, U+202E is eight characters: `[U+202E]`, two past the limit here.
    const long = `${"y".repeat(LIMITS.maxQuestionChars - 6)}\\u202e`
    await withSession(
      ASKS(1, ` subjectLabel={"${long}"} heading={"${long}"} message={"${long}"}`),
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.ask("asks")).toEqual(asked("x"))
          const question = asTask(yield* rb.view("asks")).question
          const cut = `${"y".repeat(LIMITS.maxQuestionChars - 6)}…`
          expect(question?.subjectLabel).toBe(cut)
          expect(question?.heading).toBe(cut)
          expect(question?.message).toBe(cut)
        }),
    )
  })

  it("cuts a subject's label, a heading or a message far past the limit before it redacts it, so its time is bounded: the run the cut splits goes too", async () => {
    // One run of three times the limit, with no whitespace: the redaction reads only the start, twice the limit.
    const long = "x".repeat(LIMITS.maxQuestionChars * 3)
    await withSession(
      ASKS(1, ` subjectLabel="${long}" heading="${long}" message="${long}"`),
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.ask("asks")).toEqual(asked("x"))
          const question = asTask(yield* rb.view("asks")).question
          expect([question?.subjectLabel, question?.heading, question?.message]).toEqual([
            "…",
            "…",
            "…",
          ])
        }),
    )
  })
})

describe("a question that offers some of its block's choices, one of which does more than the block", () => {
  const told: Array<string | undefined> = []
  const Seed = defineTask({
    name: "Seed",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ label: Schema.String }),
    children: { kind: "none" },
    references: {},
    effects: ["files"],
    outputs: () => ({}),
    paths: () => ({ target: { root: "working", path: "repo" } }),
    question: {
      choices: [
        { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
        { key: "use", label: "Use existing", does: "It uses the folder there." },
        { key: "seed", label: "Create default branch", personOnly: true, effects: ["push"] },
      ],
      ask: (_p, { paths }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem
          if (!(yield* fs.exists(paths.target))) return Option.none()
          return Option.some(
            (yield* fs.exists(`${paths.target}/empty`))
              ? {
                  subject: paths.target,
                  heading: "This repository has no commits yet",
                  message: "Push a first commit, or clone again.",
                  choices: ["seed", "delete"] as const,
                }
              : {
                  subject: paths.target,
                  heading: "The folder is already there",
                  message: "Delete it, or use it.",
                  choices: ["delete", "use"] as const,
                },
          )
        }),
    },
    run: (_p, input) =>
      Stream.fromEffectDrain(Effect.sync(() => told.push(Option.getOrUndefined(input.answer)))),
    instruction: () => [],
  })
  const SEEDS = '<Seed id="x" label="x" />'
  const DELETE = {
    key: "delete",
    label: "Delete & Clone",
    personOnly: true,
    destructive: true,
  } as const
  const USE = { key: "use", label: "Use existing", does: "It uses the folder there." } as const
  const SEED = {
    key: "seed",
    label: "Create default branch",
    personOnly: true,
    effects: ["push"],
  } as const

  const folderOf = (rb: RootsSession, fs: FileSystemShape, empty: boolean) =>
    Effect.gen(function* () {
      const folder = `${rb.working}/repo`
      yield* fs.mkdir(folder, { recursive: true })
      if (empty) yield* fs.writeFile(`${folder}/empty`, "")
      return folder
    }).pipe(Effect.orDie)

  const notOffered = (offered: ReadonlyArray<string>): RunResult => ({
    _tag: "Refused",
    reason: { _tag: "NotOffered", offered },
  })
  const replyOnly: RunResult = { _tag: "Refused", reason: { _tag: "ReplyOnly" } }

  it("offers only the choices the question names, in its block's order, and draws the one that pushes with its effect", async () => {
    await withSession(
      SEEDS,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = yield* folderOf(rb, fs, false)
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          expect(asTask(yield* rb.view("x")).question?.choices).toEqual([DELETE, USE])
          yield* fs.writeFile(`${folder}/empty`, "").pipe(Effect.orDie)
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          const question = asTask(yield* rb.view("x")).question
          expect(question?.heading).toBe("This repository has no commits yet")
          expect(question?.choices).toEqual([DELETE, SEED])
        }),
      { blocks: { Seed } },
    )
  })

  it("refuses a reply naming a choice its block offers and the question it answers doesn't, naming the ones it does: nothing runs, and the question stays", async () => {
    told.length = 0
    for (const [empty, choice, offered] of [
      [true, "use", ["delete", "seed"]],
      [false, "seed", ["delete", "use"]],
    ] as const)
      await withSession(
        SEEDS,
        (rb, fs) =>
          Effect.gen(function* () {
            const folder = yield* folderOf(rb, fs, empty)
            expect(yield* rb.ask("x")).toEqual(asked(folder))
            const before = asTask(yield* rb.view("x")).question
            expect(yield* rb.ask("x", choice, folder)).toEqual(notOffered(offered))
            expect(asTask(yield* rb.view("x")).question).toEqual(before)
          }),
        { blocks: { Seed } },
      )
    expect(told).toEqual([])
  })

  it("asks anew when only the choices a question offers change, its words the same: a second QuestionChanged", async () => {
    const Same = defineTask({
      ...Seed,
      name: "Same",
      question: {
        choices: [DELETE, USE, SEED],
        ask: (_p, { paths }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem
            if (!(yield* fs.exists(paths.target))) return Option.none()
            return Option.some({
              subject: paths.target,
              heading: "The folder is there",
              message: "Choose.",
              choices: (yield* fs.exists(`${paths.target}/empty`))
                ? (["seed", "delete"] as const)
                : (["delete", "use"] as const),
            })
          }),
      },
    })
    await withSession(
      '<Same id="x" label="x" />',
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = yield* folderOf(rb, fs, false)
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          expect(yield* questionsOf(rb, "x")).toEqual([{ subject: folder, origin: "person" }])
          yield* fs.writeFile(`${folder}/empty`, "").pipe(Effect.orDie)
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          expect(yield* questionsOf(rb, "x")).toEqual([
            { subject: folder, origin: "person" },
            { subject: folder, origin: "person" },
          ])
          expect(asTask(yield* rb.view("x")).question?.choices).toEqual([DELETE, SEED])
        }),
      { blocks: { Same } },
    )
  })

  it("refuses a reply naming a choice the question met now offers and the question the person was shown didn't, as the one that pushes: nothing runs, and the question shown stays", async () => {
    told.length = 0
    await withSession(
      SEEDS,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = yield* folderOf(rb, fs, false)
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          yield* fs.writeFile(`${folder}/empty`, "").pipe(Effect.orDie)
          expect(yield* rb.ask("x", "seed", folder)).toEqual(notOffered(["delete", "use"]))
          expect(asTask(yield* rb.view("x")).question?.choices).toEqual([DELETE, USE])
        }),
      { blocks: { Seed } },
    )
    expect(told).toEqual([])
  })

  it("asks again when the question the reply answers changed since, and its choice is no longer offered: nothing runs", async () => {
    told.length = 0
    await withSession(
      SEEDS,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = yield* folderOf(rb, fs, false)
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          yield* fs.writeFile(`${folder}/empty`, "").pipe(Effect.orDie)
          expect(yield* rb.ask("x", "use", folder)).toEqual(asked(folder))
          expect(asTask(yield* rb.view("x")).question?.choices).toEqual([DELETE, SEED])
        }),
      { blocks: { Seed } },
    )
    expect(told).toEqual([])
  })

  it("takes the choice that pushes only as the person's reply to the question that offers it: sent ahead it is ReplyOnly, whatever is on disk, and an agent's is Forbidden", async () => {
    told.length = 0
    for (const empty of [undefined, false, true])
      await withSession(
        SEEDS,
        (rb, fs) =>
          Effect.gen(function* () {
            if (empty !== undefined) yield* folderOf(rb, fs, empty)
            expect(yield* rb.ask("x", "seed")).toEqual(replyOnly)
            expect(yield* Effect.flip(asAgent(rb.ask("x", "seed")))).toEqual(
              new Forbidden({ command: "RunBlock", origin: "agent", reason: "personOnlyChoice" }),
            )
          }),
        { blocks: { Seed } },
      )
    expect(told).toEqual([])
    await withSession(
      SEEDS,
      (rb, fs) =>
        Effect.gen(function* () {
          const folder = yield* folderOf(rb, fs, true)
          expect(yield* rb.ask("x")).toEqual(asked(folder))
          expect((yield* rb.ask("x", "seed", folder))._tag).toBe("Started")
          expect(statusOf((yield* rb.wait("x")).block)).toEqual(done)
        }),
      { blocks: { Seed } },
    )
    expect(told).toEqual(["seed"])
  })

  it("takes ahead a choice that only deletes files", async () => {
    const choices = [{ ...DELETE, effects: ["files"] }, USE, SEED] as const
    const Wipe = defineTask({
      ...Seed,
      name: "Wipe",
      effects: ["process"],
      question: { ...Seed.question!, choices },
    })
    await withSession(
      '<Wipe id="x" label="x" />',
      (rb, fs) =>
        Effect.gen(function* () {
          yield* folderOf(rb, fs, false)
          expect((yield* rb.ask("x", "delete"))._tag).toBe("Started")
        }),
      { blocks: { Wipe } },
    )
  })
})

describe("a question that offers a key its block has no choice for", () => {
  const offering = (offers: ReadonlyArray<string>) =>
    defineTask({
      name: "Odd",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ label: Schema.String }),
      children: { kind: "none" },
      references: {},
      effects: ["files"],
      outputs: () => ({}),
      question: {
        choices: [{ key: "go", label: "Go", does: "It goes." }],
        ask: () =>
          Effect.succeed(
            Option.some({
              subject: "s",
              heading: "H",
              message: "M",
              choices: offers as unknown as readonly ["go"],
            }),
          ),
      },
      run: () => Stream.empty,
      instruction: () => [],
    })

  it("is a bug in Runbooks: the run dies, naming the key, and never starts with no answer", async () => {
    for (const [offers, named] of [
      [["nope"], 'a question offers "nope", which its block has no choice for'],
      [["go", "nope"], 'a question offers "nope", which its block has no choice for'],
      [[], "a question offers none of its block's choices"],
    ] as const)
      await withSession(
        '<Odd id="x" label="x" />',
        (rb) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(rb.ask("x"))
            expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
              `This is a bug in Runbooks, not in the runbook: ${named}.`,
            )
            expect(statusOf(yield* rb.view("x"))._tag).not.toBe("Running")
          }),
        { blocks: { Odd: offering(offers) } },
      )
  })
})

describe("an agent's run the person approves, its block's question looked at again then", () => {
  type Asked = { readonly subject: string; readonly choices: readonly ["go", ...Array<"stay">] }
  interface Gate {
    readonly taken: Deferred.Deferred<void>
    readonly open: Deferred.Deferred<void>
  }
  const now: { asked: Asked | undefined | "dies"; gate: Gate | undefined } = {
    asked: undefined,
    gate: undefined,
  }
  const ran: Array<Option.Option<string>> = []
  const Varies = defineTask({
    name: "Varies",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ label: Schema.String }),
    children: { kind: "none" },
    references: {},
    effects: ["files"],
    outputs: () => ({}),
    question: {
      choices: [
        { key: "go", label: "Go", does: "It goes." },
        { key: "stay", label: "Stay", does: "It stays." },
      ],
      ask: () =>
        Effect.gen(function* () {
          const gate = now.gate
          now.gate = undefined
          if (gate !== undefined)
            yield* Effect.andThen(
              Deferred.succeed(gate.taken, undefined),
              Deferred.await(gate.open),
            )
          const question = now.asked
          if (question === "dies") return yield* Effect.die(new Error("The check broke."))
          return question === undefined
            ? Option.none()
            : Option.some({ ...question, heading: "Varies", message: "Go?" })
        }),
    },
    run: (_p, input) =>
      Stream.fromEffectDrain(
        Effect.sync(() => {
          ran.push(input.answer)
        }),
      ),
    instruction: () => [],
  })

  const approving = <A>(
    first: Asked | undefined,
    use: UseRootsSession<A, unknown>,
    runbook = '<Varies id="varies" label="varies" />',
    others: Registry = {},
  ) => {
    now.asked = first
    now.gate = undefined
    ran.length = 0
    return withSession(runbook, (rb) => use(rb), {
      confirmAgentRuns: true,
      blocks: { Varies, ...others },
    })
  }

  const awaitingOf = (result: RunResult) => {
    if (result._tag !== "AwaitingApproval")
      throw new Error(`Not awaiting: ${JSON.stringify(result)}`)
    return result.approval
  }

  const resolvedOf = (rb: RootsSession) =>
    Effect.map(rb.events, (events) =>
      events.flatMap(({ event }) => (event._tag === "ApprovalResolved" ? [event.approved] : [])),
    )

  const A: Asked = { subject: "a", choices: ["go"] }

  it.each([
    ["a question it now asks, which it asked none of then", undefined, undefined, A, asked("a")],
    [
      "a question about another subject",
      A,
      ["go", "a"],
      { subject: "b", choices: ["go"] },
      asked("b"),
    ],
    [
      "a question that no longer offers the choice",
      { subject: "a", choices: ["go", "stay"] },
      ["stay", "a"],
      A,
      asked("a"),
    ],
    ["no question", A, ["go", "a"], undefined, gone],
    ["a question it can't check", A, ["go", "a"], "dies", unchecked],
    [
      "a question about a subject too long to ask",
      A,
      ["go", "a"],
      { subject: "a".repeat(LIMITS.maxQuestionChars + 1), choices: ["go"] },
      undefined,
    ],
    [
      "a question about a subject no longer too long",
      { subject: "a".repeat(LIMITS.maxQuestionChars + 1), choices: ["go"] },
      undefined,
      A,
      asked("a"),
    ],
  ] as const)(
    "withdraws the approval, starting nothing, when the block meets %s",
    async (_, before, answer, after, next) => {
      await approving(before, (rb) =>
        Effect.gen(function* () {
          if (answer !== undefined) yield* asAgent(rb.ask("varies"))
          const approval = awaitingOf(
            yield* asAgent(
              answer === undefined ? rb.ask("varies") : rb.ask("varies", answer[0], answer[1]),
            ),
          )
          now.asked = after
          yield* rb.resolve(approval, true)
          expect([yield* resolvedOf(rb), ran.length]).toEqual([[false], 0])
          if (next !== undefined)
            expect(
              yield* asAgent(
                answer === undefined ? rb.ask("varies") : rb.ask("varies", answer[0], answer[1]),
              ),
            ).toEqual(next)
          expect(ran).toEqual([])
        }),
      )
    },
  )

  it("starts the run of an answer sent ahead, the question it now asks offering that choice", async () => {
    await approving(undefined, (rb) =>
      Effect.gen(function* () {
        const approval = awaitingOf(yield* asAgent(rb.ask("varies", "go")))
        now.asked = A
        yield* rb.resolve(approval, true)
        expect(statusOf((yield* rb.wait("varies")).block)).toEqual(done)
        expect([yield* resolvedOf(rb), ran]).toEqual([[true], [Option.some("go")]])
      }),
    )
  })

  it("withdraws the approval when the question takes too long to check again, and the person's start, made meanwhile, runs once", async () => {
    await approving(A, (rb) =>
      Effect.gen(function* () {
        yield* asAgent(rb.ask("varies"))
        const approval = awaitingOf(yield* asAgent(rb.ask("varies", "go", "a")))
        const gate: Gate = {
          taken: yield* Deferred.make<void>(),
          open: yield* Deferred.make<void>(),
        }
        now.gate = gate
        const resolving = yield* Effect.forkChild(rb.resolve(approval, true))
        yield* Deferred.await(gate.taken)
        const person = yield* Effect.forkChild(
          Effect.gen(function* () {
            expect(yield* rb.ask("varies")).toEqual(asked("a"))
            return yield* rb.ask("varies", "go", "a")
          }),
        )
        yield* TestClock.adjust("2 seconds")
        yield* Fiber.join(resolving)
        expect((yield* Fiber.join(person))._tag).toBe("Started")
        expect(statusOf((yield* rb.wait("varies")).block)).toEqual(done)
        expect([yield* resolvedOf(rb), ran]).toEqual([[false], [Option.some("go")]])
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  it("starts nothing when another run ends and hides the block while the approval looks at the question again", async () => {
    const ends = Deferred.makeUnsafe<void>()
    const Other = defineTask({
      name: "Other",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ label: Schema.String }),
      children: { kind: "none" },
      references: {},
      effects: [],
      outputs: () => ({ shows: { sensitive: false } }),
      run: () =>
        Stream.fromEffect(
          Effect.as(Deferred.await(ends), {
            _tag: "Output",
            key: "shows",
            value: "no",
          } as const),
        ),
      instruction: () => [],
    })
    const runbook = [
      '<Other id="other" label="other" />',
      '<When of="other" key="shows" is={["yes"]}>',
      '<Varies id="varies" label="varies" />',
      "</When>",
    ].join("\n\n")
    await approving(
      A,
      (rb) =>
        Effect.gen(function* () {
          yield* rb.ask("other")
          yield* asAgent(rb.ask("varies"))
          const approval = awaitingOf(yield* asAgent(rb.ask("varies", "go", "a")))
          const gate: Gate = {
            taken: yield* Deferred.make<void>(),
            open: yield* Deferred.make<void>(),
          }
          now.gate = gate
          const resolving = yield* Effect.forkChild(rb.resolve(approval, true))
          yield* Deferred.await(gate.taken)
          yield* Deferred.succeed(ends, undefined)
          yield* rb.wait("other")
          expect(yield* resolvedOf(rb)).toEqual([])
          yield* Deferred.succeed(gate.open, undefined)
          expect(yield* Fiber.join(resolving)).toEqual({
            _tag: "Refused",
            reason: { _tag: "Hidden" },
          })
          yield* rb.wait("varies")
          expect([yield* resolvedOf(rb), ran]).toEqual([[false], []])
        }),
      runbook,
      { Other },
    )
  })
})
