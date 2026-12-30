import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineTask,
  ONLY_MARKS_DONE,
  TaskCancelled,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { eventually } from "../test-utils/eventually.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import {
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testCiphertext, testPlaintext } from "../test-utils/TestSessionCipher.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asForm, asTask, statusOf } from "../test-utils/views.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import {
  type Approval,
  type ApprovalId,
  type CancelResult,
  Caller,
  Forbidden,
  InstructionModeOn,
  type ResetResult,
  type SettingsChange,
  UnknownApproval,
} from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

type Script = Stream.Stream<TaskEvent<string>, TaskError>

const url = (value: string): TaskEvent<string> => ({ _tag: "Output", key: "url", value })

const makeGate = () => ({ taken: Deferred.makeUnsafe<void>(), open: Deferred.makeUnsafe<void>() })
type Gate = ReturnType<typeof makeGate>

const gated = (gate: Gate): Script =>
  Stream.fromEffectDrain(
    Effect.andThen(Deferred.succeed(gate.taken, undefined), Deferred.await(gate.open)),
  )

const nth = (...scripts: ReadonlyArray<Script>): Script => {
  let run = 0
  return Stream.suspend(() => scripts[Math.min(run++, scripts.length - 1)] ?? Stream.empty)
}

const FORM = [
  '<Form id="form">',
  "```yaml",
  "- name: region",
  "  type: string",
  "```",
  "</Form>",
].join("\n")
const JOB = '<Run id="job" command="job" outputs={["url"]} />'
const READER = '<Run id="reader" command="reader" dependsOn={["job"]} />'

const DONE = { _tag: "Done", outcome: "success" } as const
const CANCELLED: BlockStatus = { _tag: "Failed", error: new TaskCancelled() }
const HIDDEN = { _tag: "Refused", reason: { _tag: "Hidden" } } as const
const QUESTION_OPEN = { _tag: "Refused", reason: { _tag: "QuestionOpen" } } as const
const BLOCKED = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("job"), capability: "run" }],
} as const

/** What the toy block's question check finds. */
interface Check {
  now: "asks" | "gone" | "fails" | "hangs"
  readonly hung: Deferred.Deferred<void>
}
const checking = (): Check => ({ now: "asks", hung: Deferred.makeUnsafe<void>() })

const THERE = Option.some({
  subject: "/work/infra",
  heading: "There",
  message: "Use it?",
  choices: ["go", "stay"] as const,
})

const found = (check: Check) => {
  switch (check.now) {
    case "asks":
      return Effect.succeed(THERE)
    case "gone":
      return Effect.succeed(Option.none())
    case "fails":
      return Effect.die("no answer")
    case "hangs":
      return Effect.andThen(Deferred.succeed(check.hung, undefined), Effect.never)
  }
}

const registryWith = (scripts: Readonly<Record<string, Script>>, check: Check) => {
  const run = defineTask({
    ...TOY_REGISTRY.Run,
    outputs: (p) => Object.fromEntries((p.outputs ?? []).map((key) => [key, { sensitive: false }])),
    run: (p) => scripts[p.command ?? ""] ?? Stream.empty,
  })
  return {
    ...TOY_REGISTRY,
    Run: run,
    Asks: defineTask({
      ...run,
      name: "Asks",
      scripts: {
        sources: (p) =>
          p.command === undefined ? ONLY_MARKS_DONE : [{ _tag: "Prop", prop: "command" }],
        language: () => "bash",
      },
      question: {
        choices: [
          { key: "go", label: "Go", does: "It goes." },
          { key: "stay", label: "Stay", does: "It stays." },
        ],
        ask: () => Effect.suspend(() => found(check)),
      },
    }),
  }
}

const session = Effect.gen(function* () {
  const engine = yield* Engine
  const opened = yield* engine.openSession({ path: RUNBOOK })
  if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
  const { session: id, trust } = opened.session
  yield* engine.trustSession({ session: id, hash: trust.hash })
  const at = (block: string) => ({ session: id, block: blockId(block) })
  return {
    set: (region: string) => engine.setValues({ ...at("form"), values: { region } }),
    confirm: (block: string) => engine.confirmValues(at(block)),
    run: (block: string) => engine.runBlock(at(block)),
    answer: (block: string, choice = "go") =>
      engine.runBlock({ ...at(block), answer: { choice, subject: "/work/infra" } }),
    enter: (block: string, value: string) =>
      engine.enterOutputs({
        ...at(block),
        outputs: [{ block: blockId("job"), key: "url", value }],
      }),
    ran: (block: string) =>
      Effect.andThen(
        engine.runBlock(at(block)),
        engine.waitForBlock({ ...at(block), timeoutMillis: 5000 }),
      ),
    wait: (block: string) => engine.waitForBlock({ ...at(block), timeoutMillis: 5000 }),
    cancel: (block: string, subject?: string) =>
      engine.cancelBlock({ ...at(block), ...(subject === undefined ? {} : { subject }) }),
    reset: (block: string) => engine.resetBlock(at(block)),
    mark: (block: string) => engine.markDone({ ...at(block), done: true }),
    resolve: (approval: ApprovalId, approve: boolean) =>
      engine.resolveApproval({ session: id, approval, approve }),
    status: (block: string) => Effect.map(engine.getBlock(at(block)), statusOf),
    task: (block: string) => Effect.map(engine.getBlock(at(block)), asTask),
    form: Effect.map(engine.getBlock(at("form")), asForm),
    outputs: Effect.map(engine.getOutputs({ session: id }), (outputs) => outputs["job"]?.["url"]),
    settings: (change: SettingsChange) =>
      Effect.flatMap(SettingsStore, (settings) => settings.change(change)),
    reload: Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(id, "read", "watcher")),
    close: engine.closeSession({ session: id }),
    /** The questions and approvals as they came and went, in order. */
    asks: Effect.map(engine.readEvents({ session: id, timeoutMillis: 0 }), (page) =>
      page.events.flatMap(({ event }): ReadonlyArray<string> => {
        if (event._tag === "QuestionChanged")
          return [`${event.block} ${event.question?.origin ?? "gone"}`]
        if (event._tag === "ApprovalRequested") return [`${event.approval.block} requested`]
        if (event._tag !== "ApprovalResolved") return []
        return [event.approved ? "approved" : "resolved"]
      }),
    ),
    events: Effect.map(engine.readEvents({ session: id, timeoutMillis: 0 }), (page) =>
      page.events.flatMap(({ event }): ReadonlyArray<Approval["action"] | boolean> =>
        event._tag === "ApprovalRequested"
          ? [event.approval.action]
          : event._tag === "ApprovalResolved"
            ? [event.approved]
            : [],
      ),
    ),
  }
})
type Session = Effect.Success<typeof session>

