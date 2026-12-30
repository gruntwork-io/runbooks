import { describe, expect, it } from "bun:test"
import {
  type Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId, CredentialError, defineTask } from "@runbooks/blocks-core/contract"
import type { CredentialAction, CredentialStateTag } from "../credential/lifecycle.ts"
import {
  type CredentialEnv,
  CredentialProviders,
  type Identity,
  type ProviderConfig,
  type ProviderInfo,
} from "../credential/provider.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { STOP_GRACE_MS } from "../services/ProcessSpawner.ts"
import { settle } from "../test-utils/settle.ts"
import {
  blockOfStateDir,
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { makeHold, memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testPlaintext } from "../test-utils/TestSessionCipher.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential } from "../test-utils/views.ts"
import { PROVIDER_CALL_TIMEOUT_MILLIS } from "./credentials.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"
import type { ActResult } from "./protocol.ts"

/** What the scripts of the `command="slow"` steps have been through. */
const scriptLog: Array<"signalled" | "stopped"> = []

const registry = {
  ...TOY_REGISTRY,
  Run: defineTask({
    ...TOY_REGISTRY.Run,
    run: (p) =>
      p.command !== "slow"
        ? Stream.empty
        : Stream.ensuring(
            Stream.never,
            Effect.gen(function* () {
              scriptLog.push("signalled")
              yield* Effect.sleep(STOP_GRACE_MS)
              scriptLog.push("stopped")
            }),
          ),
  }),
  CloudLogin: {
    ...TOY_REGISTRY.CloudLogin,
    request: (props: Parameters<typeof TOY_REGISTRY.CloudLogin.request>[0]) => ({
      ...TOY_REGISTRY.CloudLogin.request(props),
      levels: { account: { look: { label: "Account" } } },
    }),
  },
}

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const CLOUD = blockId("cloud")
const TOKEN = "tok-SECRET"
const EXPIRES_AT = 3_600_000

const NOTE = "<Note>x</Note>"
const LOGIN = `<CloudLogin id="cloud" />`
const CHANGED = `<CloudLogin id="cloud" region="eu" detect={false} />`
const UNDETECTED = `<CloudLogin id="cloud" detect={false} />`
const DEPLOY = `<Run id="deploy" command="deploy" envFrom={["cloud"]} />`
const SLOW = `<Run id="slow" command="slow" />`
const pageOf = (...parts: ReadonlyArray<string>) => `${parts.join("\n\n")}\n`

type Gated = "signOut" | "signIn" | "signInTo" | "targets" | "env"

interface Script {
  readonly levels?: "after" | "before" | "reach"
  readonly expires?: boolean
}

const world = ({ levels = "after", expires = false }: Script = {}) => {
  const gates = new Map<Gated, Deferred.Deferred<void>>()
  const trouble: {
    signIn?: CredentialError
    env?: CredentialError
    signOut?: CredentialError
    needsSignIn?: boolean
    signOutDies?: boolean
  } = {}
  const gated = (method: Gated) =>
    Effect.suspend(() => {
      const gate = gates.get(method)
      return gate === undefined ? Effect.void : Deferred.await(gate)
    })
  const failing = (method: "signIn" | "env" | "signOut") =>
    Effect.suspend(() => {
      const error = trouble[method]
      return error === undefined ? Effect.void : Effect.fail(error)
    })
  const identityAt = (targets: Readonly<Record<string, string | undefined>>): Identity => ({
    principal: "ada",
    kind: "user",
    method: "sso",
    targets: Object.fromEntries(
      Object.entries(targets).flatMap(([level, id]) =>
        id === undefined ? [] : [[level, { id, name: id }]],
      ),
    ),
    ...(expires ? { expiresAt: DateTime.makeUnsafe(EXPIRES_AT) } : {}),
  })
  const env: CredentialEnv = {
    values: [
      {
        name: "account",
        value: Redacted.make("111"),
        sensitive: false,
        to: ["output"],
        file: false,
      },
      {
        name: "CLOUD_TOKEN",
        value: Redacted.make(TOKEN),
        sensitive: true,
        to: ["env"],
        file: false,
      },
    ],
    expiresAt: expires ? Option.some(DateTime.makeUnsafe(EXPIRES_AT)) : Option.none(),
  }
  const info: ProviderInfo = {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [
      {
        name: "account",
        label: "Account",
        chosen: levels === "before" ? "beforeSignIn" : "afterSignIn",
        ...(levels === "reach" ? { reach: true } : {}),
      },
      ...(levels === "before"
        ? []
        : [{ name: "role", label: "Role", chosen: "afterSignIn" as const }]),
    ],
    sources: ["env"],
    requirements: [],
    names: ["CLOUD_TOKEN", "account"],
  }
  let account: string | undefined
  const script = (config: ProviderConfig): ScriptedProvider => {
    expect(blockOfStateDir(config.stateDir)).toBe("cloud")
    return {
      info,
      // A saved login is taken, and the machine has none.
      detect: (sources) =>
        Effect.succeed(
          sources.some((source) => source.kind === "values")
            ? Option.some({
                identity: identityAt({ account: "111", role: "Admin" }),
                source: "env",
              })
            : Option.none(),
        ),
      signIn: (_method, _fields, { pins }) =>
        Stream.fromEffect(
          Effect.andThen(
            Effect.andThen(gated("signIn"), failing("signIn")),
            Effect.sync(() => {
              account = pins["account"]
              return { _tag: "SignedIn" as const, identity: identityAt({ account }) }
            }),
          ),
        ),
      targets: (level) =>
        Effect.as(
          gated("targets"),
          (level === "account" ? ["111", "222"] : ["Admin", "ReadOnly"]).map((id) => ({
            id,
            name: id,
          })),
        ),
      select: ({ account: to, role }) =>
        Effect.suspend(() =>
          trouble.needsSignIn === true
            ? Effect.fail(
                new CredentialError({
                  kind: "interactionRequired",
                  message: "sign in to it",
                  interaction: { level: "account", id: "222" },
                }),
              )
            : Effect.succeed(
                identityAt({ account: (account = to ?? account), role: role ?? undefined }),
              ),
        ),
      signInTo: () => Stream.fromEffect(Effect.andThen(gated("signInTo"), Effect.never)),
      env: Effect.andThen(Effect.andThen(gated("env"), failing("env")), Effect.succeed(env)),
      signOut: Effect.andThen(
        gated("signOut"),
        Effect.suspend(() =>
          trouble.signOutDies === true ? Effect.die(new Error("broken")) : failing("signOut"),
        ),
      ),
    }
  }
  return {
    script,
    trouble,
    /** Lets a test that failed midway end. */
    release: Effect.suspend(() =>
      Effect.forEach(gates.values(), (gate) => Deferred.succeed(gate, undefined), {
        discard: true,
      }),
    ),
    hold: (method: Gated) =>
      Effect.sync(() => {
        gates.set(method, Deferred.makeUnsafe<void>())
      }),
    open: (method: Gated) =>
      Effect.suspend(() => {
        const gate = gates.get(method)!
        gates.delete(method)
        return Effect.andThen(Deferred.succeed(gate, undefined), settle)
      }),
  }
}

type World = ReturnType<typeof world>

const layersOf = (
  page: string,
  cloud: World,
  calls: ProviderCall[],
  closed: { count: number },
  database: ReturnType<typeof memorySessionDatabase>,
) =>
  EngineHandlers.pipe(
    Layer.provideMerge(
      Engine.layer({
        registry,
        appVersion: "0.36.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
      }),
    ),
    Layer.provideMerge(testSettingsStore({ agentAccess: true })),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provide(
      Layer.effect(
        CredentialProviders,
        Effect.map(CredentialProviders, (providers) => ({
          open: (name: string, config: ProviderConfig) =>
            Effect.tap(providers.open(name, config), () =>
              Effect.addFinalizer(() => Effect.sync(() => closed.count++)),
            ),
        })),
      ).pipe(Layer.provide(testCredentialProviders({ cloud: cloud.script }, calls))),
    ),
    Layer.provide(testSessionStore({ database })),
    Layer.provideMerge(makeTestFileSystem({ [RUNBOOK]: page })),
    Layer.provideMerge(TestClock.layer()),
  )

const rig = (calls: ProviderCall[], closed: { count: number }, database: Database) =>
  Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
    const agent = yield* makeInProcessClient("agent")
    const files = yield* FileSystem
    const reloads = yield* RunbookReloads
    const open = Effect.gen(function* () {
      const opened = yield* person.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") return yield* Effect.die(new Error(JSON.stringify(opened)))
      const { session, trust } = opened.session
      yield* person.TrustSession({ session, hash: trust.hash })
      yield* settle
      return session
    })
    const session = yield* open
    const target = { session, block: CLOUD }
    const send = (action: CredentialAction) => person.ActOnCredential({ ...target, action })
    const act = (action: CredentialAction) => Effect.tap(send(action), () => settle)
    /** Forks a command and lets it get as far as it can. */
    const under = <A, E>(command: Effect.Effect<A, E>) =>
      Effect.tap(Effect.forkChild(command), () => settle)
    const view = Effect.map(person.GetBlock(target), asCredential)
    const state = Effect.map(view, ({ credential }) => credential?._tag)
    const signIn = Effect.gen(function* () {
      yield* act({ _tag: "SignIn", method: "sso", fields: {} })
      if ((yield* state) === "ChoosingTarget")
        yield* act({ _tag: "ChooseTarget", level: "account", id: "111" })
      if ((yield* state) === "ChoosingTarget")
        yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
    })
    const ready = Effect.gen(function* () {
      yield* signIn
      expect(yield* state).toBe("Ready")
    })
    const made = (method: ProviderCall["method"]) =>
      calls.filter((call) => call.method === method).length
    return {
      person,
      agent,
      session,
      target,
      open,
      send,
      act,
      under,
      view,
      state,
      signIn,
      ready,
      made,
      calls,
      closed,
      database,
      save: (page: string) =>
        Effect.gen(function* () {
          yield* files.writeFile(RUNBOOK, page)
          yield* reloads.reload(session, "read", "watcher")
          yield* settle
        }),
    }
  })

