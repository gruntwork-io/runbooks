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
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { BlockId, CredentialError } from "@runbooks/blocks-core/contract"
import type { AnyBlock } from "@runbooks/blocks-core/registry"
import type { CredentialAction } from "../credential/lifecycle.ts"
import {
  type CredentialEnv,
  CredentialProviders,
  type Identity,
  type ProviderConfig,
  type ProviderInfo,
} from "../credential/provider.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { settle } from "../test-utils/settle.ts"
import {
  blockOfStateDir,
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential } from "../test-utils/views.ts"
import { makeCredentials, type PlacedSlot } from "./credentials.ts"
import { makeCredentialStore } from "./credentialStore.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"
import type { RoleRead } from "./roleIds.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const reachLogin = {
  ...TOY_REGISTRY.CloudLogin,
  name: "ReachLogin",
  props: Schema.Struct({ tenant: Schema.String }),
  references: {},
  cosmetic: [],
  reach: {
    prop: "tenant",
    level: "account",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: (p: { readonly tenant: string }) => [{ role: "billing", id: p.tenant }],
  },
} as never

const registry = {
  ...TOY_REGISTRY,
  ReachLogin: reachLogin,
  CloudLogin: {
    ...TOY_REGISTRY.CloudLogin,
    request: (props: Parameters<typeof TOY_REGISTRY.CloudLogin.request>[0]) => ({
      ...TOY_REGISTRY.CloudLogin.request(props),
      levelLooks: { account: { label: "Account" } },
    }),
  },
}

const NOTE = "<Note>x</Note>"
const login = (id: string, props = "") => `<CloudLogin id="${id}"${props} detect={false} />`
const reaching = (id: string) => `<ReachLogin id="${id}" tenant="t-${id}" detect={false} />`
const pageOf = (...parts: ReadonlyArray<string>) => `${parts.join("\n\n")}\n`

const infoOf = (
  levels: ProviderInfo["levels"],
  more: Partial<ProviderInfo> = {},
): ProviderInfo => ({
  methods: [{ name: "sso", label: "SSO", fields: [] }],
  levels,
  sources: ["env"],
  requirements: [],
  names: ["CLOUD_TOKEN", "account"],
  ...more,
})

const CHOSEN_AFTER: ProviderInfo["levels"] = [
  { name: "account", label: "Account", chosen: "afterSignIn" },
  { name: "role", label: "Role", chosen: "afterSignIn" },
]
const CHOSEN_BEFORE: ProviderInfo["levels"] = [
  { name: "account", label: "Account", chosen: "beforeSignIn" },
]

const identityAt = (
  principal: string,
  targets: Readonly<Record<string, string | undefined>>,
): Identity => ({
  principal,
  kind: "user",
  method: "sso",
  targets: Object.fromEntries(
    Object.entries(targets).flatMap(([level, id]) =>
      id === undefined ? [] : [[level, { id, name: id }]],
    ),
  ),
})

const envOf = (account: string): CredentialEnv => ({
  values: [
    {
      name: "account",
      value: Redacted.make(account),
      sensitive: false,
      to: ["output" as const],
      file: false,
    },
  ],
  expiresAt: Option.none(),
})

const REACHING: ProviderInfo["levels"] = [
  { name: "account", label: "Account", chosen: "afterSignIn", reach: true },
  { name: "role", label: "Role", chosen: "afterSignIn" },
]

type Gated = "signOut" | "targets" | "select" | "reach"

const world = (levels: ProviderInfo["levels"]) => {
  const gates = new Map<string, Deferred.Deferred<void>>()
  const reached: Array<readonly [block: string, ids: ReadonlyArray<string>]> = []
  const status = { now: "reachable" as "reachable" | "noAccess" }
  const gated = (block: string, method: Gated) =>
    Effect.suspend(() => {
      const gate = gates.get(`${block}:${method}`)
      return gate === undefined ? Effect.void : Deferred.await(gate)
    })
  const script = (config: ProviderConfig): ScriptedProvider => {
    const block = blockOfStateDir(config.stateDir)
    const principal = `ada@${block}`
    let role: string | undefined
    return {
      info: infoOf(levels),
      signIn: (_method, _fields, { pins }) =>
        Stream.make({
          _tag: "SignedIn" as const,
          identity: identityAt(principal, { account: pins["account"] ?? "111" }),
        }),
      targets: (level) =>
        Effect.as(
          gated(block, "targets"),
          (level === "account" ? ["111", "222"] : ["Admin", "ReadOnly"]).map((id) => ({
            id,
            name: id,
          })),
        ),
      select: ({ account, role: to }) =>
        Effect.as(
          gated(block, "select"),
          identityAt(principal, { account: account ?? "111", role: (role = to ?? role) }),
        ),
      env: Effect.succeed(envOf(`111@${block}`)),
      signOut: gated(block, "signOut"),
      reach: (_level, ids) =>
        Effect.gen(function* () {
          reached.push([block, ids])
          yield* gated(block, "reach")
          return ids.map((id) => ({ id, status: status.now }))
        }),
    }
  }
  return {
    script,
    reached,
    status,
    hold: (block: string, method: Gated) =>
      Effect.sync(() => {
        gates.set(`${block}:${method}`, Deferred.makeUnsafe<void>())
      }),
    open: (block: string, method: Gated) =>
      Effect.suspend(() => Deferred.succeed(gates.get(`${block}:${method}`)!, undefined)),
  }
}

