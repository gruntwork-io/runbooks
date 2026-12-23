import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Option, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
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

const registryWith = (scripts: Readonly<Record<string, Script>>) => {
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
      question: {
        choices: [{ key: "go", label: "Go", does: "It goes." }],
        ask: () =>
          Effect.succeed(
            Option.some({
              subject: "/work/infra",
              heading: "There",
              message: "Use it?",
              choices: ["go"] as const,
            }),
          ),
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
    answer: (block: string) =>
      engine.runBlock({ ...at(block), answer: { choice: "go", subject: "/work/infra" } }),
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
    reload: Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(id, "read")),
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
): Promise<A> => {
  const { files, database } = typeof on === "string" ? machine(on) : on
  return Effect.runPromise(
    Effect.flatMap(session, use).pipe(
      Effect.provide(
        Engine.layer({
          registry: registryWith(scripts),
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
