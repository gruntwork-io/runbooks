import { describe, expect, it, spyOn } from "bun:test"
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect"
import {
  ONLY_MARKS_DONE,
  BlockId,
  type BlockClass,
  defineDisplay,
  defineForm,
  defineTask,
  type OutputDecls,
  PropError,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { ContentHash } from "../document/contentHash.ts"
import type { TreeNode } from "../document/tree.ts"
import { MAX_NESTING } from "../document/mdx.ts"
import { MAX_INLINE_MARKS } from "../document/markdownWork.ts"
import type { CredentialAction } from "../credential/lifecycle.ts"
import type { CredentialProviders, ProviderInfo } from "../credential/provider.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import {
  type Hold,
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { eventually } from "../test-utils/eventually.ts"
import { settle } from "../test-utils/settle.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { runOnQuickClock } from "../test-utils/quickClock.ts"
import { makeTestFileSystem, testFileSystem } from "../test-utils/TestFileSystem.ts"
import * as markdownModule from "../document/markdown.ts"
import { MAX_BLOCK_MARKDOWN_CHARS } from "../document/markdown.ts"
import * as showWhenModule from "../domain/boilerplate/showWhen.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, asTask, runNeedsInputOf, statusOf } from "../test-utils/views.ts"
import { FileReadError } from "../errors/index.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { countSteps } from "../stepCount.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import {
  type Approval,
  ApprovalId,
  BlockSummary,
  BlockView,
  Caller,
  CredentialApproval,
  DocumentBlock,
  EventEnvelope,
  type FieldView,
  Forbidden,
  LIMITS,
  type LogLine,
  type Origin,
  type OutputView,
  QuestionView,
  RunApproval,
  type RunResult,
  SessionId,
  type SessionView,
  type SettingsChange,
  type ShownView,
  UnknownApproval,
  UnknownSequence,
} from "./protocol.ts"
import { SessionWork } from "./session.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

type Script = (input: TaskInput) => Stream.Stream<TaskEvent<string>, TaskError>

const viewDataAsks = { count: 0 }

const StepsProps = Schema.Struct({
  steps: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(Schema.Struct({ name: Schema.String, note: Schema.optionalKey(Schema.String) })),
    ),
  ),
})

const stepNotes = (
  steps: ReadonlyArray<{ readonly note?: string }>,
): { readonly [key: string]: string } =>
  Object.fromEntries(
    steps.flatMap((step, at) => (step.note === undefined ? [] : [[`${at}.note`, step.note]])),
  )

const registryWith = (scripts: Readonly<Record<string, Script>>) => {
  const scripted = defineTask({
    ...TOY_REGISTRY.Run,
    outputs: (p) =>
      Object.fromEntries(
        (p.outputs ?? []).map((key) => [key, { sensitive: key.startsWith("secret") }]),
      ),
    run: (p, input) => scripts[p.command ?? ""]?.(input) ?? Stream.empty,
  })
  const ask = defineTask({
    name: "Ask",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({
      command: Schema.String,
      note: Schema.optionalKey(Schema.String),
      variables: Schema.Array(ToyField),
    }),
    children: { kind: "yaml", prop: "variables" },
    references: {},
    effects: ["process"],
    outputs: (): OutputDecls<string> => ({}),
    fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
    run: (p, input) => scripts[p.command]?.(input) ?? Stream.empty,
    instruction: () => [],
  })
  return {
    ...TOY_REGISTRY,
    Run: scripted,
    Solo: defineTask({ ...scripted, name: "Solo" }),
    Quiet: defineTask({ ...scripted, name: "Quiet", effects: [] }),
    Wrap: defineTask({
      ...scripted,
      name: "Wrap",
      finishesSession: true,
      timeLimit: (p) => (p.shell === "timed" ? 20 : undefined),
    }),
    Kept: defineTask({
      ...scripted,
      name: "Kept",
      scripts: {
        sources: (p) =>
          p.shell === "again" ? [{ _tag: "Prop", prop: "command" }] : ONLY_MARKS_DONE,
      },
    }),
    Show: defineTask({
      ...scripted,
      name: "Show",
      instruction: (_p, reads) => [
        {
          kind: "text",
          markdown: Array.from(
            reads.values,
            ([name, value]) => `${name}=${templateText(Redacted.value(value))}`,
          ).join(" "),
        },
      ],
    }),
    Ask: ask,
    Inheriting: defineTask({ ...ask, name: "Inheriting", inheritsFields: true }),
    Valued: defineTask({
      ...ask,
      name: "Valued",
      provides: ["values"],
      outputs: () => ({ tag: { sensitive: false } }),
    }),
    Asks: defineTask({
      ...scripted,
      name: "Asks",
      question: {
        choices: [{ key: "go", label: "Go", does: "It goes." }],
        ask: () =>
          Effect.succeed(
            Option.some({
              subject: "/work/infra",
              subjectLabel: "infra",
              heading: "The folder is already there",
              message: "Use it?",
              choices: ["go"] as const,
            }),
          ),
      },
    }),
    KeptAsk: defineTask({ ...ask, name: "KeptAsk", scripts: { sources: () => ONLY_MARKS_DONE } }),
    Steps: defineTask({
      name: "Steps",
      since: "0.1.0",
      class: "task",
      props: StepsProps,
      children: { kind: "none" },
      references: {},
      effects: [],
      outputs: (): OutputDecls<string> => ({}),
      run: () => Stream.empty,
      instruction: () => [],
      shown: { props: ["steps"], nestedMarkdown: { steps: stepNotes } },
    }),
    StepsForm: defineForm({
      name: "StepsForm",
      since: "0.1.0",
      class: "form",
      props: StepsProps,
      children: { kind: "none" },
      references: {},
      outputs: () => ({}),
      fields: () => Effect.succeed({ fields: [], sections: [] }),
      shown: { props: ["steps"], nestedMarkdown: { steps: stepNotes } },
    }),
    Counted: defineDisplay({
      name: "Counted",
      since: "0.1.0",
      class: "display",
      props: Schema.Struct({}),
      children: { kind: "none" },
      references: {},
      get templates() {
        viewDataAsks.count++
        return {}
      },
      viewData: { schema: Schema.Struct({}), does: "count", read: () => Effect.succeed({}) },
    }),
    NeedsFile: defineForm({
      name: "NeedsFile",
      since: "0.1.0",
      class: "form",
      props: Schema.Struct({ file: Schema.optionalKey(Schema.String) }),
      children: { kind: "none" },
      references: {},
      outputs: () => ({}),
      fields: ({ file }) =>
        Effect.fail(
          file === undefined
            ? [
                new PropError({ prop: "file", message: "Name its file." }),
                new PropError({ prop: "title", message: "Its title is wrong." }),
              ]
            : [new PropError({ prop: "title", message: "Its title is wrong." })],
        ),
    }),
    Captioned: defineForm({
      name: "Captioned",
      since: "0.1.0",
      class: "form",
      props: Schema.Struct({ caption: Schema.optionalKey(Schema.String) }),
      children: { kind: "none" },
      references: {},
      outputs: () => ({}),
      fields: ({ caption }) =>
        Effect.succeed({
          fields: [
            {
              name: "region",
              type: "string",
              description: caption ?? ">".repeat(200),
              required: false,
              validations: [],
              sensitive: false,
              locked: false,
              hidden: false,
            },
          ],
          sections: [],
        }),
    }),
    BadForm: defineForm({
      name: "BadForm",
      since: "0.1.0",
      class: "form",
      props: Schema.Struct({}),
      children: { kind: "none" },
      references: {},
      outputs: () => ({}),
      fields: () =>
        Effect.fail([
          new PropError({ prop: "path", message: "There is no boilerplate.yml at ./gone." }),
          new PropError({
            prop: "path",
            message: "The YAML in vpc/boilerplate.yml isn't valid: a key appears twice.",
            at: { file: "vpc/boilerplate.yml", line: 4, column: 5 },
          }),
        ]),
    }),
  }
}

const withEngine = <A, E>(
  runbook: string,
  scripts: Readonly<Record<string, Script>>,
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | SettingsStore>,
  origin: Origin = "person",
  database: MemorySessionDatabase = memorySessionDatabase(),
  settings: SettingsChange = {},
  providers: Layer.Layer<CredentialProviders> = testCredentialProviders({}, []),
  fileSystem: Layer.Layer<FileSystem> = makeTestFileSystem({ [RUNBOOK]: runbook }),
  agentOpens?: "apart" | "shared",
): Promise<A> =>
  runOnQuickClock(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: registryWith(scripts),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
          ...(agentOpens === undefined ? {} : { agentOpens }),
        }),
      ),
      Effect.provide(providers),
      Effect.provide(testSettingsStore(settings)),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(fileSystem),
      Effect.provideService(Caller, { origin }),
    ),
  )

const AGENTS_UNCONFIRMED: SettingsChange = { agentAccess: true, confirmAgentRuns: false }

const open = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.session
})

const fieldsOf = (view: BlockView) => {
  if (view.class === "form" || view.class === "task") return view.fields
  throw new Error(`Expected ${view.block} to be a form or a task, not a ${view.class} block.`)
}

const summaryIn = (view: SessionView, block: string) => {
  const found = view.blocks.find((summary) => summary.block === blockId(block))
  if (found === undefined) throw new Error(`Expected ${block} in the session's blocks.`)
  return found
}

const commandsFor = (view: SessionView) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const { session } = view
    const target = (block: string) => ({ session, block: blockId(block) })
    return {
      trust: engine.trustSession({ session, hash: view.trust.hash }),
      run: (block: string) => engine.runBlock(target(block)),
      cancel: (block: string) => engine.cancelBlock(target(block)),
      reset: (block: string) => engine.resetBlock(target(block)),
      act: (block: string, action: CredentialAction) =>
        engine.actOnCredential({ ...target(block), action }),
      block: (block: string, page: { logOffset?: number; logLimit?: number } = {}) =>
        engine.getBlock({ ...target(block), ...page }),
      task: (block: string, page: { logOffset?: number; logLimit?: number } = {}) =>
        Effect.map(engine.getBlock({ ...target(block), ...page }), asTask),
      form: (block: string) => Effect.map(engine.getBlock(target(block)), asForm),
      status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
      fields: (block: string) => Effect.map(engine.getBlock(target(block)), fieldsOf),
      set: (block: string, values: Readonly<Record<string, FieldValue>>) =>
        engine.setValues({ ...target(block), values }),
      confirm: (block: string) => engine.confirmValues(target(block)),
      wait: (block: string, timeoutMillis = 5000) =>
        engine.waitForBlock({ ...target(block), timeoutMillis }),
      outputs: engine.getOutputs({ session }),
      view: engine.getSession({ session }),
      document: engine.getDocument({ session }),
      record: Effect.forkChild(Stream.runCollect(engine.events({ session }))),
      close: engine.closeSession({ session }),
    }
  })

const statusesOf = (events: ReadonlyArray<EventEnvelope>, block: string) =>
  events.flatMap(({ event }) =>
    event._tag === "BlockStatusChanged" && event.block === blockId(block) ? [event.status] : [],
  )

const tagsOf = (events: ReadonlyArray<EventEnvelope>) => events.map(({ event }) => event._tag)

const failedWith = (status: BlockStatus | undefined) =>
  status?._tag === "Failed" ? status.error._tag : undefined

const untrusted = { _tag: "Untrusted" } as const
const waitingFor = (block: string) =>
  ({ _tag: "WaitingFor", block: blockId(block), capability: "run" }) as const

const ok: Script = () => Stream.empty

interface Gate {
  readonly taken: Deferred.Deferred<void>
  readonly open: Deferred.Deferred<void>
}
const makeGate = (): Gate => ({ taken: Deferred.makeUnsafe(), open: Deferred.makeUnsafe() })

const gated =
  (gate: Gate, events: ReadonlyArray<TaskEvent<string>> = []): Script =>
  () =>
    Stream.fromIterable(events).pipe(
      Stream.concat(Stream.fromEffectDrain(Deferred.succeed(gate.taken, undefined))),
      Stream.concat(Stream.fromEffectDrain(Deferred.await(gate.open))),
    )

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const fieldsChangedOf = (events: ReadonlyArray<EventEnvelope>, block: string) =>
  events.flatMap(({ event }) =>
    event._tag === "FieldsChanged" && event.block === blockId(block) ? [event.fields] : [],
  )

const withFields = (openTag: string, lines: ReadonlyArray<string>, closeTag = "</Form>") =>
  [openTag, "```yaml", ...lines, "```", closeTag].join("\n")

const CONFIG = withFields('<Form id="config">', [
  "- name: region",
  "  type: string",
  "  default: us-east-1",
  "- name: count",
  "  type: int",
  "  default: 3",
])

const recorder = () => {
  const seen: Array<Record<string, FieldValue>> = []
  const script: Script = (input) =>
    Stream.suspend(() => {
      const values = Object.fromEntries(
        Array.from(input.values, ([name, value]) => [name, Redacted.value(value)]),
      )
      seen.push(values)
      const region = values["region"]
      return Stream.make({
        _tag: "Output",
        key: "region",
        value: typeof region === "string" ? region : "",
      })
    })
  return { script, seen }
}

const hanging = () => {
  const started = Deferred.makeUnsafe<void>()
  const state = { interrupted: false }
  const script: Script = () =>
    Stream.fromEffectDrain(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => (state.interrupted = true))),
      ),
    )
  return { script, started: Deferred.await(started), state }
}

const slowToStop =
  (stopping: Hold): Script =>
  () =>
    Stream.fromEffectDrain(
      Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.andThen(
            Deferred.succeed(stopping.reached, undefined),
            Deferred.await(stopping.release),
          ),
        ),
      ),
    )

const slowToEnd = () => {
  const stopping = makeHold()
  const runs = { started: 0, going: 0, most: 0 }
  const slow = slowToStop(stopping)
  const script: Script = (input) =>
    Stream.suspend(() => {
      runs.started++
      runs.most = Math.max(runs.most, ++runs.going)
      return slow(input)
    }).pipe(Stream.ensuring(Effect.sync(() => runs.going--)))
  return {
    script,
    runs,
    told: Deferred.await(stopping.reached),
    end: Deferred.succeed(stopping.release, undefined),
  }
}

const inTime = <A, E, R>(answer: Effect.Effect<A, E, R>) => Effect.timeoutOption(answer, "1 second")

const answersNow = (...asked: ReadonlyArray<Fiber.Fiber<unknown, unknown>>) =>
  Effect.map(settle, () => asked.map((fiber) => fiber.pollUnsafe()))

const ladder = (length: number) => {
  const ids = Array.from({ length }, (_, k) => `b${k}`)
  const runbook = ids
    .map((id, k) => {
      const before = ids.slice(Math.max(0, k - 2), k).map((d) => `"${d}"`)
      return `<Run id="${id}" command="ok" dependsOn={[${before.join(", ")}]} />`
    })
    .join("\n\n")
  return { runbook, last: ids[length - 1]! }
}

const openAndAsk = async (length: number, views = 0) => {
  const { runbook, last } = ladder(length)
  let decided = 0
  const status = await withEngine(
    runbook,
    { ok },
    Effect.gen(function* () {
      const rb = yield* commandsFor(yield* open)
      yield* rb.trust
      for (let i = 0; i < views; i++) yield* rb.view
      const lastStatus = yield* rb.status(last)
      yield* rb.close
      return lastStatus
    }).pipe(
      Effect.provideService(SessionWork, {
        ...SessionWork.defaultValue(),
        decided: () => {
          decided++
        },
      }),
    ),
  )
  expect(status?._tag).toBe("Blocked")
  return decided
}

type SessionCommands = Effect.Success<ReturnType<typeof commandsFor>>

const tallied = async (
  counted: "decided" | "evaluated" | "derived" | "listed",
  runbook: string,
  before: (rb: SessionCommands) => Effect.Effect<unknown, unknown, Caller>,
  steps: (rb: SessionCommands) => Effect.Effect<unknown, unknown, Caller>,
) => {
  let count = 0
  return withEngine(
    runbook,
    { ok },
    Effect.gen(function* () {
      const rb = yield* commandsFor(yield* open)
      yield* rb.trust
      yield* before(rb)
      count = 0
      yield* steps(rb)
      // Read here: closing the session does more of the counted work.
      return count
    }).pipe(
      Effect.provideService(SessionWork, {
        ...SessionWork.defaultValue(),
        [counted]: () => {
          count++
        },
      }),
    ),
  )
}

const resetAndViews = (block: string) => (rb: SessionCommands) =>
  Effect.gen(function* () {
    yield* rb.reset(block)
    for (let i = 0; i < 3; i++) yield* rb.view
  })

const expectNoMoreAtTheLargerSize = (small: number, large: number) => {
  expect(small).toBeGreaterThan(0)
  expect(large).toBeLessThan(1.5 * small)
}

