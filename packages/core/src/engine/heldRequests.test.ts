import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Option, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { LIMITS } from "../limits.ts"
import { ask, openAndTrust, settle, withEngine } from "../test-utils/orderedRequests.ts"
import { form, yaml } from "../test-utils/probeBlocks.ts"
import type { ScriptedProvider } from "../test-utils/TestCredentialProviders.ts"
import { makeInProcessClient } from "./inProcess.ts"
import { NextFilesVersion, OutputPath } from "./protocol.ts"

const LOGIN = { _tag: "SignIn", method: "sso", fields: {} } as const

type Ground = Parameters<Parameters<typeof withEngine>[1]>[0]
type At = Effect.Success<ReturnType<typeof openAndTrust>>
type Served = Effect.Services<ReturnType<Parameters<typeof withEngine>[1]>>

const derived = (seed: string) =>
  [
    ["Seed", seed],
    ["Up", "{{ .Seed | upper }}"],
  ] as const

const own = (id: string, fields: Parameters<typeof yaml>[0]) =>
  [`<Own id="${id}">`, ...yaml(fields), "</Own>"].join("\n")

const PAGE = [
  form("config", derived("c0")),
  form("size", [["Seed", "s0"]]),
  own("a", derived("a0")),
  own("b", derived("b0")),
  '<Step id="say" />',
  own("reads", [["Size", "{{ .outputs.size.Seed }}"]]),
  '<CloudLogin id="c" detect={false} />',
  '<CloudLogin id="d" detect={false} />',
].join("\n\n")

const stoppedBy = (action: "cancel" | "reset") =>
  Exit.succeed({ _tag: "Refused" as const, reason: { _tag: "Stopped" as const, action } })

const onPage = <A, E>(use: (ground: Ground, at: At) => Effect.Effect<A, E, Served>) =>
  withEngine(PAGE, (ground) => Effect.flatMap(openAndTrust(ground.person), (at) => use(ground, at)))

/** Leaves a person's Submit of `config` unanswered until `c1` is released. */
const holdSubmit = Effect.fnUntraced(function* ({ agent, person, renders }: Ground, at: At) {
  yield* renders.hold("c1")
  yield* Effect.forkChild(agent.SetValues({ ...at("config"), values: { Seed: "c1" } }), {
    startImmediately: true,
  })
  yield* settle
  const submit = yield* ask("submit", person.RunBlock(at("config")))
  yield* settle
  return submit
})

/** A sign-in behind that Submit, which holds any run sent after it. */
const holdSignIn = Effect.fnUntraced(function* (ground: Ground, at: At) {
  yield* holdSubmit(ground, at)
  return yield* ask("sign-in", ground.person.ActOnCredential({ ...at("c"), action: LOGIN }))
})

const askedOn = Effect.fnUntraced(function* ({ person }: Ground, at: At, block: string) {
  const view = yield* person.GetBlock(at(block))
  if ("approval" in view && view.approval !== undefined) return view.approval.approval
  return yield* Effect.die(new Error(`${block} asks nothing`))
})

/** Leaves a person's run of `a` waiting in the engine for its own field to render. */
const waitingRunOfA = Effect.fnUntraced(function* ({ agent, person, renders }: Ground, at: At) {
  yield* renders.hold("a1")
  yield* Effect.forkChild(agent.SetValues({ ...at("a"), values: { Seed: "a1" } }), {
    startImmediately: true,
  })
  yield* settle
  yield* ask("first run", person.RunBlock(at("a")))
  yield* settle
})

type HeldRun = (
  ground: Ground,
  at: At,
) => Effect.Effect<Effect.Effect<unknown, unknown>, unknown, Served>

