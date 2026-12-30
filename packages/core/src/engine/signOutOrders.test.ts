import { describe, expect, it } from "bun:test"
import {
  Cause,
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
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testPlaintext } from "../test-utils/TestSessionCipher.ts"
import { memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential, asTask } from "../test-utils/views.ts"
import type { CredentialAction } from "../credential/lifecycle.ts"
import { CredentialProviders, type ProviderConfig } from "../credential/provider.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const cloudLogin = {
  ...TOY_REGISTRY.CloudLogin,
  request: (props: Parameters<typeof TOY_REGISTRY.CloudLogin.request>[0]) => ({
    ...TOY_REGISTRY.CloudLogin.request(props),
    levels: { account: { look: { label: "Account" }, offersChange: true } },
  }),
}

const ACTIONS: ReadonlyArray<CredentialAction> = [
  { _tag: "SignIn", method: "sso", fields: {} },
  { _tag: "SignIn", method: "sso", fields: {} },
  { _tag: "ChooseTarget", level: "account", id: "111" },
  { _tag: "ChooseTarget", level: "account", id: "222" },
  { _tag: "ChangeTarget", level: "account" },
  { _tag: "Switch", level: "account" },
  { _tag: "CheckAgain" },
  { _tag: "Cancel" },
]

const signingOutOrder = (seed: number, length = 45) => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const done: string[] = []
  const wrong: string[] = []
  const did = new Set<string>()
  const report = (what: string) => wrong.push(`seed ${seed} [${done.join(" ")}]: ${what}`)

  let made = 0
  /** The newest login that a sign-out has ended, as `signedOutTo` once it is answered. */
  let signedOutTo = 0
  /** The newest login of a sign-out under way: no run asked from then on gets it. */
  let signingOutTo = 0
  let slow = false
  let current: number | undefined
  const held: Array<Deferred.Deferred<void>> = []
  const tokenOf = (login: number) => `tok-${login}-SECRET`
  const loginIn = (text: string) =>
    Array.from(text.matchAll(/tok-(\d+)-SECRET/g), ([, login]) => Number(login))

  let opening = Deferred.makeUnsafe<never, CredentialError>()
  const answersOf =
    (ended: Deferred.Deferred<never, CredentialError>) =>
    <A>(value: Effect.Effect<A, CredentialError>, fails = 0.08) =>
      Effect.raceFirst(answer(value, fails), Deferred.await(ended))
  const answer = <A>(value: Effect.Effect<A, CredentialError>, fails: number) =>
    Effect.suspend(() => {
      const how = random()
      if (how < fails)
        return Effect.fail(new CredentialError({ kind: "providerFailed", message: "it died" }))
      if (!slow || how < 0.4) return value
      if (how > 0.95) return Effect.never
      const gate = Deferred.makeUnsafe<void>()
      held.push(gate)
      return Effect.andThen(Deferred.await(gate), value)
    })
  const identity = (account: string) => ({
    principal: "ada",
    kind: "user" as const,
    method: "sso",
    targets: { account: { id: account, name: account } },
  })
  const notSignedIn = new CredentialError({ kind: "notSignedIn", message: "no login" })

  const provider = (): ScriptedProvider => {
    let account = "111"
    const ended = Deferred.makeUnsafe<never, CredentialError>()
    opening = ended
    const answered = answersOf(ended)
    return {
      info: {
        methods: [{ name: "sso", label: "SSO", fields: [] }],
        levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
        sources: ["env"],
        requirements: [],
        names: ["CLOUD_TOKEN", "account"],
      },
      detect: (sources) =>
        answered(
          Effect.sync(() => {
            const saved = sources.flatMap((source) =>
              source.kind === "values"
                ? Object.values(source.values).flatMap(({ value }) =>
                    loginIn(Redacted.value(value)),
                  )
                : [],
            )[0]
            if (saved === undefined) return Option.none()
            current = saved
            did.add("a saved login came back")
            return Option.some({ identity: identity(account), source: "env" })
          }),
        ),
      signIn: () =>
        Stream.fromEffect(
          answered(
            Effect.sync(() => {
              current = made += 1
              return { _tag: "SignedIn" as const, identity: { ...identity(account), targets: {} } }
            }),
          ),
        ),
      targets: () => answered(Effect.succeed(["111", "222"].map((id) => ({ id, name: id })))),
      select: ({ account: to }) =>
        answered(
          Effect.suspend(() => {
            if (current === undefined) return Effect.fail(notSignedIn)
            account = to ?? account
            return Effect.succeed(identity(account))
          }),
        ),
      env: answered(
        Effect.suspend(() =>
          current === undefined
            ? Effect.fail(notSignedIn)
            : Effect.succeed({
                values: [
                  {
                    name: "CLOUD_TOKEN",
                    value: Redacted.make(tokenOf(current)),
                    sensitive: true,
                    to: ["env" as const],
                    file: false,
                  },
                  {
                    name: "account",
                    value: Redacted.make(`${account}-tok-${current}-SECRET`),
                    sensitive: false,
                    to: ["output" as const],
                    file: false,
                  },
                ],
                expiresAt: Option.none(),
              }),
        ),
      ),
      signOut: answered(
        Effect.sync(() => {
          current = undefined
        }),
        0.25,
      ),
    }
  }

  const floors: number[] = []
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
      const token = env["CLOUD_TOKEN"]
      const [login] = token === undefined ? [] : loginIn(Redacted.value(token))
      did.add("deploy ran")
      const floor = floors.at(-1) ?? 0
      if (login === undefined) report("deploy ran with no login")
      else if (login <= floor) report(`deploy ran with login ${login}, signed out up to ${floor}`)
      return Stream.empty
    },
    instruction: () => [],
  })

  const layout = { note: false, region: "eu" }
  const page = () =>
    [
      ...(layout.note ? ["<Note>x</Note>"] : []),
      `<CloudLogin id="cloud" region="${layout.region}" />`,
      '<Deploy id="deploy" envFrom={["cloud"]} />',
    ].join("\n\n")
  const database = memorySessionDatabase()
  const savedLogins = () =>
    database
      .events()
      .filter((row) => row.kind === "credential")
      .flatMap((row) => loginIn(Option.getOrElse(testPlaintext(row.payload), () => "")))

  return Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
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
    let session = yield* open
    const cloud = () => ({ session, block: blockId("cloud") })
    const requests: Array<{
      readonly what: string
      readonly fiber: Fiber.Fiber<unknown, unknown>
    }> = []
    const send = <A, B>(what: string, command: Effect.Effect<A, B>) =>
      Effect.map(Effect.forkChild(command), (fiber) => {
        requests.push({ what, fiber })
      })
    const look = Effect.gen(function* () {
      const view = asCredential(yield* person.GetBlock(cloud()))
      if (view.credential?._tag === "Ready" && view.credentialActions?.length === 1) {
        did.add("seen signing out")
        signingOutTo = made
        for (const login of savedLogins()) report(`login ${login} is saved while it signs out`)
      } else signedOutTo = Math.max(signedOutTo, signingOutTo)
      for (const login of loginIn(JSON.stringify(view)))
        if (login <= signedOutTo) report(`the block shows login ${login}, signed out`)
      if (view.credential?._tag === "Ready" && current === undefined && signedOutTo === made)
        report("the block is Ready with no login")
      for (const login of savedLogins())
        if (login <= signedOutTo) report(`login ${login} is saved, signed out`)
      return view
    })

    const signOut = Effect.gen(function* () {
      const upTo = made
      yield* send(
        "SignOut",
        Effect.tap(person.ActOnCredential({ ...cloud(), action: { _tag: "SignOut" } }), (said) =>
          Effect.sync(() => {
            did.add(`SignOut ${said._tag}`)
            if (said._tag !== "Accepted") return
            signedOutTo = Math.max(signedOutTo, upTo)
          }),
        ),
      )
    })

    for (let count = 0; count < length && wrong.length === 0; count++) {
      const what = pick([
        "act",
        "act",
        "act",
        "act",
        "signOut",
        "signOut",
        "deploy",
        "deploy",
        "save",
        "reopen",
        "slow",
        "answer",
        "answer",
        "time",
      ] as const)
      did.add(`did ${what}`)
      if (what === "act") {
        const taken = asCredential(yield* person.GetBlock(cloud())).credentialActions ?? []
        const fitting = ACTIONS.filter(({ _tag }) => taken.includes(_tag as never))
        const action = random() < 0.85 && fitting.length > 0 ? pick(fitting) : pick(ACTIONS)
        done.push(action._tag)
        yield* send(
          action._tag,
          Effect.tap(person.ActOnCredential({ ...cloud(), action }), (said) =>
            Effect.sync(() => did.add(`${action._tag} ${said._tag}`)),
          ),
        )
      } else {
        done.push(what)
        if (what === "signOut") yield* signOut
        else if (what === "deploy") {
          yield* settle
          yield* look
          floors.push(Math.max(signedOutTo, signingOutTo))
          yield* send("deploy", person.RunBlock({ session, block: blockId("deploy") }))
        } else if (what === "save") {
          if (random() < 0.5) layout.note = !layout.note
          else layout.region = layout.region === "eu" ? "us" : "eu"
          yield* files.writeFile(RUNBOOK, page())
          yield* send("save", reloads.reload(session, "read", "watcher"))
        } else if (what === "reopen") {
          yield* person.CloseSession({ session })
          if (random() < 0.5) yield* settle
          session = yield* open
        } else if (what === "slow") slow = random() < 0.7
        else if (what === "answer") {
          const gate = held.splice(Math.floor(random() * held.length), 1)[0]
          if (gate !== undefined) yield* Deferred.succeed(gate, undefined)
        } else yield* TestClock.adjust(pick([1_000, 31_000, 660_000]))
      }
      if (random() < 0.7) yield* settle
      yield* look
    }

    slow = false
    for (let round = 0; round < 6; round++) {
      for (const gate of held.splice(0)) yield* Deferred.succeed(gate, undefined)
      yield* TestClock.adjust(660_000)
      yield* settle
    }
    for (const { what, fiber } of requests) {
      const exit = fiber.pollUnsafe()
      if (exit === undefined) report(`${what} was never answered`)
      else if (Exit.isFailure(exit) && Cause.hasDies(exit.cause))
        report(`${what} died: ${Cause.pretty(exit.cause)}`)
    }
    const { credential, credentialActions } = yield* look
    if (credential?._tag === "Ready" && credentialActions?.length === 1)
      report("the block still says that it signs out")
    if (
      asTask(yield* person.GetBlock({ session, block: blockId("deploy") })).status._tag ===
      "Running"
    )
      report("deploy says Running")
    return { wrong, did }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      EngineHandlers.pipe(
        Layer.provideMerge(
          Engine.layer({
            registry: { ...TOY_REGISTRY, CloudLogin: cloudLogin, Deploy: deploy },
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
                Effect.tap(providers.open(name, config), () => {
                  const ended = opening
                  return Effect.addFinalizer(() =>
                    Deferred.fail(
                      ended,
                      new CredentialError({ kind: "providerFailed", message: "it has ended" }),
                    ),
                  )
                }),
            })),
          ).pipe(Layer.provide(testCredentialProviders({ cloud: provider }, []))),
        ),
        Layer.provide(testSessionStore({ database })),
        Layer.provideMerge(makeTestFileSystem({ [RUNBOOK]: page() })),
        Layer.provideMerge(TestClock.layer()),
      ),
    ),
  )
}

const ORDERS = 60

describe("a sign-out among saves, runs and sessions opened again, in random order", () => {
  it(
    "leaves nothing of its login in the block, in what is saved or in a later run",
    async () => {
      const wrong: string[] = []
      const did = new Set<string>()
      for (let seed = 0; seed < ORDERS; seed++) {
        const order = await Effect.runPromise(signingOutOrder(seed))
        wrong.push(...order.wrong.slice(0, 1))
        for (const each of order.did) did.add(each)
      }
      expect(wrong.slice(0, 3)).toEqual([])
    },
    ORDERS * 5_000,
  )
})