const layersOf = (
  page: string,
  script: (config: ProviderConfig) => ScriptedProvider,
  calls: ProviderCall[],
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
    Layer.provide(testCredentialProviders({ cloud: script }, calls)),
    Layer.provide(testSessionStore()),
    Layer.provideMerge(makeTestFileSystem({ [RUNBOOK]: page })),
    Layer.provideMerge(TestClock.layer()),
  )

const openSession = Effect.gen(function* () {
  const person = yield* makeInProcessClient("person")
  const files = yield* FileSystem
  const reloads = yield* RunbookReloads
  const opened = yield* person.OpenSession({ path: RUNBOOK })
  if (opened._tag !== "Opened") return yield* Effect.die(new Error(JSON.stringify(opened)))
  const { session, trust } = opened.session
  yield* person.TrustSession({ session, hash: trust.hash })
  yield* settle
  return {
    person,
    session,
    save: (page: string) =>
      Effect.gen(function* () {
        yield* files.writeFile(RUNBOOK, page)
        const result = yield* reloads.reload(session, "read")
        yield* settle
        return result
      }),
  }
})

const withPage = <A, E>(
  page: string,
  cloud: ReturnType<typeof world>,
  use: (rb: {
    readonly calls: ReadonlyArray<ProviderCall>
    readonly save: (page: string) => Effect.Effect<unknown, unknown>
    readonly act: (block: string, action: CredentialAction) => Effect.Effect<unknown, unknown>
    readonly shown: (block: string) => Effect.Effect<unknown, unknown>
    readonly signedIn: (block: string) => Effect.Effect<void, unknown>
  }) => Effect.Effect<A, E>,
): Promise<A> => {
  const calls: ProviderCall[] = []
  return Effect.runPromise(
    Effect.gen(function* () {
      const { person, session, save } = yield* openSession
      const act = (block: string, action: CredentialAction) =>
        Effect.tap(person.ActOnCredential({ session, block: blockId(block), action }), () => settle)
      const shown = (block: string) =>
        Effect.map(
          person.GetBlock({ session, block: blockId(block) }),
          (view) => asCredential(view).credential,
        )
      const signedIn = (block: string) =>
        Effect.gen(function* () {
          yield* act(block, { _tag: "SignIn", method: "sso", fields: {} })
          const at = yield* person.GetBlock({ session, block: blockId(block) })
          if (asCredential(at).credential?._tag === "ChoosingTarget")
            yield* act(block, { _tag: "ChooseTarget", level: "role", id: "Admin" })
          expect(yield* shown(block)).toMatchObject({ _tag: "Ready" })
        })
      return yield* use({ calls, save, act, shown, signedIn })
    }).pipe(Effect.scoped, Effect.provide(layersOf(page, cloud.script, calls))),
  )
}

const signOutsOf = (calls: ReadonlyArray<ProviderCall>) =>
  calls.flatMap(({ block, method }) => (method === "signOut" ? [block] : []))

const ACCEPTED = { _tag: "Accepted" }

const MOVES: ReadonlyArray<
  readonly [what: string, before: string, after: string, west: "none" | "out" | "in"]
> = [
  ["text is put above", pageOf(login("cloud")), pageOf("Words.", login("cloud")), "none"],
  ["a display block is put above", pageOf(login("cloud")), pageOf(NOTE, login("cloud")), "none"],
  [
    "another sign-in is put above",
    pageOf(login("cloud")),
    pageOf(login("west"), login("cloud")),
    "out",
  ],
  ["a block above is taken away", pageOf(NOTE, login("cloud")), pageOf(login("cloud")), "none"],
  [
    "two sign-ins change places",
    pageOf(login("west"), login("cloud")),
    pageOf(login("cloud"), login("west")),
    "in",
  ],
]

