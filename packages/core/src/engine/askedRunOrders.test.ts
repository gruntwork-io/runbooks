import { describe, expect, it } from "bun:test"
import { Cause, Deferred, Effect, Exit, type Fiber, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import {
  form,
  madeBlock,
  type Ran,
  reachLoginBlock,
  recording,
  stepBlock,
} from "../test-utils/probeBlocks.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import { type ApprovalId, Caller } from "./protocol.ts"
import { SettingsStore } from "./settings.ts"

const SEEDS = 80
const STEPS = 40
const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const randomFrom = (seed: number) => {
  let state = Math.imul(seed, 0x9e3779b1)
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

const PAGE = [
  form("base", [["Name", "n0"]]),
  form("mid", [["Full", "{{ .inputs.Name }}-x"]], ' inputsId="base"'),
  form("slow", [
    ["Seed", "s0"],
    ["Shout", "{{ .Seed | upper }}"],
  ]),
  form("unread", [["Note", "u0"]]),
  form("src", [["Zone", "z0"]]),
  '<Made id="made" inputsId="src" />',
  '<ReachLogin id="cloud" tenants={[{ role: "billing", id: "t1" }]} />',
  '<Step id="gen" inputsId={["mid", "slow"]} envFrom={[{ id: "cloud", tenants: ["billing"] }]} env={{ V_FULL: "{{ .inputs.Full }}", V_SHOUT: "{{ .inputs.Shout }}", V_ZONE: "{{ .outputs.made.zone }}" }} />',
].join("\n\n")

/** The test's own account of what has been entered and published. */
const newModel = () => ({
  name: "n0",
  full: undefined as string | undefined,
  seed: "s0",
  zone: "z0",
  made: "z0" as string | undefined,
})

type Model = ReturnType<typeof newModel>

const valuesOf = (model: Model) =>
  JSON.stringify({
    V_FULL: model.full ?? `${model.name}-x`,
    V_SHOUT: model.seed.toUpperCase(),
    V_ZONE: model.made,
  })

const newWorld = (seed: number) => ({
  random: randomFrom(seed),
  holding: 0,
  renders: new Set<Deferred.Deferred<void>>(),
  checks: new Set<Deferred.Deferred<void>>(),
  ran: [] as Ran[],
  rows: 0,
})

let world = newWorld(0)

const held = (gates: () => Set<Deferred.Deferred<void>>) =>
  Effect.gen(function* () {
    if (world.random() >= world.holding) return
    const gate = yield* Deferred.make<void>()
    const open = gates()
    open.add(gate)
    yield* Effect.ensuring(
      Deferred.await(gate),
      Effect.sync(() => open.delete(gate)),
    )
  })

const opened = (gates: ReadonlySet<Deferred.Deferred<void>>) =>
  Effect.forEach([...gates], (gate) => Deferred.succeed(gate, undefined), { discard: true })

const renderer = Layer.succeed(BoilerplateRenderer, {
  renderFileStrict: () => Effect.die("a value renders within its bounds"),
  renderTemplate: () => Effect.die("a value renders no folder"),
  renderPreview: (template, variables) =>
    Effect.gen(function* () {
      yield* held(() => world.renders)
      const given = variables as { readonly [name: string]: unknown }
      const inputs = (given["inputs"] ?? given) as { readonly [name: string]: unknown }
      const text = template
        .replace("{{ .inputs.Name }}", () => String(inputs["Name"]))
        .replace("{{ .Seed | upper }}", () => String(given["Seed"]).toUpperCase())
      return { text, length: text.length }
    }),
})

const cloud = () => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [{ name: "account", label: "Account", chosen: "afterSignIn" as const, reach: true }],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
  },
  detect: () =>
    Effect.succeed(
      Option.some({
        identity: {
          principal: "me",
          kind: "user" as const,
          method: "sso",
          targets: { account: { id: "own", name: "own" } },
        },
        source: "env",
      }),
    ),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
  reach: (_level: string, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      yield* held(() => world.checks)
      world.rows += 1
      return ids.map((id) => ({ id, name: `${id} ${world.rows}`, status: "reachable" as const }))
    }),
})

const turns = (count: number) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < count; turn++) yield* Effect.yieldNow
  })

const settle = Effect.gen(function* () {
  for (let round = 0; round < 6; round++) {
    yield* turns(20)
    yield* TestClock.adjust(10)
  }
  yield* turns(20)
})

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

interface Press {
  readonly name: string
  /** What was there when it was asked for, or approved. */
  readonly asked: string
  answer: Exit.Exit<unknown, unknown> | undefined
}

const tally = { started: 0, changed: 0 }