type Database = ReturnType<typeof memorySessionDatabase>
type Rig = Effect.Success<ReturnType<typeof rig>>

const withRig = <A, E>(
  cloud: World,
  use: (rb: Rig) => Effect.Effect<A, E>,
  page = pageOf(LOGIN),
): Promise<A> => {
  const calls: ProviderCall[] = []
  const closed = { count: 0 }
  const database = memorySessionDatabase()
  return Effect.runPromise(
    Effect.flatMap(rig(calls, closed, database), (rb) =>
      Effect.ensuring(use(rb), cloud.release),
    ).pipe(Effect.scoped, Effect.provide(layersOf(page, cloud, calls, closed, database))),
  )
}

type Refused = Extract<ActResult, { readonly _tag: "NotAllowed" }>

const ACCEPTED: ActResult = { _tag: "Accepted" }
const notAllowed = (state: Refused["state"]): ActResult => ({ _tag: "NotAllowed", state })
const heldBack = (state: Refused["state"]): ActResult => ({
  _tag: "NotAllowed",
  state,
  signingOut: true,
})

const SIGN_IN = { _tag: "SignIn", method: "sso", fields: {} } as const
const CHECK = { _tag: "CheckAgain" } as const
const SIGN_OUT = { _tag: "SignOut" } as const
const CANCEL = { _tag: "Cancel" } as const
const CHOOSE = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const