describe("a sign-in a Reload moves", () => {
  for (const [what, before, after, west] of MOVES)
    it(`signs out when ${what}`, () =>
      withPage(before, world(CHOSEN_AFTER), ({ calls, save, act, shown, signedIn }) =>
        Effect.gen(function* () {
          yield* signedIn("cloud")
          if (west === "in") yield* signedIn("west")
          yield* save(after)
          const kept = west === "none" ? undefined : yield* shown("west")
          expect(yield* act("cloud", { _tag: "SignOut" })).toEqual(ACCEPTED)
          expect(signOutsOf(calls)).toEqual(["cloud"])
          expect(yield* shown("cloud")).toMatchObject({ _tag: "SignedOut" })
          if (west !== "none") expect(yield* shown("west")).toEqual(kept as never)
        }),
      ))

  for (const [what, above] of [
    ["a display block", NOTE],
    ["another sign-in", login("west")],
  ] as const) {
    describe(`with ${what} put above it`, () => {
      const moved = pageOf(above, login("cloud"))

      it("takes the target chosen", () =>
        withPage(pageOf(login("cloud")), world(CHOSEN_AFTER), ({ save, act, shown }) =>
          Effect.gen(function* () {
            yield* act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
            yield* save(moved)
            const chosen = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const
            expect(yield* act("cloud", chosen)).toEqual(ACCEPTED)
            expect(yield* shown("cloud")).toMatchObject({
              _tag: "Ready",
              identity: { principal: "ada@cloud", targets: { role: { id: "ReadOnly" } } },
            })
          }),
        ))

      it("changes the target of a ready sign-in", () =>
        withPage(pageOf(login("cloud")), world(CHOSEN_AFTER), ({ save, act, shown, signedIn }) =>
          Effect.gen(function* () {
            yield* signedIn("cloud")
            yield* save(moved)
            expect(yield* act("cloud", { _tag: "ChangeTarget", level: "role" })).toEqual(ACCEPTED)
            expect(yield* shown("cloud")).toMatchObject({
              _tag: "ChoosingTarget",
              identity: { principal: "ada@cloud" },
            })
          }),
        ))

      it("switches", () =>
        withPage(pageOf(login("cloud")), world(CHOSEN_BEFORE), ({ save, act, shown }) =>
          Effect.gen(function* () {
            yield* act("cloud", {
              _tag: "SignIn",
              method: "sso",
              fields: {},
              targets: { account: "111" },
            })
            yield* save(moved)
            expect(yield* act("cloud", { _tag: "Switch", level: "account" })).toEqual(ACCEPTED)
            expect(yield* shown("cloud")).toMatchObject({
              _tag: "Switching",
              identity: { principal: "ada@cloud" },
            })
          }),
        ))

      it("checks again", () =>
        withPage(pageOf(login("cloud")), world(CHOSEN_AFTER), ({ save, act, shown, signedIn }) =>
          Effect.gen(function* () {
            yield* signedIn("cloud")
            yield* act("cloud", { _tag: "SignOut" })
            yield* save(pageOf(above, `<CloudLogin id="cloud" detect={false} />`))
            expect(yield* act("cloud", { _tag: "CheckAgain" })).toEqual({
              _tag: "NotAllowed",
              state: "SignedOut",
            })
            yield* signedIn("cloud")
            expect(yield* act("cloud", { _tag: "CheckAgain" })).toEqual(ACCEPTED)
            expect(yield* shown("cloud")).toMatchObject({
              _tag: "Ready",
              identity: { principal: "ada@cloud" },
            })
          }),
        ))

      it("checks again for a login, having none", () =>
        withPage(pageOf(`<CloudLogin id="cloud" />`), world(CHOSEN_AFTER), ({ save, act, shown }) =>
          Effect.gen(function* () {
            yield* save(pageOf(above, `<CloudLogin id="cloud" />`))
            expect(yield* act("cloud", { _tag: "CheckAgain" })).toEqual(ACCEPTED)
            expect(yield* shown("cloud")).toMatchObject({ _tag: "SignedOut" })
          }),
        ))

      it("cancels a choice while its target is being switched to", () => {
        const cloud = world(CHOSEN_AFTER)
        return withPage(pageOf(login("cloud")), cloud, ({ save, act, shown, signedIn }) =>
          Effect.gen(function* () {
            yield* signedIn("cloud")
            yield* act("cloud", { _tag: "ChangeTarget", level: "role" })
            yield* save(moved)
            yield* cloud.hold("cloud", "select")
            const chosen = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const
            expect(yield* act("cloud", chosen)).toEqual(ACCEPTED)
            const cancelled = yield* Effect.forkChild(act("cloud", { _tag: "Cancel" }))
            yield* settle
            yield* cloud.open("cloud", "select")
            expect(yield* Fiber.join(cancelled)).toEqual({ _tag: "NotAllowed", state: "Ready" })
            expect(yield* shown("cloud")).toMatchObject({ _tag: "Ready" })
          }),
        )
      })
    })
  }
})

