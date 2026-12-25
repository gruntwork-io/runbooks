import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import type { CredentialAction, CredentialStateTag } from "../credential/lifecycle.ts"
import { CredentialProviders } from "../credential/provider.ts"
import { AskedProvider, heldIn } from "../test-utils/askedProvider.ts"
import { settle } from "../test-utils/settle.ts"
import { cloudLogin, Lets, signInAfter, walk } from "../test-utils/signInWalk.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

interface Walk {
  readonly of: string
  readonly lets: Lets
  readonly states: number
  readonly reaches: ReadonlyArray<CredentialStateTag>
}

const ALWAYS: ReadonlyArray<CredentialStateTag> = [
  "Confirming",
  "Detecting",
  "Found",
  "Ready",
  "SignedOut",
  "SigningIn",
  "Unavailable",
]

const WALKS: ReadonlyArray<Walk> = [
  {
    of: "a block that starts over",
    lets: { inOrder: "all", startsOver: true, losesLogin: true, actions: 1 },
    states: 500,
    reaches: [...ALWAYS, "ChoosingTarget"],
  },
  {
    of: "a login that is lost, and looks for it answered late",
    lets: { inOrder: "all but looks", losesLogin: true },
    states: 2_000,
    reaches: [...ALWAYS, "ChoosingTarget"],
  },
  {
    of: "a run",
    lets: { inOrder: "all", runs: 1, actions: 1 },
    states: 450,
    reaches: [...ALWAYS, "ChoosingTarget"],
  },
  {
    of: "a provider that refuses more",
    lets: { inOrder: "all", refusesMore: true, actions: 1 },
    states: 350,
    reaches: [...ALWAYS, "ChoosingTarget", "Expired", "RequirementNotMet", "SigningInTo"],
  },
  {
    of: "an account chosen before the sign-in",
    lets: { inOrder: "all", choosesFirst: true },
    states: 150,
    reaches: [...ALWAYS, "Switching"],
  },
]

/** Each with a number of states it must pass. */
const LARGE: ReadonlyArray<readonly [Lets, number]> = [
  [{ inOrder: "all", startsOver: true, runs: 2 }, 12_000],
  [{ inOrder: "all", startsOver: true, losesLogin: true, runs: 2 }, 34_000],
  [{ losesLogin: true, runs: 1 }, 20_000],
  [{ inOrder: "all but looks", losesLogin: true, actions: 3 }, 14_500],
]

/** What `just sign-in-orders` asks for: `all` the large walks, or one way a failure printed. */
const BY_HAND = process.env["RUNBOOKS_SIGN_IN_ORDERS"]

const KNOWN = BY_HAND === undefined || BY_HAND === "all" || BY_HAND.startsWith("[")

const Way = Schema.fromJsonString(Schema.Tuple([Lets, Schema.Array(Schema.String)]))

const wayOf = (lets: Lets, path: ReadonlyArray<string>) => {
  const happened = path.map((event, at) => {
    const { shown } = signInAfter(lets, path.slice(0, at + 1))
    return `  ${`${at + 1}.`.padStart(3)} ${event.padEnd(28)} ${shown}`
  })
  return [...happened, `  just sign-in-orders '${Schema.encodeSync(Way)([lets, path])}'`].join("\n")
}

const expectClean = (lets: Lets, states: number) => {
  // A fault can make the states endless, and the walk is one synchronous call that no time limit stops.
  const walked = walk(lets, 3 * states)
  const broken = Array.from(walked.broken, ([rule, path]) => `${rule}\n${wayOf(lets, path)}`)
  expect(broken.join("\n\n")).toBe("")
  const stopped = `stopped at ${walked.states.size} states, with more to visit`
  expect(walked.ended ? "" : stopped).toBe("")
  expect(walked.states.size).toBeGreaterThan(states)
  return walked
}

describe("a sign-in in every order of what a person does and what the provider answers", () => {
  it.skipIf(BY_HAND !== undefined).each(WALKS)(
    "keeps its rules with $of",
    ({ lets, states, reaches }) => {
      const walked = expectClean(lets, states)
      expect([...walked.tags].sort()).toEqual([...reaches].sort())
    },
    60_000,
  )
})

