import { describe, expect, it } from "bun:test"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { FileSystem } from "../services/FileSystem.ts"
import { form, madeBlock, reachLoginBlock, yaml, type Fields } from "../test-utils/probeBlocks.ts"
import { settle as turns } from "../test-utils/settle.ts"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { makeHold, memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller } from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const id = Schema.decodeSync(BlockId)

let checkGate: Deferred.Deferred<void> | undefined
let scriptGate: Deferred.Deferred<void> | undefined
let ran = 0
let database = memorySessionDatabase()

const passed = (gate: Deferred.Deferred<void> | undefined) =>
  gate === undefined ? Effect.void : Deferred.await(gate)

const step = {
  since: "0.1.0",
  class: "task" as const,
  references: {},
  effects: ["process"] as const,
  outputs: () => ({}),
  run: () =>
    Stream.fromEffectDrain(
      Effect.suspend(() => {
        ran += 1
        return passed(scriptGate)
      }),
    ),
  instruction: () => [],
}

const registry = {
  ...TOY_REGISTRY,
  ReachLogin: reachLoginBlock,
  Made: madeBlock,
  Step: defineTask({
    ...step,
    name: "Step",
    props: Schema.Struct({}),
    children: { kind: "markdown" },
  }),
  Own: defineTask({
    ...step,
    name: "Own",
    props: Schema.Struct({ variables: Schema.Array(ToyField) }),
    children: { kind: "yaml", prop: "variables" },
    fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
  }),
}

const provider = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [{ name: "account", label: "Account", chosen: "afterSignIn", reach: true }],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
  },
  detect: () =>
    Effect.succeedSome({
      identity: {
        principal: "me",
        kind: "user",
        method: "sso",
        targets: { account: { id: "own", name: "own" } },
      },
      source: "env",
    }),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
  signOut: Effect.void,
  reach: (_level, ids) =>
    Effect.as(
      Effect.suspend(() => passed(checkGate)),
      ids.map((tenant) => ({ id: tenant, status: "reachable" as const })),
    ),
})

const settle = Effect.gen(function* () {
  for (let round = 0; round < 8; round++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
  yield* turns
})

const open = (gate: Deferred.Deferred<void> | undefined) =>
  gate === undefined
    ? Effect.die("nothing is held")
    : Effect.andThen(Deferred.succeed(gate, undefined), settle)

const forked = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.tap(Effect.forkChild(command), () => settle)

const REGION: Fields = [["region", "eu", ["required: true"]]]
const PLAIN = `<Step id="t">\n\n</Step>`
const CHECKED = [
  `<ReachLogin id="cloud" tenants={[{ role: "billing", id: "t1" }]} />`,
  `<Step id="t" envFrom={[{ id: "cloud", tenants: ["billing"] }]}>\n\n</Step>`,
].join("\n\n")
const OWN = [`<Own id="t">`, ...yaml(REGION), "</Own>"].join("\n")
const FROM_MADE = [
  form("src", [["Zone", "z0"]]),
  '<Made id="made" inputsId="src" />',
  `<ReachLogin id="cloud" tenants={[{ role: "billing", id: "t1" }]} />`,
  `<Step id="t" envFrom={[{ id: "cloud", tenants: ["billing"] }]} env={{ V: "{{ .outputs.made.zone }}" }}>\n\n</Step>`,
].join("\n\n")

/** An agent asked to run `t` and waits for it, with the approval open. */
const asked = (page: string) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const result = yield* engine.openSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session, trust } = result.session
    yield* engine.trustSession({ session, hash: trust.hash })
    const at = (block: string) => ({ session, block: id(block) })
    yield* settle
    if (page.includes(`id="cloud"`)) {
      yield* engine.actOnCredential({ ...at("cloud"), action: { _tag: "Confirm" } })
      yield* settle
    }
    if (page === FROM_MADE)
      for (const block of ["src", "made"]) {
        yield* engine.runBlock(at(block))
        yield* settle
      }
    const asAgent = Effect.provideService(Caller, { origin: "agent" })
    if (page === OWN) yield* asAgent(engine.confirmValues(at("t")))
    const press = yield* asAgent(engine.runBlock(at("t")))
    if (press._tag !== "AwaitingApproval") throw new Error(JSON.stringify(press))
    const waiting = yield* forked(
      Effect.map(
        engine.waitForBlock({ ...at("t"), timeoutMillis: 30_000 }),
        ({ block, timedOut }) => ({ status: asTask(block).status._tag, timedOut }),
      ),
    )
    expect(waiting.pollUnsafe()).toBeUndefined()
    const resolve = (approve: boolean) =>
      engine.resolveApproval({ session, approval: press.approval, approve })
    return { engine, session, at, resolve, waiting }
  })

const within = <A, E>(
  page: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem | SettingsStore | RunbookReloads>,
) => {
  checkGate = undefined
  scriptGate = undefined
  ran = 0
  database = memorySessionDatabase()
  return Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry,
          appVersion: "0.36.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({ cloud: provider }, [])),
      Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: true })),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(makeTestGitClient()),
      Effect.provide(makeTestBoilerplate({})),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: page }, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const DONE = { status: "Done" as const, timedOut: false }
const NOT_RUN = { status: "Idle" as const, timedOut: false }