describe("Engine", () => {
  it("blocks every block of an untrusted session and refuses to run one", async () => {
    let calls = 0
    const counted: Script = () => Stream.fromEffectDrain(Effect.sync(() => calls++))
    await withEngine(
      '<Run id="a" command="count" />',
      { count: counted },
      Effect.gen(function* () {
        const session = yield* open
        const rb = yield* commandsFor(session)
        expect(session.trust.trusted).toBe(false)
        expect(statusOf(summaryIn(session, "a"))).toEqual({ _tag: "Blocked", by: [untrusted] })
        expect(session.blocks[0]?.actions).toEqual([])
        expect(yield* rb.run("a")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [untrusted] },
        })
      }),
    )
    expect(calls).toBe(0)
  })

  it("submits no form of an untrusted session, and gives its values to no reader, until it is trusted", async () => {
    await withEngine(
      withFields('<Form id="config">', ["- name: region", "  type: string", "  default: us"]),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const held = { _tag: "Blocked", by: [untrusted] } as const
        expect(yield* rb.status("config")).toEqual(held)
        expect((yield* rb.form("config")).actions).not.toContain("run")
        expect(yield* rb.run("config")).toEqual({ _tag: "Refused", reason: held })
        expect((yield* rb.outputs)["config"]).toBeUndefined()

        yield* rb.trust
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect((yield* rb.outputs)["config"]).toEqual({
          region: { _tag: "Shown", value: "us" },
        })
      }),
    )
  })

  it("trusts a session only for the hash the person was shown, once", async () => {
    const stale = Schema.decodeSync(ContentHash)(`sha256:${"0".repeat(64)}`)
    await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const rb = yield* commandsFor(session)
        const recording = yield* rb.record

        expect(yield* engine.trustSession({ session: session.session, hash: stale })).toEqual({
          _tag: "HashChanged",
          current: session.trust.hash,
        })
        expect((yield* rb.view).trust.trusted).toBe(false)
        expect(yield* rb.trust).toEqual({ _tag: "Trusted" })
        expect(yield* rb.trust).toEqual({ _tag: "Trusted" })
        expect(yield* rb.status("a")).toEqual({ _tag: "Idle" })

        yield* rb.close
        const changes = (yield* Fiber.join(recording)).flatMap(({ event }) =>
          event._tag === "TrustChanged" ? [event] : [],
        )
        expect(changes).toEqual([
          { _tag: "TrustChanged", trust: { trusted: true, hash: session.trust.hash } },
        ])
      }),
    )
  })

  it("holds no approval for a person to answer that no agent asked for", async () => {
    const approval = Schema.decodeSync(ApprovalId)("a1")
    const answer = (session: SessionId) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        return yield* Effect.flip(engine.resolveApproval({ session, approval, approve: true }))
      })
    await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const { session } = yield* open
        expect(yield* answer(session)).toMatchObject({ _tag: "UnknownApproval", approval: "a1" })
        expect(
          yield* answer(Schema.decodeSync(SessionId)("00000000-0000-7000-8000-0000000000ff")),
        ).toMatchObject({
          _tag: "UnknownSession",
          session: "00000000-0000-7000-8000-0000000000ff",
        })
      }),
    )
  })

  // Counts the statuses decided, not time: a busy CI runner can slow one side of a timed ratio past its bound.
  it("decides a ladder's statuses in work that grows with its length, not exponentially", async () => {
    expect((await openAndAsk(20)) / (await openAndAsk(8))).toBeLessThan(3)
  })

  it("decides each update's statuses, and the session's, once for all its blocks", async () => {
    // Same blocks: memoized per update the ratio is about 1, a pass per block about 3.5, so the bound stays below 3.5; short so no memo still ends.
    let four = 0
    for (let i = 0; i < 4; i++) four += await openAndAsk(5, 5)
    expect((await openAndAsk(20, 5)) / four).toBeLessThan(2)
  })

  it("decides a status no more than twice in a step on a page whose forms read upwards", async () => {
    const forms = 8
    const decided = await tallied(
      "decided",
      Array.from({ length: forms }, (_, k) =>
        withFields(`<Form id="f${k}">`, [
          "- name: region",
          "  type: string",
          `  default: ${k === 0 ? "us" : `"{{ .outputs.f${k - 1}.region }}"`}`,
        ]),
      ).join("\n\n"),
      (rb) =>
        Effect.forEach(
          Array.from({ length: forms }, (_, k) => `f${k}`),
          (id) => rb.run(id),
        ),
      (rb) => rb.set("f0", { region: "eu" }),
    )
    expect(decided).toBeGreaterThan(0)
    expect(decided).toBeLessThanOrEqual(2 * forms)
  })

  it("works out what holds a block once for all the blocks it reads, not once for each", async () => {
    const reading = (read: number) =>
      tallied(
        "evaluated",
        [
          ...Array.from(
            { length: 40 },
            (_, k) => `<Run id="e${k}" command="emit" outputs={["x"]} />`,
          ),
          `<Run id="r" command="ok" env={{ ${Array.from(
            { length: read },
            (_, k) => `V${k}: "{{ .outputs.e${k}.x }}"`,
          ).join(", ")} }} />`,
        ].join("\n\n"),
        () => Effect.void,
        resetAndViews("e0"),
      )
    expectNoMoreAtTheLargerSize(await reading(5), await reading(40))
  })

  it("works out a form's outputs once for a run that reads many of them, not once for each", async () => {
    const reading = (read: number) =>
      tallied(
        "derived",
        [
          withFields(
            '<Form id="c">',
            Array.from({ length: 40 }, (_, k) => [
              `- name: f${k}`,
              "  type: string",
              "  default: a",
            ]).flat(),
          ),
          `<Run id="r" command="ok" env={{ ${Array.from(
            { length: read },
            (_, k) => `V${k}: "{{ .outputs.c.f${k} }}"`,
          ).join(", ")} }} />`,
        ].join("\n\n"),
        (rb) => rb.run("c"),
        (rb) =>
          Effect.gen(function* () {
            expect((yield* rb.run("r"))._tag).toBe("Started")
            yield* rb.wait("r")
          }),
      )
    expectNoMoreAtTheLargerSize(await reading(5), await reading(40))
  })

  it("unblocks a task's dependents when it is done and blocks them again when it is reset", async () => {
    const runbook = [
      '<Run id="a" command="ok" outputs={["region"]} />',
      '<Run id="b" command="ok" dependsOn={["a"]} />',
      '<Run id="c" command="echo {{ .outputs.a.region }}" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        const blocked = { _tag: "Blocked", by: [waitingFor("a")] } as const
        yield* rb.trust
        expect(yield* rb.run("b")).toEqual({ _tag: "Refused", reason: blocked })

        yield* rb.run("a")
        yield* rb.wait("a")
        expect([yield* rb.status("b"), yield* rb.status("c")]).toEqual([
          { _tag: "Idle" },
          { _tag: "Idle" },
        ])
        yield* rb.reset("a")
        expect([yield* rb.status("b"), yield* rb.status("c")]).toEqual([blocked, blocked])

        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(statusesOf(events, "b")).toEqual([
          { _tag: "Blocked", by: [untrusted, waitingFor("a")] },
          blocked,
          { _tag: "Idle" },
          blocked,
        ])
        expect(statusesOf(events, "a")).toEqual([
          { _tag: "Blocked", by: [untrusted] },
          { _tag: "Idle" },
          { _tag: "Running" },
          { _tag: "Done", outcome: "success" },
          { _tag: "Idle" },
        ])
      }),
    )
  })

  it("publishes outputs only when a run ends well, and hides sensitive ones", async () => {
    const gate = makeGate()
    const emits = gated(gate, [
      { _tag: "Output", key: "secret_token", value: "s3cr3t-value" },
      { _tag: "Output", key: "region", value: "us-east-1" },
    ])
    const shown = {
      region: { _tag: "Shown", value: "us-east-1" },
      secret_token: { _tag: "Hidden" },
    } as const
    await withEngine(
      '<Run id="a" command="emit" outputs={["region", "secret_token"]} />',
      { emit: emits },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("a")
        yield* Deferred.await(gate.taken)
        expect(yield* rb.outputs).toEqual({})
        expect((yield* rb.task("a")).outputs).toEqual({})

        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("a")
        const outputs = yield* rb.outputs
        const view = yield* rb.task("a")
        expect(outputs).toEqual({ a: shown })
        expect(view.outputs).toEqual(shown)
        expect(Object.keys(view.outputs ?? {})).toEqual(["secret_token", "region"])

        yield* rb.close
        const events = yield* Fiber.join(recording)
        const published = events.flatMap(({ event }) =>
          event._tag === "OutputsPublished" ? [event.outputs] : [],
        )
        expect(published).toEqual([shown])
        expect(JSON.stringify([events, outputs, view])).not.toContain("s3cr3t-value")
      }),
    )
  })

  it("withdraws outputs when a done block runs again and fails, and when it is reset", async () => {
    let attempt = 0
    const flaky: Script = () =>
      Stream.suspend(() =>
        ++attempt === 2
          ? Stream.fail(new TaskFailed({ message: "exit 1", exitCode: 1 }))
          : Stream.make({ _tag: "Output", key: "region", value: "us-east-1" } as const),
      )
    await withEngine(
      '<Run id="a" command="flaky" outputs={["region"]} />',
      { flaky },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("a")
        yield* rb.wait("a")
        expect(yield* rb.outputs).toEqual({ a: { region: { _tag: "Shown", value: "us-east-1" } } })

        yield* rb.run("a")
        expect(failedWith(statusOf((yield* rb.wait("a")).block))).toBe("TaskFailed")
        expect(yield* rb.outputs).toEqual({})

        yield* rb.run("a")
        yield* rb.wait("a")
        yield* rb.reset("a")
        expect(yield* rb.outputs).toEqual({})

        yield* rb.close
        const outputEvents = tagsOf(yield* Fiber.join(recording)).filter(
          (tag) => tag === "OutputsPublished" || tag === "OutputsWithdrawn",
        )
        expect(outputEvents).toEqual([
          "OutputsPublished",
          "OutputsWithdrawn",
          "OutputsPublished",
          "OutputsWithdrawn",
        ])
      }),
    )
  })

  describe("a cancelled run", () => {
    const READERS = [
      '<Run id="a" command="writes" outputs={["region"]} />',
      '<Run id="b" command="ok" dependsOn={["a"]} />',
      '<Run id="c" command="reads {{ .outputs.a.region }}" />',
      '<Run id="d" command="ok" envFrom={["a"]} />',
      '<Run id="e" command="reads {{ .outputs.a.region }}" dependsOn={["a"]} />',
    ].join("\n\n")
    const readersWaiting = { _tag: "Blocked", by: [waitingFor("a")] } as const
    const envWaiting = {
      _tag: "Blocked",
      by: [{ ...waitingFor("a"), capability: "env" }],
    } as const
    const US_EAST = { a: { region: { _tag: "Shown", value: "us-east-1" } } } as const

    const inTurn = (...scripts: ReadonlyArray<Script>): Script => {
      let runs = 0
      return (input) =>
        Stream.suspend(() => {
          const script = scripts[runs++]
          if (script === undefined) throw new Error(`The test gave no script for run ${runs}.`)
          return script(input)
        })
    }

    const reader = () => {
      const read: Array<string | undefined> = []
      const script: Script = (input) =>
        Stream.fromEffectDrain(
          Effect.sync(() => {
            const region = input.outputs.get(blockId("a"))?.get("region")
            read.push(region === undefined ? undefined : Redacted.value(region))
          }),
        )
      return { script, read }
    }

    const tagged = (statuses: ReadonlyArray<BlockStatus>) =>
      statuses.map((status) => failedWith(status) ?? status._tag)

    const publishedOf = (events: ReadonlyArray<EventEnvelope>) =>
      events.flatMap(({ event }) =>
        (event._tag === "OutputsPublished" || event._tag === "OutputsWithdrawn") &&
        event.block === blockId("a")
          ? [event._tag === "OutputsPublished" ? event.outputs : "withdrawn"]
          : [],
      )

    it("of a done block is Cancelled, and keeps that run's outputs: a block that reads them runs with them and gives none of them as its own, and one that names it in dependsOn or envFrom waits", async () => {
      const again = makeGate()
      const reads = reader()
      const writes = inTurn(
        () =>
          Stream.make(
            { _tag: "Log", stream: "stdout", line: "done" },
            { _tag: "Output", key: "region", value: "us-east-1" },
          ),
        gated(again, [
          { _tag: "Log", stream: "stdout", line: "cancelled" },
          { _tag: "Output", key: "region", value: "eu-west-1" },
        ]),
      )
      await withEngine(
        READERS,
        { writes, ok, "reads {{ .outputs.a.region }}": reads.script },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          const recording = yield* rb.record
          yield* rb.trust
          yield* rb.run("a")
          yield* rb.wait("a")

          const second = yield* rb.run("a")
          yield* Deferred.await(again.taken)
          expect(yield* rb.outputs).toEqual({})
          expect([yield* rb.status("b"), yield* rb.status("c"), yield* rb.status("d")]).toEqual([
            readersWaiting,
            readersWaiting,
            envWaiting,
          ])

          expect(yield* rb.cancel("a")).toBe("cancelled")
          const view = yield* rb.task("a")
          expect(failedWith(view.status)).toBe("TaskCancelled")
          expect(view.log?.run).toBe(second._tag === "Started" ? second.run : undefined)
          expect(view.log?.lines.map(({ text }) => text)).toEqual(["cancelled"])
          expect(view.outputs).toEqual(US_EAST.a)
          expect(view.keptOutputs).toBe(true)
          expect(yield* rb.outputs).toEqual(US_EAST)
          expect([
            yield* rb.status("b"),
            yield* rb.status("c"),
            yield* rb.status("d"),
            yield* rb.status("e"),
          ]).toEqual([readersWaiting, { _tag: "Idle" }, envWaiting, readersWaiting])
          yield* rb.run("c")
          yield* rb.wait("c")
          expect((yield* rb.task("c")).outputs).toEqual({})
          expect(reads.read).toEqual(["us-east-1"])

          yield* rb.close
          const events = yield* Fiber.join(recording)
          expect(tagged(statusesOf(events, "a")).slice(-4)).toEqual([
            "Running",
            "Done",
            "Running",
            "TaskCancelled",
          ])
          expect(statusesOf(events, "b").slice(-2)).toEqual([{ _tag: "Idle" }, readersWaiting])
          expect(statusesOf(events, "c").slice(-4)).toEqual([
            readersWaiting,
            { _tag: "Idle" },
            { _tag: "Running" },
            { _tag: "Done", outcome: "success" },
          ])
          expect(statusesOf(events, "d").slice(-2)).toEqual([{ _tag: "Idle" }, envWaiting])
          expect(publishedOf(events)).toEqual([US_EAST.a, "withdrawn", US_EAST.a])
        }),
      )
    })

    it("of a block that was not done is Cancelled, publishes nothing, and its readers wait for a run", async () => {
      const first = makeGate()
      const afterFailure = makeGate()
      const writes = inTurn(
        gated(first, [{ _tag: "Output", key: "region", value: "us-east-1" }]),
        () => Stream.fail(new TaskFailed({ message: "exit 1", exitCode: 1 })),
        gated(afterFailure, [{ _tag: "Output", key: "region", value: "us-east-1" }]),
      )
      await withEngine(
        READERS,
        { writes, ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          yield* rb.run("a")
          yield* Deferred.await(first.taken)
          yield* rb.cancel("a")
          expect(failedWith(yield* rb.status("a"))).toBe("TaskCancelled")
          expect(yield* rb.outputs).toEqual({})
          expect(yield* rb.block("a")).not.toHaveProperty("keptOutputs")
          expect([yield* rb.status("b"), yield* rb.status("c")]).toEqual([
            readersWaiting,
            readersWaiting,
          ])

          yield* rb.run("a")
          expect(failedWith(statusOf((yield* rb.wait("a")).block))).toBe("TaskFailed")
          yield* rb.run("a")
          yield* Deferred.await(afterFailure.taken)
          yield* rb.cancel("a")
          expect(failedWith(yield* rb.status("a"))).toBe("TaskCancelled")
          expect(yield* rb.outputs).toEqual({})
          expect([yield* rb.status("b"), yield* rb.status("c")]).toEqual([
            readersWaiting,
            readersWaiting,
          ])
        }),
      )
    })

    it("keeps the done run's outputs through another cancelled run, and a run that fails withdraws them", async () => {
      const second = makeGate()
      const third = makeGate()
      const writes = inTurn(
        () => Stream.make({ _tag: "Output", key: "region", value: "us-east-1" } as const),
        gated(second),
        gated(third),
        () => Stream.fail(new TaskFailed({ message: "exit 1", exitCode: 1 })),
      )
      await withEngine(
        READERS,
        { writes, ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          const recording = yield* rb.record
          yield* rb.trust
          yield* rb.run("a")
          yield* rb.wait("a")
          yield* rb.run("a")
          yield* Deferred.await(second.taken)
          yield* rb.cancel("a")

          yield* rb.run("a")
          yield* Deferred.await(third.taken)
          expect(yield* rb.outputs).toEqual({})
          expect(yield* rb.status("c")).toEqual(readersWaiting)
          yield* rb.cancel("a")
          expect(failedWith(yield* rb.status("a"))).toBe("TaskCancelled")
          expect(yield* rb.outputs).toEqual(US_EAST)
          expect((yield* rb.task("a")).keptOutputs).toBe(true)
          expect(yield* rb.status("c")).toEqual({ _tag: "Idle" })

          yield* rb.run("a")
          const failed = asTask((yield* rb.wait("a")).block)
          expect(failedWith(failed.status)).toBe("TaskFailed")
          expect(failed).not.toHaveProperty("keptOutputs")
          expect(yield* rb.outputs).toEqual({})
          expect(yield* rb.status("c")).toEqual(readersWaiting)

          yield* rb.close
          expect(publishedOf(yield* Fiber.join(recording))).toEqual([
            US_EAST.a,
            "withdrawn",
            US_EAST.a,
            "withdrawn",
            US_EAST.a,
            "withdrawn",
          ])
        }),
      )
    })

    it("of a done block that declares no outputs has its view say nothing of outputs kept", async () => {
      const again = makeGate()
      await withEngine(
        '<Run id="quiet" command="quiet" />',
        { quiet: inTurn(ok, gated(again)) },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          yield* rb.run("quiet")
          yield* rb.wait("quiet")
          yield* rb.run("quiet")
          yield* Deferred.await(again.taken)
          yield* rb.cancel("quiet")
          const view = yield* rb.task("quiet")
          expect(failedWith(view.status)).toBe("TaskCancelled")
          expect(view.outputs).toEqual({})
          expect(view).not.toHaveProperty("keptOutputs")
        }),
      )
    })

    it("that the session's close stopped is Cancelled in the resumed session, which keeps the done run's outputs", async () => {
      const database = memorySessionDatabase()
      const again = makeGate()
      const writes = inTurn(
        () => Stream.make({ _tag: "Output", key: "region", value: "us-east-1" } as const),
        gated(again),
      )
      await withEngine(
        READERS,
        { writes, ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          yield* rb.run("a")
          yield* rb.wait("a")
          yield* rb.run("a")
          yield* Deferred.await(again.taken)
          yield* rb.close
        }),
        "person",
        database,
      )
      const resumed = await withEngine(
        READERS,
        { writes, ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          const a = yield* rb.task("a")
          return {
            a: [failedWith(a.status), a.keptOutputs],
            b: yield* rb.status("b"),
            c: yield* rb.status("c"),
            outputs: yield* rb.outputs,
          }
        }),
        "person",
        database,
      )
      expect(resumed).toEqual({
        a: ["TaskCancelled", true],
        b: readersWaiting,
        c: { _tag: "Idle" },
        outputs: US_EAST,
      })
    })

    it("that a reset stopped keeps nothing, and a reset after a cancel withdraws what it kept", async () => {
      const second = makeGate()
      const third = makeGate()
      const writes = inTurn(
        () => Stream.make({ _tag: "Output", key: "region", value: "us-east-1" } as const),
        gated(second),
        () => Stream.make({ _tag: "Output", key: "region", value: "us-east-1" } as const),
        gated(third),
      )
      await withEngine(
        READERS,
        { writes, ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          const recording = yield* rb.record
          yield* rb.trust
          const sequenceNow = Effect.gen(function* () {
            const { sequence } = yield* rb.block("a")
            if (sequence === undefined) throw new Error("The session has logged no event.")
            return sequence
          })
          const resetWhen = Effect.fnUntraced(function* (
            ready: Effect.Effect<unknown, never, Caller>,
          ) {
            yield* rb.run("a")
            yield* rb.wait("a")
            yield* rb.run("a")
            yield* ready
            const from = yield* sequenceNow
            yield* rb.reset("a")
            expect([
              yield* rb.status("a"),
              yield* rb.status("b"),
              yield* rb.status("c"),
              yield* rb.status("d"),
            ]).toEqual([{ _tag: "Idle" }, readersWaiting, readersWaiting, envWaiting])
            expect(yield* rb.outputs).toEqual({})
            return [from, yield* sequenceNow] as const
          })
          const midRun = yield* resetWhen(Deferred.await(second.taken))
          const afterCancel = yield* resetWhen(
            Effect.andThen(Deferred.await(third.taken), Effect.orDie(rb.cancel("a"))),
          )
          yield* rb.close
          const events = yield* Fiber.join(recording)
          const between = ([from, to]: readonly [number, number]) =>
            events
              .filter(({ sequence }) => sequence > from && sequence <= to)
              .map(({ event }) =>
                event._tag === "BlockStatusChanged"
                  ? `${event.block} ${failedWith(event.status) ?? event.status._tag}`
                  : `${event._tag} ${"block" in event ? event.block : ""}`,
              )
          expect(between(midRun)).toEqual(["a Idle"])
          expect(between(afterCancel)).toEqual(["OutputsWithdrawn a", "a Idle", "c Blocked"])
        }),
      )
    })
  })

  it("cancels a run by interrupting it", async () => {
    const hang = hanging()
    await withEngine(
      '<Run id="a" command="hang" />',
      { hang: hang.script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect((yield* rb.run("a"))._tag).toBe("Started")
        yield* hang.started
        expect(yield* rb.cancel("a")).toBe("cancelled")
        expect(hang.state.interrupted).toBe(true)
        expect(failedWith(yield* rb.status("a"))).toBe("TaskCancelled")
        expect(yield* rb.cancel("a")).toBe("notRunning")
      }),
    )
  })

  it("cancels one of two runs going at once, and the other goes on to its end", async () => {
    const hang = hanging()
    const gate = makeGate()
    await withEngine(
      '<Run id="a" command="hang" />\n\n<Run id="b" command="wait" />',
      { hang: hang.script, wait: gated(gate) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect((yield* rb.run("a"))._tag).toBe("Started")
        expect((yield* rb.run("b"))._tag).toBe("Started")
        yield* hang.started
        yield* Deferred.await(gate.taken)
        expect(yield* rb.cancel("a")).toBe("cancelled")
        expect(hang.state.interrupted).toBe(true)
        expect(failedWith(yield* rb.status("a"))).toBe("TaskCancelled")
        expect((yield* rb.status("b"))?._tag).toBe("Running")
        yield* Deferred.succeed(gate.open, undefined)
        const settled = yield* rb.wait("b")
        expect(statusOf(settled.block)).toEqual({ _tag: "Done", outcome: "success" })
        expect(failedWith(yield* rb.status("a"))).toBe("TaskCancelled")
      }),
    )
  })

  it("cancels a run it has only just started", async () => {
    await withEngine(
      '<Run id="a" command="hang" />',
      { hang: hanging().script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        expect(yield* rb.cancel("a")).toBe("cancelled")
        const settled = yield* rb.wait("a", 1000)
        expect(settled.timedOut).toBe(false)
        expect(failedWith(statusOf(settled.block))).toBe("TaskCancelled")
      }),
    )
  })

  it("interrupts a session's runs when it closes, ends its event stream and forgets it", async () => {
    const hang = hanging()
    await withEngine(
      '<Run id="a" command="hang" />',
      { hang: hang.script },
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("a")
        yield* hang.started
        yield* rb.close

        const events = yield* Fiber.join(recording)
        expect(hang.state.interrupted).toBe(true)
        expect(events.at(-1)?.event).toEqual({ _tag: "SessionClosed" })
        expect(failedWith(statusesOf(events, "a").at(-1))).toBe("TaskCancelled")
        expect((yield* Effect.flip(rb.view))._tag).toBe("UnknownSession")
        expect(yield* engine.listSessions).toEqual([])
      }),
    )
  })

  it("finishes a close cancelled halfway: its event stream ends, and it is forgotten", async () => {
    const stopping = makeHold()
    await withEngine(
      '<Run id="a" command="slow" />',
      { slow: slowToStop(stopping) },
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("a")
        const closing = yield* Effect.forkChild(rb.close)
        yield* Deferred.await(stopping.reached)
        const cancelling = yield* Effect.forkChild(Fiber.interrupt(closing), {
          startImmediately: true,
        })
        yield* Deferred.succeed(stopping.release, undefined)
        yield* Fiber.join(cancelling)

        const events = yield* Fiber.join(recording).pipe(Effect.timeout("1 second"))
        expect(events.at(-1)?.event).toEqual({ _tag: "SessionClosed" })
        expect((yield* Effect.flip(rb.close))._tag).toBe("UnknownSession")
        expect(yield* engine.listSessions).toEqual([])
      }),
    )
  })

  it("takes a command that changes values, and a read, while a stop waits for its run to end", async () => {
    const stopping = makeHold()
    await withEngine(
      `${CONFIG}\n\n<Run id="a" command="slow" />`,
      { slow: slowToStop(stopping) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        const cancelling = yield* Effect.forkChild(rb.cancel("a"))
        yield* Deferred.await(stopping.reached)
        expect(Option.isSome(yield* inTime(rb.set("config", { count: 4 })))).toBe(true)
        expect(fieldsOf(yield* rb.block("config"))?.find((f) => f.name === "count")?.value).toEqual(
          {
            _tag: "Shown",
            value: 4,
          },
        )
        expect((yield* rb.view).blocks.length).toBe(2)
        expect(yield* answersNow(cancelling)).toEqual([undefined])
        yield* Deferred.succeed(stopping.release, undefined)
        expect(yield* Fiber.join(cancelling)).toBe("cancelled")
      }).pipe(Effect.ensuring(Deferred.succeed(stopping.release, undefined))),
    )
  })

  it("never stops a run asked for after a cancel, though another block's script is still ending", async () => {
    const stopping = makeHold()
    await withEngine(
      '<Run id="a" command="slow" />\n\n<Run id="b" command="hang" />',
      { slow: slowToStop(stopping), hang: hanging().script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        yield* Effect.forkChild(rb.cancel("a"))
        yield* Deferred.await(stopping.reached)
        const cancelling = yield* Effect.forkChild(rb.cancel("b"))
        yield* settle
        const running = yield* Effect.forkChild(rb.run("b"))
        yield* settle
        yield* Deferred.succeed(stopping.release, undefined)
        expect(yield* Fiber.join(cancelling)).toBe("notRunning")
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        expect((yield* rb.status("b"))?._tag).toBe("Running")
      }).pipe(Effect.ensuring(Deferred.succeed(stopping.release, undefined))),
    )
  })

  describe("a stop whose script takes its time to end", () => {
    const PAGE = `${CONFIG}\n\n<Run id="a" command="a" />\n\n<Run id="b" command="b" />`
    const ANSWERS = { cancel: "cancelled", reset: "reset" } as const
    type Stop = keyof typeof ANSWERS
    const STOPS = ["cancel", "reset"] as const
    const PAIRS = STOPS.flatMap((first) => STOPS.map((second) => [first, second] as const))
    const ASKERS = ["person", "agent"] as const
    const as =
      (origin: Origin) =>
      <A, E, R>(command: Effect.Effect<A, E, R>) =>
        Effect.provideService(command, Caller, { origin })

    interface Ending {
      readonly session: SessionView["session"]
      readonly rb: SessionCommands
      readonly write: (text: string) => Effect.Effect<void>
      readonly a: ReturnType<typeof slowToEnd>
      readonly b: ReturnType<typeof slowToEnd>
      readonly stopping: Fiber.Fiber<unknown, unknown>
    }

    const whileEnding = (
      stop: Stop,
      steps: (
        at: Ending,
      ) => Effect.Effect<unknown, unknown, Engine | RunbookReloads | Caller | SettingsStore>,
      {
        by = "person",
        also = [],
        page = PAGE,
        settings = AGENTS_UNCONFIRMED,
      }: {
        readonly by?: Origin
        readonly also?: ReadonlyArray<string>
        readonly page?: string
        readonly settings?: SettingsChange
      } = {},
    ) => {
      const a = slowToEnd()
      const b = slowToEnd()
      const files = testFileSystem({ [RUNBOOK]: page })
      return withEngine(
        page,
        { a: a.script, b: b.script },
        Effect.gen(function* () {
          const view = yield* open
          const rb = yield* commandsFor(view)
          yield* rb.trust
          for (const block of ["a", ...also]) yield* as(by)(rb.run(block))
          const stopping = yield* Effect.forkChild(as(by)(rb[stop]("a")))
          yield* a.told
          const write = (text: string) => Effect.orDie(files.writeFile(RUNBOOK, text))
          yield* steps({ session: view.session, rb, write, a, b, stopping })
        }).pipe(Effect.ensuring(Effect.andThen(a.end, b.end))),
        "person",
        memorySessionDatabase(),
        settings,
        testCredentialProviders({}, []),
        Layer.succeed(FileSystem, files),
      )
    }

    const eventsOf = (session: SessionView["session"]) =>
      Effect.flatMap(Engine, (engine) =>
        Effect.map(
          engine.readEvents({ session, limit: LIMITS.maxEventPage }),
          ({ events }) => events,
        ),
      )

    const statusesSinceRunning = (session: SessionView["session"]) =>
      Effect.map(eventsOf(session), (events) => {
        const seen = statusesOf(events, "a").map((status) => failedWith(status) ?? status._tag)
        return seen.slice(seen.lastIndexOf("Running") + 1)
      })

    it("tells another block's script to stop while the first is still ending", async () => {
      await whileEnding(
        "cancel",
        ({ rb, a, b, stopping }) =>
          Effect.gen(function* () {
            const second = yield* Effect.forkChild(rb.cancel("b"))
            expect(Option.isSome(yield* inTime(b.told))).toBe(true)
            expect(yield* answersNow(stopping, second)).toEqual([undefined, undefined])
            yield* b.end
            expect(yield* Fiber.join(second)).toBe("cancelled")
            expect(yield* answersNow(stopping)).toEqual([undefined])
            yield* a.end
            expect(yield* Fiber.join(stopping)).toBe("cancelled")
          }),
        { also: ["b"] },
      )
    })

    it.each<[string, (at: Ending) => Effect.Effect<unknown, unknown, Engine | Caller>, unknown]>([
      [
        "starts another block's run",
        ({ rb, b }) => Effect.map(Effect.andThen(rb.run("b"), settle), () => b.runs.started),
        1,
      ],
      [
        "says that a block it is asked to stop isn't running",
        ({ rb }) => rb.cancel("b"),
        "notRunning",
      ],
      [
        "marks another block done",
        ({ session, rb }) =>
          Effect.gen(function* () {
            yield* (yield* Engine).markDone({ session, block: blockId("b"), done: true })
            return summaryIn(yield* rb.view, "b").markedDone
          }),
        true,
      ],
      [
        "renames the session",
        ({ session }) =>
          Effect.flatMap(Engine, (engine) => engine.renameSession({ session, name: "prod" })),
        { _tag: "Renamed", name: "prod" },
      ],
    ])("%s before the script has ended", async (_does, ask, expected) => {
      await whileEnding("cancel", (at) =>
        Effect.gen(function* () {
          expect(yield* inTime(ask(at))).toEqual(Option.some(expected))
          expect(yield* answersNow(at.stopping)).toEqual([undefined])
          yield* at.a.end
          expect(yield* Fiber.join(at.stopping)).toBe("cancelled")
        }),
      )
    })

    it("turns down what is entered into the block's own form before the script has ended, as while it runs", async () => {
      await whileEnding(
        "cancel",
        ({ rb, a, stopping }) =>
          Effect.gen(function* () {
            const rejected = Effect.map(rb.set("a", { region: "eu-west-1" }), (set) => set.rejected)
            expect(yield* inTime(rejected)).toEqual(
              Option.some({
                region: "Not entered, because a is running. Try again when the run ends.",
              }),
            )
            expect(yield* answersNow(stopping)).toEqual([undefined])
            yield* a.end
            yield* Fiber.join(stopping)
            expect((yield* rejected).region).toBeUndefined()
          }),
        {
          page: withFields(
            '<Ask id="a" command="a">',
            ["- name: region", "  type: string", "  default: us-east-1"],
            "</Ask>",
          ),
        },
      )
    })

    it("puts off a reload, naming the block, and takes it once the script has ended", async () => {
      await whileEnding("cancel", ({ session, rb, write, a, stopping }) =>
        Effect.gen(function* () {
          const reloads = yield* RunbookReloads
          const has = (view: SessionView) => view.blocks.some(({ block }) => block === blockId("c"))
          yield* write(`${PAGE}\n\n<Run id="c" command="b" />`)
          expect(yield* inTime(reloads.reload(session, "read", "watcher"))).toEqual(
            Option.some({ _tag: "Running", blocks: [blockId("a")] }),
          )
          expect(yield* answersNow(stopping)).toEqual([undefined])
          expect(has(yield* rb.view)).toBe(false)
          yield* a.end
          expect(yield* Fiber.join(stopping)).toBe("cancelled")
          expect(has(yield* eventually(rb.view, has))).toBe(true)
        }),
      )
    })

    it.each(ASKERS.flatMap((by) => STOPS.map((stop) => [by, stop] as const)))(
      "answers the %s who started the run only once the script has ended, after a %s",
      async (by, stop) => {
        await whileEnding(
          stop,
          ({ a, stopping }) =>
            Effect.gen(function* () {
              expect(yield* answersNow(stopping)).toEqual([undefined])
              expect(a.runs.going).toBe(1)
              yield* a.end
              expect(yield* Fiber.join(stopping)).toBe(ANSWERS[stop])
              expect(a.runs.going).toBe(0)
            }),
          { by },
        )
      },
    )

    it.each(PAIRS)(
      "answers a %s and a %s sent together once the script has ended, and a reset leaves the block Idle with no failure between",
      async (first, second) => {
        await whileEnding(first, ({ session, rb, a, stopping }) =>
          Effect.gen(function* () {
            const also = yield* Effect.forkChild(rb[second]("a"))
            expect(yield* answersNow(stopping, also)).toEqual([undefined, undefined])
            yield* a.end
            expect({
              answers: [yield* Fiber.join(stopping), yield* Fiber.join(also)],
              statuses: yield* statusesSinceRunning(session),
            }).toEqual({
              answers: [ANSWERS[first], ANSWERS[second]],
              statuses: first === "reset" || second === "reset" ? ["Idle"] : ["TaskCancelled"],
            })
          }),
        )
      },
    )

    it.each(ASKERS.flatMap((by) => STOPS.map((stop) => [by, stop] as const)))(
      "starts a run the %s asks for after a %s once, and only after the last script has ended",
      async (by, stop) => {
        await whileEnding(
          stop,
          ({ rb, a, stopping }) =>
            Effect.gen(function* () {
              const running = yield* Effect.forkChild(as(by)(rb.run("a")))
              expect(yield* answersNow(stopping, running)).toEqual([undefined, undefined])
              expect(a.runs).toEqual({ started: 1, going: 1, most: 1 })
              yield* a.end
              expect(yield* Fiber.join(stopping)).toBe(ANSWERS[stop])
              expect((yield* Fiber.join(running))._tag).toBe("Started")
              yield* settle
              expect(a.runs).toEqual({ started: 2, going: 1, most: 1 })
            }),
          { by },
        )
      },
    )

    it.each(PAIRS)(
      "refuses a run asked for between a %s and a %s, and starts nothing",
      async (first, second) => {
        await whileEnding(first, ({ rb, a, stopping }) =>
          Effect.gen(function* () {
            const running = yield* Effect.forkChild(rb.run("a"))
            yield* settle
            const last = yield* Effect.forkChild(rb[second]("a"))
            yield* settle
            yield* a.end
            expect(yield* Fiber.join(running)).toEqual({
              _tag: "Refused",
              reason: { _tag: "Stopped", action: second },
            })
            expect([yield* Fiber.join(stopping), yield* Fiber.join(last)]).toEqual([
              ANSWERS[first],
              ANSWERS[second],
            ])
            yield* settle
            expect(a.runs).toEqual({ started: 1, going: 0, most: 1 })
          }),
        )
      },
    )

    it("asks nobody about an agent's cancel of a run the person is already stopping, and answers it once the script has ended", async () => {
      await whileEnding(
        "cancel",
        ({ session, rb, a, stopping }) =>
          Effect.gen(function* () {
            const agents = yield* Effect.forkChild(asAgent(rb.cancel("a")))
            expect(yield* answersNow(stopping, agents)).toEqual([undefined, undefined])
            yield* a.end
            expect(yield* Fiber.join(agents)).toBe("cancelled")
            expect(tagsOf(yield* eventsOf(session))).not.toContain("ApprovalRequested")
          }),
        { settings: { agentAccess: true } },
      )
    })

    it("starts a run an agent asks for after its cancel of a run the person is already stopping, once the person approves it", async () => {
      await whileEnding(
        "cancel",
        ({ session, rb, a, stopping }) =>
          Effect.gen(function* () {
            const cancelling = yield* Effect.forkChild(asAgent(rb.cancel("a")))
            yield* settle
            const running = yield* Effect.forkChild(asAgent(rb.run("a")))
            expect(yield* answersNow(stopping, cancelling, running)).toEqual([
              undefined,
              undefined,
              undefined,
            ])
            yield* a.end
            expect(yield* Fiber.join(cancelling)).toBe("cancelled")
            const asked = yield* Fiber.join(running)
            if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
            const engine = yield* Engine
            yield* engine.resolveApproval({ session, approval: asked.approval, approve: true })
            yield* settle
            expect(a.runs).toEqual({ started: 2, going: 1, most: 1 })
          }),
        { settings: { agentAccess: true } },
      )
    })

    it("asks about an agent's reset of a run the person is already stopping once the script has ended", async () => {
      await whileEnding(
        "cancel",
        ({ rb, a, stopping }) =>
          Effect.gen(function* () {
            const agents = yield* Effect.forkChild(asAgent(rb.reset("a")))
            expect(yield* answersNow(stopping, agents)).toEqual([undefined, undefined])
            yield* a.end
            expect(yield* Fiber.join(agents)).toMatchObject({ _tag: "AwaitingApproval" })
            expect(failedWith(yield* rb.status("a"))).toBe("TaskCancelled")
            expect(asTask(yield* rb.block("a")).approval?.action).toBe("reset")
          }),
        { settings: { agentAccess: true } },
      )
    })

    it("finishes a reset whose client is gone: the block ends Idle", async () => {
      await whileEnding("reset", ({ rb, a, stopping }) =>
        Effect.gen(function* () {
          const leaving = yield* Effect.forkChild(Fiber.interrupt(stopping), {
            startImmediately: true,
          })
          yield* settle
          yield* a.end
          yield* Fiber.join(leaving)
          yield* rb.wait("a", 1000)
          expect(yield* rb.status("a")).toEqual({ _tag: "Idle" })
        }),
      )
    })

    it("holds a mark done sent right after a reset of a running block", async () => {
      await whileEnding("reset", ({ session, rb, a, stopping }) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const marking = yield* Effect.forkChild(
            engine.markDone({ session, block: blockId("a"), done: true }),
          )
          yield* settle
          yield* a.end
          yield* Fiber.join(stopping)
          yield* Fiber.join(marking)
          expect(summaryIn(yield* rb.view, "a").markedDone).toBe(true)
          expect(yield* rb.status("a")).toEqual({ _tag: "Idle" })
        }),
      )
    })

    it("tells every other script to stop at once when the session closes, and closes once all have ended", async () => {
      await whileEnding(
        "cancel",
        ({ rb, a, b }) =>
          Effect.gen(function* () {
            const closing = yield* Effect.forkChild(rb.close)
            expect(Option.isSome(yield* inTime(b.told))).toBe(true)
            yield* b.end
            expect(yield* answersNow(closing)).toEqual([undefined])
            expect([a.runs.going, b.runs.going]).toEqual([1, 0])
            yield* a.end
            yield* Fiber.join(closing)
            expect(a.runs.going).toBe(0)
          }),
        { also: ["b"] },
      )
    })

    it("tells every other script to stop at once when the engine closes, and closes once all have ended", async () => {
      const a = slowToEnd()
      const b = slowToEnd()
      let told = false
      await withEngine(
        PAGE,
        { a: a.script, b: b.script },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          yield* rb.run("a")
          yield* rb.run("b")
          yield* Effect.forkChild(rb.cancel("a"))
          yield* a.told
          yield* Effect.forkDetach(
            Effect.gen(function* () {
              told = Option.isSome(yield* inTime(b.told))
              yield* b.end
              yield* settle
              yield* a.end
            }),
          )
        }),
      )
      expect([a.runs.going, b.runs.going]).toEqual([0, 0])
      expect(told).toBe(true)
    })
  })

  it("ends an event stream asked for after SessionClosed, and a page after it does not wait", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        database.holding.set("putSession", saving)
        const closing = yield* Effect.forkChild(rb.close)
        yield* Deferred.await(saving.reached)
        const logged = yield* engine.readEvents({
          session: view.session,
          limit: LIMITS.maxEventPage,
        })
        const last = logged.events.at(-1)
        expect(last?.event._tag).toBe("SessionClosed")
        const after = last?.sequence ?? 0
        const streamed = yield* Stream.runCollect(
          engine.events({ session: view.session, after }),
        ).pipe(Effect.timeoutOption("1 second"))
        const page = yield* engine
          .readEvents({ session: view.session, after, timeoutMillis: LIMITS.maxWaitMillis })
          .pipe(Effect.timeoutOption("1 second"))
        database.holding.delete("putSession")
        yield* Deferred.succeed(saving.release, undefined)
        yield* Fiber.join(closing)
        expect({ streamed, page }).toEqual({
          streamed: Option.some([]),
          page: Option.some({ events: [], next: after }),
        })
      }),
      "person",
      database,
    )
  })

  it("logs nothing after SessionClosed, though the session takes a trust before it is forgotten", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        database.holding.set("putSession", saving)
        const closing = yield* Effect.forkChild(rb.close)
        yield* Deferred.await(saving.reached)
        const trusting = yield* Effect.forkChild(rb.trust, { startImmediately: true })
        const logged = yield* engine.readEvents({
          session: view.session,
          limit: LIMITS.maxEventPage,
        })
        database.holding.delete("putSession")
        yield* Deferred.succeed(saving.release, undefined)
        yield* Fiber.join(closing)
        yield* Fiber.await(trusting)
        expect(logged.events.at(-1)?.event).toEqual({ _tag: "SessionClosed" })
      }),
      "person",
      database,
    )
  })

  it("keeps a session whose close was cancelled before it began, so it can be closed again", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        database.holding.set("putEvent", saving)
        const starting = yield* Effect.forkChild(rb.run("a"))
        yield* Deferred.await(saving.reached)
        const closing = yield* Effect.forkChild(rb.close, { startImmediately: true })
        yield* Fiber.interrupt(closing)
        database.holding.delete("putEvent")
        yield* Deferred.succeed(saving.release, undefined)
        yield* Fiber.join(starting)

        expect((yield* engine.listSessions).length).toBe(1)
        yield* rb.close
        expect(yield* engine.listSessions).toEqual([])
      }),
      "person",
      database,
    )
  })

  it("starts a run whose RunBlock was cancelled once it began, or not at all: never a block Running with nothing to run it", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    const status = await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        database.holding.set("putEvent", saving)
        const starting = yield* Effect.forkChild(rb.run("a"))
        yield* Deferred.await(saving.reached)
        const cancelling = yield* Effect.forkChild(Fiber.interrupt(starting), {
          startImmediately: true,
        })
        database.holding.delete("putEvent")
        yield* Deferred.succeed(saving.release, undefined)
        yield* Fiber.join(cancelling)
        return statusOf((yield* rb.wait("a", 1000)).block)
      }),
      "person",
      database,
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
  })

  it("leaves no run saved for a block reset while the save of its run's end waits", async () => {
    const database = memorySessionDatabase()
    const gate = makeGate()
    const ending = makeHold()
    const runs = await withEngine(
      '<Run id="a" command="gated" />',
      { gated: gated(gate) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        yield* Deferred.await(gate.taken)
        database.holding.set("putEvent", ending)
        yield* Deferred.succeed(gate.open, undefined)
        yield* Deferred.await(ending.reached)
        database.holding.delete("putEvent")
        const resetting = yield* Effect.forkChild(rb.reset("a"), { startImmediately: true })
        yield* Deferred.succeed(ending.release, undefined)
        yield* Fiber.join(resetting)
        return database.events().filter(({ kind }) => kind === "run")
      }),
      "person",
      database,
    )
    expect(runs).toEqual([])
  })

  it("keeps two sessions of one runbook apart", async () => {
    await withEngine(
      '<Run id="a" command="emit" outputs={["region"]} />',
      { emit: () => Stream.make({ _tag: "Output", key: "region", value: "eu-west-1" } as const) },
      Effect.gen(function* () {
        const engine = yield* Engine
        const one = yield* commandsFor(yield* open)
        const two = yield* commandsFor(yield* open)
        const recording = yield* two.record
        yield* one.trust
        yield* one.run("a")
        yield* one.wait("a")

        expect(yield* one.outputs).toEqual({ a: { region: { _tag: "Shown", value: "eu-west-1" } } })
        expect(yield* two.outputs).toEqual({})
        const second = yield* two.view
        expect(second.trust.trusted).toBe(false)
        expect(statusOf(summaryIn(second, "a"))).toEqual({ _tag: "Blocked", by: [untrusted] })
        const listed = (yield* engine.listSessions).map((s) => s.session)
        expect(new Set(listed).size).toBe(2)

        yield* two.close
        const events = yield* Fiber.join(recording)
        expect(events.every((e) => e.session === second.session)).toBe(true)
        expect(tagsOf(events)).not.toContain("TrustChanged")
      }),
    )
  })

  it("lists its sessions in the order it opened them, a runbook opened again last", async () => {
    await withEngine(
      '<Run id="a" command="emit" />',
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const listed = Effect.map(engine.listSessions, (all) => all.map((s) => s.session))
        const first = (yield* open).session
        const second = (yield* open).session
        const third = (yield* open).session
        expect(yield* listed).toEqual([first, second, third])

        yield* engine.closeSession({ session: second })
        const fourth = (yield* open).session
        expect(yield* listed).toEqual([first, third, fourth])
      }),
    )
  })

  it("answers an agent that shares sessions with the first of two its runbook is open in", async () => {
    await withEngine(
      '<Run id="a" command="emit" />',
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const first = yield* commandsFor(yield* open)
        const second = (yield* open).session
        yield* first.trust
        const answered = yield* engine
          .openSession({ path: RUNBOOK })
          .pipe(Effect.provideService(Caller, { origin: "agent" }))
        if (answered._tag !== "Opened") throw new Error("The agent's open failed.")

        const trusted = yield* first.view
        expect(answered.session.session).toBe(trusted.session)
        expect(answered.session.trust.trusted).toBe(true)
        expect((yield* engine.listSessions).map((s) => s.session)).toEqual([
          trusted.session,
          second,
        ])
      }),
      "person",
      memorySessionDatabase(),
      {},
      undefined,
      undefined,
      "shared",
    )
  })

  const withAgentOpening = <A, E>(
    agentOpens: "shared" | undefined,
    runbook: string,
    program: Effect.Effect<A, E, Engine | Caller | SettingsStore>,
    database = memorySessionDatabase(),
  ) =>
    withEngine(runbook, { ok }, program, "person", database, {}, undefined, undefined, agentOpens)
  const agentOpen = Effect.provideService(open, Caller, { origin: "agent" })
  const listedIds = Effect.gen(function* () {
    return (yield* (yield* Engine).listSessions).map(({ session }) => session)
  })

  it("answers an agent that shares sessions with the trusted one it can run, once it is finished too", async () => {
    await withAgentOpening(
      "shared",
      '<Wrap id="done" command="ok" />',
      Effect.gen(function* () {
        const given = yield* commandsFor(yield* open)
        yield* given.trust
        yield* given.run("done")
        yield* given.wait("done")
        const finished = yield* given.view
        expect(finished.finished).toBeDefined()

        expect(yield* agentOpen).toEqual(finished)
        expect(yield* listedIds).toEqual([finished.session])
      }),
    )
  })

  it("answers no agent with a session that is closing", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    await withAgentOpening(
      "shared",
      '<Run id="a" command="ok" />',
      Effect.gen(function* () {
        const view = yield* open
        const given = yield* commandsFor(view)
        yield* given.trust
        database.holding.set("putSession", saving)
        const closing = yield* Effect.forkChild(given.close)
        yield* Deferred.await(saving.reached)
        database.holding.delete("putSession")
        const answered = yield* agentOpen
        yield* Deferred.succeed(saving.release, undefined)
        yield* Fiber.join(closing)

        expect(answered.session).not.toBe(view.session)
        expect(answered.trust.trusted).toBe(false)
        expect(yield* listedIds).toEqual([answered.session])
      }),
      database,
    )
  })

  it("lists a session as closing while Close Session ends it, and no more after", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    const listedClosing = Effect.gen(function* () {
      return (yield* (yield* Engine).listSessions).map(({ closing }) => closing)
    })
    await withAgentOpening(
      undefined,
      '<Run id="a" command="ok" />',
      Effect.gen(function* () {
        const given = yield* commandsFor(yield* open)
        yield* given.trust
        expect(yield* listedClosing).toEqual([undefined])
        database.holding.set("putSession", saving)
        const closing = yield* Effect.forkChild(given.close)
        yield* Deferred.await(saving.reached)
        database.holding.delete("putSession")
        const whileEnding = yield* listedClosing
        yield* Deferred.succeed(saving.release, undefined)
        yield* Fiber.join(closing)

        expect(whileEnding).toEqual([true])
        expect(yield* listedClosing).toEqual([])
      }),
      database,
    )
  })

  it("answers agents that share sessions and open a runbook at once with one session", async () => {
    const files = testFileSystem({ [RUNBOOK]: '<Run id="a" command="ok" />' })
    await withEngine(
      "",
      { ok },
      Effect.gen(function* () {
        const views = yield* Effect.all([agentOpen, agentOpen, agentOpen], {
          concurrency: "unbounded",
        })
        const listed = yield* listedIds
        expect(listed).toHaveLength(1)
        expect(views.map(({ session }) => session)).toEqual(Array(3).fill(listed[0]))
      }),
      "person",
      undefined,
      {},
      undefined,
      Layer.succeed(FileSystem, {
        ...files,
        readFileUpTo: (path, limit) => Effect.andThen(settle, files.readFileUpTo(path, limit)),
      }),
      "shared",
    )
  })

  it("opens a runbook for an agent that shares sessions once the open before it, whose read never ends, is given up", async () => {
    const reached = Effect.runSync(Deferred.make<void>())
    let reads = 0
    const files = testFileSystem({ [RUNBOOK]: '<Run id="a" command="ok" />' })
    await withEngine(
      "",
      { ok },
      Effect.gen(function* () {
        const stuck = yield* Effect.forkChild(agentOpen)
        yield* Deferred.await(reached)
        const next = yield* Effect.forkChild(agentOpen)
        yield* settle
        expect(next.pollUnsafe()).toBeUndefined()
        yield* Fiber.interrupt(stuck)
        const { session } = yield* Fiber.join(next)
        expect(yield* listedIds).toEqual([session])
      }),
      "person",
      undefined,
      {},
      undefined,
      Layer.succeed(FileSystem, {
        ...files,
        readFileUpTo: (path, limit) =>
          path === RUNBOOK && reads++ === 0
            ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
            : files.readFileUpTo(path, limit),
      }),
      "shared",
    )
  })

  it("gives an agent an untrusted session of its own each time, unless told to share", async () => {
    await withAgentOpening(
      undefined,
      '<Run id="a" command="ok" />',
      Effect.gen(function* () {
        const view = yield* open
        yield* (yield* commandsFor(view)).trust
        const first = yield* agentOpen
        const second = yield* agentOpen
        expect([first.trust.trusted, second.trust.trusted]).toEqual([false, false])
        expect(yield* listedIds).toEqual([view.session, first.session, second.session])
        expect(new Set(yield* listedIds).size).toBe(3)
      }),
    )
  })

  it("never runs a misconfigured block, and still runs the others", async () => {
    const ran: string[] = []
    const record: Script = (input) => Stream.fromEffectDrain(Effect.sync(() => ran.push(input.cwd)))
    const runbook = [
      '<Run id="bad" command="record" dependsOn={["missing"]} />',
      '<Run id="good" command="record" />',
    ].join("\n\n")
    const id = await withEngine(
      runbook,
      { record },
      Effect.gen(function* () {
        const session = yield* open
        const rb = yield* commandsFor(session)
        expect(session.blocks.map((b) => statusOf(b)._tag)).toEqual(["Misconfigured", "Blocked"])
        yield* rb.trust
        expect(yield* rb.run("bad")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Misconfigured" },
        })
        yield* rb.run("good")
        expect(statusOf((yield* rb.wait("good")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        expect(yield* rb.status("bad")).toEqual({ _tag: "Misconfigured" })
        return session.session
      }),
    )
    expect(ran).toEqual([`/work/${id}`])
  })

  it("cuts the name of an output it drops at 60 characters in the run's log", async () => {
    const noisy: Script = () => Stream.make({ _tag: "Output", key: "k".repeat(80), value: "x" })
    await withEngine(
      '<Run id="a" command="noisy" />',
      { noisy },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        yield* rb.wait("a")
        const lines = (yield* rb.task("a")).log?.lines ?? []
        expect(lines.map(({ text }) => text)).toEqual([
          `Output "${"k".repeat(60)}…" was dropped: the block does not declare it.`,
        ])
      }),
    )
  })

  it("logs a run's lines in order, with outputs it dropped and the warning it ended with", async () => {
    const noisy: Script = () =>
      Stream.make(
        { _tag: "Log", stream: "stdout", line: "one" },
        { _tag: "Log", stream: "stderr", line: "two" },
        { _tag: "Output", key: "undeclared", value: "x" },
        { _tag: "Output", key: "toString", value: "y" },
        { _tag: "Warning", message: "careful" },
      )
    await withEngine(
      '<Run id="a" command="noisy" />',
      { noisy },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const started = yield* rb.run("a")
        expect(statusOf((yield* rb.wait("a")).block)).toEqual({ _tag: "Done", outcome: "warning" })

        const view = yield* rb.task("a")
        const lines = view.log?.lines ?? []
        expect(view.outputs).toEqual({})
        expect(lines.map((l) => l.text).slice(0, 2)).toEqual(["one", "two"])
        expect(lines[2]?.text).toContain('"undeclared"')
        expect(lines[3]?.text).toContain('"toString"')
        expect(lines[4]).toEqual({ stream: "stderr", text: "careful", at: expect.anything() })
        if (started._tag !== "Started") throw new Error(`not started: ${started._tag}`)
        expect((yield* rb.task("a", { logOffset: 1, logLimit: 1 })).log).toEqual({
          run: started.run,
          offset: 1,
          total: 5,
          lines: [{ stream: "stderr", text: "two", at: expect.anything() }],
        })

        yield* rb.close
        const logged = (yield* Fiber.join(recording)).flatMap(({ event }) =>
          event._tag === "LogLines" ? [event] : [],
        )
        expect(logged.flatMap((e) => e.lines)).toEqual([...lines])
        expect(logged[0]?.offset).toBe(0)
        expect(new Set(logged.map((e) => e.run))).toEqual(new Set([started.run]))
      }),
    )
  })

  const optional: TaskEvent<string> = { _tag: "Warning", message: "no jq", optional: true }
  const unmarked: TaskEvent<string> = { _tag: "Warning", message: "careful" }
  const exitTwo: TaskEvent<string> = { _tag: "ExitWarning", exitCode: 2 }

  it.each<[string, ReadonlyArray<TaskEvent<string>>, true | undefined]>([
    ["marked warnings only", [optional, optional], true],
    ["a marked warning, then an unmarked one", [optional, unmarked], undefined],
    ["an unmarked warning, then a marked one", [unmarked, optional], undefined],
    ["a marked warning and exit code 2", [optional, exitTwo], undefined],
    ["exit code 2, then a marked warning", [exitTwo, optional], undefined],
  ])("says a run warned of something optional only after %s", async (_, events, mark) => {
    const noisy: Script = () => Stream.fromIterable(events)
    await withEngine(
      '<Run id="a" command="noisy" />',
      { noisy },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        const status = statusOf((yield* rb.wait("a")).block)
        expect(status).toMatchObject({ _tag: "Done", outcome: "warning" })
        expect(status?._tag === "Done" ? status.optional : "not done").toBe(mark)
      }),
    )
  })

  it("stamps each line of a run's log with the time the engine took it, as the log's page and events give it", async () => {
    const noisy: Script = () =>
      Stream.make(
        { _tag: "Log", stream: "stdout", line: "one" },
        { _tag: "Output", key: "undeclared", value: "x" },
        { _tag: "Warning", message: "careful" },
      )
    await withEngine(
      '<Run id="a" command="noisy" />',
      { noisy },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const before = yield* Clock.currentTimeMillis
        yield* rb.run("a")
        yield* rb.wait("a")
        const after = yield* Clock.currentTimeMillis
        const lines = (yield* rb.task("a")).log?.lines ?? []
        const stamped = (line: LogLine) => DateTime.toEpochMillis(line.at)
        expect(lines).toHaveLength(3)
        for (const line of lines) {
          expect(stamped(line)).toBeGreaterThanOrEqual(before)
          expect(stamped(line)).toBeLessThanOrEqual(after)
        }
        yield* rb.close
        const logged = (yield* Fiber.join(recording)).flatMap(({ event }) =>
          event._tag === "LogLines" ? event.lines : [],
        )
        expect(logged.map(stamped)).toEqual(lines.map(stamped))
      }),
    )
  })

  it("cuts a line longer than 16384 characters where it enters the run's log, and says how much it cut", async () => {
    const grin = "😀"
    const long: Script = () =>
      Stream.make(
        { _tag: "Log", stream: "stdout", line: "x".repeat(100_000) },
        { _tag: "Log", stream: "stdout", line: "short" },
        { _tag: "Log", stream: "stderr", line: "kept", cut: 500 },
        // Characters of two code units, from an even place and from an odd one, so any cut splits one of them.
        { _tag: "Log", stream: "stdout", line: grin.repeat(9_000) },
        { _tag: "Log", stream: "stdout", line: `a${grin.repeat(9_000)}` },
        { _tag: "Warning", message: "w".repeat(20_000) },
      )
    await withEngine(
      '<Run id="a" command="long" />',
      { long },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("a")
        yield* rb.wait("a")
        const lines = (yield* rb.task("a")).log?.lines ?? []
        expect(lines.map((line) => line.stream)).toEqual([
          "stdout",
          "stdout",
          "stderr",
          "stdout",
          "stdout",
          "stderr",
        ])
        expect(lines[1]?.text).toBe("short")
        const cutAt = (text: string, of: string) => {
          const kept = text.length - text.replace(new RegExp(`^(?:${of})*`), "").length
          return { kept, note: text.slice(kept) }
        }
        for (const [index, of, length] of [
          [0, "x", 100_000],
          [3, grin, 18_000],
          [4, `a|${grin}`, 18_001],
          [5, "w", 20_000],
        ] as const) {
          const text = lines[index]?.text ?? ""
          expect(text.length).toBeLessThanOrEqual(16_384)
          expect(() => encodeURIComponent(text)).not.toThrow()
          const { kept, note } = cutAt(text, of)
          expect(kept).toBeGreaterThan(16_000)
          expect(note).toContain("cut")
          expect(note).toContain(`${length - kept} characters`)
        }
        expect(lines[2]?.text).toStartWith("kept")
        expect(lines[2]?.text).toContain("cut")
        expect(lines[2]?.text).toContain("500 characters")

        yield* rb.close
        const logged = (yield* Fiber.join(recording)).flatMap(({ event }) =>
          event._tag === "LogLines" ? event.lines : [],
        )
        expect(logged).toEqual([...lines])
      }),
    )
  })

  it("refuses events after a sequence the session has not logged, rather than waiting for it", async () => {
    await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const { session: id } = session
        const rb = yield* commandsFor(session)
        const refusal = (after: number) =>
          Stream.runCollect(engine.events({ session: id, after })).pipe(
            Effect.flip,
            Effect.timeoutOrElse({
              duration: "1 second",
              orElse: () => Effect.die(new Error(`events after ${after} waited`)),
            }),
          )
        const far = yield* refusal(1_000)
        expect(far).toBeInstanceOf(UnknownSequence)
        expect(far).toMatchObject({ session: id, after: 1_000 })
        const { next } = far as UnknownSequence
        expect(yield* refusal(next)).toMatchObject({ after: next, next })
        const tail = yield* Effect.forkChild(
          Stream.runCollect(engine.events({ session: id, after: next - 1 })),
        )
        yield* rb.close
        const events = yield* Fiber.join(tail)
        expect(events[0]?.sequence).toBe(next)
        expect(events.at(-1)?.event._tag).toBe("SessionClosed")
      }),
    )
  })

  it("replays a session's events after a sequence, then streams new ones", async () => {
    await withEngine(
      '<Run id="a" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const rb = yield* commandsFor(session)
        yield* rb.trust
        const tail = yield* Effect.forkChild(
          Stream.runCollect(engine.events({ session: session.session, after: 1 })),
        )
        const recording = yield* rb.record
        yield* rb.run("a")
        yield* rb.wait("a")
        yield* rb.close

        const all = yield* Fiber.join(recording)
        expect(all.map((e) => e.sequence)).toEqual(all.map((_, i) => i))
        expect(yield* Fiber.join(tail)).toEqual(all.slice(2))
        expect(all.at(-1)?.event._tag).toBe("SessionClosed")
      }),
    )
  })

  it("gives a block's view, and the answer to SetValues, the last event the session logged", async () => {
    await withEngine(
      CONFIG,
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const rb = yield* commandsFor(session)
        const recording = yield* rb.record
        const answer = yield* rb.set("config", { region: "eu-west-1" })
        const view = yield* rb.block("config")
        expect(view.sequence).toBeNumber()
        expect(view.sequence).toBe(answer.sequence)
        const after = yield* Effect.forkChild(
          Stream.runCollect(
            engine
              .events({ session: session.session, after: view.sequence ?? -1 })
              .pipe(Stream.take(1)),
          ),
        )
        yield* rb.trust
        expect(yield* Fiber.join(after)).toMatchObject([
          { sequence: (view.sequence ?? -1) + 1, event: { _tag: "TrustChanged" } },
        ])
        yield* rb.close
        const written = (yield* Fiber.join(recording)).filter(
          ({ sequence }) => sequence <= (answer.sequence ?? -1),
        )
        expect(written.at(-1)?.event).toMatchObject({ _tag: "FieldsChanged", block: "config" })
      }),
    )
  })

  it("answers SetValues with the last event its write logged, though more is logged before the answer", async () => {
    const database = memorySessionDatabase()
    const saving = makeHold()
    await withEngine(
      CONFIG,
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* open
        const rb = yield* commandsFor(session)
        const recording = yield* rb.record
        database.holding.set("putEvent", saving)
        const setting = yield* Effect.forkChild(rb.set("config", { region: "eu-west-1" }))
        yield* Deferred.await(saving.reached)
        const trusting = yield* Effect.forkChild(rb.trust)
        yield* Stream.runDrain(
          engine
            .events({ session: session.session })
            .pipe(Stream.takeUntil(({ event }) => event._tag === "TrustChanged")),
        )
        database.holding.delete("putEvent")
        yield* Deferred.succeed(saving.release, undefined)
        const answer = yield* Fiber.join(setting)
        yield* Fiber.join(trusting)
        yield* rb.close
        const all = yield* Fiber.join(recording)
        expect(all.find(({ sequence }) => sequence === answer.sequence)?.event).toMatchObject({
          _tag: "FieldsChanged",
          block: "config",
        })
        const trusted = all.find(({ event }) => event._tag === "TrustChanged")
        expect(answer.sequence).toBeLessThan(trusted?.sequence ?? -1)
      }),
      "person",
      database,
    )
  })

  it("waits for a run to end, or says it timed out", async () => {
    const gate = makeGate()
    await withEngine(
      '<Run id="a" command="gated" />',
      { gated: gated(gate) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        const early = yield* rb.wait("a", 20)
        expect(early.timedOut).toBe(true)
        expect(statusOf(early.block)).toEqual({ _tag: "Running" })
        expect(early.block.actions).toEqual(["cancel", "reset"])

        yield* Deferred.succeed(gate.open, undefined)
        const late = yield* rb.wait("a")
        expect(late.timedOut).toBe(false)
        expect(statusOf(late.block)).toEqual({ _tag: "Done", outcome: "success" })
        expect(late.block.actions).toEqual(["run", "reset"])
      }),
    )
  })

  it("names what a command could not find or do", async () => {
    const form = '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>'
    await withEngine(
      `${form}\n\n<Run id="a" command="ok" />\n\n<GitLogin id="git" />`,
      { ok },
      Effect.gen(function* () {
        const engine = yield* Engine
        const rb = yield* commandsFor(yield* open)
        const nowhere = Schema.decodeSync(SessionId)("00000000-0000-7000-8000-0000000000ff")
        expect((yield* Effect.flip(engine.getSession({ session: nowhere })))._tag).toBe(
          "UnknownSession",
        )
        expect((yield* Effect.flip(rb.block("b")))._tag).toBe("UnknownBlock")
        expect((yield* Effect.flip(rb.set("b", {})))._tag).toBe("UnknownBlock")
        expect(yield* Effect.flip(rb.run("git"))).toMatchObject({
          _tag: "WrongClass",
          class: "credential",
          expected: ["form", "task"],
        })
        expect(yield* Effect.flip(rb.cancel("config"))).toMatchObject({
          _tag: "WrongClass",
          class: "form",
          expected: ["task"],
        })
        expect(yield* Effect.flip(rb.set("git", { user: "ada" }))).toMatchObject({
          _tag: "WrongClass",
          class: "credential",
          expected: ["form", "task"],
        })
        expect(yield* Effect.flip(rb.confirm("git"))).toMatchObject({
          _tag: "WrongClass",
          class: "credential",
          expected: ["form", "task"],
        })
        expect((yield* Effect.flip(engine.openSession({ path: "/rb/missing.mdx" })))._tag).toBe(
          "RunbookUnreadable",
        )
      }),
    )
  })

  it("quotes the path of a runbook it can't open as a path is quoted: marked, and cut at 1,024 characters", async () => {
    const [relative, missing, unread] = [
      `${"r".repeat(2_000)}.mdx`,
      `/rb/${"m".repeat(2_000)}.mdx`,
      `/rb/${"u".repeat(2_000)}.mdx`,
    ]
    const denied = Layer.succeed(FileSystem, {
      ...testFileSystem({ [RUNBOOK]: "" }),
      readFileUpTo: (path: string) =>
        Effect.fail(new FileReadError({ path, cause: "permission denied" })),
    })
    const refused = (path: string) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const failed = yield* Effect.flip(engine.openSession({ path }))
        return failed._tag === "RunbookUnreadable" ? failed.message : failed._tag
      })
    await withEngine(
      "",
      {},
      Effect.gen(function* () {
        expect(yield* refused(relative)).toBe(`${"r".repeat(1_024)}… is not an absolute path.`)
        expect(yield* refused(missing)).toBe(`There is no file at /rb/${"m".repeat(1_020)}….`)
        expect(yield* refused("/rb/gone\u202E.mdx")).toBe(
          "There is no file at /rb/gone<U+202E>.mdx.",
        )
        const engine = yield* Engine
        const gone = yield* Effect.flip(engine.openSession({ path: "/rb/gone.mdx" }))
        expect(gone).toMatchObject({ missing: true })
        expect(gone).not.toHaveProperty("said")
      }),
    )
    await withEngine(
      "",
      {},
      Effect.gen(function* () {
        expect(yield* refused(unread)).toBe(
          `/rb/${"u".repeat(1_020)}… could not be read: permission denied`,
        )
      }),
      "person",
      undefined,
      {},
      undefined,
      denied,
    )
  })

  it("says there is no file at a path below a file", async () => {
    const below = Layer.succeed(FileSystem, {
      ...testFileSystem({ [RUNBOOK]: "" }),
      readFileUpTo: (path: string) => {
        const cause = Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" })
        return Effect.fail(new FileReadError({ path, cause }))
      },
    })
    const program = Effect.gen(function* () {
      const engine = yield* Engine
      return yield* Effect.flip(engine.openSession({ path: "/rb/file/runbook.mdx" }))
    })
    const refused = await withEngine("", {}, program, "person", undefined, {}, undefined, below)
    expect(refused).toMatchObject({
      message: "There is no file at /rb/file/runbook.mdx.",
      missing: true,
    })
    expect(refused).not.toHaveProperty("said")
  })

  it("does not open a runbook the parser refuses", async () => {
    await withEngine(
      "<NoSuchBlock />",
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        expect((yield* engine.openSession({ path: RUNBOOK }))._tag).toBe("Invalid")
        expect(yield* engine.listSessions).toEqual([])
      }),
    )
  })

  it("refuses an agent's open of a runbook with a long name, with its errors, and starts no session", async () => {
    const database = memorySessionDatabase()
    await withEngine(
      `<Run id="${"n".repeat(101)}" command="ok" />`,
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const opened = yield* engine
          .openSession({ path: RUNBOOK })
          .pipe(Effect.provideService(Caller, { origin: "agent" }))
        expect(opened).toMatchObject({
          _tag: "Invalid",
          errors: [
            {
              code: "nameTooLong",
              message: `the id "${"n".repeat(60)}…" of <Run> is 101 characters long, and can have at most 100.`,
            },
          ],
        })
        expect(yield* engine.listSessions).toEqual([])
      }),
      "person",
      database,
      { agentAccess: true },
    )
    expect(database.sessions()).toEqual([])
  })

  it("does not open a runbook file over 256 KiB, naming its size and the cap at its first line", async () => {
    const cap = 256 * 1024
    await withEngine(
      `<Run id="build" command="ok" />\n\n${"a".repeat(cap)}`,
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const result = yield* engine.openSession({ path: RUNBOOK })
        expect(result).toMatchObject({
          _tag: "Invalid",
          errors: [
            {
              code: "tooLarge",
              location: { file: RUNBOOK, span: { start: { line: 1, column: 1 } } },
            },
          ],
        })
        if (result._tag !== "Invalid") throw new Error("the runbook opened")
        expect(result.errors[0].message).toContain(`${cap + 33} bytes`)
        expect(result.errors[0].message).toContain(`${cap} bytes (256 KiB)`)
        expect(yield* engine.listSessions).toEqual([])
      }),
    )
  })
})