describe("a sign-in in the orders that `just sign-in-orders` asks for", () => {
  it.skipIf(BY_HAND !== "all").each(LARGE)(
    "keeps its rules with %j",
    (lets, states) => {
      console.warn(`${expectClean(lets, states).states.size} states`)
    },
    1_800_000,
  )

  it.skipIf(KNOWN)("is given a word it knows", () => {
    expect.unreachable(
      `just sign-in-orders takes "all" or a way that a failure printed, not "${BY_HAND}"`,
    )
  })

  it.skipIf(!BY_HAND?.startsWith("["))("goes the one way it is given", () => {
    const [lets, path] = Schema.decodeSync(Way)(BY_HAND ?? "")
    console.warn(wayOf(lets, path))
    expect(signInAfter(lets, path).broken).toEqual([])
  })
})

/** A runbook that signs in and deploys, whose provider answers only what the test tells it to. */
const inEngine = <A>(
  use: (at: {
    readonly act: (action: CredentialAction) => Effect.Effect<() => string | undefined, unknown>
    readonly answer: (what: string, how?: string) => Effect.Effect<void>
    readonly answerAll: (how?: Readonly<Record<string, string>>) => Effect.Effect<void>
    readonly asked: () => ReadonlyArray<string>
    readonly losesLogin: Effect.Effect<void>
    readonly shown: Effect.Effect<string, unknown>
    /** The accounts of the logins `deploy` got, after it was asked to run. */
    readonly deploy: Effect.Effect<ReadonlyArray<string>, unknown>
  }) => Effect.Effect<A, unknown>,
) => {
  const provider = new AskedProvider({ movesAccount: true })
  const deployedTo: string[] = []
  const deploy = defineTask({
    name: "Deploy",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({}),
    run: (_props, { env }) => {
      deployedTo.push(heldIn(env["CLOUD_TOKEN"]).account)
      return Stream.empty
    },
    instruction: () => [],
  })
  const answer = (what: string, how = "ok") =>
    Effect.suspend(() => {
      const call = provider.asked.find((each) => each.what === what)
      if (call === undefined)
        return Effect.die(new Error(`asked ${provider.asked.map((each) => each.what).join()}`))
      call.answer(how)
      return settle
    })
  const answerAll = (how: Readonly<Record<string, string>> = {}): Effect.Effect<void> =>
    Effect.suspend(() => {
      const [next] = provider.asked
      return next === undefined
        ? Effect.void
        : Effect.andThen(answer(next.what, how[next.what]), answerAll(how))
    })
  return Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
    const opened = yield* person.OpenSession({ path: RUNBOOK })
    if (opened._tag !== "Opened") return yield* Effect.die(new Error(JSON.stringify(opened)))
    const { session, trust } = opened.session
    yield* person.TrustSession({ session, hash: trust.hash })
    yield* settle
    const cloud = { session, block: blockId("cloud") }
    return yield* use({
      act: (action) =>
        Effect.gen(function* () {
          let said: string | undefined
          yield* Effect.forkChild(
            Effect.tap(person.ActOnCredential({ ...cloud, action }), ({ _tag }) =>
              Effect.sync(() => {
                said = _tag
              }),
            ),
          )
          yield* settle
          return () => said
        }),
      answer,
      answerAll,
      asked: () => provider.asked.map(({ what }) => what),
      losesLogin: Effect.sync(() => {
        for (const at of provider.opened.values()) provider.loses(at)
      }),
      shown: Effect.map(person.GetBlock(cloud), (view) => {
        const { credential: state } = asCredential(view)
        const account =
          state !== undefined && "identity" in state ? state.identity.targets["account"]?.id : ""
        return `${state?._tag} ${account}`.trim()
      }),
      deploy: Effect.gen(function* () {
        yield* Effect.forkChild(person.RunBlock({ session, block: blockId("deploy") }))
        yield* settle
        yield* answerAll()
        return deployedTo
      }),
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(
      EngineHandlers.pipe(
        Layer.provideMerge(
          Engine.layer({
            registry: { ...TOY_REGISTRY, CloudLogin: cloudLogin(), Deploy: deploy },
            appVersion: "0.36.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
          }),
        ),
        Layer.provideMerge(testSettingsStore()),
        Layer.provideMerge(makeTestBoilerplate()),
        Layer.provideMerge(makeTestGitClient()),
        Layer.provide(Layer.succeed(CredentialProviders, { open: provider.open })),
        Layer.provide(testSessionStore({})),
        Layer.provideMerge(
          makeTestFileSystem({
            [RUNBOOK]: `<CloudLogin id="cloud" />\n\n<Deploy id="deploy" envFrom={["cloud"]} />`,
          }),
        ),
        Layer.provideMerge(TestClock.layer()),
      ),
    ),
    Effect.runPromise,
  )
}

const choose = (id: string) => ({ _tag: "ChooseTarget", level: "account", id }) as const
const LOOK = "detect held 111"

describe("another account chosen while the block looks for a login it lost", () => {
  it.each([
    ["no look under way", false],
    ["a look under way", true],
  ])("leaves no way back when the choice ran out of time, with %s", (_with, looks) =>
    inEngine(({ act, answer, answerAll, asked, deploy, losesLogin, shown }) =>
      Effect.gen(function* () {
        yield* answer("detect")
        yield* act({ _tag: "Confirm" })
        yield* answerAll()
        if (looks) yield* act({ _tag: "CheckAgain" })
        yield* act(choose("222"))
        if (looks) {
          yield* losesLogin
          yield* answer("env")
          expect(asked()).toContain(LOOK)
        }
        yield* answerAll({ "select 222": "timedOut" })
        const cancel = yield* act({ _tag: "Cancel" })
        yield* answerAll()
        const deployed = yield* deploy
        expect({ cancel: cancel(), shown: yield* shown, deployed }).toEqual({
          cancel: "NotAllowed",
          shown: "SignedOut",
          deployed: [],
        })
      }),
    ),
  )

  it("gives a step the login of the account chosen, though a look is answered late", () =>
    inEngine(({ act, answer, answerAll, asked, deploy, losesLogin, shown }) =>
      Effect.gen(function* () {
        yield* answer("detect")
        yield* act({ _tag: "Confirm" })
        yield* answerAll()
        yield* act({ _tag: "CheckAgain" })
        yield* act({ _tag: "CheckAgain" })
        yield* losesLogin
        yield* answer("env")
        yield* answer("env")
        yield* answer(LOOK)
        yield* answer("env")
        yield* act(choose("222"))
        while (asked().some((what) => what !== LOOK))
          yield* answer(asked().find((what) => what !== LOOK) ?? "")
        yield* answerAll()
        expect(yield* shown).toBe("Ready 222")
        expect(yield* deploy).toEqual(["222"])
      }),
    ))

  it("waits for each look under way, not for the first of them to end", () =>
    inEngine(({ act, answer, answerAll, asked, deploy, losesLogin, shown }) =>
      Effect.gen(function* () {
        yield* answer("detect")
        yield* act({ _tag: "Confirm" })
        yield* answerAll()
        yield* act({ _tag: "CheckAgain" })
        yield* act({ _tag: "CheckAgain" })
        yield* losesLogin
        yield* answer("env")
        yield* answer("env")
        yield* act(choose("222"))
        yield* answer("targets")
        yield* answer(LOOK)
        while (asked().some((what) => what !== LOOK))
          yield* answer(asked().find((what) => what !== LOOK) ?? "")
        yield* answerAll()
        expect(yield* shown).toBe("Ready 222")
        expect(yield* deploy).toEqual(["222"])
      }),
    ))

  it("shows the account whose login a step gets, though a look found another and the way back was refused", () =>
    inEngine(({ act, answer, answerAll, deploy, losesLogin, shown }) =>
      Effect.gen(function* () {
        yield* answer("detect")
        yield* act({ _tag: "Confirm" })
        yield* answerAll()
        yield* act({ _tag: "CheckAgain" })
        yield* losesLogin
        yield* answer("env")
        yield* act(choose("222"))
        yield* answer("targets")
        yield* answer(LOOK, "elsewhere")
        const cancel = yield* act({ _tag: "Cancel" })
        yield* answer("select 111", "accessDenied")
        yield* answerAll()
        const deployed = yield* deploy
        expect({ cancel: cancel(), shown: yield* shown, deployed }).toEqual({
          cancel: "NotAllowed",
          shown: "Ready 222",
          deployed: ["222"],
        })
      }),
    ))

  it("goes back on Cancel with the provider asked for no other account", () =>
    inEngine(({ act, answer, answerAll, asked, deploy, losesLogin, shown }) =>
      Effect.gen(function* () {
        yield* answer("detect")
        yield* act({ _tag: "Confirm" })
        yield* answerAll()
        yield* act(choose("222"))
        yield* answerAll()
        yield* act({ _tag: "CheckAgain" })
        yield* losesLogin
        yield* answer("env")
        yield* act(choose("111"))
        yield* answer("targets")
        expect(asked()).toEqual(["detect held 222"])
        const cancel = yield* act({ _tag: "Cancel" })
        expect({ cancel: cancel(), shown: yield* shown }).toEqual({
          cancel: "Accepted",
          shown: "Ready 222",
        })
        yield* answer("detect held 222")
        expect(asked()).not.toContain("select 111")
        yield* answerAll()
        expect(yield* deploy).toEqual(["222"])
      }),
    ))
})