interface Start {
  readonly script: Script
  readonly reach: (rb: Rig, cloud: World) => Effect.Effect<unknown, unknown>
  readonly by: typeof SIGN_OUT | typeof CANCEL
  readonly takes: ReadonlyArray<CredentialAction>
}

const signInAtAccount = (rb: Rig) => rb.act({ ...SIGN_IN, targets: { account: "111" } })

const STARTS: { readonly [State in CredentialStateTag]?: Start } = {
  Ready: {
    script: { levels: "before" },
    reach: signInAtAccount,
    by: SIGN_OUT,
    takes: [
      CHOOSE,
      { _tag: "ChangeTarget", level: "role" },
      { _tag: "Switch", level: "account" },
      CHECK,
      { _tag: "SignInTo", role: "billing" },
      SIGN_OUT,
    ],
  },
  Expired: {
    script: { expires: true },
    reach: (rb) => Effect.andThen(rb.ready, Effect.andThen(TestClock.adjust(EXPIRES_AT), settle)),
    by: SIGN_OUT,
    takes: [SIGN_IN, CHECK, SIGN_OUT],
  },
  RequirementNotMet: {
    script: {},
    reach: (rb, cloud) =>
      Effect.suspend(() => {
        cloud.trouble.signIn = new CredentialError({
          kind: "requirementNotMet",
          message: "not this account",
        })
        return rb.act(SIGN_IN)
      }),
    by: SIGN_OUT,
    takes: [SIGN_IN, CHECK, SIGN_OUT],
  },
  ChoosingTarget: {
    script: { levels: "reach" },
    reach: (rb) => rb.act(SIGN_IN),
    by: CANCEL,
    takes: [
      { _tag: "ChooseTarget", level: "account", id: "111" },
      { _tag: "SignInTo", level: "account", id: "222" },
      CANCEL,
    ],
  },
  SigningIn: {
    script: {},
    reach: (rb, cloud) => Effect.andThen(cloud.hold("signIn"), rb.act(SIGN_IN)),
    by: CANCEL,
    takes: [CANCEL],
  },
  SigningInTo: {
    script: { levels: "reach" },
    reach: (rb, cloud) =>
      Effect.gen(function* () {
        cloud.trouble.needsSignIn = true
        yield* rb.act(SIGN_IN)
        yield* rb.act({ _tag: "ChooseTarget", level: "account", id: "222" })
        yield* rb.act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
        yield* cloud.hold("signInTo")
        yield* rb.act({ _tag: "SignInTo", level: "account", id: "222" })
      }),
    by: CANCEL,
    takes: [CANCEL],
  },
}