interface Machine {
  readonly files: Record<string, string>
  readonly database: MemorySessionDatabase
}
const machine = (runbook: string): Machine => ({
  files: { [RUNBOOK]: runbook },
  database: memorySessionDatabase(),
})

const withSession = <A, E>(
  on: string | Machine,
  scripts: Readonly<Record<string, Script>>,
  use: (rb: Session) => Effect.Effect<A, E, Engine | RunbookReloads | Caller | SettingsStore>,
  settings: SettingsChange = { agentAccess: true },
  check: Check = checking(),
): Promise<A> => {
  const { files, database } = typeof on === "string" ? machine(on) : on
  return Effect.runPromise(
    Effect.flatMap(session, use).pipe(
      Effect.provide(
        Engine.layer({
          registry: registryWith(scripts, check),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem(files, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )
}

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const waiting = (result: CancelResult | ResetResult): ApprovalId => {
  if (typeof result === "string" || result._tag !== "AwaitingApproval")
    throw new Error(`Not awaiting: ${JSON.stringify(result)}`)
  return result.approval
}

/** An agent's own run, started once the person approved it. */
const agentRan = (rb: Session, block: string) =>
  Effect.gen(function* () {
    const asked = yield* asAgent(rb.run(block))
    if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
    yield* rb.resolve(asked.approval, true)
  })

describe("an agent's stop of a run a person started", () => {
  it("waits for the person, who sees it on the block, and stops the run once approved, its earlier outputs kept", async () => {
    const gate = makeGate()
    await withSession(JOB, { job: nth(Stream.make(url("https://app")), gated(gate)) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.ran("job")
        yield* rb.run("job")
        yield* Deferred.await(gate.taken)
        const approval = waiting(yield* asAgent(rb.cancel("job")))
        expect(waiting(yield* asAgent(rb.cancel("job")))).toBe(approval)
        const asked = yield* rb.task("job")
        expect(asked.status._tag).toBe("Running")
        expect(asked.approval).toEqual({ approval, block: blockId("job"), action: "cancel" })
        expect(asked.actions).toEqual(["cancel", "reset"])
        yield* rb.resolve(approval, true)
        const stopped = yield* rb.task("job")
        expect(stopped.status).toEqual(CANCELLED)
        expect(stopped).not.toHaveProperty("approval")
        expect(stopped.keptOutputs).toBe(true)
        expect(yield* rb.outputs).toEqual({ _tag: "Shown", value: "https://app" })
        expect(yield* rb.events).toEqual(["cancel", true])
      }),
    )
  })

  it("leaves the run going when the person denies it", async () => {
    const gate = makeGate()
    await withSession(JOB, { job: gated(gate) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("job")
        yield* rb.resolve(waiting(yield* asAgent(rb.cancel("job"))), false)
        expect(yield* rb.status("job")).toEqual({ _tag: "Running" })
        yield* Deferred.succeed(gate.open, undefined)
        expect(statusOf((yield* rb.wait("job")).block)).toEqual(DONE)
      }),
    )
  })

  it("goes when the run ends by itself, so approving it late stops no later run", async () => {
    const gates = [makeGate(), makeGate()] as const
    await withSession(JOB, { job: nth(gated(gates[0]), gated(gates[1])) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("job")
        const approval = waiting(yield* asAgent(rb.cancel("job")))
        yield* Deferred.succeed(gates[0].open, undefined)
        expect((yield* asAgent(rb.wait("job"))).timedOut).toBe(false)
        yield* rb.run("job")
        expect(yield* Effect.flip(rb.resolve(approval, true))).toEqual(
          new UnknownApproval({ approval }),
        )
        expect(yield* rb.status("job")).toEqual({ _tag: "Running" })
        expect(yield* rb.events).toEqual(["cancel", false])
      }),
    )
  })

  it("is answered by the person's own Stop, which ends the run and withdraws the request", async () => {
    const gate = makeGate()
    await withSession(JOB, { job: gated(gate) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("job")
        yield* asAgent(rb.cancel("job"))
        expect(yield* rb.cancel("job")).toBe("cancelled")
        const stopped = yield* rb.task("job")
        expect(stopped.status).toEqual(CANCELLED)
        expect(stopped).not.toHaveProperty("approval")
        expect(yield* rb.events).toEqual(["cancel", false])
      }),
    )
  })

  it("starts at once for a run an agent started", async () => {
    const gate = makeGate()
    await withSession(JOB, { job: gated(gate) }, (rb) =>
      Effect.gen(function* () {
        yield* agentRan(rb, "job")
        yield* Deferred.await(gate.taken)
        expect(yield* asAgent(rb.cancel("job"))).toBe("cancelled")
        expect(yield* rb.status("job")).toEqual(CANCELLED)
      }),
    )
  })

  it("withdraws the agent's own request for a run, and answers notRunning with nothing to stop", async () => {
    await withSession(JOB, { job: Stream.empty }, (rb) =>
      Effect.gen(function* () {
        yield* rb.ran("job")
        yield* asAgent(rb.run("job"))
        expect(yield* asAgent(rb.cancel("job"))).toBe("cancelled")
        expect(yield* asAgent(rb.cancel("job"))).toBe("notRunning")
        expect(yield* rb.status("job")).toEqual(DONE)
      }),
    )
  })
})

describe("an agent's reset of what a person did", () => {
  it("keeps the person's outputs and the block that reads them until approved", async () => {
    await withSession([JOB, READER].join("\n\n"), { job: Stream.make(url("https://app")) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.ran("job")
        const approval = waiting(yield* asAgent(rb.reset("job")))
        expect((yield* rb.task("job")).approval).toEqual({
          approval,
          block: blockId("job"),
          action: "reset",
        })
        expect([yield* rb.status("job"), yield* rb.status("reader")]).toEqual([
          DONE,
          { _tag: "Idle" },
        ])
        expect(yield* rb.outputs).toBeDefined()
        yield* rb.resolve(approval, true)
        expect([yield* rb.status("job"), yield* rb.status("reader")]).toEqual([
          { _tag: "Idle" },
          BLOCKED,
        ])
        expect(yield* rb.outputs).toBeUndefined()
      }),
    )
  })

  it("replaces a stop the agent asked for, and gives way to its next run request", async () => {
    const gate = makeGate()
    await withSession(JOB, { job: nth(gated(gate), Stream.empty) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("job")
        const stop = waiting(yield* asAgent(rb.cancel("job")))
        const reset = waiting(yield* asAgent(rb.reset("job")))
        expect(reset).not.toBe(stop)
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("job")
        const again = waiting(yield* asAgent(rb.reset("job")))
        expect(again).not.toBe(reset)
        yield* asAgent(rb.run("job"))
        expect(yield* rb.events).toEqual(["cancel", false, "reset", false, "reset", false, "run"])
      }),
    )
  })

  it("starts at once for a run an agent started, and for a block with nothing to lose", async () => {
    await withSession(JOB, { job: Stream.make(url("https://app")) }, (rb) =>
      Effect.gen(function* () {
        expect(yield* asAgent(rb.reset("job"))).toBe("reset")
        yield* agentRan(rb, "job")
        yield* rb.wait("job")
        expect(yield* asAgent(rb.reset("job"))).toBe("reset")
        expect(yield* rb.outputs).toBeUndefined()
      }),
    )
  })

  it("asks for a run an agent started that kept the outputs of a person's", async () => {
    const gate = makeGate()
    await withSession(JOB, { job: nth(Stream.make(url("https://app")), gated(gate)) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.ran("job")
        yield* agentRan(rb, "job")
        yield* Deferred.await(gate.taken)
        waiting(yield* asAgent(rb.reset("job")))
        yield* asAgent(rb.cancel("job"))
        waiting(yield* asAgent(rb.reset("job")))
        expect(yield* rb.outputs).toEqual({ _tag: "Shown", value: "https://app" })
      }),
    )
  })

  it("asks for a form the person submitted, and not for one an agent did", async () => {
    await withSession(FORM, {}, (rb) =>
      Effect.gen(function* () {
        yield* asAgent(rb.set("eu-west-1"))
        yield* asAgent(rb.confirm("form"))
        yield* asAgent(rb.run("form"))
        expect(yield* asAgent(rb.reset("form"))).toBe("reset")
        yield* rb.run("form")
        const approval = waiting(yield* asAgent(rb.reset("form")))
        const form = yield* rb.form
        expect(form.approval).toEqual({ approval, block: blockId("form"), action: "reset" })
        expect(form.status).toEqual(DONE)
        yield* rb.resolve(approval, true)
        expect((yield* rb.form).status).toEqual({ _tag: "Idle" })
      }),
    )
  })

  it("is refused while the block is hidden, where the person sees no request, and one that waits goes when it hides", async () => {
    const late = '<Run id="late" command="late" showWhenBlock={{ id: "job", status: "success" }} />'
    const fails = Stream.fail(new TaskFailed({ message: "exit 1" }))
    await withSession([JOB, late].join("\n\n"), { job: nth(Stream.empty, fails) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.ran("job")
        yield* rb.ran("late")
        yield* asAgent(rb.reset("late"))
        yield* rb.ran("job")
        expect(yield* rb.events).toEqual(["reset", false])
        expect(yield* asAgent(rb.reset("late"))).toEqual(HIDDEN)
        expect(yield* rb.status("late")).toEqual(DONE)
      }),
    )
  })

  it("waits no longer once the runbook changes, as every request does", async () => {
    const on = machine(JOB)
    await withSession(on, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.ran("job")
        yield* asAgent(rb.reset("job"))
        on.files[RUNBOOK] = `${JOB}\n\nMore words.`
        yield* rb.reload
        expect(yield* rb.events).toEqual(["reset", false])
        expect(yield* rb.status("job")).toEqual(DONE)
      }),
    )
  })

  it("asks for a block the person marked as done", async () => {
    await withSession(JOB, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.mark("job")
        const approval = waiting(yield* asAgent(rb.reset("job")))
        expect((yield* rb.task("job")).markedDone).toBe(true)
        yield* rb.resolve(approval, true)
        expect(yield* rb.task("job")).not.toHaveProperty("markedDone")
      }),
    )
  })
})