const WEST = login("west")
const CHANGED = login("cloud", ` region="eu"`)

type End = "moved" | "startedOver" | "takenAway"

const UNDER_WAY = {
  signOut: {
    method: "signOut",
    action: { _tag: "SignOut" },
    moved: { answer: ACCEPTED, state: "SignedOut" },
  },
  "a choice of target": {
    method: "targets",
    action: { _tag: "ChooseTarget", level: "role", id: "ReadOnly" },
    moved: { answer: ACCEPTED, state: "Ready" },
  },
  "a change of level": {
    method: "targets",
    action: { _tag: "ChangeTarget", level: "role" },
    moved: { answer: ACCEPTED, state: "ChoosingTarget" },
  },
  "a Cancel": {
    method: "select",
    action: { _tag: "Cancel" },
    moved: { answer: { _tag: "NotAllowed", state: "Ready" }, state: "Ready" },
  },
} as const

describe("an action under way while a Reload moves its sign-in", () => {
  const cases: ReadonlyArray<
    readonly [end: End, at: string, after: string, west: "none" | "Ready" | "SignedOut"]
  > = [
    ["moved", "a display block at its place", pageOf(NOTE, login("cloud")), "none"],
    ["moved", "another sign-in at its place", pageOf(WEST, login("cloud")), "SignedOut"],
    ["startedOver", "a display block at its place", pageOf(NOTE, CHANGED), "none"],
    ["startedOver", "another sign-in at its place", pageOf(WEST, CHANGED), "Ready"],
    ["takenAway", "a display block at its place", pageOf(NOTE), "none"],
    ["takenAway", "another sign-in at its place", pageOf(WEST), "Ready"],
  ]
  for (const [name, under] of Object.entries(UNDER_WAY))
    for (const [end, where, after, west] of cases)
      it(`${name}: ${end}, with ${where}`, () => {
        const cloud = world(CHOSEN_AFTER)
        const before =
          west === "none" ? pageOf(login("cloud"), "Words.") : pageOf(login("cloud"), WEST)
        return withPage(before, cloud, ({ save, act, shown, signedIn }) =>
          Effect.gen(function* () {
            yield* signedIn("cloud")
            if (west === "Ready") yield* signedIn("west")
            if (under.method === "select")
              yield* act("cloud", { _tag: "ChangeTarget", level: "role" })
            yield* cloud.hold("cloud", under.method)
            if (under.method === "select")
              yield* act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
            const acting = yield* Effect.forkChild(act("cloud", under.action))
            yield* settle
            yield* save(after)
            yield* cloud.open("cloud", under.method)
            const answer = yield* Fiber.join(acting)
            if (end === "moved") {
              expect(answer).toEqual(under.moved.answer)
              expect(yield* shown("cloud")).toMatchObject({ _tag: under.moved.state })
            } else {
              expect(answer).toEqual({
                _tag: "NotAllowed",
                state: end === "takenAway" ? "Blocked" : "SignedOut",
              })
              if (end === "startedOver")
                expect(yield* shown("cloud")).toMatchObject({ _tag: "SignedOut" })
            }
            if (west !== "none") expect(yield* shown("west")).toMatchObject({ _tag: west })
          }),
        )
      })
})

describe("the rows of a sign-in a Reload moved", () => {
  const rowsAt = (status: string, block: string) => [
    expect.objectContaining({ role: "billing", id: `t-${block}`, status }),
  ]

  for (const [what, above] of [
    ["a display block", NOTE],
    ["another sign-in", reaching("west")],
  ] as const) {
    const moved = pageOf(above, reaching("cloud"))

    it(`show their answers at it, with ${what} put above before it signed in`, () => {
      const cloud = world(REACHING)
      return withPage(pageOf(reaching("cloud")), cloud, ({ save, shown, signedIn }) =>
        Effect.gen(function* () {
          yield* save(moved)
          yield* signedIn("cloud")
          expect(cloud.reached).toEqual([["cloud", ["t-cloud"]]])
          expect(yield* shown("cloud")).toMatchObject({ reach: rowsAt("reachable", "cloud") })
        }),
      )
    })

    it(`are checked again for its own ids, with ${what} put above`, () => {
      const cloud = world(REACHING)
      return withPage(pageOf(reaching("cloud")), cloud, ({ save, act, shown, signedIn }) =>
        Effect.gen(function* () {
          yield* signedIn("cloud")
          yield* save(moved)
          if (above !== NOTE) yield* signedIn("west")
          const west = above === NOTE ? undefined : yield* shown("west")
          cloud.reached.length = 0
          cloud.status.now = "noAccess"
          expect(yield* act("cloud", { _tag: "CheckAgain" })).toEqual(ACCEPTED)
          expect(cloud.reached).toEqual([["cloud", ["t-cloud"]]])
          expect(yield* shown("cloud")).toMatchObject({ reach: rowsAt("noAccess", "cloud") })
          if (above !== NOTE) expect(yield* shown("west")).toEqual(west as never)
        }),
      )
    })
  }
})