const HELD_RUNS: ReadonlyArray<readonly [string, HeldRun]> = [
  ["a Run", (ground: Ground, at: At) => Effect.succeed(ground.person.RunBlock(at("say")))],
  [
    "an approval of a run",
    Effect.fnUntraced(function* (ground: Ground, at: At) {
      yield* ground.agent.RunBlock(at("say"))
      const approval = yield* askedOn(ground, at, "say")
      return ground.person.ResolveApproval({ session: at("say").session, approval, approve: true })
    }),
  ],
  [
    "accepted changes",
    (ground: Ground, at: At) =>
      Effect.succeed(
        ground.person.AcceptNextFiles({
          ...at("say"),
          nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
          files: [Schema.decodeSync(OutputPath)("out.txt")],
        }),
      ),
  ],
]

const waitingForSize = (at: At) => ({
  _tag: "Blocked" as const,
  by: [
    { _tag: "WaitingFor" as const, block: at("size").block, capability: "values" as const },
  ] as const,
})

const refusedWith = <A>(reason: A) => Exit.succeed({ _tag: "Refused" as const, reason })

const STOPS = [
  ["Stop", "cancel", "cancelled"],
  ["Reset", "reset", "reset"],
] as const

const stopOf = (client: Ground["person"], at: At, block: string, action: "cancel" | "reset") =>
  action === "cancel" ? client.CancelBlock(at(block)) : client.ResetBlock(at(block))

describe("a Stop or a Reset of a step whose run is held", () => {
  for (const [button, action, answer] of STOPS)
    for (const [later, held] of HELD_RUNS)
      it(`goes at once, and ${later} never reaches the session: ${button}`, () =>
        onPage((ground, at) =>
          Effect.gen(function* () {
            const request = yield* held(ground, at)
            yield* holdSignIn(ground, at)
            const running = yield* ask("run", request)
            yield* settle
            const stopping = yield* ask("stop", stopOf(ground.person, at, "say", action))
            yield* settle
            expect(ground.took).toEqual(["submit", "stop"])
            expect(running.pollUnsafe()).toBeDefined()
            expect(yield* Fiber.join(running)).toEqual(stoppedBy(action))
            expect(yield* Fiber.join(stopping)).toEqual(Exit.succeed(answer))
            yield* ground.renders.release("c1")
            yield* settle
            expect(ground.took).toEqual(["submit", "stop", "sign-in"])
            expect(ground.ran).toEqual([])
          }),
        ))

  it("drops the held run for a Cancel that names a question of the step", () =>
    onPage((ground, at) =>
      Effect.gen(function* () {
        yield* holdSignIn(ground, at)
        const running = yield* ask("run", ground.person.RunBlock(at("a")))
        const stopping = yield* ask(
          "stop",
          ground.person.CancelBlock({ ...at("a"), subject: "asked" }),
        )
        yield* settle
        expect(yield* Fiber.join(running)).toEqual(stoppedBy("cancel"))
        expect(yield* Fiber.join(stopping)).toEqual(Exit.succeed("cancelled"))
      }),
    ))

  it("refuses a run behind the Submit it dropped, and does not start it", () =>
    onPage((ground, at) =>
      Effect.gen(function* () {
        const { person, took, ran } = ground
        yield* person.RunBlock(at("size"))
        yield* settle
        yield* holdSignIn(ground, at)
        const submitting = yield* ask("size", person.RunBlock(at("size")))
        const running = yield* ask("run", person.RunBlock(at("reads")))
        yield* ask("stop", person.ResetBlock(at("size")))
        yield* settle
        expect(took).toEqual(["submit", "stop"])
        expect(yield* Fiber.join(submitting)).toEqual(stoppedBy("reset"))
        yield* ground.renders.release("c1")
        yield* settle
        expect(took).toEqual(["submit", "stop", "sign-in", "run"])
        expect(yield* Fiber.join(running)).toEqual(refusedWith(waitingForSize(at)))
        expect(ran).toEqual([])
      }),
    ))

  it("says the form was refused when its Submit has a value the form rejects", () =>
    onPage((ground, at) =>
      Effect.gen(function* () {
        const { person, ran } = ground
        yield* holdSignIn(ground, at)
        const submitting = yield* ask(
          "size",
          person.RunBlock({ ...at("size"), values: { Nope: "x" } }),
        )
        const running = yield* ask("run", person.RunBlock(at("reads")))
        yield* ground.renders.release("c1")
        yield* settle
        expect(yield* Fiber.join(submitting)).toMatchObject(
          Exit.succeed({ reason: { _tag: "ValuesRejected" } }),
        )
        expect(yield* Fiber.join(running)).toEqual(
          refusedWith({ ...waitingForSize(at), refusedForms: [at("size").block] as const }),
        )
        expect(ran).toEqual([])
      }),
    ))

  it("sends the run or drops it, never both, however close the Stop is to the end of the wait", async () => {
    const outcomes = new Set<"sent" | "dropped">()
    for (let turns = 0; turns < 80; turns += 2)
      await onPage((ground, at) =>
        Effect.gen(function* () {
          yield* holdSignIn(ground, at)
          const running = yield* ask("run", ground.person.RunBlock(at("a")))
          yield* settle
          yield* ground.renders.release("c1")
          for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
          yield* ask("stop", ground.person.CancelBlock(at("a")))
          yield* settle
          const went = ground.took.indexOf("run")
          if (went === -1) {
            outcomes.add("dropped")
            expect(yield* Fiber.join(running)).toEqual(stoppedBy("cancel"))
            expect(ground.ran).toEqual([])
          } else {
            outcomes.add("sent")
            expect(went).toBeLessThan(ground.took.indexOf("stop"))
            expect(yield* Fiber.join(running)).not.toEqual(stoppedBy("cancel"))
          }
        }),
      )
    expect(outcomes).toEqual(new Set(["dropped", "sent"]))
  })
})