describe("a question a person's run asked", () => {
  const ASKS = '<Asks id="asks" command="asks" />'

  it("is not an agent's to withdraw, by a stop, a reset or a run of its own that meets it", async () => {
    await withSession(ASKS, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("asks")
        for (const command of [
          rb.cancel("asks"),
          rb.cancel("asks", "/work/infra"),
          rb.reset("asks"),
          Effect.andThen(rb.run("asks"), rb.cancel("asks")),
        ])
          expect(yield* asAgent(command)).toEqual(QUESTION_OPEN)
        expect(yield* asAgent(rb.cancel("asks", "/work/other"))).toBe("notAsked")
        expect((yield* rb.task("asks")).question?.origin).toBe("agent")
        expect(yield* rb.cancel("asks")).toBe("cancelled")
      }),
    )
  })

  it("makes the run the person's once they answer it, though an agent's run asked", async () => {
    await withSession(ASKS, { asks: Stream.never }, (rb) =>
      Effect.gen(function* () {
        yield* asAgent(rb.run("asks"))
        yield* rb.answer("asks")
        waiting(yield* asAgent(rb.cancel("asks")))
      }),
    )
  })

  it("is an agent's to withdraw when its own run asked", async () => {
    await withSession(ASKS, {}, (rb) =>
      Effect.gen(function* () {
        yield* asAgent(rb.run("asks"))
        expect(yield* asAgent(rb.cancel("asks"))).toBe("cancelled")
        expect(yield* rb.task("asks")).not.toHaveProperty("question")
      }),
    )
  })
})