describe("a Reload between a step of the engine and the work it starts", () => {
  const block: AnyBlock = TOY_REGISTRY.CloudLogin
  if (block.class !== "credential") throw new Error("CloudLogin is a credential block")
  const request = block.request({ account: "111", role: "Admin" })
  const slotAt = (index: number, id: string): PlacedSlot => ({
    index,
    id: blockId(id),
    block: { ...block, reach: (reachLogin as unknown as { reach: never }).reach },
    outputs: block.outputs({}),
  })

  const reached: string[] = []
  const found = (config: ProviderConfig): ScriptedProvider => {
    const id = blockOfStateDir(config.stateDir)
    return {
      info: infoOf([
        { name: "account", label: "Account", chosen: "afterSignIn", reach: true },
        { name: "role", label: "Role", chosen: "afterSignIn" },
      ]),
      detect: () =>
        Effect.succeed(
          Option.some({
            identity: identityAt(`ada@${id}`, { account: "111", role: "Admin" }),
            source: "env",
          }),
        ),
      env: Effect.succeed(envOf(`111@${id}`)),
      reach: (_level, ids) =>
        Effect.sync(() => {
          reached.push(id)
          return ids.map((each) => ({ id: each, status: "reachable" as const }))
        }),
    }
  }

  const withStore = <A>(
    use: (
      credentials: ReturnType<typeof makeCredentials>,
      calls: ReadonlyArray<ProviderCall>,
    ) => Effect.Effect<A, unknown, CredentialProviders>,
  ) => {
    const calls: ProviderCall[] = []
    reached.length = 0
    const roles: ReadonlyArray<RoleRead> = [
      { role: { role: "billing" }, id: { _tag: "Known", id: "t-cloud" } },
    ]
    return Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const credentials = makeCredentials([slotAt(0, "cloud")], {
          update: (change) => Effect.sync(() => change(() => {})),
          sourceRun: () => ({ _tag: "Pending" }),
          sourceEnded: () => Effect.never,
          scope,
          stateFolder: "/state/s1",
          environmentNow: () => Effect.succeed(new Map()),
          secrets: [],
          store: makeCredentialStore([blockId("cloud"), blockId("west")]),
          network: Effect.succeed({ caBundleFile: Option.none(), proxy: Option.none() }),
          rereadTrust: Effect.void,
          resuming: new Map(),
          roles: () => roles,
          unlocked: (work) => work,
          usersOf: () => [],
          secretsRead: () => [],
          closing: () => false,
        })
        yield* use(credentials, calls)
        yield* Scope.close(scope, Exit.void)
      }).pipe(Effect.provide(testCredentialProviders({ cloud: found }, calls))),
    )
  }

  const AFTER = [
    ["another sign-in at its old place", [slotAt(0, "west"), slotAt(1, "cloud")]],
    ["nothing at its old place", [slotAt(1, "cloud")]],
  ] as const

  const kept = new Set([blockId("cloud")])
  const enter = (credentials: ReturnType<typeof makeCredentials>) =>
    credentials.enter(
      () => request,
      () => {},
    )

  for (const [what, after] of AFTER) {
    it(`begins the sign-in that moved, with ${what}`, () =>
      withStore((credentials, calls) =>
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          const started = enter(credentials)
          yield* credentials.reload(after, kept)
          yield* credentials.begin(started, providers.open)
          yield* settle
          expect(credentials.stateOf(1)).toMatchObject({
            _tag: "Ready",
            identity: { principal: "ada@cloud" },
          })
          expect(new Set(calls.map((call) => call.block))).toEqual(new Set(["cloud"]))
        }),
      ))

    it(`checks the targets of the sign-in that moved, with ${what}`, () =>
      withStore((credentials) =>
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          yield* credentials.begin(enter(credentials), providers.open)
          yield* settle
          const asked = credentials.syncRows(() => {}, true)
          yield* credentials.reload(after, kept)
          yield* credentials.check(asked)
          yield* settle
          credentials.syncRows(() => {}, false)
          expect(credentials.stateOf(1)).toMatchObject({
            reach: [{ id: "t-cloud", status: "reachable" }],
          })
        }),
      ))

    it(`begins nothing for a sign-in that started over, with ${what}`, () =>
      withStore((credentials, calls) =>
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          const started = enter(credentials)
          yield* credentials.reload(after, new Set())
          enter(credentials)
          yield* credentials.begin(started, providers.open)
          yield* settle
          expect(calls).toEqual([])
          for (const slot of after)
            expect(credentials.stateOf(slot.index)).toMatchObject({ _tag: "Detecting" })
        }),
      ))

    it(`checks nothing for a sign-in that started over, with ${what}`, () =>
      withStore((credentials) =>
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          yield* credentials.begin(enter(credentials), providers.open)
          yield* settle
          const asked = credentials.syncRows(() => {}, true)
          yield* credentials.reload(after, new Set())
          yield* credentials.begin(enter(credentials), providers.open)
          yield* settle
          yield* credentials.check(asked)
          yield* settle
          expect(reached).toEqual([])
        }),
      ))
  }
})

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const IDS = ["east", "west"] as const
type Id = (typeof IDS)[number]
const otherOf = (id: Id): Id => (id === "east" ? "west" : "east")