const order = (trail: string[]) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const settings = yield* SettingsStore
    const result = yield* engine.openSession({ path: RUNBOOK })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const { session, trust } = result.session
    const target = (block: string) => ({ session, block: blockId(block) })
    const forms = ["base", "mid", "slow", "unread", "src"]
    const model = newModel()
    const { random } = world
    const oneOf = <A>(from: ReadonlyArray<A>) => from[Math.floor(random() * from.length)]!
    const presses: Press[] = []
    const asked: ApprovalId[] = []
    const wrong: string[] = []
    let made = 0

    yield* engine.trustSession({ session, hash: trust.hash })
    yield* settle
    yield* engine.actOnCredential({ ...target("cloud"), action: { _tag: "Confirm" } })
    yield* settle
    for (const block of [...forms, "made"]) {
      yield* engine.runBlock(target(block))
      yield* settle
    }

    const fork = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      Effect.asVoid(Effect.forkChild(Effect.exit(command)))
    // A person's entry behind their own unanswered one, or a check, enters late, so it is an agent's here.
    const mine = new Map<string, Fiber.Fiber<unknown, unknown>>()
    const unanswered = (block: string) => mine.has(block) && !mine.get(block)!.pollUnsafe()
    const own = <A, E, R>(block: string, command: Effect.Effect<A, E, R>) =>
      Effect.map(Effect.forkChild(Effect.exit(command)), (fiber) => void mine.set(block, fiber))
    const entry = <A, E>(block: string, command: Effect.Effect<A, E, Caller>) =>
      Effect.suspend(() =>
        unanswered(block) || unanswered("cloud") ? fork(asAgent(command)) : own(block, command),
      )
    const press = <A, E, R>(name: string, command: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const one: Press = { name, asked: valuesOf(model), answer: undefined }
        presses.push(one)
        return Effect.forkChild(
          Effect.onExit(command, (exit) =>
            Effect.sync(() => {
              one.answer = exit
              const said = Exit.isSuccess(exit) ? (exit.value as { readonly _tag?: string }) : {}
              const approval = (said as { readonly approval?: ApprovalId } | undefined)?.approval
              if (approval !== undefined) asked.push(approval)
            }),
          ),
        )
      })
    const review = Effect.forEach(forms, (id) => asAgent(engine.confirmValues(target(id))), {
      discard: true,
    })

    type Step = () => readonly [string, Effect.Effect<unknown, unknown, Caller>]
    const enter =
      (block: string, field: string, of: keyof Model, again?: string): Step =>
      () => {
        // Back to what it first held, now and then, so that a run can find what it was asked with.
        const value = random() < 0.35 ? (again ?? `p${++made}`) : `p${++made}`
        model[of] = value
        return [
          `${block}.${field}=${value}`,
          entry(block, engine.setValues({ ...target(block), values: { [field]: value } })),
        ]
      }
    const byPerson: Step = () => ["a person's run", press("run", engine.runBlock(target("gen")))]
    const byAgent: Step = () => [
      "an agent's run",
      Effect.andThen(review, press("agent's run", asAgent(engine.runBlock(target("gen"))))),
    ]
    const approve: Step = () => {
      const approval = asked.at(-1)
      return approval === undefined
        ? ["nothing to approve", Effect.void]
        : [
            "an approval",
            press("approval", engine.resolveApproval({ session, approval, approve: true })),
          ]
    }
    const submit: Step = () => {
      const block = oneOf(forms)
      return [`submit ${block}`, fork(engine.runBlock(target(block)))]
    }
    const reset: Step = () => {
      // Not `base`: a form that reads an unsubmitted one reads its defaults.
      const block = oneOf(["mid", "slow", "unread", "src"])
      return [`reset ${block}`, fork(engine.resetBlock(target(block)))]
    }
    const runMade: Step = () => {
      const zone = model.zone
      return [
        "run made",
        Effect.forkChild(
          Effect.tap(engine.runBlock(target("made")), (said) =>
            Effect.sync(() => {
              if (said._tag === "Started") model.made = zone
            }),
          ),
        ),
      ]
    }
    const resetMade: Step = () => [
      "reset made",
      Effect.andThen(
        fork(engine.resetBlock(target("made"))),
        Effect.sync(() => void (model.made = undefined)),
      ),
    ]
    const confirmRuns: Step = () => {
      const on = random() < 0.6
      return [`confirm agent runs ${on}`, fork(settings.change({ confirmAgentRuns: on }))]
    }

    const steps: ReadonlyArray<Step> = [
      byPerson,
      byPerson,
      byPerson,
      byAgent,
      byAgent,
      approve,
      approve,
      confirmRuns,
      enter("base", "Name", "name", "n0"),
      enter("mid", "Full", "full"),
      enter("slow", "Seed", "seed", "s0"),
      enter("slow", "Seed", "seed", "s0"),
      enter("src", "Zone", "zone", "z0"),
      () => {
        const value = `u${++made}`
        return [
          `unread.Note=${value}`,
          entry("unread", engine.setValues({ ...target("unread"), values: { Note: value } })),
        ]
      },
      submit,
      submit,
      submit,
      reset,
      runMade,
      runMade,
      resetMade,
      () => ["a stop", fork(engine.cancelBlock(target("gen")))],
      () => ["a reset of the step", fork(engine.resetBlock(target("gen")))],
      () => ["renders end", opened(world.renders)],
      () => ["renders end", opened(world.renders)],
      () => ["checks end", opened(world.checks)],
      () => ["checks end", opened(world.checks)],
      () => [
        "check again",
        own(
          "cloud",
          engine.actOnCredential({ ...target("cloud"), action: { _tag: "CheckAgain" } }),
        ),
      ],
    ]

    /** Each run that started had the values of one request that says it started one. */
    const account = Effect.sync(() => {
      const started = presses.filter(({ answer }) => {
        if (answer === undefined || Exit.isFailure(answer)) return false
        const said = answer.value as { readonly _tag: string } | undefined
        return said === undefined || said._tag === "Started"
      })
      for (const { env } of world.ran.splice(0)) {
        const found = JSON.stringify({
          V_FULL: env["V_FULL"],
          V_SHOUT: env["V_SHOUT"],
          V_ZONE: env["V_ZONE"],
        })
        const by = started.find((one) => one.asked === found)
        if (by === undefined) {
          wrong.push(
            `a run had ${found}, and what was asked for had ${started.map((one) => `${one.name} ${one.asked}`).join(" or ") || "nothing"}`,
          )
          continue
        }
        tally.started += 1
        started.splice(started.indexOf(by), 1)
        presses.splice(presses.indexOf(by), 1)
      }
    })

    for (let step = 0; step < STEPS; step++) {
      world.holding = oneOf([0.1, 0.4, 0.8])
      const [name, effect] = oneOf(steps)()
      trail.push(name)
      yield* effect
      yield* settle
      yield* account
    }

    world.holding = 0
    for (let round = 0; round < 60; round++) {
      if (presses.every(({ answer }) => answer !== undefined)) break
      yield* opened(world.renders)
      yield* opened(world.checks)
      yield* TestClock.adjust(100)
      yield* settle
    }
    yield* account
    for (const { name, answer } of presses) {
      if (answer === undefined) wrong.push(`${name} hangs`)
      else if (Exit.isSuccess(answer)) {
        const said = answer.value as { readonly reason?: { readonly _tag: string } } | undefined
        if (said?.reason?._tag === "ValueChanged") tally.changed += 1
      } else if (!Cause.pretty(answer.cause).includes("UnknownApproval"))
        wrong.push(`${name} failed: ${Cause.pretty(answer.cause)}`)
    }
    yield* engine.closeSession({ session })
    yield* settle
    return wrong
  })