describe("an action during a slow sign-out", () => {
  for (const [from, start] of Object.entries(STARTS))
    for (const action of start.takes)
      it(`${action._tag}, while the block signs out from ${from}`, () => {
        const cloud = world(start.script)
        return withRig(cloud, (rb) =>
          Effect.gen(function* () {
            yield* start.reach(rb, cloud)
            expect(yield* rb.state).toBe(from as CredentialStateTag)
            yield* cloud.hold("signOut")
            const signingOut = yield* rb.under(rb.send(start.by))
            expect(rb.made("signOut")).toBe(1)
            const before = rb.calls.length
            const acting = yield* rb.under(rb.send(action))
            const waits = action._tag === "SignOut" || action._tag === "Cancel"
            expect(acting.pollUnsafe() === undefined).toBe(waits)
            expect(rb.calls.length).toBe(before)
            yield* cloud.open("signOut")
            expect(yield* Fiber.join(acting)).toEqual(
              waits ? ACCEPTED : heldBack(from as CredentialStateTag),
            )
            expect(yield* Fiber.join(signingOut)).toEqual(ACCEPTED)
            yield* TestClock.adjust(EXPIRES_AT)
            yield* settle
            expect(yield* rb.view).toMatchObject({
              credential: { _tag: "SignedOut" },
              outputs: {},
            })
            expect(rb.calls.length).toBe(before)
          }),
        )
      })
})

interface Waiting {
  readonly script: Script
  readonly method: Gated
  readonly action: CredentialAction
  readonly answer: ActResult
  readonly lost?: boolean
}

const WAITING: { readonly [what: string]: Waiting } = {
  "a choice of target": {
    script: {},
    method: "targets",
    action: CHOOSE,
    answer: heldBack("Ready"),
  },
  "a change of level": {
    script: {},
    method: "targets",
    action: { _tag: "ChangeTarget", level: "role" },
    answer: heldBack("Ready"),
  },
  "a Switch": {
    script: { levels: "before" },
    method: "targets",
    action: { _tag: "Switch", level: "account" },
    answer: heldBack("Ready"),
  },
  "a Check again": { script: {}, method: "env", action: CHECK, answer: ACCEPTED },
  "a Check again that finds the login gone": {
    script: {},
    method: "env",
    action: CHECK,
    answer: ACCEPTED,
    lost: true,
  },
}

describe("an action that waits for the provider when the sign-out starts", () => {
  for (const [what, waiting] of Object.entries(WAITING))
    it(`does nothing more: ${what}`, () => {
      const cloud = world(waiting.script)
      return withRig(cloud, (rb) =>
        Effect.gen(function* () {
          yield* waiting.script.levels === "before" ? signInAtAccount(rb) : rb.ready
          yield* cloud.hold(waiting.method)
          const acting = yield* rb.under(rb.send(waiting.action))
          yield* cloud.hold("signOut")
          const signingOut = yield* rb.under(rb.send(SIGN_OUT))
          const before = rb.calls.length
          if (waiting.lost === true)
            cloud.trouble.env = new CredentialError({ kind: "notSignedIn", message: "gone" })
          yield* cloud.open(waiting.method)
          expect(yield* Fiber.join(acting)).toEqual(waiting.answer)
          yield* cloud.open("signOut")
          expect(yield* Fiber.join(signingOut)).toEqual(ACCEPTED)
          expect(yield* rb.state).toBe("SignedOut")
          expect(rb.calls.length).toBe(before)
        }),
      )
    })
})

const RESTARTS: ReadonlyArray<
  readonly [what: string, saves: ReadonlyArray<string>, there: boolean]
> = [
  ["the sign-in's own prop is saved", [pageOf(CHANGED)], true],
  ["the block is taken away", [pageOf(NOTE)], false],
  ["the block is taken away and brought back", [pageOf(NOTE), pageOf(UNDETECTED)], true],
]