interface Party {
  who: string
  account: string
  signedIn: boolean
  onMachine: boolean
  signedOut: boolean
  actsAlone: boolean
}

interface Layout {
  readonly notes: [boolean, boolean, boolean]
  swapped: boolean
  away: Id | undefined
  readonly region: Record<Id, boolean>
}

const ACTIONS = {
  Found: ["Confirm", "Decline"],
  Confirming: ["Cancel"],
  SignedOut: ["SignIn", "SignIn", "SignIn", "CheckAgain"],
  SigningIn: ["Cancel"],
  ChoosingTarget: ["ChooseTarget", "ChooseTarget", "ChooseTarget", "Cancel"],
  RequirementNotMet: ["SignIn", "SignOut", "CheckAgain"],
  Ready: ["SignOut", "ChooseTarget", "ChangeTarget", "Switch", "CheckAgain"],
  Switching: ["SignIn", "SignIn", "Cancel"],
  SigningInTo: ["Cancel"],
  Expired: ["SignIn", "SignOut", "CheckAgain"],
  Unavailable: ["CheckAgain"],
  Detecting: ["Cancel"],
  Blocked: ["SignOut"],
} as const

const ANY_ACTION = [
  "Confirm",
  "Decline",
  "SignIn",
  "Cancel",
  "ChooseTarget",
  "ChangeTarget",
  "Switch",
  "CheckAgain",
  "SignOut",
] as const

interface Pending {
  readonly id: Id
  readonly what: string
  readonly seen: Set<string>
  readonly fiber: Fiber.Fiber<unknown, unknown>
}