describe("Engine exclusive runs", () => {
  const exclusive = (block: string, runsAlone: "running" | "waiting") =>
    ({ _tag: "Blocked", by: [{ _tag: "Exclusive", block: blockId(block), runsAlone }] }) as const
  const idle = { _tag: "Idle" } as const

  it("holds every task that runs commands while one that runs alone runs, naming it, and lets the others run", async () => {
    const gate = makeGate()
    const runbook = [
      '<Solo exclusive id="migrate" command="migrate" />',
      '<Run id="build" command="ok" />',
      '<Solo exclusive id="seed" command="ok" />',
      '<Solo id="beside" shell="beside" command="ok" />',
      '<Quiet id="note" command="ok" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { migrate: gated(gate), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        expect((yield* rb.run("migrate"))._tag).toBe("Started")
        yield* Deferred.await(gate.taken)
        expect(yield* rb.status("migrate")).toEqual({ _tag: "Running" })
        for (const held of ["build", "seed", "beside"]) {
          expect(yield* rb.status(held)).toEqual(exclusive("migrate", "running"))
          expect(yield* rb.run(held)).toEqual({
            _tag: "Refused",
            reason: exclusive("migrate", "running"),
          })
        }
        expect(yield* rb.status("note")).toEqual(idle)
        expect((yield* rb.run("note"))._tag).toBe("Started")
        yield* rb.wait("note")

        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("migrate")
        for (const freed of ["build", "seed", "beside"])
          expect(yield* rb.status(freed)).toEqual(idle)
        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(statusesOf(events, "build")).toEqual([
          { _tag: "Blocked", by: [untrusted] },
          idle,
          exclusive("migrate", "running"),
          idle,
        ])
      }),
    )
  })

  it("says when a task that has run can't run again while one that runs alone runs, and when it can, though its status stays", async () => {
    const gate = makeGate()
    const cancelled = makeGate()
    const runbook = [
      '<Solo exclusive id="migrate" command="migrate" />',
      '<Run id="build" command="ok" />',
      '<Run id="lint" command="lint" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { migrate: gated(gate), ok, lint: gated(cancelled) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("build")
        yield* rb.wait("build")
        yield* rb.run("lint")
        yield* Deferred.await(cancelled.taken)
        yield* rb.cancel("lint")
        const { sequence: before } = yield* rb.block("lint")
        if (before === undefined) throw new Error("The session logged no event before the run.")
        const recording = yield* rb.record

        yield* rb.run("migrate")
        yield* Deferred.await(gate.taken)
        for (const held of ["build", "lint"])
          expect((yield* rb.block(held)).actions).toEqual(["reset"])
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("migrate")

        yield* rb.close
        const events = yield* Fiber.join(recording)
        const actions = events.flatMap(({ sequence, event }) =>
          sequence > before && event._tag === "BlockActionsChanged"
            ? [[String(event.block), event.actions]]
            : [],
        )
        expect(actions).toEqual([
          ["build", ["reset"]],
          ["lint", ["reset"]],
          ["build", ["run", "reset"]],
          ["lint", ["run", "reset"]],
        ])
        expect([
          statusesOf(events, "build").at(-1),
          failedWith(statusesOf(events, "lint").at(-1)),
        ]).toEqual([{ _tag: "Done", outcome: "success" }, "TaskCancelled"])
        expect(
          events.filter(
            ({ sequence, event }) =>
              sequence > before &&
              event._tag === "BlockStatusChanged" &&
              (event.block === blockId("build") || event.block === blockId("lint")),
          ),
        ).toEqual([])
      }),
    )
  })

  it("holds a task that runs alone while tasks that run commands run, naming each, but not while one that runs none does", async () => {
    const build = makeGate()
    const lint = makeGate()
    const note = makeGate()
    const runbook = [
      '<Run id="build" command="build" />',
      '<Run id="lint" command="lint" />',
      '<Solo exclusive id="migrate" command="ok" />',
      '<Solo id="beside" shell="beside" command="ok" />',
      '<Quiet id="note" command="note" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { build: gated(build), lint: gated(lint), note: gated(note), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("build")
        yield* Deferred.await(build.taken)
        expect((yield* rb.run("lint"))._tag).toBe("Started")
        yield* Deferred.await(lint.taken)
        const both = {
          _tag: "Blocked",
          by: [
            { _tag: "Exclusive", block: blockId("build"), runsAlone: "waiting" },
            { _tag: "Exclusive", block: blockId("lint"), runsAlone: "waiting" },
          ],
        } as const
        expect(yield* rb.status("migrate")).toEqual(both)
        expect(yield* rb.run("migrate")).toEqual({ _tag: "Refused", reason: both })
        expect(yield* rb.status("beside")).toEqual(idle)

        yield* Deferred.succeed(build.open, undefined)
        yield* rb.wait("build")
        expect(yield* rb.status("migrate")).toEqual(exclusive("lint", "waiting"))
        yield* rb.cancel("lint")
        yield* rb.run("note")
        yield* Deferred.await(note.taken)
        expect(yield* rb.status("migrate")).toEqual(idle)
        expect((yield* rb.run("migrate"))._tag).toBe("Started")
        yield* rb.wait("migrate")
        yield* Deferred.succeed(note.open, undefined)
        yield* rb.wait("note")
      }),
    )
  })

  it("holds a done task that runs commands from running again while one that runs alone runs, and offers it no run", async () => {
    const gate = makeGate()
    await withEngine(
      ['<Run id="build" command="ok" />', '<Solo exclusive id="migrate" command="migrate" />'].join(
        "\n\n",
      ),
      { migrate: gated(gate), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("build")
        yield* rb.wait("build")
        yield* rb.run("migrate")
        yield* Deferred.await(gate.taken)
        expect(yield* rb.status("build")).toEqual({ _tag: "Done", outcome: "success" })
        expect((yield* rb.block("build")).actions).toEqual(["reset"])
        expect(yield* rb.run("build")).toEqual({
          _tag: "Refused",
          reason: exclusive("migrate", "running"),
        })
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("migrate")
        expect((yield* rb.block("build")).actions).toEqual(["run", "reset"])
        expect((yield* rb.run("build"))._tag).toBe("Started")
      }),
    )
  })

  it("holds the tasks that run commands in the step that starts one that runs alone", async () => {
    const gate = makeGate()
    const runbook = [
      '<Solo exclusive id="migrate" command="migrate" />',
      '<Run id="build" command="ok" />',
      '<Quiet id="note" command="ok" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { migrate: gated(gate), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const recording = yield* rb.record
        const before = (yield* rb.view).sequence ?? -1
        expect((yield* rb.run("migrate"))._tag).toBe("Started")
        yield* Deferred.await(gate.taken)
        const view = yield* rb.view
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("migrate")
        yield* rb.close
        const events = yield* Fiber.join(recording)
        const step = events.filter(
          ({ sequence }) => sequence > before && sequence <= (view.sequence ?? -1),
        )
        expect(step.map(({ event }) => event)).toEqual([
          { _tag: "BlockStatusChanged", block: blockId("migrate"), status: { _tag: "Running" } },
          {
            _tag: "BlockStatusChanged",
            block: blockId("build"),
            status: exclusive("migrate", "running"),
          },
        ])
        expect(view.blocks.map((b) => [b.block, statusOf(b), b.actions])).toEqual([
          [blockId("migrate"), { _tag: "Running" }, ["cancel", "reset"]],
          [blockId("build"), exclusive("migrate", "running"), []],
          [blockId("note"), idle, ["run"]],
        ])
      }),
    )
  })

  it("holds a task that runs alone in the step that starts one that runs commands", async () => {
    const gate = makeGate()
    const runbook = [
      '<Run id="build" command="build" />',
      '<Solo exclusive id="migrate" command="ok" />',
      '<Quiet id="note" command="ok" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { build: gated(gate), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const recording = yield* rb.record
        const before = (yield* rb.view).sequence ?? -1
        expect((yield* rb.run("build"))._tag).toBe("Started")
        yield* Deferred.await(gate.taken)
        const view = yield* rb.view
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("build")
        yield* rb.close
        const events = yield* Fiber.join(recording)
        const step = events.filter(
          ({ sequence }) => sequence > before && sequence <= (view.sequence ?? -1),
        )
        expect(step.map(({ event }) => event)).toEqual([
          { _tag: "BlockStatusChanged", block: blockId("build"), status: { _tag: "Running" } },
          {
            _tag: "BlockStatusChanged",
            block: blockId("migrate"),
            status: exclusive("build", "waiting"),
          },
        ])
        expect(view.blocks.map((b) => [b.block, statusOf(b), b.actions])).toEqual([
          [blockId("build"), { _tag: "Running" }, ["cancel", "reset"]],
          [blockId("migrate"), exclusive("build", "waiting"), []],
          [blockId("note"), idle, ["run"]],
        ])
      }),
    )
  })

  it("lists the running tasks once for all the blocks of a step, not once for each", async () => {
    const resetting = (length: number) =>
      tallied(
        "listed",
        Array.from({ length }, (_, k) => `<Run id="t${k}" command="ok" />`).join("\n\n"),
        () => Effect.void,
        resetAndViews("t0"),
      )
    expectNoMoreAtTheLargerSize(await resetting(5), await resetting(40))
  })

  // The tally misses work inside a listing or a status, so the clock compares the fastest reset of two lengths: 7 to 11 times as slow where a reset costs the runbook's length, over 20 where it costs the square.
  it("resets a task of a runbook eight times as long in about eight times the time, not sixty-four", async () => {
    const fastestReset = (length: number) => {
      const ids = Array.from({ length }, (_, k) => `r${k}`)
      return withEngine(
        ids.map((id) => `<Run id="${id}" command="ok" />`).join("\n\n"),
        { ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          const reset = ids.slice(0, 20)
          for (const id of reset) {
            yield* rb.run(id)
            yield* rb.wait(id)
          }
          const statuses = Effect.map(
            rb.view,
            ({ blocks }) => new Set(blocks.map((b) => statusOf(b)._tag)),
          )
          expect(yield* statuses).toEqual(new Set(["Done", "Idle"]))
          const took: number[] = []
          for (const id of reset) {
            const started = performance.now()
            yield* rb.reset(id)
            took.push(performance.now() - started)
          }
          expect(yield* statuses).toEqual(new Set(["Idle"]))
          return Math.min(...took)
        }),
      )
    }
    const short = await fastestReset(125)
    const long = await fastestReset(1000)
    expect(long / short).toBeLessThan(20)
  }, 120_000)
})