describe("an agent's request that a person answers while a run is held", () => {
  for (const [button, action] of STOPS)
    it(`goes at once and drops the step's held run, for an approved ${button}`, () =>
      onPage((ground, at) =>
        Effect.gen(function* () {
          const { person, took } = ground
          yield* waitingRunOfA(ground, at)
          yield* stopOf(ground.agent, at, "a", action)
          const approval = yield* askedOn(ground, at, "a")
          yield* holdSignIn(ground, at)
          const running = yield* ask("run", person.RunBlock(at("a")))
          yield* ask(
            "approve",
            person.ResolveApproval({ session: at("a").session, approval, approve: true }),
          )
          yield* settle
          expect(took).toEqual(["first run", "submit", "approve"])
          expect(yield* Fiber.join(running)).toEqual(stoppedBy(action))
          yield* ground.renders.release("c1")
          yield* settle
          expect(took).toEqual(["first run", "submit", "approve", "sign-in"])
        }),
      ))

  it("goes ahead of a Run sent after it, for an approved sign-out", () =>
    onPage((ground, at) =>
      Effect.gen(function* () {
        const { person, agent, took } = ground
        yield* person.ActOnCredential({ ...at("c"), action: LOGIN })
        yield* settle
        yield* agent.ActOnCredential({ ...at("c"), action: { _tag: "SignOut" } })
        const approval = yield* askedOn(ground, at, "c")
        yield* holdSubmit(ground, at)
        yield* ask(
          "approve",
          person.ResolveApproval({ session: at("c").session, approval, approve: true }),
        )
        yield* ask("run", person.RunBlock(at("a")))
        yield* settle
        expect(took).toEqual(["submit"])
        yield* ground.renders.release("c1")
        yield* settle
        expect(took).toEqual(["submit", "approve", "run"])
      }),
    ))

  it("sends a Deny at once behind a held sign-in's action, and drops no held run", () =>
    onPage((ground, at) =>
      Effect.gen(function* () {
        const { person, agent, took } = ground
        yield* person.RunBlock(at("a"))
        yield* settle
        yield* agent.ResetBlock(at("a"))
        const approval = yield* askedOn(ground, at, "a")
        yield* holdSignIn(ground, at)
        const running = yield* ask("run", person.RunBlock(at("a")))
        yield* ask(
          "deny",
          person.ResolveApproval({ session: at("a").session, approval, approve: false }),
        )
        yield* settle
        expect(took).toEqual(["submit", "deny"])
        expect(running.pollUnsafe()).toBeUndefined()
        yield* ground.renders.release("c1")
        yield* settle
        expect(took).toEqual(["submit", "deny", "sign-in", "run"])
        expect(yield* Fiber.join(running)).toMatchObject(Exit.succeed({ _tag: "Started" }))
      }),
    ))
})

