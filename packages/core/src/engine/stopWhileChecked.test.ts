import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import type { ScriptedProvider } from "../test-utils/TestCredentialProviders.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { countSteps } from "../stepCount.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller, type EngineEvent, ResolveResult, type SettingsChange } from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** A tenant in `gates` has its check held until the gate opens. */
const gates = new Map<string, Deferred.Deferred<void>>()
const reached: string[] = []
const interrupted: string[] = []
const ran: string[] = []
let scriptEnds: Deferred.Deferred<void> | undefined
let scriptStopped = 0
/** What `reach` answers for a tenant, where it isn't that it is reachable. */
const statuses = new Map<string, "needsSignIn" | "noAccess">()

const provider = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [{ name: "account", label: "Account", chosen: "afterSignIn", reach: true }],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
  },
  detect: () =>
    Effect.succeed(
      Option.some({
        identity: {
          principal: "me",
          kind: "user",
          method: "sso",
          targets: { account: { id: "own", name: "own" } },
        },
        source: "env",
      }),
    ),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
  signOut: Effect.void,
  reach: (_level, ids) =>
    Effect.gen(function* () {
      for (const id of ids) {
        reached.push(id)
        const gate = gates.get(id)
        if (gate !== undefined)
          yield* Effect.onInterrupt(Deferred.await(gate), () =>
            Effect.sync(() => void interrupted.push(id)),
          )
      }
      return ids.map((id) => ({ id, status: statuses.get(id) ?? ("reachable" as const) }))
    }),
})

const reachLogin = {
  ...TOY_REGISTRY.CloudLogin,
  name: "ReachLogin",
  props: Schema.Struct({
    tenants: Schema.optionalKey(
      Schema.Array(Schema.Struct({ role: Schema.String, id: Schema.String })),
    ),
  }),
  references: {},
  reach: {
    prop: "tenants",
    level: "account",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: (p: { readonly tenants?: ReadonlyArray<{ readonly role: string }> }) => p.tenants ?? [],
  },
} as never

const needy = defineTask({
  name: "Needy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  run: () =>
    Stream.unwrap(
      Effect.gen(function* () {
        ran.push("gen")
        if (scriptEnds !== undefined)
          yield* Effect.onInterrupt(Deferred.await(scriptEnds), () =>
            Effect.sync(() => {
              scriptStopped += 1
            }),
          )
        return Stream.empty
      }),
    ),
  instruction: () => [],
})

const REGISTRY = { ...TOY_REGISTRY, ReachLogin: reachLogin, Needy: needy }

const signIn = (id: string, tenant: string) =>
  `<ReachLogin id="${id}" tenants={[{ role: "billing", id: "${tenant}" }]} />`
const step = (envFrom: ReadonlyArray<string>) =>
  `<Needy id="gen" envFrom={[${envFrom.map((id) => `{ id: "${id}", tenants: ["billing"] }`).join(", ")}]} />`
const ONE = [signIn("cloud", "t1"), step(["cloud"])].join("\n\n")
const TWO = [signIn("cloud", "t1"), signIn("other", "t2"), step(["cloud", "other"])].join("\n\n")

const turns = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
})

const settle = Effect.gen(function* () {
  for (let at = 0; at < 20; at++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
  yield* turns
})

const hold = (tenant: string) =>
  Effect.gen(function* () {
    gates.set(tenant, yield* Deferred.make<void>())
  })

const answer = (tenant: string) =>
  Effect.suspend(() => {
    const gate = gates.get(tenant)
    gates.delete(tenant)
    return gate === undefined
      ? Effect.die(`no check of ${tenant} is held`)
      : Effect.andThen(Deferred.succeed(gate, undefined), settle)
  })

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const AS = {
  person: <A, E, R>(command: Effect.Effect<A, E, R>) => command,
  agent: asAgent,
}

const run = <A, E>(
  page: string,
  program: Effect.Effect<A, E, Engine | Caller | FileSystem | SettingsStore | RunbookReloads>,
  settings: SettingsChange = {},
): Promise<A> => {
  gates.clear()
  statuses.clear()
  for (const log of [reached, interrupted, ran]) log.length = 0
  scriptEnds = undefined
  scriptStopped = 0
  return Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({ cloud: provider }, [])),
      Effect.provide(
        testSettingsStore({ agentAccess: true, confirmAgentRuns: false, ...settings }),
      ),
      Effect.provide(testSessionStore({})),
      Effect.provide(makeTestGitClient()),
      Effect.provide(
        Layer.succeed(BoilerplateRenderer, {
          renderFileStrict: () => Effect.die("nothing renders"),
          renderTemplate: () => Effect.die("nothing renders"),
          renderPreview: (text) => Effect.succeed({ text, length: text.length }),
        }),
      ),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: page }, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

