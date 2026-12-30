import { describe, expect, it } from "bun:test"
import { Clock, DateTime, Deferred, Effect, Fiber, Option, Redacted, Stream } from "effect"
import { TestClock } from "effect/testing"
import { CredentialError } from "@runbooks/blocks-core/contract"
import type { CredentialEnv, Identity, ProviderInfo } from "../credential/provider.ts"
import { reachLoginBlock } from "../test-utils/probeBlocks.ts"
import { type EnvSession, type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { settle } from "../test-utils/settle.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeHold, memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import { asCredential } from "../test-utils/views.ts"

const INFO: ProviderInfo = {
  methods: [{ name: "sso", label: "SSO", fields: [] }],
  levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
  sources: [],
  requirements: [],
  names: ["CLOUD_TOKEN"],
}

const accountOf = (id: string) => ({ id, name: `acct-${id}` })

const NONE = "none"
const UNSET = "unset"

const targetsAt = (account: string): Identity["targets"] => {
  if (account === UNSET) return {}
  return { account: account === NONE ? null : accountOf(account) }
}

const identityAt = (account: string, principal = "user"): Identity => ({
  principal,
  kind: "user",
  method: "sso",
  targets: { ...targetsAt(account), role: { id: "Admin", name: "Admin" } },
})

const envOf = (account: string, expiresAt: CredentialEnv["expiresAt"]): CredentialEnv => ({
  values: [
    {
      name: "CLOUD_TOKEN",
      value: Redacted.make(`login-of-${account}`),
      sensitive: true,
      to: ["env"],
      file: false,
    },
  ],
  expiresAt,
})

const RUNBOOK = [
  '<CloudLogin id="cloud" />',
  '<Run id="first" command="first" envFrom={["cloud"]} />',
  '<Run id="second" command="second" envFrom={["cloud"]} />',
  '<Run id="next" command="next" envFrom={["cloud"]} />',
].join("\n\n")

const PINNED_ROLE = RUNBOOK.replace('id="cloud"', 'id="cloud" role="Admin"')

const TWO_BLOCKS = [
  RUNBOOK,
  '<CloudLogin id="other" />',
  '<Run id="elsewhere" command="elsewhere" envFrom={["other"]} />',
].join("\n\n")

const STOPPED = { _tag: "Failed", error: { _tag: "TaskCancelled" } } as const

const NO_LONGER_SIGNED_IN = {
  _tag: "Failed",
  error: {
    message: "cloud could not give the run its credentials: cloud is no longer signed in.",
    credential: { block: "cloud", kind: "notSignedIn" },
  },
} as const

type SelectAnswer = "taken" | "accessDenied" | "network"

// One login for the whole provider, as a plugin keeps it.
class OneLogin {
  holds: string | undefined
  looks = 0
  selects = 0
  readonly finds = [
    Deferred.makeUnsafe<string, CredentialError>(),
    Deferred.makeUnsafe<string, CredentialError>(),
  ] as const
  readonly selectGate = Deferred.makeUnsafe<void>()
  startsAt: string
  principal = "user"
  selectAnswer: SelectAnswer
  envs = 0
  holdNextEnv: Deferred.Deferred<void> | undefined
  envFailsAs: "network" | undefined
  lasts: number | undefined
  optionalAccount = false
  reaches = false
  reachAsks = 0
  readonly reachGate = Deferred.makeUnsafe<void>()
  signOutGate: Deferred.Deferred<void> | undefined
  readonly ends: Array<"read ended" | "signOut"> = []

  held<A, E>(answer: Effect.Effect<A, E>) {
    return Effect.onInterrupt(answer, () =>
      Effect.andThen(
        Effect.yieldNow,
        Effect.sync(() => this.ends.push("read ended")),
      ),
    )
  }

  constructor(startsAt: string, selectAnswer: SelectAnswer) {
    this.startsAt = startsAt
    this.selectAnswer = selectAnswer
  }

  readonly providers = testCredentialProviders(
    {
      cloud: () => ({
        info: {
          ...INFO,
          levels: INFO.levels.map((level) => ({
            ...level,
            optional: this.optionalAccount,
            ...(this.reaches && { reach: true }),
          })),
        },
        ...(this.reaches && {
          reach: (_level: string, ids: ReadonlyArray<string>) =>
            Effect.suspend(() => {
              this.reachAsks += 1
              return Effect.as(
                Deferred.await(this.reachGate),
                ids.map((id) => ({ id, status: "reachable" as const })),
              )
            }),
        }),
        signOut: Effect.suspend(() => {
          this.ends.push("signOut")
          return this.signOutGate === undefined ? Effect.void : Deferred.await(this.signOutGate)
        }),
        detect: ([source]) =>
          Effect.gen({ self: this }, function* () {
            let account = this.startsAt
            if (source?.kind === "values") {
              this.looks += 1
              account = yield* this.held(Deferred.await(this.finds[this.looks === 1 ? 0 : 1]))
            }
            this.holds = account
            const identity = identityAt(account, this.principal)
            return Option.some({ identity, source: source?.kind ?? "env" })
          }),
        targets: () => Effect.succeed([accountOf("111"), accountOf("222")]),
        select: (targets) =>
          Effect.gen({ self: this }, function* () {
            const account = targets.account === null ? NONE : (targets.account ?? "")
            this.selects += 1
            yield* this.held(Deferred.await(this.selectGate))
            const answer = this.selectAnswer
            if (answer === "accessDenied" || answer === "network")
              return yield* new CredentialError({ kind: answer, message: "The select failed." })
            this.holds = account
            return identityAt(account)
          }),
        signIn: () =>
          Stream.fromEffect(
            Effect.sync(() => {
              this.holds = "333"
              return { _tag: "SignedIn" as const, identity: identityAt("333") }
            }),
          ),
        env: Effect.gen({ self: this }, function* () {
          this.envs += 1
          const gate = this.holdNextEnv
          this.holdNextEnv = undefined
          if (gate !== undefined) yield* this.held(Deferred.await(gate))
          if (this.envFailsAs !== undefined)
            return yield* new CredentialError({ kind: this.envFailsAs, message: "No answer." })
          if (this.holds === undefined)
            return yield* new CredentialError({ kind: "notSignedIn", message: "Sign in first." })
          const now = yield* Clock.currentTimeMillis
          const expiresAt = Option.map(Option.fromUndefinedOr(this.lasts), (lasts) =>
            DateTime.makeUnsafe(now + lasts),
          )
          const whose = this.principal === "user" ? "" : `-of-${this.principal}`
          return envOf(`${this.holds}${whose}`, expiresAt)
        }),
      }),
    },
    [],
  )
}

const signedIn = (
  cloud: OneLogin,
  use: UseEnvSession<void>,
  {
    runbook = RUNBOOK,
    testClock = false,
    confirms = true,
    blocks = {},
    database = memorySessionDatabase(),
  } = {},
) =>
  withEnvSession(
    {
      file: "/rb/runbook.mdx",
      workingFolders: "/work",
      processEnvironment: {},
      fileSystem: makeTestFileSystem({ "/rb/runbook.mdx": runbook }),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      providers: cloud.providers,
      testClock,
      blocks,
      database,
    },
    (rb) =>
      Effect.gen(function* () {
        if (confirms) {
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
    return state?._tag === "Ready" ? `Ready ${state.identity.targets.account?.id}` : state?._tag
  })

const ended = (rb: EnvSession, step: string) =>
  Effect.gen(function* () {
    const status = yield* rb.wait(step)
    const given = status?._tag === "Done" ? rb.envOf(step)["CLOUD_TOKEN"] : undefined
    return { block: yield* shown(rb), given }
  })

const startedIfItCan = (rb: EnvSession, step: string) =>
  Effect.gen(function* () {
    const started = yield* rb.start(step).pipe(
      Effect.as(true),
      Effect.catchDefect((defect) =>
        String(defect).includes('"WaitingFor"') ? Effect.succeed(false) : Effect.die(defect),
      ),
    )
    return started ? yield* ended(rb, step) : { block: yield* shown(rb), given: undefined }
  })

const act = (rb: EnvSession, action: Parameters<EnvSession["act"]>[1]) =>
  Effect.andThen(Effect.forkChild(rb.act("cloud", action)), settle)

const checkAgainAndOpenTheAccountChoice = (cloud: OneLogin, rb: EnvSession) =>
  Effect.gen(function* () {
    cloud.holds = undefined
    yield* act(rb, { _tag: "CheckAgain" })
    yield* act(rb, { _tag: "ChangeTarget", level: "account" })
    expect({ looks: cloud.looks, block: yield* shown(rb) }).toEqual({
      looks: 1,
      block: "ChoosingTarget",
    })
  })

const AT_111 = { block: "Ready 111", given: "login-of-111" }

const asks = (cloud: OneLogin) => ({ looks: cloud.looks, selects: cloud.selects })

const chooseAccountThenCancel = (cloud: OneLogin, rb: EnvSession) =>
  Effect.gen(function* () {
    yield* Deferred.succeed(cloud.selectGate, undefined)
    yield* act(rb, { _tag: "ChangeTarget", level: "account" })
    yield* act(rb, { _tag: "ChooseTarget", level: "account", id: "222" })
    yield* act(rb, { _tag: "Cancel" })
    expect({ ...asks(cloud), block: yield* shown(rb) }).toEqual({
      looks: 0,
      selects: 1,
      block: "Ready 111",
    })
  })

const FIVE_MINUTES_AND_A_SECOND = 5 * 60_000 + 1000

const refreshed = (rb: EnvSession) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(1000)
    yield* settle
    const state = asCredential(yield* rb.view("cloud")).credential
    const expiresAt = state?._tag === "Ready" ? state.identity.expiresAt : undefined
    return {
      block: yield* shown(rb),
      expiresAt: expiresAt === undefined ? undefined : DateTime.toEpochMillis(expiresAt),
    }
  })

const RENEWED = 1000 + FIVE_MINUTES_AND_A_SECOND

describe("the login a step gets while and after a sign-in block looks for its login again", () => {
  it.each([
    {
      title:
        "gives the next step the login of the account shown, though two steps start together and the select back is refused",
      secondFinds: "222",
      selectAnswer: "accessDenied",
    },
    {
      title:
        "gives the next step the login of the account shown, though two steps start together and a second look would find another",
      secondFinds: "222",
      selectAnswer: "taken",
    },
    {
      title: "gives the next step the login of the account shown after two steps start together",
      secondFinds: "111",
      selectAnswer: "taken",
    },
  ] as const)("$title", async ({ secondFinds, selectAnswer }) => {
    const cloud = new OneLogin("111", selectAnswer)
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.holds = undefined
        yield* rb.start("first")
        yield* rb.start("second")
        yield* settle
        yield* Deferred.succeed(cloud.finds[0], "111")
        const first = yield* ended(rb, "first")
        yield* Deferred.succeed(cloud.finds[1], secondFinds)
        yield* settle
        yield* Deferred.succeed(cloud.selectGate, undefined)
        const second = yield* ended(rb, "second")
        yield* rb.start("next")
        const next = yield* ended(rb, "next")
        expect({ ...asks(cloud), first, second, next }).toEqual({
          looks: 1,
          selects: 0,
          first: AT_111,
          second: AT_111,
          next: AT_111,
        })
      }),
    )
  })

  it.each([
    {
      title: "signs out and gives no step a login when the select back fails with a network error",
      selectAnswer: "network",
    },
    {
      title: "signs out and gives no step a login when the select back is refused",
      selectAnswer: "accessDenied",
    },
  ] as const)("$title", async ({ selectAnswer }) => {
    const cloud = new OneLogin("111", selectAnswer)
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.holds = undefined
        yield* rb.start("first")
        yield* settle
        yield* Deferred.succeed(cloud.finds[0], "222")
        yield* settle
        yield* Deferred.succeed(cloud.selectGate, undefined)
        const first = yield* ended(rb, "first")
        const next = yield* startedIfItCan(rb, "next")
        expect({ block: next.block, first: first.given, next: next.given }).toEqual({
          block: "SignedOut",
          first: undefined,
          next: undefined,
        })
      }),
    )
  })

  it("gives a step that starts while the select back is out the login of the account shown", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.holds = undefined
        yield* rb.start("first")
        yield* settle
        yield* Deferred.succeed(cloud.finds[0], "222")
        yield* settle
        expect(cloud.selects).toBe(1)
        yield* rb.start("next")
        yield* settle
        yield* Deferred.succeed(cloud.selectGate, undefined)
        expect(yield* ended(rb, "next")).toEqual(AT_111)
      }),
    )
  })

  it.each([
    {
      title:
        "signs out and gives a step no login when each select back is refused after the account choice is cancelled",
      secondFinds: "111",
      expected: { block: "SignedOut", given: undefined },
    },
    {
      title: "gives a step the login of the account shown when a second look gets back to it",
      secondFinds: "222",
      expected: { block: "Ready 222", given: "login-of-222" },
    },
  ] as const)("$title", async ({ secondFinds, expected }) => {
    const cloud = new OneLogin("222", "accessDenied")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* checkAgainAndOpenTheAccountChoice(cloud, rb)
        yield* act(rb, { _tag: "Cancel" })
        expect(yield* shown(rb)).toBe("Ready 222")
        yield* Deferred.succeed(cloud.finds[0], "111")
        yield* Deferred.succeed(cloud.selectGate, undefined)
        yield* settle
        yield* Deferred.succeed(cloud.finds[1], secondFinds)
        expect(yield* startedIfItCan(rb, "next")).toEqual(expected)
      }),
    )
  })

  it("gives a step no login, and signs out, when a look still out at Cancel finds somebody else", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* checkAgainAndOpenTheAccountChoice(cloud, rb)
        yield* act(rb, { _tag: "Cancel" })
        expect(yield* shown(rb)).toBe("Ready 111")
        cloud.principal = "other"
        yield* Deferred.succeed(cloud.finds[0], "111")
        yield* settle
        expect(yield* shown(rb)).toBe("Ready 111")
        yield* rb.start("next")
        yield* Deferred.succeed(cloud.finds[1], "111")
        expect(yield* rb.wait("next")).toMatchObject(NO_LONGER_SIGNED_IN)
        expect(rb.inputOf("next")).toBeUndefined()
        expect({ ...asks(cloud), block: yield* shown(rb) }).toEqual({
          looks: 2,
          selects: 0,
          block: "SignedOut",
        })
        expect(cloud.ends).toContain("signOut")
      }),
    )
  })

  it("signs out and gives a step no login when the look for an account it left can't be made", async () => {
    const cloud = new OneLogin("222", "accessDenied")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* checkAgainAndOpenTheAccountChoice(cloud, rb)
        yield* act(rb, { _tag: "Cancel" })
        yield* Deferred.succeed(cloud.finds[0], "111")
        yield* Deferred.succeed(cloud.selectGate, undefined)
        yield* settle
        yield* Deferred.fail(
          cloud.finds[1],
          new CredentialError({ kind: "network", message: "Offline." }),
        )
        expect(yield* startedIfItCan(rb, "next")).toEqual({ block: "SignedOut", given: undefined })
        expect(cloud.ends).toContain("signOut")
      }),
    )
  })

  it("takes a Sign out while it signs somebody else's login out", async () => {
    const cloud = new OneLogin("111", "taken")
    const gate = Deferred.makeUnsafe<void>()
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.signOutGate = gate
        cloud.holds = undefined
        cloud.principal = "other"
        yield* rb.start("first")
        yield* settle
        yield* Deferred.succeed(cloud.finds[0], "111")
        yield* settle
        expect(cloud.ends).toContain("signOut")
        const left = yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
        yield* settle
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.join(left)).toEqual({ _tag: "Accepted" })
        expect(yield* shown(rb)).toBe("SignedOut")
      }),
    )
  })

  it("goes back to the account choice, giving a step no login, when the select back is refused before the account choice is cancelled, and signs out on a second cancel", async () => {
    const cloud = new OneLogin("222", "accessDenied")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* checkAgainAndOpenTheAccountChoice(cloud, rb)
        yield* Deferred.succeed(cloud.finds[0], "111")
        yield* Deferred.succeed(cloud.selectGate, undefined)
        yield* settle
        yield* act(rb, { _tag: "Cancel" })
        yield* Deferred.succeed(cloud.finds[1], "111")
        yield* settle
        expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
          _tag: "ChoosingTarget",
          note: "What you had chosen is gone from the sign-in: choose again.",
        })
        expect(yield* startedIfItCan(rb, "next")).toEqual({
          block: "ChoosingTarget",
          given: undefined,
        })
        yield* act(rb, { _tag: "Cancel" })
        expect(yield* startedIfItCan(rb, "next")).toEqual({ block: "SignedOut", given: undefined })
      }),
    )
  })

  it("gives a step the login of the account chosen again after the select back is refused", async () => {
    const cloud = new OneLogin("222", "accessDenied")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* checkAgainAndOpenTheAccountChoice(cloud, rb)
        yield* Deferred.succeed(cloud.finds[0], "111")
        yield* Deferred.succeed(cloud.selectGate, undefined)
        yield* settle
        cloud.selectAnswer = "taken"
        yield* act(rb, { _tag: "ChooseTarget", level: "account", id: "222" })
        const next = yield* startedIfItCan(rb, "next")
        expect(next).toEqual({ block: "Ready 222", given: "login-of-222" })
      }),
    )
  })

  it("stays Ready when the read after a select back fails with a network error", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.holds = undefined
        yield* rb.start("first")
        yield* settle
        yield* Deferred.succeed(cloud.finds[0], "222")
        yield* settle
        cloud.envFailsAs = "network"
        yield* Deferred.succeed(cloud.selectGate, undefined)
        expect(yield* ended(rb, "first")).toEqual(AT_111)
        cloud.envFailsAs = undefined
        yield* rb.start("next")
        expect(yield* ended(rb, "next")).toEqual(AT_111)
      }),
    )
  })

  it("stays Ready with None chosen when a look finds no account and the select fails", async () => {
    const cloud = new OneLogin("111", "taken")
    cloud.optionalAccount = true
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(cloud.selectGate, undefined)
        yield* act(rb, { _tag: "ChangeTarget", level: "account" })
        yield* act(rb, { _tag: "ChooseTarget", level: "account", id: null })
        cloud.holds = undefined
        cloud.selectAnswer = "network"
        yield* Deferred.succeed(cloud.finds[0], UNSET)
        yield* rb.start("first")
        const first = yield* ended(rb, "first")
        expect({ ...asks(cloud), ...first }).toEqual({
          looks: 1,
          selects: 2,
          block: "Ready undefined",
          given: `login-of-${NONE}`,
        })
      }),
    )
  })

  it("gives each step the login of the account shown, with no look, after a choice that failed with a network error and was cancelled", async () => {
    const cloud = new OneLogin("111", "network")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* chooseAccountThenCancel(cloud, rb)
        yield* Deferred.succeed(cloud.finds[0], "111")
        for (const step of ["first", "next"]) {
          yield* rb.start(step)
          const got = yield* ended(rb, step)
          expect({ ...asks(cloud), ...got }).toEqual({ looks: 0, selects: 1, ...AT_111 })
        }
      }),
    )
  })

  it("stays signed in when a refresh falls due after a cancelled choice that failed", async () => {
    const cloud = new OneLogin("111", "network")
    cloud.lasts = FIVE_MINUTES_AND_A_SECOND
    await signedIn(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          yield* chooseAccountThenCancel(cloud, rb)
          yield* Deferred.succeed(cloud.finds[0], "111")
          const after = yield* refreshed(rb)
          expect({ looks: cloud.looks, ...after }).toEqual({
            looks: 0,
            block: "Ready 111",
            expiresAt: RENEWED,
          })
        }),
      { testClock: true },
    )
  })

  it("expires, and gives no step a login, when a refresh falls due while the provider is at another account", async () => {
    const cloud = new OneLogin("222", "accessDenied")
    cloud.lasts = FIVE_MINUTES_AND_A_SECOND
    await signedIn(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          yield* checkAgainAndOpenTheAccountChoice(cloud, rb)
          yield* act(rb, { _tag: "Cancel" })
          yield* Deferred.succeed(cloud.finds[0], "111")
          yield* Deferred.succeed(cloud.selectGate, undefined)
          yield* settle
          const after = yield* refreshed(rb)
          expect({ looks: cloud.looks, ...after }).toEqual({
            looks: 1,
            block: "Expired",
            expiresAt: undefined,
          })
          expect(yield* startedIfItCan(rb, "next")).toEqual({ block: "Expired", given: undefined })
        }),
      { testClock: true },
    )
  })

  const unreached = () => new CredentialError({ kind: "network", message: "No answer." })

  it("signs out and gives a step no login when a look cannot be made while the provider is at another account", async () => {
    const cloud = new OneLogin("222", "accessDenied")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* checkAgainAndOpenTheAccountChoice(cloud, rb)
        yield* act(rb, { _tag: "Cancel" })
        yield* Deferred.succeed(cloud.finds[0], "111")
        yield* Deferred.succeed(cloud.selectGate, undefined)
        yield* settle
        expect(yield* shown(rb)).toBe("Ready 222")
        yield* Deferred.fail(cloud.finds[1], unreached())
        expect(yield* startedIfItCan(rb, "next")).toEqual({
          block: "SignedOut",
          given: undefined,
        })
        expect(cloud.looks).toBe(2)
      }),
    )
  })

  it("keeps the login when a look cannot be made while the provider is at the account shown", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.holds = undefined
        yield* Deferred.fail(cloud.finds[0], unreached())
        yield* rb.start("first")
        expect(yield* ended(rb, "first")).toEqual(AT_111)
        expect(cloud.looks).toBe(1)
      }),
    )
  })

  it("sends no select when the person signs in again after a look signed the block out", async () => {
    const cloud = new OneLogin("111", "accessDenied")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.holds = undefined
        yield* rb.start("first")
        yield* settle
        yield* Deferred.succeed(cloud.finds[0], "222")
        yield* Deferred.succeed(cloud.selectGate, undefined)
        yield* ended(rb, "first")
        expect(yield* shown(rb)).toBe("SignedOut")
        yield* act(rb, { _tag: "SignIn", method: "sso", fields: {} })
        const next = yield* startedIfItCan(rb, "next")
        expect({ ...asks(cloud), ...next }).toEqual({
          looks: 1,
          selects: 1,
          block: "Ready 333",
          given: "login-of-333",
        })
      }),
    )
  })
})

