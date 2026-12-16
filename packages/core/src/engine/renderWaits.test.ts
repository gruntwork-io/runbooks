import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask, type TaskReads } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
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

const withGatedRenderer = <A, E>(
  program: (gate: Deferred.Deferred<void>) => Effect.Effect<A, E, Engine | Caller>,
  settings: SettingsChange = {},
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
            registry: { ...TOY_REGISTRY, Spy: spy },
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
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: RUNBOOK_TEXT }))),
        Effect.provideService(Caller, { origin: "person" }),
        Effect.provide(TestClock.layer()),
      )
    }),
  )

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
          const during = [...(seenReads.at(-1)?.pending ?? [])]
          yield* Deferred.succeed(gate, undefined)
          yield* afterRender(session)
          yield* engine.getBlock({ session, block: blockId("spy") })
          return { during, after: [...(seenReads.at(-1)?.pending ?? [])] }
        }),
      { instructionMode: true },
    )
    expect(pending).toEqual({ during: ["Label"], after: [] })
  })
})
