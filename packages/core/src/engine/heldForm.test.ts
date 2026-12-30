import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Redacted, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineForm, defineTask, TaskFailed } from "@runbooks/blocks-core/contract"
import { FileSystem } from "../services/FileSystem.ts"
import { form, reachLoginBlock, textOf, yaml } from "../test-utils/probeBlocks.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY, ToyField, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller, type EngineEvent, type SettingsChange } from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** What holds the next run and the next sign-in check open. */
const world = {
  ends: undefined as Deferred.Deferred<void, TaskFailed> | undefined,
  checkEnds: undefined as Deferred.Deferred<void> | undefined,
  renderEnds: undefined as Deferred.Deferred<void> | undefined,
  got: [] as Array<Readonly<Record<string, unknown>>>,
}

const gated = Stream.fromEffectDrain(
  Effect.suspend(() => (world.ends === undefined ? Effect.void : Deferred.await(world.ends))),
)

const stepTask = defineTask({
  name: "Step",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "markdown" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  run: () => gated,
  instruction: () => [],
})

const own = defineTask({
  name: "Own",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ variables: Schema.Array(ToyField) }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
  run: (_p, input) => {
    world.got.push(
      Object.fromEntries(
        Array.from(input.values, ([key, held]) => [key, Redacted.value(held)] as const),
      ),
    )
    return gated
  },
  instruction: () => [],
})

/** Writes files, so that a change to its form is a run that Auto-accept can start. */
const writer = defineTask({
  name: "Writer",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  fields: () => Effect.succeed(toyFormSpec([{ name: "region", type: "string", default: "eu" }])),
  writtenNames: () => Result.succeed([]),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const region = Redacted.value(reads.values.get("region")!)
      yield* Effect.orDie(fs.writeFile(`${into}/a.txt`, textOf(region)))
    }),
  run: (_p, input) =>
    Stream.concat(
      gated,
      Stream.fromEffectDrain(
        Effect.gen(function* () {
          const fs = yield* FileSystem
          for (const at of input.rendered!.files)
            yield* Effect.orDie(
              fs.copyFile(`${input.rendered!.folder}/${at}`, `${input.paths.output}/${at}`),
            )
        }),
      ),
    ),
  instruction: () => [],
})

/** A form that only its own page enters, as an embedded page's is. */
const page = defineForm({
  name: "Page",
  since: "0.1.0",
  class: "form",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  outputs: () => ({ picked: { field: "picked" } }),
  fields: () => Effect.succeed(toyFormSpec([{ name: "picked", type: "string", setBy: "view" }])),
})

const provider = () => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [{ name: "account", label: "Account", chosen: "afterSignIn" as const, reach: true }],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
  },
  detect: () =>
    Effect.succeedSome({
      identity: {
        principal: "me",
        kind: "user" as const,
        method: "sso",
        targets: { account: { id: "own", name: "own" } },
      },
      source: "env" as const,
    }),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
  signOut: Effect.void,
  reach: (_level: string, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (world.checkEnds !== undefined) yield* Deferred.await(world.checkEnds)
      return ids.map((id) => ({ id, status: "reachable" as const }))
    }),
})

const REGION = [["region", "eu"]] as const
const ENV = `envFrom={[{ id: "cloud", tenants: ["billing"] }]}`
const PAGE = [
  `<ReachLogin id="cloud" tenants={[{ role: "billing", id: "t1" }]} />`,
  form("apart", REGION),
  `<Step id="release" inputsId={["apart"]} ${ENV}>\n\n${form("inner", REGION)}\n\n</Step>`,
  [`<Own id="deploy" ${ENV}>`, ...yaml(REGION), "</Own>"].join("\n"),
  `<Step id="host">\n\n<Page id="embedded" />\n\n</Step>`,
  `<Writer id="gen" />`,
  [`<Own id="plain">`, ...yaml(REGION), "</Own>"].join("\n"),
  [`<Own id="derived">`, ...yaml([...REGION, ["label", "{{ .region | upper }}"]]), "</Own>"].join(
    "\n",
  ),
].join("\n\n")

