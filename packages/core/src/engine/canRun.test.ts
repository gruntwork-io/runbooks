import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask, ONLY_MARKS_DONE } from "@runbooks/blocks-core/contract"
import { FileSystem } from "../services/FileSystem.ts"
import { form, reachLoginBlock, yaml, type Fields } from "../test-utils/probeBlocks.ts"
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
import { Engine } from "./engine.ts"
import { Caller, type CanRun, type SettingsChange } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const id = Schema.decodeSync(BlockId)

/** A tenant in `checks` or a script in `scripts` is held until its gate opens. */
const checks = new Map<string, Deferred.Deferred<void>>()
const scripts = new Map<string, Deferred.Deferred<void>>()
const unreachable = new Set<string>()
const messages = new Map<string, string>()
let database = memorySessionDatabase()
let asks = false

const held = (gates: ReadonlyMap<string, Deferred.Deferred<void>>, key: string) =>
  Effect.suspend(() => {
    const gate = gates.get(key)
    return gate === undefined ? Effect.void : Deferred.await(gate)
  })

const base = {
  since: "0.1.0",
  class: "task" as const,
  references: {},
  effects: ["process"] as const,
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
}
const Gate = Schema.Struct({ gate: Schema.optionalKey(Schema.String) })
const gated = (p: { readonly gate?: string }) => Stream.fromEffectDrain(held(scripts, p.gate ?? ""))