describe("Engine values", () => {
  const shown = <A extends FieldValue>(value: A) => ({ _tag: "Shown", value }) as const
  const waitingForValues = (block: string) =>
    ({ _tag: "WaitingFor", block: blockId(block), capability: "values" }) as const

  it("starts a form from its defaults, none of them reviewed", async () => {
    await withEngine(
      CONFIG,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const view = yield* rb.form("config")
        expect(view.status).toEqual({ _tag: "Idle" })
        expect(view.actions).toEqual(["run", "setValues", "confirmValues"])
        expect(view.fields?.map((f) => [f.name, f.value, f.default, f.reviewed])).toEqual([
          ["region", shown("us-east-1"), "us-east-1", false],
          ["count", shown(3), 3, false],
        ])

        yield* rb.close
        expect(fieldsChangedOf(yield* Fiber.join(recording), "config")).toEqual([view.fields ?? []])
      }),
    )
  })

  it("shows each field's section, option labels and entry schema, and none for a field without them", async () => {
    const fields = await withEngine(
      withFields('<Form id="config">', [
        "- name: region",
        "  type: enum",
        "  options:",
        "    _tag: Listed",
        "    values: [us-east-1, eu-west-1]",
        "    labels: { us-east-1: N. Virginia, eu-west-1: Ireland }",
        "  section: Where",
        "- name: count",
        "  type: int",
        "- name: accounts",
        "  type: map",
        "  schema: { email: string, id: int }",
        "  schemaInstanceLabel: Account name",
      ]),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        return yield* rb.fields("config")
      }),
    )
    const named = (name: string) => fields?.find((field) => field.name === name)
    const [region, count, accounts] = [named("region"), named("count"), named("accounts")]
    expect(region).toMatchObject({
      section: "Where",
      optionLabels: { "us-east-1": "N. Virginia", "eu-west-1": "Ireland" },
    })
    expect(count).not.toHaveProperty("section")
    expect(count).not.toHaveProperty("optionLabels")
    expect(accounts).toMatchObject({
      schema: { email: "string", id: "int" },
      schemaInstanceLabel: "Account name",
    })
    for (const field of [region, count]) {
      expect(field).not.toHaveProperty("schema")
      expect(field).not.toHaveProperty("schemaInstanceLabel")
    }
  })

  it("shows a form's fields in section order, with its sections, and a form with none has no sections", async () => {
    await withEngine(
      [
        withFields('<Form id="config">', [
          "- name: memory",
          "  type: int",
          "  section: Advanced",
          "- name: name",
          "  type: string",
          "- name: region",
          "  type: string",
          "  section: Where",
          "- name: timeout",
          "  type: int",
          "  section: Advanced",
        ]),
        withFields('<Form id="plain">', ["- name: name", "  type: string"]),
      ].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const view = yield* rb.form("config")
        expect(view.fields?.map((f) => [f.name, f.section])).toEqual([
          ["name", undefined],
          ["memory", "Advanced"],
          ["timeout", "Advanced"],
          ["region", "Where"],
        ])
        expect(view.sections).toEqual([
          { name: "Advanced", collapsed: false },
          { name: "Where", collapsed: false },
        ])
        expect(yield* rb.block("plain")).not.toHaveProperty("sections")
      }),
    )
  })

  it("fills a default from another field, again as that field changes, until someone types over it", async () => {
    const { script, seen } = recorder()
    const runbook = [
      withFields('<Form id="config">', [
        "- name: Project",
        "  type: string",
        "  default: acme",
        "- name: bucket",
        "  type: string",
        '  default: "{{ .Project }}-state"',
      ]),
      '<Run id="deploy" command="record" inputsId="config" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const bucket = (fields: ReadonlyArray<FieldView> | undefined) =>
          fields?.find((field) => field.name === "bucket")
        const linked = bucket(yield* rb.fields("config"))
        expect(linked?.value).toEqual(shown("{{ .Project }}-state"))
        expect(linked?.resolvedValue).toEqual(shown("acme-state"))
        yield* rb.set("config", { Project: "web" })
        yield* rb.run("config")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        yield* rb.set("config", { bucket: "mine" })
        yield* rb.set("config", { Project: "api" })
        yield* rb.run("config")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([
          { Project: "web", bucket: "web-state" },
          { Project: "api", bucket: "mine" },
        ])
        yield* rb.close
        expect(
          fieldsChangedOf(yield* Fiber.join(recording), "config").map(
            (fields) => bucket(fields)?.resolvedValue,
          ),
        ).toEqual([shown("acme-state"), shown("web-state"), undefined])
      }),
    )
  })

  it("submits a form whose default reads an output before its block runs, its readers waiting until it does", async () => {
    const gives: Script = () => Stream.make({ _tag: "Output", key: "account_id", value: "1234" })
    const { script, seen } = recorder()
    const runbook = [
      '<Run id="account" command="gives" outputs={["account_id"]} />',
      withFields('<Form id="config">', [
        "- name: alias",
        "  type: string",
        '  default: "acme-{{ .outputs.account.account_id }}"',
      ]),
      '<Run id="deploy" command="record" inputsId="config" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { gives, record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [waitingForValues("config")],
        })
        const [waiting] = (yield* rb.fields("config")) ?? []
        expect(waiting?.unresolved).toEqual([
          "Waits for account to run: the default reads its output account_id.",
        ])
        expect(waiting).not.toHaveProperty("resolvedValue")
        yield* rb.run("account")
        yield* rb.wait("account")
        const [filled] = (yield* rb.fields("config")) ?? []
        expect(filled?.resolvedValue).toEqual(shown("acme-1234"))
        expect(filled?.unresolved).toEqual([])
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ alias: "acme-1234" }])
        yield* rb.close
        expect(
          fieldsChangedOf(yield* Fiber.join(recording), "config").map(([field]) => [
            field?.resolvedValue,
            field?.unresolved.length,
          ]),
        ).toEqual([
          [undefined, 1],
          [shown("acme-1234"), 0],
        ])
      }),
    )
  })

  it("frees a form's readers from an output its default reads once someone types over it", async () => {
    const { script, seen } = recorder()
    const runbook = [
      '<Run id="account" command="gives" outputs={["account_id"]} />',
      withFields('<Form id="config">', [
        "- name: alias",
        "  type: string",
        '  default: "acme-{{ .outputs.account.account_id }}"',
      ]),
      '<Run id="deploy" command="record" inputsId="config" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.set("config", { alias: "mine" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ alias: "mine" }])
        expect(yield* rb.status("account")).toEqual({ _tag: "Idle" })
      }),
    )
  })

  it("holds a form on an output its options read, a default's too, or another part of it reads, and not on one only its defaults, or a hidden field's options, read", async () => {
    const form = (id: string, fields: ReadonlyArray<string>) =>
      withFields(`<Form id="${id}">`, ["- name: x", "  type: string", ...fields])
    const runbook = [
      '<Run id="regions" command="lists" outputs={["names", "first", "note"]} />',
      form("defaults", ['  default: "{{ .outputs.regions.first }}-{{ .outputs.regions.names }}"']),
      form("options", [
        '  default: "{{ .outputs.regions.names }}"',
        "- name: region",
        "  type: enum",
        "  options: { _tag: FromOutput, block: regions, output: names }",
      ]),
      form("described", [
        '  default: "{{ .outputs.regions.first }}"',
        '  description: "{{ .outputs.regions.note }}"',
      ]),
      form("hidden", [
        "  default: aws",
        "- name: region",
        "  type: enum",
        "  showWhen: { x: [azure] }",
        "  options: { _tag: FromOutput, block: regions, output: names }",
      ]),
      form("named", ["  required: true"]),
      withFields('<Form id="alias" inputsId="named">', [
        "- name: y",
        "  type: string",
        '  default: "{{ .outputs.named.x }}"',
      ]),
    ].join("\n\n")
    await withEngine(
      runbook,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        for (const id of ["defaults", "hidden"])
          expect(yield* rb.status(id)).toEqual({ _tag: "Idle" })
        for (const id of ["options", "described"])
          expect(yield* rb.status(id)).toEqual({ _tag: "Blocked", by: [waitingFor("regions")] })
        expect(yield* rb.status("alias")).toEqual({
          _tag: "Blocked",
          by: [waitingForValues("named")],
        })
      }),
    )
  })

  it("fills a default from the forms its block reads, the last with the field winning", async () => {
    const { script, seen } = recorder()
    const app = (id: string, name: string) =>
      withFields(`<Form id="${id}">`, ["- name: AppName", "  type: string", `  default: ${name}`])
    const runbook = [
      app("first", "shop"),
      app("second", "cart"),
      withFields('<Form id="naming" inputsId={["first", "second"]}>', [
        "- name: service",
        "  type: string",
        '  default: "{{ .AppName }}-service"',
      ]),
      '<Run id="deploy" command="record" inputsId="naming" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ service: "cart-service" }])
      }),
    )
  })

  it("waits, for a default that reads a waiting field of a form its block reads, on what that waits for, and its readers with it", async () => {
    const gives: Script = () => Stream.make({ _tag: "Output", key: "k", value: "v" })
    const { script, seen } = recorder()
    const runbook = [
      '<Run id="x" command="gives" outputs={["k"]} />',
      withFields('<Form id="f0">', [
        "- name: a",
        "  type: string",
        '  default: "{{ .outputs.x.k }}"',
      ]),
      withFields('<Form id="f1" inputsId={["f0"]}>', [
        "- name: b",
        "  type: string",
        '  default: "{{ .a }}-b"',
      ]),
      '<Run id="use" command="record" inputsId="f1" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { gives, record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const [waiting] = (yield* rb.fields("f1")) ?? []
        expect(waiting?.unresolved).toEqual(["Waits for x to run: the default reads its output k."])
        expect(waiting).not.toHaveProperty("resolvedValue")
        expect(yield* rb.status("use")).toEqual({ _tag: "Blocked", by: [waitingForValues("f1")] })
        yield* rb.run("x")
        yield* rb.wait("x")
        const [filled] = (yield* rb.fields("f1")) ?? []
        expect(filled?.resolvedValue).toEqual(shown("v-b"))
        expect(filled?.unresolved).toEqual([])
        yield* rb.run("use")
        yield* rb.wait("use")
        expect(seen).toEqual([{ b: "v-b" }])
      }),
    )
  })

  it("takes a map's default from an output's JSON, and keeps the map the person changed when the output moves", async () => {
    let ran = 0
    const reads: Script = () => {
      ran += 1
      const value = JSON.stringify({ app_dev: `${ran}111`, app_prod: `${ran}222` })
      return Stream.make({ _tag: "Output", key: "ids", value })
    }
    const { script, seen } = recorder()
    const runbook = [
      '<Run id="read_ids" command="reads" outputs={["ids"]} />',
      withFields('<Form id="ids">', [
        "- name: SubscriptionIds",
        "  type: map",
        '  default: "{{ .outputs.read_ids.ids }}"',
      ]),
      '<Run id="use" command="record" inputsId="ids" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { reads, record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("read_ids")
        yield* rb.wait("read_ids")
        const [read] = (yield* rb.fields("ids")) ?? []
        expect(read?.resolvedValue).toEqual(shown({ app_dev: "1111", app_prod: "1222" }))
        yield* rb.set("ids", { SubscriptionIds: { app_dev: "9999", app_prod: "1222" } })
        expect(yield* rb.run("ids")).toEqual({ _tag: "Submitted" })
        yield* rb.run("read_ids")
        yield* rb.wait("read_ids")
        const [kept] = (yield* rb.fields("ids")) ?? []
        expect(kept?.value).toEqual(shown({ app_dev: "9999", app_prod: "1222" }))
        yield* rb.run("use")
        yield* rb.wait("use")
        expect(seen).toEqual([{ SubscriptionIds: { app_dev: "9999", app_prod: "1222" } }])
      }),
    )
  })

  it("is the error of a default that reads a field with an error of a form its block reads, without its value", async () => {
    const runbook = [
      withFields('<Form id="f2">', [
        "- name: word",
        "  type: string",
        "  default: eight",
        "- name: count",
        "  type: int",
        '  default: "{{ .word }}"',
        "- name: named",
        "  type: string",
        '  default: "{{ .missing }}"',
      ]),
      withFields('<Form id="f3" inputsId={["f2"]}>', [
        "- name: counted",
        "  type: string",
        '  default: "{{ .count }}-x"',
        "- name: renamed",
        "  type: string",
        '  default: "{{ .named }}-x"',
      ]),
      '<Run id="use" command="ok" inputsId="f3" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const fields = (yield* rb.fields("f3")) ?? []
        expect(fields.map(({ name, error }) => [name, error])).toEqual([
          ["counted", 'The default reads "count", which has an error.'],
          ["renamed", 'The default reads "named", which has an error.'],
        ])
        expect(fields.map(({ resolvedValue }) => resolvedValue)).toEqual([undefined, undefined])
        expect(JSON.stringify(fields)).not.toContain("eight")
        expect(yield* rb.status("use")).toEqual({ _tag: "Blocked", by: [waitingForValues("f3")] })
      }),
    )
  })

  it("reads a field of its own form by `.inputs` without waiting on it, an empty one as empty", async () => {
    const { script, seen } = recorder()
    const runbook = [
      withFields('<Form id="config">', [
        "- name: Team",
        "  type: string",
        "- name: owner",
        "  type: string",
        '  default: "team-{{ .inputs.Team }}"',
      ]),
      '<Run id="deploy" command="record" inputsId="config" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ Team: "", owner: "team-" }])
      }),
    )
  })

  it("takes a field's options from an output once its block runs, and its readers wait until then", async () => {
    const lists: Script = () =>
      Stream.make({ _tag: "Output", key: "names", value: '["us-east-1", "eu-west-1"]' })
    const runbook = [
      '<Run id="regions" command="lists" outputs={["names"]} />',
      withFields('<Form id="config">', [
        "- name: region",
        "  type: enum",
        "  options: { _tag: FromOutput, block: regions, output: names }",
        "  default: eu-west-1",
      ]),
      '<Run id="deploy" command="ok" inputsId="config" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { lists, ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const [waiting] = (yield* rb.fields("config")) ?? []
        expect(waiting).not.toHaveProperty("options")
        expect(waiting?.unresolved).toEqual([
          "Waits for regions to run: the options are its output names.",
        ])
        expect(waiting?.optionsWaitFor).toEqual([blockId("regions")])
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [waitingForValues("config")],
        })
        yield* rb.run("regions")
        yield* rb.wait("regions")
        const [listed] = (yield* rb.fields("config")) ?? []
        expect(listed).toMatchObject({ options: ["us-east-1", "eu-west-1"], unresolved: [] })
        expect(listed).not.toHaveProperty("optionsWaitFor")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        const set = yield* rb.set("config", { region: "mars" })
        expect(set.errors).toEqual({ region: "Expected one of: us-east-1, eu-west-1." })
        yield* rb.close
        expect(
          fieldsChangedOf(yield* Fiber.join(recording), "config").map(([field]) => [
            field?.type === "enum" ? field.options : undefined,
            field?.error,
          ]),
        ).toEqual([
          [undefined, undefined],
          [["us-east-1", "eu-west-1"], undefined],
          [["us-east-1", "eu-west-1"], "Expected one of: us-east-1, eu-west-1."],
        ])
      }),
    )
  })

  it("shows each field's description as the tree the window walks, parsed as markdown, not MDX", async () => {
    const fields = await withEngine(
      withFields('<Form id="config">', [
        "- name: region",
        "  type: string",
        '  description: "Where to **deploy**, as <b>{region}</b>"',
        "- name: count",
        "  type: int",
      ]),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        return yield* rb.fields("config")
      }),
    )
    const text = (value: string) => ({ type: "text", value })
    expect(fields?.map((field) => field.description)).toEqual([
      {
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              text("Where to "),
              { type: "strong", children: [text("deploy")] },
              text(", as "),
              { type: "html", value: "<b>" },
              text("{region}"),
              { type: "html", value: "</b>" },
            ],
          },
        ],
      },
      { type: "root", children: [] },
    ])
  })

  it("refuses a form whose description nests too deep for the window to draw, naming the field", async () => {
    const quoted = (quotes: number) => `  description: "${"> ".repeat(quotes)}x"`
    await withEngine(
      withFields('<Form id="config">', [
        "- name: region",
        "  type: string",
        quoted(MAX_NESTING - 1),
        "- name: zone",
        "  type: string",
        quoted(MAX_NESTING - 2),
      ]),
      {},
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        const config = document.blocks[0]
        const errors = config?._tag === "Misconfigured" ? config.errors : []
        expect(errors.map((e) => [e.code, e.location.block?.id, e.message])).toEqual([
          [
            "badProp",
            "config",
            `The description of the field "region" is nested more than ${MAX_NESTING} levels deep. A description may nest its quotes and lists, and the parts inside them, at most ${MAX_NESTING} levels deep.`,
          ],
        ])
        const block = yield* rb.form("config")
        expect(block.status).toEqual({ _tag: "Misconfigured" })
        expect(block).not.toHaveProperty("fields")
      }),
    )
  })

  it("quotes a form output's names, its form's fields and the one nearest, cut and each control or invisible character named", async () => {
    const long = `${"x".repeat(200_000)}\\u202E`
    await withEngine(
      withFields(
        `<Publisher id="pick" outputs={{ "O\\u202EUT": "re\\u001bgio", LONG: "${long}" }}>`,
        ['- name: "re\\egion"', "  type: string", '- name: "zo\\u200Bne"', "  type: string"],
        "</Publisher>",
      ),
      {},
      Effect.gen(function* () {
        const view = yield* open
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        const pick = document.blocks[0]
        const errors = pick?._tag === "Misconfigured" ? pick.errors : []
        const fields = "Its fields: re<U+001B>gion, zo<U+200B>ne."
        expect(errors.map((e) => [e.code, e.message, e.suggestion])).toEqual([
          [
            "badProp",
            `The output "O<U+202E>UT" carries the field "re<U+001B>gio", which the form does not have. ${fields}`,
            "re<U+001B>gion",
          ],
          [
            "badProp",
            `The output "LONG" carries the field "${"x".repeat(60)}…", which the form does not have. ${fields}`,
            undefined,
          ],
        ])
      }),
    )
  })

  it("opens a runbook whose markdown prop nests deeper than any walk could go, with that prop as text only", async () => {
    // Past where a walk that takes a stack frame a level runs out of stack, in every runtime.
    const deep = `${"> ".repeat(60_000)}x`
    await withEngine(
      `<Note title="${deep}" description="Plain" />`,
      {},
      Effect.gen(function* () {
        const { blocks } = yield* (yield* commandsFor(yield* open)).document
        const note = blocks[0]?._tag === "Configured" ? blocks[0] : undefined
        expect(note?.props).toEqual({ title: deep, description: "Plain" })
        expect(note?.markdown).toEqual({
          description: {
            type: "root",
            children: [{ type: "paragraph", children: [{ type: "text", value: "Plain" }] }],
          },
        })
      }),
    )
    // Parsing 60,000 quotes takes about 1.5 s here and over 5 s on a busy CI runner.
  }, 30_000)

  it("refuses at load a form whose regex validation's pattern doesn't compile, quoting the pattern as written", async () => {
    await withEngine(
      withFields('<Form id="config">', [
        "- name: zip",
        "  type: string",
        "  validations:",
        "    - kind: regex",
        '      pattern: "[0-9"',
      ]),
      {},
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        const config = document.blocks[0]
        const errors = config?._tag === "Misconfigured" ? config.errors : []
        expect(errors.map((e) => [e.code, e.location.block?.id, e.message])).toEqual([
          [
            "badChildren",
            "config",
            `The YAML in <Form> isn't valid: the pattern "[0-9" isn't a valid regular expression (at 0.validations.0.pattern).`,
          ],
        ])
        expect(yield* rb.status("config")).toEqual({ _tag: "Misconfigured" })
      }),
    )
  })

  it("marks a value reviewed once an agent sets or confirms it, and logs each change once", async () => {
    await withEngine(
      CONFIG,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        expect(yield* asAgent(rb.set("config", { region: "eu-west-1" }))).toEqual({
          errors: {},
          rejected: {},
          unreviewed: ["count"],
          sequence: expect.any(Number),
        })
        expect((yield* rb.fields("config"))?.map((f) => [f.name, f.value, f.reviewed])).toEqual([
          ["region", shown("eu-west-1"), true],
          ["count", shown(3), false],
        ])
        yield* asAgent(rb.set("config", { region: "eu-west-1" }))

        const confirmed = yield* asAgent(rb.confirm("config"))
        expect(confirmed.map((f) => [f.name, f.value, f.reviewed])).toEqual([
          ["region", shown("eu-west-1"), true],
          ["count", shown(3), true],
        ])
        yield* asAgent(rb.confirm("config"))

        yield* rb.close
        const changes = fieldsChangedOf(yield* Fiber.join(recording), "config")
        expect(changes.map((fields) => fields.map((f) => f.reviewed))).toEqual([
          [false, false],
          [true, false],
          [true, true],
        ])
      }),
    )
  })

  it("needs input while a field is empty or invalid, and blocks the blocks that read it", async () => {
    const runbook = [
      withFields('<Form id="config">', [
        "- name: name",
        "  type: string",
        "  required: true",
        "- name: email",
        "  type: string",
        "  default: nope",
        "  validations: [{ kind: email }]",
        "- name: count",
        "  type: int",
        "  default: 3",
      ]),
      '<Run id="deploy" command="ok" inputsId={["config"]} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const blocked = { _tag: "Blocked", by: [waitingForValues("config")] } as const
        expect(yield* rb.status("config")).toEqual({
          _tag: "NeedsInput",
          fields: ["name", "email"],
        })
        expect(yield* rb.status("deploy")).toEqual(blocked)
        expect(yield* rb.run("deploy")).toEqual({ _tag: "Refused", reason: blocked })

        const entered = yield* rb.set("config", {
          name: "ada",
          email: "ada@example.com",
          count: "three",
        })
        expect(Object.keys(entered.errors)).toEqual(["count"])
        expect(entered.rejected).toEqual({})
        const count = (yield* rb.fields("config"))?.find((f) => f.name === "count")
        expect(count?.value).toEqual(shown("three"))
        expect(count?.error).toBeString()
        expect(yield* rb.status("config")).toEqual({ _tag: "NeedsInput", fields: ["count"] })
        expect(yield* rb.status("deploy")).toEqual(blocked)

        expect((yield* rb.set("config", { count: 4 })).errors).toEqual({})
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })
        expect(yield* rb.status("deploy")).toEqual(blocked)
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })

        yield* rb.set("config", { count: "three" })
        expect(yield* rb.status("deploy")).toEqual(blocked)
        yield* rb.set("config", { count: 4 })
        expect((yield* rb.run("deploy"))._tag).toBe("Started")
      }),
    )
  })

  it("refuses to run a task whose own form needs input, naming the fields", async () => {
    const ask = withFields(
      '<Ask id="ask" command="ok">',
      ["- name: target", "  type: string", "  required: true"],
      "</Ask>",
    )
    await withEngine(
      ask,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const needsInput = { _tag: "NeedsInput", fields: ["target"] } as const
        const view = yield* rb.task("ask")
        expect(view.status).toEqual(needsInput)
        expect(view.actions).toEqual(["setValues", "confirmValues"])
        expect(yield* rb.run("ask")).toEqual({ _tag: "Refused", reason: needsInput })

        yield* rb.set("ask", { target: "prod" })
        expect((yield* rb.block("ask")).actions).toEqual(["run", "setValues", "confirmValues"])
        expect((yield* rb.run("ask"))._tag).toBe("Started")
      }),
    )
  })

  it("says while only a block's own fields hold its run, a done task's too, and logs when that changes though its status and actions stay", async () => {
    const runbook = [
      withFields('<Form id="config">', ["- name: name", "  type: string", "  required: true"]),
      withFields(
        '<Ask id="ask" command="ok" inputsId={["config"]}>',
        ["- name: target", "  type: string", "  required: true"],
        "</Ask>",
      ),
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const held = (block: string) => Effect.map(rb.block(block), runNeedsInputOf)
        expect(yield* held("config")).toBe(true)
        expect((yield* rb.status("ask"))?._tag).toBe("Blocked")
        expect(yield* held("ask")).toBeUndefined()

        yield* rb.set("config", { name: "ada" })
        expect(yield* held("config")).toBeUndefined()
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("ask")).toEqual({ _tag: "NeedsInput", fields: ["target"] })
        expect(yield* held("ask")).toBe(true)
        yield* rb.set("ask", { target: "prod" })
        expect(yield* held("ask")).toBeUndefined()
        yield* rb.run("ask")
        yield* rb.wait("ask")

        yield* rb.set("ask", { target: "" })
        const done = yield* rb.task("ask")
        expect([done.status, done.actions, done.runNeedsInput]).toEqual([
          { _tag: "Done", outcome: "success" },
          ["reset", "setValues", "confirmValues"],
          true,
        ])

        const before = done.sequence
        if (before === undefined) throw new Error("The session logged no event before the change.")
        const recording = yield* rb.record
        yield* rb.set("config", { name: "" })
        expect(yield* held("ask")).toBeUndefined()
        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(
          events.flatMap(({ sequence, event }) =>
            sequence > before &&
            event._tag === "BlockActionsChanged" &&
            event.block === blockId("ask")
              ? [event.actions]
              : [],
          ),
        ).toEqual([["reset", "setValues", "confirmValues"]])
      }),
    )
  })

  it("says nothing of its own fields holding a done task that stays done: a reset is all it takes, as for a task with no fields", async () => {
    const fields = ["- name: target", "  type: string", "  required: true"]
    const runbook = [
      withFields('<Ask id="ask" command="ok">', fields, "</Ask>"),
      withFields('<KeptAsk id="kept" command="ok">', fields, "</KeptAsk>"),
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        for (const block of ["ask", "kept"]) {
          expect([block, runNeedsInputOf(yield* rb.block(block))]).toEqual([block, true])
          yield* rb.set(block, { target: "prod" })
          yield* rb.run(block)
          yield* rb.wait(block)
          yield* rb.set(block, { target: "" })
        }
        const [ask, kept] = [yield* rb.task("ask"), yield* rb.task("kept")]
        expect([ask.status, ask.runNeedsInput]).toEqual([
          { _tag: "Done", outcome: "success" },
          true,
        ])
        expect([kept.status, kept.actions, kept.runNeedsInput]).toEqual([
          { _tag: "Done", outcome: "success" },
          ["reset", "setValues", "confirmValues"],
          undefined,
        ])
        expect(yield* rb.run("kept")).toEqual({
          _tag: "Refused",
          reason: { _tag: "AlreadyDone" },
        })
      }),
    )
  })

  it("says nothing of a form nested in a task holding a run, as the form has no Submit of its own", async () => {
    const runbook = [
      '<Run id="deploy" command="ok">',
      withFields('<Form id="nested">', ["- name: region", "  type: string", "  required: true"]),
      "</Run>",
    ].join("\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const held = (block: string) => Effect.map(rb.block(block), runNeedsInputOf)
        expect((yield* rb.status("nested"))?._tag).toBe("NeedsInput")
        expect(yield* held("nested")).toBeUndefined()
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("nested"), capability: "values" }],
        })
        expect(yield* held("deploy")).toBeUndefined()
        expect((yield* rb.block("deploy")).actions).toEqual([])
        yield* rb.set("nested", { region: "eu-west-1" })
        expect(yield* held("nested")).toBeUndefined()
        expect((yield* rb.run("deploy"))._tag).toBe("Started")
      }),
    )
  })

  it("shows a task that gives values as Idle, Running, then Done when it is nested in a task", async () => {
    const gate = makeGate()
    const runbook = [
      '<Run id="deploy" command="ok">',
      withFields(
        '<Valued id="nested" command="gated">',
        ["- name: region", "  type: string", "  default: eu-west-1"],
        "</Valued>",
      ),
      "</Run>",
    ].join("\n")
    await withEngine(
      runbook,
      { ok, gated: gated(gate) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("nested")).toEqual({ _tag: "Idle" })
        yield* rb.run("nested")
        yield* Deferred.await(gate.taken)
        expect((yield* rb.status("nested"))?._tag).toBe("Running")
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("nested")
        expect(yield* rb.status("nested")).toEqual({ _tag: "Done", outcome: "success" })
      }),
    )
  })

  it("gives a task the values of the forms it reads, in order, then its own", async () => {
    const { script, seen } = recorder()
    const runbook = [
      CONFIG,
      withFields('<Form id="extra">', [
        "- name: region",
        "  type: string",
        "  default: eu-west-1",
        "- name: tier",
        "  type: string",
        "  default: gold",
      ]),
      withFields(
        '<Ask id="deploy" command="record" inputsId={["config", "extra"]}>',
        ["- name: tier", "  type: string", "  default: silver"],
        "</Ask>",
      ),
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.set("config", { count: 5 })
        yield* rb.run("config")
        yield* rb.set("extra", { region: "ap-south-1" })
        expect(yield* rb.run("deploy")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [{ _tag: "Unsubmitted", block: blockId("extra") }] },
        })
        yield* rb.run("extra")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ region: "ap-south-1", count: 5, tier: "silver" }])
      }),
    )
  })

  it("gives a task the values of a form nested in it after those of its inputsId forms", async () => {
    const { script, seen } = recorder()
    const runbook = [
      CONFIG,
      [
        '<Run id="deploy" command="record" inputsId={["config"]}>',
        withFields('<Form id="nested">', [
          "- name: region",
          "  type: string",
          "  default: eu-west-1",
        ]),
        "</Run>",
      ].join("\n"),
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        yield* rb.set("nested", { region: "ap-south-1" })
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([
          { region: "eu-west-1", count: 3 },
          { region: "ap-south-1", count: 3 },
        ])
      }),
    )
  })

  it("keeps a dependent's run when a form it read changes, and runs it again with the new values", async () => {
    const { script, seen } = recorder()
    const runbook = [
      CONFIG,
      '<Run id="deploy" command="record" inputsId={["config"]} outputs={["region"]} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        const done = { _tag: "Done", outcome: "success" } as const

        yield* rb.set("config", { region: "eu-west-1" })
        yield* rb.run("config")
        const after = yield* rb.task("deploy")
        expect(after.status).toEqual(done)
        expect(after.actions).toEqual(["run", "reset"])
        expect(after.outputs).toEqual({ region: shown("us-east-1") })

        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen.map((values) => values.region)).toEqual(["us-east-1", "eu-west-1"])
        expect((yield* rb.outputs).deploy).toEqual({ region: shown("eu-west-1") })

        yield* rb.set("config", { count: "many" })
        const invalid = yield* rb.task("deploy")
        expect(invalid.status).toEqual(done)
        expect(invalid.actions).toEqual(["reset"])
        expect(yield* rb.run("deploy")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [waitingForValues("config")] },
        })
      }),
    )
  })

  it("never shows a sensitive field's value in a view, a result or an event", async () => {
    const { script, seen } = recorder()
    const runbook = [
      withFields('<Form id="config">', [
        "- name: token",
        "  type: string",
        "  sensitive: true",
        "  default: default-s3cret@example.com",
        "  validations: [{ kind: email }]",
        "- name: region",
        "  type: string",
        "  default: us-east-1",
      ]),
      '<Run id="deploy" command="record" inputsId={["config"]} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("config")
        const review = yield* asAgent(rb.run("deploy"))
        expect(review._tag === "Refused" && review.reason._tag).toBe("NeedsReview")

        const invalid = yield* rb.set("config", { token: "typed-s3cret" })
        expect(Object.keys(invalid.errors)).toEqual(["token"])
        const valid = yield* rb.set("config", { token: "typed-s3cret@example.com" })
        const confirmed = yield* asAgent(rb.confirm("config"))
        const token = confirmed.find((f) => f.name === "token")
        expect(token?.value).toEqual({ _tag: "Hidden" })
        expect(token).not.toHaveProperty("default")

        yield* rb.run("config")
        expect((yield* rb.outputs).config?.token).toEqual({ _tag: "Hidden" })
        yield* asAgent(rb.run("deploy"))
        yield* rb.wait("deploy")
        expect(seen.map((values) => values.token)).toEqual(["typed-s3cret@example.com"])

        const views = [yield* rb.view, yield* rb.block("config"), yield* rb.block("deploy")]
        yield* rb.close
        const events = yield* Fiber.join(recording)
        const everything = JSON.stringify([review, invalid, valid, confirmed, views, events])
        expect(everything).toContain("us-east-1")
        expect(everything).not.toContain("s3cret")
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("makes an agent's run or submit wait until the agent has set or confirmed every field it reads", async () => {
    const runbook = [
      CONFIG,
      '<Run id="deploy" command="ok" inputsId={["config"]} />',
      withFields(
        '<Ask id="ask" command="ok">',
        ["- name: target", "  type: string", "  default: prod"],
        "</Ask>",
      ),
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("config")
        const first = yield* asAgent(rb.run("deploy"))
        expect(first).toMatchObject({
          _tag: "Refused",
          reason: { _tag: "NeedsReview", form: "config", unreviewed: ["region", "count"] },
        })
        expect(first._tag === "Refused" && first.reason).toHaveProperty("fields", [
          ...((yield* rb.fields("config")) ?? []),
        ])
        expect(yield* asAgent(rb.run("ask"))).toMatchObject({
          _tag: "Refused",
          reason: { _tag: "NeedsReview", form: "ask", unreviewed: ["target"] },
        })
        expect(yield* asAgent(rb.run("config"))).toMatchObject({
          _tag: "Refused",
          reason: { _tag: "NeedsReview", form: "config", unreviewed: ["region", "count"] },
        })

        expect((yield* rb.run("deploy"))._tag).toBe("Started")
        yield* rb.wait("deploy")

        const set = yield* rb.set("config", { region: "eu-west-1" })
        expect(set.unreviewed).toEqual(["region", "count"])
        expect(yield* asAgent(rb.run("deploy"))).toMatchObject({
          _tag: "Refused",
          reason: { _tag: "NeedsReview", form: "config", unreviewed: ["region", "count"] },
        })
        yield* asAgent(rb.confirm("config"))
        expect((yield* asAgent(rb.run("deploy")))._tag).toBe("Started")
        yield* rb.wait("deploy")
        expect(yield* asAgent(rb.run("config"))).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("config")).toEqual({ _tag: "Done", outcome: "success" })
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("makes an agent's run whose env reads a form wait for review, as a script that read it did", async () => {
    await withEngine(
      `${CONFIG}\n\n<Run id="deploy" command="ok" inputsId={["config"]} env={{ REGION: "{{ .inputs.region }}" }} />`,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("config")
        expect(yield* asAgent(rb.run("deploy"))).toMatchObject({
          _tag: "Refused",
          reason: { _tag: "NeedsReview", form: "config", unreviewed: ["region", "count"] },
        })
        yield* asAgent(rb.confirm("config"))
        expect((yield* asAgent(rb.run("deploy")))._tag).toBe("Started")
        expect(statusOf((yield* rb.wait("deploy")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("rejects values for fields a form lacks or nobody may change, and enters the rest", async () => {
    const runbook = withFields('<Form id="config">', [
      "- name: region",
      "  type: string",
      "  default: us-east-1",
      "- name: account",
      "  type: string",
      '  default: "123"',
      "  locked: true",
      "- name: internal",
      "  type: string",
      "  default: kept",
      "  hidden: true",
    ])
    const { script, seen } = recorder()
    await withEngine(
      `${runbook}\n\n<Run id="deploy" command="record" inputsId={["config"]} />`,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const result = yield* asAgent(
          rb.set("config", {
            regin: "eu-west-1",
            region: "eu-west-2",
            account: "456",
            internal: "changed",
          }),
        )
        expect(Object.keys(result.rejected).sort()).toEqual(["account", "internal", "regin"])
        expect(result.rejected.regin).toContain('"region"')
        expect(result.unreviewed).toEqual([])
        const fields = (yield* rb.fields("config")) ?? []
        expect(fields.map((f) => [f.name, f.value, f.readOnly, f.reviewed])).toEqual([
          ["region", shown("eu-west-2"), undefined, true],
          ["account", shown("123"), "locked", true],
        ])

        yield* rb.run("config")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ region: "eu-west-2", account: "123", internal: "kept" }])
      }),
    )
  })

  it("does not ask for a field its showWhen hides, and gives a task its default", async () => {
    const { script, seen } = recorder()
    const runbook = [
      withFields('<Form id="config">', [
        "- name: mode",
        "  type: enum",
        "  options: { _tag: Listed, values: [standard, custom] }",
        "  default: standard",
        "- name: endpoint",
        "  type: string",
        "  required: true",
        "  showWhen: { mode: [custom] }",
      ]),
      '<Run id="deploy" command="record" inputsId={["config"]} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const names = Effect.map(rb.fields("config"), (fields) => fields?.map((f) => f.name))
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })
        expect(yield* names).toEqual(["mode"])

        yield* rb.set("config", { mode: "custom" })
        expect(yield* rb.status("config")).toEqual({ _tag: "NeedsInput", fields: ["endpoint"] })
        expect(yield* names).toEqual(["mode", "endpoint"])
        yield* rb.set("config", { endpoint: "https://example.com" })
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })

        yield* rb.set("config", { mode: "standard" })
        yield* rb.run("config")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ mode: "standard", endpoint: "" }])
      }),
    )
  })

  it("makes each problem a form's fields fail with an error of its own, one in a file at its place there", async () => {
    await withEngine(
      '# Broken\n\n<BadForm id="broken" />',
      {},
      Effect.gen(function* () {
        const view = yield* open
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        const broken = document.blocks[0]
        const errors = broken?._tag === "Misconfigured" ? broken.errors : []
        expect(errors.map(({ code, message, location }) => ({ code, message, location }))).toEqual([
          {
            code: "badProp",
            message: "There is no boilerplate.yml at ./gone.",
            location: {
              file: "/rb/runbook.mdx",
              span: { start: { line: 3, column: 1 }, end: { line: 3, column: 24 } },
              block: { tag: "BadForm", id: "broken" },
              prop: "path",
            },
          },
          {
            code: "badProp",
            message: "The YAML in vpc/boilerplate.yml isn't valid: a key appears twice.",
            location: {
              file: "/rb/vpc/boilerplate.yml",
              span: { start: { line: 4, column: 5 }, end: { line: 5, column: 1 } },
              block: { tag: "BadForm", id: "broken" },
              prop: "path",
            },
          },
        ])
      }),
    )
  })

  it("lists what else is wrong with a form beside a wrong prop, and not that the wrong prop is missing", async () => {
    await withEngine(
      '<NeedsFile id="a" file={5} />\n\n<NeedsFile id="b" />',
      {},
      Effect.gen(function* () {
        const view = yield* open
        const { blocks } = yield* (yield* Engine).getDocument({ session: view.session })
        const messages = blocks.map((block) =>
          block._tag === "Misconfigured" ? block.errors.map(({ message }) => message) : [],
        )
        expect(messages[0]).toEqual([
          "the `file` prop of <NeedsFile>: Expected string",
          "Its title is wrong.",
        ])
        expect(messages[1]).toEqual(["Name its file.", "Its title is wrong."])
      }),
    )
  })

  it("lists no fault of a form that only the wrong prop's absence causes, though it names no prop", async () => {
    await withEngine(
      '<Captioned id="a" caption={5} />\n\n<Captioned id="b" />\n\n<Captioned id="c" caption="ok" />',
      {},
      Effect.gen(function* () {
        const view = yield* open
        const { blocks } = yield* (yield* Engine).getDocument({ session: view.session })
        const messages = blocks.map((block) =>
          block._tag === "Misconfigured" ? block.errors.map(({ message }) => message) : [],
        )
        expect(messages).toEqual([
          ["the `caption` prop of <Captioned>: Expected string"],
          [expect.stringContaining("nested more than")],
          [],
        ])
      }),
    )
  })

  it("holds no values for a form whose fields cannot be read", async () => {
    await withEngine(
      '<BadForm id="broken" />\n\n<Run id="deploy" command="ok" inputsId={["broken"]} />',
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const view = yield* rb.form("broken")
        expect(view.status).toEqual({ _tag: "Misconfigured" })
        expect(view.actions).toEqual([])
        expect(view).not.toHaveProperty("fields")
        expect(yield* rb.run("broken")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Misconfigured" },
        })
        const result = yield* rb.set("broken", { region: "eu-west-1" })
        expect(result.rejected.region).toContain("There is no boilerplate.yml at ./gone.")
        const engine = yield* Engine
        const { session } = yield* rb.view
        const parts = yield* engine.setValues({
          session,
          block: blockId("broken"),
          values: { region: "eu-west-1" },
          parts: { bucket: [{ key: "inputs.region", value: "eu" }] },
        })
        expect(Object.keys(parts.rejected)).toEqual(["region", "bucket"])
        expect(parts.rejected.bucket).toBe(result.rejected.region)
        expect(yield* rb.confirm("broken")).toEqual([])
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [waitingForValues("broken")],
        })
      }),
    )
  })

  it("submits a valid form, which stays done and publishes its outputs while it is valid", async () => {
    const ship = "ship {{ .outputs.config.region }}"
    const runbook = [
      withFields('<Form id="config">', [
        "- name: region",
        "  type: string",
        "  default: us-east-1",
        "- name: name",
        "  type: string",
        "  required: true",
      ]),
      `<Run id="ship" command="${ship}" />`,
      '<Run id="read" command="ok" inputsId={["config"]} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok, [ship]: ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const done = { _tag: "Done", outcome: "success" } as const
        const waitingForConfig = { _tag: "Blocked", by: [waitingFor("config")] } as const
        expect((yield* rb.block("config")).actions).toEqual(["setValues", "confirmValues"])
        expect(yield* rb.run("config")).toEqual({
          _tag: "Refused",
          reason: { _tag: "NeedsInput", fields: ["name"] },
        })

        yield* rb.set("config", { name: "ada" })
        const readsConfig = { _tag: "Blocked", by: [waitingForValues("config")] } as const
        expect(yield* rb.status("read")).toEqual(readsConfig)
        expect(yield* rb.status("ship")).toEqual(waitingForConfig)
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("read")).toEqual({ _tag: "Idle" })
        const submitted = yield* rb.form("config")
        expect(submitted.status).toEqual(done)
        expect(submitted.actions).toEqual(["run", "reset", "setValues", "confirmValues"])
        expect(submitted.outputs).toEqual({ region: shown("us-east-1"), name: shown("ada") })
        expect(yield* rb.status("ship")).toEqual({ _tag: "Idle" })

        yield* rb.set("config", { region: "eu-west-1" })
        expect(yield* rb.status("config")).toEqual(done)
        yield* rb.set("config", { name: "" })
        expect(yield* rb.status("config")).toEqual({ _tag: "NeedsInput", fields: ["name"] })
        expect(yield* rb.outputs).toEqual({})
        expect(yield* rb.status("ship")).toEqual(waitingForConfig)
        expect(yield* rb.status("read")).toEqual(readsConfig)
        yield* rb.set("config", { name: "bob" })
        expect(yield* rb.outputs).toEqual({
          config: { region: shown("eu-west-1"), name: shown("bob") },
        })

        yield* rb.reset("config")
        const reset = yield* rb.form("config")
        expect([reset.status, reset.outputs]).toEqual([{ _tag: "Idle" }, {}])
        expect(reset.fields?.map((f) => f.value)).toEqual([shown("eu-west-1"), shown("bob")])
        expect(yield* rb.status("ship")).toEqual(waitingForConfig)
        expect(yield* rb.status("read")).toEqual({ _tag: "Idle" })

        yield* rb.close
        const events = yield* Fiber.join(recording)
        const lifecycle = events.flatMap(
          ({ event }): Array<string | Record<string, OutputView>> => {
            if (!("block" in event) || event.block !== blockId("config")) return []
            if (event._tag === "BlockStatusChanged") return [event.status._tag]
            if (event._tag === "OutputsPublished") return [event.outputs]
            return event._tag === "OutputsWithdrawn" ? ["withdrawn"] : []
          },
        )
        expect(lifecycle).toEqual([
          "Blocked",
          "NeedsInput",
          "Idle",
          { region: shown("us-east-1"), name: shown("ada") },
          "Done",
          { region: shown("eu-west-1"), name: shown("ada") },
          "withdrawn",
          "NeedsInput",
          { region: shown("eu-west-1"), name: shown("bob") },
          "Done",
          "withdrawn",
          "Idle",
        ])
      }),
    )
  })

  it("takes back the review of each field a person sets, equal or not, and of no other", async () => {
    await withEngine(
      `${CONFIG}\n\n<Run id="deploy" command="ok" inputsId={["config"]} />`,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("config")
        const reviewed = Effect.map(rb.fields("config"), (fields) =>
          fields?.map((f) => [f.name, f.reviewed]),
        )
        yield* asAgent(rb.confirm("config"))
        expect((yield* rb.set("config", { region: "us-east-1", count: 3 })).unreviewed).toEqual([
          "region",
          "count",
        ])
        yield* asAgent(rb.confirm("config"))
        expect((yield* rb.set("config", { region: "eu-west-1" })).unreviewed).toEqual(["region"])
        expect(yield* reviewed).toEqual([
          ["region", false],
          ["count", true],
        ])
        yield* rb.confirm("config")
        expect(yield* asAgent(rb.run("deploy"))).toMatchObject({
          _tag: "Refused",
          reason: { _tag: "NeedsReview", form: "config", unreviewed: ["region"] },
        })
        expect((yield* asAgent(rb.set("config", { region: "eu-west-1" }))).unreviewed).toEqual([])
        expect((yield* asAgent(rb.run("deploy")))._tag).toBe("Started")
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("holds no value for an empty field, and gives a task what a template prints for one", async () => {
    const { script, seen } = recorder()
    const runbook = [
      withFields('<Form id="config">', [
        "- name: port",
        "  type: int",
        "- name: zone",
        "  type: enum",
        "  options: { _tag: Listed, values: [a, b] }",
        "- name: note",
        "  type: string",
        "- name: suffix",
        "  type: string",
        '  default: ""',
        "- name: tags",
        "  type: list",
        "- name: labels",
        "  type: map",
        "- name: enabled",
        "  type: bool",
      ]),
      '<Run id="deploy" command="record" inputsId={["config"]} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const values = Effect.map(rb.fields("config"), (fields) =>
          Object.fromEntries((fields ?? []).flatMap((f) => (f.value ? [[f.name, f.value]] : []))),
        )
        expect(yield* values).toEqual({ suffix: shown(""), enabled: shown(false) })
        yield* rb.set("config", { port: 8080, zone: "b" })
        expect(yield* values).toMatchObject({ port: shown(8080), zone: shown("b") })
        yield* rb.set("config", { port: "", zone: "" })
        expect(yield* values).toEqual({ suffix: shown(""), enabled: shown(false) })

        yield* rb.run("config")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        const empty = { port: "", zone: "", note: "", suffix: "", tags: [], labels: {} }
        expect(seen).toEqual([{ ...empty, enabled: false }])
        expect((yield* rb.form("config")).outputs).toEqual({
          port: shown(""),
          zone: shown(""),
          note: shown(""),
          suffix: shown(""),
          tags: shown("[]"),
          labels: shown("{}"),
          enabled: shown("false"),
        })
      }),
    )
  })

  const envRecorder = () => {
    const envs: Array<Record<string, string>> = []
    const script: Script = (input) =>
      Stream.fromEffectDrain(
        Effect.sync(() =>
          envs.push(
            Object.fromEntries(
              Object.entries(input.env).map(([name, value]) => [name, Redacted.value(value)]),
            ),
          ),
        ),
      )
    return { script, envs }
  }
  const emptyInput = (block: string, input: string) =>
    ({ _tag: "EmptyInput", block: blockId(block), input }) as const

  it("waits for each input its env reads to have a value, an empty field counting as none, unless it has a default", async () => {
    const { script, envs } = envRecorder()
    const runbook = [
      withFields('<Form id="config">', [
        "- name: id",
        "  type: string",
        "- name: suffix",
        "  type: string",
        '  default: ""',
        "- name: unread",
        "  type: string",
      ]),
      '<Run id="deploy" command="record" inputsId={["config"]} env={{ ID: "{{ .inputs.id }}", SUFFIX: "{{ .inputs.suffix }}" }} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const blocked = { _tag: "Blocked", by: [emptyInput("config", "id")] } as const
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })
        expect(yield* rb.status("deploy")).toEqual(blocked)
        expect(yield* rb.run("deploy")).toEqual({ _tag: "Refused", reason: blocked })

        yield* rb.set("config", { id: "i-123" })
        yield* rb.run("config")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        expect((yield* rb.run("deploy"))._tag).toBe("Started")
        yield* rb.wait("deploy")
        expect(envs.map(({ ID, SUFFIX }) => ({ ID, SUFFIX }))).toEqual([
          { ID: "i-123", SUFFIX: "" },
        ])

        yield* rb.set("config", { id: "" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* rb.run("deploy")).toEqual({ _tag: "Refused", reason: blocked })
      }),
    )
  })

  it("waits for a map field's key it reads, though the map has a default, but not for a field its form hides, nor twice for a field with an error", async () => {
    const { script, envs } = envRecorder()
    const runbook = [
      withFields('<Form id="config">', [
        "- name: tags",
        "  type: map",
        "  default: {}",
        "- name: method",
        "  type: enum",
        "  options: { _tag: Listed, values: [email, slack] }",
        "  default: email",
        "- name: channel",
        "  type: string",
        "  showWhen: { method: [slack] }",
        "- name: region",
        "  type: string",
        "  required: true",
      ]),
      '<Run id="deploy" command="record" inputsId={["config"]} env={{ ENV: "{{ .inputs.tags.env }}", CHANNEL: "{{ .inputs.channel }}", REGION: "{{ .inputs.region }}" }} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [waitingForValues("config"), emptyInput("config", "tags.env")],
        })
        yield* rb.set("config", { region: "eu-west-1", tags: { team: "infra" } })
        yield* rb.run("config")
        const keyEmpty = { _tag: "Blocked", by: [emptyInput("config", "tags.env")] } as const
        expect(yield* rb.status("deploy")).toEqual(keyEmpty)
        yield* rb.set("config", { tags: { env: "" } })
        expect(yield* rb.status("deploy")).toEqual(keyEmpty)
        yield* rb.set("config", { tags: { env: "prod" } })
        expect((yield* rb.run("deploy"))._tag).toBe("Started")
        yield* rb.wait("deploy")
        expect(envs.map(({ ENV, CHANNEL, REGION }) => ({ ENV, CHANNEL, REGION }))).toEqual([
          { ENV: "prod", CHANNEL: "", REGION: "eu-west-1" },
        ])
        yield* rb.set("config", { method: "slack" })
        expect(yield* rb.run("deploy")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [emptyInput("config", "channel")] },
        })
      }),
    )
  })

  it("waits on the form that gives an input it reads: of those it reads, the last with the field", async () => {
    const { script, envs } = envRecorder()
    const runbook = [
      withFields('<Form id="first">', ["- name: id", "  type: string", "  default: from-first"]),
      withFields('<Form id="second">', ["- name: id", "  type: string"]),
      '<Run id="deploy" command="record" inputsId={["first", "second"]} env={{ ID: "{{ .inputs.id }}" }} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [emptyInput("second", "id")],
        })
        yield* rb.set("second", { id: "from-second" })
        yield* rb.run("second")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(envs.map(({ ID }) => ID)).toEqual(["from-second"])
      }),
    )
  })

  it("waits on an earlier form it reads that has the field, past a later one that has none", async () => {
    const { script, envs } = envRecorder()
    const runbook = [
      withFields('<Form id="first">', ["- name: id", "  type: string"]),
      withFields('<Form id="second">', ["- name: other", "  type: string"]),
      '<Run id="deploy" command="record" inputsId={["first", "second"]} env={{ ID: "{{ .inputs.id }}" }} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [emptyInput("first", "id")],
        })
        yield* rb.set("first", { id: "from-first" })
        yield* rb.run("first")
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(envs.map(({ ID }) => ID)).toEqual(["from-first"])
      }),
    )
  })

  it("lists once an error a block earns twice with the same words at the same place", async () => {
    const runbook = [
      CONFIG,
      '<Run id="deploy" command="record" inputsId={["config", "nope", "nope"]} />',
      '<Run id="again" command="record" inputsId={["config", "nope", "nope"]} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const [, ...runs] = (yield* rb.document).blocks
        expect(
          runs.map((run) =>
            run._tag === "Misconfigured" ? run.errors.map((e) => e.location.block?.id) : [],
          ),
        ).toEqual([["deploy"], ["again"]])
      }),
    )
  })

  it("reads the front matter of a runbook that starts with a byte order mark", async () => {
    const marked = (frontMatter: string): string => `\uFEFF---\n${frontMatter}\n---\n\n# Deploy\n`
    await withEngine(
      marked("title: Ship it"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        expect((yield* rb.document).title).toBe("Ship it")
      }),
    )
    await withEngine(
      marked('runbooks: ">= 99"'),
      {},
      Effect.gen(function* () {
        const result = yield* (yield* Engine).openSession({ path: RUNBOOK })
        expect(result).toMatchObject({
          _tag: "Invalid",
          errors: [{ code: "versionRequired", location: { span: { start: { line: 2 } } } }],
        })
      }),
    )
  })

  it("refuses at open a block that reads a key of a field that isn't a map, which no value could give, at the prop that reads it", async () => {
    const runbook = [
      withFields('<Form id="config">', [
        "- name: region",
        "  type: string",
        "  default: us-east-1",
        "- name: zones",
        "  type: list",
        "  default: [a]",
        "- name: tags",
        "  type: map",
        "  default: { env: prod }",
      ]),
      '<Run id="deploy" command="record" inputsId={["config"]} env={{ REGION: "{{ .inputs.region.name }}", ZONE: "{{ .inputs.zones.first }}", ENV: "{{ .inputs.tags.env }}" }} />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: envRecorder().script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Misconfigured" })
        const deploy = (yield* rb.document).blocks[1]
        const errors = deploy?._tag === "Misconfigured" ? deploy.errors : []
        expect(
          errors.map((e) => [e.code, e.location.block?.id, e.location.prop, e.location.span.start]),
        ).toEqual([
          ["badProp", "deploy", "env", { line: 15, column: 57 }],
          ["badProp", "deploy", "env", { line: 15, column: 57 }],
        ])
        expect(errors.map((e) => e.message)).toEqual([
          expect.stringMatching(
            /\{\{ \.inputs\.region\.name \}\}.*region is a string field of <Form id="config">.*only a map field has keys.*\{\{ \.inputs\.region \}\}/,
          ),
          expect.stringMatching(
            /\{\{ \.inputs\.zones\.first \}\}.*zones is a list field of <Form id="config">.*only a map field has keys.*\{\{ \.inputs\.zones \}\}/,
          ),
        ])
      }),
    )
  })

  describe("a read of a key, in a block that names two forms that both have the field", () => {
    const owner = (id: string, type: "map" | "string") =>
      withFields(`<Form id="${id}">`, [
        "- name: Owner",
        `  type: ${type}`,
        type === "map" ? "  default: { name: ana }" : "  default: ana",
      ])
    const FORMS = [owner("fa", "map"), owner("fb", "string")]
    const READ = 'env={{ X: "{{ .inputs.Owner.name }}" }}'
    const inheriting = (named: string) =>
      withFields(
        `<Inheriting id="block" command="record" inputsId={${named}} ${READ}>`,
        ["- name: Owner", "  type: string"],
        "</Inheriting>",
      )
    const command = (named: string) =>
      `<Run id="block" command="record" inputsId={${named}} ${READ} />`
    const errorsOf = (block: string) =>
      withEngine(
        [...FORMS, block].join("\n\n"),
        { record: ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          const read = (yield* rb.document).blocks[FORMS.length]
          return read?._tag === "Misconfigured" ? read.errors : []
        }),
      )
    const refusals = (errors: Awaited<ReturnType<typeof errorsOf>>) =>
      errors.map((e) => [
        e.code,
        /Owner is a string field of <Form id="(\w+)">/.exec(e.message)?.[1],
      ])

    it("is checked against the last form a task whose own form inherits names, not the first", async () => {
      expect(refusals(await errorsOf(inheriting('["fa", "fb"]')))).toEqual([["badProp", "fb"]])
    })

    it("is accepted when the last form a task whose own form inherits names has Owner as a map", async () => {
      expect(await errorsOf(inheriting('["fb", "fa"]'))).toEqual([])
    })

    it("is checked against the last form a block with no form of its own names, not the first", async () => {
      expect(refusals(await errorsOf(command('["fa", "fb"]')))).toEqual([["badProp", "fb"]])
    })

    it("is accepted when the last form a block with no form of its own names has Owner as a map", async () => {
      expect(await errorsOf(command('["fb", "fa"]'))).toEqual([])
    })
  })

  it("quotes at most 60 characters of each name a key of a field that isn't a map is refused with", async () => {
    const [form, run, field] = ["f", "r", "n"].map((letter) => letter.repeat(100))
    const key = "k".repeat(30_000)
    const runbook = [
      withFields(`<Form id="${form}">`, [`- name: ${field}`, "  type: string"]),
      `<Run id="${run}" command="record" inputsId={["${form}"]} env={{ V: "{{ .inputs.${field}.${key} }}" }} />`,
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const block = (yield* rb.document).blocks[1]
        const errors = block?._tag === "Misconfigured" ? block.errors : []
        expect(errors.map((e) => e.code)).toEqual(["badProp"])
        const message = errors[0]?.message ?? ""
        expect(message.length).toBeLessThan(1_000)
        const cut = (letter: string) => `${letter.repeat(60)}…`
        expect(message).toContain(`{{ .inputs.${cut("n")}.${cut("k")} }}`)
        expect(message).toContain(`${cut("n")} is a string field of <Form id="${cut("f")}">`)
        expect(message).toContain(`<Run id="${cut("r")}">`)
        expect(message).toContain(
          `Read {{ .inputs.${cut("n")} }}, or make ${cut("n")} a map field.`,
        )
        expect(errors[0]?.location.block?.id).toBe(cut("r"))
      }),
    )
  })

  it("checks each form once for all the inputs a block reads, not once for each", async () => {
    const checksFor = async (reads: number) => {
      const names = Array.from({ length: reads }, (_, n) => `F${n}`)
      const env = names.map((name) => `${name}: "{{ .inputs.${name} }}"`).join(", ")
      const runbook = [
        withFields(
          '<Form id="config">',
          names.flatMap((name) => [`- name: ${name}`, "  type: string"]),
        ),
        `<Run id="deploy" command="record" inputsId={["config"]} env={{ ${env} }} />`,
      ].join("\n\n")
      const checks = spyOn(showWhenModule, "showsOf")
      try {
        return await withEngine(
          runbook,
          { record: ok },
          Effect.gen(function* () {
            const rb = yield* commandsFor(yield* open)
            yield* rb.trust
            const status = yield* rb.status("deploy")
            const waits = status._tag === "Blocked" ? status.by : []
            return {
              checks: checks.mock.calls.length,
              emptyInputs: waits.filter(({ _tag }) => _tag === "EmptyInput").length,
            }
          }),
        )
      } finally {
        checks.mockRestore()
      }
    }
    const few = await checksFor(10)
    const many = await checksFor(100)
    expect([few.emptyInputs, many.emptyInputs]).toEqual([10, 100])
    expect(many.checks).toBe(few.checks)
  })

  it("waits for each input its env reads in its own form, naming itself", async () => {
    const { script, envs } = envRecorder()
    const ask = withFields(
      '<Ask id="ask" command="record" env={{ TARGET: "{{ .inputs.target }}" }}>',
      ["- name: target", "  type: string"],
      "</Ask>",
    )
    await withEngine(
      ask,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("ask")).toEqual({
          _tag: "Blocked",
          by: [emptyInput("ask", "target")],
        })
        yield* rb.set("ask", { target: "prod" })
        yield* rb.run("ask")
        yield* rb.wait("ask")
        expect(envs.map(({ TARGET }) => TARGET)).toEqual(["prod"])
      }),
    )
  })

  it("lets a form whose title reads its own field be submitted with the field empty", async () => {
    const config = withFields('<Form id="config" title="Settings for {{ .inputs.id }}">', [
      "- name: id",
      "  type: string",
    ])
    await withEngine(
      config,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("config")).toEqual({ _tag: "Done", outcome: "success" })
      }),
    )
  })

  it("runs a task whose title and description alone read an empty input", async () => {
    const runbook = [
      withFields('<Form id="config">', ["- name: id", "  type: string"]),
      '<Run id="deploy" command="ok" inputsId="config" title="Deploy {{ .inputs.id }}" description="To {{ .inputs.id }}" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect((yield* rb.run("deploy"))._tag).toBe("Started")
      }),
    )
  })

  const PLAIN = (name: string) => [`- name: ${name}`, "  type: string", "  default: none"]

  it("reads a form's default and a typed value that read each other to an end", async () => {
    await withEngine(
      [
        withFields(`<Form id="b">`, PLAIN("b")),
        withFields(`<Form id="a" inputsId="b">`, [
          "- name: a",
          "  type: string",
          `  default: "{{ .b }}"`,
        ]),
      ].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.set("b", { b: "{{ .outputs.a.a }}" })
        expect(yield* rb.run("b")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("a")).toEqual({ _tag: "Blocked", by: [waitingForValues("b")] })
        const fields = [...((yield* rb.fields("a")) ?? []), ...((yield* rb.fields("b")) ?? [])]
        expect(fields.map(({ name, unresolved }) => [name, unresolved])).toEqual([
          ["a", ["Waits for a to run: the default reads its output a."]],
          ["b", ["Waits for a to run: the value reads its output a."]],
        ])
      }),
    )
  })

  it("reads a loop of forms whose typed values read each other's outputs to an end", async () => {
    const read = (id: string, targets: ReadonlyArray<string>) =>
      `${id}:${targets.map((target) => `{{ .outputs.${target}.x }}`).join(",")}`
    await withEngine(
      ["a", "b", "c"].map((id) => withFields(`<Form id="${id}">`, PLAIN("x"))).join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.set("a", { x: read("a", ["b"]) })
        yield* rb.set("b", { x: read("b", ["a", "c"]) })
        yield* rb.set("c", { x: read("c", ["b"]) })
        expect(yield* rb.run("b")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.run("c")).toEqual({ _tag: "Submitted" })
        const [b] = (yield* rb.fields("b")) ?? []
        expect(b?.unresolved).toEqual([
          "Waits for a to run: the value reads its output x.",
          "Waits for c to run: the value reads its output x.",
        ])
        const [c] = (yield* rb.fields("c")) ?? []
        expect(c?.unresolved).toEqual([
          "Waits for a to run: the value reads its output x.",
          "Waits for b to run: the value reads its output x.",
        ])
      }),
    )
  })

  const LINKS = {
    fields: (i: number) => `{{ .v${i - 1}_0 }}{{ .v${i - 1}_1 }}`,
    outputs: (i: number) =>
      `{{ .outputs.f${i - 1}.v${i - 1}_0 }}{{ .outputs.f${i - 1}.v${i - 1}_1 }}`,
  } as const

  const chain = (depth: number, by: keyof typeof LINKS, first = (j: number) => `x${j}`) =>
    Array.from({ length: depth }, (_, i) =>
      withFields(
        i === 0 || by === "outputs"
          ? `<Form id="f${i}">`
          : `<Form id="f${i}" inputsId={["f${i - 1}"]}>`,
        [0, 1].flatMap((j) => [
          `- name: v${i}_${j}`,
          "  type: string",
          `  default: "${i === 0 ? first(j) : LINKS[by](i)}"`,
        ]),
      ),
    ).join("\n\n")
  const openChain = async (depth: number, by: keyof typeof LINKS) => {
    const runbook = chain(depth, by)
    let read = 0
    const first = await withEngine(
      runbook,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        if (by === "outputs")
          for (let i = 0; i < depth - 1; i++)
            expect(yield* rb.run(`f${i}`)).toEqual({ _tag: "Submitted" })
        const [field] = (yield* rb.fields(`f${depth - 1}`)) ?? []
        yield* rb.close
        return field
      }).pipe(
        Effect.provideService(SessionWork, {
          ...SessionWork.defaultValue(),
          read: () => {
            read++
          },
        }),
      ),
    )
    expect(first?.resolvedValue).toEqual(shown("x0x1".repeat(2 ** (depth - 2))))
    return read
  }

  // These count the reads, not the time taken: a busy CI runner can slow one side of a timed ratio past its bound.
  it("reads a chain of forms whose defaults read the form before in work that grows with its length, not exponentially", async () => {
    // Read afresh, the 8-form chain reads about 270 times the 4-form one's, and the 12-form one runs for minutes.
    expect((await openChain(8, "fields")) / (await openChain(4, "fields"))).toBeLessThan(12)
  })

  it("reads a chain of forms whose defaults read the form before's outputs in work that grows with its length, not exponentially", async () => {
    // Read once for each read, the 8-form chain reads about 6 times the 4-form one's; read afresh, about 250.
    expect((await openChain(8, "outputs")) / (await openChain(4, "outputs"))).toBeLessThan(12)
  })

  it("refuses a default that would come to more than a form's values may hold, across forms too", async () => {
    const sixteenth = (j: number) => `${j}`.repeat(LIMITS.maxValuesChars / 16)
    await withEngine(
      chain(8, "fields", sixteenth),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const [most] = (yield* rb.fields("f4")) ?? []
        expect(most?.resolvedValue).toEqual(shown(`${sixteenth(0)}${sixteenth(1)}`.repeat(8)))
        const [over] = (yield* rb.fields("f5")) ?? []
        expect(over?.error).toBe(
          `The default would come to more than ${LIMITS.maxValuesChars} characters, the most a form's values may hold.`,
        )
        expect(over?.resolvedValue).toBeUndefined()
        for (const i of [6, 7]) {
          const [past] = (yield* rb.fields(`f${i}`)) ?? []
          expect(past?.error).toBe(`The default reads "v${i - 1}_0", which has an error.`)
          expect(past?.resolvedValue).toBeUndefined()
        }
      }),
    )
  })

  describe("a form's outputs", () => {
    const publisher = (id: string, outputs: string, fields: ReadonlyArray<string>) =>
      withFields(`<Publisher id="${id}" outputs={${outputs}}>`, fields, "</Publisher>")

    it("are the fields they name, so DirPicker's PATH is its path, and none while the path is empty", async () => {
      const given: Array<string | undefined> = []
      const ship = "ship {{ .outputs.pick.PATH }}"
      const record: Script = (input) =>
        Stream.fromEffectDrain(
          Effect.sync(() => {
            const path = input.outputs.get(blockId("pick"))?.get("PATH")
            given.push(path === undefined ? undefined : Redacted.value(path))
          }),
        )
      const runbook = [
        publisher("pick", '{ PATH: "path" }', [
          "- name: path",
          "  type: string",
          "  required: true",
        ]),
        `<Run id="ship" command="${ship}" />`,
      ].join("\n\n")
      await withEngine(
        runbook,
        { [ship]: record },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          yield* rb.set("pick", { path: "dev/region-1" })
          expect(yield* rb.run("pick")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.outputs).toEqual({ pick: { PATH: shown("dev/region-1") } })
          yield* rb.run("ship")
          yield* rb.wait("ship")
          expect(given).toEqual(["dev/region-1"])

          yield* rb.set("pick", { path: "" })
          expect(yield* rb.status("pick")).toEqual({ _tag: "NeedsInput", fields: ["path"] })
          expect(yield* rb.outputs).not.toHaveProperty("pick")
        }),
      )
    })

    it("go with Undo Submit until the next Submit: a block that ran with them keeps its run, and every block that reads them waits", async () => {
      const ship = "ship {{ .outputs.pick.PATH }}"
      const later = "later {{ .outputs.pick.PATH }}"
      const runbook = [
        publisher("pick", '{ PATH: "path" }', [
          "- name: path",
          "  type: string",
          "  required: true",
        ]),
        `<Run id="ship" command="${ship}" />`,
        `<Run id="later" command="${later}" />`,
      ].join("\n\n")
      await withEngine(
        runbook,
        { [ship]: ok, [later]: ok },
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          yield* rb.set("pick", { path: "dev/region-1" })
          yield* rb.run("pick")
          yield* rb.run("ship")
          yield* rb.wait("ship")
          const blocked = { _tag: "Blocked", by: [waitingFor("pick")] } as const

          yield* rb.reset("pick")
          expect(yield* rb.status("pick")).toEqual({ _tag: "Idle" })
          expect(yield* rb.outputs).not.toHaveProperty("pick")
          expect(((yield* rb.fields("pick")) ?? []).map(({ value }) => value)).toEqual([
            shown("dev/region-1"),
          ])
          expect(yield* rb.status("ship")).toEqual({ _tag: "Done", outcome: "success" })
          expect(yield* rb.run("ship")).toEqual({ _tag: "Refused", reason: blocked })
          expect(yield* rb.status("later")).toEqual(blocked)

          expect(yield* rb.run("pick")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.outputs).toMatchObject({ pick: { PATH: shown("dev/region-1") } })
          expect(yield* rb.status("later")).toEqual({ _tag: "Idle" })
        }),
      )
    })

    it("are sensitive when their field is, so GetOutputs and every event hide them", async () => {
      const secret = "fake-secret-form-output-7c1d"
      await withEngine(
        publisher("vault", '{ TOKEN: "token" }', [
          "- name: token",
          "  type: string",
          "  sensitive: true",
        ]),
        {},
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          const recording = yield* rb.record
          yield* rb.trust
          yield* rb.set("vault", { token: secret })
          expect(yield* rb.run("vault")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.outputs).toEqual({ vault: { TOKEN: { _tag: "Hidden" } } })
          yield* rb.close
          const events = yield* Fiber.join(recording)
          const published = events.flatMap(({ event }) =>
            event._tag === "OutputsPublished" ? [event.outputs] : [],
          )
          expect(published).toEqual([{ TOKEN: { _tag: "Hidden" } }])
          expect(JSON.stringify(events)).not.toContain(secret)
        }),
      )
    })

    it("of an empty optional field are the text a task's template reads for it", async () => {
      await withEngine(
        publisher("opt", '{ NOTE: "note", COUNT: "count", TAGS: "tags" }', [
          "- name: note",
          "  type: string",
          "- name: count",
          "  type: int",
          "- name: tags",
          "  type: list",
        ]),
        {},
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          expect(yield* rb.run("opt")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.outputs).toEqual({
            opt: { NOTE: shown(""), COUNT: shown(""), TAGS: shown("[]") },
          })
        }),
      )
    })

    it("of an Iframe-shaped form appear only once the page has set every one", async () => {
      await withEngine(
        '<Embed id="page" outputs={["region", "zone"]} />',
        {},
        Effect.gen(function* () {
          const rb = yield* commandsFor(yield* open)
          yield* rb.trust
          expect((yield* rb.fields("page"))?.map((f) => [f.name, f.required, f.value])).toEqual([
            ["region", true, undefined],
            ["zone", true, undefined],
          ])
          yield* rb.set("page", { region: "eu-west-1" })
          expect(yield* rb.run("page")).toEqual({
            _tag: "Refused",
            reason: { _tag: "NeedsInput", fields: ["zone"] },
          })
          expect(yield* rb.outputs).toEqual({})

          yield* rb.set("page", { zone: "eu-west-1a" })
          expect(yield* rb.run("page")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.outputs).toEqual({
            page: { region: shown("eu-west-1"), zone: shown("eu-west-1a") },
          })

          yield* rb.set("page", { region: "us-east-1" })
          expect(yield* rb.status("page")).toEqual({ _tag: "Done", outcome: "success" })
          expect((yield* rb.outputs).page?.region).toEqual(shown("us-east-1"))
        }),
      )
    })

    it("that name a field the form does not have make it misconfigured when the session opens, one error each", async () => {
      const runbook = [
        publisher("lost", '{ PATH: "pth", HOME: "home", KEPT: "path" }', [
          "- name: path",
          "  type: string",
          "  default: dev",
        ]),
        '<Run id="read" command="ok" inputsId={["lost"]} />',
      ].join("\n\n")
      await withEngine(
        runbook,
        { ok },
        Effect.gen(function* () {
          const view = yield* open
          const rb = yield* commandsFor(view)
          yield* rb.trust
          const document = yield* (yield* Engine).getDocument({ session: view.session })
          const lost = document.blocks[0]
          const errors = lost?._tag === "Misconfigured" ? lost.errors : []
          expect(errors.map((e) => [e.code, e.location.block?.id, e.suggestion])).toEqual([
            ["badProp", "lost", "path"],
            ["badProp", "lost", undefined],
          ])
          expect(errors[0]?.message).toContain('"PATH"')
          expect(errors[0]?.message).toContain('"pth"')

          const block = yield* rb.form("lost")
          expect([block.status, block.actions, block.outputs]).toEqual([
            { _tag: "Misconfigured" },
            [],
            {},
          ])
          expect(block).not.toHaveProperty("fields")
          expect(yield* rb.run("lost")).toEqual({
            _tag: "Refused",
            reason: { _tag: "Misconfigured" },
          })
          expect(yield* rb.status("read")).toEqual({
            _tag: "Blocked",
            by: [waitingForValues("lost")],
          })
        }),
      )
    })
  })
})