/** Trusted, with each sign-in ready and its tenant checked once. */
const signedIn = (...signIns: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const result = yield* engine.openSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session, trust } = result.session
    yield* engine.trustSession({ session, hash: trust.hash })
    const target = (block: string) => ({ session, block: blockId(block) })
    yield* settle
    for (const block of signIns.length === 0 ? ["cloud"] : signIns)
      yield* engine.actOnCredential({ ...target(block), action: { _tag: "Confirm" } })
    yield* settle
    reached.length = 0
    const gen = target("gen")
    return {
      engine,
      session,
      target,
      run: engine.runBlock(gen),
      cancel: engine.cancelBlock(gen),
      reset: engine.resetBlock(gen),
      view: Effect.map(engine.getBlock(gen), asTask),
      wait: Effect.map(engine.waitForBlock({ ...gen, timeoutMillis: 30_000 }), (waited) => ({
        timedOut: waited.timedOut,
        block: asTask(waited.block),
      })),
      events: Effect.map(
        engine.readEvents({ session, timeoutMillis: 0 }),
        (page): ReadonlyArray<EngineEvent> => page.events.map(({ event }) => event),
      ),
      approve: (approval: string, approve = true) =>
        engine.resolveApproval({ session, approval: approval as never, approve }),
    }
  })

const forked = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.tap(Effect.forkChild(command), () => settle)

/** A run whose check of `tenant` is held. */
const checking = (origin: keyof typeof AS = "person", tenant = "t1") =>
  Effect.gen(function* () {
    const rb = yield* signedIn()
    yield* hold(tenant)
    const running = yield* forked(AS[origin](rb.run))
    expect([running.pollUnsafe(), ran, reached]).toEqual([undefined, [], [tenant]])
    return { rb, running }
  })

const STOPS = [
  ["cancel", "cancelled"],
  ["reset", "reset"],
] as const

const stopped = (action: "cancel" | "reset") => ({
  _tag: "Refused" as const,
  reason: { _tag: "Stopped" as const, action },
})

const ALREADY_RUNNING = { _tag: "Refused" as const, reason: { _tag: "AlreadyRunning" as const } }

