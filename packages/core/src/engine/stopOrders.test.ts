import { describe, expect, it } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, CredentialError, defineTask } from "@runbooks/blocks-core/contract"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { type ApprovalId, Caller } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const STEPS = ["a", "b", "solo"] as const
type Step = (typeof STEPS)[number]
const SIGN_INS = ["cloud", "other"] as const
type SignIn = (typeof SIGN_INS)[number]
const OF_STEP: Record<Step, ReadonlyArray<SignIn>> = {
  a: ["cloud"],
  b: ["cloud", "other"],
  solo: ["other"],
}

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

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

interface Asked {
  readonly step: Step
  readonly by: "person" | "agent"
  readonly what: string
  dead: boolean
  used: boolean
  answered: boolean
  /** Unanswered when all that could go on had gone on. */
  waits: boolean
}

interface Script {
  readonly step: Step
  readonly ends: Deferred.Deferred<void>
}

const stoppingOrder = (seed: number, length = 40) => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const confirms = seed % 2 === 1
  const done: string[] = []
  const wrong: string[] = []
  const did = new Set<string>()
  const report = (what: string) => wrong.push(`seed ${seed} [${done.join(" ")}]: ${what}`)

  let slowChecks = false
  let closed = false
  const checks: Array<Deferred.Deferred<void>> = []
  const live: Script[] = []
  const asked: Asked[] = []
  let started = 0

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
        const how = random()
        if (slowChecks) {
          if (how < 0.1) return yield* Effect.never
          const gate = Deferred.makeUnsafe<void>()
          checks.push(gate)
          yield* Deferred.await(gate)
        }
        if (how > 0.92)
          return yield* new CredentialError({ kind: "providerFailed", message: "the check broke" })
        return ids.map((id) => ({
          id,
          status: how > 0.85 ? ("noAccess" as const) : ("reachable" as const),
        }))
      }),
  })

  const step = defineTask({
    name: "Step",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ named: Schema.String }),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({}),
    run: ({ named }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const of = named as Step
          started += 1
          const by = asked.find((each) => each.step === of && !each.dead && !each.used)
          if (by === undefined) report(`${of} started, and every ask for it was stopped or used`)
          else by.used = true
          if (closed) report(`${of} started in a closed session`)
          if (live.some((other) => other.step === of))
            report(`${of} started before its last script had ended`)
          if (live.length > 0 && (of === "solo" || live.some((other) => other.step === "solo")))
            report(`${of} started beside ${live.map((other) => other.step).join()}`)
          const script = { step: of, ends: Deferred.makeUnsafe<void>() }
          live.push(script)
          const over = Effect.sync(() => void live.splice(live.indexOf(script), 1))
          if (random() < 0.4) yield* over
          else
            yield* Deferred.await(script.ends).pipe(
              Effect.onInterrupt(() => Deferred.await(script.ends)),
              Effect.ensuring(over),
            )
          return Stream.empty
        }),
      ),
    instruction: () => [],
  })

  const layout = { note: false, words: 0, tenant: "t" }
  const page = () =>
    [
      ...(layout.note ? ["<Note>x</Note>"] : []),
      `Words ${layout.words}.`,
      ...SIGN_INS.map(
        (id) =>
          `<ReachLogin id="${id}" tenants={[{ role: "billing", id: "${layout.tenant}-${id}" }]} />`,
      ),
      ...STEPS.map(
        (id) =>
          `<Step id="${id}" named="${id}"${id === "solo" ? " exclusive" : ""} envFrom={[${OF_STEP[
            id
          ]
            .map((from) => `{ id: "${from}", tenants: ["billing"] }`)
            .join(", ")}]} />`,
      ),
    ].join("\n\n")

  const as = <A, B, R>(by: Asked["by"], command: Effect.Effect<A, B, R>) =>
    Effect.provideService(command, Caller, { origin: by })

  return Effect.gen(function* () {
    const engine = yield* Engine
    const files = yield* FileSystem
    const reloads = yield* RunbookReloads
    const opened = yield* engine.openSession({ path: RUNBOOK })
    if (opened._tag !== "Opened") return yield* Effect.die(new Error(JSON.stringify(opened)))
    const { session, trust } = opened.session
    yield* engine.trustSession({ session, hash: trust.hash })
    yield* settle
    const at = (block: string) => ({ session, block: blockId(block) })
    const act = (id: SignIn, action: "Confirm" | "SignOut" | "CheckAgain") =>
      Effect.gen(function* () {
        const acting = yield* Effect.forkChild(
          engine.actOnCredential({ ...at(id), action: { _tag: action } }),
        )
        yield* settle
        if (acting.pollUnsafe() === undefined)
          report(`${action} of ${id} waits for a script to end`)
      })
    const signIn = (id: SignIn) => act(id, "Confirm")
    for (const id of SIGN_INS) yield* signIn(id)
    yield* settle

    const requests: Array<{
      readonly what: string
      readonly fiber: Fiber.Fiber<unknown, unknown>
    }> = []
    const approvals: Array<{
      readonly id: ApprovalId
      readonly step: Step
      readonly kind: "run" | "stop"
    }> = []
    const answers = { started: 0 }
    const send = <A, B>(what: string, command: Effect.Effect<A, B, Caller>, by: Asked["by"]) =>
      Effect.map(Effect.forkChild(as(by, command)), (fiber) => {
        requests.push({ what, fiber })
      })

    const ask = (of: Step, by: Asked["by"]) => {
      const what = `${by}.run.${of}`
      const mine: Asked = {
        step: of,
        by,
        what,
        dead: by === "agent" && confirms,
        used: false,
        answered: false,
        waits: false,
      }
      const waiting = asked.filter(
        (each) => each.step === of && each.waits && !each.dead && !each.used && !each.answered,
      )
      asked.push(mine)
      const sent = send(
        what,
        Effect.tap(engine.runBlock(at(of)), (said) =>
          Effect.sync(() => {
            did.add(`run ${said._tag === "Refused" ? said.reason._tag : said._tag}`)
            mine.answered = true
            if (said._tag === "Started" && waiting.some((each) => each.used))
              report(`${what} started beside the run it was asked during`)
            if (said._tag === "Started" && mine.dead) report(`${what} started after its stop`)
            if (said._tag === "Started") answers.started += 1
            else if (!mine.used) mine.dead = true
            if (said._tag === "AwaitingApproval")
              approvals.push({ id: said.approval, step: of, kind: "run" })
          }),
        ),
        by,
      )
      // It has to arrive while the other still waits.
      return waiting.length === 0 ? sent : Effect.andThen(sent, settle)
    }

    const stop = (of: Step, by: Asked["by"], action: "cancelBlock" | "resetBlock") =>
      Effect.suspend(() => {
        const before = asked.filter((each) => each.step === of)
        return send(
          `${by}.${action}.${of}`,
          Effect.tap(engine[action](at(of)), (said) =>
            Effect.sync(() => {
              did.add(`stop ${typeof said === "string" ? said : said._tag}`)
              if (typeof said === "string") for (const each of before) each.dead = true
              else if (said._tag === "AwaitingApproval")
                approvals.push({ id: said.approval, step: of, kind: "stop" })
            }),
          ),
          by,
        )
      })

    const resolve = (approve: boolean) =>
      Effect.suspend(() => {
        if (approvals.length === 0) return Effect.void
        const {
          id,
          step: of,
          kind,
        } = approvals.splice(Math.floor(random() * approvals.length), 1)[0]!
        const what = `${approve ? "approve" : "deny"}.${kind}.${of}`
        done.push(what)
        const mine: Asked = {
          step: of,
          by: "agent",
          what,
          dead: !approve || kind === "stop",
          used: false,
          answered: false,
          waits: false,
        }
        asked.push(mine)
        return send(
          what,
          Effect.tap(
            Effect.result(engine.resolveApproval({ session, approval: id, approve })),
            (said) =>
              Effect.sync(() => {
                did.add(
                  `${what.replace(/\.\w+$/, "")} ${Result.isFailure(said) ? said.failure._tag : (said.success?.reason._tag ?? "done")}`,
                )
                mine.answered = true
                if (!mine.used) mine.dead = true
                else answers.started += 1
              }),
          ),
          "person",
        )
      })

    const save = Effect.gen(function* () {
      const change = pick(["note", "words", "tenant"] as const)
      if (change === "note") layout.note = !layout.note
      else if (change === "words") layout.words += 1
      else layout.tenant = layout.tenant === "t" ? "u" : "t"
      yield* files.writeFile(RUNBOOK, page())
      yield* send("reload", reloads.reload(session, "read", "watcher"), "person")
    })

    for (let count = 0; count < length && wrong.length === 0 && !closed; count++) {
      const of = pick(STEPS)
      const by = pick(["person", "person", "agent"] as const)
      const what = pick([
        "run",
        "run",
        "run",
        "cancel",
        "reset",
        "approve",
        "approve",
        "deny",
        "slow",
        "answer",
        "answer",
        "end",
        "end",
        "save",
        "time",
        "signOut",
        ...(random() < 0.1 ? ["close"] : []),
      ])
      if (!["approve", "deny"].includes(what)) done.push(`${what}:${by}.${of}`)
      if (what === "run") yield* ask(of, by)
      else if (what === "cancel") yield* stop(of, by, "cancelBlock")
      else if (what === "reset") yield* stop(of, by, "resetBlock")
      else if (what === "approve") yield* resolve(true)
      else if (what === "deny") yield* resolve(false)
      else if (what === "slow") slowChecks = random() < 0.7
      else if (what === "answer") {
        const gate = checks.splice(Math.floor(random() * checks.length), 1)[0]
        if (gate !== undefined) yield* Deferred.succeed(gate, undefined)
      } else if (what === "end") {
        const script = live[0]
        if (script !== undefined) yield* Deferred.succeed(script.ends, undefined)
      } else if (what === "save") yield* save
      else if (what === "time") yield* TestClock.adjust(pick([500, 5_000, 46_000]))
      else if (what === "signOut") {
        const id = pick(SIGN_INS)
        yield* act(id, "SignOut")
        yield* act(id, "CheckAgain")
        yield* signIn(id)
      } else if (what === "close") {
        closed = true
        const closing = Effect.tap(engine.closeSession({ session }), () =>
          Effect.sync(() => {
            if (live.length > 0)
              report(`the session closed before ${live.length} scripts had ended`)
          }),
        )
        requests.push({
          what,
          fiber: yield* Effect.forkChild(closing, { startImmediately: true }),
        })
        for (const each of asked) each.dead = true
      }
      did.add(`did ${what}`)
      for (let turn = 0; turn < Math.floor(random() * 3); turn++) {
        yield* settle
        for (const each of asked) each.waits = !each.answered
      }
    }

    slowChecks = false
    for (let round = 0; round < 12; round++) {
      for (const gate of checks.splice(0)) yield* Deferred.succeed(gate, undefined)
      for (const script of live.slice()) yield* Deferred.succeed(script.ends, undefined)
      yield* TestClock.adjust(46_000)
      yield* settle
    }
    for (const { what, fiber } of requests) {
      const exit = fiber.pollUnsafe()
      if (exit === undefined) report(`${what} was never answered`)
      else if (Exit.isFailure(exit) && Cause.hasDies(exit.cause))
        report(`${what} died: ${Cause.pretty(exit.cause)}`)
    }
    if (live.length > 0) report(`${live.length} scripts go on`)
    if (closed) return { wrong, did }
    if (answers.started !== started)
      report(`${answers.started} answers say that a run started, and ${started} did`)
    for (const id of STEPS) {
      const view = asTask(yield* engine.getBlock(at(id)))
      if (view.checkingSignIns !== undefined) report(`${id} is still being checked`)
      if (view.status._tag === "Running") report(`${id} says Running with no script`)
    }
    return { wrong, did }
  }).pipe(
    Effect.provide(
      Engine.layer({
        registry: { ...TOY_REGISTRY, ReachLogin: reachLogin, Step: step },
        appVersion: "0.36.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
      }),
    ),
    Effect.provide(testCredentialProviders({ cloud: provider }, [])),
    Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: confirms })),
    Effect.provide(testSessionStore({})),
    Effect.provide(makeTestGitClient()),
    Effect.provide(makeTestBoilerplate()),
    Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: page() }, ["/rb"]))),
    Effect.provideService(Caller, { origin: "person" }),
    Effect.provide(TestClock.layer()),
    Effect.scoped,
  )
}

const ORDERS = 60

describe("runs, stops and approvals of three steps that share sign-ins, in random order", () => {
  it(
    "start no script that was stopped, none twice, and leave nothing running",
    async () => {
      const wrong: string[] = []
      const did = new Set<string>()
      for (let seed = 0; seed < ORDERS; seed++) {
        const order = await Effect.runPromise(stoppingOrder(seed))
        wrong.push(...order.wrong.slice(0, 1))
        for (const each of order.did) did.add(each)
      }
      expect(wrong.slice(0, 3)).toEqual([])
    },
    ORDERS * 5_000,
  )
})