describe("a held request that is interrupted", () => {
  it("holds nobody", () =>
    onPage((ground, at) =>
      Effect.gen(function* () {
        const { person, took } = ground
        const signingIn = yield* holdSignIn(ground, at)
        yield* ask("run", person.RunBlock(at("a")))
        yield* settle
        expect(took).toEqual(["submit"])
        yield* Fiber.interrupt(signingIn)
        yield* settle
        expect(took).toEqual(["submit", "run"])

        yield* ask("sign-in d", person.ActOnCredential({ ...at("d"), action: LOGIN }))
        const running = yield* ask("run b", person.RunBlock(at("b")))
        yield* settle
        yield* Fiber.interrupt(running)
        yield* ask("entry b", person.SetValues({ ...at("b"), values: { Seed: "b1" } }))
        yield* ground.renders.release("c1")
        yield* settle
        expect(took).toEqual(["submit", "run", "sign-in d", "entry b"])
      }),
    ))
})

describe("a run that brings values", () => {
  const withValues = (block: string) =>
    onPage(({ person, renders, took }, at) =>
      Effect.gen(function* () {
        yield* renders.hold("a1")
        yield* ask("entry", person.SetValues({ ...at("a"), values: { Seed: "a1" } }))
        yield* ask("run", person.RunBlock({ ...at(block), values: { Seed: "new" } }))
        yield* settle
        const before = [...took]
        yield* renders.release("a1")
        yield* settle
        return { before, after: [...took] }
      }),
    )

  it("waits for the entry before it in its own block to be answered", async () => {
    expect(await withValues("a")).toEqual({ before: ["entry"], after: ["entry", "run"] })
  })

  it("does not wait for another block's entry to be answered", async () => {
    expect((await withValues("b")).before).toEqual(["entry", "run"])
  })
})

describe("a request held when its session is closed", () => {
  it("answers UnknownSession and starts nothing", () =>
    onPage((ground, at) =>
      Effect.gen(function* () {
        const { person, calls, ran } = ground
        yield* holdSubmit(ground, at)
        const signingIn = yield* ask(
          "sign-in",
          Effect.flip(person.ActOnCredential({ ...at("c"), action: LOGIN })),
        )
        const running = yield* ask("run", Effect.flip(person.RunBlock(at("a"))))
        yield* settle
        yield* ask("close", person.CloseSession({ session: at("a").session }))
        yield* settle
        // The held Submit gives up on its render, which the close ended.
        yield* TestClock.adjust(LIMITS.maxRenderWaitMillis)
        const unknown = Exit.succeed({ _tag: "UnknownSession" })
        expect(yield* Fiber.join(signingIn)).toMatchObject(unknown)
        expect(yield* Fiber.join(running)).toMatchObject(unknown)
        expect(calls.filter(({ method }) => method === "signIn")).toEqual([])
        expect(ran).toEqual([])
      }),
    ))
})

const LOOK_PAGE = [
  form("config", [["account", "111"]]),
  '<CloudLogin id="cloud" account="{{ .outputs.config.account }}" role="Admin" />',
  own("a", [["Seed", "a0"]]),
].join("\n\n")

/** Its looks after the first `atOnce` find nothing, and only once `look` is completed. */
const slowToLook = (look: Deferred.Deferred<void>, atOnce: number) => {
  let looks = 0
  return (): ScriptedProvider => ({
    info: {
      methods: [{ name: "sso", label: "SSO", fields: [] }],
      levels: [],
      sources: [],
      requirements: [],
      names: ["CLOUD_TOKEN"],
    },
    detect: () =>
      Effect.suspend(() =>
        looks++ < atOnce
          ? Effect.succeed(Option.none())
          : Effect.as(Deferred.await(look), Option.none()),
      ),
    signIn: () =>
      Stream.make({
        _tag: "SignedIn" as const,
        identity: { principal: "me", kind: "user", method: "sso", targets: {} },
      }),
    env: Effect.succeed({ values: [], expiresAt: Option.none() }),
  })
}