describe("a stop while a run's sign-in is checked", () => {
  for (const origin of ["person", "agent"] as const)
    for (const [action, said] of STOPS)
      it(`${origin}: a ${action} ends the run before it starts, and leaves the check to finish`, () =>
        run(
          ONE,
          Effect.gen(function* () {
            const { rb, running } = yield* checking(origin)
            expect(yield* AS[origin](rb[action])).toBe(said)
            expect(yield* Fiber.join(running)).toEqual(stopped(action))
            const view = yield* rb.view
            expect([view.checkingSignIns, view.actions]).toEqual([undefined, ["run"]])
            expect(interrupted).toEqual([])
            yield* answer("t1")
            expect([ran, interrupted]).toEqual([[], []])
          }),
        ))

  it("leaves the check to finish when the request itself is interrupted", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const { rb, running } = yield* checking()
        const interrupting = yield* forked(Fiber.interrupt(running))
        expect(interrupting.pollUnsafe()).not.toBeUndefined()
        const view = yield* rb.view
        expect([view.checkingSignIns, view.actions]).toEqual([undefined, ["run"]])
        yield* answer("t1")
        expect([ran, interrupted]).toEqual([[], []])
      }),
    ))

  it("ends a run whose cancel is sent right after it, before either is answered", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const rb = yield* signedIn()
        yield* hold("t1")
        const answered: string[] = []
        const running = yield* Effect.forkChild(
          Effect.tap(rb.run, () => Effect.sync(() => answered.push("run"))),
        )
        const cancelling = yield* Effect.forkChild(
          Effect.tap(rb.cancel, () => Effect.sync(() => answered.push("cancel"))),
        )
        yield* settle
        expect(yield* Fiber.join(cancelling)).toBe("cancelled")
        expect(yield* Fiber.join(running)).toEqual(stopped("cancel"))
        // The stop is answered first, then the run it ended.
        expect([answered, ran]).toEqual([["cancel", "run"], []])
      }),
    ))

  it("tells an agent that its run was stopped, though agent access went off before the stop", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const { rb, running } = yield* checking("agent")
        yield* Effect.flatMap(SettingsStore, (settings) => settings.change({ agentAccess: false }))
        yield* settle
        expect(yield* rb.cancel).toBe("cancelled")
        expect(yield* Fiber.join(running)).toEqual(stopped("cancel"))
      }),
    ))

  it("never stops a run sent after a reset", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const rb = yield* signedIn()
        const resetting = yield* Effect.forkChild(rb.reset)
        const running = yield* Effect.forkChild(rb.run)
        yield* settle
        expect(yield* Fiber.join(resetting)).toBe("reset")
        expect((yield* Fiber.join(running))._tag).toBe("Started")
      }),
    ))

  for (const origin of ["person", "agent"] as const)
    it(`${origin}: refuses a second run, also when the first script ends at once`, () =>
      run(
        ONE,
        Effect.gen(function* () {
          const { rb, running } = yield* checking(origin)
          const second = yield* forked(AS[origin](rb.run))
          expect(second.pollUnsafe()).not.toBeUndefined()
          expect(yield* Fiber.join(second)).toEqual(ALREADY_RUNNING)
          yield* answer("t1")
          expect((yield* Fiber.join(running))._tag).toBe("Started")
          expect([ran, reached]).toEqual([["gen"], ["t1"]])
        }),
      ))

  it("takes a person's run while an agent's run that would only ask is checked", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const { rb, running } = yield* checking("agent")
        const own = yield* forked(rb.run)
        expect(own.pollUnsafe()).toBeUndefined()
        yield* answer("t1")
        expect((yield* Fiber.join(own))._tag).toBe("Started")
        expect(["AwaitingApproval", "Refused"]).toContain((yield* Fiber.join(running))._tag)
        expect(ran).toEqual(["gen"])
      }),
      { confirmAgentRuns: true },
    ))

  for (const [status, why] of [
    ["needsSignIn", "which needs a sign-in"],
    ["noAccess", "which the sign-in has no access to"],
  ] as const)
    it(`refuses the run as Blocked when the check answers ${status}`, () =>
      run(
        ONE,
        Effect.gen(function* () {
          const { rb, running } = yield* checking()
          statuses.set("t1", status)
          const waiting = yield* forked(rb.wait)
          expect(waiting.pollUnsafe()).toBeUndefined()
          yield* answer("t1")
          expect(yield* Fiber.join(running)).toEqual({
            _tag: "Refused",
            reason: {
              _tag: "Blocked",
              by: [
                {
                  _tag: "TargetUnreachable",
                  block: blockId("cloud"),
                  role: "billing",
                  noun: "tenant",
                  why,
                },
              ],
            },
          })
          const waited = yield* Fiber.join(waiting)
          expect([waited.timedOut, waited.block.checkingSignIns, ran]).toEqual([
            false,
            undefined,
            [],
          ])
        }),
      ))

  it("shows the check in the view and its actions, and holds wait_for_block", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const rb = yield* signedIn()
        const before = yield* rb.view
        expect([before.checkingSignIns, before.actions, before.status]).toEqual([
          undefined,
          ["run"],
          { _tag: "Idle" },
        ])
        yield* hold("t1")
        scriptEnds = yield* Deferred.make<void>()
        const running = yield* forked(rb.run)
        const during = yield* rb.view
        expect([during.checkingSignIns, during.actions, during.status]).toEqual([
          [blockId("cloud")],
          ["cancel"],
          { _tag: "Idle" },
        ])
        expect((yield* rb.events).at(-1)).toEqual({
          _tag: "BlockActionsChanged",
          block: blockId("gen"),
          actions: ["cancel"],
        })
        const waiting = yield* forked(rb.wait)
        expect(waiting.pollUnsafe()).toBeUndefined()
        const from = (yield* rb.events).length
        yield* answer("t1")
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        expect(waiting.pollUnsafe()).toBeUndefined()
        // No step between the check and the start offers Run.
        const after = (yield* rb.events)
          .slice(from)
          .flatMap((event) =>
            event._tag === "BlockActionsChanged" && event.block === "gen" ? [event.actions] : [],
          )
        expect(after.filter((actions) => actions.includes("run"))).toEqual([])
        yield* Deferred.succeed(scriptEnds, undefined)
        yield* settle
        const waited = yield* Fiber.join(waiting)
        expect([waited.timedOut, waited.block.checkingSignIns]).toEqual([false, undefined])
      }),
    ))

  it("keeps a done step's reset during the check, and counts the steps as before it", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const rb = yield* signedIn()
        yield* rb.run
        yield* settle
        const { session } = rb
        const counted = Effect.gen(function* () {
          const document = yield* rb.engine.getDocument({ session })
          const views = new Map(
            yield* Effect.forEach(
              document.blocks.flatMap(({ id }) => (id === undefined ? [] : [id])),
              (block) =>
                Effect.map(
                  rb.engine.getBlock({ session, block }),
                  (view) => [block, view] as const,
                ),
            ),
          )
          return countSteps(document, views, () => false, false)
        })
        const before = yield* counted
        yield* hold("t1")
        const running = yield* forked(rb.run)
        const during = yield* rb.view
        expect([during.status._tag, during.checkingSignIns, during.actions]).toEqual([
          "Done",
          [blockId("cloud")],
          ["reset", "cancel"],
        ])
        expect(yield* counted).toEqual(before)
        yield* rb.reset
        expect(yield* Fiber.join(running)).toEqual(stopped("reset"))
        yield* answer("t1")
        expect(ran).toEqual(["gen"])
      }),
    ))

  for (const [first, last] of [
    ["t1", "other"],
    ["t2", "cloud"],
  ] as const)
    it(`lists only the sign-ins still being checked once ${first} answers first`, () =>
      run(
        TWO,
        Effect.gen(function* () {
          const rb = yield* signedIn("cloud", "other")
          yield* hold("t1")
          yield* hold("t2")
          const running = yield* forked(rb.run)
          expect((yield* rb.view).checkingSignIns).toEqual([blockId("cloud"), blockId("other")])
          yield* answer(first)
          const view = yield* rb.view
          expect([view.checkingSignIns, view.actions]).toEqual([[blockId(last)], ["cancel"]])
          expect((yield* rb.events).at(-1)?._tag).toBe("BlockActionsChanged")
          yield* answer(first === "t1" ? "t2" : "t1")
          expect((yield* Fiber.join(running))._tag).toBe("Started")
          expect((yield* rb.view).checkingSignIns).toBeUndefined()
        }),
      ))

  it("says nothing of a check where the step names no target", () =>
    run(
      [signIn("cloud", "t1"), `<Needy id="gen" envFrom={["cloud"]} />`].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* signedIn()
        const from = (yield* rb.events).length
        expect((yield* rb.run)._tag).toBe("Started")
        const said = (yield* rb.events).slice(from).map(({ _tag }) => _tag)
        expect(said.indexOf("BlockActionsChanged")).toBe(-1)
        expect(reached).toEqual([])
      }),
    ))
})