describe("the settings, and what ends a request", () => {
  it("stops and resets at once with Ask me before off, and refuses with agent access off or in instruction mode", async () => {
    const gate = makeGate()
    await withSession(JOB, { job: gated(gate) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.settings({ confirmAgentRuns: false })
        yield* rb.run("job")
        expect(yield* asAgent(rb.cancel("job"))).toBe("cancelled")
        expect(yield* asAgent(rb.reset("job"))).toBe("reset")
        yield* rb.settings({ instructionMode: true })
        for (const command of [rb.cancel("job"), rb.reset("job")])
          expect(yield* Effect.flip(asAgent(command))).toBeInstanceOf(InstructionModeOn)
        yield* rb.settings({ instructionMode: false, agentAccess: false })
        for (const command of [rb.cancel("job"), rb.reset("job")])
          expect(yield* Effect.flip(asAgent(command))).toBeInstanceOf(Forbidden)
      }),
    )
  })

  it.each([
    ["agent access goes off", (rb: Session) => rb.settings({ agentAccess: false })],
    ["instruction mode comes on", (rb: Session) => rb.settings({ instructionMode: true })],
  ] as const)("denies a waiting reset when %s", async (_, change) => {
    await withSession(JOB, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.ran("job")
        yield* asAgent(rb.reset("job"))
        yield* change(rb)
        for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
        expect(yield* rb.task("job")).not.toHaveProperty("approval")
        expect(yield* rb.status("job")).toEqual(DONE)
      }),
    )
  })
})