const settle = Effect.gen(function* () {
  for (let round = 0; round < 30; round++) {
    for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
    yield* TestClock.adjust(10)
  }
})

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  yield* engine.trustSession({ session, hash: trust.hash })
  const at = (block: string) => ({ session, block: blockId(block) })
  yield* settle
  yield* engine.actOnCredential({ ...at("cloud"), action: { _tag: "Confirm" } })
  yield* settle
  yield* engine.runBlock(at("apart"))
  yield* settle

  /** A run that has started and doesn't end until its gate is opened. */
  const running = (block: string, as: "person" | "agent" = "person") =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void, TaskFailed>()
      world.ends = gate
      if (as === "agent") yield* reviewed
      const run = engine.runBlock(at(block))
      yield* Effect.forkChild(as === "agent" ? asAgent(run) : run)
      yield* settle
      return gate
    })
  /** A run that waits for its sign-ins' check. */
  const checking = (block: string, as: "person" | "agent" = "person") =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      world.checkEnds = gate
      if (as === "agent") yield* reviewed
      const run = engine.runBlock(at(block))
      yield* Effect.forkChild(as === "agent" ? asAgent(run) : run)
      yield* settle
      return Effect.suspend(() => {
        world.checkEnds = undefined
        return Effect.andThen(Deferred.succeed(gate, undefined), settle)
      })
    })
  const reviewed = Effect.forEach(
    ["apart", "inner", "deploy"],
    (block) => asAgent(engine.confirmValues(at(block))),
    { discard: true },
  )
  /** An agent's request for a run that a person has approved, with the check that follows held. */
  const approved = (block: string) =>
    Effect.gen(function* () {
      yield* reviewed
      const asked = yield* asAgent(engine.runBlock(at(block)))
      if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
      const gate = yield* Deferred.make<void>()
      world.checkEnds = gate
      yield* Effect.forkChild(
        engine.resolveApproval({ session, approval: asked.approval, approve: true }),
      )
      yield* settle
      return Effect.suspend(() => {
        world.checkEnds = undefined
        return Effect.andThen(Deferred.succeed(gate, undefined), settle)
      })
    })

  const view = (block: string) => engine.getBlock(at(block))
  const fields = (block: string) =>
    Effect.map(view(block), (found) => ("fields" in found ? (found.fields ?? []) : []))
  const valueOf = (block: string, name: string) =>
    Effect.map(fields(block), (all) => all.find((field) => field.name === name)?.value)

  /**
   * Holds `actions` to what an agent and a person are answered: `setValues` is offered exactly when
   * a value is taken, and a held form takes neither a value nor parts and stays as it was.
   */
  const expectForm = (block: string, held: string | undefined, name = "region") =>
    Effect.gen(function* () {
      for (const who of ["agent", "person"] as const) {
        const offered = (yield* view(block)).actions.includes("setValues")
        const before = yield* fields(block)
        const value = `${who}-typed`
        const send = engine.setValues({
          ...at(block),
          values: { [name]: value },
          ...(held === undefined ? {} : { parts: { other: [{ key: "text", value: "x" }] } }),
        })
        const answer = yield* who === "agent" ? asAgent(send) : send
        yield* settle
        expect({ who, offered, rejected: answer.rejected }).toEqual({
          who,
          offered: held === undefined,
          rejected: held === undefined ? {} : { [name]: held, other: held },
        })
        if (held === undefined) expect(yield* valueOf(block, name)).toMatchObject({ value })
        else expect(yield* fields(block)).toEqual(before)
        expect((yield* view(block)).actions).toContain("confirmValues")
      }
    })

  const events = Effect.map(engine.readEvents({ session, timeoutMillis: 0 }), (read) =>
    read.events.map(({ event }) => event),
  )
  return {
    engine,
    session,
    at,
    running,
    checking,
    approved,
    reviewed,
    view,
    fields,
    valueOf,
    expectForm,
    events,
  }
})

type Rb = Effect.Success<typeof opened>