const registry = {
  ...TOY_REGISTRY,
  ReachLogin: reachLoginBlock,
  ReachNamed: {
    ...(reachLoginBlock as object),
    name: "ReachNamed",
    props: Schema.Struct({
      tenants: Schema.Array(
        Schema.Struct({
          role: Schema.String,
          id: Schema.String,
          label: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  } as never,
  ReachToo: { ...(reachLoginBlock as object), name: "ReachToo", provider: "cloudToo" } as never,
  Step: defineTask({
    ...base,
    name: "Step",
    props: Gate,
    children: { kind: "markdown" },
    run: gated,
  }),
  Own: defineTask({
    ...base,
    name: "Own",
    props: Schema.Struct({ variables: Schema.Array(ToyField) }),
    children: { kind: "yaml", prop: "variables" },
    fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
  }),
  Once: defineTask({
    ...base,
    name: "Once",
    props: Schema.Struct({}),
    children: { kind: "none" },
    scripts: { sources: () => ONLY_MARKS_DONE },
  }),
  Asker: defineTask({
    ...base,
    name: "Asker",
    props: Schema.Struct({}),
    children: { kind: "none" },
    question: {
      choices: [{ key: "go", label: "Go", does: "It goes." }],
      ask: () =>
        Effect.sync(() =>
          asks
            ? Option.some({ subject: "s", heading: "h", message: "m", choices: ["go"] as const })
            : Option.none(),
        ),
    },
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
    Effect.gen(function* () {
      for (const tenant of ids) yield* held(checks, tenant)
      return ids.map((tenant) => {
        const message = messages.get(tenant)
        return {
          id: tenant,
          status: unreachable.has(tenant) ? ("noAccess" as const) : ("reachable" as const),
          ...(message === undefined ? {} : { message }),
        }
      })
    }),
})

const settle = Effect.gen(function* () {
  for (let round = 0; round < 8; round++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
  yield* turns
})

const hold = (gates: Map<string, Deferred.Deferred<void>>, key: string) =>
  Effect.sync(() => void gates.set(key, Deferred.makeUnsafe()))

const open = (gates: Map<string, Deferred.Deferred<void>>, key: string) =>
  Effect.suspend(() => {
    const gate = gates.get(key)
    gates.delete(key)
    return gate === undefined
      ? Effect.void
      : Effect.andThen(Deferred.succeed(gate, undefined), settle)
  })

const openAll = Effect.suspend(() =>
  Effect.forEach(
    [checks, scripts].flatMap((gates) => Array.from(gates.keys(), (key) => [gates, key] as const)),
    ([gates, key]) => open(gates, key),
    { discard: true },
  ),
)

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const forked = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.tap(Effect.forkChild(command), () => settle)

const opened = (trusted: boolean) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const result = yield* engine.openSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session, trust } = result.session
    if (trusted) yield* engine.trustSession({ session, hash: trust.hash })
    yield* settle
    const at = (block: string) => ({ session, block: id(block) })
    const press = (block: string) => forked(engine.runBlock(at(block)))
    const agentPress = (block: string) => forked(asAgent(engine.runBlock(at(block))))
    const set = (block: string, name: string, value: string) =>
      Effect.andThen(forked(engine.setValues({ ...at(block), values: { [name]: value } })), settle)
    const signIn = (...blocks: ReadonlyArray<string>) =>
      Effect.forEach(
        blocks,
        (block) =>
          Effect.andThen(
            engine.actOnCredential({ ...at(block), action: { _tag: "Confirm" } }),
            settle,
          ),
        { discard: true },
      )
    const signOut = (block: string) =>
      Effect.andThen(engine.actOnCredential({ ...at(block), action: { _tag: "SignOut" } }), settle)
    const block = (name: string) => engine.getBlock(at(name))
    const events = (after?: number) =>
      Effect.map(
        engine.readEvents({
          session,
          timeoutMillis: 0,
          ...(after === undefined ? {} : { after }),
        }),
        (page) => page.events,
      )
    const last = Effect.map(events(), (all) => all.at(-1)?.sequence ?? 0)
    return { engine, session, at, press, agentPress, set, signIn, signOut, block, events, last }
  })
type Rb = Effect.Success<ReturnType<typeof opened>>

interface State {
  readonly page: ReadonlyArray<string>
  readonly at?: string
  readonly settings?: SettingsChange
  readonly untrusted?: true
  readonly reach?: (rb: Rb) => Effect.Effect<unknown, unknown, Caller>
}

const within = <A>(state: State, use: (rb: Rb) => Effect.Effect<A, unknown, Caller>) => {
  for (const gates of [checks, scripts, unreachable, messages]) gates.clear()
  database = memorySessionDatabase()
  asks = false
  return Effect.runPromise(
    Effect.gen(function* () {
      const rb = yield* opened(state.untrusted !== true)
      if (state.reach !== undefined) yield* state.reach(rb)
      return yield* use(rb)
    }).pipe(
      Effect.provide(
        Engine.layer({
          registry,
          appVersion: "0.36.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({ cloud: provider, cloudToo: provider }, [])),
      Effect.provide(
        testSettingsStore({ agentAccess: true, confirmAgentRuns: false, ...state.settings }),
      ),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(makeTestGitClient()),
      Effect.provide(
        makeTestBoilerplate({
          renderPreview: (text) =>
            Effect.as(held(scripts, "render"), { text, length: text.length }),
        }),
      ),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: state.page.join("\n\n") }, ["/rb"])),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const CLOUD = `<ReachLogin id="cloud" tenants={[{ role: "billing", id: "t1" }]} />`
const TOO = `<ReachToo id="too" tenants={[{ role: "ops", id: "t2" }]} />`
const PLAIN = `<CloudLogin id="cloud" />`
const ENV = `envFrom={[{ id: "cloud", tenants: ["billing"] }]}`
const BOTH = `envFrom={[{ id: "cloud", tenants: ["billing"] }, { id: "too", tenants: ["ops"] }]}`
const READS = `inputsId="f"`
const step = (attributes = "", inner = "") => `<Step id="t" ${attributes}>\n\n${inner}\n\n</Step>`
const own = (fields: Fields, attributes = "") =>
  [`<Own id="t" ${attributes}>`, ...yaml(fields), "</Own>"].join("\n")
const OTHER = `<Step id="x" exclusive gate="x">\n\n</Step>`
const SET: Fields = [["region", "eu", ["required: true"]]]
const EMPTY: Fields = [["region", undefined, ["required: true"]]]

const run = (rb: Rb, block = "t") => Effect.flatMap(rb.press(block), Fiber.join)
const running = (rb: Rb, block: string) => Effect.andThen(hold(scripts, block), rb.press(block))
const checked = (press: Rb["press"], ...tenants: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const tenant of tenants) yield* hold(checks, tenant)
    yield* press("t")
  })

const signInOf = (block: string) => ({
  _tag: "WaitingFor" as const,
  block: id(block),
  capability: "env" as const,
})

/** What a person's press gets where the answer is `canRun`. */
const pressed = (canRun: CanRun, taken: "Started" | "Submitted") => {
  switch (canRun._tag) {
    case "Ready":
      return { _tag: taken }
    case "Running":
    case "Starting":
      return { _tag: "Refused", reason: { _tag: "AlreadyRunning" } }
    case "NeedsInput":
    case "Blocked":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
      return { _tag: "Refused", reason: canRun }
  }
}

/** The block's answer, that it offers `run` only for `Ready`, and what a press then gets. */
const answersAndTakes = (
  state: State,
  canRun: CanRun,
  taken: "Started" | "Submitted" | "Asked" = "Started",
) =>
  within(state, (rb) =>
    Effect.gen(function* () {
      const at = state.at ?? "t"
      const view = yield* rb.block(at)
      if (view.class !== "task" && view.class !== "form") throw new Error(view.class)
      expect(view.canRun).toEqual(canRun)
      expect(view.actions.includes("run")).toBe(canRun._tag === "Ready")
      const press = yield* rb.press(at)
      yield* openAll
      const got = yield* Fiber.join(press)
      expect(got).toMatchObject(taken === "Asked" ? { _tag: taken } : pressed(canRun, taken))
    }),
  )

const TAGS: Record<CanRun["_tag"], readonly [State, CanRun]> = {
  Ready: [{ page: [step()] }, { _tag: "Ready" }],
  NeedsInput: [{ page: [own(EMPTY)] }, { _tag: "NeedsInput", fields: ["region"] }],
  Blocked: [
    { page: [step()], untrusted: true },
    { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
  ],
  Starting: [
    {
      page: [CLOUD, step(ENV)],
      reach: (rb) => Effect.andThen(rb.signIn("cloud"), checked(rb.press, "t1")),
    },
    { _tag: "Starting", checking: [id("cloud")] },
  ],
  Running: [{ page: [step(`gate="t"`)], reach: (rb) => running(rb, "t") }, { _tag: "Running" }],
  AlreadyDone: [{ page: [`<Once id="t" />`], reach: run }, { _tag: "AlreadyDone" }],
  Hidden: [
    {
      page: [
        form("f", [["region", "eu"]]),
        `<When of="f" key="region" is={["us"]} whenUnknown="hide">\n\n${step()}\n\n</When>`,
      ],
    },
    { _tag: "Hidden" },
  ],
  Misconfigured: [{ page: [`<Own id="t">\n\n</Own>`] }, { _tag: "Misconfigured" }],
}

describe("whether a block can run", () => {
  for (const [tag, [state, canRun]] of Object.entries(TAGS))
    it(`answers ${tag}, offers run only for Ready, and takes or refuses a press alike`, () =>
      answersAndTakes(state, canRun))

  const unsubmitted = { _tag: "Unsubmitted" as const, block: id("f") }
  const values = { _tag: "WaitingFor" as const, block: id("f"), capability: "values" as const }

  const STATES: ReadonlyArray<
    readonly [string, State, CanRun, ("Started" | "Submitted" | "Asked")?]
  > = [
    [
      "a step that ran, then lost its sign-in",
      {
        page: [CLOUD, step(ENV)],
        reach: (rb) =>
          Effect.gen(function* () {
            yield* rb.signIn("cloud")
            yield* run(rb)
            yield* rb.signOut("cloud")
          }),
      },
      { _tag: "Blocked", by: [signInOf("cloud")] },
    ],
    [
      "a step that ran, then had its form emptied",
      {
        page: [form("f", EMPTY), step(READS)],
        reach: (rb) =>
          Effect.gen(function* () {
            yield* rb.set("f", "region", "eu")
            yield* run(rb, "f")
            yield* run(rb)
            yield* rb.set("f", "region", "")
          }),
      },
      { _tag: "Blocked", by: [values] },
    ],
    [
      "a step that ran, then had its form changed and not submitted",
      {
        page: [form("f", SET), step(READS)],
        reach: (rb) => Effect.andThen(run(rb), rb.set("f", "region", "us")),
      },
      { _tag: "Blocked", by: [unsubmitted] },
    ],
    [
      "a step that ran, then had its form changed and lost its sign-in",
      {
        page: [CLOUD, form("f", SET), step(`${READS} ${ENV}`)],
        reach: (rb) =>
          Effect.gen(function* () {
            yield* rb.signIn("cloud")
            yield* run(rb)
            yield* rb.set("f", "region", "us")
            yield* rb.signOut("cloud")
          }),
      },
      { _tag: "Blocked", by: [signInOf("cloud"), unsubmitted] },
    ],
    [
      "a step while another runs alone",
      { page: [step(), OTHER], reach: (rb) => running(rb, "x") },
      { _tag: "Blocked", by: [{ _tag: "Exclusive", block: id("x"), runsAlone: "running" }] },
    ],
    [
      "an agent's run that is checked before it asks",
      {
        page: [CLOUD, step(ENV)],
        settings: { confirmAgentRuns: true },
        reach: (rb) => Effect.andThen(rb.signIn("cloud"), checked(rb.agentPress, "t1")),
      },
      { _tag: "Ready", checking: [id("cloud")] },
    ],
    [
      "a step with one target failed while another is checked",
      {
        page: [CLOUD, TOO, step(BOTH)],
        reach: (rb) =>
          Effect.gen(function* () {
            yield* rb.signIn("cloud", "too")
            yield* checked(rb.press, "t1", "t2")
            unreachable.add("t1")
            yield* open(checks, "t1")
          }),
      },
      {
        _tag: "Starting",
        checking: [id("too")],
        by: [
          {
            _tag: "TargetUnreachable",
            block: id("cloud"),
            role: "billing",
            noun: "tenant",
            why: "which the sign-in has no access to",
          },
        ],
      },
    ],
    [
      "a step with an approval open",
      {
        page: [step()],
        settings: { confirmAgentRuns: true },
        reach: (rb) => rb.agentPress("t"),
      },
      { _tag: "Ready" },
    ],
    [
      "a step with a question open",
      {
        page: [`<Asker id="t" />`],
        reach: (rb) => Effect.suspend(() => ((asks = true), rb.press("t"))),
      },
      { _tag: "Ready" },
      "Asked",
    ],
    ["a form", { page: [form("t", SET)] }, { _tag: "Ready" }, "Submitted"],
    [
      "a form with an empty field",
      { page: [form("t", EMPTY)] },
      {
        _tag: "NeedsInput",
        fields: ["region"],
      },
    ],
    [
      "a form nobody trusted",
      { page: [form("t", SET)], untrusted: true },
      { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
    ],
    ["a misconfigured form", { page: [`<Form id="t">\n\n</Form>`] }, { _tag: "Misconfigured" }],
  ]

  for (const [name, state, canRun, taken] of STATES)
    it(`${name}: ${canRun._tag}, and a press agrees`, () => answersAndTakes(state, canRun, taken))

  it("is on no form inside a step, no display block and no sign-in", () =>
    within({ page: [step("", form("n", SET)), `<Note id="a">Read me.</Note>`, CLOUD] }, (rb) =>
      Effect.gen(function* () {
        for (const block of ["n", "a", "cloud"])
          expect(yield* rb.block(block)).not.toHaveProperty("canRun")
      }),
    ))

  it("tells of an answer that changed where the status and the actions didn't, and of none where nothing did", () =>
    within(
      {
        page: [CLOUD, TOO, step(BOTH), form("f", SET)],
        reach: (rb) =>
          Effect.gen(function* () {
            yield* rb.signIn("cloud", "too")
            yield* run(rb)
            yield* rb.signOut("cloud")
          }),
      },
      (rb) =>
        Effect.gen(function* () {
          const ofStep = (after: number) =>
            Effect.map(rb.events(after), (all) =>
              all.flatMap(({ event }) =>
                (event._tag === "BlockStatusChanged" || event._tag === "BlockActionsChanged") &&
                event.block === id("t")
                  ? [event._tag]
                  : [],
              ),
            )
          const before = yield* rb.last
          yield* rb.signOut("too")
          expect(yield* ofStep(before)).toEqual(["BlockActionsChanged"])
          const after = yield* rb.last
          yield* rb.set("f", "region", "us")
          expect((yield* rb.events(after)).length).toBeGreaterThan(0)
          expect(yield* ofStep(after)).toEqual([])
        }),
    ))

  for (const [name, signIn, starting] of [
    ["with no sign-in to check", PLAIN, { _tag: "Starting" }],
    ["after its sign-ins were checked", CLOUD, { _tag: "Starting", checking: [id("cloud")] }],
  ] as const)
    it(`${name}: is Starting from the event that says an approval was given until the step runs, and not once a run that ends at once has ended`, () =>
      within(
        {
          page: [signIn, step(signIn === CLOUD ? ENV : `envFrom={["cloud"]}`), form("f", SET)],
          settings: { confirmAgentRuns: true },
          reach: (rb) => rb.signIn("cloud"),
        },
        (rb) =>
          Effect.scoped(
            Effect.gen(function* () {
              const asked = yield* Fiber.join(yield* rb.agentPress("t"))
              if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
              const approve = forked(
                rb.engine.resolveApproval({
                  session: rb.session,
                  approval: asked.approval,
                  approve: true,
                }),
              )
              const withCheck = signIn === CLOUD
              if (withCheck) yield* hold(checks, "t1")
              const underCheck = withCheck ? yield* approve : undefined
              // A write that failed is tried again by the approval's save, which is held there.
              database.failing.add("putEvent")
              yield* rb.set("f", "region", "us")
              database.failing.delete("putEvent")
              const saving = makeHold()
              // A save still held would keep the engine from closing when an expectation fails.
              yield* Effect.addFinalizer(() => Deferred.succeed(saving.release, undefined))
              if (!withCheck) database.holding.set("putEvent", saving)
              const before = yield* rb.last
              if (withCheck) {
                // The check's own result saves first: that save fails again, so the approval's retries.
                const first = makeHold()
                database.holding.set("putEvent", first)
                yield* open(checks, "t1")
                database.failing.add("putEvent")
                database.holding.set("putEvent", saving)
                yield* Deferred.succeed(first.release, undefined)
                yield* settle
                database.failing.delete("putEvent")
              }
              const approving = underCheck ?? (yield* approve)
              expect(Deferred.isDoneUnsafe(saving.reached)).toBe(true)
              expect((yield* rb.events(before)).map(({ event }) => event._tag)).toContain(
                "ApprovalResolved",
              )
              expect(yield* rb.block("t")).toMatchObject({
                canRun: starting,
                status: { _tag: "Idle" },
              })
              expect((yield* rb.block("t")).actions).not.toContain("run")
              database.holding.delete("putEvent")
              yield* Deferred.succeed(saving.release, undefined)
              yield* settle
              yield* Fiber.join(approving)
              expect(yield* rb.block("t")).toMatchObject({
                canRun: { _tag: "Ready" },
                status: { _tag: "Done" },
              })
              const ended = yield* rb.last
              yield* rb.set("f", "region", "eu")
              expect(
                (yield* rb.events(ended)).filter(
                  ({ event }) => "block" in event && event.block === id("t"),
                ),
              ).toEqual([])
            }),
          ),
      ))
})

describe("a target a step can't reach", () => {
  const SECRET = "acct-90210"
  const unreached = (words: Record<string, string>) => ({
    _tag: "TargetUnreachable",
    block: id("cloud"),
    role: "billing",
    ...words,
    noun: "tenant",
    why: "which the sign-in has no access to",
  })
  const named = (label: string) =>
    `<ReachNamed id="cloud" inputsId="f" tenants={[{ role: "billing", id: "t1"${label} }, { role: "audit", id: "{{ .inputs.hidden }}" }]} />`
  const HIDDEN = `<Form id="f">\n\n\`\`\`yaml\n- name: hidden\n  type: string\n  sensitive: true\n  default: t2\n\`\`\`\n\n</Form>`

  const failing = (label: string, message: string | undefined): State => ({
    page: [HIDDEN, named(label), step(ENV)],
    reach: (rb) =>
      Effect.gen(function* () {
        unreachable.add("t1")
        if (message !== undefined) messages.set("t1", message)
        yield* rb.signIn("cloud")
      }),
  })

  const everywhere = (rb: Rb, words: Record<string, string>, message?: string) =>
    Effect.gen(function* () {
      const by = [unreached(words)]
      const view = yield* rb.block("t")
      if (view.class !== "task") throw new Error(view.class)
      expect(view.status).toStrictEqual({ _tag: "Blocked", by } as never)
      expect(view.canRun).toStrictEqual({ _tag: "Blocked", by } as never)
      expect(yield* run(rb)).toStrictEqual({
        _tag: "Refused",
        reason: {
          _tag: "Blocked",
          by: [unreached({ ...words, ...(message === undefined ? {} : { message }) })],
        },
      } as never)
    })

  it("is named, with why, by its status and the answer, and with what the provider said by a refusal", () =>
    within(failing(`, label: "Billing"`, "Ask its owner."), (rb) =>
      everywhere(rb, { label: "Billing" }, "Ask its owner."),
    ))

  it("says what the provider said in the refusal of a press stopped while a value renders", () => {
    const failed = failing(`, label: "Billing"`, "Ask its owner.")
    const rendered = yaml([
      ["name", "web"],
      ["label", "{{ .name | upper }}"],
    ])
    const reads = `${ENV} env={{ LABEL: "{{ .outputs.g.label }}" }}`
    const state: State = {
      ...failed,
      page: [
        ...failed.page.slice(0, -1),
        ['<Form id="g">', ...rendered, "</Form>"].join("\n"),
        step(reads),
      ],
    }
    return within(state, (rb) =>
      Effect.gen(function* () {
        yield* run(rb, "g")
        yield* settle
        yield* hold(scripts, "render")
        yield* rb.set("g", "name", "api")
        const press = yield* rb.press("t")
        expect(yield* rb.engine.cancelBlock(rb.at("t"))).toBe("cancelled")
        expect(yield* Fiber.join(press)).toStrictEqual({
          _tag: "Refused",
          reason: {
            _tag: "Blocked",
            by: [unreached({ label: "Billing", message: "Ask its owner." })],
          },
        } as never)
      }),
    )
  })

  it("leaves out a label and a message it has none of", () =>
    within(failing("", undefined), (rb) => everywhere(rb, {})))

  it("shows a sensitive value that its label or the provider's message quotes as redacted", () =>
    within(failing(`, label: "The ${SECRET} books"`, `Ask who owns ${SECRET}.`), (rb) =>
      Effect.gen(function* () {
        const before = yield* rb.last
        yield* rb.set("f", "hidden", SECRET)
        yield* run(rb, "f")
        yield* settle
        const words = { label: "The <redacted> books" }
        yield* everywhere(rb, words, "Ask who owns <redacted>.")
        const told = (yield* rb.events(before)).flatMap(({ event }) =>
          event._tag === "BlockStatusChanged" && event.block === id("t") ? [event.status] : [],
        )
        expect(told.at(-1)).toStrictEqual({ _tag: "Blocked", by: [unreached(words)] } as never)
        expect(JSON.stringify([yield* rb.block("t"), told.at(-1)])).not.toContain(SECRET)
      }),
    ))
})