describe("whose a run is, once the runbook is opened again", () => {
  const savedOf = (on: Machine, block: string): Record<string, unknown> | undefined =>
    on.database
      .events()
      .filter((row) => row.block === block && row.kind === "run")
      .map((row): Record<string, unknown> =>
        JSON.parse(Option.getOrThrow(testPlaintext(row.payload))),
      )
      .at(-1)

  const answerAfter = (on: Machine, block: string) =>
    withSession(on, { job: Stream.empty }, (rb) =>
      Effect.map(asAgent(rb.reset(block)), (answer) =>
        typeof answer === "string" ? answer : answer._tag,
      ),
    )

  it("is saved with a run that ended, was stopped or was going, and with a form's Submit", async () => {
    const cases: ReadonlyArray<
      readonly [
        string,
        string,
        (
          rb: Session,
          by: "person" | "agent",
        ) => Effect.Effect<unknown, unknown, Engine | RunbookReloads | Caller>,
      ]
    > = [
      ["Done", "job", (rb, by) => (by === "agent" ? agentRan(rb, "job") : rb.run("job"))],
      [
        "Submitted",
        "form",
        (rb, by) =>
          Effect.gen(function* () {
            yield* asAgent(rb.set("eu"))
            yield* asAgent(rb.confirm("form"))
            yield* by === "agent" ? asAgent(rb.run("form")) : rb.run("form")
          }),
      ],
    ]
    for (const [tag, block, act] of cases)
      for (const by of ["person", "agent"] as const) {
        const on = machine([FORM, JOB].join("\n\n"))
        await withSession(on, { job: Stream.empty }, (rb) =>
          Effect.andThen(act(rb, by), block === "job" ? rb.wait(block) : Effect.void),
        )
        const saved = savedOf(on, block)
        expect([tag, by, saved?._tag, saved?.startedBy]).toEqual([
          tag,
          by,
          tag,
          by === "agent" ? "agent" : undefined,
        ])
        expect([tag, by, await answerAfter(on, block)]).toEqual([
          tag,
          by,
          by === "agent" ? "reset" : "AwaitingApproval",
        ])
      }
  })

  it("asks for a run that was going when Runbooks stopped, unless an agent started it and it kept nothing of a person's", async () => {
    for (const [first, second, answer] of [
      [undefined, "person", "AwaitingApproval"],
      [undefined, "agent", "reset"],
      ["person", "agent", "AwaitingApproval"],
      ["agent", "agent", "reset"],
    ] as const) {
      const on = machine(JOB)
      const gate = makeGate()
      const start = (rb: Session, by: "person" | "agent") =>
        by === "agent" ? agentRan(rb, "job") : rb.run("job")
      const scripts = {
        job: first === undefined ? gated(gate) : nth(Stream.make(url("https://app")), gated(gate)),
      }
      await withSession(on, scripts, (rb) =>
        Effect.gen(function* () {
          if (first !== undefined) {
            yield* start(rb, first)
            yield* rb.wait("job")
          }
          yield* start(rb, second)
          yield* Deferred.await(gate.taken)
        }),
      )
      expect([first, second, await answerAfter(on, "job")]).toEqual([first, second, answer])
    }
  })

  it("asks for a run Runbooks went down in the middle of by who started it", async () => {
    for (const by of ["person", "agent"] as const) {
      const on = machine(JOB)
      const running = await withSession(on, { job: Stream.never }, (rb) =>
        Effect.andThen(
          by === "agent" ? agentRan(rb, "job") : rb.run("job"),
          eventually(
            Effect.sync(() => on.database.events().find((row) => row.kind === "run")),
            (row) => row !== undefined,
          ),
        ),
      )
      on.database.put(running)
      expect([by, savedOf(on, "job")?._tag]).toEqual([by, "Running"])
      expect([by, await answerAfter(on, "job")]).toEqual([
        by,
        by === "agent" ? "reset" : "AwaitingApproval",
      ])
    }
  })

  it("asks for a run saved before who started it was, which is taken as the person's", async () => {
    const on = machine(JOB)
    await withSession(on, { job: Stream.empty }, (rb) =>
      Effect.andThen(agentRan(rb, "job"), rb.wait("job")),
    )
    for (const row of on.database.events()) {
      if (row.block !== "job" || row.kind !== "run") continue
      const { startedBy: _, ...earlier } = JSON.parse(Option.getOrThrow(testPlaintext(row.payload)))
      on.database.put({ ...row, payload: testCiphertext(JSON.stringify(earlier)) })
    }
    expect(await answerAfter(on, "job")).toBe("AwaitingApproval")
  })

  it("saves a person's Submit over an agent's as the person's", async () => {
    const on = machine(FORM)
    await withSession(on, {}, (rb) =>
      Effect.gen(function* () {
        yield* asAgent(rb.set("eu"))
        yield* asAgent(rb.confirm("form"))
        yield* asAgent(rb.run("form"))
        yield* rb.run("form")
      }),
    )
    expect(savedOf(on, "form")).toEqual({ _tag: "Submitted" })
    expect(await answerAfter(on, "form")).toBe("AwaitingApproval")
  })
})

