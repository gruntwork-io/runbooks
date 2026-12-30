import { describe, expect, it } from "bun:test"
import { Clock, DateTime, Deferred, Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, CredentialError, type SuggestList } from "@runbooks/blocks-core/contract"
import { type CredentialAction, EXPIRY_WARNING_MILLIS } from "../credential/lifecycle.ts"
import type { Identity, Level, ProviderInfo } from "../credential/provider.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { settle } from "../test-utils/settle.ts"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential } from "../test-utils/views.ts"
import { PROVIDER_CALL_TIMEOUT_MILLIS } from "./credentials.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"
import type { SuggestReply } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const PEOPLE = ["ada", "bob", "cyd"]
const ACCOUNTS = ["111", "222", "333"]
const SPLIT = "/"

const LISTS: { readonly [list: string]: SuggestList } = {
  account: { from: "targets" },
  role: { from: "targets", under: "account" },
  region: { from: "choices", under: "account" },
}

const afterSignIn = (name: string, label: string): Level => ({ name, label, chosen: "afterSignIn" })

const CHOSEN_AFTER = [afterSignIn("account", "Account"), afterSignIn("role", "Role")]
const CHOSEN_BEFORE: ReadonlyArray<Level> = [
  { name: "account", label: "Account", chosen: "beforeSignIn" },
]

const registry = {
  ...TOY_REGISTRY,
  CloudLogin: {
    ...TOY_REGISTRY.CloudLogin,
    envNames: ["CLOUD_TOKEN"],
    outputs: () => ({ principal: { sensitive: false }, account: { sensitive: false } }),
    request: (props: Parameters<typeof TOY_REGISTRY.CloudLogin.request>[0]) => ({
      ...TOY_REGISTRY.CloudLogin.request(props),
      levels: { account: { look: { label: "Account" } } },
    }),
    suggests: () => ({ lists: LISTS }),
  },
}

const field = (name: string, list: string, parent?: string) => ({
  name,
  type: "string",
  suggest: { provider: "cloud", list, value: "id", ...(parent === undefined ? {} : { parent }) },
})

const FIELDS = {
  Account: "account",
  Role: "role",
  RoleOf: "role",
  RoleHere: "role",
  Region: "region",
} as const
type FieldName = keyof typeof FIELDS
const FIELD_NAMES = Object.keys(FIELDS) as ReadonlyArray<FieldName>

const pageOf = (words = "") => `${words}<CloudLogin id="other" detect={false} />

<CloudLogin id="cloud" />

<Run id="uses" command="true" awsAuthId="cloud" />

<Form id="form" suggestFrom={["cloud"]}>

\`\`\`yaml
${JSON.stringify([
  field("Account", "account"),
  field("Role", "role"),
  field("RoleOf", "role", "{{ .Account }}"),
  field("RoleHere", "role", "{{ .outputs.cloud.account }}"),
  field("Region", "region"),
])}
\`\`\`

</Form>
`

/** What a login's lists and refusals carry, to tell whose they are. */
interface Mark {
  readonly list: string
  readonly parent: string
  readonly who: string
  readonly account: string
  readonly login: number
}

const textOf = ({ list, parent, who, account, login }: Mark) =>
  [list, parent, who, account, login].join(SPLIT)

const markIn = (text: string): Mark => {
  const [list = "", parent = "", who = "", account = "", login = ""] = text.split(SPLIT)
  return { list, parent, who, account, login: Number(login) }
}

type Answers = "now" | "late" | "never" | "refuses" | "saysExpired"

interface World {
  readonly levels: ReadonlyArray<Level>
  logins: number
  next: string
  comesBack: "same" | "other" | "none"
  lost: boolean
  answers: Answers
  readonly askedToSignIn: Set<number>
  readonly late: Array<Deferred.Deferred<void>>
}