describe("an agent that waits for a step while its approval is answered", () => {
  it("waits from the approval until the run ends, however long the run takes to start", () =>
    within(
      [PLAIN, form("f", REGION)].join("\n\n"),
      Effect.scoped(
        Effect.gen(function* () {
          const rb = yield* asked([PLAIN, form("f", REGION)].join("\n\n"))
          scriptGate = Deferred.makeUnsafe()
          database.failing.add("putEvent")
          yield* forked(rb.engine.setValues({ ...rb.at("f"), values: { region: "us" } }))
          database.failing.delete("putEvent")
          const saving = makeHold()
          yield* Effect.addFinalizer(() => Deferred.succeed(saving.release, undefined))
          database.holding.set("putEvent", saving)
          const approving = yield* forked(rb.resolve(true))
          expect(Deferred.isDoneUnsafe(saving.reached)).toBe(true)
          expect([ran, rb.waiting.pollUnsafe()]).toEqual([0, undefined])
          database.holding.delete("putEvent")
          yield* Deferred.succeed(saving.release, undefined)
          yield* settle
          expect([ran, rb.waiting.pollUnsafe()]).toEqual([1, undefined])
          yield* open(scriptGate)
          expect(yield* Fiber.join(approving)).toBeUndefined()
          expect(rb.waiting.pollUnsafe()).not.toBeUndefined()
          expect(yield* Fiber.join(rb.waiting)).toEqual(DONE)
        }),
      ),
    ))

  it("is answered when an approved run ends as soon as it starts", () =>
    within(
      PLAIN,
      Effect.gen(function* () {
        const rb = yield* asked(PLAIN)
        yield* forked(rb.resolve(true))
        expect([ran, rb.waiting.pollUnsafe() !== undefined]).toEqual([1, true])
        expect(yield* Fiber.join(rb.waiting)).toEqual(DONE)
      }),
    ))

  it("waits through the check of the sign-ins and the run that follows it", () =>
    within(
      CHECKED,
      Effect.gen(function* () {
        const rb = yield* asked(CHECKED)
        checkGate = Deferred.makeUnsafe()
        scriptGate = Deferred.makeUnsafe()
        const approving = yield* forked(rb.resolve(true))
        expect([ran, rb.waiting.pollUnsafe()]).toEqual([0, undefined])
        yield* open(checkGate)
        expect([ran, rb.waiting.pollUnsafe()]).toEqual([1, undefined])
        yield* open(scriptGate)
        yield* Fiber.join(approving)
        expect(rb.waiting.pollUnsafe()).not.toBeUndefined()
        expect(yield* Fiber.join(rb.waiting)).toEqual(DONE)
      }),
    ))

  it("is answered when an approval is refused at the start, as a value changed", () =>
    within(
      FROM_MADE,
      Effect.gen(function* () {
        const rb = yield* asked(FROM_MADE)
        checkGate = Deferred.makeUnsafe()
        const approving = yield* forked(rb.resolve(true))
        yield* forked(
          rb.engine.enterOutputs({
            ...rb.at("t"),
            outputs: [{ block: id("made"), key: "zone", value: "by-hand" }],
          }),
        )
        expect(rb.waiting.pollUnsafe()).toBeUndefined()
        yield* open(checkGate)
        expect(yield* Fiber.join(approving)).toEqual({
          _tag: "Refused",
          reason: { _tag: "ValueChanged" },
        })
        expect([ran, rb.waiting.pollUnsafe() !== undefined]).toEqual([0, true])
        expect(yield* Fiber.join(rb.waiting)).toEqual(NOT_RUN)
      }),
    ))

  it("is answered when a changed value drops the approval", () =>
    within(
      OWN,
      Effect.gen(function* () {
        const rb = yield* asked(OWN)
        yield* forked(rb.engine.setValues({ ...rb.at("t"), values: { region: "us" } }))
        expect([ran, rb.waiting.pollUnsafe() !== undefined]).toEqual([0, true])
        expect(yield* Fiber.join(rb.waiting)).toEqual(NOT_RUN)
      }),
    ))

  it("is answered when an approval is denied", () =>
    within(
      PLAIN,
      Effect.gen(function* () {
        const rb = yield* asked(PLAIN)
        yield* forked(rb.resolve(false))
        expect([ran, rb.waiting.pollUnsafe() !== undefined]).toEqual([0, true])
        expect(yield* Fiber.join(rb.waiting)).toEqual(NOT_RUN)
      }),
    ))

  type Drop = (
    rb: Effect.Success<ReturnType<typeof asked>>,
  ) => Effect.Effect<unknown, unknown, Engine | FileSystem | SettingsStore | RunbookReloads>

  const DROPS: ReadonlyArray<readonly [string, Drop]> = [
    ["the person denies it", (rb) => rb.resolve(false)],
    [
      "agent access is turned off",
      () => Effect.flatMap(SettingsStore, (settings) => settings.change({ agentAccess: false })),
    ],
    [
      "the runbook reloads",
      (rb) =>
        Effect.gen(function* () {
          const files = yield* FileSystem
          yield* files.writeFile(RUNBOOK, CHECKED.replace("\n\n</Step>", "\n\nNew.\n\n</Step>"))
          const reloads = yield* RunbookReloads
          yield* reloads.reload(rb.session, "read", "watcher")
        }),
    ],
  ]

  for (const [name, drop] of DROPS)
    it(`is answered at once when ${name} while the sign-ins are checked`, () =>
      within(
        CHECKED,
        Effect.gen(function* () {
          const rb = yield* asked(CHECKED)
          checkGate = Deferred.makeUnsafe()
          const approving = yield* forked(rb.resolve(true))
          expect(rb.waiting.pollUnsafe()).toBeUndefined()
          yield* forked(drop(rb))
          expect([ran, rb.waiting.pollUnsafe() !== undefined]).toEqual([0, true])
          expect(yield* Fiber.join(rb.waiting)).toEqual(NOT_RUN)
          yield* open(checkGate)
          yield* Fiber.await(approving)
          expect(ran).toBe(0)
        }),
      ))
})