describe("a save during a slow sign-out", () => {
  for (const [what, saves, there] of RESTARTS)
    it(`ends signed out when ${what}`, () => {
      const cloud = world()
      return withRig(cloud, (rb) =>
        Effect.gen(function* () {
          yield* rb.ready
          yield* cloud.hold("signOut")
          const signingOut = yield* rb.under(rb.send(SIGN_OUT))
          const opened = rb.made("open")
          for (const page of saves) yield* rb.save(page)
          if (there)
            expect(yield* rb.view).toMatchObject({
              credential: { _tag: "Detecting" },
              signingOut: true,
            })
          expect([rb.made("open"), rb.closed.count]).toEqual([opened, 0])
          yield* cloud.open("signOut")
          expect(yield* Fiber.join(signingOut)).toEqual(ACCEPTED)
          expect(rb.closed.count).toBe(1)
          expect(rb.made("open")).toBe(opened + (there ? 1 : 0))
          if (there) expect(yield* rb.state).toBe("SignedOut")
        }),
      )
    })

  it("answers that it failed, for a block that started over", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        cloud.trouble.signOut = new CredentialError({ kind: "providerFailed", message: "no" })
        yield* cloud.hold("signOut")
        const signingOut = yield* rb.under(rb.send(SIGN_OUT))
        yield* rb.save(pageOf(CHANGED))
        yield* cloud.open("signOut")
        expect(yield* Fiber.join(signingOut)).toEqual(notAllowed("Detecting"))
        expect(yield* rb.state).toBe("SignedOut")
      }),
    )
  })

  it("signs out a block that the save only moves", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        yield* cloud.hold("signOut")
        const signingOut = yield* rb.under(rb.send(SIGN_OUT))
        yield* rb.save(pageOf(NOTE, LOGIN))
        yield* cloud.open("signOut")
        expect(yield* Fiber.join(signingOut)).toEqual(ACCEPTED)
        expect(yield* rb.state).toBe("SignedOut")
      }),
    )
  })
})

describe("a sign-out the provider doesn't finish", () => {
  const signsInAgain = (rb: Rig, cloud: World) =>
    Effect.gen(function* () {
      delete cloud.trouble.signOut
      yield* rb.ready
    })

  it("signs the block out with the failure, and a sign-in works", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        cloud.trouble.signOut = new CredentialError({ kind: "providerFailed", message: "no" })
        expect(yield* rb.act(SIGN_OUT)).toEqual(ACCEPTED)
        expect(yield* rb.view).toMatchObject({
          credential: { _tag: "SignedOut", lastError: { kind: "providerFailed" } },
        })
        yield* signsInAgain(rb, cloud)
      }),
    )
  })

  const timedOut = { credential: { _tag: "SignedOut", lastError: { kind: "timedOut" } } }

  it("gives up on it at the time limit, and a sign-in works", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        yield* cloud.hold("signOut")
        const signingOut = yield* rb.under(rb.send(SIGN_OUT))
        yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS)
        yield* settle
        expect(yield* Fiber.join(signingOut)).toEqual(ACCEPTED)
        expect(yield* rb.view).toMatchObject(timedOut)
        yield* cloud.open("signOut")
        yield* signsInAgain(rb, cloud)
      }),
    )
  })

  it("gives up at the time limit on an agent's sign-out that a person approved", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        yield* cloud.hold("signOut")
        const asked = yield* rb.agent.ActOnCredential({ ...rb.target, action: SIGN_OUT })
        if (asked._tag !== "AwaitingApproval")
          return yield* Effect.die(new Error(JSON.stringify(asked)))
        const approving = yield* rb.under(
          rb.person.ResolveApproval({
            session: rb.session,
            approval: asked.approval,
            approve: true,
          }),
        )
        expect(rb.made("signOut")).toBe(1)
        yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS)
        yield* settle
        yield* Fiber.join(approving)
        expect(yield* rb.view).toMatchObject(timedOut)
      }),
    )
  })

  it("ends signed out, with the session free, when the request is given up", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        yield* cloud.hold("signOut")
        const signingOut = yield* rb.under(rb.send(SIGN_OUT))
        const givingUp = yield* rb.under(Fiber.interrupt(signingOut))
        expect(yield* rb.act(CHECK)).toEqual(heldBack("Ready"))
        yield* cloud.open("signOut")
        yield* Fiber.join(givingUp)
        expect(yield* rb.state).toBe("SignedOut")
        yield* rb.ready
      }),
    )
  })
})