const cloudIn = (world: World) => (): ScriptedProvider => {
  let login: { who: string; account: string; at: number } | undefined
  const enter = (who: string, account: string): Identity => {
    world.logins += 1
    login = { who, account, at: world.logins }
    return identity()
  }
  const identity = (): Identity => ({
    principal: login?.who ?? "",
    kind: "user",
    method: "sso",
    targets: {
      account: { id: login?.account ?? "", name: login?.account ?? "" },
      ...(world.levels === CHOSEN_AFTER ? { role: { id: "Admin", name: "Admin" } } : {}),
    },
  })
  const listed = (list: string, parent: Option.Option<string>) =>
    Effect.gen(function* () {
      const at = login
      if (at === undefined) {
        world.askedToSignIn.add(world.logins)
        return yield* new CredentialError({ kind: "notSignedIn", message: "no login" })
      }
      const text = textOf({
        list,
        parent: Option.getOrElse(parent, () => "-"),
        who: at.who,
        account: at.account,
        login: at.at,
      })
      const { answers } = world
      if (answers === "never") return yield* Effect.never
      if (answers === "late") {
        const gate = Deferred.makeUnsafe<void>()
        world.late.push(gate)
        yield* Deferred.await(gate)
      }
      if (answers === "refuses")
        return yield* new CredentialError({ kind: "network", message: text })
      if (answers === "saysExpired") {
        world.askedToSignIn.add(at.at)
        return yield* new CredentialError({ kind: "expired", message: text })
      }
      return text
    })
  const info: ProviderInfo = {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: world.levels,
    sources: ["env"],
    requirements: [],
    names: ["CLOUD_TOKEN", "principal", "account"],
    choiceLists: ["region"],
  }
  return {
    info,
    detect: ([source]) =>
      Effect.sync(() => {
        if (source?.kind !== "values") return Option.none()
        const { principal, account } = source.values
        if (world.comesBack === "none" || principal === undefined || account === undefined)
          return Option.none()
        const who = world.comesBack === "same" ? Redacted.value(principal.value) : world.next
        return Option.some({
          identity: enter(who, Redacted.value(account.value)),
          source: "sso",
        })
      }),
    signIn: (_method, _fields, { pins }) =>
      Stream.fromEffect(
        Effect.sync(() => {
          const signedIn = enter(world.next, pins["account"] ?? "111")
          return {
            _tag: "SignedIn" as const,
            identity: world.levels === CHOSEN_AFTER ? { ...signedIn, targets: {} } : signedIn,
          }
        }),
      ),
    targets: (level, parent, typed) =>
      level === "account" && (login === undefined || Option.isSome(typed))
        ? Effect.succeed(
            ACCOUNTS.map((id) => ({ id, name: id })).slice(0, Option.isSome(typed) ? 1 : 3),
          )
        : Effect.map(listed(level, parent), (text) => [
            { id: text, name: text },
            ...(level === "account" ? ACCOUNTS : ["Admin"]).map((id) => ({ id, name: id })),
          ]),
    choices: (list, parent) =>
      Effect.map(listed(list, parent), (text) => [{ value: text, label: text }]),
    select: ({ account }) =>
      Effect.suspend(() => {
        if (login === undefined)
          return Effect.fail(new CredentialError({ kind: "notSignedIn", message: "no login" }))
        if (account != null && account !== login.account) {
          world.logins += 1
          login = { ...login, account, at: world.logins }
        }
        return Effect.succeed(identity())
      }),
    env: Effect.gen(function* () {
      if (world.lost) {
        world.lost = false
        login = undefined
      }
      if (login === undefined)
        return yield* new CredentialError({ kind: "notSignedIn", message: "no login" })
      const now = yield* Clock.currentTimeMillis
      return {
        values: Object.entries({ principal: login.who, account: login.account }).map(
          ([name, value]) => ({
            name,
            value: Redacted.make(value),
            sensitive: false,
            to: ["output" as const],
            file: false,
          }),
        ),
        expiresAt: Option.some(DateTime.makeUnsafe(now + EXPIRY_WARNING_MILLIS + 600_000)),
      }
    }),
    signOut: Effect.sync(() => {
      login = undefined
    }),
  }
}

const NOT_READ = ["The list was not read.", "The credential provider did not answer."]

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

interface SignedInAs {
  readonly who: string
  readonly account: string
}

interface Told {
  readonly name: FieldName
  readonly reply: SuggestReply
}

const wrongIn = (
  { name, reply }: Told,
  ready: ReadonlyArray<SignedInAs>,
  out: boolean,
  askedToSignIn: ReadonlySet<number>,
  since: number,
): string | undefined => {
  const fits = (text: string) => {
    const mark = markIn(text)
    return (
      mark.list === FIELDS[name] &&
      ready.some(
        ({ who, account }) =>
          mark.who === who &&
          (name !== "Region" || mark.account === account) &&
          ((name !== "Role" && name !== "RoleHere") || mark.parent === account),
      )
    )
  }
  switch (reply._tag) {
    case "Items": {
      const [own] = reply.items.filter(({ value }) => value.includes(SPLIT))
      return own === undefined || fits(own.value) ? undefined : `list of ${own.value}`
    }
    case "Unavailable":
      if (NOT_READ.includes(reply.message)) return undefined
      return fits(reply.message) && markIn(reply.message).login >= since
        ? undefined
        : `refusal of ${reply.message}`
    case "SignIn":
      return !out && ![...askedToSignIn].some((login) => login >= since)
        ? "sign-in it already has"
        : undefined
    case "Waiting":
    case "NotOffered":
      return undefined
  }
}