describe("an agent's run awaiting approval", () => {
  const AGENTS: SettingsChange = { agentAccess: true }

  const RUNBOOK_TEXT = [
    CONFIG,
    '<Run id="deploy" command="record" inputsId={["config"]} />',
    '<Run id="other" command="ok" />',
    '<Run id="more" command="ok" />',
  ].join("\n\n")

  const awaiting = (result: RunResult) => {
    if (result._tag !== "AwaitingApproval")
      throw new Error(`Not awaiting: ${JSON.stringify(result)}`)
    return result.approval
  }

  type ApprovalSeen =
    | { readonly requested: Approval }
    | { readonly resolved: ApprovalId; readonly approved: boolean }

  const approvalsIn = (events: ReadonlyArray<EventEnvelope>): ReadonlyArray<ApprovalSeen> =>
    events.flatMap(({ event }): ReadonlyArray<ApprovalSeen> => {
      if (event._tag === "ApprovalRequested") return [{ requested: event.approval }]
      if (event._tag === "ApprovalResolved")
        return [{ resolved: event.approval, approved: event.approved }]
      return []
    })

  const resolving = (view: SessionView) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      return (approval: ApprovalId, approve: boolean) =>
        engine.resolveApproval({ session: view.session, approval, approve })
    })

  it("holds an agent's run until the person approves it, then starts the run it asked for", async () => {
    const { script, seen } = recorder()
    await withEngine(
      RUNBOOK_TEXT,
      { record: script, ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        const recording = yield* rb.record
        yield* rb.trust
        const unsubmitted = yield* asAgent(rb.run("deploy"))
        expect(unsubmitted._tag === "Refused" && unsubmitted.reason._tag).toBe("Blocked")
        yield* asAgent(rb.set("config", { region: "eu-west-1" }))
        yield* asAgent(rb.confirm("config"))
        expect(yield* asAgent(rb.run("config"))).toEqual({ _tag: "Submitted" })

        const approval = awaiting(yield* asAgent(rb.run("deploy")))
        const asked: Approval = { approval, block: blockId("deploy"), action: "run" }
        const waiting = yield* rb.task("deploy")
        expect([waiting.status, waiting.approval, waiting.actions]).toEqual([
          { _tag: "Idle" },
          asked,
          ["run", "cancel"],
        ])
        expect(asTask(summaryIn(yield* rb.view, "deploy")).approval).toEqual(asked)
        expect(seen).toEqual([])

        yield* resolve(approval, true)
        const ran = yield* rb.wait("deploy")
        expect(statusOf(ran.block)).toEqual({ _tag: "Done", outcome: "success" })
        expect(ran.block).not.toHaveProperty("approval")
        expect(seen.map((values) => values.region)).toEqual(["eu-west-1"])
        yield* rb.close
        expect(approvalsIn(yield* Fiber.join(recording))).toEqual([
          { requested: asked },
          { resolved: approval, approved: true },
        ])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("starts nothing when the person denies it, and answers an approval it no longer holds as unknown", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        const recording = yield* rb.record
        yield* rb.trust
        const approval = awaiting(yield* asAgent(rb.run("other")))
        yield* resolve(approval, false)
        const denied = yield* rb.task("other")
        expect([denied.status, denied.log, denied.approval, denied.actions]).toEqual([
          { _tag: "Idle" },
          undefined,
          undefined,
          ["run"],
        ])
        for (const approve of [true, false])
          expect(yield* Effect.flip(resolve(approval, approve))).toEqual(
            new UnknownApproval({ approval }),
          )
        expect(yield* rb.status("other")).toEqual({ _tag: "Idle" })
        yield* rb.close
        expect(approvalsIn(yield* Fiber.join(recording))).toEqual([
          { requested: { approval, block: blockId("other"), action: "run" } },
          { resolved: approval, approved: false },
        ])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("gives the same request the same approval, holds one for each block, and starts a person's run at once, withdrawing the agent's", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        const recording = yield* rb.record
        yield* rb.trust
        const first = awaiting(yield* asAgent(rb.run("other")))
        expect(awaiting(yield* asAgent(rb.run("other")))).toBe(first)
        const more = awaiting(yield* asAgent(rb.run("more")))
        expect(more).not.toBe(first)

        expect((yield* rb.run("other"))._tag).toBe("Started")
        expect((yield* rb.wait("other")).block).not.toHaveProperty("approval")
        expect(yield* Effect.flip(resolve(first, true))).toEqual(
          new UnknownApproval({ approval: first }),
        )
        expect((yield* rb.task("more")).approval?.approval).toBe(more)
        yield* rb.close
        expect(approvalsIn(yield* Fiber.join(recording))).toEqual([
          { requested: { approval: first, block: blockId("other"), action: "run" } },
          { requested: { approval: more, block: blockId("more"), action: "run" } },
          { resolved: first, approved: false },
          { resolved: more, approved: false },
        ])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("withdraws the approval when the block is cancelled or reset", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        yield* rb.trust
        const cancelled = awaiting(yield* asAgent(rb.run("other")))
        expect(yield* rb.cancel("other")).toBe("cancelled")
        expect(yield* rb.cancel("other")).toBe("notRunning")
        const reset = awaiting(yield* asAgent(rb.run("other")))
        expect(reset).not.toBe(cancelled)
        yield* rb.reset("other")
        const after = yield* rb.task("other")
        expect([after.status, after.approval]).toEqual([{ _tag: "Idle" }, undefined])
        for (const approval of [cancelled, reset])
          expect((yield* Effect.flip(resolve(approval, true)))._tag).toBe("UnknownApproval")
        expect((yield* rb.task("other")).log).toBeUndefined()
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("withdraws the approval when the values the run reads change, or the block can no longer start", async () => {
    await withEngine(
      [...RUNBOOK_TEXT.split("\n\n"), '<Run id="after" command="ok" dependsOn={["other"]} />'].join(
        "\n\n",
      ),
      { record: recorder().script, ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("config")
        yield* asAgent(rb.confirm("config"))
        const values = awaiting(yield* asAgent(rb.run("deploy")))
        yield* asAgent(rb.set("config", { count: 4 }))
        expect((yield* rb.task("deploy")).approval).toBeUndefined()

        yield* rb.run("other")
        yield* rb.wait("other")
        const blocked = awaiting(yield* asAgent(rb.run("after")))
        yield* rb.reset("other")
        const after = yield* rb.task("after")
        expect([after.status, after.approval]).toEqual([
          { _tag: "Blocked", by: [waitingFor("other")] },
          undefined,
        ])
        expect((yield* Effect.flip(resolve(blocked, true)))._tag).toBe("UnknownApproval")
        yield* rb.run("other")
        yield* rb.wait("other")
        expect((yield* rb.task("after")).approval).toBeUndefined()
        yield* rb.close
        expect(approvalsIn(yield* Fiber.join(recording)).filter((e) => "resolved" in e)).toEqual([
          { resolved: values, approved: false },
          { resolved: blocked, approved: false },
        ])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("withdraws the approval when a form whose outputs the run's command reads changes, though the form stays done", async () => {
    const ship = "ship {{ .outputs.config.region }}"
    await withEngine(
      [CONFIG, `<Run id="ship" command="${ship}" />`].join("\n\n"),
      { [ship]: ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        yield* rb.trust
        yield* rb.run("config")
        yield* asAgent(rb.confirm("config"))
        const approval = awaiting(yield* asAgent(rb.run("ship")))
        yield* rb.set("config", { region: "eu-west-1" })
        expect(yield* rb.status("config")).toEqual({ _tag: "Done", outcome: "success" })
        expect((yield* rb.task("ship")).approval).toBeUndefined()
        expect((yield* Effect.flip(resolve(approval, true)))._tag).toBe("UnknownApproval")
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("waits through an approval in WaitForBlock, until the run it starts ends", async () => {
    const gate = makeGate()
    await withEngine(
      RUNBOOK_TEXT.replace('<Run id="other" command="ok" />', '<Run id="other" command="gated" />'),
      { ok, gated: gated(gate) },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        yield* rb.trust
        const approval = awaiting(yield* asAgent(rb.run("other")))
        const pending = yield* asAgent(rb.wait("other", 20))
        expect([pending.timedOut, asTask(pending.block).approval?.approval]).toEqual([
          true,
          approval,
        ])
        const waiting = yield* Effect.forkChild(asAgent(rb.wait("other")))
        yield* resolve(approval, true)
        yield* Deferred.await(gate.taken)
        yield* Deferred.succeed(gate.open, undefined)
        const ended = yield* Fiber.join(waiting)
        expect([ended.timedOut, statusOf(ended.block)]).toEqual([
          false,
          { _tag: "Done", outcome: "success" },
        ])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("keeps an approval asked while confirmAgentRuns was on, and starts an agent's run as a person's once it is off", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        const settings = yield* SettingsStore
        yield* rb.trust
        const approval = awaiting(yield* asAgent(rb.run("other")))
        yield* settings.change({ confirmAgentRuns: false })
        expect((yield* asAgent(rb.run("more")))._tag).toBe("Started")
        expect((yield* rb.task("other")).approval?.approval).toBe(approval)
        yield* resolve(approval, true)
        expect(statusOf((yield* rb.wait("other")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it("refuses an agent's run while agent access is off, and denies what agents asked for once it is turned off", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        const settings = yield* SettingsStore
        const engine = yield* Engine
        yield* rb.trust
        expect(yield* Effect.flip(asAgent(rb.run("other")))).toEqual(
          new Forbidden({ command: "RunBlock", origin: "agent", reason: "agentAccessOff" }),
        )
        expect((yield* rb.task("other")).log).toBeUndefined()

        yield* settings.change({ agentAccess: true })
        const approval = awaiting(yield* asAgent(rb.run("other")))
        const { sequence } = yield* rb.view
        yield* settings.change({ agentAccess: false })
        const resolved = yield* Stream.runHead(
          Stream.filter(
            engine.events({
              session: view.session,
              ...(sequence === undefined ? {} : { after: sequence }),
            }),
            ({ event }) => event._tag === "ApprovalResolved",
          ),
        )
        expect(Option.map(resolved, ({ event }) => event)).toEqual(
          Option.some({ _tag: "ApprovalResolved", approval, approved: false }),
        )
        expect((yield* rb.task("other")).approval).toBeUndefined()
        expect((yield* Effect.flip(resolve(approval, true)))._tag).toBe("UnknownApproval")
      }),
    )
  })

  type Commands = Effect.Success<ReturnType<typeof commandsFor>>

  interface Stale {
    readonly runbook: string
    readonly scripts: Readonly<Record<string, Script>>
    readonly before: (rb: Commands) => Effect.Effect<unknown, unknown, Engine | Caller>
    readonly change: (rb: Commands) => Effect.Effect<unknown, unknown, Engine | Caller>
    readonly after: (rb: Commands) => Effect.Effect<unknown, unknown, Engine | Caller>
    readonly reason: Extract<RunResult, { readonly _tag: "Refused" }>["reason"]
    readonly runs: number
  }

  const STALE: ReadonlyArray<readonly [string, (record: Script) => Stale]> = [
    [
      "the person's own run of the block is running",
      (record) => {
        const gate = makeGate()
        return {
          runbook: '<Run id="job" command="gated" />',
          scripts: { gated: gated(gate), record },
          before: () => Effect.void,
          change: (rb) => Effect.andThen(rb.run("job"), Deferred.await(gate.taken)),
          after: (rb) => Effect.andThen(Deferred.succeed(gate.open, undefined), rb.wait("job")),
          reason: { _tag: "AlreadyRunning" },
          runs: 0,
        }
      },
    ],
    [
      "the block is hidden",
      (record) => {
        const fails = { now: false }
        return {
          runbook: [
            '<Run id="check" command="check" />',
            '<Run id="job" command="record" showWhenBlock={{ id: "check", status: "success" }} />',
          ].join("\n\n"),
          scripts: {
            record,
            check: () =>
              fails.now ? Stream.fail(new TaskFailed({ message: "exit 1" })) : Stream.empty,
          },
          before: (rb) => Effect.andThen(rb.run("check"), rb.wait("check")),
          change: (rb) =>
            Effect.gen(function* () {
              fails.now = true
              yield* rb.run("check")
              yield* rb.wait("check")
            }),
          after: () => Effect.void,
          reason: { _tag: "Hidden" },
          runs: 0,
        }
      },
    ],
    [
      "the block stays done after the person's run",
      (record) => ({
        runbook: '<Kept id="job" command="record" />',
        scripts: { record },
        before: () => Effect.void,
        change: (rb) => Effect.andThen(rb.run("job"), rb.wait("job")),
        after: () => Effect.void,
        reason: { _tag: "AlreadyDone" },
        runs: 1,
      }),
    ],
    [
      "a block it waits for is reset",
      (record) => ({
        runbook: [
          '<Run id="first" command="ok" />',
          '<Run id="job" command="record" dependsOn={["first"]} />',
        ].join("\n\n"),
        scripts: { ok, record },
        before: (rb) => Effect.andThen(rb.run("first"), rb.wait("first")),
        change: (rb) => rb.reset("first"),
        after: () => Effect.void,
        reason: { _tag: "Blocked", by: [waitingFor("first")] },
        runs: 0,
      }),
    ],
  ]

  it.each(STALE)(
    "withdraws an agent's approval once %s, starting nothing, and the agent's next run is refused for it",
    async (_, made) => {
      const { script, seen } = recorder()
      const stale = made(script)
      await withEngine(
        stale.runbook,
        stale.scripts,
        Effect.gen(function* () {
          const view = yield* open
          const rb = yield* commandsFor(view)
          const resolve = yield* resolving(view)
          const recording = yield* rb.record
          yield* rb.trust
          yield* stale.before(rb)
          const approval = awaiting(yield* asAgent(rb.run("job")))
          yield* stale.change(rb)
          expect(yield* Effect.flip(resolve(approval, true))).toEqual(
            new UnknownApproval({ approval }),
          )
          expect(yield* asAgent(rb.run("job"))).toEqual({ _tag: "Refused", reason: stale.reason })
          yield* stale.after(rb)
          yield* rb.close
          expect([
            seen.length,
            approvalsIn(yield* Fiber.join(recording)).filter((e) => "resolved" in e),
          ]).toEqual([stale.runs, [{ resolved: approval, approved: false }]])
        }),
        "person",
        memorySessionDatabase(),
        AGENTS,
      )
    },
  )

  const chainOf = (forms: ReadonlyArray<string>) =>
    [
      withFields(`<Form id="${forms[0]}">`, ["- name: f0", "  type: string", "  default: a"]),
      ...forms
        .slice(1)
        .map((form, at) =>
          withFields(`<Form id="${form}" inputsId="${forms[at]}">`, [
            `- name: ${at === forms.length - 2 ? "region" : `f${at + 1}`}`,
            "  type: string",
            `  default: "{{ .f${at} }}${at === forms.length - 2 ? "-prod" : ""}"`,
          ]),
        ),
      `<Run id="deploy" command="record" inputsId="${forms.at(-1)}" />`,
    ].join("\n\n")

  const askedThrough = (forms: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const view = yield* open
      const rb = yield* commandsFor(view)
      const resolve = yield* resolving(view)
      yield* rb.trust
      for (const form of forms) {
        yield* asAgent(rb.confirm(form))
        yield* asAgent(rb.run(form))
      }
      return { rb, resolve, approval: awaiting(yield* asAgent(rb.run("deploy"))) }
    })

  it("starts an agent's run of a block that reads a form whose default reads another, unchanged, on Approve", async () => {
    const { script, seen } = recorder()
    await withEngine(
      chainOf(["base", "config"]),
      { record: script },
      Effect.gen(function* () {
        const { rb, resolve, approval } = yield* askedThrough(["base", "config"])
        yield* resolve(approval, true)
        expect(statusOf((yield* rb.wait("deploy")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        expect(seen).toEqual([{ region: "a-prod" }])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  it.each([
    ["two forms away, by the person", ["base", "config"], "person"],
    ["two forms away, by the agent", ["base", "config"], "agent"],
    ["three forms away, by the person", ["root", "base", "config"], "person"],
  ] as const)(
    "withdraws an agent's approval once a form its form's defaults read changes, %s, starting nothing, and asks the person again for the agent's next run, which reads the new value",
    async (_, forms, by) => {
      const { script, seen } = recorder()
      await withEngine(
        chainOf(forms),
        { record: script },
        Effect.gen(function* () {
          const { rb, resolve, approval } = yield* askedThrough(forms)
          const recording = yield* rb.record
          const edit = rb.set(forms[0], { f0: "b" })
          yield* by === "agent" ? asAgent(edit) : edit
          expect((yield* rb.task("deploy")).approval).toBeUndefined()
          expect((yield* Effect.flip(resolve(approval, true)))._tag).toBe("UnknownApproval")
          expect(seen).toEqual([])
          const next = awaiting(yield* asAgent(rb.run("deploy")))
          yield* resolve(next, true)
          yield* rb.wait("deploy")
          yield* rb.close
          expect([
            approvalsIn(yield* Fiber.join(recording)).filter((event) => "resolved" in event),
            seen,
          ]).toEqual([
            [
              { resolved: approval, approved: false },
              { resolved: next, approved: true },
            ],
            [{ region: "b-prod" }],
          ])
        }),
        "person",
        memorySessionDatabase(),
        AGENTS,
      )
    },
  )

  const BASE = withFields('<Form id="base">', ["- name: f0", "  type: string", "  default: a"])
  const reading = (openTag: string, value: string, closeTag?: string) =>
    withFields(
      openTag,
      ["- name: region", "  type: string", `  default: "${value}-prod"`],
      closeTag,
    )
  const THROUGH_OUTPUTS = [
    [
      "its form's default reads another form's output",
      [
        BASE,
        reading('<Form id="config">', "{{ .outputs.base.f0 }}"),
        '<Run id="deploy" command="record" inputsId="config" />',
      ],
      ["base", "config"],
      [],
      {},
      "a-prod",
    ],
    [
      "it reads the output of a form that reads another",
      [
        BASE,
        reading('<Form id="config" inputsId="base">', "{{ .f0 }}"),
        reading('<Ask id="deploy" command="record">', "{{ .outputs.config.region }}", "</Ask>"),
      ],
      ["base", "config"],
      ["deploy"],
      {},
      "a-prod-prod",
    ],
    [
      "one of its props reads the output of a form that reads another",
      [
        BASE,
        reading('<Form id="config" inputsId="base">', "{{ .f0 }}"),
        withFields(
          '<Ask id="deploy" command="record" note="{{ .outputs.config.region }}">',
          ["- name: region", "  type: string", "  default: none"],
          "</Ask>",
        ),
      ],
      ["base", "config"],
      ["deploy"],
      {},
      "none",
    ],
    [
      "it reads a task's form, whose default reads another",
      [
        BASE,
        reading('<Valued id="config" command="ok" inputsId="base">', "{{ .f0 }}", "</Valued>"),
        '<Run id="deploy" command="record" inputsId="config" />',
      ],
      ["base"],
      ["config"],
      {},
      "a-prod",
    ],
    [
      "the agent typed a template that reads another form's output",
      [
        BASE,
        withFields('<Form id="config">', ["- name: region", "  type: string", "  default: none"]),
        '<Run id="deploy" command="record" inputsId="config" />',
      ],
      ["base", "config"],
      [],
      { config: { region: "{{ .outputs.base.f0 }}-prod" } },
      "a-prod",
    ],
    [
      "the agent typed one in an item of a list",
      [
        BASE,
        withFields('<Form id="config">', ["- name: region", "  type: list", "  default: []"]),
        '<Run id="deploy" command="record" inputsId="config" />',
      ],
      ["base", "config"],
      [],
      { config: { region: ["web", "{{ .outputs.base.f0 }}-prod"] } },
      ["web", "a-prod"],
    ],
    [
      "the agent typed one in the run's own form",
      [
        BASE,
        withFields(
          '<Ask id="deploy" command="record">',
          ["- name: region", "  type: string", "  default: none"],
          "</Ask>",
        ),
      ],
      ["base"],
      ["deploy"],
      { deploy: { region: "{{ .outputs.base.f0 }}-prod" } },
      "a-prod",
    ],
  ] as const

  const askedReading = (
    submitted: ReadonlyArray<string>,
    confirmed: ReadonlyArray<string>,
    typed: Readonly<Record<string, Readonly<Record<string, FieldValue>>>>,
  ) =>
    Effect.gen(function* () {
      const view = yield* open
      const rb = yield* commandsFor(view)
      const resolve = yield* resolving(view)
      yield* rb.trust
      for (const block of [...submitted, ...confirmed]) {
        const values = typed[block]
        if (values !== undefined) yield* asAgent(rb.set(block, values))
        yield* asAgent(rb.confirm(block))
        if (submitted.includes(block)) yield* asAgent(rb.run(block))
      }
      return { rb, resolve, approval: awaiting(yield* asAgent(rb.run("deploy"))) }
    })

  it.each(THROUGH_OUTPUTS)(
    "starts an agent's run on Approve with the value asked for, unchanged, when %s",
    async (_, blocks, submitted, confirmed, typed, asked) => {
      const { script, seen } = recorder()
      await withEngine(
        blocks.join("\n\n"),
        { ok, record: script },
        Effect.gen(function* () {
          const { rb, resolve, approval } = yield* askedReading(submitted, confirmed, typed)
          yield* resolve(approval, true)
          yield* rb.wait("deploy")
          expect(seen.map((values) => values["region"])).toEqual([asked])
        }),
        "person",
        memorySessionDatabase(),
        AGENTS,
      )
    },
  )

  it.each(THROUGH_OUTPUTS)(
    "withdraws an agent's approval once the first form changes, starting nothing, when %s",
    async (_, blocks, submitted, confirmed, typed) => {
      const { script, seen } = recorder()
      await withEngine(
        blocks.join("\n\n"),
        { ok, record: script },
        Effect.gen(function* () {
          const { rb, resolve, approval } = yield* askedReading(submitted, confirmed, typed)
          const recording = yield* rb.record
          yield* asAgent(rb.set("base", { f0: "b" }))
          yield* Effect.exit(resolve(approval, true))
          yield* rb.close
          expect([
            seen,
            approvalsIn(yield* Fiber.join(recording)).filter((event) => "resolved" in event),
          ]).toEqual([[], [{ resolved: approval, approved: false }]])
        }),
        "person",
        memorySessionDatabase(),
        AGENTS,
      )
    },
  )

  it("starts an agent's run on Approve when the form of a task it reads through a form's default changes and the task's output doesn't", async () => {
    const { script, seen } = recorder()
    const emit: Script = () => Stream.make({ _tag: "Output", key: "tag", value: "v1" } as const)
    await withEngine(
      [
        withFields(
          '<Valued id="build" command="emit">',
          ["- name: target", "  type: string", "  default: web"],
          "</Valued>",
        ),
        reading('<Form id="config">', "{{ .outputs.build.tag }}"),
        '<Run id="deploy" command="record" inputsId="config" />',
      ].join("\n\n"),
      { record: script, emit },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        yield* rb.trust
        yield* rb.confirm("build")
        yield* rb.run("build")
        yield* rb.wait("build")
        yield* asAgent(rb.confirm("config"))
        yield* asAgent(rb.run("config"))
        const approval = awaiting(yield* asAgent(rb.run("deploy")))
        yield* rb.set("build", { target: "api" })
        yield* resolve(approval, true)
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ region: "v1-prod" }])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
  })

  const THROUGH_A_TASK = [
    [
      "it reads the output of a form whose default reads a task's output",
      [
        reading('<Form id="config">', "{{ .outputs.build.tag }}"),
        reading('<Ask id="deploy" command="record">', "{{ .outputs.config.region }}", "</Ask>"),
      ],
      ["config"],
      "one-prod-prod",
    ],
    [
      "it reads the output of a form that reads the output of one that reads a task",
      [
        reading('<Form id="config">', "{{ .outputs.build.tag }}"),
        reading('<Form id="release">', "{{ .outputs.config.region }}"),
        reading('<Ask id="deploy" command="record">', "{{ .outputs.release.region }}", "</Ask>"),
      ],
      ["config", "release"],
      "one-prod-prod-prod",
    ],
  ] as const

  const askedAfterATask = (blocks: ReadonlyArray<string>, forms: ReadonlyArray<string>) => {
    const { script, seen } = recorder()
    let builds = 0
    const emit: Script = () =>
      Stream.suspend(() =>
        Stream.make({
          _tag: "Output",
          key: "tag",
          value: builds++ === 0 ? "one" : "two",
        } as const),
      )
    const against = (
      after: (
        asked: Effect.Success<ReturnType<typeof askedReading>>,
      ) => Effect.Effect<void, unknown, Engine | Caller>,
    ) =>
      withEngine(
        [
          withFields(
            '<Valued id="build" command="emit">',
            ["- name: target", "  type: string", "  default: web"],
            "</Valued>",
          ),
          ...blocks,
        ].join("\n\n"),
        { record: script, emit },
        Effect.gen(function* () {
          const view = yield* open
          const rb = yield* commandsFor(view)
          const resolve = yield* resolving(view)
          yield* rb.trust
          yield* rb.confirm("build")
          yield* rb.run("build")
          yield* rb.wait("build")
          for (const form of forms) {
            yield* asAgent(rb.confirm(form))
            yield* asAgent(rb.run(form))
          }
          yield* asAgent(rb.confirm("deploy"))
          const approval = awaiting(yield* asAgent(rb.run("deploy")))
          yield* after({ rb, resolve, approval })
        }),
        "person",
        memorySessionDatabase(),
        AGENTS,
      )
    return { seen, against }
  }

  it.each(THROUGH_A_TASK)(
    "starts an agent's run on Approve with the value asked for when the task hasn't run again and %s",
    async (_, blocks, forms, asked) => {
      const { seen, against } = askedAfterATask(blocks, forms)
      await against(({ rb, resolve, approval }) =>
        Effect.gen(function* () {
          yield* resolve(approval, true)
          yield* rb.wait("deploy")
          expect(seen.map((values) => values["region"])).toEqual([asked])
        }),
      )
    },
  )

  it.each(THROUGH_A_TASK)(
    "withdraws an agent's approval once the task runs again, starting nothing, when %s",
    async (_, blocks, forms) => {
      const { seen, against } = askedAfterATask(blocks, forms)
      await against(({ rb, resolve, approval }) =>
        Effect.gen(function* () {
          const recording = yield* rb.record
          yield* rb.run("build")
          yield* rb.wait("build")
          yield* Effect.exit(resolve(approval, true))
          yield* rb.close
          expect([
            seen,
            approvalsIn(yield* Fiber.join(recording)).filter((event) => "resolved" in event),
          ]).toEqual([[], [{ resolved: approval, approved: false }]])
        }),
      )
    },
  )

  it("refuses an agent's run while a task a form it reads from reads is running, naming the task, and asks no approval then or once it gives its output", async () => {
    const { script, seen } = recorder()
    const gate = makeGate()
    await withEngine(
      [
        withFields(
          '<Valued id="build" command="emit">',
          ["- name: target", "  type: string", "  default: web"],
          "</Valued>",
        ),
        reading('<Form id="config">', "{{ .outputs.build.tag }}"),
        reading('<Ask id="deploy" command="record">', "{{ .outputs.config.region }}", "</Ask>"),
      ].join("\n\n"),
      { record: script, emit: gated(gate, [{ _tag: "Output", key: "tag", value: "one" }]) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const recording = yield* rb.record
        yield* rb.confirm("build")
        yield* rb.run("build")
        for (const form of ["config", "deploy"]) yield* asAgent(rb.confirm(form))
        yield* asAgent(rb.run("config"))
        expect(yield* asAgent(rb.run("deploy"))).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [waitingFor("build")] },
        })
        yield* Deferred.succeed(gate.open, undefined)
        yield* rb.wait("build")
        yield* rb.close
        expect(approvalsIn(yield* Fiber.join(recording))).toEqual([])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS,
    )
    expect(seen).toEqual([])
  })

  const approvingWhileSaving = <A>(
    during: (
      rb: Effect.Success<ReturnType<typeof commandsFor>>,
      approving: Fiber.Fiber<unknown, unknown>,
      save: Effect.Effect<unknown>,
    ) => Effect.Effect<A, unknown, Engine | Caller>,
  ) => {
    const database = memorySessionDatabase()
    const saved = makeGate()
    const saving = makeHold()
    return withEngine(
      '<Run id="deploy" command="ok" />\n\n<Run id="other" command="other" />',
      { ok, other: gated(saved) },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const resolve = yield* resolving(view)
        yield* rb.trust
        yield* rb.run("other")
        yield* Deferred.await(saved.taken)
        const approval = awaiting(yield* asAgent(rb.run("deploy")))
        database.holding.set("putEvent", saving)
        yield* Deferred.succeed(saved.open, undefined)
        yield* Deferred.await(saving.reached)
        database.holding.delete("putEvent")
        const approving = yield* Effect.forkChild(resolve(approval, true))
        yield* eventually(
          Effect.map(rb.task("deploy"), (task) => task.approval),
          (now) => now === undefined,
        )
        return yield* during(rb, approving, Deferred.succeed(saving.release, undefined))
      }).pipe(Effect.ensuring(Deferred.succeed(saving.release, undefined))),
      "person",
      database,
      AGENTS,
    )
  }

  it("is no longer awaiting it once approved, though the answer is still being saved", async () => {
    await approvingWhileSaving((rb, approving) =>
      Effect.gen(function* () {
        expect(approving.pollUnsafe()).toBeUndefined()
        expect((yield* rb.task("deploy")).approval).toBeUndefined()
      }),
    )
  })

  it("starts once approved, though the approval's request is given up while the answer is being saved", async () => {
    await approvingWhileSaving((rb, approving, save) =>
      Effect.gen(function* () {
        const givingUp = yield* Effect.forkChild(Fiber.interrupt(approving), {
          startImmediately: true,
        })
        yield* save
        yield* Fiber.join(givingUp)
        const ended = yield* rb.wait("deploy")
        expect(statusOf(ended.block)).toEqual({ _tag: "Done", outcome: "success" })
      }),
    )
  })

  it("holds no approval in a session it resumes: closing withdrew it, and none is saved", async () => {
    const database = memorySessionDatabase()
    const approval = await withEngine(
      RUNBOOK_TEXT,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        return awaiting(yield* asAgent(rb.run("other")))
      }),
      "person",
      database,
      AGENTS,
    )
    await withEngine(
      RUNBOOK_TEXT,
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const resolve = yield* resolving(view)
        expect(view.resumed).toBeDefined()
        const other = asTask(summaryIn(view, "other"))
        expect([other.status, other.approval, other.actions]).toEqual([
          { _tag: "Idle" },
          undefined,
          ["run"],
        ])
        expect((yield* Effect.flip(resolve(approval, true)))._tag).toBe("UnknownApproval")
      }),
      "person",
      database,
      AGENTS,
    )
  })
})

// A task's steps of text hold the values it reads: a tree is many times the size of its text.
describe("an instruction's text", () => {
  const showing = (value: string) =>
    [
      withFields('<Form id="config">', [
        "- name: region",
        "  type: string",
        `  default: "${value}"`,
      ]),
      '<Show id="show" command="none" inputsId="config" />',
    ].join("\n\n")
  const stepOf = (runbook: string) =>
    withEngine(
      runbook,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const view = yield* rb.task("show")
        return { step: view.instruction?.[0], size: JSON.stringify(view).length }
      }),
    )

  it("is drawn as markdown up to 1,000 characters, and as its text past them, with no tree", async () => {
    const said = "region=".length
    const upTo = "a".repeat(MAX_BLOCK_MARKDOWN_CHARS - said)
    expect((await stepOf(showing(upTo))).step).toEqual({
      kind: "text",
      markdown: `region=${upTo}`,
      tree: expect.anything(),
    })
    const over = `${upTo}a`
    const { step } = await stepOf(showing(over))
    expect(step).toEqual({ kind: "text", markdown: `region=${over}` })
    expect(step).not.toHaveProperty("tree")
  })

  it("makes a view the size of the text for 100,000 characters of emphasis", async () => {
    const { size } = await stepOf(showing("*a* ".repeat(25_000)))
    expect(size).toBeLessThan(110_000)
  })
})

describe("a form's readers", () => {
  it("read the first of two forms with one id, as the parser and the graph do", async () => {
    const runbook = [
      CONFIG,
      withFields('<Form id="config">', ["- name: other", "  type: string", "  default: x"]),
      '<Show id="show" command="none" inputsId="config" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const view = yield* rb.task("show")
        expect(view.instruction?.[0]).toEqual({
          kind: "text",
          markdown: "region=us-east-1 count=3",
          tree: expect.anything(),
        })
      }),
    )
  })

  it("get its starting values until its first Submit, then each change, live, even after a reset", async () => {
    const { script, seen } = recorder()
    const runbook = [
      CONFIG,
      '<Run id="deploy" command="record" inputsId="config" />',
      '<Show id="show" command="none" inputsId="config" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const shown = Effect.map(rb.task("show"), (view) => view.instruction?.[0])
        const deploy = Effect.andThen(rb.run("deploy"), rb.wait("deploy"))
        const says = (markdown: string) =>
          ({ kind: "text", markdown, tree: expect.anything() }) as const

        yield* deploy
        yield* rb.set("config", { region: "eu-west-1" })
        expect(yield* shown).toEqual(says("region=us-east-1 count=3"))
        expect(yield* rb.run("deploy")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Blocked", by: [{ _tag: "Unsubmitted", block: blockId("config") }] },
        })

        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* shown).toEqual(says("region=eu-west-1 count=3"))
        yield* rb.set("config", { region: "ap-south-1" })
        expect(yield* shown).toEqual(says("region=ap-south-1 count=3"))
        yield* deploy

        yield* rb.reset("config")
        expect(yield* rb.status("config")).toEqual({ _tag: "Idle" })
        yield* rb.set("config", { region: "sa-east-1" })
        expect(yield* shown).toEqual(says("region=sa-east-1 count=3"))
        expect(seen).toEqual([
          { region: "us-east-1", count: 3 },
          { region: "ap-south-1", count: 3 },
        ])
      }),
    )
  })

  it("wait before its first Submit on what it starts with: a Submit lets them run, typing does not", async () => {
    const runbook = [
      withFields('<Form id="config">', ["- name: name", "  type: string", "  required: true"]),
      '<Run id="deploy" command="ok" inputsId="config" />',
      withFields('<Form id="extra">', [
        "- name: note",
        "  type: string",
        "- name: optional",
        "  type: string",
        '  default: ""',
      ]),
      '<Run id="use" command="use {{ .inputs.note }} {{ .inputs.optional }}" inputsId="extra" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok, "use {{ .inputs.note }} {{ .inputs.optional }}": ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const heldByConfig: BlockStatus = {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
        }
        expect(yield* rb.status("deploy")).toEqual(heldByConfig)
        yield* rb.set("config", { name: "web" })
        expect(yield* rb.status("deploy")).toEqual(heldByConfig)
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })

        const heldByNote: BlockStatus = {
          _tag: "Blocked",
          by: [{ _tag: "EmptyInput", block: blockId("extra"), input: "note" }],
        }
        expect(yield* rb.status("use")).toEqual(heldByNote)
        yield* rb.set("extra", { note: "hello" })
        expect(yield* rb.status("use")).toEqual(heldByNote)
        expect(yield* rb.run("extra")).toEqual({ _tag: "Submitted" })
        expect(yield* rb.status("use")).toEqual({ _tag: "Idle" })
      }),
    )
  })
})