describe("the person's question, after an agent's request for the same run", () => {
  const ASKS = '<Asks id="asks" command="asks" />'
  const LATER = '<Asks id="later" command="later" />'
  const READS = [
    FORM,
    '<Asks id="asks" command="asks" inputsId="form" env={{ REGION: "{{ .inputs.region }}" }} />',
  ].join("\n\n")

  const counted = () => {
    const started = { runs: 0 }
    const asks = Stream.suspend(() => {
      started.runs += 1
      return Stream.never
    })
    return { started, scripts: { asks } }
  }

  /** The person runs the block, which asks, and an agent answers it. */
  const answered = (rb: Session, choice = "go") =>
    Effect.gen(function* () {
      yield* rb.run("asks")
      const question = (yield* rb.task("asks")).question
      const asked = yield* asAgent(rb.answer("asks", choice))
      if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
      return { question, approval: asked.approval }
    })

  const isBack = (
    rb: Session,
    question: unknown,
    started: { readonly runs: number },
  ): Effect.Effect<void, unknown, Caller> =>
    Effect.gen(function* () {
      const view = yield* rb.task("asks")
      expect(view.question).toEqual(question as NonNullable<typeof view.question>)
      expect(view.question?.origin).toBe("person")
      expect(view).not.toHaveProperty("approval")
      expect(yield* asAgent(rb.cancel("asks"))).toEqual(QUESTION_OPEN)
      expect((yield* rb.answer("asks"))._tag).toBe("Started")
      yield* eventually(
        Effect.sync(() => started.runs),
        (runs) => runs === 1,
      )
      waiting(yield* asAgent(rb.cancel("asks")))
    })

  const isGone = (rb: Session) =>
    Effect.map(rb.task("asks"), (view) => {
      expect(view).not.toHaveProperty("question")
      expect(view).not.toHaveProperty("approval")
    })

  type Act = (
    rb: Session,
    approval: ApprovalId,
    check: Check,
  ) => Effect.Effect<unknown, unknown, Engine | Caller | RunbookReloads | SettingsStore>

  const yieldAll = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
    discard: true,
  })

  const backAfter: ReadonlyArray<readonly [string, Act]> = [
    ["the agent withdraws its request", (rb) => asAgent(rb.cancel("asks"))],
    ["the person denies it", (rb, approval) => rb.resolve(approval, false)],
    [
      "the person approves it too late",
      (rb, approval, check) =>
        Effect.gen(function* () {
          check.now = "gone"
          yield* rb.resolve(approval, true)
          check.now = "asks"
        }),
    ],
    [
      "agent access goes off",
      (rb) =>
        Effect.gen(function* () {
          yield* rb.settings({ agentAccess: false })
          yield* yieldAll
          yield* rb.settings({ agentAccess: true })
        }),
    ],
    [
      "instruction mode comes on",
      (rb) =>
        Effect.gen(function* () {
          yield* rb.settings({ instructionMode: true })
          yield* yieldAll
          yield* rb.settings({ instructionMode: false })
        }),
    ],
    [
      "a second agent answers otherwise, and withdraws its own",
      (rb, approval) =>
        Effect.gen(function* () {
          // The first agent's request is not a question, so the second is asked first.
          expect((yield* asAgent(rb.answer("asks", "stay")))._tag).toBe("Asked")
          const second = yield* asAgent(rb.answer("asks", "stay"))
          expect(second._tag).toBe("AwaitingApproval")
          expect(second).not.toEqual({ _tag: "AwaitingApproval", approval })
          expect(yield* asAgent(rb.cancel("asks"))).toBe("cancelled")
        }),
    ],
    [
      "another request replaces the agent's, its check failing, and that is withdrawn",
      (rb, approval, check) =>
        Effect.gen(function* () {
          check.now = "fails"
          const second = yield* asAgent(rb.run("asks"))
          expect(second._tag).toBe("AwaitingApproval")
          expect(second).not.toEqual({ _tag: "AwaitingApproval", approval })
          check.now = "asks"
          expect(yield* asAgent(rb.cancel("asks"))).toBe("cancelled")
        }),
    ],
  ]

  it.each(backAfter)("is open again when %s", async (_, act) => {
    const { started, scripts } = counted()
    const check = checking()
    await withSession(
      ASKS,
      scripts,
      (rb) =>
        Effect.gen(function* () {
          const { question, approval } = yield* answered(rb)
          yield* act(rb, approval, check)
          expect((yield* rb.asks).slice(-2)).toEqual(["resolved", "asks person"])
          yield* isBack(rb, question, started)
        }),
      { agentAccess: true },
      check,
    )
  })

  it("is the person's still when an agent's run with no answer meets it over the request", async () => {
    const { started, scripts } = counted()
    await withSession([ASKS, LATER].join("\n\n"), scripts, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("asks")
        yield* rb.run("later")
        yield* asAgent(rb.answer("asks"))
        expect((yield* asAgent(rb.run("asks")))._tag).toBe("Asked")
        expect((yield* rb.task("asks")).question?.origin).toBe("agent")
        expect((yield* rb.task("asks")).approval).toBeUndefined()
        expect(yield* asAgent(rb.cancel("asks"))).toEqual(QUESTION_OPEN)
        yield* rb.settings({ instructionMode: true })
        yield* yieldAll
        // It kept its place before the later block's question.
        expect((yield* rb.asks).slice(-1)).toEqual(["asks person"])
        yield* rb.settings({ instructionMode: false })
        yield* rb.answer("asks")
        yield* eventually(
          Effect.sync(() => started.runs),
          (runs) => runs === 1,
        )
      }),
    )
  })

  it.each([
    ["person", "the person runs the block again", [], (rb: Session) => rb.run("asks")],
    [
      "agent",
      "an agent's run with no answer meets it again",
      [(rb: Session) => asAgent(rb.run("asks"))],
      (rb: Session) => asAgent(rb.run("asks")),
    ],
  ] as const)(
    "is told of again, asked by the %s, when %s over the request",
    async (origin, _, before, again) => {
      await withSession(ASKS, {}, (rb) =>
        Effect.gen(function* () {
          yield* rb.run("asks")
          for (const act of before) yield* act(rb)
          const question = (yield* rb.task("asks")).question
          expect(question?.origin).toBe(origin)
          yield* asAgent(rb.answer("asks"))
          yield* again(rb)
          expect((yield* rb.asks).slice(-2)).toEqual(["resolved", `asks ${origin}`])
          expect((yield* rb.task("asks")).question).toEqual(question!)
        }),
      )
    },
  )

  it("is not an agent's to reset while its request stands in for it, and the request stays", async () => {
    const { scripts } = counted()
    await withSession(ASKS, scripts, (rb) =>
      Effect.gen(function* () {
        const { approval } = yield* answered(rb)
        const before = yield* rb.asks
        expect(yield* asAgent(rb.reset("asks"))).toEqual(QUESTION_OPEN)
        expect((yield* rb.task("asks")).approval?.approval).toBe(approval)
        expect(yield* rb.asks).toEqual(before)
      }),
    )
  })

  it.each([
    ["the person", (rb: Session) => rb.cancel("asks", "/work/infra")],
    [
      "an agent with Ask me before off",
      (rb: Session) =>
        Effect.andThen(
          rb.settings({ confirmAgentRuns: false }),
          asAgent(rb.cancel("asks", "/work/infra")),
        ),
    ],
  ] as const)(
    "goes out of the request once %s cancels it, and the request stays",
    async (_, act) => {
      await withSession(ASKS, {}, (rb) =>
        Effect.gen(function* () {
          const { approval } = yield* answered(rb)
          const before = yield* rb.asks
          expect(yield* act(rb)).toBe("cancelled")
          expect((yield* rb.task("asks")).approval?.approval).toBe(approval)
          expect(yield* rb.asks).toEqual(before)
          yield* rb.resolve(approval, false)
          yield* isGone(rb)
          expect((yield* rb.asks).slice(before.length)).toEqual(["resolved"])
        }),
      )
    },
  )

  it.each([
    ["the person cancels another subject", (rb: Session) => rb.cancel("asks", "/work/other")],
    ["an agent cancels its subject", (rb: Session) => asAgent(rb.cancel("asks", "/work/infra"))],
  ] as const)("stays in the request when %s", async (_, act) => {
    await withSession(ASKS, {}, (rb) =>
      Effect.gen(function* () {
        const { question, approval } = yield* answered(rb)
        expect(yield* act(rb)).toBe("notAsked")
        expect((yield* rb.task("asks")).approval?.approval).toBe(approval)
        yield* rb.resolve(approval, false)
        expect((yield* rb.task("asks")).question).toEqual(question!)
      }),
    )
  })

  it("goes once the request is approved, and one run starts", async () => {
    const { started, scripts } = counted()
    await withSession(ASKS, scripts, (rb) =>
      Effect.gen(function* () {
        const { approval } = yield* answered(rb)
        yield* rb.resolve(approval, true)
        yield* eventually(
          Effect.sync(() => started.runs),
          (runs) => runs === 1,
        )
        yield* isGone(rb)
        expect((yield* rb.asks).slice(-1)).toEqual(["approved"])
      }),
    )
  })

  it.each([
    ["the person's Stop", (rb: Session) => rb.cancel("asks")],
    ["the person's Reset", (rb: Session) => rb.reset("asks")],
    [
      "an agent's Stop with Ask me before off",
      (rb: Session) =>
        Effect.andThen(rb.settings({ confirmAgentRuns: false }), asAgent(rb.cancel("asks"))),
    ],
    [
      "an agent's Reset with Ask me before off",
      (rb: Session) =>
        Effect.andThen(rb.settings({ confirmAgentRuns: false }), asAgent(rb.reset("asks"))),
    ],
  ] as const)("is gone with the request after %s", async (_, act) => {
    await withSession(ASKS, {}, (rb) =>
      Effect.gen(function* () {
        yield* answered(rb)
        yield* act(rb)
        yield* isGone(rb)
        expect((yield* rb.asks).slice(-1)).toEqual(["resolved"])
      }),
    )
  })

  it("is gone with the request once the runbook is reloaded with a change", async () => {
    const plain = '<Asks id="asks" />'
    const on = machine(plain)
    await withSession(on, {}, (rb) =>
      Effect.gen(function* () {
        yield* answered(rb)
        on.files[RUNBOOK] = `${plain}\n\nMore words.`
        yield* rb.reload
        yield* isGone(rb)
        expect((yield* rb.asks).slice(-1)).toEqual(["resolved"])
      }),
    )
  })

  it("is gone with the request once the person changes a value the block reads", async () => {
    await withSession(READS, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.set("us")
        yield* asAgent(rb.confirm("form"))
        yield* rb.run("form")
        yield* answered(rb)
        yield* rb.set("eu")
        yield* isGone(rb)
        expect((yield* rb.asks).slice(-1)).toEqual(["resolved"])
      }),
    )
  })

  /** The person submits the form, runs the block, which asks. */
  const askedOfForm = (rb: Session) =>
    Effect.gen(function* () {
      yield* rb.set("us")
      yield* asAgent(rb.confirm("form"))
      yield* rb.run("form")
      yield* rb.run("asks")
      return (yield* rb.task("asks")).question
    })

  const sameEnteredAgain = [
    ["the form is confirmed", (rb: Session) => rb.confirm("form")],
    ["the value that is there is sent", (rb: Session) => rb.set("us")],
  ] as const

  it.each(sameEnteredAgain)("stays when %s", async (_, again) => {
    await withSession(READS, {}, (rb) =>
      Effect.gen(function* () {
        const question = yield* askedOfForm(rb)
        yield* asAgent(again(rb) as Effect.Effect<unknown, unknown, Caller>)
        expect((yield* rb.task("asks")).question).toEqual(question!)
        yield* again(rb)
        expect((yield* rb.task("asks")).question).toEqual(question!)
        expect(yield* rb.asks).toEqual(["asks person"])
      }),
    )
  })

  it.each(sameEnteredAgain)(
    "is open again when %s, which withdraws the agent's request",
    async (_, again) => {
      await withSession(READS, {}, (rb) =>
        Effect.gen(function* () {
          const question = yield* askedOfForm(rb)
          expect((yield* asAgent(rb.answer("asks")))._tag).toBe("AwaitingApproval")
          yield* asAgent(again(rb) as Effect.Effect<unknown, unknown, Caller>)
          expect((yield* rb.asks).slice(-2)).toEqual(["resolved", "asks person"])
          expect((yield* rb.task("asks")).question).toEqual(question!)
        }),
      )
    },
  )

  it.each(sameEnteredAgain)(
    "stays when the block reads the form's outputs and %s",
    async (_, again) => {
      const reads = [
        '<Publisher id="form" outputs={{ region: "region" }}>',
        "```yaml",
        "- name: region",
        "  type: string",
        "```",
        "</Publisher>",
        "",
        '<Asks id="asks" env={{ REGION: "{{ .outputs.form.region }}" }} />',
      ].join("\n")
      await withSession(reads, {}, (rb) =>
        Effect.gen(function* () {
          const question = yield* askedOfForm(rb)
          expect(question).toBeDefined()
          yield* asAgent(again(rb) as Effect.Effect<unknown, unknown, Caller>)
          expect((yield* rb.task("asks")).question).toEqual(question!)
        }),
      )
    },
  )

  it("ends when another value is sent", async () => {
    await withSession(READS, {}, (rb) =>
      Effect.gen(function* () {
        yield* askedOfForm(rb)
        yield* asAgent(rb.set("eu"))
        yield* isGone(rb)
      }),
    )
  })

  it("is open again when the next run the request shows is renewed", async () => {
    const { started, scripts } = counted()
    const reads = [JOB, '<Asks id="asks" command="asks" env={{ URL: "{{ .outputs.job.url }}" }} />']
    await withSession(reads.join("\n\n"), scripts, (rb) =>
      Effect.gen(function* () {
        yield* rb.enter("asks", "https://typed")
        const { question } = yield* answered(rb)
        expect((yield* rb.task("asks")).approval).toHaveProperty("nextRunVersion")
        // The same value again changes nothing the block reads, but draws its next run anew.
        yield* rb.enter("asks", "https://typed")
        expect((yield* rb.asks).slice(-2)).toEqual(["resolved", "asks person"])
        yield* isBack(rb, question, started)
      }),
    )
  })

  it("stays through agent access going off after an agent's run met it too, and is the person's", async () => {
    await withSession(ASKS, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("asks")
        yield* asAgent(rb.run("asks"))
        yield* rb.settings({ agentAccess: false })
        yield* yieldAll
        expect((yield* rb.task("asks")).question?.origin).toBe("person")
      }),
    )
  })

  it("stays when an agent answers one that is gone, and the person's answer says so", async () => {
    const check = checking()
    const gone = { _tag: "Refused", reason: { _tag: "QuestionGone" } } as const
    await withSession(
      ASKS,
      {},
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("asks")
          check.now = "gone"
          expect(yield* asAgent(rb.answer("asks"))).toEqual(gone)
          expect((yield* rb.task("asks")).question?.origin).toBe("person")
          expect(yield* rb.answer("asks")).toEqual(gone)
          yield* isGone(rb)
        }),
      { agentAccess: true },
      check,
    )
  })

  it("is open again after an agent's run with no answer, its check failing", async () => {
    const { started, scripts } = counted()
    const check = checking()
    await withSession(
      ASKS,
      scripts,
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("asks")
          const question = (yield* rb.task("asks")).question
          check.now = "fails"
          expect((yield* asAgent(rb.run("asks")))._tag).toBe("AwaitingApproval")
          check.now = "asks"
          expect(yield* asAgent(rb.cancel("asks"))).toBe("cancelled")
          yield* isBack(rb, question, started)
        }),
      { agentAccess: true },
      check,
    )
  })

  it("is open again after an agent's run with no answer, its check taking too long", async () => {
    const check = checking()
    await withSession(
      ASKS,
      {},
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("asks")
          const question = (yield* rb.task("asks")).question
          check.now = "hangs"
          const running = yield* Effect.forkChild(asAgent(rb.run("asks")))
          yield* Deferred.await(check.hung)
          yield* TestClock.adjust("2 seconds")
          expect((yield* Fiber.join(running))._tag).toBe("AwaitingApproval")
          expect(yield* asAgent(rb.cancel("asks"))).toBe("cancelled")
          expect((yield* rb.task("asks")).question).toEqual(question!)
        }).pipe(Effect.provide(TestClock.layer())),
      { agentAccess: true },
      check,
    )
  })
})

