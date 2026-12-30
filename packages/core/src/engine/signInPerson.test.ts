import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Schema } from "effect"
import { fakeCredentialPlugin, FAKE_SCRIPT, type FakeScript } from "../credential/fake.ts"
import { pluginCredentialProviders } from "../credential/plugin.ts"
import { memoryPluginProcess, type PluginHandler } from "../plugin/memory.ts"
import type { FileSystem } from "../services/FileSystem.ts"
import { type EnvSession, type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { settle } from "../test-utils/settle.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import { asCredential } from "../test-utils/views.ts"

const AT_111 = "111111111111"
const AT_222 = "222222222222"

const ADA = { token: "fake-ada-token-0001", principal: "ada@example.com" }
const BOB = { token: "fake-bob-token-0001", principal: "bob@example.com" }

const RUNBOOK = [
  '<CloudLogin id="cloud" />',
  '<Run id="first" command="first" envFrom={["cloud"]} />',
  '<Run id="second" command="second" envFrom={["cloud"]} />',
].join("\n\n")

const AccountRead = Schema.Struct({ CLOUD_ACCOUNT: Schema.String })
const Selected = Schema.Struct({ targets: Schema.Struct({ account: Schema.String }) })

interface Manner {
  readonly signsInAs?: string
  readonly tellsPeopleApart?: true
}

const SAME_PERSON: Manner = {}
const UNTOLD: Manner = { signsInAs: BOB.token }
const TOLD: Manner = { signsInAs: BOB.token, tellsPeopleApart: true }

const scriptOf = (manner: Manner, levels: number, bobReaches: Array<string>): FakeScript => ({
  ...FAKE_SCRIPT,
  file: false,
  names: { token: "CLOUD_TOKEN", account: "CLOUD_ACCOUNT" },
  levels: FAKE_SCRIPT.levels.slice(0, levels),
  logins: [
    { ...ADA, kind: "user", targets: { account: AT_111, role: null } },
    {
      ...BOB,
      kind: "user",
      targets: { account: AT_111, role: null },
      access: { account: bobReaches },
    },
  ],
  reads: (source) => {
    const chosen: { [level: string]: string } = {}
    if (source.kind === "values" && Schema.is(AccountRead)(source.values))
      chosen["account"] = source.values.CLOUD_ACCOUNT
    return { kept: new Map(), targets: {}, expiry: "lifetime", chosen }
  },
  reach: { level: "account", refused: { [AT_222]: "needsMfa" }, ...manner },
})

type Method = "env" | "detect" | "select" | "signInTo" | "signOut"
type Answer = ReturnType<PluginHandler<FileSystem>["answer"]>
type Hook = (answer: Answer) => Answer

const failing = (kind: string) => Effect.fail({ kind, message: "The fake refused." })

const Looked = Schema.Struct({
  identity: Schema.Struct({ targets: Schema.Struct({ account: Schema.Unknown }) }),
})

const onAnotherAccount: Hook = (answer) =>
  Effect.map(answer, (look) =>
    Schema.is(Looked)(look)
      ? {
          ...look,
          identity: {
            ...look.identity,
            targets: { ...look.identity.targets, account: { id: AT_222, name: "Staging" } },
          },
        }
      : look,
  )

const plugin = (script: FakeScript) => {
  const log: Array<string> = []
  const selected: Array<string> = []
  const hooks: { [method in Method]?: Hook | undefined } = {}
  let processes = 0
  const providers = pluginCredentialProviders.pipe(
    Layer.provide(
      memoryPluginProcess("runbooks/fake", {
        "credential/cloud": (env) => {
          const at = processes++
          return Effect.map(fakeCredentialPlugin(() => script)(env), (fake) => ({
            answer: (method, params, notify) => {
              log.push(`${method} ${at}`)
              if (method === "select" && Schema.is(Selected)(params))
                selected.push(params.targets.account)
              const answer = fake.answer(method, params, notify)
              const hook =
                method === "env" ||
                method === "detect" ||
                method === "select" ||
                method === "signInTo" ||
                method === "signOut"
                  ? hooks[method]
                  : undefined
              if (hook === undefined) return answer
              return Effect.onInterrupt(hook(answer), () =>
                Effect.sync(() => log.push(`ended ${at}`)),
              )
            },
          }))
        },
      }),
    ),
  )
  const asked = (from: number) =>
    log
      .slice(from)
      .map((call) => call.split(" ")[0])
      .filter((method) => method === "env" || method === "detect")
  return { providers, log, selected, hooks, asked }
}

type Plugin = ReturnType<typeof plugin>

const PINNED_REACH = {
  ...TOY_REGISTRY.CloudLogin,
  name: "ReachLogin",
  reach: {
    prop: "scopes",
    level: "account",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: () => [{ role: "Audit", id: AT_222 }],
  },
}

const PINNED_RUNBOOK = RUNBOOK.replace(
  '<CloudLogin id="cloud" />',
  `<ReachLogin id="cloud" account="${AT_111}" />`,
)

const readyAsAda = ({ providers }: Plugin, use: UseEnvSession<void>, runbook = RUNBOOK) =>
  withEnvSession(
    {
      file: "/rb/runbook.mdx",
      workingFolders: "/work",
      processEnvironment: { CLOUD_TOKEN: ADA.token },
      fileSystem: makeTestFileSystem({ "/rb/runbook.mdx": runbook }),
      blocks: { ReachLogin: PINNED_REACH },
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      providers,
    },
    (rb) =>
      Effect.gen(function* () {
        if (runbook === RUNBOOK) {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
        }
        yield* rb.until("cloud", "Ready")
        yield* use(rb)
      }),
  )

const shown = (rb: EnvSession) =>
  Effect.map(rb.view("cloud"), (view) => {
    const state = asCredential(view).credential
    return state?._tag === "Ready"
      ? `Ready ${state.identity.principal} ${state.identity.targets.account?.id}`
      : state?._tag
  })

const givenTo = (rb: EnvSession, step: string) =>
  rb.start(step).pipe(
    Effect.andThen(rb.wait(step)),
    Effect.map((status) =>
      status?._tag === "Done" ? rb.envOf(step)["CLOUD_TOKEN"] : status?._tag,
    ),
    Effect.catchDefect((defect) =>
      String(defect).includes('"WaitingFor"') ? Effect.succeed(undefined) : Effect.die(defect),
    ),
  )

const signInTo222 = (rb: EnvSession) =>
  Effect.gen(function* () {
    yield* rb.act("cloud", { _tag: "ChangeTarget", level: "account" })
    yield* rb.until("cloud", "ChoosingTarget")
    yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: AT_222 })
    yield* rb.until("cloud", "ChoosingTarget")
    yield* rb.act("cloud", { _tag: "SignInTo", level: "account", id: AT_222 })
    yield* rb.until("cloud", "SigningInTo")
    yield* rb.until("cloud", "ChoosingTarget")
  })