describe("an agent's run of a block that reads a form not yet Submitted", () => {
  const notSubmitted = (form: string): RunResult => ({
    _tag: "Refused",
    reason: {
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId(form), capability: "values" }],
    },
  })

  it("is refused, naming the form, and a person's is too, for the changes not submitted", async () => {
    const { script, seen } = recorder()
    await withEngine(
      `${CONFIG}\n\n<Run id="deploy" command="record" inputsId={["config"]} />`,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* asAgent(rb.set("config", { region: "eu-west-1" }))
        yield* asAgent(rb.confirm("config"))
        expect(yield* asAgent(rb.run("deploy"))).toEqual(notSubmitted("config"))
        const changed = {
          _tag: "Blocked",
          by: [{ _tag: "Unsubmitted", block: blockId("config") }],
        } as const
        expect(yield* rb.status("deploy")).toEqual(changed)
        expect(yield* rb.run("deploy")).toEqual({ _tag: "Refused", reason: changed })
        expect(seen).toEqual([])

        expect(yield* asAgent(rb.run("config"))).toEqual({ _tag: "Submitted" })
        expect((yield* asAgent(rb.run("deploy")))._tag).toBe("Started")
        yield* rb.wait("deploy")
        expect(seen.map((values) => values.region)).toEqual(["eu-west-1"])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("names the first such form a block reads, and lets it run once a form was Submitted, even after a reset", async () => {
    const OTHER = withFields('<Form id="other">', [
      "- name: zone",
      "  type: string",
      "  default: a",
    ])
    await withEngine(
      [CONFIG, OTHER, '<Run id="deploy" command="ok" inputsId={["other", "config"]} />'].join(
        "\n\n",
      ),
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        for (const form of ["config", "other"]) yield* asAgent(rb.confirm(form))
        expect(yield* asAgent(rb.run("deploy"))).toEqual(notSubmitted("other"))
        yield* rb.run("other")
        expect(yield* asAgent(rb.run("deploy"))).toEqual(notSubmitted("config"))
        yield* rb.run("config")
        yield* rb.reset("config")
        expect((yield* asAgent(rb.run("deploy")))._tag).toBe("Started")
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("refuses an agent's Submit of a form that reads a form not yet Submitted, as a run", async () => {
    const SECOND = withFields('<Form id="second" inputsId={["config"]}>', [
      "- name: name",
      "  type: string",
      "  default: x",
    ])
    await withEngine(
      `${CONFIG}\n\n${SECOND}`,
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        for (const form of ["config", "second"]) yield* asAgent(rb.confirm(form))
        expect(yield* asAgent(rb.run("second"))).toEqual(notSubmitted("config"))
        expect(yield* asAgent(rb.run("config"))).toEqual({ _tag: "Submitted" })
        expect(yield* asAgent(rb.run("second"))).toEqual({ _tag: "Submitted" })
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("waits for nothing of a task's own form, which has no Submit", async () => {
    await withEngine(
      withFields(
        '<Ask id="ask" command="ok">',
        ["- name: target", "  type: string", "  default: prod"],
        "</Ask>",
      ),
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* asAgent(rb.confirm("ask"))
        expect((yield* asAgent(rb.run("ask")))._tag).toBe("Started")
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })
})

describe("a runbook's pages", () => {
  it("sends each page block written at the top its noun, a misconfigured one too, and no other block one", async () => {
    await withEngine(
      [
        "# Intro",
        "",
        '<Part title="One">',
        "",
        '<Run id="first" command="ok" />',
        "",
        "</Part>",
        "",
        "<Part>",
        "",
        "Untitled.",
        "",
        '<Part title="Nested" />',
        "",
        "</Part>",
        "",
        '<Note title="Not a page" />',
      ].join("\n"),
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        expect(
          document.blocks.map((b) => [b.tag, b._tag, "page" in b ? b.page : undefined]),
        ).toEqual([
          ["Part", "Configured", { noun: "part" }],
          ["Run", "Configured", undefined],
          ["Part", "Misconfigured", { noun: "part" }],
          ["Part", "Misconfigured", undefined],
          ["Note", "Configured", undefined],
        ])
      }),
    )
  })
})

describe("a task's own form", () => {
  const withOwnForm = (lines: ReadonlyArray<string>) =>
    [
      '<Run id="deploy" command="ok">',
      "",
      withFields('<Form id="opts">', lines),
      "",
      "</Run>",
    ].join("\n")

  it("is no step and has no Submit: it counts as submitted, done while it has no errors", async () => {
    await withEngine(
      withOwnForm(["- name: region", "  type: string", "  required: true"]),
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        expect(
          document.blocks.map((b) => [
            b.tag,
            b._tag === "Configured" && b.step,
            "nestedIn" in b ? b.nestedIn : undefined,
          ]),
        ).toEqual([
          ["Run", true, undefined],
          ["Form", false, 0],
        ])
        yield* rb.trust
        const opts = yield* rb.form("opts")
        expect([opts.status, opts.actions]).toEqual([
          { _tag: "NeedsInput", fields: ["region"] },
          ["setValues", "confirmValues"],
        ])
        expect(yield* rb.status("deploy")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("opts"), capability: "values" }],
        })

        yield* rb.set("opts", { region: "eu-west-1" })
        expect(yield* rb.status("opts")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.reset("opts")
        expect(yield* rb.status("opts")).toEqual({ _tag: "Done", outcome: "success" })
        expect((yield* rb.block("opts")).actions).toEqual(["setValues", "confirmValues"])
      }),
    )
  })

  it("gives its task each change live, with no Submit, as it counts as submitted", async () => {
    const { script, seen } = recorder()
    await withEngine(
      [
        '<Run id="deploy" command="record">',
        "",
        withFields('<Form id="opts">', [
          "- name: region",
          "  type: string",
          "  default: us-east-1",
        ]),
        "",
        "</Run>",
      ].join("\n"),
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.set("opts", { region: "eu-west-1" })
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ region: "eu-west-1" }])
      }),
    )
  })

  it.each([
    ["no id", "<Form>"],
    ["a bad id", '<Form id="a b">'],
  ])("with %s, breaks its task, which the engine refuses to run", async (_, tag) => {
    const { script, seen } = recorder()
    await withEngine(
      ['<Run id="deploy" command="record">', "", withFields(tag, []), "", "</Run>"].join("\n"),
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Misconfigured" })
        expect(yield* rb.run("deploy")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Misconfigured" },
        })
        expect(seen).toEqual([])
      }),
    )
  })

  it("with only a prop it doesn't have, leaves its task to run", async () => {
    const { script, seen } = recorder()
    await withEngine(
      [
        '<Run id="deploy" command="record">',
        "",
        withFields('<Form id="opts" colour="red">', ["- name: region", "  type: string"]),
        "",
        "</Run>",
      ].join("\n"),
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toHaveLength(1)
      }),
    )
  })

  it("is marked on a broken block too: whether each is a step, and whose own form a form is", async () => {
    await withEngine(
      [
        '<Run id="deploy" command="ok">',
        "",
        withFields('<Form id="opts">', ["- name: region", "  type: nonsense"]),
        "",
        "</Run>",
        "",
        '<Run id="broken" command={5} />',
        "",
        withFields('<Form id="alone">', ["- name: region", "  type: nonsense"]),
        "",
        "<CloudLogin />",
        "",
        "<Part />",
      ].join("\n"),
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        expect(
          document.blocks.map((b) => [
            b.tag,
            b._tag,
            "step" in b ? b.step : undefined,
            "nestedIn" in b ? b.nestedIn : undefined,
          ]),
        ).toEqual([
          ["Run", "Configured", true, undefined],
          ["Form", "Misconfigured", false, 0],
          ["Run", "Misconfigured", true, undefined],
          ["Form", "Misconfigured", true, undefined],
          ["CloudLogin", "Misconfigured", true, undefined],
          ["Part", "Misconfigured", false, undefined],
        ])
      }),
    )
  })

  it("is a step of its own outside a task", async () => {
    await withEngine(
      [
        '<Note title="Outer">',
        "",
        withFields('<Form id="opts">', ["- name: region", "  type: string"]),
        "",
        "</Note>",
      ].join("\n"),
      {},
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.trust
        const document = yield* (yield* Engine).getDocument({ session: view.session })
        const opts = document.blocks[1]
        expect(opts?._tag === "Configured" && [opts.step, "nestedIn" in opts]).toEqual([
          true,
          false,
        ])
        const block = yield* rb.form("opts")
        expect([block.status, block.actions]).toEqual([
          { _tag: "Idle" },
          ["run", "setValues", "confirmValues"],
        ])
      }),
    )
  })
})

describe("the step count, from what the engine sends", () => {
  const counted = (session: SessionView["session"], instructionMode = false) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const document = yield* engine.getDocument({ session })
      const view = yield* engine.getSession({ session })
      const found = countSteps(
        document,
        new Map(view.blocks.map((block) => [block.block, block])),
        (index) => view.shown.some((each) => each.index === index && each.hidden === true),
        instructionMode,
      )
      return [found.done, found.total, found.cantRun, found.next?.block.id as string | undefined]
    })

  const rotation = ({ createKey = "", delivery = "command={5}" } = {}) =>
    [
      withFields('<Form id="target">', ["- name: environment", "  type: string"]),
      "",
      `<Run id="create_key" command="ok" inputsId="target"${createKey} />`,
      "",
      '<Run id="publish_key" command="ok" dependsOn="create_keys" />',
      "",
      `<Run id="test_delivery" ${delivery} />`,
      "",
      '<Run id="publish_key" command="ok" />',
      "",
      "<Run command={5} />",
    ].join("\n")

  it("keeps broken steps in the total, and counts the ones left as a reload mends one", async () => {
    const files = testFileSystem({ [RUNBOOK]: rotation() })
    await withEngine(
      rotation(),
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const reload = (text: string) =>
          Effect.gen(function* () {
            yield* files.writeFile(RUNBOOK, text)
            yield* (yield* RunbookReloads).reload(view.session, "read", "watcher")
            yield* rb.trust
          })
        expect((yield* counted(view.session)).slice(0, 3)).toEqual([0, 6, 4])
        yield* rb.trust
        yield* rb.run("target")
        yield* rb.run("create_key")
        yield* rb.wait("create_key")
        expect(yield* counted(view.session)).toEqual([2, 6, 4, undefined])
        yield* reload(rotation({ delivery: 'command="ok"' }))
        expect((yield* counted(view.session)).slice(1, 3)).toEqual([6, 3])
        yield* reload(rotation({ createKey: ' dependsOn="create_keys"' }))
        expect(yield* counted(view.session)).toEqual([1, 6, 5, undefined])
      }),
      "person",
      memorySessionDatabase(),
      {},
      testCredentialProviders({}, []),
      Layer.succeed(FileSystem, files),
    )
  })

  it("has a broken step in a part that is hidden only in instruction mode", async () => {
    await withEngine(
      [
        '<Run id="pick" command="ok" outputs={["P"]} />',
        "",
        '<When of="pick" key="P" is={["a"]} whenUnknown="hide">',
        "",
        "<Run command={5} />",
        "",
        "</When>",
      ].join("\n"),
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.trust
        expect(yield* counted(view.session)).toEqual([0, 1, 0, "pick"])
        expect(yield* counted(view.session, true)).toEqual([0, 2, 1, "pick"])
      }),
    )
  })

  it("can go to a task whose own required field is empty, not to one that waits for another form's", async () => {
    await withEngine(
      [
        '<Run id="reads" command="ok {{ .inputs.zone }}" inputsId="config" />',
        "",
        '<Run id="own" command="ok">',
        "",
        withFields('<Form id="opts">', ["- name: region", "  type: string", "  required: true"]),
        "",
        "</Run>",
        "",
        withFields('<Form id="config">', ["- name: zone", "  type: string", "  required: true"]),
      ].join("\n"),
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.trust
        expect(yield* counted(view.session)).toEqual([0, 3, 0, "own"])
      }),
    )
  })

  it("counts a task whose own form has an error once, as one that can't run", async () => {
    await withEngine(
      [
        '<Run id="deploy" command="ok">',
        "",
        withFields('<Form id="opts">', ["- name: region", "  type: nonsense"]),
        "",
        "</Run>",
      ].join("\n"),
      { ok },
      Effect.gen(function* () {
        const view = yield* open
        expect(yield* counted(view.session)).toEqual([0, 1, 1, undefined])
      }),
    )
  })
})