const runOrder = (seed: number, steps = 40) =>
  Effect.gen(function* () {
    const random = seededBy(seed)
    const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
    const world: World = {
      levels: seed % 2 === 0 ? CHOSEN_AFTER : CHOSEN_BEFORE,
      logins: 0,
      next: "ada",
      comesBack: "same",
      lost: false,
      answers: "now",
      askedToSignIn: new Set(),
      late: [],
    }
    const counts: Record<string, number> = {}
    const done: string[] = []
    const wrong: string[] = []
    yield* Effect.gen(function* () {
      const person = yield* makeInProcessClient("person")
      const files = yield* FileSystem
      const reloads = yield* RunbookReloads
      const open = Effect.gen(function* () {
        const opened = yield* person.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") return yield* Effect.die(new Error(JSON.stringify(opened)))
        const { session, trust } = opened.session
        yield* person.TrustSession({ session, hash: trust.hash })
        return session
      })
      let session = yield* open
      const cloud = () => ({ session, block: blockId("cloud") })
      const credential = Effect.suspend(() =>
        Effect.map(person.GetBlock(cloud()), (view) => asCredential(view).credential),
      )
      const signedInAs = Effect.map(credential, (at): SignedInAs | undefined =>
        at?._tag === "Ready"
          ? { who: at.identity.principal, account: at.identity.targets["account"]?.id ?? "" }
          : undefined,
      ).pipe(Effect.orElseSucceed(() => undefined))
      const told: Told[] = []
      const count = (what: string) => {
        counts[what] = (counts[what] ?? 0) + 1
      }
      const ask = (name: FieldName, query: string, refresh: boolean) =>
        Effect.suspend(() =>
          person.Suggest({
            session,
            block: blockId("form"),
            field: name,
            query,
            ...(refresh ? { refresh: true as const } : {}),
          }),
        ).pipe(
          Effect.match({
            onSuccess: (reply) => {
              told.push({ name, reply })
              count(reply._tag)
            },
            onFailure: (error) => count("reason" in error ? String(error.reason) : error._tag),
          }),
        )
      const act = (action: CredentialAction) =>
        Effect.suspend(() => person.ActOnCredential({ ...cloud(), action }))
      const signIn = Effect.sync(() => {
        world.next = pick(PEOPLE)
      }).pipe(
        Effect.andThen(() =>
          act({
            _tag: "SignIn",
            method: "sso",
            fields: {},
            ...(world.levels === CHOSEN_BEFORE ? { targets: { account: pick(ACCOUNTS) } } : {}),
          }),
        ),
      )
      const advance = Effect.gen(function* () {
        const at = yield* credential
        if (at?._tag === "SignedOut" || at?._tag === "Switching") return yield* signIn
        if (at?._tag !== "ChoosingTarget") return undefined
        return yield* act({
          _tag: "ChooseTarget",
          level: at.level.name,
          id: at.level.name === "account" ? pick(ACCOUNTS) : "Admin",
        })
      })
      const events: Readonly<Record<string, Effect.Effect<unknown, unknown>>> = {
        advance,
        advanceMore: advance,
        advanceStill: advance,
        signOut: act({ _tag: "SignOut" }),
        cancel: act({ _tag: "Cancel" }),
        switch: act({ _tag: "Switch", level: "account" }),
        change: Effect.suspend(() =>
          act({ _tag: "ChangeTarget", level: pick(["account", "role"]) }),
        ),
        changeTo: Effect.suspend(() =>
          act({ _tag: "ChooseTarget", level: "account", id: pick(ACCOUNTS) }),
        ),
        checkAgain: act({ _tag: "CheckAgain" }),
        lose: Effect.suspend(() => {
          world.lost = true
          world.comesBack = pick(["same", "same", "other", "none"] as const)
          world.next = pick(PEOPLE)
          return act({ _tag: "CheckAgain" })
        }),
        loseInRun: Effect.suspend(() => {
          world.lost = true
          world.comesBack = pick(["same", "other"] as const)
          world.next = pick(PEOPLE)
          return person.RunBlock({ session, block: blockId("uses") })
        }),
        resetBlock: Effect.suspend(() => person.ResetBlock(cloud())),
        startOver: Effect.gen(function* () {
          const again = yield* person.ResetSession({ session })
          if (again._tag !== "Opened") return
          ;({ session } = again.session)
          yield* person.TrustSession({ session, hash: again.session.trust.hash })
        }),
        reopen: Effect.gen(function* () {
          world.comesBack = pick(["same", "other", "none"] as const)
          world.next = pick(PEOPLE)
          yield* person.CloseSession({ session })
          session = yield* open
        }),
        reload: Effect.gen(function* () {
          yield* files.writeFile(RUNBOOK, pageOf(pick(["", "Words.\n\n", "More.\n\n"])))
          yield* reloads.reload(session, "read", "watcher")
        }),
        typeAccount: Effect.suspend(() =>
          person.SetValues({
            session,
            block: blockId("form"),
            values: { Account: pick(ACCOUNTS) },
          }),
        ),
        answers: Effect.sync(() => {
          world.answers = pick(["now", "now", "late", "late", "never", "refuses", "saysExpired"])
        }),
        release: Effect.gen(function* () {
          for (const gate of world.late.splice(0)) yield* Deferred.succeed(gate, undefined)
        }),
        time: Effect.suspend(() => TestClock.adjust(pick([1_000, 31_000, 140_000, 660_000]))),
      }
      const names = Object.keys(events)
      const check = (
        step: string,
        ready: ReadonlyArray<SignedInAs>,
        out: boolean,
        since: number,
      ) => {
        for (const one of told.splice(0)) {
          const why = wrongIn(one, ready, out, world.askedToSignIn, since)
          if (why !== undefined)
            wrong.push(`${step}: ${one.name} got ${why}, signed in as ${JSON.stringify(ready)}`)
        }
      }
      for (let step = 0; step < steps; step++) {
        const event = (yield* signedInAs) === undefined && random() < 0.6 ? "advance" : pick(names)
        const seen: SignedInAs[] = []
        let since = world.logins
        let out = false
        const look = Effect.map(signedInAs, (at) => {
          if (at === undefined) out = true
          else if (!seen.some((one) => one.who === at.who && one.account === at.account))
            seen.push(at)
        })
        yield* look
        const asked = pick(FIELD_NAMES)
        if (random() < 0.5) yield* Effect.forkChild(ask(asked, pick(["", "1"]), random() < 0.2))
        yield* Effect.forkChild(Effect.exit(events[event]!))
        for (let turn = 0; turn < 60; turn++) {
          yield* Effect.yieldNow
          yield* look
        }
        const at = yield* Effect.orElseSucceed(credential, () => undefined)
        done.push(`${event}>${at?._tag}`)
        check(done.join(" "), seen, out, since)
        since = world.logins
        const now = yield* signedInAs
        yield* Effect.forkChild(ask(pick(FIELD_NAMES), "", false))
        yield* settle
        const still = yield* signedInAs
        if (JSON.stringify(now) === JSON.stringify(still))
          check(
            `${done.join(" ")} (after)`,
            now === undefined ? [] : [now],
            now === undefined,
            since,
          )
        else told.splice(0)
      }
      world.answers = "now"
      yield* Effect.forEach(world.late.splice(0), (gate) => Deferred.succeed(gate, undefined))
      yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS)
      yield* settle
      const last = yield* signedInAs
      const since = world.logins
      told.splice(0)
      yield* ask("Region", "", true)
      if (last !== undefined) {
        expect(told.map(({ reply }) => reply._tag)).toEqual(["Items"])
        check(`${done.join(" ")} (at the end)`, [last], false, since)
      }
    }).pipe(
      Effect.provide(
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
          Layer.provide(testCredentialProviders({ cloud: cloudIn(world) }, [])),
          Layer.provide(testSessionStore()),
          Layer.provideMerge(makeTestFileSystem({ [RUNBOOK]: pageOf() })),
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    )
    return { wrong, counts, done }
  }).pipe(Effect.scoped)

const ORDERS = Number(process.env["SUGGEST_ORDERS"] ?? 40)

describe("whose list a field suggests from", () => {
  it(
    "is the login's that is signed in, whatever order logins come, go and are lost in while lists are read",
    async () => {
      const total: Record<string, number> = {}
      const wrong: string[] = []
      for (let seed = 0; seed < ORDERS; seed++) {
        const order = await Effect.runPromise(runOrder(seed))
        for (const [what, times] of Object.entries(order.counts))
          total[what] = (total[what] ?? 0) + times
        if (order.wrong[0] !== undefined) wrong.push(`order ${seed}: ${order.wrong[0]}`)
      }
      expect(wrong).toEqual([])
      for (const answer of ["Items", "SignIn", "Unavailable", "Waiting", "tookTooLong"])
        expect({ answer, given: (total[answer] ?? 0) > 0 }).toEqual({ answer, given: true })
    },
    ORDERS * 5_000,
  )
})