describe("a request given up during a sign-out", () => {
  for (const from of ["ChoosingTarget", "SigningInTo"] as const)
    it(`still signs out, for a Cancel from ${from}`, () => {
      const start = STARTS[from]!
      const cloud = world(start.script)
      return withRig(cloud, (rb) =>
        Effect.gen(function* () {
          yield* start.reach(rb, cloud)
          yield* cloud.hold("signOut")
          const cancelling = yield* rb.under(rb.send(CANCEL))
          expect(rb.made("signOut")).toBe(1)
          yield* rb.under(Fiber.interrupt(cancelling))
          yield* cloud.open("signOut")
          expect(yield* rb.view).toMatchObject({
            credential: { _tag: "SignedOut", lastError: { kind: "cancelled" } },
          })
        }),
      )
    })

  it("leaves the session's lock letting one command through at a time", () => {
    const cloud = world()
    return withRig(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          yield* rb.ready
          yield* cloud.hold("signOut")
          const signingOut = yield* rb.under(rb.send(SIGN_OUT))
          yield* rb.under(Fiber.interrupt(signingOut))
          yield* cloud.open("signOut")
          yield* rb.ready

          // The first command keeps the lock while the login it drops is deleted.
          const deleting = makeHold()
          const letGo = Effect.suspend(() => {
            rb.database.holding.delete("deleteEvent")
            return Deferred.succeed(deleting.release, undefined)
          })
          yield* Effect.gen(function* () {
            rb.database.holding.set("deleteEvent", deleting)
            const first = yield* rb.under(rb.send(SIGN_OUT))
            yield* Deferred.await(deleting.reached)
            const step = { session: rb.session, block: blockId("deploy") }
            const before = yield* rb.person.GetBlock(step)
            const second = yield* rb.under(rb.person.RunBlock(step))
            expect(yield* rb.person.GetBlock(step)).toEqual(before)
            yield* letGo
            yield* Fiber.join(first)
            yield* Fiber.join(second)
            yield* settle
            expect(yield* rb.person.GetBlock(step)).not.toEqual(before)
          }).pipe(Effect.ensuring(letGo))
        }),
      pageOf(LOGIN, `<Run id="deploy" command="deploy" />`),
    )
  })
})

/** The app, in a fiber that holds its layers: interrupting `app` is a quit. */
const runningApp = (cloud: World, page: string) =>
  Effect.gen(function* () {
    const calls: ProviderCall[] = []
    const closed = { count: 0 }
    const database = memorySessionDatabase()
    const up = yield* Deferred.make<{ rb: Rig; services: Context.Context<never> }>()
    const app = yield* Effect.forkChild(
      rig(calls, closed, database).pipe(
        Effect.flatMap((rb) =>
          Effect.flatMap(Effect.context<never>(), (services) =>
            Deferred.succeed(up, { rb, services }),
          ),
        ),
        Effect.andThen(Effect.never),
        Effect.scoped,
        Effect.provide(layersOf(page, cloud, calls, closed, database)),
      ),
    )
    return { app, ...(yield* Deferred.await(up)) }
  })

/** An agent's action, and the person's approval of it, to send. */
const askedByAgent = (rb: Rig, action: CredentialAction) =>
  Effect.gen(function* () {
    const asked = yield* rb.agent.ActOnCredential({ ...rb.target, action })
    if (asked._tag !== "AwaitingApproval")
      return yield* Effect.die(new Error(JSON.stringify(asked)))
    return rb.person.ResolveApproval({
      session: rb.session,
      approval: asked.approval,
      approve: true,
    })
  })

const SIGN_OUTS: ReadonlyArray<
  readonly [whose: string, send: (rb: Rig) => Effect.Effect<unknown, unknown>]
> = [
  ["a person's sign-out", (rb) => rb.send(SIGN_OUT)],
  [
    "an agent's sign-out that a person approved",
    (rb) => Effect.flatten(askedByAgent(rb, SIGN_OUT)),
  ],
  [
    "an agent's sign-out that a person approved during their own",
    (rb) =>
      Effect.gen(function* () {
        const approve = yield* askedByAgent(rb, SIGN_OUT)
        yield* rb.under(rb.send(SIGN_OUT))
        return yield* approve
      }),
  ],
]

describe("an agent's action whose approval is given up while the provider answers", () => {
  const done: ReadonlyArray<readonly [CredentialAction, Script, unknown]> = [
    [{ _tag: "Switch", level: "account" }, { levels: "before" }, { _tag: "Switching" }],
    [
      { _tag: "ChangeTarget", level: "role" },
      {},
      { _tag: "ChoosingTarget", level: { name: "role" } },
    ],
    [CHOOSE, {}, { _tag: "Ready", identity: { targets: { role: { id: "ReadOnly" } } } }],
  ]
  for (const [action, script, credential] of done)
    it(`is done all the same: ${action._tag}`, () => {
      const cloud = world(script)
      return withRig(cloud, (rb) =>
        Effect.gen(function* () {
          yield* script.levels === "before" ? signInAtAccount(rb) : rb.ready
          yield* cloud.hold("targets")
          const approving = yield* rb.under(yield* askedByAgent(rb, action))
          const givingUp = yield* rb.under(Fiber.interrupt(approving))
          yield* cloud.open("targets")
          yield* Fiber.join(givingUp)
          expect(yield* rb.view).toMatchObject({ credential } as never)
        }),
      )
    })
})