describe("an agent's stop of a person's run whose sign-in is checked", () => {
  const CONFIRMS = { confirmAgentRuns: true }

  const asked = (action: "cancel" | "reset") =>
    Effect.gen(function* () {
      scriptEnds = yield* Deferred.make<void>()
      const { rb, running } = yield* checking()
      const gate = scriptEnds
      const said = yield* asAgent(rb[action])
      if (typeof said !== "object" || said._tag !== "AwaitingApproval")
        return yield* Effect.die(`not asked: ${JSON.stringify(said)}`)
      return { rb, running, approval: said.approval, gate }
    })

  for (const [action] of STOPS) {
    it(`asks for its ${action}, and approved during the check nothing starts`, () =>
      run(
        ONE,
        Effect.gen(function* () {
          const { rb, running, approval } = yield* asked(action)
          expect(running.pollUnsafe()).toBeUndefined()
          expect((yield* rb.view).approval?.action).toBe(action)
          yield* rb.approve(approval)
          expect(yield* Fiber.join(running)).toEqual(stopped(action))
          yield* answer("t1")
          expect(ran).toEqual([])
        }),
        CONFIRMS,
      ))

    it(`keeps its ${action} once the run has started, and approved stops it`, () =>
      run(
        ONE,
        Effect.gen(function* () {
          const { rb, running, approval } = yield* asked(action)
          yield* answer("t1")
          expect((yield* Fiber.join(running))._tag).toBe("Started")
          const view = yield* rb.view
          expect([view.status._tag, view.approval?.approval]).toEqual(["Running", approval])
          yield* rb.approve(approval)
          yield* settle
          expect([scriptStopped, (yield* rb.view).status._tag === "Running"]).toEqual([1, false])
        }),
        CONFIRMS,
      ))

    it(`withdraws its ${action} once the check refuses the run`, () =>
      run(
        ONE,
        Effect.gen(function* () {
          const { rb, running } = yield* asked(action)
          statuses.set("t1", "needsSignIn")
          yield* answer("t1")
          expect((yield* Fiber.join(running))._tag).toBe("Refused")
          expect((yield* rb.view).approval).toBeUndefined()
        }),
        CONFIRMS,
      ))

    it(`withdraws its ${action} once the person cancels the run that is being checked`, () =>
      run(
        ONE,
        Effect.gen(function* () {
          const { rb, running } = yield* asked(action)
          expect(yield* rb.cancel).toBe("cancelled")
          expect(yield* Fiber.join(running)).toEqual(stopped("cancel"))
          expect((yield* rb.view).approval).toBeUndefined()
        }),
        CONFIRMS,
      ))
  }
})