const run = <A>(
  program: (rb: Rb) => Effect.Effect<A, unknown, any>,
  settings: SettingsChange = {},
): Promise<A> => {
  world.ends = undefined
  world.checkEnds = undefined
  world.renderEnds = undefined
  world.got = []
  return Effect.runPromise(
    Effect.flatMap(opened, program).pipe(
      Effect.provide(
        Engine.layer({
          registry: {
            ...TOY_REGISTRY,
            ReachLogin: reachLoginBlock,
            Step: stepTask,
            Own: own,
            Writer: writer,
            Page: page,
          },
          appVersion: "0.36.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({ cloud: provider as never }, [])),
      Effect.provide(
        testSettingsStore({ agentAccess: true, confirmAgentRuns: false, ...settings }),
      ),
      Effect.provide(testSessionStore({})),
      Effect.provide(makeTestGitClient()),
      Effect.provide(
        makeTestBoilerplate({
          renderPreview: (_template, variables) =>
            Effect.gen(function* () {
              if (world.renderEnds !== undefined) yield* Deferred.await(world.renderEnds)
              const text = String((variables as { readonly region?: unknown }).region).toUpperCase()
              return { text, length: text.length }
            }),
        }),
      ),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: PAGE }, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ) as Effect.Effect<A>,
  )
}

/** A form and the step that holds it: a step's own, and one written in a step. */
const FORMS = [
  { form: "deploy", step: "deploy", own: "its own form" },
  { form: "inner", step: "release", own: "a form written in it" },
] as const

const isRunning = (step: string) =>
  `Not entered, because ${step} is running. Try again when the run ends.`
const isChecking = (step: string) =>
  `Not entered, because ${step} is about to run: its sign-ins are being checked. Try again when the run ends, or if it doesn't start.`

interface State {
  readonly name: string
  readonly held?: (step: string) => string
  readonly settings?: SettingsChange
  readonly reach: (rb: Rb, step: string) => Effect.Effect<unknown, unknown, any>
}

const CONFIRMS = { confirmAgentRuns: true }

const ended = (rb: Rb, step: string, how: "done" | "failed" | "cancelled" | "reset") =>
  Effect.gen(function* () {
    const gate = yield* rb.running(step)
    if (how === "done") yield* Deferred.succeed(gate, undefined)
    if (how === "failed") yield* Deferred.fail(gate, new TaskFailed({ message: "it didn't work" }))
    if (how === "cancelled") yield* rb.engine.cancelBlock(rb.at(step))
    if (how === "reset") yield* rb.engine.resetBlock(rb.at(step))
    yield* settle
  })

const cancelledInCheck = (rb: Rb, step: string) =>
  Effect.gen(function* () {
    yield* rb.checking(step)
    yield* rb.engine.cancelBlock(rb.at(step))
    yield* settle
  })

const STATES: ReadonlyArray<State> = [
  { name: "nothing has run", reach: () => Effect.void },
  { name: "a person's run", held: isRunning, reach: (rb, step) => rb.running(step) },
  { name: "an agent's run", held: isRunning, reach: (rb, step) => rb.running(step, "agent") },
  {
    name: "a person's run has its sign-ins checked",
    held: isChecking,
    reach: (rb, step) => rb.checking(step),
  },
  {
    name: "an agent's run that needs no approval has its sign-ins checked",
    held: isChecking,
    reach: (rb, step) => rb.checking(step, "agent"),
  },
  {
    name: "an agent's run is checked before it asks",
    settings: CONFIRMS,
    reach: (rb, step) => rb.checking(step, "agent"),
  },
  {
    name: "an agent's run awaits approval",
    settings: CONFIRMS,
    reach: (rb, step) =>
      Effect.gen(function* () {
        yield* rb.reviewed
        const asked = yield* asAgent(rb.engine.runBlock(rb.at(step)))
        expect(asked._tag).toBe("AwaitingApproval")
      }),
  },
  {
    name: "an approved run has its sign-ins checked",
    held: isChecking,
    settings: CONFIRMS,
    reach: (rb, step) => rb.approved(step),
  },
  {
    name: "an approved run",
    held: isRunning,
    settings: CONFIRMS,
    reach: (rb, step) =>
      Effect.gen(function* () {
        const release = yield* rb.approved(step)
        world.ends = yield* Deferred.make<void, TaskFailed>()
        yield* release
      }),
  },
  { name: "a run is done", reach: (rb, step) => ended(rb, step, "done") },
  { name: "a run failed", reach: (rb, step) => ended(rb, step, "failed") },
  { name: "a run was cancelled", reach: (rb, step) => ended(rb, step, "cancelled") },
  { name: "a run was reset", reach: (rb, step) => ended(rb, step, "reset") },
  { name: "a run was cancelled during its check", reach: cancelledInCheck },
]

describe("actions has setValues exactly when a value is taken", () => {
  for (const state of STATES)
    for (const { form: block, step: owner, own: which } of FORMS)
      it(`${state.name}: ${which}`, () =>
        run(
          (rb) =>
            Effect.gen(function* () {
              yield* state.reach(rb, owner)
              yield* rb.expectForm(block, state.held?.(owner))
            }),
          state.settings,
        ))
})

describe("a held form", () => {
  it("leaves a separate form that the step reads open", () =>
    run((rb) =>
      Effect.gen(function* () {
        yield* rb.running("release")
        yield* rb.expectForm("apart", undefined)
      }),
    ))

  it("takes what an embedded page inside the step sends", () =>
    run((rb) =>
      Effect.gen(function* () {
        yield* rb.running("host")
        expect((yield* rb.view("embedded")).actions).toContain("setValues")
        const answer = yield* rb.engine.setValues({
          ...rb.at("embedded"),
          values: { picked: "a" },
        })
        expect(answer.rejected).toEqual({})
        expect(yield* rb.valueOf("embedded", "picked")).toMatchObject({ value: "a" })
      }),
    ))

  for (const { form: block, step: owner, own: which } of FORMS)
    it(`takes a confirmation of ${which}`, () =>
      run((rb) =>
        Effect.gen(function* () {
          yield* rb.running(owner)
          const confirmed = yield* asAgent(rb.engine.confirmValues(rb.at(block)))
          expect(confirmed.map((field) => [field.name, field.reviewed])).toEqual([["region", true]])
        }),
      ))

  for (const how of ["done", "failed", "cancelled", "reset", "cancelled during the check"] as const)
    it(`is open, and said so by an event, once a run is ${how}`, () =>
      run((rb) =>
        Effect.gen(function* () {
          for (const { form: block, step: owner } of FORMS) {
            const gate = how === "cancelled during the check" ? undefined : yield* rb.running(owner)
            if (gate === undefined) yield* rb.checking(owner)
            const before = (yield* rb.events).length
            if (how === "done") yield* Deferred.succeed(gate!, undefined)
            if (how === "failed")
              yield* Deferred.fail(gate!, new TaskFailed({ message: "it didn't work" }))
            if (how === "cancelled" || how === "cancelled during the check")
              yield* rb.engine.cancelBlock(rb.at(owner))
            if (how === "reset") yield* rb.engine.resetBlock(rb.at(owner))
            yield* settle
            const since = (yield* rb.events).slice(before)
            expect(since.filter((event) => saysOpen(event, block))).not.toEqual([])
            expect((yield* rb.view(block)).actions).toContain("setValues")
          }
        }),
      ))
})

/** A step's change of status stands for the change of its own form's actions. */
const saysOpen = (event: EngineEvent, block: string): boolean => {
  if (event._tag === "BlockActionsChanged")
    return event.block === block && event.actions.includes("setValues")
  return block === "deploy" && event._tag === "BlockStatusChanged" && event.block === block
}

describe("a run that Auto-accept starts by itself", () => {
  const startedByItself = (rb: Rb) =>
    Effect.gen(function* () {
      yield* rb.engine.runBlock(rb.at("gen"))
      yield* settle
      const gate = yield* Deferred.make<void, TaskFailed>()
      world.ends = gate
      yield* rb.engine.setValues({ ...rb.at("gen"), values: { region: "changed" } })
      yield* settle
      expect(statusOf(yield* rb.view("gen"))._tag).toBe("Running")
      return gate
    })

  const byItselfOf = (rb: Rb) =>
    Effect.map(rb.view("gen"), (view) => "byItself" in view && view.byItself)

  it("says it started by itself while it goes, and not once it has ended", () =>
    run(
      (rb) =>
        Effect.gen(function* () {
          const gate = yield* startedByItself(rb)
          expect(yield* byItselfOf(rb)).toBe(true)
          yield* Deferred.succeed(gate, undefined)
          yield* settle
          expect(statusOf(yield* rb.view("gen"))._tag).toBe("Done")
          expect(yield* rb.view("gen")).not.toHaveProperty("byItself")
        }),
      { autoAccept: true },
    ))

  for (const as of ["person", "agent"] as const)
    it(`is not what a Generate or an Update by the ${as} says`, () =>
      run(
        (rb) =>
          Effect.gen(function* () {
            if (as === "agent") yield* asAgent(rb.engine.confirmValues(rb.at("gen")))
            for (const press of ["Generate", "Update"]) {
              const gate = yield* rb.running("gen", as)
              const view = yield* rb.view("gen")
              expect([press, statusOf(view)._tag]).toEqual([press, "Running"])
              expect(view).not.toHaveProperty("byItself")
              yield* Deferred.succeed(gate, undefined)
              yield* settle
            }
          }),
        { autoAccept: true },
      ))

  it("is not what an Accept all says", () =>
    run((rb) =>
      Effect.gen(function* () {
        yield* rb.engine.runBlock(rb.at("gen"))
        yield* settle
        yield* rb.engine.setValues({ ...rb.at("gen"), values: { region: "changed" } })
        yield* settle
        const { version } = yield* rb.engine.getNextFiles(rb.at("gen"))
        world.ends = yield* Deferred.make<void, TaskFailed>()
        yield* rb.engine.runBlock({ ...rb.at("gen"), nextFilesVersion: version })
        yield* settle
        expect(statusOf(yield* rb.view("gen"))._tag).toBe("Running")
        expect(yield* rb.view("gen")).not.toHaveProperty("byItself")
      }),
    ))

  it("leaves the session's count of steps and next step as they were", () =>
    run(
      (rb) =>
        Effect.gen(function* () {
          const progress = Effect.map(
            rb.engine.listSavedSessions({ details: true }),
            (list) => list.sessions[0]?.progress,
          )
          yield* rb.engine.runBlock(rb.at("gen"))
          yield* settle
          const before = yield* progress
          expect(before?.done).toBeGreaterThan(0)
          yield* startedByItself(rb)
          expect(yield* progress).toEqual(before)
        }),
      { autoAccept: true },
    ))

  it("leaves its form open", () =>
    run(
      (rb) =>
        Effect.gen(function* () {
          yield* startedByItself(rb)
          yield* rb.expectForm("gen", undefined)
        }),
      { autoAccept: true },
    ))

  it("leaves it open once Auto-accept is turned off during the run", () =>
    run(
      (rb) =>
        Effect.gen(function* () {
          yield* startedByItself(rb)
          yield* Effect.flatMap(SettingsStore, (settings) => settings.change({ autoAccept: false }))
          yield* settle
          yield* rb.expectForm("gen", undefined)
        }),
      { autoAccept: true },
    ))

  it("is held when a person presses the same block", () =>
    run(
      (rb) =>
        Effect.gen(function* () {
          yield* rb.running("gen")
          yield* rb.expectForm("gen", isRunning("gen"))
        }),
      { autoAccept: true },
    ))
})

const CARRIED = [
  { when: "while its sign-ins are checked", block: "deploy", checked: true, held: isChecking },
  { when: "with nothing to wait for", block: "plain", checked: false, held: isRunning },
] as const

describe("a person's run that carries values", () => {
  for (const { when, block, checked, held } of CARRIED)
    it(`runs with them, not with an agent's sent at once after it, ${when}`, () =>
      run((rb) =>
        Effect.gen(function* () {
          const check = yield* Deferred.make<void>()
          if (checked) world.checkEnds = check
          world.ends = yield* Deferred.make<void, TaskFailed>()
          const atOnce = { startImmediately: true } as const
          const pressed = yield* Effect.forkChild(
            rb.engine.runBlock({ ...rb.at(block), values: { region: "person" } }),
            atOnce,
          )
          const agents = yield* Effect.forkChild(
            asAgent(rb.engine.setValues({ ...rb.at(block), values: { region: "agent" } })),
            atOnce,
          )
          yield* settle
          world.checkEnds = undefined
          yield* Deferred.succeed(check, undefined)
          yield* settle
          yield* Fiber.join(pressed)
          expect((yield* Fiber.join(agents)).rejected).toEqual({ region: held(block) })
          expect(world.got).toEqual([{ region: "person" }])
        }),
      ))

  it("runs nothing when a value is refused, and answers with that field's line", () =>
    run((rb) =>
      Effect.gen(function* () {
        const set = yield* rb.engine.setValues({ ...rb.at("plain"), values: { nope: "y" } })
        expect(Object.keys(set.rejected)).toEqual(["nope"])
        const answer = yield* rb.engine.runBlock({
          ...rb.at("plain"),
          values: { region: "taken", nope: "y" },
        })
        yield* settle
        expect(answer).toEqual({
          _tag: "Refused",
          reason: { _tag: "ValuesRejected", rejected: set.rejected },
        })
        expect(world.got).toEqual([])
        expect(yield* rb.valueOf("plain", "region")).toMatchObject({ value: "taken" })
      }),
    ))

  it("waits for what they render, and gets the full value", () =>
    run((rb) =>
      Effect.gen(function* () {
        const rendered = yield* Deferred.make<void>()
        world.renderEnds = rendered
        const pressed = yield* Effect.forkChild(
          rb.engine.runBlock({ ...rb.at("derived"), values: { region: "us" } }),
        )
        yield* settle
        expect(world.got).toEqual([])
        yield* Deferred.succeed(rendered, undefined)
        yield* settle
        yield* Fiber.join(pressed)
        expect(world.got).toEqual([{ region: "us", label: "US" }])
      }),
    ))

  it("doesn't enter an agent's", () =>
    run((rb) =>
      Effect.gen(function* () {
        yield* asAgent(rb.engine.confirmValues(rb.at("plain")))
        yield* asAgent(rb.engine.runBlock({ ...rb.at("plain"), values: { region: "agent" } }))
        yield* settle
        expect(world.got).toEqual([{ region: "eu" }])
      }),
    ))
})