const cancel = (rb: EnvSession) =>
  Effect.gen(function* () {
    expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
    yield* settle
  })

const SIGNED_OUT = { block: "SignedOut", given: undefined }

const after = (rb: EnvSession) =>
  Effect.gen(function* () {
    return { block: yield* shown(rb), given: yield* givenTo(rb, "first") }
  })

describe("a sign-in block after a sign-in to a target, where somebody else may have signed in", () => {
  it.each([
    ["and env still answers", UNTOLD],
    ["and the provider tells people apart", TOLD],
  ])(
    "asks for the target chosen next, though it is the one from before: %s",
    async (_case, manner) => {
      const cloud = plugin(scriptOf(manner, 1, [AT_111]))
      await readyAsAda(cloud, (rb) =>
        Effect.gen(function* () {
          yield* signInTo222(rb)
          const before = cloud.selected.length
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: AT_111 })
          yield* rb.until("cloud", "Ready")
          expect(cloud.selected.slice(before)).toEqual([AT_111])
          expect(yield* after(rb)).toEqual({
            block: `Ready ${BOB.principal} ${AT_111}`,
            given: BOB.token,
          })
        }),
      )
    },
  )

  it.each([
    ["env answers, then the look finds the other", UNTOLD, ["env", "detect"]],
    ["env is refused, so no look follows", TOLD, ["env"]],
  ] as const)(
    "asks the provider on Cancel, and signs out rather than give the other person's login: %s",
    async (_case, manner, calls) => {
      const cloud = plugin(scriptOf(manner, 2, [AT_111, AT_222]))
      await readyAsAda(cloud, (rb) =>
        Effect.gen(function* () {
          yield* signInTo222(rb)
          const from = cloud.log.length
          yield* cancel(rb)
          yield* rb.until("cloud", "SignedOut")
          expect(cloud.asked(from)).toEqual([...calls])
          expect(cloud.log.slice(from)).toContain("signOut 0")
          expect(yield* after(rb)).toEqual(SIGNED_OUT)
        }),
      )
    },
  )

  it("is signed in again on Cancel for the same person, and not before the look has answered", async () => {
    const cloud = plugin(scriptOf(SAME_PERSON, 2, [AT_111]))
    const look = Deferred.makeUnsafe<void>()
    await readyAsAda(cloud, (rb) =>
      Effect.gen(function* () {
        yield* signInTo222(rb)
        const from = cloud.log.length
        cloud.hooks.detect = (answer) => Effect.andThen(Deferred.await(look), answer)
        yield* cancel(rb)
        expect(cloud.asked(from)).toEqual(["env", "detect"])
        expect(yield* shown(rb)).not.toStartWith("Ready")
        yield* Deferred.succeed(look, undefined)
        yield* rb.until("cloud", "Ready")
        expect(yield* after(rb)).toEqual({
          block: `Ready ${ADA.principal} ${AT_111}`,
          given: ADA.token,
        })
      }),
    )
  })

  it("gives no step a login where the look on Cancel can't be made, and asks again on the next one", async () => {
    const cloud = plugin(scriptOf(UNTOLD, 2, [AT_111, AT_222]))
    await readyAsAda(cloud, (rb) =>
      Effect.gen(function* () {
        yield* signInTo222(rb)
        cloud.hooks.detect = () => failing("network")
        const from = cloud.log.length
        yield* cancel(rb)
        yield* rb.until("cloud", "ChoosingTarget")
        expect(yield* after(rb)).toEqual({ block: "ChoosingTarget", given: undefined })
        yield* cancel(rb)
        yield* rb.until("cloud", "ChoosingTarget")
        expect(cloud.asked(from)).toEqual(["env", "detect", "env", "detect"])
        expect(yield* after(rb)).toEqual({ block: "ChoosingTarget", given: undefined })
      }),
    )
  })

  it("asks the provider on Cancel after a sign-in that failed once the person had changed", async () => {
    const cloud = plugin(scriptOf(UNTOLD, 2, [AT_111, AT_222]))
    cloud.hooks.signInTo = (answer) => Effect.andThen(answer, failing("accessDenied"))
    await readyAsAda(cloud, (rb) =>
      Effect.gen(function* () {
        yield* signInTo222(rb)
        const from = cloud.log.length
        yield* cancel(rb)
        yield* rb.until("cloud", "SignedOut")
        expect(cloud.asked(from)).toEqual(["env", "detect"])
        expect(cloud.log.slice(from)).toContain("signOut 0")
        expect(yield* after(rb)).toEqual(SIGNED_OUT)
      }),
    )
  })

  it("says why it signed out where the provider's sign-out fails too", async () => {
    const cloud = plugin(scriptOf(UNTOLD, 2, [AT_111, AT_222]))
    await readyAsAda(cloud, (rb) =>
      Effect.gen(function* () {
        yield* signInTo222(rb)
        cloud.hooks.signOut = () => failing("network")
        const from = cloud.log.length
        yield* cancel(rb)
        yield* rb.until("cloud", "SignedOut")
        expect(cloud.log.slice(from)).toContain("signOut 0")
        expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
          lastError: { message: "Someone else has signed in here. Sign in again." },
        })
        expect(yield* after(rb)).toEqual(SIGNED_OUT)
      }),
    )
  })

  it.each([
    ["the look fails", { detect: () => failing("network") }],
    [
      "the selection after a look on another account fails",
      { detect: onAnotherAccount, select: () => failing("network") },
    ],
  ])(
    "signs out with the provider's reason where %s and every level is pinned",
    async (_, hooks) => {
      const cloud = plugin(scriptOf(SAME_PERSON, 1, [AT_111]))
      await readyAsAda(
        cloud,
        (rb) =>
          Effect.gen(function* () {
            yield* settle
            Object.assign(cloud.hooks, hooks)
            const from = cloud.log.length
            expect(yield* rb.act("cloud", { _tag: "SignInTo", role: "Audit" })).toEqual({
              _tag: "Accepted",
            })
            yield* rb.until("cloud", "SignedOut")
            expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
              lastError: { kind: "network", message: "The fake refused." },
            })
            expect(cloud.log.slice(from)).toContain("signOut 0")
          }),
        PINNED_RUNBOOK,
      )
    },
  )

  it("ends a look for the login at a Sign out, and signs out by a fresh process", async () => {
    const cloud = plugin(scriptOf(SAME_PERSON, 1, [AT_111]))
    await readyAsAda(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.hooks.env = () => failing("notSignedIn")
        cloud.hooks.detect = () => Effect.never
        yield* rb.start("first")
        yield* settle
        const from = cloud.log.length
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", "SignedOut")
        yield* settle
        expect(cloud.log.slice(from)).toEqual(["ended 0", "configure 1", "signOut 1"])
        expect(yield* after(rb)).toEqual(SIGNED_OUT)
      }),
    )
  })

  it("tells each step that waits for a look that the block is no longer signed in after a Sign out", async () => {
    const cloud = plugin(scriptOf(SAME_PERSON, 1, [AT_111]))
    await readyAsAda(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.hooks.env = () => failing("notSignedIn")
        cloud.hooks.detect = () => Effect.never
        yield* rb.start("first")
        yield* rb.start("second")
        yield* settle
        const from = cloud.log.length
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* settle
        for (const step of ["first", "second"])
          expect(yield* rb.status(step)).toMatchObject({
            _tag: "Failed",
            error: {
              message:
                "cloud could not give the run its credentials: cloud is no longer signed in.",
              credential: { block: "cloud", kind: "notSignedIn" },
            },
          })
        expect(cloud.asked(from)).toEqual([])
      }),
    )
  })
})
