import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineTask,
  type OutputDecls,
  type TaskReads,
} from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller, LIMITS, type SessionId, type SettingsChange } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const RUNBOOK_TEXT = [
  '<Form id="config">',
  "```yaml",
  "- name: Name",
  "  type: string",
  "  default: web",
  "- name: Label",
  "  type: string",
  '  default: "{{ .Name | upper }}"',
  "```",
  "</Form>",
  '<Run id="say" inputsId="config" env={{ LABEL: "{{ .inputs.Label }}" }} />',
  '<Spy id="spy" inputsId="config" />',
].join("\n")

const seenReads: TaskReads[] = []

const spy = defineTask({
  name: "Spy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: (_p, reads) => {
    seenReads.push(reads)
    return []
  },
})

const ownRuns: string[] = []

const own = defineTask({
  name: "Own",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ variables: Schema.Array(ToyField) }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: [],
  outputs: (): OutputDecls<string> => ({}),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
  run: () => Stream.fromEffectDrain(Effect.sync(() => void ownRuns.push("own"))),
  instruction: () => [],
})

const withGatedRenderer = <A, E>(
  program: (gate: Deferred.Deferred<void>) => Effect.Effect<A, E, Engine | Caller>,
  settings: SettingsChange = {},
  runbook: string = RUNBOOK_TEXT,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const renderer = Layer.succeed(BoilerplateRenderer, {
        renderFile: () => Effect.die("a value renders within its bounds"),
        renderFileStrict: () => Effect.die("a value renders within its bounds"),
        renderPreview: (template, variables) =>
          Effect.gen(function* () {
            yield* Deferred.await(gate)
            const text = String(variables["Name"]).toUpperCase()
            return {
              text: template === "{{ .Name | upper }}" ? text : template,
              length: text.length,
            }
          }),
        renderTemplate: () => Effect.die("a value renders no folder"),
      })
      return yield* program(gate).pipe(
        Effect.provide(
          Engine.layer({
            registry: { ...TOY_REGISTRY, Spy: spy, Own: own },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore(settings)),
        Effect.provide(testSessionStore({})),
        Effect.provide(makeTestGitClient()),
        Effect.provide(renderer),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }))),
        Effect.provideService(Caller, { origin: "person" }),
        Effect.provide(TestClock.layer()),
      )
    }),
  )

const OWN_FIELDS = [
  "```yaml",
  "- name: Name",
  "  type: string",
  "  default: web",
  "- name: Label",
  "  type: string",
  '  default: "{{ .Name | upper }}"',
  "```",
]

const OWN_READING = [
  '<Own id="own" env={{ LABEL: "{{ .inputs.Label }}" }}>',
  ...OWN_FIELDS,
  "</Own>",
].join("\n")
const OWN_CONDITION = [
  '<Own id="own" env={{ X: "{{ if .inputs.Label }}a{{ else }}b{{ end }}" }}>',
  ...OWN_FIELDS,
  "</Own>",
].join("\n")
const OWN_NOT_READING = ['<Own id="own">', ...OWN_FIELDS, "</Own>"].join("\n")

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  yield* engine.trustSession({ session, hash: trust.hash })
  return session
})

const statusOfSay = (session: SessionId) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    return statusOf(yield* engine.getBlock({ session, block: blockId("say") }))
  })

const afterRender = (session: SessionId) =>
  Effect.gen(function* () {
    for (let yields = 0; yields < 1_000; yields++) {
      const status = yield* statusOfSay(session)
      if (status._tag !== "Blocked") return status
      yield* Effect.yieldNow
    }
    return yield* statusOfSay(session)
  })

const WAITING_FOR_CONFIG = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
} as const

describe("a task whose inputsId form has a field still rendering", () => {
  it("is Blocked, waiting for the form's values, and refuses a run once the render wait is over, then runs when the field is rendered", async () => {
    const seen = await withGatedRenderer((gate) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const session = yield* opened
        const whileRendering = yield* statusOfSay(session)
        const run = yield* Effect.forkChild(engine.runBlock({ session, block: blockId("say") }))
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
        const refused = yield* Fiber.join(run)
        yield* Deferred.succeed(gate, undefined)
        const rendered = yield* afterRender(session)
        const started = yield* engine.runBlock({ session, block: blockId("say") })
        return { whileRendering, refused, rendered, started }
      }),
    )
    expect(seen.whileRendering).toEqual(WAITING_FOR_CONFIG)
    expect(seen.refused).toEqual({ _tag: "Refused", reason: WAITING_FOR_CONFIG })
    expect(seen.rendered).toEqual({ _tag: "Idle" })
    expect(seen.started._tag).toBe("Started")
  })
})