const wrongOf = (seed: number) => {
  world = newWorld(seed)
  const trail: string[] = []
  return Effect.runPromise(
    Effect.map(order(trail), (wrong) => ({ wrong, trail })).pipe(
      Effect.provide(
        Engine.layer({
          registry: {
            ...TOY_REGISTRY,
            Step: stepBlock(recording((ran) => void world.ran.push(ran))),
            Made: madeBlock,
            ReachLogin: reachLoginBlock,
          },
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({ cloud }, [])),
      Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: false })),
      Effect.provide(renderer),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({})),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: PAGE }, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )
}

describe("runs and approvals in random orders, while the values they read move", () => {
  it(
    "start with the values they were asked with, or not at all, and always answer",
    async () => {
      const found: Record<number, { wrong: ReadonlyArray<string>; trail: ReadonlyArray<string> }> =
        {}
      for (let seed = 1; seed <= SEEDS; seed++) {
        const { wrong, trail } = await wrongOf(seed)
        if (wrong.length > 0) found[seed] = { wrong, trail }
      }
      const first = Object.entries(found)[0]
      expect({ seeds: Object.keys(found), first }).toEqual({ seeds: [], first: undefined })
      // So that the above can't pass with nothing run, or nothing ever changed under a run.
      expect(tally.started).toBeGreaterThan(SEEDS)
      expect(tally.changed).toBeGreaterThan(SEEDS / 10)
    },
    SEEDS * 5_000,
  )
})