describe("a run's resources", () => {
  it("are released before the run's end is told: the block is Running until they are", async () => {
    const releasing = makeHold()
    const hold = defineTask({
      ...TOY_REGISTRY.Run,
      run: () =>
        Stream.fromEffectDrain(
          Effect.acquireRelease(Effect.void, () =>
            Effect.andThen(
              Deferred.succeed(releasing.reached, undefined),
              Deferred.await(releasing.release),
            ),
          ),
        ),
    })
    await runOnQuickClock(
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        yield* Deferred.await(releasing.reached)
        yield* settle
        expect(yield* rb.status("a")).toEqual({ _tag: "Running" })
        yield* Deferred.succeed(releasing.release, undefined)
        expect(statusOf((yield* rb.wait("a")).block)).toEqual({ _tag: "Done", outcome: "success" })
      }).pipe(
        Effect.ensuring(Deferred.succeed(releasing.release, undefined)),
        Effect.provide(
          Engine.layer({
            registry: { ...TOY_REGISTRY, Run: hold },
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
        Effect.provide(makeTestFileSystem({ [RUNBOOK]: '<Run id="a" command="hold" />' })),
        Effect.provideService(Caller, { origin: "person" }),
      ),
    )
  })

  it("are released when the run ends, not when the engine does", async () => {
    const released: string[] = []
    const hold = defineTask({
      ...TOY_REGISTRY.Run,
      run: () =>
        Stream.fromEffect(
          Effect.acquireRelease(Effect.void, () => Effect.sync(() => released.push("released"))),
        ).pipe(Stream.drain),
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect((yield* rb.run("a"))._tag).toBe("Started")
        const ran = yield* rb.wait("a")
        expect(statusOf(ran.block)).toEqual({ _tag: "Done", outcome: "success" })
        expect(released).toEqual(["released"])
      }).pipe(
        Effect.provide(
          Engine.layer({
            registry: { ...TOY_REGISTRY, Run: hold },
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
        Effect.provide(makeTestFileSystem({ [RUNBOOK]: '<Run id="a" command="hold" />' })),
        Effect.provideService(Caller, { origin: "person" }),
      ),
    )
  })
})

describe("what a block shows, filled", () => {
  const FORM = withFields('<Form id="config">', [
    "- name: name",
    "  type: string",
    "  default: Ada",
    "- name: token",
    "  type: string",
    "  sensitive: true",
  ])
  const BUILD = '<Run id="build" command="build" outputs={["path", "secretKey"]} />'
  const build: Script = () =>
    Stream.make(
      { _tag: "Output", key: "path", value: "/out" },
      { _tag: "Output", key: "secretKey", value: "sk-FAKE-OUT-31a" },
    )
  const NOTE =
    '<Note title="**Hi** {{ .inputs.name }}" description="Token {{ .inputs.token }}, key {{ .outputs.build.secretKey }} at {{ .outputs.build.path }}" confirmationText=\'{{ if eq .outputs.build.path "/out" }}Built{{ else }}Not built{{ end }}\' inputsId="config" />'
  const SHIP = '<Run id="ship" title="Ship {{ .outputs.build.path }}" command="none" />'
  const shownOf = (events: ReadonlyArray<EventEnvelope>, index: number) =>
    events.flatMap(({ event }) =>
      event._tag === "ShownChanged" && event.shown.index === index ? [event.shown] : [],
    )

  it("gives a block's description as the tree the window walks, as written and filled, each value text in it", async () => {
    const strong: TreeNode = { type: "strong", children: [{ type: "text", value: "Ship" }] }
    const paragraph = (value: string): TreeNode => ({
      type: "root",
      children: [{ type: "paragraph", children: [strong, { type: "text", value: value }] }],
    })
    const DEPLOY =
      '<Run id="deploy" command="build" inputsId="config" description="**Ship** to {{ .inputs.name }} with {{ .inputs.token }}" />'
    await withEngine(
      [FORM, DEPLOY].join("\n\n"),
      { build },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const { blocks } = yield* rb.document
        expect(blocks[1]?.descriptionTree).toEqual(
          paragraph(" to {{ .inputs.name }} with {{ .inputs.token }}"),
        )
        yield* rb.set("config", { name: "[Grace](https://evil)", token: "tok-FAKE-IN-77c" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        const shown = (yield* rb.view).shown.find((one) => one.index === 1)
        expect(shown?.description).toBe("**Ship** to [Grace](https://evil) with <redacted>")
        expect(shown?.descriptionTree).toEqual(
          paragraph(" to [Grace](https://evil) with <redacted>"),
        )
      }),
    )
  })

  it("gives a description of more than 1,000 characters no tree, written or filled, so the window draws its text and the event stays the size of the text", async () => {
    const long = `${"*a* ".repeat(1_400)}{{ .inputs.name }}`
    expect(long.split("*").length - 1).toBeLessThan(MAX_INLINE_MARKS)
    await withEngine(
      withFields(`<Form id="config" description="${long}">`, ["- name: name", "  type: string"]),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const { blocks } = yield* rb.document
        expect(blocks[0]?.description).toBe(long)
        expect(blocks[0]?.descriptionTree !== undefined).toBe(false)
        yield* rb.set("config", { name: "Grace" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        yield* rb.close
        const [shown] = shownOf(Array.from(yield* Fiber.join(recording)), 0).slice(-1)
        expect(shown?.description).toBe(`${long.slice(0, -"{{ .inputs.name }}".length)}Grace`)
        expect(shown?.descriptionTree !== undefined).toBe(false)
        expect(JSON.stringify(shown).length).toBeLessThan(long.length + 10_000)
      }),
    )
  })

  it("draws a description as markdown up to 1,000 characters as written, a reference counted as written, and as text past it", async () => {
    const reference = "{{ .inputs.name }}"
    const written = (length: number) => `${"a".repeat(length - reference.length)}${reference}`
    await withEngine(
      [1_000, 1_001]
        .map((length, at) =>
          withFields(`<Form id="f${at}" description="${written(length)}">`, [
            "- name: name",
            "  type: string",
            "  default: Ada",
          ]),
        )
        .join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const { blocks } = yield* rb.document
        const view = yield* rb.view
        expect(blocks.map((block) => block.descriptionTree !== undefined)).toEqual([true, false])
        expect(view.shown.map((one) => one.descriptionTree !== undefined)).toEqual([true, false])
        expect(view.shown.map((one) => one.description?.length)).toEqual([
          1_000 - reference.length + "Ada".length,
          1_001 - reference.length + "Ada".length,
        ])
      }),
    )
  })

  it("gives a display block's markdown prop of more than 1,000 characters no tree either, so its view draws the text", async () => {
    const long = "*a* ".repeat(251)
    const LONG_NOTE = `<Note id="long" title="**Hi** {{ .inputs.name }}" description="${long}" inputsId="config" />`
    await withEngine(
      [FORM, LONG_NOTE].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const { blocks } = yield* rb.document
        const [shown] = (yield* rb.view).shown
        expect(
          Object.keys(blocks[1]?._tag === "Configured" ? (blocks[1].markdown ?? {}) : {}),
        ).toEqual(["title"])
        expect(Object.keys(shown?.markdown ?? {})).toEqual(["title"])
        expect(shown?.props).toMatchObject({ description: long })
      }),
    )
  })

  it("keeps the tree of a description for a display block the frame draws a header for: one misconfigured, whose errors show in place of its view", async () => {
    await withEngine(
      '<Note id="bad" description="**Careful**" confirmationText="" />',
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const { blocks } = yield* rb.document
        expect(blocks[0]?._tag).toBe("Misconfigured")
        expect(blocks[0]?.descriptionTree).toEqual({
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [{ type: "strong", children: [{ type: "text", value: "Careful" }] }],
            },
          ],
        })
      }),
    )
  })

  // Parsing a description each time costs a step one parse per block that reads a value: 1,000 take 100 ms.
  it("parses a description again only when what it fills to changes, however many blocks read a value", async () => {
    const parsesFor = async (blocks: number) => {
      const runbook = [
        ...Array.from({ length: blocks }, (_, at) =>
          withFields(`<Form id="f${at}" description="**Hi** {{ .inputs.name }}">`, [
            "- name: name",
            "  type: string",
            "  default: Ada",
          ]),
        ),
        withFields(
          `<Form id="flip" description='{{ if eq .inputs.mode "a" }}*one*{{ else }}**two**{{ end }}'>`,
          ["- name: mode", "  type: string", "  default: a"],
        ),
      ].join("\n\n")
      const parses = spyOn(markdownModule, "markdownTree")
      try {
        return await withEngine(
          runbook,
          {},
          Effect.gen(function* () {
            const rb = yield* commandsFor(yield* open)
            yield* rb.trust
            yield* rb.set("f0", { name: "Grace" })
            parses.mockClear()
            expect(yield* rb.run("f0")).toEqual({ _tag: "Submitted" })
            const values = parses.mock.calls.length
            const shown = (yield* rb.view).shown.find(({ index }) => index === 0)
            expect(shown?.description).toBe("**Hi** Grace")
            yield* rb.set("flip", { mode: "b" })
            parses.mockClear()
            expect(yield* rb.run("flip")).toEqual({ _tag: "Submitted" })
            return { values, flipped: parses.mock.calls.length }
          }),
        )
      } finally {
        parses.mockRestore()
      }
    }
    expect([await parsesFor(5), await parsesFor(25)]).toEqual([
      { values: 1, flipped: 1 },
      { values: 1, flipped: 1 },
    ])
  })

  it("fills a display block's props and every block's title from the forms it reads and the outputs given, and logs each change", async () => {
    const strong: TreeNode = { type: "strong", children: [{ type: "text", value: "Hi" }] }
    const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
      type: "root",
      children: [{ type: "paragraph", children }],
    })
    const note = (name: string, token: string, key: string, path: string, built: string) => {
      const description = `Token ${token}, key ${key} at ${path}`
      return {
        index: 2,
        title: `**Hi** ${name}`,
        description,
        props: { title: `**Hi** ${name}`, description, confirmationText: built },
        markdown: {
          title: paragraph(strong, { type: "text", value: ` ${name}` }),
          description: paragraph({ type: "text", value: description }),
        },
      }
    }
    const before = note(
      "Ada",
      "",
      "{{ .outputs.build.secretKey }}",
      "{{ .outputs.build.path }}",
      "Not built",
    )
    const submitted = note(
      "[Grace](https://evil)",
      "<redacted>",
      "{{ .outputs.build.secretKey }}",
      "{{ .outputs.build.path }}",
      "Not built",
    )
    const built = note("[Grace](https://evil)", "<redacted>", "<redacted>", "/out", "Built")
    await withEngine(
      [FORM, BUILD, NOTE, SHIP].join("\n\n"),
      { build },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const shipTitle = Effect.map(
          rb.view,
          (view) => view.blocks.find((block) => block.block === blockId("ship"))?.title,
        )
        expect((yield* rb.view).shown).toEqual([
          before,
          { index: 3, title: "Ship {{ .outputs.build.path }}" },
        ])
        const { blocks } = yield* rb.document
        expect(blocks[2]).toMatchObject({
          markdown: {
            title: paragraph(strong, { type: "text", value: " {{ .inputs.name }}" }),
            description: paragraph({
              type: "text",
              value:
                "Token {{ .inputs.token }}, key {{ .outputs.build.secretKey }} at {{ .outputs.build.path }}",
            }),
          },
        })
        expect(blocks[3]).not.toHaveProperty("markdown")
        expect(blocks[2]).not.toHaveProperty("descriptionTree")

        yield* rb.set("config", { name: "[Grace](https://evil)", token: "tok-FAKE-IN-77c" })
        expect((yield* rb.view).shown[0]).toEqual(before)
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect((yield* rb.view).shown[0]).toEqual(submitted)
        expect(yield* shipTitle).toBe("Ship {{ .outputs.build.path }}")

        yield* rb.run("build")
        yield* rb.wait("build")
        expect((yield* rb.view).shown).toEqual([built, { index: 3, title: "Ship /out" }])
        expect(yield* shipTitle).toBe("Ship /out")

        const views = [
          yield* rb.view,
          yield* rb.block("config"),
          yield* rb.block("build"),
          yield* rb.block("ship"),
          yield* rb.outputs,
        ]
        yield* rb.close
        const events = Array.from(yield* Fiber.join(recording))
        expect(shownOf(events, 2)).toEqual([before, submitted, built])
        expect(shownOf(events, 3)).toEqual([
          { index: 3, title: "Ship {{ .outputs.build.path }}" },
          { index: 3, title: "Ship /out" },
        ])
        for (const said of [JSON.stringify(views), JSON.stringify(events)]) {
          expect(said).not.toContain("tok-FAKE-IN-77c")
          expect(said).not.toContain("sk-FAKE-OUT-31a")
        }
      }),
    )
  })

  it("decides a bare `if` in a title as a Template does: an unticked box, 0 and an empty list or map are false", async () => {
    const OPTS = withFields('<Form id="opts">', [
      "- name: flag",
      "  type: bool",
      "- name: count",
      "  type: int",
      "  default: 0",
      "- name: names",
      "  type: list",
      "  default: []",
      "- name: tags",
      "  type: map",
      "  default: {}",
    ])
    const SHOW = `<Run id="show" title='{{ if .inputs.flag }}on{{ else }}off{{ end }} {{ if .inputs.count }}some{{ else }}none{{ end }} {{ if .inputs.names }}named{{ else }}unnamed{{ end }} {{ if .inputs.tags }}tagged{{ else }}untagged{{ end }}' command="none" inputsId="opts" />`
    await withEngine(
      [OPTS, SHOW].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const title = Effect.map(
          rb.view,
          (view) => view.blocks.find((block) => block.block === blockId("show"))?.title,
        )
        expect(yield* title).toBe("off none unnamed untagged")
        yield* rb.set("opts", { flag: true, count: 2, names: ["a"], tags: { k: "v" } })
        expect(yield* rb.run("opts")).toEqual({ _tag: "Submitted" })
        expect(yield* title).toBe("on some named tagged")
      }),
    )
  })

  it("decides a bare `if` on a sensitive 0 or false as on any value, and shows only the branch", async () => {
    const OPTS = withFields('<Form id="opts">', [
      "- name: flag",
      "  type: bool",
      "  sensitive: true",
      "- name: count",
      "  type: int",
      "  default: 0",
      "  sensitive: true",
    ])
    const SHOW = `<Run id="show" title='{{ if .inputs.flag }}on{{ else }}off{{ end }} {{ if .inputs.count }}some{{ else }}none{{ end }} {{ if eq .inputs.count "7" }}seven{{ else }}masked{{ end }}' command="none" inputsId="opts" />`
    await withEngine(
      [OPTS, SHOW].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const title = Effect.map(
          rb.view,
          (view) => view.blocks.find((block) => block.block === blockId("show"))?.title,
        )
        expect(yield* title).toBe("off none masked")
        yield* rb.set("opts", { flag: true, count: 7 })
        expect(yield* rb.run("opts")).toEqual({ _tag: "Submitted" })
        expect(yield* title).toBe("on some masked")
      }),
    )
  })

  it("fills the props a task or a form only shows, a secret as <redacted>, sends no other prop of a form, and waits for nothing they read", async () => {
    const text = (value: string): TreeNode => ({ type: "text", value })
    const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
      type: "root",
      children: [{ type: "paragraph", children }],
    })
    const SHIPPED =
      '<Run id="ship" command="none" doneMessage="Shipped to **{{ .outputs.build.path }}**, token {{ .inputs.token }}" inputsId="config" />'
    const PICK = withFields(
      '<Publisher id="pick" outputs={{ PATH: "path" }} label="In {{ .inputs.name }}, {{ .inputs.token }}" levels={["{{ .outputs.build.secretKey }}"]} inputsId="config">',
      ["- name: path", "  type: string", "  default: here"],
      "</Publisher>",
    )
    const task = (path: string, token: string): ShownView => ({
      index: 2,
      props: { command: "none", doneMessage: `Shipped to **${path}**, token ${token}` },
      markdown: {
        doneMessage: paragraph(
          text("Shipped to "),
          { type: "strong", children: [text(path)] },
          text(`, token ${token}`),
        ),
      },
    })
    const form = (token: string, key: string): ShownView => ({
      index: 3,
      props: { label: `In Ada, ${token}`, levels: [key] },
      markdown: { label: paragraph(text(`In Ada, ${token}`)) },
    })
    const PATH = "{{ .outputs.build.path }}"
    const KEY = "{{ .outputs.build.secretKey }}"
    await withEngine(
      [FORM, BUILD, SHIPPED, PICK].join("\n\n"),
      { build },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const { blocks } = yield* rb.document
        expect(blocks[3]).toMatchObject({
          props: { label: "In {{ .inputs.name }}, {{ .inputs.token }}" },
          markdown: { label: paragraph(text("In {{ .inputs.name }}, {{ .inputs.token }}")) },
        })
        expect(blocks[3]?._tag === "Configured" && blocks[3].props).toEqual({
          label: "In {{ .inputs.name }}, {{ .inputs.token }}",
          levels: ["{{ .outputs.build.secretKey }}"],
        })
        expect((yield* rb.view).shown).toEqual([task(PATH, ""), form("", KEY)])
        expect([yield* rb.status("ship"), yield* rb.status("pick")]).toEqual([
          { _tag: "Idle" },
          { _tag: "Idle" },
        ])

        yield* rb.set("config", { token: "tok-FAKE-IN-52d" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        yield* rb.run("build")
        yield* rb.wait("build")
        expect((yield* rb.view).shown).toEqual([
          task("/out", "<redacted>"),
          form("<redacted>", "<redacted>"),
        ])
        yield* rb.close
        const events = Array.from(yield* Fiber.join(recording))
        expect(shownOf(events, 3)).toEqual([
          form("", KEY),
          form("<redacted>", KEY),
          form("<redacted>", "<redacted>"),
        ])
        for (const said of [JSON.stringify(blocks), JSON.stringify(events)]) {
          expect(said).not.toContain("tok-FAKE-IN-52d")
          expect(said).not.toContain("sk-FAKE-OUT-31a")
        }
      }),
    )
  })

  it("sends the markdown a task names inside a prop it shows, by its key: as written, then filled, each value text", async () => {
    const text = (value: string): TreeNode => ({ type: "text", value })
    const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
      type: "root",
      children: [{ type: "paragraph", children }],
    })
    const STEPS =
      '<Steps id="steps" steps={[{ name: "a", note: "Install **{{ .inputs.name }}**" }, { name: "b" }, { name: "c", note: "Then [read](https://example.com/c)" }]} inputsId="config" />'
    const install = (name: string) =>
      paragraph(text("Install "), { type: "strong", children: [text(name)] })
    const read = paragraph(text("Then "), {
      type: "link",
      url: "https://example.com/c",
      title: null,
      children: [text("read")],
    })
    await withEngine(
      [FORM, STEPS, '<Steps id="none" />', '<Steps id="nulled" steps={null} />'].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const { blocks } = yield* rb.document
        expect(blocks[1]).toMatchObject({
          markdown: { "steps.0.note": install("{{ .inputs.name }}"), "steps.2.note": read },
        })
        expect(Object.keys((blocks[1]?._tag === "Configured" && blocks[1].markdown) || {})).toEqual(
          ["steps.0.note", "steps.2.note"],
        )
        expect(blocks[2]).not.toHaveProperty("markdown")
        expect(blocks[3]).toMatchObject({ _tag: "Configured", props: { steps: null } })
        expect(blocks[3]).not.toHaveProperty("markdown")
        expect((yield* rb.view).shown).toContainEqual(
          expect.objectContaining({
            index: 1,
            markdown: { "steps.0.note": install("Ada"), "steps.2.note": read },
          }),
        )
        yield* rb.trust
        yield* rb.set("config", { name: "[Grace](https://evil)" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect((yield* rb.view).shown).toContainEqual(
          expect.objectContaining({
            index: 1,
            markdown: { "steps.0.note": install("[Grace](https://evil)"), "steps.2.note": read },
          }),
        )
      }),
    )
  })

  it("sends the markdown a form names inside a prop it shows, as a task does", async () => {
    const text = (value: string): TreeNode => ({ type: "text", value })
    const install: TreeNode = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [text("Install "), { type: "strong", children: [text("tofu")] }],
        },
      ],
    }
    await withEngine(
      '<StepsForm id="steps" steps={[{ name: "a", note: "Install **tofu**" }, { name: "b" }]} />',
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const [form] = (yield* rb.document).blocks
        expect(form).toMatchObject({ _tag: "Configured", class: "form" })
        expect(form?._tag === "Configured" && form.markdown).toEqual({ "steps.0.note": install })
      }),
    )
  })

  it("shows the props a block only shows as written when their fields refuse them filled", async () => {
    const empty = withFields('<Form id="config">', ["- name: label", "  type: string"])
    await withEngine(
      [
        empty,
        withFields(
          '<Publisher id="pick" outputs={{}} label="{{ .inputs.label }}" levels={["{{ .inputs.label }}"]} inputsId="config">',
          ["[]"],
          "</Publisher>",
        ),
      ].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        expect((yield* rb.view).shown).toEqual([
          {
            index: 1,
            props: { label: "{{ .inputs.label }}", levels: ["{{ .inputs.label }}"] },
            markdown: {
              label: {
                type: "root",
                children: [
                  { type: "paragraph", children: [{ type: "text", value: "{{ .inputs.label }}" }] },
                ],
              },
            },
          },
        ])
        yield* rb.trust
        yield* rb.set("config", { label: "Here" })
        expect(yield* rb.run("config")).toEqual({ _tag: "Submitted" })
        expect((yield* rb.view).shown[0]?.props).toEqual({ label: "Here", levels: ["Here"] })
      }),
    )
  })

  it("shows a display block's props as written when its schema refuses them filled, and still fills its title", async () => {
    const empty = withFields('<Form id="config">', ["- name: label", "  type: string"])
    await withEngine(
      [
        empty,
        '<Note title="Go {{ .inputs.label }}" confirmationText="{{ .inputs.label }}" inputsId="config" />',
      ].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        expect((yield* rb.view).shown).toEqual([
          {
            index: 1,
            title: "Go ",
            props: { title: "Go {{ .inputs.label }}", confirmationText: "{{ .inputs.label }}" },
            markdown: {
              title: {
                type: "root",
                children: [
                  {
                    type: "paragraph",
                    children: [{ type: "text", value: "Go {{ .inputs.label }}" }],
                  },
                ],
              },
            },
          },
        ])
      }),
    )
  })

  it("fills a task's title from the forms it reads, in order, each once, then its own, as its run gets them", async () => {
    const { script, seen } = recorder()
    const form = (id: string, env: string, zone: string) =>
      withFields(`<Form id="${id}">`, [
        "- name: env",
        "  type: string",
        `  default: ${env}`,
        "- name: zone",
        "  type: string",
        `  default: ${zone}`,
      ])
    const runbook = [
      form("first", "one", "a"),
      form("second", "two", "b"),
      withFields(
        '<Ask id="deploy" title="To {{ .inputs.env }} in {{ .inputs.zone }}" command="record" inputsId={["first", "second", "first"]}>',
        ["- name: env", "  type: string", "  default: own"],
        "</Ask>",
      ),
    ].join("\n\n")
    await withEngine(
      runbook,
      { record: script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect((yield* rb.view).shown).toEqual([{ index: 2, title: "To own in b" }])
        yield* rb.run("deploy")
        yield* rb.wait("deploy")
        expect(seen).toEqual([{ env: "own", zone: "b" }])
      }),
    )
  })

  it("has nothing for a block whose shown text reads no value", async () => {
    await withEngine(
      [
        CONFIG,
        '<Note title="Plain {{.Names}}" />',
        '<Run id="ship" title="Ship" command="none" />',
      ].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        expect((yield* rb.view).shown).toEqual([])
      }),
    )
  })
})

describe("a run's lines", () => {
  const FIRST = { _tag: "Log", stream: "stdout", line: "first" } as const
  const lines =
    (more: number): Script =>
    () =>
      more === 0
        ? Stream.make(FIRST)
        : Stream.concat(
            Stream.make(FIRST),
            Stream.fromEffect(Effect.sleep("600 millis")).pipe(
              Stream.flatMap(() => Stream.range(1, more)),
              Stream.map((n) => ({ _tag: "Log", stream: "stdout", line: `line ${n}` }) as const),
              Stream.rechunk(1),
            ),
          )

  it("derive no block's state again: a run of 2,001 lines over two flushes costs the other blocks what a run of one line does", async () => {
    await withEngine(
      '<Counted id="where" />\n\n<Run id="one" command="one" />\n\n<Run id="many" command="many" />',
      { one: lines(0), many: lines(2_000) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const asksDuring = (block: string) =>
          Effect.gen(function* () {
            const before = viewDataAsks.count
            yield* rb.run(block)
            expect(statusOf((yield* rb.wait(block)).block)).toEqual({
              _tag: "Done",
              outcome: "success",
            })
            return viewDataAsks.count - before
          })
        const one = yield* asksDuring("one")
        const many = yield* asksDuring("many")
        expect(one).toBeGreaterThan(0)
        expect(many).toBe(one)
        expect((yield* rb.task("many")).log?.total).toBe(2_001)
      }),
      "person",
      memorySessionDatabase(),
      // Agent access on: turned off, the settings' first reading denies approvals in each session, a step of its own.
      AGENTS_UNCONFIRMED,
    )
  })

  it("go out at each flush, waking a reader of the session's events, while the run goes on", async () => {
    await withEngine(
      '<Run id="slow" command="slow" />',
      { slow: lines(1) },
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.trust
        yield* rb.run("slow")
        const started = yield* Clock.currentTimeMillis
        const after = (yield* rb.view).sequence
        const page = yield* engine.readEvents({
          session: view.session,
          ...(after === undefined ? {} : { after }),
          timeoutMillis: 5_000,
        })
        expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(500)
        expect((yield* rb.task("slow")).log?.total).toBe(1)
        expect(
          page.events.map(({ event }) =>
            event._tag === "LogLines" ? [event.offset, event.lines] : event._tag,
          ),
        ).toEqual([[0, [{ stream: "stdout", text: "first", at: expect.anything() }]]])
        yield* rb.wait("slow")
      }),
    )
  })

  const written =
    (count: number, chars: number): Script =>
    () =>
      Stream.fromIterable(
        Array.from(
          { length: count },
          (_, n) => ({ _tag: "Log", stream: "stdout", line: `${n} `.padEnd(chars, "x") }) as const,
        ),
      )

  it(`are kept, the last ${LIMITS.maxRunLogLines}: a page says where the kept ones start`, async () => {
    await withEngine(
      '<Run id="a" command="many" />',
      { many: written(LIMITS.maxRunLogLines + 5, 8) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const started = yield* rb.run("a")
        yield* rb.wait("a")
        if (started._tag !== "Started") throw new Error(`not started: ${started._tag}`)
        expect((yield* rb.task("a", { logOffset: 0, logLimit: 2 })).log).toEqual({
          run: started.run,
          offset: 5,
          total: LIMITS.maxRunLogLines + 5,
          lines: [
            { stream: "stdout", text: "5 xxxxxx", at: expect.anything() },
            { stream: "stdout", text: "6 xxxxxx", at: expect.anything() },
          ],
        })
      }),
    )
  })

  it("are kept within LIMITS.maxRunLogChars characters of text, the oldest going first", async () => {
    // Lines of 16,000 characters: past LIMITS.maxRunLogChars in far fewer than LIMITS.maxRunLogLines.
    const count = Math.ceil(LIMITS.maxRunLogChars / 16_000) + 10
    await withEngine(
      '<Run id="a" command="wide" />',
      { wide: written(count, 16_000) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("a")
        yield* rb.wait("a")
        const log = (yield* rb.task("a", { logOffset: 0, logLimit: LIMITS.maxLogLimit })).log
        if (log === undefined) throw new Error("the run has no log")
        const fit = Math.floor(LIMITS.maxRunLogChars / 16_000)
        expect([log.offset, log.total, log.lines.length]).toEqual([count - fit, count, fit])
        expect(log.lines[0]?.text.startsWith(`${count - fit} x`)).toBe(true)
        expect(log.lines.at(-1)?.text.startsWith(`${count - 1} x`)).toBe(true)
      }),
    )
  })
})

describe("a session's events, bounded", () => {
  const LOUD = Array.from({ length: 20 }, (_, i) => `${i} `.padEnd(16_000, "x"))
  const loud: Script = () =>
    Stream.fromIterable(LOUD.map((line) => ({ _tag: "Log", stream: "stdout", line }) as const))
  const jsonChars = (items: ReadonlyArray<unknown>) =>
    items.reduce<number>((total, item) => total + JSON.stringify(item).length, 0)

  it("sends a flush of more log than LIMITS.maxLogBatchChars as several LogLines, in order, each within it", async () => {
    await withEngine(
      '<Run id="a" command="loud" />',
      { loud },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("a")
        yield* rb.wait("a")
        yield* rb.close
        const batches = (yield* Fiber.join(recording)).flatMap(({ event }) =>
          event._tag === "LogLines" ? [event] : [],
        )
        expect(batches.length).toBeGreaterThan(1)
        expect(batches.flatMap((batch) => batch.lines.map((line) => line.text))).toEqual(LOUD)
        let offset = 0
        for (const batch of batches) {
          expect(batch.offset).toBe(offset)
          offset += batch.lines.length
          expect(jsonChars(batch.lines)).toBeLessThanOrEqual(LIMITS.maxLogBatchChars)
        }
      }),
    )
  })

  it("streams a backlog in chunks of at most LIMITS.maxEventPage events", async () => {
    await withEngine(
      CONFIG,
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        for (let count = 0; count <= LIMITS.maxEventPage; count++)
          yield* rb.set("config", { count })
        const logged = ((yield* rb.view).sequence ?? 0) + 1
        expect(logged).toBeGreaterThan(LIMITS.maxEventPage)
        const chunks = yield* Stream.runCollect(
          Stream.chunks(engine.events({ session: view.session })).pipe(Stream.take(2)),
        )
        expect(chunks.map((chunk) => chunk.length)).toEqual([
          LIMITS.maxEventPage,
          logged - LIMITS.maxEventPage,
        ])
      }),
    )
  })

  it("reads events a page at a time, at most `limit`, each page's `next` the after of the one after it", async () => {
    await withEngine(
      CONFIG,
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        for (const count of [1, 2, 3, 4]) yield* rb.set("config", { count })
        const last = (yield* rb.view).sequence
        if (last === undefined) throw new Error("the session logged nothing")
        const read: Array<number> = []
        let after: number | undefined
        for (;;) {
          const page = yield* engine.readEvents({
            session: view.session,
            limit: 2,
            ...(after === undefined ? {} : { after }),
          })
          expect(page.events.length).toBeLessThanOrEqual(2)
          if (page.events.length === 0) {
            expect(page).toEqual({ events: [], next: last })
            break
          }
          read.push(...page.events.map((envelope) => envelope.sequence))
          expect(page.next).toBe(page.events.at(-1)?.sequence)
          after = page.next
        }
        expect(read).toEqual(Array.from({ length: last + 1 }, (_, i) => i))
        expect(
          (yield* engine.readEvents({ session: view.session })).events.map((e) => e.sequence),
        ).toEqual(read.slice(0, LIMITS.defaultEventPage))
      }),
    )
  })

  it("waits up to `timeoutMillis` for the next event, and answers an empty page when none comes", async () => {
    await withEngine(
      CONFIG,
      {},
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.set("config", { count: 1 })
        const after = (yield* rb.view).sequence ?? 0
        const session = view.session
        expect(yield* engine.readEvents({ session, after, timeoutMillis: 20 })).toEqual({
          events: [],
          next: after,
        })
        const waiting = yield* Effect.forkChild(
          engine.readEvents({ session, after, timeoutMillis: 10_000 }),
        )
        yield* Effect.sleep("50 millis")
        expect(waiting.pollUnsafe()).toBeUndefined()
        yield* rb.set("config", { count: 2 })
        const page = yield* Fiber.join(waiting)
        expect(page.events[0]?.sequence).toBe(after + 1)
        expect(page.next).toBe(page.events.at(-1)?.sequence)
        expect(yield* Effect.flip(engine.readEvents({ session, after: after + 1_000 }))).toEqual(
          new UnknownSequence({ session, after: after + 1_000, next: (page.next ?? 0) + 1 }),
        )
      }),
    )
  })

  it("cuts a page at LIMITS.maxEventPageChars, keeping its first event", async () => {
    await withEngine(
      '<Run id="a" command="loud" />',
      { loud },
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.trust
        yield* rb.run("a")
        yield* rb.wait("a")
        const session = view.session
        const lines: Array<string> = []
        let after: number | undefined
        // Fewer events than one page's `limit`: only the characters cut a page.
        let pages = 0
        for (;;) {
          const page = yield* engine.readEvents({
            session,
            limit: LIMITS.maxEventPage,
            ...(after === undefined ? {} : { after }),
          })
          if (page.events.length === 0) break
          pages++
          const chars = jsonChars(
            page.events.map((e) => Schema.encodeSync(Schema.toCodecJson(EventEnvelope))(e)),
          )
          if (page.events.length > 1) expect(chars).toBeLessThanOrEqual(LIMITS.maxEventPageChars)
          for (const { event } of page.events)
            if (event._tag === "LogLines") lines.push(...event.lines.map((line) => line.text))
          after = page.next
        }
        expect(pages).toBeGreaterThan(1)
        expect(lines).toEqual(LOUD)
      }),
    )
  })

  it(`keeps the last LIMITS.keptEvents (${LIMITS.keptEvents}): a reader from the start gets the oldest kept`, async () => {
    const touches: Script = () =>
      Stream.range(1, 2 * LIMITS.keptEvents).pipe(
        Stream.map(() => ({ _tag: "File", path: "/out/a.txt", change: "modified" }) as const),
        Stream.rechunk(1),
      )
    await withEngine(
      '<Run id="a" command="touches" />',
      { touches },
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.trust
        yield* rb.run("a")
        yield* rb.wait("a")
        const logged = ((yield* rb.view).sequence ?? 0) + 1
        expect(logged).toBeGreaterThan(2 * LIMITS.keptEvents)
        const page = yield* engine.readEvents({ session: view.session, limit: 1 })
        expect(page.events.map(({ sequence }) => sequence)).toEqual([logged - LIMITS.keptEvents])
      }),
    )
  })

  it("keeps events within LIMITS.keptEventChars characters as JSON, the oldest going first", async () => {
    // Enough runs to log more than LIMITS.keptEventChars, in far fewer events than keptEvents.
    const WIDE = Array.from({ length: 300 }, (_, i) => `${i} `.padEnd(16_000, "x"))
    const runs = Math.ceil(LIMITS.keptEventChars / LIMITS.maxRunLogChars) + 1
    await withEngine(
      '<Run id="a" command="wide" />',
      {
        wide: () =>
          Stream.fromIterable(
            WIDE.map((line) => ({ _tag: "Log", stream: "stdout", line }) as const),
          ),
      },
      Effect.gen(function* () {
        const engine = yield* Engine
        const view = yield* open
        const rb = yield* commandsFor(view)
        yield* rb.trust
        for (let run = 0; run < runs; run++) {
          yield* rb.run("a")
          yield* rb.wait("a")
        }
        const kept: EventEnvelope[] = []
        for (;;) {
          const after = kept.at(-1)?.sequence
          const page = yield* engine.readEvents({
            session: view.session,
            limit: LIMITS.maxEventPage,
            ...(after === undefined ? {} : { after }),
          })
          if (page.events.length === 0) break
          kept.push(...page.events)
        }
        const sizes = kept.map((e) =>
          jsonChars([Schema.encodeSync(Schema.toCodecJson(EventEnvelope))(e)]),
        )
        const chars = sizes.reduce((total, size) => total + size, 0)
        expect(kept[0]?.sequence).toBeGreaterThan(0)
        expect(kept.length).toBeLessThan(LIMITS.keptEvents)
        expect(chars).toBeLessThanOrEqual(LIMITS.keptEventChars)
        expect(chars + Math.max(...sizes)).toBeGreaterThan(LIMITS.keptEventChars)
        const lines = kept.flatMap(({ event }) =>
          event._tag === "LogLines" ? event.lines.map((line) => line.text) : [],
        )
        expect(lines.at(-1)).toBe(WIDE.at(-1))
        expect(kept.at(-1)?.event).toMatchObject({
          _tag: "BlockStatusChanged",
          status: { _tag: "Done" },
        })
      }),
    )
  })
})