describe("the check of an approved run", () => {
  const CONFIRMS = { confirmAgentRuns: true }

  const approving = Effect.gen(function* () {
    const rb = yield* signedIn()
    const said = yield* asAgent(rb.run)
    if (said._tag !== "AwaitingApproval") return yield* Effect.die(`not asked: ${said._tag}`)
    yield* hold("t1")
    const resolving = yield* forked(Effect.result(rb.approve(said.approval)))
    expect([resolving.pollUnsafe(), ran]).toEqual([undefined, []])
    return { rb, resolving, approval: said.approval }
  })

  it("shows the check, holds wait_for_block and refuses another run", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const { rb, resolving } = yield* approving
        const view = yield* rb.view
        expect([view.checkingSignIns, view.actions]).toEqual([[blockId("cloud")], ["cancel"]])
        const waiting = yield* forked(rb.wait)
        expect(waiting.pollUnsafe()).toBeUndefined()
        expect(yield* rb.run).toEqual(ALREADY_RUNNING)
        yield* answer("t1")
        expect(yield* Fiber.join(resolving)).toMatchObject({ success: undefined })
        yield* Fiber.join(waiting)
        expect(ran).toEqual(["gen"])
      }),
      CONFIRMS,
    ))

  for (const origin of ["person", "agent"] as const)
    for (const [action, said] of STOPS)
      it(`answers the approval Stopped after the ${origin}'s ${action}`, () =>
        run(
          ONE,
          Effect.gen(function* () {
            const { rb, resolving } = yield* approving
            expect(yield* AS[origin](rb[action])).toBe(said)
            expect(yield* Fiber.join(resolving)).toMatchObject({ success: stopped(action) })
            const view = yield* rb.view
            expect([view.approval, view.checkingSignIns]).toEqual([undefined, undefined])
            expect(interrupted).toEqual([])
            yield* answer("t1")
            expect(ran).toEqual([])
          }),
          CONFIRMS,
        ))

  it("answers a cancel before the approval it stopped", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const rb = yield* signedIn()
        const said = yield* asAgent(rb.run)
        if (said._tag !== "AwaitingApproval") return yield* Effect.die(`not asked: ${said._tag}`)
        yield* hold("t1")
        const answered: string[] = []
        const note = (name: string) => () => Effect.sync(() => void answered.push(name))
        const resolving = yield* forked(Effect.tap(rb.approve(said.approval), note("approve")))
        yield* Effect.tap(rb.cancel, note("cancel"))
        yield* Fiber.join(resolving)
        expect(answered).toEqual(["cancel", "approve"])
      }),
      CONFIRMS,
    ))

  it("withdraws the approval once the person's run, checked first, has started", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const rb = yield* signedIn()
        const said = yield* asAgent(rb.run)
        if (said._tag !== "AwaitingApproval") return yield* Effect.die(`not asked: ${said._tag}`)
        yield* hold("t1")
        const running = yield* forked(rb.run)
        const resolving = yield* forked(Effect.result(rb.approve(said.approval)))
        yield* answer("t1")
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        expect(yield* Fiber.join(resolving)).toMatchObject({
          failure: { _tag: "UnknownApproval" },
        })
        expect(ran).toEqual(["gen"])
      }),
      CONFIRMS,
    ))

  it("drops the check's mark with an approval that is denied meanwhile", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const { rb, resolving, approval } = yield* approving
        yield* rb.approve(approval, false)
        const view = yield* rb.view
        expect([view.checkingSignIns, view.actions]).toEqual([undefined, ["run"]])
        yield* answer("t1")
        expect(yield* Fiber.join(resolving)).toMatchObject({
          failure: { _tag: "UnknownApproval" },
        })
        expect(ran).toEqual([])
      }),
      CONFIRMS,
    ))

  it("sends nothing as null, and reads null as nothing", () => {
    const json = Schema.toCodecJson(ResolveResult)
    expect(Schema.encodeSync(json)(undefined)).toBeNull()
    expect(Schema.decodeUnknownSync(json)(null)).toBeUndefined()
    expect(Schema.decodeUnknownSync(json)(Schema.encodeSync(json)(stopped("reset")))).toEqual(
      stopped("reset"),
    )
  })
})