describe("a sign-out whose provider never answers, with a script running in another step", () => {
  const signingOutBesideAScript = (cloud: World, send: (typeof SIGN_OUTS)[number][1]) =>
    Effect.gen(function* () {
      scriptLog.length = 0
      const running = yield* runningApp(cloud, pageOf(LOGIN, SLOW))
      const { rb } = running
      // A failed test still ends: its script's grace period passes, so the app can close.
      yield* Effect.addFinalizer(() =>
        cloud.release.pipe(
          Effect.andThen(settle),
          Effect.andThen(TestClock.adjust(STOP_GRACE_MS)),
          Effect.andThen(settle),
          Effect.provideContext(running.services),
        ),
      )
      yield* Effect.gen(function* () {
        yield* rb.ready
        yield* rb.person.RunBlock({ session: rb.session, block: blockId("slow") })
        yield* settle
      }).pipe(Effect.provideContext(running.services))
      yield* cloud.hold("signOut")
      const signingOut = yield* rb.under(send(rb))
      expect(rb.made("signOut")).toBe(1)
      expect(scriptLog).toEqual([])
      return { ...running, signingOut }
    })

  const graceAndNoMore = <A, E>(ending: Fiber.Fiber<A, E>, services: Context.Context<never>) =>
    Effect.gen(function* () {
      expect(scriptLog).toEqual(["signalled"])
      expect(ending.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust(STOP_GRACE_MS).pipe(Effect.provideContext(services))
      yield* settle
      expect(scriptLog).toEqual(["signalled", "stopped"])
      expect(ending.pollUnsafe()).toBeDefined()
    })

  it("saves nothing of the login when the provider answers while the session closes", () => {
    const cloud = world()
    return Effect.runPromise(
      Effect.gen(function* () {
        const { rb, app, services } = yield* signingOutBesideAScript(cloud, SIGN_OUTS[0]![1])
        const closing = yield* rb.under(rb.person.CloseSession({ session: rb.session }))
        yield* cloud.open("signOut")
        yield* graceAndNoMore(closing, services)
        expect(stored(rb.database)).toEqual(NOTHING_STORED)
        yield* Fiber.interrupt(app)
      }).pipe(Effect.scoped),
    )
  })

  for (const [whose, send] of SIGN_OUTS) {
    it(`lets a quit stop the script at once: ${whose}`, () => {
      const cloud = world()
      return Effect.runPromise(
        Effect.gen(function* () {
          const { rb, app, services } = yield* signingOutBesideAScript(cloud, send)
          const quit = yield* Effect.forkChild(Fiber.interrupt(app))
          yield* settle
          yield* graceAndNoMore(quit, services)
          expect(stored(rb.database)).toEqual(NOTHING_STORED)
        }).pipe(Effect.scoped),
      )
    })

    it(`lets CloseSession stop the script at once: ${whose}`, () => {
      const cloud = world()
      return Effect.runPromise(
        Effect.gen(function* () {
          const { rb, app, services, signingOut } = yield* signingOutBesideAScript(cloud, send)
          const closing = yield* rb.under(rb.person.CloseSession({ session: rb.session }))
          yield* graceAndNoMore(closing, services)
          // The request doesn't go on waiting for the provider either.
          expect(signingOut.pollUnsafe()).toBeDefined()
          expect(stored(rb.database)).toEqual(NOTHING_STORED)
          yield* Fiber.interrupt(app)
        }).pipe(Effect.scoped),
      )
    })
  }
})

const stored = (database: Database) => ({
  logins: database.events().filter((row) => row.kind === "credential").length,
  holdToken: database
    .events()
    .some((row) => Option.getOrElse(testPlaintext(row.payload), () => "").includes(TOKEN)),
})

const NOTHING_STORED = { logins: 0, holdToken: false }

describe("what is saved of a login while the block signs out", () => {
  const signingOutOf = (rb: Rig, cloud: World) =>
    Effect.gen(function* () {
      yield* rb.ready
      expect(stored(rb.database)).toEqual({ logins: 1, holdToken: true })
      yield* cloud.hold("signOut")
      return yield* rb.under(rb.send(SIGN_OUT))
    })

  it("is nothing from when the sign-out starts, whatever a save makes it write again", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        const signingOut = yield* signingOutOf(rb, cloud)
        expect(stored(rb.database)).toEqual(NOTHING_STORED)
        for (const page of [pageOf(NOTE, LOGIN), pageOf(CHANGED)]) {
          yield* rb.save(page)
          expect(stored(rb.database)).toEqual(NOTHING_STORED)
        }
        yield* cloud.open("signOut")
        yield* Fiber.join(signingOut)
        expect(stored(rb.database)).toEqual(NOTHING_STORED)
      }),
    )
  })

  it("is nothing when a save only moves the block", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        const signingOut = yield* signingOutOf(rb, cloud)
        yield* rb.save(pageOf(NOTE, LOGIN))
        expect(stored(rb.database)).toEqual(NOTHING_STORED)
        yield* cloud.open("signOut")
        yield* Fiber.join(signingOut)
      }),
    )
  })

  it("opens signed out after the session is closed during it", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        const signingOut = yield* signingOutOf(rb, cloud)
        yield* rb.person.CloseSession({ session: rb.session })
        yield* cloud.open("signOut")
        expect(yield* Fiber.join(signingOut)).toEqual(heldBack("Ready"))
        expect(stored(rb.database)).toEqual(NOTHING_STORED)
        expect(yield* rb.open).toBe(rb.session)
        expect(yield* rb.state).toBe("SignedOut")
      }),
    )
  })
})