const holdingFirstRead = (cloud: OneLogin, rb: EnvSession) =>
  Effect.gen(function* () {
    const gate = Deferred.makeUnsafe<void>()
    cloud.holdNextEnv = gate
    const before = cloud.envs
    yield* rb.start("first")
    yield* settle
    expect(cloud.envs).toBe(before + 1)
    return gate
  })

describe("reads of a sign-in block's login take turns", () => {
  it("gives a step another block's login while a read of one block is held", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("other", "Found")
          yield* rb.act("other", { _tag: "Confirm" })
          yield* rb.until("other", "Ready")
          yield* holdingFirstRead(cloud, rb)
          yield* rb.start("elsewhere")
          yield* settle
          expect((yield* rb.status("elsewhere"))?._tag).toBe("Done")
          expect(rb.envOf("elsewhere")["CLOUD_TOKEN"]).toBe("login-of-111")
        }),
      { runbook: TWO_BLOCKS },
    )
  })

  it("stops a step that waits for its turn, and gives the next step the login", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        const gate = yield* holdingFirstRead(cloud, rb)
        yield* rb.start("second")
        yield* settle
        expect(yield* rb.stop("second")).toMatchObject(STOPPED)
        yield* Deferred.succeed(gate, undefined)
        expect(yield* ended(rb, "first")).toEqual(AT_111)
        yield* rb.start("next")
        expect(yield* ended(rb, "next")).toEqual(AT_111)
      }),
    )
  })

  it("lets the waiting step read when the step that holds the read is stopped", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        yield* holdingFirstRead(cloud, rb)
        const asked = cloud.envs
        yield* rb.start("second")
        yield* settle
        expect(cloud.envs).toBe(asked)
        expect(yield* rb.stop("first")).toMatchObject(STOPPED)
        expect(yield* ended(rb, "second")).toEqual(AT_111)
      }),
    )
  })

  it.each([
    {
      signsIn: "Check again finds another account",
      action: { _tag: "CheckAgain" },
      account: "222",
    },
    {
      signsIn: "a sign-in by hand is at another account",
      action: { _tag: "SignIn", method: "sso", fields: {} },
      account: "333",
    },
  ] as const)(
    "fails a step that waited for its turn while the person signed out and $signsIn",
    async ({ action, account }) => {
      const cloud = new OneLogin("111", "taken")
      await signedIn(
        cloud,
        (rb) =>
          Effect.gen(function* () {
            cloud.holds = undefined
            yield* rb.start("first")
            yield* rb.start("second")
            yield* settle
            expect(cloud.looks).toBe(1)
            yield* act(rb, { _tag: "SignOut" })
            cloud.startsAt = "222"
            yield* act(rb, action)
            yield* Deferred.fail(
              cloud.finds[0],
              new CredentialError({ kind: "providerFailed", message: "The provider ended." }),
            )
            expect(yield* rb.wait("second")).toMatchObject(NO_LONGER_SIGNED_IN)
            expect(rb.inputOf("second")).toBeUndefined()
            yield* rb.start("next")
            expect(yield* ended(rb, "next")).toEqual({
              block: `Ready ${account}`,
              given: `login-of-${account}`,
            })
          }),
        { runbook: PINNED_ROLE, confirms: false },
      )
    },
  )

  it("holds a refresh that falls due during a look until the look has ended", async () => {
    const cloud = new OneLogin("111", "taken")
    cloud.lasts = 5 * 60_000 + 1000
    await signedIn(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          cloud.holds = undefined
          yield* rb.start("first")
          yield* settle
          yield* Deferred.succeed(cloud.finds[0], "222")
          yield* settle
          expect(cloud.selects).toBe(1)
          const asked = cloud.envs
          yield* TestClock.adjust(1000)
          yield* settle
          expect({ envs: cloud.envs, block: yield* shown(rb) }).toEqual({
            envs: asked,
            block: "Ready 111",
          })
          yield* Deferred.succeed(cloud.selectGate, undefined)
          expect(yield* ended(rb, "first")).toEqual(AT_111)
          yield* rb.start("next")
          const next = yield* ended(rb, "next")
          expect({ looks: cloud.looks, ...next }).toEqual({ looks: 1, ...AT_111 })
        }),
      { testClock: true },
    )
  })
})