describe("the reads a task is given", () => {
  it("name the fields of its forms that are not done as pending, and name none once they are done", async () => {
    seenReads.length = 0
    const pending = await withGatedRenderer(
      (gate) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const session = yield* opened
          yield* engine.getBlock({ session, block: blockId("spy") })
          const during = [...(seenReads.at(-1)?.notDone ?? [])]
          yield* Deferred.succeed(gate, undefined)
          yield* afterRender(session)
          yield* engine.getBlock({ session, block: blockId("spy") })
          return { during, after: [...(seenReads.at(-1)?.notDone ?? [])] }
        }),
      { instructionMode: true },
    )
    expect(pending).toEqual({ during: ["Label"], after: [] })
  })
})

describe("a task whose own form has a field still rendering", () => {
  const refusedOnLabel = {
    _tag: "Refused",
    reason: {
      _tag: "Blocked",
      by: [{ _tag: "EmptyInput", block: blockId("own"), input: "Label" }],
    },
  } as const

  const lifecycle = (runbook: string) =>
    withGatedRenderer(
      (gate) =>
        Effect.gen(function* () {
          ownRuns.length = 0
          const engine = yield* Engine
          const session = yield* opened
          const run = yield* Effect.forkChild(engine.runBlock({ session, block: blockId("own") }))
          yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
          const refused = yield* Fiber.join(run)
          const startedWhileRendering = [...ownRuns]
          yield* Deferred.succeed(gate, undefined)
          for (let yields = 0; yields < 1_000; yields++) {
            const view = yield* engine.getBlock({ session, block: blockId("own") })
            if (statusOf(view)._tag === "Idle") break
            yield* Effect.yieldNow
          }
          const again = yield* engine.runBlock({ session, block: blockId("own") })
          for (let yields = 0; yields < 1_000 && ownRuns.length === 0; yields++)
            yield* Effect.yieldNow
          return { refused, startedWhileRendering, again: again._tag, started: [...ownRuns] }
        }),
      {},
      runbook,
    )

  it("refuses a run that reads it, naming the block and the field, never starts it, and runs once the field is rendered", async () => {
    const seen = await lifecycle(OWN_READING)
    expect(seen.refused).toEqual(refusedOnLabel)
    expect(seen.startedWhileRendering).toEqual([])
    expect(seen.again).toBe("Started")
    expect(seen.started).toEqual(["own"])
  })

  it("refuses a run whose env condition reads it, rather than taking else or failing it, and runs once the field is rendered", async () => {
    const seen = await lifecycle(OWN_CONDITION)
    expect(seen.refused).toEqual(refusedOnLabel)
    expect(seen.startedWhileRendering).toEqual([])
    expect(seen.again).toBe("Started")
    expect(seen.started).toEqual(["own"])
  })

  it("refuses a run that doesn't read the field too, since the field's own form is not rendered", async () => {
    const seen = await lifecycle(OWN_NOT_READING)
    expect(seen.refused).toEqual(refusedOnLabel)
    expect(seen.startedWhileRendering).toEqual([])
    expect(seen.again).toBe("Started")
  })
})

describe("the pending names of a task that reads two forms with a field of one name", () => {
  const FORMS = [
    '<Form id="fast">',
    "```yaml",
    "- name: Label",
    "  type: string",
    "  default: plain",
    "```",
    "</Form>",
    '<Form id="slow">',
    "```yaml",
    "- name: Name",
    "  type: string",
    "  default: web",
    "- name: Label",
    "  type: string",
    '  default: "{{ .Name | upper }}"',
    "```",
    "</Form>",
  ].join("\n")

  const pendingFor = (order: string) =>
    withGatedRenderer(
      () =>
        Effect.gen(function* () {
          seenReads.length = 0
          const engine = yield* Engine
          const session = yield* opened
          yield* engine.getBlock({ session, block: blockId("spy") })
          const last = seenReads.at(-1)
          return {
            pending: [...(last?.notDone ?? [])],
          }
        }),
      { instructionMode: true },
      `${FORMS}\n<Spy id="spy" inputsId={${order}} />`,
    )

  it("names a field pending when the last form has it rendering, as the value it reads comes from that form", async () => {
    const seen = await pendingFor('["fast", "slow"]')
    expect(seen.pending).toEqual(["Label"])
  })

  it("names it not pending when the last form has it done, whatever the earlier one has", async () => {
    const seen = await pendingFor('["slow", "fast"]')
    expect(seen.pending).toEqual([])
  })
})