describe("what an agent and a step are told during a slow sign-out", () => {
  it("lists SignOut alone among the sign-in's actions", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        yield* cloud.hold("signOut")
        const signingOut = yield* rb.under(rb.send(SIGN_OUT))
        const block = asCredential(yield* rb.agent.GetBlock(rb.target))
        expect(block.credentialActions).toEqual(["SignOut"])
        const session = yield* rb.agent.GetSession({ session: rb.session })
        expect(session.blocks).toMatchObject([{ class: "credential", actions: ["credential"] }])
        yield* cloud.open("signOut")
        yield* Fiber.join(signingOut)
      }),
    )
  })

  it("fails a step, saying that the block is no longer signed in, without asking the provider", () => {
    const cloud = world()
    return withRig(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          yield* rb.ready
          yield* cloud.hold("signOut")
          const signingOut = yield* rb.under(rb.send(SIGN_OUT))
          const before = rb.made("env")
          const step = { session: rb.session, block: blockId("deploy") }
          yield* rb.person.RunBlock(step)
          yield* settle
          expect(yield* rb.person.GetBlock(step)).toMatchObject({
            status: {
              _tag: "Failed",
              error: {
                message:
                  "cloud could not give the run its credentials: cloud is no longer signed in.",
              },
            },
          })
          expect(rb.made("env")).toBe(before)
          yield* cloud.open("signOut")
          yield* Fiber.join(signingOut)
        }),
      pageOf(LOGIN, DEPLOY),
    )
  })
})

describe("the view of a block while it signs out", () => {
  const events = (rb: Rig, after: number) =>
    Effect.map(rb.person.ReadEvents({ session: rb.session, after, limit: 1000 }), (page) =>
      page.events.flatMap(({ event }) =>
        event._tag === "BlockActionsChanged" || event._tag === "BlockStatusChanged"
          ? [event.block]
          : [],
      ),
    )
  const flags = (rb: Rig) =>
    Effect.gen(function* () {
      const person = asCredential(yield* rb.person.GetBlock(rb.target))
      const agent = asCredential(yield* rb.agent.GetBlock(rb.target))
      return [person.signingOut, agent.signingOut]
    })

  for (const [from, start] of Object.entries(STARTS))
    it(`says so from ${from}, to the person and an agent, with an event at each end`, () => {
      const cloud = world(start.script)
      return withRig(cloud, (rb) =>
        Effect.gen(function* () {
          yield* start.reach(rb, cloud)
          expect(yield* flags(rb)).toEqual([undefined, undefined])
          yield* cloud.hold("signOut")
          const before = (yield* rb.view).sequence!
          const signingOut = yield* rb.under(rb.send(start.by))
          expect(yield* flags(rb)).toEqual([true, true])
          expect(yield* events(rb, before)).toContain(CLOUD)
          const session = yield* rb.agent.GetSession({ session: rb.session })
          expect(session.blocks[0]).not.toHaveProperty("signingOut")
          const during = (yield* rb.view).sequence!
          yield* cloud.open("signOut")
          yield* Fiber.join(signingOut)
          expect(yield* flags(rb)).toEqual([undefined, undefined])
          expect(yield* events(rb, during)).toContain(CLOUD)
        }),
      )
    })

  it("stops saying so, with an event, when the sign-out dies", () => {
    const cloud = world()
    return withRig(cloud, (rb) =>
      Effect.gen(function* () {
        yield* rb.ready
        cloud.trouble.signOutDies = true
        yield* cloud.hold("signOut")
        const signingOut = yield* rb.under(rb.send(SIGN_OUT))
        expect(yield* flags(rb)).toEqual([true, true])
        const during = (yield* rb.view).sequence!
        yield* cloud.open("signOut")
        expect(Exit.isFailure(yield* Fiber.await(signingOut))).toBe(true)
        expect(yield* flags(rb)).toEqual([undefined, undefined])
        expect(yield* events(rb, during)).toContain(CLOUD)
        delete cloud.trouble.signOutDies
        expect(yield* rb.act(SIGN_OUT)).toEqual(ACCEPTED)
      }),
    )
  })
})