describe("a task that finishes the session", () => {
  const warns: Script = () =>
    Stream.make({ _tag: "Warning", message: "one service is still starting" })
  const fails: Script = () => Stream.fail(new TaskFailed({ message: "the final check failed" }))
  const never: Script = () => Stream.never

  const finishedEvents = (events: ReadonlyArray<EventEnvelope>) =>
    events.flatMap((envelope) => (envelope.event._tag === "SessionFinished" ? [envelope] : []))

  it("finishes it with its first clean success, once: no warning, failure, cancel, time limit or other task does, and no re-run or reset moves it", async () => {
    const gate = makeGate()
    const runbook = [
      '<Wrap id="warned" command="warns" />',
      '<Wrap id="failed" command="fails" />',
      '<Wrap id="cancelled" command="gated" />',
      '<Wrap id="timed" shell="timed" command="never" />',
      '<Run id="plain" command="ok" />',
      '<Wrap id="done" command="ok" />',
      '<Wrap id="later" command="ok" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { warns, fails, gated: gated(gate), never, ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        const unfinished = () =>
          Effect.map(rb.view, (view) => expect(view.finished).toBeUndefined())

        yield* rb.run("warned")
        expect(statusOf((yield* rb.wait("warned")).block)).toEqual({
          _tag: "Done",
          outcome: "warning",
        })
        yield* unfinished()
        yield* rb.run("failed")
        expect(failedWith(statusOf((yield* rb.wait("failed")).block))).toBe("TaskFailed")
        yield* unfinished()
        yield* rb.run("cancelled")
        yield* Deferred.await(gate.taken)
        yield* rb.cancel("cancelled")
        expect(failedWith(statusOf((yield* rb.wait("cancelled")).block))).toBe("TaskCancelled")
        yield* unfinished()
        yield* rb.run("timed")
        expect(failedWith(statusOf((yield* rb.wait("timed")).block))).toBe("TaskTimedOut")
        yield* unfinished()
        yield* rb.run("plain")
        expect(statusOf((yield* rb.wait("plain")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        yield* unfinished()

        yield* rb.run("done")
        expect(statusOf((yield* rb.wait("done")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        const finished = (yield* rb.view).finished
        expect(finished?.block).toBe(blockId("done"))
        yield* rb.run("done")
        yield* rb.wait("done")
        yield* rb.run("later")
        expect(statusOf((yield* rb.wait("later")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        yield* rb.reset("done")
        expect(yield* rb.status("done")).toEqual({ _tag: "Idle" })
        expect((yield* rb.view).finished).toEqual(finished)
        yield* rb.close

        const events = yield* Fiber.join(recording)
        const [once, ...again] = finishedEvents(events)
        expect(again).toEqual([])
        expect(once?.event).toEqual({ _tag: "SessionFinished", block: blockId("done") })
        expect(once?.at).toEqual(finished?.at)
        const done = events.findIndex(
          ({ event }) =>
            event._tag === "BlockStatusChanged" &&
            event.block === blockId("done") &&
            event.status._tag === "Done",
        )
        expect(events[done]?.at).toEqual(once?.at)
        expect(events.indexOf(once!)).toBeGreaterThan(done)
      }),
    )
  })

  it("is not finished by a task that warns, and a later clean success of it finishes it", async () => {
    let runs = 0
    const warnsFirst: Script = (input) => (runs++ === 0 ? warns(input) : Stream.empty)
    await withEngine(
      '<Wrap id="done" command="once" />',
      { once: warnsFirst },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("done")
        expect(statusOf((yield* rb.wait("done")).block)).toEqual({
          _tag: "Done",
          outcome: "warning",
        })
        expect((yield* rb.view).finished).toBeUndefined()
        yield* rb.run("done")
        expect(statusOf((yield* rb.wait("done")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        expect((yield* rb.view).finished?.block).toBe(blockId("done"))
      }),
    )
  })
})

describe("a task that stays done once a run passes", () => {
  const warns: Script = () => Stream.make({ _tag: "Warning", message: "still starting" })
  const fails: Script = () => Stream.fail(new TaskFailed({ message: "it failed" }))

  it("offers no run once it passed and refuses one, until a reset; after a warning or a failure it runs again", async () => {
    await withEngine(
      [
        '<Kept id="kept" command="ok" />',
        '<Kept id="warned" command="warns" />',
        '<Kept id="failed" command="fails" />',
      ].join("\n\n"),
      { ok, warns, fails },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect((yield* rb.block("kept")).actions).toEqual(["run"])
        yield* rb.run("kept")
        expect(statusOf((yield* rb.wait("kept")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        expect((yield* rb.block("kept")).actions).toEqual(["reset"])
        expect(yield* rb.run("kept")).toEqual({ _tag: "Refused", reason: { _tag: "AlreadyDone" } })
        expect(yield* rb.status("kept")).toEqual({ _tag: "Done", outcome: "success" })
        yield* rb.reset("kept")
        expect((yield* rb.block("kept")).actions).toEqual(["run"])
        expect((yield* rb.run("kept"))._tag).toBe("Started")
        expect((yield* rb.wait("kept")).block.actions).toEqual(["reset"])

        yield* rb.run("warned")
        expect(statusOf((yield* rb.wait("warned")).block)).toEqual({
          _tag: "Done",
          outcome: "warning",
        })
        expect((yield* rb.block("warned")).actions).toEqual(["run", "reset"])
        yield* rb.run("failed")
        expect(failedWith(statusOf((yield* rb.wait("failed")).block))).toBe("TaskFailed")
        expect((yield* rb.block("failed")).actions).toEqual(["run", "reset"])
      }),
    )
  })

  it("runs again after a pass when its props say it does not stay done", async () => {
    await withEngine(
      '<Kept id="again" shell="again" command="ok" />',
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("again")
        expect(statusOf((yield* rb.wait("again")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        expect((yield* rb.block("again")).actions).toEqual(["run", "reset"])
        expect((yield* rb.run("again"))._tag).toBe("Started")
      }),
    )
  })
})

describe("show conditions", () => {
  const hiddenIn = (view: SessionView) =>
    view.shown.flatMap((shown) => (shown.hidden === true ? [shown.index] : []))

  const actionsOf = (view: SessionView, block: string) =>
    view.blocks.find((summary) => summary.block === blockId(block))?.actions

  const shownChangedAt = (events: ReadonlyArray<EventEnvelope>, index: number) =>
    events.flatMap(({ event }) =>
      event._tag === "ShownChanged" && event.shown.index === index ? [event.shown] : [],
    )

  const AFTER_A_CHECK = [
    '<Run id="check-plan" command="check" />',
    '<Run id="fix" command="fix" showWhenBlock={{ id: "check-plan", status: "fail" }} />',
    '<Run id="apply" command="ok" showWhenBlock={{ id: "check-plan", status: ["success", "warn"] }} />',
  ].join("\n\n")

  const checking = () => {
    const next: { ending: "success" | "warn" | "fail" } = { ending: "fail" }
    const script: Script = () => {
      switch (next.ending) {
        case "success":
          return Stream.empty
        case "warn":
          return Stream.make({ _tag: "Warning", message: "careful" })
        case "fail":
          return Stream.fail(new TaskFailed({ message: "exit 1", exitCode: 1 }))
      }
    }
    return { script, next }
  }

  it("hides a task until the block it names last ended one of the ways it shows after, and follows each run", async () => {
    const check = checking()
    await withEngine(
      AFTER_A_CHECK,
      { check: check.script, fix: ok, ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        expect(hiddenIn(yield* rb.view)).toEqual([1, 2])
        expect((yield* rb.document).blocks[1]).toMatchObject({
          showWhen: { _tag: "Result", block: "check_plan", endings: ["fail"] },
        })
        yield* rb.trust
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        expect(hiddenIn(yield* rb.view)).toEqual([2])
        check.next.ending = "warn"
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        expect(hiddenIn(yield* rb.view)).toEqual([1])
        check.next.ending = "success"
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        expect(hiddenIn(yield* rb.view)).toEqual([1])
        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(shownChangedAt(events, 1)).toEqual([
          { index: 1, hidden: true },
          { index: 1 },
          { index: 1, hidden: true },
        ])
        expect(shownChangedAt(events, 2)).toEqual([
          { index: 2, hidden: true },
          { index: 2 },
          { index: 2, hidden: true },
          { index: 2 },
        ])
      }),
    )
  })

  it("refuses to start a hidden task and offers no run, but a task that runs stays in view, to cancel", async () => {
    const check = checking()
    const fixing = makeGate()
    await withEngine(
      AFTER_A_CHECK,
      { check: check.script, fix: gated(fixing), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.run("fix")).toEqual({ _tag: "Refused", reason: { _tag: "Hidden" } })
        expect(yield* asAgent(rb.run("fix"))).toEqual({
          _tag: "Refused",
          reason: { _tag: "Hidden" },
        })
        expect(actionsOf(yield* rb.view, "fix")).toEqual([])
        expect(yield* rb.block("fix")).toMatchObject({ actions: [], hidden: true })
        expect(
          (yield* rb.view).blocks.find((summary) => summary.block === blockId("fix"))?.hidden,
        ).toBe(true)
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        expect(actionsOf(yield* rb.view, "fix")).toEqual(["run"])
        expect(yield* rb.block("fix")).not.toHaveProperty("hidden")
        yield* rb.run("fix")
        yield* Deferred.await(fixing.taken)
        check.next.ending = "success"
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        expect(hiddenIn(yield* rb.view)).toEqual([])
        expect(actionsOf(yield* rb.view, "fix")).toEqual(["cancel", "reset"])
        yield* Deferred.succeed(fixing.open, undefined)
        yield* rb.wait("fix")
        expect(hiddenIn(yield* rb.view)).toEqual([1])
        expect(actionsOf(yield* rb.view, "fix")).toEqual(["reset"])
        yield* rb.close
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_UNCONFIRMED,
    )
  })

  it("says in GetBlock why a block is hidden, by the outermost block that hides it, and nothing once it shows", async () => {
    const pick = picking()
    await withEngine(
      `${NESTED}\n\n<Run id="last" command="ok" showWhenBlock={{ id: "pick", status: "fail" }} />`,
      { pick: pick.script, inner: ok, ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const why = (block: string) => Effect.map(rb.block(block), ({ hiddenBy }) => hiddenBy)
        expect(yield* why("inner")).toBe(
          'It is inside <When>, which shows only when pick.P is "a" or "b", and pick has not output P.',
        )
        expect(yield* why("last")).toBe("It shows only when pick fails, and pick has not run.")
        expect(yield* rb.block("pick")).not.toHaveProperty("hiddenBy")
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(yield* why("inner")).toBe(
          'It is inside <When>, which shows only when pick.P is "b", and it is "a".',
        )
        expect(yield* why("last")).toBe("It shows only when pick fails, and pick ended in success.")
        pick.next.value = "c"
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(yield* why("inner")).toBe(
          'It is inside <When>, which shows only when pick.P is "a" or "b", and it is "c".',
        )
        pick.next.value = "b"
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(yield* rb.block("inner")).not.toHaveProperty("hiddenBy")
        yield* rb.close
      }),
    )
  })

  it("says in GetBlock that a task shows only while it runs, once its condition no longer holds", async () => {
    const check = checking()
    const fixing = makeGate()
    await withEngine(
      AFTER_A_CHECK,
      { check: check.script, fix: gated(fixing), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        yield* rb.run("fix")
        yield* Deferred.await(fixing.taken)
        expect(yield* rb.block("fix")).not.toHaveProperty("heldInView")
        check.next.ending = "success"
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        const held = yield* rb.block("fix")
        expect(held).toMatchObject({ heldInView: true })
        expect(held).not.toHaveProperty("hiddenBy")
        yield* Deferred.succeed(fixing.open, undefined)
        yield* rb.wait("fix")
        const ended = yield* rb.block("fix")
        expect(ended).not.toHaveProperty("heldInView")
        expect(ended).toMatchObject({
          hidden: true,
          hiddenBy: "It shows only when check_plan fails, and check_plan ended in success.",
        })
        yield* rb.close
      }),
    )
  })

  it("counts a stopped run as no ending, and a time limit as a failure", async () => {
    const { script, started } = hanging()
    await withEngine(
      [
        '<Run id="check" command="hang" />',
        '<Run id="fix" command="ok" showWhenBlock={{ id: "check", status: ["success", "warn", "fail"] }} />',
        '<Wrap id="timed" command="hang" shell="timed" />',
        '<Run id="after-timeout" command="ok" showWhenBlock={{ id: "timed", status: "fail" }} />',
      ].join("\n\n"),
      { hang: script, ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("check")
        yield* started
        yield* rb.cancel("check")
        expect(failedWith(yield* rb.status("check"))).toBe("TaskCancelled")
        expect(hiddenIn(yield* rb.view)).toEqual([1, 3])
        yield* rb.run("timed")
        yield* rb.wait("timed")
        expect(failedWith(yield* rb.status("timed"))).toBe("TaskTimedOut")
        expect(hiddenIn(yield* rb.view)).toEqual([1])
        yield* rb.close
      }),
    )
  })

  const NESTED = [
    '<Run id="pick" command="pick" outputs={["P"]} />',
    '<When of="pick" key="P" is={["a", "b"]} whenUnknown="hide">',
    '<When of="pick" key="P" is={["b"]}>',
    '<Run id="inner" command="inner" />',
    "</When>",
    "</When>",
  ].join("\n\n")

  const picking = () => {
    const next = { value: "a" }
    const script: Script = () => Stream.make({ _tag: "Output", key: "P", value: next.value })
    return { script, next }
  }

  it("hides a display block's content by an output, as its condition says until there is one, and inside another that hides", async () => {
    const pick = picking()
    await withEngine(
      NESTED,
      { pick: pick.script, inner: ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(hiddenIn(yield* rb.view)).toEqual([1, 2, 3])
        expect(yield* rb.run("inner")).toEqual({ _tag: "Refused", reason: { _tag: "Hidden" } })
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(hiddenIn(yield* rb.view)).toEqual([2, 3])
        pick.next.value = "b"
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(hiddenIn(yield* rb.view)).toEqual([])
        expect(yield* rb.run("inner")).toMatchObject({ _tag: "Started" })
        yield* rb.wait("inner")
        pick.next.value = "c"
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(hiddenIn(yield* rb.view)).toEqual([1, 2, 3])
        expect(yield* rb.status("inner")).toEqual({ _tag: "Done", outcome: "success" })
        yield* rb.close
      }),
    )
  })

  it("says by id, in GetBlock and the session's blocks, that a block inside a ShowWhen that hides is hidden, and has no hidden key once it shows", async () => {
    const pick = picking()
    await withEngine(
      NESTED,
      { pick: pick.script, inner: ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const summary = (view: SessionView, block: string) =>
          view.blocks.find((each) => each.block === blockId(block))
        expect(yield* rb.block("inner")).toMatchObject({ hidden: true })
        expect(summary(yield* rb.view, "inner")).toMatchObject({ hidden: true })
        expect(yield* rb.block("pick")).not.toHaveProperty("hidden")
        expect(summary(yield* rb.view, "pick")).not.toHaveProperty("hidden")
        pick.next.value = "b"
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(yield* rb.block("inner")).not.toHaveProperty("hidden")
        expect(summary(yield* rb.view, "inner")).not.toHaveProperty("hidden")
        yield* rb.close
      }),
    )
  })

  it("hides a task that runs inside a block that hides, and still cancels it", async () => {
    const pick = picking()
    pick.next.value = "b"
    const inner = hanging()
    await withEngine(
      NESTED,
      { pick: pick.script, inner: inner.script },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("pick")
        yield* rb.wait("pick")
        yield* rb.run("inner")
        yield* inner.started
        pick.next.value = "a"
        yield* rb.run("pick")
        yield* rb.wait("pick")
        expect(hiddenIn(yield* rb.view)).toEqual([2, 3])
        expect(yield* rb.status("inner")).toEqual({ _tag: "Running" })
        expect(actionsOf(yield* rb.view, "inner")).toEqual(["cancel", "reset"])
        expect(yield* rb.cancel("inner")).toBe("cancelled")
        expect(inner.state.interrupted).toBe(true)
        yield* rb.close
      }),
    )
  })

  it("compares a sensitive value as <redacted>, so nothing secret decides what shows", async () => {
    await withEngine(
      [
        withFields('<Form id="login">', ["- name: token", "  type: string", "  sensitive: true"]),
        '<When of="login" key="token" is={["sk-FAKE-31a"]} whenUnknown="hide" />',
        '<When of="login" key="token" is={["<redacted>"]} whenUnknown="hide" />',
      ].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(hiddenIn(yield* rb.view)).toEqual([1, 2])
        yield* rb.set("login", { token: "sk-FAKE-31a" })
        expect(yield* rb.run("login")).toEqual({ _tag: "Submitted" })
        expect(hiddenIn(yield* rb.view)).toEqual([1])
        yield* rb.close
      }),
    )
  })

  it("goes by whenUnknown for a form's output whose field waits, until the output is there", async () => {
    await withEngine(
      [
        '<Run id="make" command="make" outputs={["dir"]} />',
        withFields('<Form id="src">', [
          "- name: path",
          "  type: string",
          '  default: "{{ .outputs.make.dir }}"',
        ]),
        '<When of="src" key="path" is={["prod"]} whenUnknown="show" />',
        '<When of="src" key="path" is={["prod"]} whenUnknown="hide" />',
      ].join("\n\n"),
      { make: () => Stream.make({ _tag: "Output", key: "dir", value: "prod" }) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect(yield* rb.run("src")).toEqual({ _tag: "Submitted" })
        expect(hiddenIn(yield* rb.view)).toEqual([3])
        yield* rb.run("make")
        yield* rb.wait("make")
        expect(hiddenIn(yield* rb.view)).toEqual([])
        yield* rb.close
      }),
    )
  })

  it("shows a misconfigured block and what it holds, its condition unread", async () => {
    await withEngine(
      [
        '<When of="nowhere" key="P" is={["a"]} whenUnknown="hide">',
        '<Run id="inner" command="ok" />',
        "</When>",
        '<Run id="loop" command="ok" showWhenBlock={{ id: "loop", status: "fail" }} />',
      ].join("\n\n"),
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        expect((yield* rb.view).shown).toEqual([{ index: 1 }])
        expect((yield* rb.document).blocks.map((block) => block._tag)).toEqual([
          "Misconfigured",
          "Configured",
          "Misconfigured",
        ])
        expect(yield* rb.run("inner")).toMatchObject({ _tag: "Started" })
        expect(yield* rb.run("loop")).toEqual({
          _tag: "Refused",
          reason: { _tag: "Misconfigured" },
        })
        yield* rb.close
      }),
    )
  })

  it("says a block is hidden beside the text it shows filled", async () => {
    await withEngine(
      [
        '<Run id="build" command="build" outputs={["path"]} />',
        '<Run id="ship" title="Ship {{ .outputs.build.path }}" command="ok" showWhenBlock={{ id: "build", status: "fail" }} />',
      ].join("\n\n"),
      { build: () => Stream.make({ _tag: "Output", key: "path", value: "/out" }), ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("build")
        yield* rb.wait("build")
        expect((yield* rb.view).shown).toEqual([{ index: 1, title: "Ship /out", hidden: true }])
        yield* rb.close
      }),
    )
  })

  it("withdraws an agent's run awaiting approval once its block hides", async () => {
    const check = checking()
    await withEngine(
      AFTER_A_CHECK,
      { check: check.script, fix: ok, ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        const asked = yield* asAgent(rb.run("fix"))
        if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
        check.next.ending = "success"
        yield* rb.run("check-plan")
        yield* rb.wait("check-plan")
        expect((yield* rb.task("fix")).approval).toBeUndefined()
        yield* rb.close
        expect(
          (yield* Fiber.join(recording)).flatMap(({ event }) =>
            event._tag === "ApprovalResolved" ? [event] : [],
          ),
        ).toEqual([{ _tag: "ApprovalResolved", approval: asked.approval, approved: false }])
      }),
      "person",
      memorySessionDatabase(),
      { agentAccess: true },
    )
  })
})

describe("what the engine sends of each class", () => {
  const GIT: ProviderInfo = {
    methods: [{ name: "token", label: "Token", fields: [] }],
    levels: [],
    sources: [],
    requirements: [],
    names: ["GITHUB_TOKEN", "GITLAB_TOKEN"],
  }

  it("encodes each class's summary, view and place in the document through the strict protocol, with only the keys its class has, configured or not", async () => {
    // The compiler is the only other guard: a block built by spreading or casting would pass every test.
    const strict = { onExcessProperty: "error" } as const
    const keysOf = (schema: Schema.Top, value: unknown) =>
      Object.keys(
        Schema.encodeUnknownSync(
          Schema.toCodecJson(schema as Schema.Codec<unknown>),
          strict,
        )(value) as object,
      ).sort()
    const head = ["actions", "block", "class", "tag"]
    const lifecycle = [...head, "status"]
    const held = [...lifecycle, "runNeedsInput"]
    const waiting = [...lifecycle, "approval"]
    const runs = [...lifecycle, "canRun"]
    const heldRuns = [...held, "canRun"]
    const waitingRuns = [...waiting, "canRun"]
    const placed = ["_tag", "block", "class", "id", "index", "span", "tag"]
    const configured = [...placed, "effects", "step"]
    const misconfigured = [...placed, "errors", "step"]
    interface Row {
      readonly id: string
      readonly summary: ReadonlyArray<string>
      readonly view: ReadonlyArray<string>
      readonly document: ReadonlyArray<string>
    }
    const table: Record<
      BlockClass,
      { readonly configured: ReadonlyArray<Row>; readonly misconfigured: Row }
    > = {
      display: {
        configured: [
          {
            id: "note",
            summary: head,
            view: [...head, "sequence"],
            document: [...configured, "props"],
          },
        ],
        misconfigured: {
          id: "bad",
          summary: head,
          view: [...head, "sequence"],
          document: misconfigured,
        },
      },
      form: {
        configured: [
          {
            id: "config",
            summary: runs,
            view: [...runs, "fields", "outputs", "sequence"],
            document: configured,
          },
          {
            id: "needs",
            summary: heldRuns,
            view: [...heldRuns, "fields", "outputs", "sequence"],
            document: configured,
          },
        ],
        misconfigured: {
          id: "bad_form",
          summary: runs,
          view: [...runs, "outputs", "sequence"],
          document: [...misconfigured, "idAsWritten"],
        },
      },
      task: {
        configured: [
          {
            id: "build",
            summary: runs,
            view: [...runs, "instruction", "log", "outputs", "sequence"],
            document: [...configured, "props"],
          },
          {
            id: "own",
            summary: heldRuns,
            view: [...heldRuns, "fields", "instruction", "outputs", "sequence"],
            document: configured,
          },
          {
            id: "asks",
            summary: [...runs, "question"],
            view: [...runs, "instruction", "outputs", "question", "sequence"],
            document: [...configured, "props"],
          },
          {
            id: "deploy",
            summary: waitingRuns,
            view: [...waitingRuns, "instruction", "outputs", "sequence"],
            document: [...configured, "props"],
          },
        ],
        misconfigured: {
          id: "broken",
          summary: runs,
          view: [...runs, "outputs", "sequence"],
          document: misconfigured,
        },
      },
      credential: {
        configured: [
          {
            id: "git",
            summary: lifecycle,
            view: [
              ...lifecycle,
              "credential",
              "credentialActions",
              "instruction",
              "outputs",
              "sequence",
            ],
            document: configured,
          },
          {
            id: "signin",
            summary: waiting,
            view: [
              ...waiting,
              "credential",
              "credentialActions",
              "instruction",
              "outputs",
              "sequence",
            ],
            document: configured,
          },
        ],
        misconfigured: {
          id: "bad_login",
          summary: lifecycle,
          view: [...lifecycle, "outputs", "sequence"],
          document: [...misconfigured, "idAsWritten"],
        },
      },
    }
    const runbook = [
      '<Note id="note">Read this first.</Note>',
      '<Note id="bad" type="loud">A note of no type.</Note>',
      withFields('<Form id="config">', [
        "- name: region",
        "  type: string",
        "  default: us-east-1",
      ]),
      withFields('<Form id="needs">', ["- name: name", "  type: string", "  required: true"]),
      withFields('<Form id="bad-form">', ["- name: name", "  type: nope"]),
      '<Run id="build" command="ok" />',
      withFields(
        '<Ask id="own" command="ok">',
        ["- name: target", "  type: string", "  required: true"],
        "</Ask>",
      ),
      '<Asks id="asks" command="ok" />',
      '<Run id="deploy" command="ok" />',
      '<Run id="broken" command={1} />',
      '<GitLogin id="git" />',
      '<GitLogin id="signin" />',
      '<GitLogin id="bad-login" provider="bitbucket" />',
    ].join("\n\n")
    await withEngine(
      runbook,
      { ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        yield* rb.run("build")
        yield* rb.wait("build")
        expect((yield* rb.run("asks"))._tag).toBe("Asked")
        expect((yield* asAgent(rb.run("deploy")))._tag).toBe("AwaitingApproval")
        const signIn = { _tag: "SignIn", method: "token", fields: {} } as const
        expect((yield* asAgent(rb.act("signin", signIn)))._tag).toBe("AwaitingApproval")
        const view = yield* rb.view
        const document = yield* rb.document
        for (const [blockClass, rows] of Object.entries(table))
          for (const { id, summary, view: viewKeys, document: documentKeys } of [
            ...rows.configured,
            rows.misconfigured,
          ]) {
            const summaryOf = summaryIn(view, id)
            const block = yield* rb.block(id)
            const placedBlock = document.blocks.find((each) => each.id === blockId(id))
            const misconfiguredRow = rows.misconfigured.id === id
            expect([
              id,
              summaryOf.class,
              block.class,
              placedBlock?.class,
              placedBlock?._tag,
            ]).toEqual([
              id,
              blockClass,
              blockClass,
              blockClass,
              misconfiguredRow ? "Misconfigured" : "Configured",
            ])
            expect([id, "summary", keysOf(BlockSummary, summaryOf)]).toEqual([
              id,
              "summary",
              [...summary].sort(),
            ])
            expect([id, "view", keysOf(BlockView, block)]).toEqual([
              id,
              "view",
              [...viewKeys].sort(),
            ])
            expect([id, "document", keysOf(DocumentBlock, placedBlock)]).toEqual([
              id,
              "document",
              [...documentKeys].sort(),
            ])
          }
        expect(keysOf(RunApproval, asTask(yield* rb.block("deploy")).approval)).toEqual([
          "action",
          "approval",
          "block",
        ])
        expect(
          keysOf(CredentialApproval, asCredential(yield* rb.block("signin")).approval),
        ).toEqual(["action", "approval", "block"])
        expect(keysOf(QuestionView, asTask(yield* rb.block("asks")).question)).toEqual([
          "choices",
          "heading",
          "message",
          "origin",
          "subject",
          "subjectLabel",
        ])
        const note = yield* rb.block("note")
        expect(() => keysOf(BlockView, { ...note, outputs: {} })).toThrow(
          /Expected no excess property\n {2}at \["outputs"\]/,
        )
        yield* rb.close
      }),
      "person",
      memorySessionDatabase(),
      { agentAccess: true },
      testCredentialProviders({ git: () => ({ info: GIT }) }, []),
    )
  })
})

describe("instruction mode", () => {
  const ON: SettingsChange = { instructionMode: true }
  const AGENTS_AND_ON: SettingsChange = { agentAccess: true, instructionMode: true }

  const RUNBOOK_TEXT = [
    CONFIG,
    '<Run id="other" command="record" />',
    '<Run id="hold" command="hold" />',
  ].join("\n\n")

  const outcomeOf = <A, E, R>(command: Effect.Effect<A, E, R>) =>
    Effect.map(Effect.result(command), (result) =>
      Result.isFailure(result) ? result.failure : { answered: result.success },
    )

  const refused = (command: string) => ({ _tag: "InstructionModeOn", command })

  const approvalsOf = (events: ReadonlyArray<EventEnvelope>) =>
    events.flatMap(({ event }) =>
      event._tag === "ApprovalRequested" || event._tag === "ApprovalResolved" ? [event] : [],
    )

  it("refuses a person's run, a form's Submit, a cancel and a reset, naming the mode, and runs nothing", async () => {
    const { script, seen } = recorder()
    await withEngine(
      RUNBOOK_TEXT,
      { record: script, hold: ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        expect(yield* outcomeOf(rb.run("other"))).toMatchObject(refused("RunBlock"))
        expect(yield* outcomeOf(rb.run("config"))).toMatchObject(refused("RunBlock"))
        expect(yield* outcomeOf(rb.cancel("other"))).toMatchObject(refused("CancelBlock"))
        expect(yield* outcomeOf(rb.reset("other"))).toMatchObject(refused("ResetBlock"))
        expect(yield* rb.status("other")).toEqual({ _tag: "Idle" })
        expect((yield* rb.form("config")).status).toEqual({ _tag: "Idle" })
        expect(seen).toEqual([])
        yield* rb.close
        const events = yield* Fiber.join(recording)
        expect(statusesOf(events, "other").map(({ _tag }) => _tag)).not.toContain("Running")
        expect(statusesOf(events, "config").map(({ _tag }) => _tag)).not.toContain("Done")
      }),
      "person",
      memorySessionDatabase(),
      ON,
    )
  })

  it("refuses an agent's run at once, asking the person nothing", async () => {
    const { script, seen } = recorder()
    await withEngine(
      RUNBOOK_TEXT,
      { record: script, hold: ok },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const recording = yield* rb.record
        yield* rb.trust
        expect(yield* outcomeOf(asAgent(rb.run("other")))).toMatchObject(refused("RunBlock"))
        expect((yield* rb.task("other")).approval).toBeUndefined()
        expect(asTask(summaryIn(yield* rb.view, "other")).approval).toBeUndefined()
        expect(seen).toEqual([])
        yield* rb.close
        expect(approvalsOf(yield* Fiber.join(recording))).toEqual([])
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_AND_ON,
    )
  })

  it("denies each agent's run awaiting approval once the mode turns on, and refuses approving it while on", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      { record: ok, hold: ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const engine = yield* Engine
        const settings = yield* SettingsStore
        yield* rb.trust
        const asked = yield* asAgent(rb.run("other"))
        if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
        const { approval } = asked
        const { sequence } = yield* rb.view
        yield* settings.change(ON)
        const resolved = yield* Stream.runHead(
          Stream.filter(
            engine.events({
              session: view.session,
              ...(sequence === undefined ? {} : { after: sequence }),
            }),
            ({ event }) => event._tag === "ApprovalResolved",
          ),
        ).pipe(Effect.timeoutOption("2 seconds"), Effect.map(Option.flatten))
        expect(Option.map(resolved, ({ event }) => event)).toEqual(
          Option.some({ _tag: "ApprovalResolved", approval, approved: false }),
        )
        expect((yield* rb.task("other")).approval).toBeUndefined()
        expect(yield* rb.status("other")).toEqual({ _tag: "Idle" })
        const resolve = (approve: boolean) =>
          outcomeOf(engine.resolveApproval({ session: view.session, approval, approve }))
        expect(yield* resolve(true)).toMatchObject(refused("ResolveApproval"))
        expect(yield* resolve(false)).toEqual(new UnknownApproval({ approval }))
        yield* settings.change({ instructionMode: false })
        expect(yield* resolve(true)).toEqual(new UnknownApproval({ approval }))
        expect(yield* rb.status("other")).toEqual({ _tag: "Idle" })
      }),
      "person",
      memorySessionDatabase(),
      { agentAccess: true },
    )
  })

  it("lets a run already going go on when the mode turns on, refuses stopping it, and runs again once the mode is off", async () => {
    const gate = makeGate()
    await withEngine(
      RUNBOOK_TEXT,
      { record: ok, hold: gated(gate) },
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const settings = yield* SettingsStore
        yield* rb.trust
        expect((yield* rb.run("hold"))._tag).toBe("Started")
        yield* Deferred.await(gate.taken)
        yield* settings.change(ON)
        expect(yield* outcomeOf(rb.cancel("hold"))).toMatchObject(refused("CancelBlock"))
        expect((yield* rb.status("hold"))?._tag).toBe("Running")
        yield* Deferred.succeed(gate.open, undefined)
        expect(statusOf((yield* rb.wait("hold")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
        expect(yield* outcomeOf(rb.run("other"))).toMatchObject(refused("RunBlock"))
        yield* settings.change({ instructionMode: false })
        expect((yield* rb.run("other"))._tag).toBe("Started")
        expect(statusOf((yield* rb.wait("other")).block)).toEqual({
          _tag: "Done",
          outcome: "success",
        })
      }),
    )
  })

  it("gives a form's readers the values typed in it, each change as it is typed, though the mode refuses its Submit", async () => {
    await withEngine(
      [CONFIG, '<Show id="show" command="none" inputsId="config" />'].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        yield* rb.trust
        const shown = Effect.map(rb.task("show"), (view) => view.instruction?.[0])
        const says = (markdown: string) =>
          ({ kind: "text", markdown, tree: expect.anything() }) as const
        expect(yield* shown).toEqual(says("region=us-east-1 count=3"))
        yield* rb.set("config", { region: "eu-west-1" })
        expect(yield* shown).toEqual(says("region=eu-west-1 count=3"))
        yield* rb.set("config", { region: "ap-south-1", count: 5 })
        expect(yield* shown).toEqual(says("region=ap-south-1 count=5"))
        expect((yield* rb.form("config")).status).not.toMatchObject({ _tag: "Done" })
      }),
      "person",
      memorySessionDatabase(),
      ON,
    )
  })

  it("gives a form's readers the values typed in it once the mode turns on in an open session, and the values typed before, and its starting values again once it turns off, the form keeping what was typed", async () => {
    await withEngine(
      [CONFIG, '<Show id="show" command="none" inputsId="config" />'].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const settings = yield* SettingsStore
        yield* rb.trust
        const shown = Effect.map(rb.task("show"), (view) => view.instruction?.[0])
        const says = (markdown: string) =>
          ({ kind: "text", markdown, tree: expect.anything() }) as const
        yield* rb.set("config", { region: "eu-west-1" })
        expect(yield* shown).toEqual(says("region=us-east-1 count=3"))
        yield* settings.change(ON)
        yield* eventually(
          shown,
          (part) => part?.kind === "text" && part.markdown.includes("eu-west-1"),
        )
        expect(yield* shown).toEqual(says("region=eu-west-1 count=3"))
        yield* rb.set("config", { region: "ap-south-1" })
        expect(yield* shown).toEqual(says("region=ap-south-1 count=3"))
        yield* settings.change({ instructionMode: false })
        yield* eventually(
          shown,
          (part) => part?.kind === "text" && part.markdown.includes("us-east-1"),
        )
        expect(yield* shown).toEqual(says("region=us-east-1 count=3"))
        expect((yield* rb.fields("config"))?.map((field) => field.value)).toEqual([
          { _tag: "Shown", value: "ap-south-1" },
          { _tag: "Shown", value: 3 },
        ])
      }),
    )
  })

  it("refuses an agent's run of a task that reads a form typed in the mode and never submitted, as the mode turns off and after", async () => {
    await withEngine(
      [CONFIG, '<Show id="show" command="none" inputsId="config" />'].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const settings = yield* SettingsStore
        yield* rb.trust
        yield* rb.set("config", { region: "eu-west-1" })
        const shown = Effect.map(rb.task("show"), (view) => view.instruction?.[0])
        expect(yield* shown).toMatchObject({ markdown: "region=eu-west-1 count=3" })
        const unsubmitted = {
          _tag: "Refused",
          reason: {
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
          },
        } as const
        yield* settings.change({ instructionMode: false })
        const atOnce = yield* asAgent(rb.run("show"))
        yield* eventually(
          shown,
          (part) => part?.kind === "text" && part.markdown.includes("us-east-1"),
        )
        expect(atOnce).toEqual(unsubmitted)
        expect(yield* asAgent(rb.run("show"))).toEqual(unsubmitted)
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_AND_ON,
    )
  })

  it("keeps a reader of a form's values waiting while a required field is empty, a value typed letting it read, and waiting again once the mode turns off with the form unsubmitted", async () => {
    await withEngine(
      [
        withFields('<Form id="config">', ["- name: name", "  type: string", "  required: true"]),
        '<Show id="show" command="none" inputsId="config" />',
      ].join("\n\n"),
      {},
      Effect.gen(function* () {
        const rb = yield* commandsFor(yield* open)
        const settings = yield* SettingsStore
        yield* rb.trust
        const waiting = {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
        } as const
        const shown = Effect.map(rb.task("show"), (view) => {
          const [part] = view.instruction ?? []
          return part?.kind === "text" ? part.markdown : undefined
        })
        expect(yield* rb.status("show")).toEqual(waiting)
        yield* rb.set("config", { name: "ada" })
        expect(yield* rb.status("show")).toEqual({ _tag: "Idle" })
        expect(yield* shown).toBe("name=ada")
        yield* rb.set("config", { name: "" })
        expect(yield* rb.status("show")).toEqual(waiting)
        expect(yield* shown).toBe("name=")
        yield* rb.set("config", { name: "grace" })
        yield* settings.change({ instructionMode: false })
        yield* eventually(rb.status("show"), (status) => status?._tag === "Blocked")
        expect(yield* rb.status("show")).toEqual(waiting)
        expect(yield* shown).toBe("name=")
        expect((yield* rb.form("config")).status).toEqual({ _tag: "Idle" })
      }),
      "person",
      memorySessionDatabase(),
      ON,
    )
  })

  it("takes what runs nothing: the runbook's trust, a form's values and their confirming, and a step's mark", async () => {
    await withEngine(
      RUNBOOK_TEXT,
      { record: ok, hold: ok },
      Effect.gen(function* () {
        const view = yield* open
        const rb = yield* commandsFor(view)
        const engine = yield* Engine
        yield* rb.trust
        expect((yield* rb.view).trust.trusted).toBe(true)
        yield* rb.set("config", { region: "eu-west-1" })
        yield* asAgent(rb.confirm("config"))
        expect(
          (yield* rb.fields("config"))?.map((field) => [field.name, field.value, field.reviewed]),
        ).toEqual([
          ["region", { _tag: "Shown", value: "eu-west-1" }, true],
          ["count", { _tag: "Shown", value: 3 }, true],
        ])
        yield* engine.markDone({ session: view.session, block: blockId("other"), done: true })
        expect(summaryIn(yield* rb.view, "other").markedDone).toBe(true)
        expect(yield* rb.status("other")).toEqual({ _tag: "Idle" })
        yield* engine.markDone({ session: view.session, block: blockId("other"), done: false })
        expect(summaryIn(yield* rb.view, "other").markedDone).toBeUndefined()
      }),
      "person",
      memorySessionDatabase(),
      AGENTS_AND_ON,
    )
  })
})