describe("an agent's run of a task whose own form re-renders a field while the person's approval is pressed", () => {
  const SECRET_OWN = [
    '<Form id="other">',
    "```yaml",
    "- name: Pw",
    "  type: string",
    "  sensitive: true",
    "```",
    "</Form>",
    '<Own id="own">',
    "```yaml",
    "- name: Name",
    "  type: string",
    "  sensitive: true",
    "  default: web",
    "- name: Label",
    "  type: string",
    '  default: "{{ .Name | upper }}"',
    "```",
    "</Own>",
  ].join("\n")

  const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
    Effect.provideService(command, Caller, { origin: "agent" })

  const rendered = (renders: { readonly count: number }, past: number) =>
    Effect.gen(function* () {
      for (let yields = 0; renders.count <= past; yields++) {
        if (yields > 1_000) throw new Error(`No render past ${past}`)
        yield* Effect.yieldNow
      }
    })

  const approvedWhileRendering = <A, E>(
    then: (
      engine: Engine["Service"],
      session: SessionId,
      gate: Deferred.Deferred<void>,
      approving: Fiber.Fiber<void, unknown>,
    ) => Effect.Effect<A, E, Engine | Caller>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const renders = { count: 0 }
        const renderer = Layer.succeed(BoilerplateRenderer, {
          renderFile: () => Effect.die("a value renders within its bounds"),
          renderFileStrict: () => Effect.die("a value renders within its bounds"),
          renderPreview: (template, variables) =>
            Effect.gen(function* () {
              renders.count += 1
              if (renders.count > 1) yield* Deferred.await(gate)
              const text = String(variables["Name"]).toUpperCase()
              return {
                text: template === "{{ .Name | upper }}" ? text : template,
                length: text.length,
              }
            }),
          renderTemplate: () => Effect.die("a value renders no folder"),
        })
        return yield* Effect.gen(function* () {
          ownRuns.length = 0
          const engine = yield* Engine
          const result = yield* engine.openSession({ path: RUNBOOK })
          if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
          const { session, trust } = result.session
          yield* engine.trustSession({ session, hash: trust.hash })
          const target = { session, block: blockId("own") }
          yield* rendered(renders, 0)
          yield* asAgent(engine.confirmValues(target))
          const asked = yield* asAgent(engine.runBlock(target))
          if (asked._tag !== "AwaitingApproval") throw new Error(`Not asked: ${asked._tag}`)
          yield* engine.setValues({ session, block: blockId("other"), values: { Pw: "pw-SECRET" } })
          yield* rendered(renders, 1)
          const view = yield* engine.getBlock(target)
          expect([view.class === "task" && view.approval?.approval]).toEqual([asked.approval])
          const approving = yield* Effect.forkChild(
            engine.resolveApproval({ session, approval: asked.approval, approve: true }),
          )
          for (let yields = 0; yields < 200; yields++) yield* Effect.yieldNow
          expect([approving.pollUnsafe(), ownRuns]).toEqual([undefined, []])
          return yield* then(engine, session, gate, approving)
        }).pipe(
          Effect.provide(
            Engine.layer({
              registry: { ...TOY_REGISTRY, Own: own },
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: {},
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore({ agentAccess: true })),
          Effect.provide(testSessionStore({})),
          Effect.provide(makeTestGitClient()),
          Effect.provide(renderer),
          Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: SECRET_OWN }))),
          Effect.provideService(Caller, { origin: "person" }),
          Effect.provide(TestClock.layer()),
        )
      }),
    )

  const approvedOf = (engine: Engine["Service"], session: SessionId) =>
    Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (page) =>
      page.events.flatMap(({ event }) =>
        event._tag === "ApprovalResolved" ? [event.approved] : [],
      ),
    )

  it("starts it, approved, once the field has rendered within the wait, and not before", async () => {
    await approvedWhileRendering((engine, session, gate, approving) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis - 1)
        for (let yields = 0; yields < 200; yields++) yield* Effect.yieldNow
        expect(ownRuns).toEqual([])
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(approving)
        yield* engine.waitForBlock({ session, block: blockId("own"), timeoutMillis: 1_000 })
        expect([yield* approvedOf(engine, session), ownRuns]).toEqual([[true], ["own"]])
      }),
    )
  })

  it("withdraws it once the field still renders after the wait, running nothing, and refuses the agent's next run for the field", async () => {
    await approvedWhileRendering((engine, session, _gate, approving) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
        yield* Fiber.join(approving)
        const next = yield* Effect.forkChild(
          asAgent(engine.runBlock({ session, block: blockId("own") })),
        )
        for (let yields = 0; yields < 200; yields++) yield* Effect.yieldNow
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
        expect([yield* Fiber.join(next), yield* approvedOf(engine, session), ownRuns]).toEqual([
          {
            _tag: "Refused",
            reason: {
              _tag: "Blocked",
              by: [{ _tag: "EmptyInput", block: blockId("own"), input: "Label" }],
            },
          },
          [false],
          [],
        ])
      }),
    )
  })
})