describe("what else ends a check with nothing run", () => {
  const ends = (
    name: string,
    origin: keyof typeof AS,
    change: (
      rb: Effect.Success<ReturnType<typeof signedIn>>,
    ) => Effect.Effect<unknown, unknown, any>,
  ) =>
    it(name, () =>
      run(
        ONE,
        Effect.gen(function* () {
          const { rb, running } = yield* checking(origin)
          yield* change(rb)
          yield* answer("t1")
          yield* Effect.result(Fiber.join(running))
          expect(ran).toEqual([])
        }),
      ),
    )

  ends("a close", "person", (rb) => rb.engine.closeSession({ session: rb.session }))
  ends("instruction mode", "person", () =>
    Effect.flatMap(SettingsStore, (settings) => settings.change({ instructionMode: true })),
  )
  ends("agent access turned off", "agent", () =>
    Effect.flatMap(SettingsStore, (settings) => settings.change({ agentAccess: false })),
  )
  ends("a sign-out", "person", (rb) =>
    rb.engine.actOnCredential({ ...rb.target("cloud"), action: { _tag: "SignOut" } }),
  )

  it("starts the reloaded step after a reload that keeps it", () =>
    run(
      ONE,
      Effect.gen(function* () {
        const { rb, running } = yield* checking()
        const fs = yield* FileSystem
        yield* fs.writeFile(RUNBOOK, `${ONE}\n\nMore words.`)
        const reloads = yield* RunbookReloads
        expect((yield* reloads.reload(rb.session, "read", "watcher"))._tag).toBe("Reloaded")
        expect((yield* rb.view).checkingSignIns).toEqual([blockId("cloud")])
        yield* answer("t1")
        expect((yield* Fiber.join(running))._tag).toBe("Started")
        expect(ran).toEqual(["gen"])
      }),
    ))
})

describe("two exclusive steps whose sign-ins are checked at once", () => {
  const alone = (id: string, tenant: string) =>
    `<Needy id="${id}" exclusive envFrom={[{ id: "${tenant}", tenants: ["billing"] }]} />`
  const page = [
    signIn("cloud", "t1"),
    signIn("other", "t2"),
    alone("gen", "cloud"),
    alone("next", "other"),
  ].join("\n\n")
  const heldBy = (block: string) => ({
    _tag: "Refused" as const,
    reason: {
      _tag: "Blocked" as const,
      by: [{ _tag: "Exclusive", block: blockId(block), runsAlone: "running" }] as const,
    },
  })

  for (const ending of ["cancel", "reset", "exit"] as const)
    it(`start one, refuse the other by name, and let it start after the first's ${ending}`, () =>
      run(
        page,
        Effect.gen(function* () {
          const rb = yield* signedIn("cloud", "other")
          const next = rb.engine.runBlock(rb.target("next"))
          yield* hold("t1")
          yield* hold("t2")
          scriptEnds = yield* Deferred.make<void>()
          const first = yield* forked(rb.run)
          const second = yield* forked(next)
          expect([first.pollUnsafe(), second.pollUnsafe(), ran]).toEqual([undefined, undefined, []])
          yield* answer("t1")
          expect((yield* Fiber.join(first))._tag).toBe("Started")
          yield* answer("t2")
          expect(yield* Fiber.join(second)).toEqual(heldBy("gen"))
          expect(ran).toHaveLength(1)
          if (ending === "exit") yield* Deferred.succeed(scriptEnds, undefined)
          else yield* rb[ending]
          yield* settle
          const again = yield* forked(next)
          expect((yield* Fiber.join(again))._tag).toBe("Started")
          expect(ran).toHaveLength(2)
        }),
      ))

  it("never start an agent's step that is approved while the other runs", () =>
    run(
      page,
      Effect.gen(function* () {
        const rb = yield* signedIn("cloud", "other")
        const asked = yield* asAgent(rb.engine.runBlock(rb.target("next")))
        if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
        scriptEnds = yield* Deferred.make<void>()
        expect((yield* rb.run)._tag).toBe("Started")
        yield* Effect.exit(rb.approve(asked.approval))
        yield* settle
        expect(ran).toHaveLength(1)
        expect(yield* rb.cancel).toBe("cancelled")
        expect((yield* rb.engine.runBlock(rb.target("next")))._tag).toBe("Started")
        expect(ran).toHaveLength(2)
      }),
      { confirmAgentRuns: true },
    ))
})

