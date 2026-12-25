import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Arbitrary, Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import * as registry from "@runbooks/blocks"
import * as fakes from "@runbooks/blocks/fakes"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { RunbookReloads, serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { approvalOf, type EngineClient, type SessionId, statusOf } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { holds, oneOf } from "@runbooks/core/test-utils/holds"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { followingOf, formLocked } from "../following.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
quickTimers()

const RUNBOOK = "/rb/runbook.mdx"
const id = Schema.decodeSync(BlockId)
const GEN = id("gen")
const AZURE = id("azure")
const PAGES: { readonly signIn: string; readonly clone: { readonly plain: string } } = JSON.parse(
  readFileSync(`${import.meta.dir}/pages.json`, "utf8"),
)

const ACTIONS = [
  "wait",
  "press",
  "press",
  "press",
  "agent runs",
  "agent runs",
  "approve",
  "approve",
  "deny",
  "hold the check",
  "hold the check",
  "answer the check",
  "end well",
  "end badly",
  "cancel",
  "reset",
  "type",
  "save",
  "open again",
] as const
type Action = (typeof ACTIONS)[number]

const ENDS: ReadonlySet<Action> = new Set([
  "end well",
  "end badly",
  "cancel",
  "reset",
  "answer the check",
  "open again",
])

/** Rare in a random order, so about half of them start with it. */
const APPROVED_IN_A_CHECK: ReadonlyArray<Action> = ["agent runs", "hold the check", "approve"]

let gate: Deferred.Deferred<void> | undefined
const exits: Array<Deferred.Deferred<number>> = []
/** A clone runs git several times: once told to end, each of them does. */
let ending: number | undefined

const git = makeTestGitClient({
  environment: () => Effect.succeed({} as never),
  start: () =>
    Effect.sync(() => {
      const exit = Deferred.makeUnsafe<number>()
      if (ending === undefined) exits.push(exit)
      else Deferred.doneUnsafe(exit, Effect.succeed(ending))
      return {
        output: Stream.fromEffectDrain(Deferred.await(exit)),
        exitCode: Deferred.await(exit),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.asVoid(Deferred.succeed(exit, 143)),
      }
    }),
})

const providers = Layer.effect(
  CredentialProviders,
  Effect.map(CredentialProviders, (real) => ({
    open: (...args: Parameters<typeof real.open>) =>
      Effect.map(real.open(...args), (provider) => ({
        ...provider,
        reach: (_level: string, ids: ReadonlyArray<string>) =>
          Effect.as(
            Effect.suspend(() => (gate === undefined ? Effect.void : Deferred.await(gate))),
            ids.map((tenant) => ({ id: tenant, name: tenant, status: "reachable" as const })),
          ),
      })),
  })),
).pipe(Layer.provide(fakeCredentialProviders(fakes)))

const turn = Effect.callback<void>((resume) => {
  setImmediate(() => resume(Effect.void))
})

const signIn = (client: EngineClient, session: SessionId) =>
  Effect.gen(function* () {
    const at = { session, block: AZURE }
    yield* client.ActOnCredential({ ...at, action: { _tag: "Confirm" } })
    for (let round = 0; round < 60; round++) {
      yield* Effect.sleep(5)
      const view = yield* client.GetBlock(at)
      const state = view.class === "credential" ? view.credential : undefined
      if (state?._tag === "Ready") return
      if (state?._tag !== "ChoosingTarget") continue
      const { level, options } = state
      yield* client.ActOnCredential({
        ...at,
        action: { _tag: "ChooseTarget", level: level.name, id: options[0]!.id },
      })
    }
    throw new Error("the fake login was never ready")
  })

const play = (actions: ReadonlyArray<Action>, confirmAgentRuns: boolean) => {
  gate = undefined
  exits.length = 0
  ending = undefined
  const files = testFileSystem({ [RUNBOOK]: `${PAGES.signIn}\n\n${PAGES.clone.plain}` }, [
    "/rb",
    "/work",
    "/state",
  ])
  return Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    const agent = yield* makeInProcessClient("agent")
    const fs = yield* FileSystem
    const reloads = yield* RunbookReloads
    const opened = yield* client.OpenSession({ path: RUNBOOK })
    if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
    const { session, trust } = opened.session
    yield* client.TrustSession({ session, hash: trust.hash })
    yield* signIn(client, session)
    const open = Effect.gen(function* () {
      const document = yield* client.GetDocument({ session })
      const window = followingOf(client, session, {
        document,
        settings: { ...SETTINGS, confirmAgentRuns },
      })
      return { window, stop: window.start() }
    })
    let { window, stop } = yield* open
    yield* Effect.addFinalizer(() => Effect.sync(() => stop()))
    let presses: Array<Fiber.Fiber<unknown>> = []
    const isLocked = () => formLocked(window, { id: GEN })
    const did: Action[] = []
    const settle = Effect.gen(function* () {
      const seen: boolean[] = []
      for (let round = 0; round < 40; round++) {
        yield* turn
        seen.push(isLocked())
      }
      yield* Effect.sleep(4)
      for (let round = 0; round < 10; round++) yield* turn
      return seen
    })
    const pressing = <A>(sent: Effect.Effect<A>) =>
      Effect.map(Effect.forkChild(sent, { startImmediately: true }), (fiber) => {
        presses.push(fiber)
      })
    const live = () => window.live.get().blocks.get(GEN)
    const answerApproval = (approve: boolean) =>
      Effect.suspend(() => {
        const asked = approvalOf(live())
        if (asked === undefined) return Effect.void
        const sent = window.resolve(GEN, asked.approval, approve)
        return approve && asked.action === "run"
          ? pressing(sent)
          : Effect.asVoid(Effect.forkChild(sent))
      })
    const letCheck = Effect.suspend(() => {
      const held = gate
      gate = undefined
      return held === undefined ? Effect.void : Deferred.succeed(held, undefined)
    })
    const exit = (code: number) =>
      Effect.suspend(() => {
        ending = code
        return Effect.forEach(exits.splice(0), (each) => Deferred.succeed(each, code), {
          discard: true,
        })
      })
    const perform = (action: Action): Effect.Effect<unknown> => {
      switch (action) {
        case "wait":
          return Effect.void
        case "press":
          return pressing(window.act(GEN, { _tag: "RunBlock" }))
        case "agent runs":
          return Effect.forkChild(
            Effect.ignore(
              Effect.andThen(
                agent.ConfirmValues({ session, block: GEN }),
                agent.RunBlock({ session, block: GEN }),
              ),
            ),
          )
        case "approve":
          return answerApproval(true)
        case "deny":
          return answerApproval(false)
        case "hold the check":
          return Effect.sync(() => (gate ??= Deferred.makeUnsafe<void>()))
        case "answer the check":
          return letCheck
        case "end well":
          return exit(0)
        case "end badly":
          return exit(128)
        case "cancel":
          return Effect.forkChild(window.act(GEN, { _tag: "CancelBlock" }))
        case "reset":
          return Effect.forkChild(window.act(GEN, { _tag: "ResetBlock" }))
        case "type":
          return isLocked()
            ? Effect.void
            : Effect.forkChild(
                window.enter(GEN, { gitUrl: `https://example.com/a/${did.length}.git` }),
              )
        case "save":
          return Effect.gen(function* () {
            yield* Effect.orDie(
              fs.writeFile(
                RUNBOOK,
                `Saved ${did.length}.\n\n${PAGES.signIn}\n\n${PAGES.clone.plain}`,
              ),
            )
            yield* Effect.forkChild(Effect.ignore(reloads.reload(session, "read")))
          })
        case "open again":
          return Effect.gen(function* () {
            stop()
            presses = []
            ;({ window, stop } = yield* Effect.orDie(open))
          })
      }
    }
    const inTheEngine = Effect.gen(function* () {
      const view = yield* client.GetBlock({ session, block: GEN })
      const waits = view.class === "task" && view.checkingSignIns !== undefined
      return (
        statusOf(view)?._tag === "Running" ||
        presses.some((fiber) => fiber.pollUnsafe() === undefined) ||
        (waits && !confirmAgentRuns)
      )
    })
    yield* settle
    let lockedTimes = 0
    for (const action of actions) {
      const before = isLocked()
      did.push(action)
      yield* perform(action)
      const seen = yield* settle
      ending = undefined
      const expected = yield* inTheEngine
      const now = isLocked()
      if (now) lockedTimes++
      const after = `after ${did.join(", ")}`
      expect([after, now ? "locked" : "open"]).toEqual([after, expected ? "locked" : "open"])
      if (before && now && !ENDS.has(action))
        expect([after, seen.includes(false) ? "open for a moment" : "locked"]).toEqual([
          after,
          "locked",
        ])
    }
    yield* letCheck
    yield* settle
    yield* exit(0)
    yield* window.act(GEN, { _tag: "CancelBlock" })
    yield* settle
    expect({ locked: isLocked(), pressed: window.pressed.get().size }).toEqual({
      locked: false,
      pressed: 0,
    })
    return lockedTimes
  }).pipe(
    Effect.scoped,
    Effect.provide(
      serveEngine({
        registry,
        appVersion: "0.36.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
      }),
    ),
    Effect.provide(providers),
    Effect.provide(testSettingsStore({ autoAccept: false, agentAccess: true, confirmAgentRuns })),
    Effect.provide(makeTestBoilerplate({})),
    Effect.provide(
      Layer.mergeAll(git, makeTestGitHubClient(), makeTestGitLabClient(), makeTestSpawner()),
    ),
    Effect.provide(testSessionStore({})),
    Effect.provideService(FileSystem, files),
  )
}

const actions = (count: number) =>
  Arbitrary.array(oneOf(ACTIONS), { minLength: count, maxLength: count })

const orders = Arbitrary.map(
  Arbitrary.all([oneOf([[], APPROVED_IN_A_CHECK]), actions(30)]),
  ([first, rest]) => [...first, ...rest.slice(first.length)],
)

describe("a step's own form, over any order of what a person, an agent and a run do", () => {
  for (const confirmAgentRuns of [true, false])
    it(
      `is locked exactly while its run is asked for or runs, agent runs ${confirmAgentRuns ? "waiting for approval" : "starting at once"}`,
      () =>
        holds(
          orders,
          { runs: 6, size: 30, shrinkMillis: 20_000, least: { "locked a while": 5 } },
          (order) =>
            Effect.runPromise(play(order, confirmAgentRuns)).then((lockedTimes) =>
              lockedTimes > 3 ? "locked a while" : undefined,
            ),
        ),
      60_000,
    )
})