/** A sign-in sent right behind a Submit that has the login look again. */
const behindSubmit = <A, E>(
  use: (
    ground: Ground & {
      readonly at: At
      readonly look: Deferred.Deferred<void>
      readonly page: Scope.Closeable
      readonly signingIn: Fiber.Fiber<Exit.Exit<unknown, unknown>>
    },
  ) => Effect.Effect<A, E>,
) => {
  const look = Deferred.makeUnsafe<void>()
  return withEngine(
    LOOK_PAGE,
    (ground) =>
      Effect.gen(function* () {
        const page = yield* Scope.make()
        const person = yield* makeInProcessClient("person").pipe(Scope.provide(page))
        const at = yield* openAndTrust(person)
        yield* person.RunBlock(at("config"))
        yield* settle
        yield* TestClock.adjust(250)
        yield* person.SetValues({ ...at("config"), values: { account: "222" } })
        const submit = yield* ask("submit", person.RunBlock(at("config")))
        const signingIn = yield* ask(
          "sign-in",
          person.ActOnCredential({ ...at("cloud"), action: LOGIN }),
        )
        yield* Fiber.join(submit)
        const result = yield* use({ ...ground, person, at, look, page, signingIn })
        yield* Scope.close(page, Exit.void)
        return result
      }),
    { script: slowToLook(look, 1) },
  )
}

const signInsOf = (calls: Ground["calls"]) =>
  calls.filter(({ method }) => method === "signIn").length

describe("a sign-in sent right behind a Submit that has its login look again", () => {
  it("is taken where the look ends within 250 ms", () =>
    behindSubmit(({ look, signingIn, calls }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(249)
        expect(signingIn.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(look, undefined)
        expect(yield* Fiber.join(signingIn)).toEqual(Exit.succeed({ _tag: "Accepted" }))
        expect(signInsOf(calls)).toBe(1)
      }),
    ))

  it("is refused as Detecting once 250 ms have passed", () =>
    behindSubmit(({ signingIn, calls }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(249)
        expect(signingIn.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(1)
        expect(yield* Fiber.join(signingIn)).toEqual(
          Exit.succeed({ _tag: "NotAllowed", state: "Detecting" }),
        )
        expect(signInsOf(calls)).toBe(0)
      }),
    ))

  it("starts no sign-in once its client has gone during the look", () =>
    behindSubmit(({ look, page, signingIn, took, calls }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(100)
        expect(signingIn.pollUnsafe()).toBeUndefined()
        yield* Scope.close(page, Exit.void)
        yield* Deferred.succeed(look, undefined)
        yield* settle
        expect(took).not.toContain("sign-in")
        expect(signInsOf(calls)).toBe(0)
      }),
    ))

  it("does not hold a Stop of another step", () =>
    behindSubmit(({ person, at, signingIn, took }) =>
      Effect.gen(function* () {
        yield* Fiber.join(yield* ask("stop", person.CancelBlock(at("a"))))
        expect(took).toEqual(["submit", "stop"])
        expect(signingIn.pollUnsafe()).toBeUndefined()
      }),
    ))
})

describe("a sign-in with no entry before it", () => {
  it("is refused at once while its login looks", () =>
    withEngine(
      '<CloudLogin id="cloud" />',
      ({ person }) =>
        Effect.gen(function* () {
          const at = yield* openAndTrust(person)
          expect(yield* person.ActOnCredential({ ...at("cloud"), action: LOGIN })).toEqual({
            _tag: "NotAllowed",
            state: "Detecting",
          })
        }),
      { script: slowToLook(Deferred.makeUnsafe<void>(), 0) },
    ))
})