describe("an `exclusive` step beside a run whose sign-in is checked", () => {
  const ALONE = '<Needy id="other" exclusive />'
  const PLAIN = '<Needy id="other" />'
  const exclusive = (page: string) => page.replace('id="gen"', 'id="gen" exclusive')
  const heldBy = (block: string, runsAlone: "running" | "waiting") => ({
    _tag: "Refused" as const,
    reason: {
      _tag: "Blocked" as const,
      by: [{ _tag: "Exclusive", block: blockId(block), runsAlone }] as const,
    },
  })

  for (const [what, page, runsAlone] of [
    ["an exclusive step that started meanwhile", `${ONE}\n\n${ALONE}`, "running"],
    [
      "a step that started meanwhile, being exclusive itself",
      exclusive(`${ONE}\n\n${PLAIN}`),
      "waiting",
    ],
  ] as const)
    it(`refuses the run once checked, naming ${what}`, () =>
      run(
        page,
        Effect.gen(function* () {
          const { rb, running } = yield* checking()
          scriptEnds = yield* Deferred.make<void>()
          expect((yield* rb.engine.runBlock(rb.target("other")))._tag).toBe("Started")
          yield* settle
          yield* answer("t1")
          expect(yield* Fiber.join(running)).toEqual(heldBy("other", runsAlone))
          expect(ran).toHaveLength(1)
          yield* Deferred.succeed(scriptEnds, undefined)
          yield* settle
          expect((yield* rb.run)._tag).toBe("Started")
        }),
      ))

  for (const [action, said] of STOPS)
    it(`holds nothing back after a ${action}, though its check goes on`, () =>
      run(
        exclusive(`${ONE}\n\n${PLAIN}`),
        Effect.gen(function* () {
          const { rb, running } = yield* checking()
          expect(yield* rb[action]).toBe(said)
          expect(yield* Fiber.join(running)).toEqual(stopped(action))
          expect((yield* rb.engine.runBlock(rb.target("other")))._tag).toBe("Started")
          yield* settle
          yield* answer("t1")
          expect(ran).toHaveLength(1)
        }),
      ))

  it("refuses the run of a step that a reload made exclusive during its check, and runs it alone after", () =>
    run(
      `${ONE}\n\n${PLAIN}`,
      Effect.gen(function* () {
        const { rb, running } = yield* checking()
        const fs = yield* FileSystem
        yield* fs.writeFile(RUNBOOK, exclusive(`${ONE}\n\n${PLAIN}`))
        const reloads = yield* RunbookReloads
        expect((yield* reloads.reload(rb.session, "read", "watcher"))._tag).toBe("Reloaded")
        scriptEnds = yield* Deferred.make<void>()
        yield* answer("t1")
        expect(yield* Fiber.join(running)).toEqual({
          _tag: "Refused",
          reason: { _tag: "ValueChanged" },
        })
        expect(ran).toEqual([])
        expect((yield* rb.run)._tag).toBe("Started")
        expect(yield* rb.engine.runBlock(rb.target("other"))).toEqual(heldBy("gen", "running"))
      }),
    ))
})