const ROLE_RUNBOOK = [
  '<ReachLogin id="cloud" tenants={[{ role: "billing", id: "111" }]} />',
  '<Run id="needs" command="needs" envFrom={[{ id: "cloud", tenants: ["billing"] }]} />',
].join("\n\n")

describe("a sign-out while the block's login is read", () => {
  it.each([
    {
      read: "a look for the account",
      holdARead: (cloud: OneLogin, rb: EnvSession) =>
        Effect.gen(function* () {
          cloud.holds = undefined
          yield* rb.start("first")
          yield* rb.start("second")
          yield* settle
          expect(cloud.looks).toBe(1)
          return Deferred.succeed(cloud.finds[0], "111")
        }),
    },
    {
      read: "the select of the account back",
      holdARead: (cloud: OneLogin, rb: EnvSession) =>
        Effect.gen(function* () {
          cloud.holds = undefined
          yield* rb.start("first")
          yield* rb.start("second")
          yield* settle
          yield* Deferred.succeed(cloud.finds[0], "222")
          yield* settle
          expect(cloud.selects).toBe(1)
          return Deferred.succeed(cloud.selectGate, undefined)
        }),
    },
    {
      read: "the env",
      holdARead: (cloud: OneLogin, rb: EnvSession) =>
        Effect.gen(function* () {
          const gate = yield* holdingFirstRead(cloud, rb)
          yield* rb.start("second")
          yield* settle
          return Deferred.succeed(gate, undefined)
        }),
    },
  ])(
    "ends $read before it signs out, and tells each step the block is no longer signed in",
    async ({ holdARead }) => {
      const cloud = new OneLogin("111", "taken")
      await signedIn(cloud, (rb) =>
        Effect.gen(function* () {
          const answer = yield* holdARead(cloud, rb)
          const asked = { ...asks(cloud), envs: cloud.envs }
          yield* act(rb, { _tag: "SignOut" })
          expect(cloud.ends).toEqual(["read ended", "signOut"])
          yield* answer
          yield* settle
          expect(yield* rb.wait("first")).toMatchObject(NO_LONGER_SIGNED_IN)
          expect(yield* rb.wait("second")).toMatchObject(NO_LONGER_SIGNED_IN)
          expect({ ...asks(cloud), envs: cloud.envs }).toEqual(asked)
        }),
      )
    },
  )

  it("answers the Check again whose look it ends", async () => {
    const cloud = new OneLogin("111", "taken")
    await signedIn(cloud, (rb) =>
      Effect.gen(function* () {
        cloud.holds = undefined
        const press = yield* Effect.forkChild(rb.act("cloud", { _tag: "CheckAgain" }))
        yield* settle
        expect(cloud.looks).toBe(1)
        yield* act(rb, { _tag: "SignOut" })
        expect(cloud.ends).toEqual(["read ended", "signOut"])
        expect(yield* Fiber.join(press)).toEqual({ _tag: "Accepted" })
        expect(yield* shown(rb)).toBe("SignedOut")
      }),
    )
  })

  it("signs out when its look is refused while the sign-out is still saving", async () => {
    const cloud = new OneLogin("111", "taken")
    const database = memorySessionDatabase()
    await signedIn(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          cloud.holds = undefined
          yield* Effect.forkChild(rb.act("cloud", { _tag: "CheckAgain" }))
          yield* settle
          expect(cloud.looks).toBe(1)
          const saving = makeHold()
          database.holding.set("deleteEvent", saving)
          const signOut = yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
          yield* Deferred.await(saving.reached)
          yield* Deferred.fail(
            cloud.finds[0],
            new CredentialError({ kind: "notSignedIn", message: "No login." }),
          )
          yield* settle
          database.holding.delete("deleteEvent")
          yield* Deferred.succeed(saving.release, undefined)
          expect(yield* Fiber.join(signOut)).toEqual({ _tag: "Accepted" })
          expect(yield* shown(rb)).toBe("SignedOut")
          expect(cloud.ends).toEqual(["signOut"])
        }),
      { database },
    )
  })

  it("asks what a role can reach no more once it has begun, also for a check that waits", async () => {
    const cloud = new OneLogin("111", "taken")
    cloud.reaches = true
    cloud.signOutGate = Deferred.makeUnsafe<void>()
    const gate = cloud.signOutGate
    await signedIn(
      cloud,
      (rb) =>
        Effect.gen(function* () {
          yield* settle
          const starting = yield* Effect.forkChild(rb.start("needs"))
          yield* settle
          expect(cloud.reachAsks).toBe(1)
          yield* act(rb, { _tag: "SignOut" })
          yield* Deferred.succeed(cloud.reachGate, undefined)
          yield* settle
          expect(cloud.reachAsks).toBe(1)
          yield* Deferred.succeed(gate, undefined)
          yield* Fiber.await(starting)
          expect(yield* shown(rb)).toBe("SignedOut")
        }),
      { runbook: ROLE_RUNBOOK, blocks: { ReachLogin: reachLoginBlock } },
    )
  })
})