const runOrder = (seed: number, steps = 40) => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const before = seed % 2 === 1
  const levels = before ? CHOSEN_BEFORE : CHOSEN_AFTER
  const parties: Record<Id, Party> = {
    east: {
      who: "",
      account: "",
      signedIn: false,
      onMachine: true,
      signedOut: false,
      actsAlone: true,
    },
    west: {
      who: "",
      account: "",
      signedIn: false,
      onMachine: true,
      signedOut: false,
      actsAlone: true,
    },
  }
  const layout: Layout = {
    notes: [false, false, false],
    swapped: false,
    away: undefined,
    region: { east: false, west: false },
  }
  const page = () => {
    const order = layout.swapped ? (["west", "east"] as const) : IDS
    const parts = order.flatMap((id, at) => [
      ...(layout.notes[at] ? [NOTE] : []),
      ...(layout.away === id
        ? []
        : [`<CloudLogin id="${id}"${layout.region[id] ? ` region="eu"` : ""} />`]),
    ])
    return pageOf("Words.", ...parts, ...(layout.notes[2] ? [NOTE] : []))
  }
  const counts = new Set<string>()
  const done: string[] = []
  const wrong: string[] = []
  const held: Array<Deferred.Deferred<void>> = []
  let late = false
  const report = (what: string) => wrong.push(`seed ${seed} [${done.join(" ")}]: ${what}`)

  const script = (config: ProviderConfig): ScriptedProvider => {
    const id = blockOfStateDir(config.stateDir) as Id
    const party = parties[id]
    const answered = <A>(value: () => Effect.Effect<A, CredentialError>) =>
      Effect.suspend(() => {
        if (random() < 0.08)
          return Effect.fail(new CredentialError({ kind: "accessDenied", message: "denied" }))
        if (!late || random() < 0.4) return value()
        const gate = Deferred.makeUnsafe<void>()
        held.push(gate)
        return Effect.andThen(Deferred.await(gate), Effect.suspend(value))
      })
    const notSignedIn = new CredentialError({ kind: "notSignedIn", message: "no login" })
    const identity = () =>
      identityAt(party.who, { account: party.account, role: before ? undefined : "Admin" })
    const enter = (account: string) => {
      party.who = pick([`ada@${id}`, `bob@${id}`])
      party.account = account
      party.signedIn = true
      party.signedOut = false
    }
    return {
      info: infoOf(levels),
      detect: () =>
        answered(() =>
          Effect.sync(() => {
            if (!party.onMachine) return Option.none()
            enter(`111@${id}`)
            return Option.some({ identity: identity(), source: "env" })
          }),
        ),
      signIn: (_method, _fields, { pins }) =>
        Stream.fromEffect(
          answered(() =>
            Effect.sync(() => {
              enter(pins["account"] ?? `111@${id}`)
              return {
                _tag: "SignedIn" as const,
                identity: before ? identity() : identityAt(party.who, {}),
              }
            }),
          ),
        ),
      targets: (level) =>
        answered(() =>
          Effect.succeed(
            (level === "account" ? [`111@${id}`, `222@${id}`] : ["Admin", "ReadOnly"]).map(
              (each) => ({ id: each, name: each }),
            ),
          ),
        ),
      select: ({ account }) =>
        answered(() =>
          Effect.suspend(() => {
            if (!party.signedIn) return Effect.fail(notSignedIn)
            party.account = account ?? party.account
            return Effect.succeed(identity())
          }),
        ),
      env: answered(() =>
        Effect.suspend(() =>
          party.signedIn ? Effect.succeed(envOf(party.account)) : Effect.fail(notSignedIn),
        ),
      ),
      signOut: answered(() =>
        Effect.sync(() => {
          party.signedIn = false
          party.onMachine = false
          party.signedOut = party.actsAlone
        }),
      ),
    }
  }

  const calls: ProviderCall[] = []
  return Effect.gen(function* () {
    const { person, session, save } = yield* openSession
    const engine = yield* Engine
    const pending: Pending[] = []
    const events: Array<readonly [string, unknown]> = []
    yield* Effect.forkScoped(
      Stream.runForEach(engine.events({ session }), ({ event }) =>
        Effect.sync(() => {
          if (event._tag === "CredentialChanged") events.push([event.block, event.state])
        }),
      ),
    )

    const onlyOwn = (id: string, what: string, shown: unknown) => {
      if (JSON.stringify(shown ?? null).includes(`@${otherOf(id as Id)}`))
        report(`${what} of ${id} holds the other's: ${JSON.stringify(shown)}`)
    }
    const stateOf = (id: Id) =>
      person.GetBlock({ session, block: blockId(id) }).pipe(
        Effect.map((view) => {
          onlyOwn(id, "the view", view)
          return asCredential(view).credential?._tag ?? "Blocked"
        }),
        Effect.catch(() => Effect.succeed("Blocked" as const)),
        Effect.catchDefect((defect) => {
          report(`GetBlock died: ${String(defect)}`)
          return Effect.succeed("Blocked" as const)
        }),
      )

    const look = Effect.gen(function* () {
      for (const [id, state] of events.splice(0)) {
        onlyOwn(id, "an event", state)
        for (const each of pending)
          if (each.id === id) each.seen.add((state as { _tag: string })._tag)
      }
      for (const each of pending) each.seen.add(yield* stateOf(each.id))
    })

    const finish = Effect.sync(() => {
      for (const each of pending.slice()) {
        const exit = each.fiber.pollUnsafe()
        if (exit === undefined) continue
        pending.splice(pending.indexOf(each), 1)
        if (Exit.isSuccess(exit)) {
          const answer = exit.value as { readonly _tag: string; readonly state?: string }
          counts.add(answer._tag)
          if (answer._tag === "NotAllowed" && !each.seen.has(answer.state!))
            report(
              `${each.what} answered NotAllowed ${answer.state}, seen ${[...each.seen].join()}`,
            )
        } else if (Cause.hasDies(exit.cause))
          report(`${each.what} died: ${Cause.pretty(exit.cause)}`)
        else if (!each.seen.has("Blocked") || !Cause.pretty(exit.cause).includes("UnknownBlock"))
          report(`${each.what} failed: ${Cause.pretty(exit.cause)}`)
      }
    })

    const turns = Effect.gen(function* () {
      for (let turn = 0; turn < 60; turn++) {
        yield* Effect.yieldNow
        yield* look
        yield* finish
      }
    })

    const actionOf = (id: Id, tag: (typeof ANY_ACTION)[number]): CredentialAction => {
      const account = pick([`111@${id}`, `222@${id}`])
      switch (tag) {
        case "SignIn":
          return {
            _tag: tag,
            method: "sso",
            fields: {},
            ...(before ? { targets: { account } } : {}),
          }
        case "ChooseTarget":
          return random() < 0.5
            ? { _tag: tag, level: "account", id: account }
            : { _tag: tag, level: "role", id: pick(["Admin", "ReadOnly"]) }
        case "ChangeTarget":
          return { _tag: tag, level: pick(["account", "role"]) }
        case "Switch":
          return { _tag: tag, level: "account" }
        case "Confirm":
        case "Decline":
        case "Cancel":
        case "CheckAgain":
        case "SignOut":
          return { _tag: tag }
      }
    }

    const act = Effect.gen(function* () {
      const id = pick(IDS)
      const state = yield* stateOf(id)
      const tag =
        random() < 0.15
          ? pick(ANY_ACTION)
          : pick<(typeof ANY_ACTION)[number]>(ACTIONS[state as keyof typeof ACTIONS])
      const action = actionOf(id, tag)
      counts.add(`did ${tag}`)
      done.push(`${id}.${tag}(${state})`)
      parties[id].actsAlone = pending.every((each) => each.id !== id)
      if (!parties[id].actsAlone) parties[id].signedOut = false
      const seen = new Set<string>([state])
      const fiber = yield* Effect.forkChild(
        person.ActOnCredential({ session, block: blockId(id), action }),
      )
      pending.push({ id, what: `${id}.${tag}`, seen, fiber })
    })

    const reload = Effect.gen(function* () {
      const change = pick(["note", "note", "swap", "away", "region"] as const)
      const away = layout.away
      const region = { ...layout.region }
      if (change === "note") {
        const at = pick([0, 1, 2] as const)
        layout.notes[at] = !layout.notes[at]
        done.push(`note${at}`)
      } else if (change === "swap") {
        layout.swapped = !layout.swapped
        done.push("swap")
      } else if (change === "away") {
        layout.away = layout.away === undefined ? pick(IDS) : undefined
        done.push(`away:${layout.away}`)
      } else {
        const id = pick(IDS)
        layout.region[id] = !layout.region[id]
        if (pending.some((each) => each.id === id)) parties[id].actsAlone = false
        done.push(`region:${id}`)
      }
      counts.add(`did ${change}`)
      const startsOver = (id: Id) => layout.away !== away || layout.region[id] !== region[id]
      for (const each of pending) if (startsOver(each.id)) each.seen.add("Blocked")
      const saved = yield* Effect.forkChild(Effect.exit(save(page())))
      yield* turns
      const exit = yield* Fiber.join(saved)
      if (Exit.isFailure(exit)) report(`the Reload failed: ${Cause.pretty(exit.cause)}`)
    })

    for (let step = 0; step < steps && wrong.length === 0; step++) {
      const what = pick([
        "act",
        "act",
        "act",
        "act",
        "act",
        "reload",
        "reload",
        "open",
        "answers",
        "time",
      ] as const)
      if (what === "act") yield* act
      else if (what === "reload") yield* reload
      else if (what === "open") {
        counts.add("did open")
        done.push("open")
        const gate = held.shift()
        if (gate !== undefined) yield* Deferred.succeed(gate, undefined)
      } else if (what === "answers") {
        late = !late
        counts.add("did answers")
        done.push(late ? "late" : "now")
      } else {
        counts.add("did time")
        done.push("time")
        yield* TestClock.adjust(pick([1_000, 31_000, 660_000]))
      }
      yield* turns
      for (const id of IDS) {
        const state = yield* stateOf(id)
        if (parties[id].signedOut && state === "Ready") report(`${id} is Ready after its signOut`)
      }
    }

    late = false
    for (let round = 0; round < 10 && pending.length > 0 && wrong.length === 0; round++) {
      for (const gate of held.splice(0)) yield* Deferred.succeed(gate, undefined)
      yield* TestClock.adjust(660_000)
      yield* turns
    }
    if (pending.length > 0 && wrong.length === 0)
      report(`never answered: ${pending.map((each) => each.what).join()}`)
    return { wrong, counts }
  }).pipe(Effect.scoped, Effect.provide(layersOf(page(), script, calls)))
}

const ORDERS = 40

describe("two sign-ins that Reloads move, in random order", () => {
  it(
    "answer and show each only for itself",
    async () => {
      const wrong: string[] = []
      const counts = new Set<string>()
      for (let seed = 0; seed < ORDERS; seed++) {
        const order = await Effect.runPromise(runOrder(seed))
        wrong.push(...order.wrong.slice(0, 1))
        for (const each of order.counts) counts.add(each)
      }
      expect(wrong).toEqual([])
      const expected = ["Accepted", "NotAllowed", "NotOffered"].concat(
        ANY_ACTION.map((action) => `did ${action}`),
        ["note", "swap", "away", "region", "open", "answers", "time"].map((step) => `did ${step}`),
      )
      expect(expected.filter((each) => !counts.has(each))).toEqual([])
    },
    ORDERS * 5_000,
  )
})