describe("a form the person submitted, once an agent submits it again", () => {
  const submits = [
    ["with the values it has", (rb: Session) => asAgent(rb.confirm("form"))],
    [
      "with other values",
      (rb: Session) => Effect.andThen(asAgent(rb.set("eu")), asAgent(rb.confirm("form"))),
    ],
  ] as const

  it.each(submits)("is still the person's to reset, submitted %s", async (_, enter) => {
    const on = machine(FORM)
    const reset = (rb: Session) =>
      Effect.gen(function* () {
        waiting(yield* asAgent(rb.reset("form")))
        expect((yield* rb.form).status).toEqual(DONE)
      })
    await withSession(on, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.set("us")
        yield* rb.run("form")
        yield* enter(rb)
        expect(yield* asAgent(rb.run("form"))).toEqual({ _tag: "Submitted" })
        yield* reset(rb)
      }),
    )
    await withSession(on, {}, reset)
  })

  it("is the agent's once the person has reset it", async () => {
    await withSession(FORM, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.set("us")
        yield* rb.run("form")
        yield* rb.reset("form")
        yield* asAgent(rb.confirm("form"))
        yield* asAgent(rb.run("form"))
        expect(yield* asAgent(rb.reset("form"))).toBe("reset")
      }),
    )
  })

  it("is still the person's in a session an agent takes up after they closed theirs", async () => {
    await withSession(FORM, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.set("us")
        yield* rb.run("form")
        yield* rb.close
        const engine = yield* Engine
        const opened = yield* asAgent(engine.openSession({ path: RUNBOOK }))
        if (opened._tag !== "Opened") throw new Error("Not opened")
        const form = { session: opened.session.session, block: blockId("form") }
        yield* asAgent(engine.confirmValues(form))
        expect(yield* asAgent(engine.runBlock(form))).toEqual({ _tag: "Submitted" })
        expect(yield* asAgent(engine.resetBlock(form))).toMatchObject({
          _tag: "Refused",
          reason: { _tag: "OpenedByAgent" },
        })
        expect(asForm(yield* engine.getBlock(form)).status).toEqual(DONE)
      }),
    )
  })
})
