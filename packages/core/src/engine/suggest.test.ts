import { describe, expect, it } from "bun:test"
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  References,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  CredentialError,
  type CredentialErrorKind,
  defineTask,
  type SuggestList,
} from "@runbooks/blocks-core/contract"
import { type CredentialAction, EXPIRY_WARNING_MILLIS } from "../credential/lifecycle.ts"
import {
  CHOICE_PARENT_TOO_LONG,
  type CredentialEnv,
  type Identity,
  MAX_CHOICE_PARENT,
  type ProviderInfo,
  type Target,
} from "../credential/provider.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential, asForm, statusOf } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { hold } from "./held.ts"
import { makeInProcessClient } from "./inProcess.ts"
import {
  type BlockView,
  type EngineClient,
  type FieldView,
  Forbidden,
  LIMITS,
  SuggestRefused,
} from "./protocol.ts"
import { type Login, makeSuggestions } from "./suggestions.ts"

const RUNBOOK = "/rb/runbook.mdx"
const SECRET = "key-SECRET-0001"
const blockId = Schema.decodeSync(BlockId)

const SIGN_IN = { _tag: "SignIn" as const, block: blockId("cloud") }

const LISTS: { readonly [list: string]: SuggestList } = {
  account: { from: "targets", current: { id: "account", name: "accountName" } },
  role: { from: "targets", under: "account" },
  team: { from: "targets" },
  region: { from: "choices", under: "account" },
  zone: { from: "choices", under: "region" },
}

const keys = defineTask({
  name: "Keys",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ secretKey: { sensitive: true } }),
  paths: () => ({}),
  run: () => Stream.make({ _tag: "Output" as const, key: "secretKey", value: SECRET }),
  instruction: () => [],
})

const registry = {
  ...TOY_REGISTRY,
  Keys: keys,
  CloudLogin: {
    ...TOY_REGISTRY.CloudLogin,
    envNames: ["CLOUD_TOKEN"],
    outputs: () => ({
      principal: { sensitive: false },
      account: { sensitive: false },
      accountName: { sensitive: false },
    }),
    suggests: () => ({ lists: LISTS, principal: "principal" }),
  },
}

const INFO: ProviderInfo = {
  methods: [{ name: "sso", label: "SSO", fields: [] }],
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn" },
  ],
  sources: [],
  requirements: [],
  names: ["CLOUD_TOKEN", "principal", "account"],
  choiceLists: ["region", "zone"],
}

const ACCOUNTS: ReadonlyArray<Target> = [
  { id: "111", name: "production" },
  { id: "222", name: "staging" },
]

const identityAt = (account: string, principal = "ada@example.com"): Identity => ({
  principal,
  kind: "user",
  method: "sso",
  targets: {
    account: ACCOUNTS.find(({ id }) => id === account) ?? { id: account, name: account },
    role: { id: "Admin", name: "Admin" },
  },
})

const envOf = (values: Readonly<Record<string, string>>, expiresAt?: number): CredentialEnv => ({
  values: Object.entries(values).map(([name, value]) => ({
    name,
    value: Redacted.make(value),
    sensitive: false,
    to: ["output" as const],
    file: false,
  })),
  expiresAt: Option.map(Option.fromUndefinedOr(expiresAt), (at) => DateTime.makeUnsafe(at)),
})

const refusal = (kind: CredentialErrorKind, message = `the cloud said ${kind}`) =>
  Effect.fail(new CredentialError({ kind, message }))

const signedInAt = (account: string, principal?: string): ScriptedProvider => ({
  info: INFO,
  signIn: () =>
    Stream.make({ _tag: "SignedIn" as const, identity: identityAt(account, principal) }),
  targets: (level) =>
    Effect.succeed(
      level === "account"
        ? ACCOUNTS
        : [
            { id: "Admin", name: "Admin" },
            { id: "ReadOnly", name: "Read only" },
          ],
    ),
  select: ({ account: to }) => Effect.succeed(identityAt(to ?? "111", principal)),
  choices: (list) =>
    Effect.succeed([
      { value: `${list}-1`, label: `${list} one`, detail: "(EU) one" },
      { value: `${list}-2`, label: `${list} two` },
    ]),
  env: Effect.succeed(envOf({ principal: principal ?? "ada@example.com", account })),
})

const suggests = (list: string, more: Readonly<Record<string, string>> = {}) => ({
  provider: "cloud",
  list,
  value: "id",
  ...more,
})

const FIELDS = [
  { name: "Plain", type: "string" },
  { name: "Account", type: "string", suggest: suggests("account") },
  { name: "AccountName", type: "string", suggest: suggests("account", { value: "name" }) },
  { name: "Role", type: "string", suggest: suggests("role") },
  { name: "RoleOf", type: "string", suggest: suggests("role", { parent: "{{ .Account }}" }) },
  { name: "Team", type: "string", suggest: suggests("team") },
  { name: "Region", type: "string", suggest: suggests("region") },
  { name: "Regions", type: "list", suggest: suggests("region", { value: "name" }) },
  { name: "Zone", type: "string", suggest: suggests("zone", { parent: "{{ .Region }}" }) },
  { name: "Elsewhere", type: "string", suggest: { ...suggests("account"), provider: "other" } },
  { name: "Who", type: "string", suggest: suggests("principal") },
  { name: "Locked", type: "string", locked: true, suggest: suggests("account") },
  {
    name: "RoleOfName",
    type: "string",
    suggest: suggests("role", { parent: "{{ .AccountName }}" }),
  },
]

const pageOf = (fields: ReadonlyArray<object>) => `<CloudLogin id="cloud" detect={false} />

<Keys id="keys" />

<Form id="form" suggestFrom={["cloud"]}>

\`\`\`yaml
${JSON.stringify(fields)}
\`\`\`

</Form>
`
const PAGE = pageOf(FIELDS)

interface Page {
  readonly calls: ReadonlyArray<ProviderCall>
  readonly trust: Effect.Effect<unknown, unknown>
  readonly close: Effect.Effect<unknown, unknown>
  readonly field: (name: string, as?: "agent") => Effect.Effect<FieldView, unknown>
  readonly block: (id: string, as?: "agent") => Effect.Effect<unknown, unknown>
  readonly asks: (field: string, query?: string, block?: string, more?: { refresh: true }) => Asked
  readonly save: (text: string) => Effect.Effect<unknown, unknown>
  readonly type: (
    values: Readonly<Record<string, string>>,
    as?: "agent",
    block?: string,
  ) => Effect.Effect<unknown, unknown>
  readonly run: (id: string) => Effect.Effect<unknown, unknown>
  readonly act: (action: CredentialAction, signIn?: string) => Effect.Effect<unknown, unknown>
  readonly until: (tag: string, signIn?: string) => Effect.Effect<void, unknown>
  readonly signIn: Effect.Effect<void, unknown>
  readonly signInFromKeys: (signIn?: string) => Effect.Effect<void, unknown>
}

type Asked = ReturnType<EngineClient["Suggest"]>

const withPage = <A, E>(
  script: ScriptedProvider,
  use: (page: Page) => Effect.Effect<A, E>,
  options: {
    readonly page?: string
    readonly registry?: typeof registry
    readonly instructionMode?: true
    readonly as?: "agent"
  } = {},
): Promise<A> => {
  const calls: ProviderCall[] = []
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const opened = yield* person.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        const files = yield* FileSystem
        const reloads = yield* RunbookReloads
        const act = (action: CredentialAction, signIn = "cloud") =>
          person.ActOnCredential({ session, block: blockId(signIn), action })
        const until = (tag: string, signIn = "cloud") =>
          Effect.gen(function* () {
            for (let look = 0; look < 100; look++) {
              const view = yield* person.GetBlock({ session, block: blockId(signIn) })
              const { credential } = asCredential(view)
              if (credential?._tag === tag) return
              yield* settle
            }
            throw new Error(`the sign-in never came to ${tag}`)
          })
        return yield* use({
          calls,
          trust: person.TrustSession({ session, hash: trust.hash }),
          close: person.CloseSession({ session }),
          block: (id, as) =>
            (as === "agent" ? agent : person).GetBlock({ session, block: blockId(id) }),
          field: (name, as) =>
            Effect.gen(function* () {
              const view = yield* (as === "agent" ? agent : person).GetBlock({
                session,
                block: blockId("form"),
              })
              const shown = asForm(view).fields?.find((each) => each.name === name)
              if (shown === undefined) throw new Error(`the form shows no ${name}`)
              return shown
            }),
          asks: (field, query = "", block = "form", more) =>
            (options.as === "agent" ? agent : person).Suggest({
              session,
              block: blockId(block),
              field,
              query,
              ...more,
            }),
          save: (text) =>
            Effect.gen(function* () {
              yield* files.writeFile(RUNBOOK, text)
              return yield* reloads.reload(session, "read", "watcher")
            }),
          type: (values, as, block = "form") =>
            (as === "agent" ? agent : person).SetValues({
              session,
              block: blockId(block),
              values,
            }),
          run: (id) => person.RunBlock({ session, block: blockId(id) }),
          act,
          until,
          signIn: Effect.gen(function* () {
            yield* person.TrustSession({ session, hash: trust.hash })
            yield* until("SignedOut")
            yield* act({ _tag: "SignIn", method: "sso", fields: {} })
            yield* until("Ready")
          }),
          signInFromKeys: (signIn) =>
            Effect.gen(function* () {
              yield* person.TrustSession({ session, hash: trust.hash })
              yield* person.RunBlock({ session, block: blockId("keys") })
              yield* until("Found", signIn)
              yield* act({ _tag: "Confirm" }, signIn)
              yield* until("Ready", signIn)
            }),
        })
      }).pipe(
        Effect.provide(
          EngineHandlers.pipe(
            Layer.provideMerge(
              Engine.layer({
                registry: options.registry ?? registry,
                appVersion: "0.36.0",
                workingFolders: "/work",
                stateFolders: "/state",
                processEnvironment: {},
              }),
            ),
            Layer.provideMerge(
              testSettingsStore({
                agentAccess: true,
                ...(options.instructionMode === undefined ? {} : { instructionMode: true }),
              }),
            ),
            Layer.provideMerge(makeTestBoilerplate()),
            Layer.provideMerge(makeTestGitClient()),
            Layer.provide(testCredentialProviders({ cloud: () => script }, calls)),
            Layer.provide(testSessionStore()),
            Layer.provideMerge(makeTestFileSystem({ [RUNBOOK]: options.page ?? PAGE })),
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    ),
  )
}

const listCalls = (calls: ReadonlyArray<ProviderCall>) =>
  calls.flatMap(({ method, args }) =>
    method === "targets" || method === "choices"
      ? [[method, args[0], Option.getOrNull(args[1] as Option.Option<string>)]]
      : [],
  )

const items = (...of: ReadonlyArray<readonly [value: string, label: string, detail?: string]>) => ({
  _tag: "Items" as const,
  items: of.map(([value, label, detail]) => ({
    value,
    label,
    ...(detail === undefined ? {} : { detail }),
  })),
  more: false,
})

describe("what a field suggests from a sign-in", () => {
  it("lists a level's targets, and gives the field the id or the name, as the author asks", () =>
    withPage(signedInAt("111"), ({ asks, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        expect(yield* asks("Account")).toEqual(
          items(["111", "production", "111"], ["222", "staging", "222"]),
        )
        expect(yield* asks("AccountName")).toEqual(
          items(["production", "production", "111"], ["staging", "staging", "222"]),
        )
      }),
    ))

  it("lists a level under the login's own target, or under the parent the author names", () =>
    withPage(signedInAt("111"), ({ asks, calls, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        yield* asks("Role")
        expect(yield* asks("RoleOf")).toEqual({ _tag: "Waiting", on: ["Account"] })
        yield* type({ Account: "222" })
        yield* asks("RoleOf")
        expect(listCalls(calls)).toEqual([
          ["targets", "role", "111"],
          ["targets", "role", "222"],
        ])
      }),
    ))

  it("waits under a parent that fails its field's check, or holds no text", () =>
    withPage(
      signedInAt("111"),
      ({ asks, calls, signIn, type }) =>
        Effect.gen(function* () {
          yield* signIn
          yield* type({ Account: "staging" })
          expect(yield* asks("RoleOfAccount")).toEqual({ _tag: "Waiting", on: ["Account"] })
          expect(yield* asks("RoleOfBlank")).toEqual({ _tag: "Waiting", on: ["Blank"] })
          expect(listCalls(calls)).toEqual([])
        }),
      {
        page: pageOf([
          {
            name: "Account",
            type: "string",
            validations: [{ kind: "regex", pattern: "^[0-9]+$" }],
          },
          {
            name: "RoleOfAccount",
            type: "string",
            suggest: suggests("role", { parent: "{{ .Account }}" }),
          },
          { name: "Blank", type: "string", default: "" },
          {
            name: "RoleOfBlank",
            type: "string",
            suggest: suggests("role", { parent: "{{ .Blank }}" }),
          },
        ]),
      },
    ))

  it("reads a typed parent without the spaces around it, one list for either spelling, and waits under a blank one", () =>
    withPage(signedInAt("111"), ({ asks, calls, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        const longest = "x".repeat(MAX_CHOICE_PARENT)
        for (const [typed, parent] of [
          [" 222 ", "222"],
          ["222", "222"],
          [`\t${longest} `, longest],
        ] as const) {
          yield* type({ Account: typed, Region: typed })
          for (const field of ["RoleOf", "Zone"])
            expect(yield* asks(field)).toMatchObject({ _tag: "Items" })
          expect(listCalls(calls).slice(-2)).toEqual([
            ["targets", "role", parent],
            ["choices", "zone", parent],
          ])
        }
        expect(listCalls(calls)).toHaveLength(4)
        yield* type({ Account: "  ", Region: "\t" })
        expect(yield* asks("RoleOf")).toEqual({ _tag: "Waiting", on: ["Account"] })
        expect(yield* asks("Zone")).toEqual({ _tag: "Waiting", on: ["Region"] })
        expect(listCalls(calls)).toHaveLength(4)
      }),
    ))

  it("lists what the provider's own lists hold, a parent sent only where the author names one", () =>
    withPage(signedInAt("111"), ({ asks, calls, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        expect(yield* asks("Region")).toEqual(
          items(["region-1", "region one", "(EU) one"], ["region-2", "region two"]),
        )
        expect(yield* asks("Regions", "two")).toEqual(items(["region two", "region two"]))
        yield* type({ Region: "region-1" })
        yield* asks("Zone")
        expect(listCalls(calls)).toEqual([
          ["choices", "region", null],
          ["choices", "zone", "region-1"],
        ])
      }),
    ))

  it("puts the items a query starts before the others, in any case, and says when more match than it sends", () =>
    withPage(
      {
        ...signedInAt("111"),
        targets: () =>
          Effect.succeed([
            { id: "1", name: "old-Prod" },
            { id: "2", name: "PROD" },
            { id: "prod-3", name: "third" },
            { id: "4", name: "dev" },
            ...Array.from({ length: LIMITS.maxSuggestions }, (_, at) => ({
              id: `x${at}`,
              name: `many-${at}`,
            })),
          ]),
      },
      ({ asks, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Account", " pROd ")).toEqual(
            items(["2", "PROD", "2"], ["prod-3", "third", "prod-3"], ["1", "old-Prod", "1"]),
          )
          expect(yield* asks("Account", "many")).toMatchObject({ more: false })
          const all = yield* asks("Account")
          expect(all).toMatchObject({ more: true })
          expect(all._tag === "Items" && all.items).toHaveLength(LIMITS.maxSuggestions)
          expect(listCalls(calls)).toHaveLength(1)
        }),
    ))

  it("leaves out an item whose text a field would read as a template, and says there are more", () =>
    withPage(
      {
        ...signedInAt("111"),
        targets: () =>
          Effect.succeed([
            { id: "1", name: "{{ .outputs.keys.secretKey }}" },
            { id: "2", name: "a {{ brace" },
          ]),
      },
      ({ asks, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          const names = yield* asks("AccountName")
          expect(names).toEqual({ ...items(["a {{ brace", "a {{ brace", "2"]), more: true })
          expect(yield* asks("Account")).toMatchObject({
            items: [{ value: "1" }, { value: "2" }],
            more: false,
          })
        }),
    ))

  it("cuts a long name and detail it shows, never the value the field takes", () => {
    const long = "x".repeat(10_000)
    const value = "v".repeat(MAX_CHOICE_PARENT)
    return withPage(
      {
        ...signedInAt("111"),
        choices: () => Effect.succeed([{ value, label: `n${long}`, detail: long }]),
      },
      ({ asks, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          const reply = yield* asks("Region")
          const [item] = reply._tag === "Items" ? reply.items : []
          expect(item?.value).toBe(value)
          for (const shown of [item?.label, item?.detail]) {
            expect(shown).toEndWith("…")
            expect(shown?.length).toBeLessThan(1_000)
          }
        }),
    )
  })

  it("leaves out an item whose value a text box would change, or no list could be read under", () => {
    const longest = "\u{1F600}".repeat(MAX_CHOICE_PARENT)
    return withPage(
      {
        ...signedInAt("111"),
        targets: () =>
          Effect.succeed([
            { id: "line\nfeed", name: "lf" },
            { id: "cr", name: "carriage\rreturn" },
            { id: longest, name: "at the limit" },
            { id: `${longest}x`, name: "past it" },
            { id: "short", name: `${longest}x` },
          ]),
      },
      ({ asks, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Account")).toMatchObject({
            items: [{ value: "cr" }, { value: longest }, { value: "short" }],
            more: true,
          })
          expect(yield* asks("AccountName")).toMatchObject({
            items: [{ value: "lf" }, { value: "at the limit" }, { value: "past it" }],
            more: true,
          })
          expect(yield* asks("Account", "lf")).toMatchObject({ items: [], more: true })
        }),
    )
  })

  it("holds no more than the first 5,000 targets, and says there are more", () =>
    withPage(
      {
        ...signedInAt("111"),
        targets: () =>
          Effect.succeed(
            Array.from({ length: 5_001 }, (_, at) => ({ id: `id-${at}`, name: `n-${at}.` })),
          ),
      },
      ({ asks, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Account", "n-4999.")).toMatchObject({
            items: [{ value: "id-4999" }],
            more: true,
          })
          expect(yield* asks("Account", "n-5000.")).toMatchObject({ items: [], more: true })
        }),
    ))
})

describe("a list that isn't there", () => {
  it("says there are more where the provider left targets out, in a list it read and in the one the sign-in chose from", () =>
    withPage(
      {
        ...signedInAt("111"),
        targets: (level) =>
          Effect.succeed(
            level === "account"
              ? Object.assign([...ACCOUNTS], { more: true as const })
              : [{ id: "Admin", name: "Admin" }],
          ),
      },
      ({ act, asks, calls, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Account")).toMatchObject({ _tag: "Items", more: true })
          const chooses = { _tag: "ChooseTarget", level: "account", id: "222" } as const
          yield* act({ _tag: "ChangeTarget", level: "account" })
          yield* until("ChoosingTarget")
          for (const account of [chooses, { ...chooses, id: "111" }]) {
            yield* act(account)
            yield* settle
            yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
            yield* until("Ready")
            const before = listCalls(calls)
            expect(yield* asks("Account")).toMatchObject({ _tag: "Items", more: true })
            expect(yield* asks("Role")).toMatchObject({ _tag: "Items", more: false })
            expect(listCalls(calls)).toEqual(before)
          }
        }),
    ))

  it("says there are more in the list a choice that wants its own sign-in is shown in", () => {
    let listings = 0
    return withPage(
      {
        ...signedInAt("111"),
        info: {
          ...INFO,
          levels: INFO.levels.map((each) =>
            each.name === "account" ? { ...each, reach: true } : each,
          ),
        },
        signIn: () =>
          Stream.make({
            _tag: "SignedIn" as const,
            identity: { ...identityAt("111"), targets: {} },
          }),
        targets: (level, parent) => {
          if (level === "account") {
            listings += 1
            return Effect.succeed(
              listings === 1 ? ACCOUNTS : Object.assign([...ACCOUNTS], { more: true as const }),
            )
          }
          return Option.contains(parent, "222")
            ? Effect.fail(
                new CredentialError({
                  kind: "interactionRequired",
                  message: "Sign in to it.",
                  interaction: { level: "account", id: "222" },
                }),
              )
            : Effect.succeed([{ id: "Admin", name: "Admin" }])
        },
      },
      ({ act, asks, trust, until }) =>
        Effect.gen(function* () {
          yield* trust
          yield* until("SignedOut")
          yield* act({ _tag: "SignIn", method: "sso", fields: {} })
          yield* until("ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "account", id: "222" })
          yield* settle
          expect(listings).toBe(2)
          yield* act({ _tag: "ChooseTarget", level: "account", id: "111" })
          yield* settle
          yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
          yield* until("Ready")
          expect(yield* asks("Account")).toMatchObject({ _tag: "Items", more: true })
          expect(listings).toBe(2)
        }),
    )
  })

  it.each([
    ["account", { account: null }, []],
    ["account", {}, ["account"]],
    ["role", { role: null }, []],
    ["role", {}, ["role"]],
  ] as const)(
    "reads no provider's list, and says why, for a login with none chosen at the level it is read under: %s, %j, %j",
    (level, none, noTarget) => {
      const { [level]: _, ...targets } = identityAt("111").targets
      return withPage(
        {
          ...signedInAt("111"),
          info: { ...INFO, levels: INFO.levels.map((each) => ({ ...each, optional: true })) },
          signIn: () =>
            Stream.make({
              _tag: "SignedIn" as const,
              identity: { ...identityAt("111"), targets: { ...targets, ...none }, noTarget },
            }),
        },
        ({ asks, calls, signIn, type }) =>
          Effect.gen(function* () {
            yield* signIn
            yield* type({ Region: "eu", Account: "111" })
            for (const field of ["Region", "Zone"])
              expect(yield* asks(field)).toMatchObject(
                level === "role"
                  ? { _tag: "Items" }
                  : {
                      _tag: "Unavailable",
                      message: "The sign-in's Account is None, so nothing is listed.",
                    },
              )
            expect(listCalls(calls)).toHaveLength(level === "role" ? 2 : 0)
            for (const field of ["Account", "RoleOf"])
              expect(yield* asks(field)).toMatchObject({ _tag: "Items" })
          }),
      )
    },
  )

  it("reads no level's or provider's list, and holds none, under a typed parent longer than a list takes", () =>
    withPage(signedInAt("111"), ({ asks, calls, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        const under = (length: number) => "\u{1F600}".repeat(length)
        const longest = under(MAX_CHOICE_PARENT)
        yield* type({ Account: longest, Region: longest })
        for (const field of ["RoleOf", "Zone"])
          expect(yield* asks(field)).toMatchObject({ _tag: "Items" })
        const sent = [
          ["targets", "role", longest],
          ["choices", "zone", longest],
        ]
        expect(listCalls(calls)).toEqual(sent)
        const over = under(MAX_CHOICE_PARENT + 1)
        yield* type({ Account: over, Region: over })
        for (const field of ["RoleOf", "Zone"])
          for (const more of [undefined, { refresh: true } as const])
            expect(yield* asks(field, "", "form", more)).toEqual({
              _tag: "Unavailable",
              message: CHOICE_PARENT_TOO_LONG,
            })
        expect(listCalls(calls)).toEqual(sent)
      }),
    ))

  it("is not offered, with no call, where the provider has no such level, no such list, or no lists", async () => {
    await withPage(
      { ...signedInAt("111"), info: { ...INFO, choiceLists: ["zone"] } },
      ({ asks, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Team")).toEqual({ _tag: "NotOffered" })
          expect(yield* asks("Region")).toEqual({ _tag: "NotOffered" })
          expect(listCalls(calls)).toEqual([])
        }),
    )
    const { choices: _, ...without } = signedInAt("111")
    await withPage(without, ({ asks, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        expect(yield* asks("Region")).toEqual({ _tag: "NotOffered" })
      }),
    )
  })

  it("is not offered, before the sign-in too, for who signed in, for a field no one can type in, and under a field that holds a name", () =>
    withPage(signedInAt("111"), ({ asks, calls, signIn, trust }) =>
      Effect.gen(function* () {
        yield* trust
        for (const ready of [Effect.void, signIn]) {
          yield* ready
          for (const field of ["Who", "Locked", "RoleOfName"])
            expect(yield* asks(field)).toEqual({ _tag: "NotOffered" })
        }
        expect(listCalls(calls)).toEqual([])
      }),
    ))

  it("is not offered under a field that holds a name in a form it reads, the last that has the field", async () => {
    const form = (id: string, reads: string, ...fields: ReadonlyArray<object>) =>
      `<Form id="${id}" ${reads} suggestFrom={["cloud"]}>\n\`\`\`yaml\n${JSON.stringify(fields)}\n\`\`\`\n</Form>`
    const above = (value: string) => ({
      name: "Above",
      type: "string",
      suggest: suggests("account", { value }),
    })
    const role = { type: "string", suggest: suggests("role", { parent: "{{ .Above }}" }) }
    const reads = 'inputsId={["ids", "names"]}'
    const pageWith = (...own: ReadonlyArray<object>) =>
      [
        '<CloudLogin id="cloud" detect={false} />\n\n<Keys id="keys" />',
        form("ids", "", above("id")),
        form("names", "", above("name")),
        form("form", reads, { name: "RoleOf", ...role }, ...own),
      ].join("\n\n")
    const answers = (page: string, _tag: string) =>
      withPage(
        signedInAt("111"),
        ({ asks, signIn }) =>
          Effect.gen(function* () {
            yield* signIn
            expect(yield* asks("RoleOf")).toMatchObject({ _tag })
          }),
        { page },
      )
    await answers(pageWith(), "NotOffered")
    await answers(pageWith().replace(reads, 'inputsId={["ids", "names", "ids"]}'), "NotOffered")
    await answers(pageWith(above("id")), "Waiting")
  })

  it("waits for the sign-in, before it and once it is signed out", () =>
    withPage(signedInAt("111"), ({ act, asks, calls, signIn, trust, until }) =>
      Effect.gen(function* () {
        yield* trust
        yield* until("SignedOut")
        expect(yield* asks("Account")).toEqual(SIGN_IN)
        expect(yield* asks("RoleOf")).toEqual(SIGN_IN)
        yield* signIn
        expect(yield* asks("Account")).toMatchObject({ _tag: "Items" })
        yield* act({ _tag: "SignOut" })
        yield* until("SignedOut")
        expect(yield* asks("Account")).toEqual(SIGN_IN)
        expect(listCalls(calls)).toHaveLength(1)
      }),
    ))

  it("is read from the sign-in still, after a reload that moved it down the page", () =>
    withPage(signedInAt("111"), ({ asks, save, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        expect(yield* save(`<Keys id="above" />\n\n${PAGE}`)).toEqual({ _tag: "Reloaded" })
        expect(yield* asks("Account")).toMatchObject({ _tag: "Items" })
      }),
    ))

  it.each(["notSignedIn", "expired"] as const)(
    "asks for the sign-in when the provider answers %s, and leaves the sign-in as it is",
    (kind) =>
      withPage({ ...signedInAt("111"), targets: () => refusal(kind) }, ({ asks, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Account")).toEqual(SIGN_IN)
          yield* settle
          yield* until("Ready")
        }),
      ),
  )

  it("says why the provider refused, without what the sign-in was given, and asks again only once it is asked to or time has passed", () => {
    let refuses = true
    return withPage(
      {
        ...signedInAt("111"),
        choices: () =>
          refuses
            ? refusal("accessDenied", "needs compute.regions.list\u202E, token=abcdefgh12345678")
            : Effect.succeed([{ value: "r", label: "r" }]),
      },
      ({ asks, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          const said = yield* asks("Region")
          expect(said).toEqual({
            _tag: "Unavailable",
            message: "needs compute.regions.list[U+202E], token=[REDACTED]",
          })
          expect(yield* asks("Region", "e")).toEqual(said)
          expect(listCalls(calls)).toHaveLength(1)
          yield* asks("Region", "", "form", { refresh: true })
          expect(listCalls(calls)).toHaveLength(2)
          refuses = false
          yield* TestClock.adjust(29_999)
          expect(yield* asks("Region")).toEqual(said)
          yield* TestClock.adjust(1)
          expect(yield* asks("Region")).toEqual(items(["r", "r"]))
          expect(listCalls(calls)).toHaveLength(3)
        }),
    )
  })

  it("gives the login's own target, and why, where the provider's targets are fixed", () =>
    withPage(
      { ...signedInAt("111"), targets: () => refusal("invalidParams", "the account is fixed") },
      ({ asks, signIn, type }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Account")).toEqual({
            ...items(["111", "production", "111"]),
            note: "the account is fixed",
          })
          yield* type({ Account: "111" })
          expect(yield* asks("RoleOf")).toMatchObject({ _tag: "Items" })
          yield* type({ Account: "222" })
          expect(yield* asks("RoleOf")).toEqual({
            _tag: "Unavailable",
            message: "the account is fixed",
          })
        }),
    ))

  it("answers for a provider that breaks, and reads another list after it", () =>
    withPage(
      {
        ...signedInAt("111"),
        choices: (list) => (list === "region" ? Effect.die(new Error("boom")) : Effect.succeed([])),
      },
      ({ asks, signIn, type }) =>
        Effect.gen(function* () {
          yield* signIn
          for (let time = 0; time <= LIMITS.maxSuggestReadsInFlight; time++)
            expect(yield* asks("Region", "", "form", { refresh: true })).toEqual({
              _tag: "Unavailable",
              message: "The credential provider stopped with an unexpected error: boom",
            })
          yield* type({ Region: "eu" })
          expect(yield* asks("Zone")).toEqual(items())
        }),
    ))
})

describe("a list read once", () => {
  const gated = () => {
    const gate = Deferred.makeUnsafe<void>()
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      choices: (list) => Effect.as(Deferred.await(gate), [{ value: list, label: list }]),
    }
    return { gate, script }
  }

  it("answers the asks that wait on it together, a refresh among them", () => {
    const { gate, script } = gated()
    return withPage(script, ({ asks, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const asked = yield* Effect.forEach(
          [asks("Region"), asks("Region", "zz"), asks("Region", "", "form", { refresh: true })],
          (ask) => Effect.forkChild(ask),
        )
        yield* settle
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.joinAll(asked)).toEqual([
          items(["region", "region"]),
          items(),
          items(["region", "region"]),
        ])
        expect(listCalls(calls)).toHaveLength(1)
      }),
    )
  })

  it("goes on after an ask that waited 30 seconds for it, or was given up, and answers the next", () => {
    const { gate, script } = gated()
    return withPage(script, ({ asks, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        const givenUp = yield* Effect.forkChild(asks("Region"))
        yield* settle
        yield* Fiber.interrupt(givenUp)
        const waited = yield* Effect.forkChild(Effect.flip(asks("Region")))
        yield* settle
        yield* TestClock.adjust(LIMITS.suggestWaitMillis)
        expect(yield* Fiber.join(waited)).toMatchObject({
          _tag: "SuggestRefused",
          reason: "tookTooLong",
        })
        yield* Deferred.succeed(gate, undefined)
        yield* settle
        expect(yield* asks("Region")).toEqual(items(["region", "region"]))
        expect(listCalls(calls)).toHaveLength(1)
      }),
    )
  })

  it("is one of at most four that are read at a time, and a fifth is refused with no call", () => {
    const { gate, script } = gated()
    return withPage(script, ({ asks, calls, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        const waiting = []
        for (let at = 0; at < LIMITS.maxSuggestReadsInFlight; at++) {
          yield* type({ Region: `region-${at}` })
          waiting.push(yield* Effect.forkChild(asks("Zone")))
          yield* settle
        }
        yield* type({ Region: "one-more" })
        expect(yield* Effect.flip(asks("Zone"))).toMatchObject({ reason: "busy" })
        expect(listCalls(calls)).toHaveLength(LIMITS.maxSuggestReadsInFlight)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.joinAll(waiting)
        expect(yield* asks("Zone")).toEqual(items(["zone", "zone"]))
      }),
    )
  })

  it("is read again under the target the login changes to, but for the level that was chosen from", () =>
    withPage(signedInAt("111"), ({ act, asks, calls, signIn, until }) =>
      Effect.gen(function* () {
        yield* signIn
        yield* asks("Region")
        yield* act({ _tag: "ChangeTarget", level: "account" })
        yield* until("ChoosingTarget")
        expect(yield* asks("Region")).toEqual(SIGN_IN)
        yield* act({ _tag: "ChooseTarget", level: "account", id: "222" })
        yield* until("ChoosingTarget")
        yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
        yield* until("Ready")
        const before = listCalls(calls)
        expect(before).toEqual([
          ["choices", "region", null],
          ["targets", "account", null],
          ["targets", "role", "222"],
        ])
        expect(yield* asks("Account")).toMatchObject({ _tag: "Items" })
        expect(yield* asks("Role")).toMatchObject({ _tag: "Items" })
        expect(listCalls(calls)).toEqual(before)
        yield* asks("Region")
        expect(listCalls(calls)).toHaveLength(before.length + 1)
      }),
    ))

  it("is kept while the login only renews what it gives", () => {
    let reads = 0
    return withPage(
      {
        ...signedInAt("111"),
        env: Effect.sync(() => {
          reads += 1
          return envOf({ account: "111" }, EXPIRY_WARNING_MILLIS + 60_000 * reads)
        }),
      },
      ({ asks, calls, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          yield* asks("Region")
          yield* TestClock.adjust(61_000)
          yield* settle
          expect(reads).toBeGreaterThan(1)
          yield* until("Ready")
          yield* asks("Region")
          expect(listCalls(calls)).toHaveLength(1)
        }),
    )
  })

  it("is not read again where the login found again, after it was lost, is someone else's: the block is signed out", () => {
    let lost = false
    return withPage(
      {
        ...signedInAt("111"),
        detect: () =>
          Effect.succeed(
            Option.some({ identity: identityAt("111", "bob@example.com"), source: "sso" }),
          ),
        env: Effect.suspend(() => {
          if (!lost) return Effect.succeed(envOf({ account: "111" }))
          lost = false
          return refusal("notSignedIn")
        }),
      },
      ({ act, asks, calls, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          yield* asks("Region")
          lost = true
          yield* act({ _tag: "CheckAgain" })
          yield* until("SignedOut")
          expect(yield* asks("Region")).toEqual(SIGN_IN)
          expect(listCalls(calls)).toHaveLength(1)
        }),
    )
  })

  it("is read again once a login that was lost is found again, the same person's too", () => {
    let lost = false
    const unlessLost = <A>(value: A) =>
      Effect.suspend(() => (lost ? refusal("notSignedIn") : Effect.succeed(value)))
    return withPage(
      {
        ...signedInAt("111"),
        detect: () =>
          Effect.sync(() => {
            lost = false
            return Option.some({ identity: identityAt("111"), source: "sso" })
          }),
        env: unlessLost(envOf({ account: "111" })),
        choices: () => unlessLost([{ value: "eu", label: "eu" }]),
      },
      ({ act, asks, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          lost = true
          expect(yield* asks("Region")).toEqual(SIGN_IN)
          yield* act({ _tag: "CheckAgain" })
          yield* settle
          yield* until("Ready")
          expect(yield* asks("Region")).toEqual(items(["eu", "eu"]))
        }),
    )
  })

  it("is not kept where it was read while the login was being found again, under another target", () => {
    const gate = Deferred.makeUnsafe<void>()
    let at = "111"
    let lost = false
    return withPage(
      {
        ...signedInAt("111"),
        detect: () =>
          Effect.sync(() => {
            lost = false
            at = "none"
            return Option.some({ identity: { ...identityAt("111"), targets: {} }, source: "sso" })
          }),
        select: () =>
          Effect.andThen(Deferred.await(gate), () => {
            at = "111"
            return Effect.succeed(identityAt("111"))
          }),
        env: Effect.suspend(() =>
          lost ? refusal("notSignedIn") : Effect.succeed(envOf({ account: "111" })),
        ),
        choices: () => Effect.sync(() => [{ value: at, label: at }]),
      },
      ({ act, asks, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          lost = true
          const again = yield* Effect.forkChild(act({ _tag: "CheckAgain" }))
          yield* settle
          expect(at).toBe("none")
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          yield* Deferred.succeed(gate, undefined)
          yield* Fiber.joinAll([again, asked])
          yield* until("Ready")
          expect(yield* asks("Region")).toEqual(items(["111", "111"]))
        }),
    )
  })

  const underEach = (gate: Deferred.Deferred<void>): ScriptedProvider => ({
    ...signedInAt("111"),
    targets: (level, parent) => {
      if (level === "account") return Effect.succeed(ACCOUNTS)
      const under = Option.getOrElse(parent, () => "none")
      const read = Effect.succeed([{ id: `role of ${under}`, name: "" }])
      return under === "111" ? Effect.andThen(Deferred.await(gate), read) : read
    },
  })

  it("is the one under the parent the form has now, where it changed while the list was read", () => {
    const gate = Deferred.makeUnsafe<void>()
    return withPage(underEach(gate), ({ asks, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        yield* type({ Account: "111" })
        const waits = yield* Effect.forkChild(asks("RoleOf"))
        yield* settle
        yield* type({ Account: "222" })
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.join(waits)).toEqual(items(["role of 222", "role of 222"]))
      }),
    )
  })

  it("is asked of a new login under that login's own output, never under the one before's", () => {
    const gate = Deferred.makeUnsafe<void>()
    let at = "111"
    const { CloudLogin } = registry
    const choosesAccountFirst = {
      ...registry,
      CloudLogin: {
        ...CloudLogin,
        request: (props: Parameters<typeof CloudLogin.request>[0]) => ({
          ...CloudLogin.request(props),
          levels: { account: { look: { label: "Account" } } },
        }),
      },
    }
    return withPage(
      {
        ...signedInAt("111"),
        choices: (_, parent) => {
          const under = Option.getOrElse(parent, () => "none")
          const read = Effect.succeed([{ value: `zone of ${under}`, label: "" }])
          return under === "111" ? Effect.andThen(Deferred.await(gate), read) : read
        },
        info: { ...INFO, levels: [{ name: "account", label: "Account", chosen: "beforeSignIn" }] },
        signIn: () => Stream.sync(() => ({ _tag: "SignedIn" as const, identity: identityAt(at) })),
        env: Effect.sync(() => envOf({ account: at })),
      },
      ({ act, asks, calls, trust, until }) =>
        Effect.gen(function* () {
          const signInAt = (account: string) =>
            Effect.gen(function* () {
              at = account
              yield* act({ _tag: "SignIn", method: "sso", fields: {}, targets: { account } })
              yield* until("Ready")
            })
          yield* trust
          yield* until("SignedOut")
          yield* signInAt("111")
          const waits = yield* Effect.forkChild(asks("Zone"))
          yield* settle
          yield* act({ _tag: "Switch", level: "account" })
          yield* until("Switching")
          yield* signInAt("222")
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(waits)).toEqual(items(["zone of 222", "zone of 222"]))
          expect(listCalls(calls).filter(([method]) => method === "choices")).toEqual([
            ["choices", "zone", "111"],
            ["choices", "zone", "222"],
          ])
        }),
      {
        registry: choosesAccountFirst,
        page: pageOf([
          {
            name: "Zone",
            type: "string",
            suggest: suggests("zone", { parent: "{{ .outputs.cloud.account }}" }),
          },
        ]),
      },
    )
  })

  it("holds up no other list, command, sign-out or closing of the session while it never comes", () =>
    withPage(
      { ...signedInAt("111"), choices: () => Effect.never },
      ({ act, asks, close, signIn, type, until }) =>
        Effect.gen(function* () {
          yield* signIn
          const waits = yield* Effect.forkChild(Effect.exit(asks("Region")))
          yield* settle
          expect(yield* asks("Account")).toMatchObject({ _tag: "Items" })
          yield* type({ Plain: "typed" })
          yield* act({ _tag: "SignOut" })
          yield* until("SignedOut")
          expect(yield* asks("Account")).toEqual(SIGN_IN)
          yield* close
          expect(yield* Fiber.join(waits)).toMatchObject({ _tag: expect.any(String) })
        }),
    ))

  it("waits for a parent that a block has still to give, with no call", () =>
    withPage(
      signedInAt("111"),
      ({ asks, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* asks("Role")).toEqual({ _tag: "Waiting", on: ["step.account"] })
          expect(listCalls(calls)).toEqual([])
        }),
      {
        page: `<Run id="step" command="true" outputs={["account"]} />\n\n${pageOf([
          {
            name: "Role",
            type: "string",
            suggest: suggests("role", { parent: "{{ .outputs.step.account }}" }),
          },
        ])}`,
      },
    ))

  it("answers the ask that waits for it after 20 other lists took its place", () => {
    const { gate, script } = gated()
    return withPage(
      {
        ...script,
        choices: (list, parent) =>
          list === "region"
            ? (script.choices?.(list, parent) ?? Effect.succeed([]))
            : Effect.succeed([]),
      },
      ({ asks, calls, signIn, type }) =>
        Effect.gen(function* () {
          yield* signIn
          const waits = yield* Effect.forkChild(asks("Region"))
          yield* settle
          for (let at = 0; at < 20; at++) {
            yield* type({ Region: `region-${at}` })
            yield* asks("Zone")
          }
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(waits)).toEqual(items(["region", "region"]))
          yield* asks("Region")
          expect(listCalls(calls)).toHaveLength(22)
        }),
    )
  })

  it("is never shown for a login that took the place of the one it was read under", () => {
    const { gate, script } = gated()
    let asked = 0
    return withPage(
      {
        ...script,
        choices: (list, parent) => {
          asked += 1
          return asked === 1
            ? (script.choices?.(list, parent) ?? Effect.succeed([]))
            : Effect.succeed([{ value: "new", label: "new" }])
        },
      },
      ({ act, asks, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          const waits = yield* Effect.forkChild(asks("Region"))
          yield* settle
          yield* act({ _tag: "SignOut" })
          yield* until("SignedOut")
          yield* act({ _tag: "SignIn", method: "sso", fields: {} })
          yield* until("Ready")
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(waits)).toEqual(SIGN_IN)
          expect(yield* asks("Region")).toEqual(items(["new", "new"]))
        }),
    )
  })
})

describe("a read's place", () => {
  const loginReading = (read: Effect.Effect<void>) => {
    const parents: string[] = []
    const login: Login = {
      info: INFO,
      identity: identityAt("111"),
      lists: new Map(),
      reading: new Set(),
      targets: () => Effect.succeed([]),
      choices: (_, parent) =>
        Effect.suspend(() => {
          parents.push(Option.getOrElse(parent, () => ""))
          return Effect.as(read, [])
        }),
      hides: () => false,
      words: (text) => text,
    }
    return { login, read: parents }
  }

  const askUnder = (suggestions: ReturnType<typeof makeSuggestions>, login: Login, under: string) =>
    suggestions(() => login, {
      block: blockId("cloud"),
      name: "zone",
      list: { from: "choices" },
      lists: {},
      parent: () => hold(false, under),
      value: "id",
      query: "",
      refresh: false,
    })

  it("is taken once, wherever the fibers that ask give way to each other", async () => {
    for (let ops = 1; ops <= 60; ops++) {
      const { login, read } = loginReading(Effect.never)
      await Effect.runPromise(
        Effect.gen(function* () {
          const suggestions = makeSuggestions(yield* Effect.scope)
          const unders = ["a", "a", "b", "b", "c", "c", "d", "d", "e", "e", "f", "f"]
          for (const under of unders) yield* Effect.forkChild(askUnder(suggestions, login, under))
          for (let turn = 0; turn < 50; turn++) yield* settle
        }).pipe(Effect.provideService(References.MaxOpsBeforeYield, ops), Effect.scoped),
      )
      expect(read).toHaveLength(4)
      expect(new Set(read)).toEqual(new Set(["a", "b", "c", "d"]))
    }
  })

  it("is never taken by an ask given up before it started the read", async () => {
    for (let ops = 1; ops <= 30; ops++)
      for (let turns = 0; turns <= 15; turns++) {
        const { login, read } = loginReading(Effect.never)
        await Effect.runPromise(
          Effect.gen(function* () {
            const suggestions = makeSuggestions(yield* Effect.scope)
            const givenUp = yield* Effect.forkChild(askUnder(suggestions, login, "a"))
            for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
            yield* Fiber.interrupt(givenUp)
            for (const under of ["b", "c", "d", "e"])
              yield* Effect.forkChild(askUnder(suggestions, login, under))
            yield* settle
          }).pipe(Effect.provideService(References.MaxOpsBeforeYield, ops), Effect.scoped),
        )
        expect(read).toHaveLength(LIMITS.maxSuggestReadsInFlight)
      }
  })

  it("is given back, and its asks answered, where the session's end stops the read before it starts", () => {
    const { login, read } = loginReading(Effect.void)
    return Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const suggestions = makeSuggestions(scope)
        yield* Scope.close(scope, Exit.void)
        for (let at = 0; at <= LIMITS.maxSuggestReadsInFlight; at++)
          expect(yield* askUnder(suggestions, login, `${at}`)).toEqual({
            _tag: "Unavailable",
            message: "The list was not read.",
          })
        expect(read).toEqual([])
      }),
    )
  })
})

describe("who may ask, and for what", () => {
  it("is refused to an agent, as a command only a person sends", () =>
    withPage(
      signedInAt("111"),
      ({ asks, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          const refused = yield* Effect.flip(asks("Account"))
          expect(refused).toBeInstanceOf(Forbidden)
          expect(refused).toMatchObject({ reason: "personOnly", command: "Suggest" })
          expect(listCalls(calls)).toEqual([])
        }),
      { as: "agent" },
    ))

  it("is refused to an agent in instruction mode too, whatever field it names", () =>
    withPage(
      signedInAt("111"),
      ({ asks, calls }) =>
        Effect.gen(function* () {
          for (const field of ["Account", "Region", "Plain", "Nowhere"])
            expect(yield* Effect.flip(asks(field))).toBeInstanceOf(Forbidden)
          expect(calls).toEqual([])
        }),
      { as: "agent", instructionMode: true },
    ))

  it("is refused in instruction mode, and before the runbook is trusted", async () => {
    await withPage(
      signedInAt("111"),
      ({ asks }) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(asks("Account"))).toMatchObject({ _tag: "InstructionModeOn" })
        }),
      { instructionMode: true },
    )
    await withPage(signedInAt("111"), ({ asks, calls }) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(asks("Account"))
        expect(refused).toBeInstanceOf(SuggestRefused)
        expect(refused).toMatchObject({ reason: "notTrusted", block: "form" })
        expect(calls).toEqual([])
      }),
    )
  })

  it("is refused for a field that suggests nothing: one with no list, one whose sign-in the block names none of, and one it hasn't", () =>
    withPage(signedInAt("111"), ({ asks, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        for (const field of ["Plain", "Elsewhere", "Nowhere"])
          expect(yield* Effect.flip(asks(field))).toMatchObject({ reason: "noSuggest" })
      }),
    ))

  it("is refused for a block with no form, and for a form with a configuration error", () =>
    withPage(
      signedInAt("111"),
      ({ asks, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          for (const block of ["keys", "cloud", "form"])
            expect(yield* Effect.flip(asks("Account", "", block))).toMatchObject({
              _tag: "SuggestRefused",
              reason: "noSuggest",
              block,
            })
        }),
      { page: PAGE.replace('suggestFrom={["cloud"]}', 'suggestFrom={["keys"]}') },
    ))
})

describe("a hidden value", () => {
  const KEYED = PAGE.replace("detect={false}", 'keysFrom="keys"')

  it("leaves out an item that holds one, whichever text holds it, and says the list has more", () =>
    withPage(
      {
        ...signedInAt("111"),
        detect: () => Effect.succeed(Option.some({ identity: identityAt("111"), source: "keys" })),
        choices: () =>
          Effect.succeed([
            { value: "eu", label: "Europe" },
            { value: `x-${SECRET}`, label: "one" },
            { value: "two", label: `of ${SECRET}` },
            { value: "three", label: "three", detail: SECRET },
            { value: "four", label: "<redacted>" },
          ]),
      },
      ({ asks, signInFromKeys }) =>
        Effect.gen(function* () {
          yield* signInFromKeys()
          const shown = yield* asks("Region")
          expect(shown).toEqual({ ...items(["eu", "Europe"]), more: true })
        }),
      { page: KEYED },
    ))

  it("keeps one out of the reason a level's targets are fixed", () =>
    withPage(
      {
        ...signedInAt("111"),
        detect: () => Effect.succeed(Option.some({ identity: identityAt("111"), source: "keys" })),
        targets: () => refusal("invalidParams", `The keys ${SECRET} fix the account.`),
      },
      ({ asks, signInFromKeys }) =>
        Effect.gen(function* () {
          yield* signInFromKeys()
          expect(yield* asks("Account")).toEqual({
            ...items(["111", "production", "111"]),
            note: "The keys <redacted> fix the account.",
          })
        }),
      { page: KEYED },
    ))

  it("reads no list under a parent that is masked, or that holds a hidden value", () =>
    withPage(
      {
        ...signedInAt("111"),
        detect: () => Effect.succeed(Option.some({ identity: identityAt("111"), source: "keys" })),
      },
      ({ asks, calls, signInFromKeys, type }) =>
        Effect.gen(function* () {
          yield* signInFromKeys()
          for (const parent of ["<redacted>", SECRET]) {
            yield* type({ Account: parent })
            expect(yield* asks("RoleOf")).toMatchObject({ _tag: "Unavailable" })
          }
          expect(listCalls(calls)).toEqual([])
        }),
      { page: KEYED },
    ))

  it("reads no list under a parent that another sign-in's output holds as hidden", () =>
    withPage(
      {
        ...signedInAt("111"),
        detect: () => Effect.succeed(Option.some({ identity: identityAt("111"), source: "keys" })),
        env: Effect.succeed(envOf({ account: `x-${SECRET}` })),
      },
      ({ asks, calls, signIn, signInFromKeys }) =>
        Effect.gen(function* () {
          yield* signIn
          yield* signInFromKeys("other")
          expect(yield* asks("Role")).toMatchObject({ _tag: "Unavailable" })
          expect(listCalls(calls)).toEqual([])
        }),
      {
        page: `<CloudLogin id="other" keysFrom="keys" />\n\n${pageOf([
          {
            name: "Role",
            type: "string",
            suggest: suggests("role", { parent: "{{ .outputs.other.account }}" }),
          },
        ])}`,
      },
    ))
})

describe("a field that starts with the sign-in's current item", () => {
  const PREFILLED = pageOf([
    { name: "Account", type: "string", suggest: suggests("account", { prefill: "current" }) },
    {
      name: "AccountName",
      type: "string",
      suggest: suggests("account", { value: "name", prefill: "current" }),
    },
    { name: "Who", type: "string", suggest: suggests("principal", { prefill: "current" }) },
    {
      name: "Elsewhere",
      type: "string",
      suggest: { ...suggests("account", { prefill: "current" }), provider: "other" },
    },
  ])
  const shownIn = ({ unresolved, value, resolvedValue }: FieldView) => ({
    unresolved: unresolved?.length ?? 0,
    value: value?._tag === "Shown" ? value.value : value?._tag,
    resolved: resolvedValue?._tag === "Shown" ? resolvedValue.value : resolvedValue?._tag,
  })
  const linked = "{{ .outputs.cloud.account }}"
  const waiting = { unresolved: 1, value: linked, resolved: undefined }

  const following = (): ScriptedProvider => {
    let at = "111"
    return {
      ...signedInAt("111"),
      select: ({ account }) =>
        Effect.sync(() => {
          at = account ?? at
          return identityAt(at)
        }),
      env: Effect.sync(() => envOf({ principal: "ada@example.com", account: at })),
    }
  }

  it("waits for the sign-in, follows the target it changes to, waits again once signed out, and asks the provider nothing", () =>
    withPage(
      following(),
      ({ act, calls, field, signIn, until }) =>
        Effect.gen(function* () {
          const untrusted = yield* field("Account")
          expect(shownIn(untrusted)).toEqual(waiting)
          expect(untrusted.parts).toMatchObject([
            { value: [{ _tag: "Part", state: { _tag: "Waiting", block: "cloud" } }] },
          ])
          yield* signIn
          for (const as of [undefined, "agent"] as const)
            expect(yield* field("Account", as)).toMatchObject({
              default: linked,
              linkedDefault: true,
              suggest: { block: "cloud", list: "account", prefill: "current" },
              resolvedValue: { _tag: "Shown", value: "111" },
              unresolved: [],
            })
          expect(shownIn(yield* field("Who")).resolved).toBe("ada@example.com")
          expect(listCalls(calls)).toEqual([])
          yield* act({ _tag: "ChangeTarget", level: "account" })
          yield* until("ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "account", id: "222" })
          yield* until("ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
          yield* until("Ready")
          expect(shownIn(yield* field("Account")).resolved).toBe("222")
          yield* act({ _tag: "SignOut" })
          yield* until("SignedOut")
          expect(shownIn(yield* field("Account"))).toEqual(waiting)
        }),
      { page: PREFILLED },
    ))

  it("is empty, with nothing to wait for, once the sign-in is done and gives no current item or an empty one", async () => {
    for (const values of [{ account: "111" }, { account: "111", accountName: "" }])
      await withPage(
        { ...signedInAt("111"), env: Effect.succeed(envOf(values)) },
        ({ field, signIn }) =>
          Effect.gen(function* () {
            yield* signIn
            expect(shownIn(yield* field("AccountName"))).toMatchObject({
              unresolved: 0,
              resolved: "",
            })
          }),
        { page: PREFILLED },
      )
  })

  it("keeps the value a person types over it, until the field is set back to its default", () =>
    withPage(
      following(),
      ({ field, signIn, type }) =>
        Effect.gen(function* () {
          yield* type({ Account: "333" })
          yield* signIn
          const shown = shownIn(yield* field("Account"))
          expect(shown).toEqual({ unresolved: 0, value: "333", resolved: undefined })
          const { default: start, linkedDefault } = yield* field("Account")
          expect([start, linkedDefault]).toEqual([linked, true])
          yield* type({ Account: linked })
          expect(shownIn(yield* field("Account")).resolved).toBe("111")
        }),
      { page: PREFILLED },
    ))

  const hiding = (suggest: object) =>
    `${pageOf([
      { name: "Off", type: "string", default: "off" },
      { name: "Account", type: "string", ...suggest, showWhen: { Off: ["on"] } },
      { name: "Extra", type: "string", default: "a", showWhen: { Account: ["111"] } },
    ])}\n<Run id="reads" inputsId="form" command="echo {{ .inputs.Off }}" />\n`
  const PLAIN = hiding({})

  it("is waited for from the Reload that adds the first one, until the Reload that takes the last out", () =>
    withPage(
      signedInAt("111"),
      ({ block, save, trust, until }) =>
        Effect.gen(function* () {
          const free = { status: { _tag: "Idle" } }
          yield* trust
          yield* until("SignedOut")
          expect(yield* block("reads")).toMatchObject(free)
          yield* save(hiding({ suggest: suggests("account", { prefill: "current" }) }))
          expect(yield* block("reads")).toMatchObject({
            status: {
              _tag: "Blocked",
              by: [
                { _tag: "WaitingFor", block: "form", capability: "values" },
                { _tag: "WaitingFor", block: "cloud", capability: "run" },
              ],
            },
          })
          yield* save(PLAIN)
          expect(yield* block("reads")).toMatchObject(free)
        }),
      { page: PLAIN },
    ))

  it("starts empty where the block names no sign-in of its provider", () =>
    withPage(
      signedInAt("111"),
      ({ field, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          expect(yield* field("Elsewhere")).not.toHaveProperty("default")
        }),
      { page: PREFILLED },
    ))

  const HELD = {
    ...registry,
    CloudLogin: {
      ...registry.CloudLogin,
      outputs: () => ({ ...registry.CloudLogin.outputs(), account: { sensitive: true } }),
    },
  }
  const plain = (account: string): CredentialEnv => envOf({ account })
  const marked = (account: string): CredentialEnv => ({
    ...plain(account),
    values: plain(account).values.map((value) => ({ ...value, sensitive: true })),
  })

  it.each([
    ["a value the sign-in was given, which its output holds as hidden", registry, plain, SECRET],
    ["an output that is sensitive", HELD, marked, "hidden-account-0002"],
  ] as const)(
    "shows the person and the agent nothing of %s, in the field or a block that reads it",
    (_, blocks, env, value) =>
      withPage(
        {
          ...signedInAt("111"),
          detect: () =>
            Effect.succeed(Option.some({ identity: identityAt("111"), source: "keys" })),
          env: Effect.succeed(env(`x-${value}`)),
        },
        ({ block, field, signInFromKeys }) =>
          Effect.gen(function* () {
            yield* signInFromKeys()
            for (const as of [undefined, "agent"] as const) {
              const shown = yield* field("Account", as)
              expect(shown.unresolved).toEqual([])
              expect(shown.resolvedValue).toMatchObject({ _tag: "Hidden" })
              expect(JSON.stringify(shown)).not.toContain(value)
              expect(JSON.stringify(yield* block("reads", as))).not.toContain(value)
            }
          }),
        {
          registry: blocks,
          page: `${PREFILLED.replace("detect={false}", 'keysFrom="keys"')}\n<Run id="reads" inputsId="form" command="echo {{ .inputs.Account }}" />\n`,
        },
      ),
  )
})

describe("a list read while what it is read under changes", () => {
  // Holds the roles of the first account until the gate opens.
  const slowUnder111 = () => {
    const gate = Deferred.makeUnsafe<void>()
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      targets: (level, parent) =>
        level === "account"
          ? Effect.succeed(ACCOUNTS)
          : Effect.as(Option.getOrNull(parent) === "111" ? Deferred.await(gate) : Effect.void, [
              { id: `of-${Option.getOrNull(parent)}`, name: "" },
            ]),
    }
    return { gate, script }
  }
  const rolesOf = (account: string) => ["targets", "role", account]

  it.each(["person", "agent"] as const)(
    "is read again under the parent that the %s types meanwhile",
    (who) => {
      const { gate, script } = slowUnder111()
      return withPage(script, ({ asks, calls, signIn, type }) =>
        Effect.gen(function* () {
          const as = who === "agent" ? who : undefined
          yield* signIn
          yield* type({ Account: "111" }, as)
          const asked = yield* Effect.forkChild(asks("RoleOf"))
          yield* settle
          yield* type({ Account: "222" }, as)
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(asked)).toEqual(items(["of-222", "of-222"]))
          expect(listCalls(calls)).toEqual([rolesOf("111"), rolesOf("222")])
        }),
      )
    },
  )

  it.each([
    ["is emptied", "", { _tag: "Waiting", on: ["Account"] }],
    ["becomes one that is hidden", "<redacted>", { _tag: "Unavailable" }],
  ] as const)("is not given once the parent %s", (_, account, reply) => {
    const { gate, script } = slowUnder111()
    return withPage(script, ({ asks, calls, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        yield* type({ Account: "111" })
        const asked = yield* Effect.forkChild(asks("RoleOf"))
        yield* settle
        yield* type({ Account: account })
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.join(asked)).toMatchObject(reply)
        expect(listCalls(calls)).toEqual([rolesOf("111")])
      }),
    )
  })

  it("is given with no second read where the parent changed back", () => {
    const { gate, script } = slowUnder111()
    return withPage(script, ({ asks, calls, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        yield* type({ Account: "111" })
        const asked = yield* Effect.forkChild(asks("RoleOf"))
        yield* settle
        yield* type({ Account: "222" })
        yield* type({ Account: "111" })
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.join(asked)).toEqual(items(["of-111", "of-111"]))
        expect(listCalls(calls)).toEqual([rolesOf("111")])
      }),
    )
  })

  it("is read under the new login's own account where the login moves to another", () => {
    const gate = Deferred.makeUnsafe<void>()
    let at = "111"
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      select: ({ account }) =>
        Effect.sync(() => {
          at = account ?? at
          return identityAt(at)
        }),
      env: Effect.sync(() => envOf({ account: at })),
      targets: (level, parent) =>
        level === "account"
          ? Effect.succeed(ACCOUNTS)
          : Effect.as(Option.getOrNull(parent) === "111" ? Deferred.await(gate) : Effect.void, [
              { id: `of-${Option.getOrNull(parent)}`, name: "" },
            ]),
    }
    return withPage(
      script,
      ({ act, asks, calls, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          const asked = yield* Effect.forkChild(asks("Role"))
          yield* settle
          yield* act({ _tag: "ChangeTarget", level: "account" })
          yield* until("ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "account", id: "222" })
          yield* until("ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "role", id: "of-222" })
          yield* until("Ready")
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(asked)).toEqual(items(["of-222", "of-222"]))
          expect(listCalls(calls).filter(([, level]) => level === "role")).toEqual([
            rolesOf("111"),
            rolesOf("222"),
          ])
        }),
      {
        page: pageOf([
          {
            name: "Role",
            type: "string",
            suggest: suggests("role", { parent: "{{ .outputs.cloud.account }}" }),
          },
        ]),
      },
    )
  })

  it("with no parent is read again, not given, where the login moves to another account", () => {
    const gate = Deferred.makeUnsafe<void>()
    let reads = 0
    return withPage(
      {
        ...signedInAt("111"),
        choices: () =>
          Effect.suspend(() => {
            const first = reads++ === 0
            const name = first ? "old" : "new"
            return Effect.as(first ? Deferred.await(gate) : Effect.void, [
              { value: name, label: name },
            ])
          }),
      },
      ({ act, asks, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          yield* act({ _tag: "ChangeTarget", level: "account" })
          yield* until("ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "account", id: "222" })
          yield* until("ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
          yield* until("Ready")
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(asked)).toEqual(items(["new", "new"]))
        }),
    )
  })

  it("is read again under a default that another run of a block renders anew", () => {
    const { gate, script } = slowUnder111()
    let runs = 0
    const ids = defineTask({
      ...keys,
      name: "Ids",
      outputs: () => ({ account: { sensitive: false } }),
      run: () =>
        Stream.sync(() => ({
          _tag: "Output" as const,
          key: "account",
          value: runs++ === 0 ? "111" : "222",
        })),
    })
    return withPage(
      script,
      ({ asks, calls, run, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          yield* run("ids")
          yield* settle
          const asked = yield* Effect.forkChild(asks("RoleOf"))
          yield* settle
          yield* run("ids")
          yield* settle
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(asked)).toEqual(items(["of-222", "of-222"]))
          expect(listCalls(calls)).toEqual([rolesOf("111"), rolesOf("222")])
        }),
      {
        registry: { ...registry, Ids: ids } as typeof registry,
        page: `<Ids id="ids" />\n\n${pageOf([
          { name: "Account", type: "string", default: "{{ .outputs.ids.account }}" },
          {
            name: "RoleOf",
            type: "string",
            suggest: suggests("role", { parent: "{{ .Account }}" }),
          },
        ])}`,
      },
    )
  })

  it("still reads its parent from its own form once a reload has moved its block", () => {
    const { gate, script } = slowUnder111()
    return withPage(script, ({ asks, save, signIn, type }) =>
      Effect.gen(function* () {
        yield* signIn
        yield* type({ Account: "111" })
        const asked = yield* Effect.forkChild(asks("RoleOf"))
        yield* settle
        yield* save(`<Keys id="first" />\n\n${PAGE}`)
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.join(asked)).toEqual(items(["of-111", "of-111"]))
      }),
    )
  })
})

describe("a login that was lost and is found again", () => {
  const found = (targets: Identity["targets"] = identityAt("111").targets) =>
    Option.some({ identity: { ...identityAt("111"), targets }, source: "sso" })

  // A provider that loses its login, and finds it at the token's own account before one is selected.
  const losing = () => {
    const gate = Deferred.makeUnsafe<void>()
    const cloud = { lost: false, signedIn: false, account: "" }
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      signIn: () =>
        Stream.suspend(() => {
          cloud.signedIn = true
          cloud.account = "111"
          return Stream.make({ _tag: "SignedIn" as const, identity: identityAt("111") })
        }),
      detect: () =>
        Effect.sync(() => {
          cloud.signedIn = true
          cloud.account = "its own"
          return found({})
        }),
      select: ({ account }) =>
        Effect.andThen(
          Deferred.await(gate),
          Effect.sync(() => {
            cloud.account = account ?? ""
            return identityAt("111")
          }),
        ),
      env: Effect.suspend(() => {
        if (cloud.lost) {
          cloud.lost = false
          cloud.signedIn = false
        }
        return cloud.signedIn ? Effect.succeed(envOf({ account: "111" })) : refusal("notSignedIn")
      }),
      choices: () =>
        Effect.suspend(() =>
          cloud.signedIn
            ? Effect.succeed([{ value: cloud.account, label: "" }])
            : refusal("notSignedIn"),
        ),
    }
    return { gate, cloud, script }
  }
  const of111 = items(["111", "111"])

  it("reads its lists again, a refusal among them, once the login is found", () => {
    const { gate, cloud, script } = losing()
    return withPage(script, ({ act, asks, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        yield* Deferred.succeed(gate, undefined)
        cloud.signedIn = false
        expect(yield* asks("Region")).toEqual(SIGN_IN)
        yield* act({ _tag: "CheckAgain" })
        expect(yield* asks("Region")).toEqual(of111)
      }),
    )
  })

  it("makes an ask wait while it is found, with no call, and then gives the right account's list", () => {
    const { gate, cloud, script } = losing()
    return withPage(script, ({ act, asks, calls, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        cloud.lost = true
        const again = yield* Effect.forkChild(act({ _tag: "CheckAgain" }))
        yield* settle
        const asked = yield* Effect.forkChild(asks("Region"))
        yield* settle
        expect(asked.pollUnsafe()).toBeUndefined()
        expect(listCalls(calls)).toEqual([])
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(again)
        expect(yield* Fiber.join(asked)).toEqual(of111)
        yield* TestClock.adjust(3_600_000)
        expect(yield* asks("Region")).toEqual(of111)
        expect(listCalls(calls)).toHaveLength(1)
      }),
    )
  })

  it("makes an ask wait for a second caller's look, after the first one's timed out", () => {
    const gates = [
      Deferred.makeUnsafe<void, CredentialError>(),
      Deferred.makeUnsafe<void, CredentialError>(),
    ]
    let looks = 0
    let lost = false
    return withPage(
      {
        ...signedInAt("111"),
        env: Effect.suspend(() =>
          lost ? refusal("notSignedIn") : Effect.succeed(envOf({ account: "111" })),
        ),
        detect: () => Effect.suspend(() => Effect.as(Deferred.await(gates[looks++]!), found())),
      },
      ({ act, asks, calls, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          lost = true
          const first = yield* Effect.forkChild(act({ _tag: "CheckAgain" }))
          yield* settle
          const second = yield* Effect.forkChild(act({ _tag: "CheckAgain" }))
          yield* settle
          yield* Deferred.fail(
            gates[0]!,
            new CredentialError({ kind: "timedOut", message: "timed out" }),
          )
          yield* Fiber.join(first)
          yield* settle
          expect(looks).toBe(2)
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          expect(asked.pollUnsafe()).toBeUndefined()
          expect(listCalls(calls)).toEqual([])
          lost = false
          yield* Deferred.succeed(gates[1]!, undefined)
          yield* Fiber.join(second)
          expect(yield* Fiber.join(asked)).toMatchObject({ _tag: "Items" })
        }),
    )
  })

  const gone = () => {
    const gate = Deferred.makeUnsafe<void>()
    const cloud = { lost: false }
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      env: Effect.suspend(() =>
        cloud.lost ? refusal("notSignedIn") : Effect.succeed(envOf({ account: "111" })),
      ),
      detect: () => Effect.as(Deferred.await(gate), Option.none()),
    }
    return { gate, cloud, script }
  }

  it("tells an ask that waited to sign in where the login isn't found", () => {
    const { gate, cloud, script } = gone()
    return withPage(script, ({ act, asks, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        cloud.lost = true
        const again = yield* Effect.forkChild(act({ _tag: "CheckAgain" }))
        yield* settle
        const asked = yield* Effect.forkChild(asks("Region"))
        yield* settle
        expect(asked.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(again)
        expect(yield* Fiber.join(asked)).toEqual(SIGN_IN)
      }),
    )
  })

  it("refuses an ask that has waited 30 seconds for it, as for any list", () => {
    const { cloud, script } = gone()
    return withPage(script, ({ act, asks, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        cloud.lost = true
        yield* Effect.forkChild(act({ _tag: "CheckAgain" }))
        yield* settle
        const asked = yield* Effect.forkChild(Effect.flip(asks("Region")))
        yield* settle
        yield* TestClock.adjust(LIMITS.suggestWaitMillis)
        expect(yield* Fiber.join(asked)).toMatchObject({ reason: "tookTooLong" })
      }),
    )
  })

  it("lets an ask go on where whoever looked for it gave up", () => {
    const { cloud, script } = gone()
    return withPage(script, ({ act, asks, signIn }) =>
      Effect.gen(function* () {
        yield* signIn
        cloud.lost = true
        const again = yield* Effect.forkChild(act({ _tag: "CheckAgain" }))
        yield* settle
        const asked = yield* Effect.forkChild(asks("Region"))
        yield* settle
        yield* Fiber.interrupt(again)
        yield* settle
        expect(asked.pollUnsafe()).toBeDefined()
      }),
    )
  })
})

describe("a sign-out while a list hangs", () => {
  // Like a plugin that answers one call at a time: a sign-out waits for the list before it.
  const oneAtATime = () => {
    const lock = Semaphore.makeUnsafe(1)
    const gate = Deferred.makeUnsafe<void>()
    const out = Deferred.makeUnsafe<void>()
    const cloud = { hangs: true, stopped: [] as Array<string> }
    const read = (what: string) =>
      lock.withPermit(
        Effect.suspend(() => (cloud.hangs ? Deferred.await(gate) : Effect.void)).pipe(
          Effect.onInterrupt(() => Effect.sync(() => cloud.stopped.push(what))),
        ),
      )
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      choices: (list) => Effect.as(read(list), [{ value: list, label: list }]),
      signOut: lock.withPermit(Effect.void),
    }
    return { cloud, gate, out, lock, script }
  }

  it("goes through at once, stops the list, and tells who waited for it to sign in", () => {
    const { cloud, script } = oneAtATime()
    return withPage(script, ({ act, asks, calls, signIn, until }) =>
      Effect.gen(function* () {
        yield* signIn
        const asked = yield* Effect.forkChild(asks("Region"))
        yield* settle
        yield* Effect.forkChild(act({ _tag: "SignOut" }))
        yield* until("SignedOut")
        expect(yield* Fiber.join(asked)).toEqual(SIGN_IN)
        expect(cloud.stopped).toEqual(["region"])
        expect(listCalls(calls)).toHaveLength(1)
      }),
    )
  })

  const STEP = `${PAGE}\n<Run id="deploy" command="deploy" envFrom={["cloud"]} />\n`
  const SIGNED_OUT = {
    _tag: "Failed",
    error: {
      message: "cloud could not give the run its credentials: cloud is no longer signed in.",
      credential: { block: "cloud", kind: "notSignedIn" },
    },
  }

  // Stopping a call ends the process, and every call behind it fails with that end.
  const ending = () => {
    const one = oneAtATime()
    const plugin = { ended: false }
    const script: ScriptedProvider = {
      ...one.script,
      choices: (list) =>
        one.script.choices!(list, Option.none()).pipe(
          Effect.onInterrupt(() => Effect.sync(() => (plugin.ended = true))),
        ),
      env: one.lock.withPermit(
        Effect.suspend(() =>
          plugin.ended
            ? refusal("providerFailed", "The cloud credential plugin stopped with exit code 0.")
            : Effect.succeed(envOf({ account: "111" })),
        ),
      ),
    }
    return { ...one, plugin, script }
  }

  const stepEnd = (block: Page["block"]) =>
    Effect.gen(function* () {
      for (let look = 0; look < 100; look++) {
        const status = statusOf((yield* block("deploy")) as BlockView)
        if (status?._tag === "Failed" || status?._tag === "Done") return status
        yield* settle
      }
      throw new Error("the step never ended")
    })

  it("tells a step that waited for its credentials behind the list that it is signed out", () => {
    const { script } = ending()
    return withPage(
      script,
      ({ act, asks, block, run, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          yield* Effect.forkChild(asks("Region"))
          yield* settle
          yield* run("deploy")
          yield* settle
          yield* act({ _tag: "SignOut" })
          expect(yield* stepEnd(block)).toMatchObject(SIGNED_OUT)
        }),
      { page: STEP },
    )
  })

  it("tells a step run while it signs out the same", () => {
    const { out, plugin, script } = ending()
    return withPage(
      {
        ...script,
        signOut: Effect.suspend(() => {
          plugin.ended = true
          return Deferred.await(out)
        }),
      },
      ({ act, block, run, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          const signingOut = yield* Effect.forkChild(act({ _tag: "SignOut" }))
          yield* settle
          yield* run("deploy")
          expect(yield* stepEnd(block)).toMatchObject(SIGNED_OUT)
          yield* Deferred.succeed(out, undefined)
          yield* Fiber.join(signingOut)
        }),
      { page: STEP },
    )
  })

  it("keeps a step's own error while the sign-in is the same one", () => {
    let fails = false
    return withPage(
      {
        ...signedInAt("111"),
        env: Effect.suspend(() =>
          fails
            ? refusal("providerFailed", "the plugin broke")
            : Effect.succeed(envOf({ account: "111" })),
        ),
      },
      ({ block, run, signIn }) =>
        Effect.gen(function* () {
          yield* signIn
          fails = true
          yield* run("deploy")
          expect(yield* stepEnd(block)).toMatchObject({
            _tag: "Failed",
            error: { message: "cloud could not give the run its credentials: the plugin broke" },
          })
        }),
      { page: STEP },
    )
  })

  it("starts no list read while it signs out", () => {
    const { cloud, out, script } = oneAtATime()
    return withPage(
      { ...script, signOut: Deferred.await(out) },
      ({ act, asks, calls, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          const signingOut = yield* Effect.forkChild(act({ _tag: "SignOut" }))
          yield* settle
          cloud.hangs = false
          expect(yield* Fiber.join(asked)).toEqual(SIGN_IN)
          for (const field of ["Region", "Account"]) expect(yield* asks(field)).toEqual(SIGN_IN)
          expect(listCalls(calls)).toHaveLength(1)
          yield* Deferred.succeed(out, undefined)
          yield* Fiber.join(signingOut)
          yield* until("SignedOut")
        }),
    )
  })

  it("leaves the lists of another sign-in block going", () => {
    const { gate, script } = oneAtATime()
    const other = oneAtATime()
    let opened = 0
    return withPage(
      {
        ...script,
        // Both blocks have this script: the second list is the other block's.
        choices: (list) =>
          Effect.suspend(() =>
            (opened++ === 0 ? script : other.script).choices!(list, Option.none()),
          ),
        signOut: Effect.void,
      },
      ({ act, asks, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          yield* act({ _tag: "SignIn", method: "sso", fields: {} }, "other")
          yield* until("Ready", "other")
          const first = yield* Effect.forkChild(asks("Region"))
          yield* settle
          const second = yield* Effect.forkChild(asks("Region", "", "second"))
          yield* settle
          yield* act({ _tag: "SignOut" })
          expect(yield* Fiber.join(first)).toEqual(SIGN_IN)
          expect(other.cloud.stopped).toEqual([])
          yield* Deferred.succeed(other.gate, undefined)
          expect(yield* Fiber.join(second)).toEqual(items(["region", "region"]))
          yield* Deferred.succeed(gate, undefined)
        }),
      {
        page: `${PAGE}\n<CloudLogin id="other" detect={false} />\n\n<Form id="second" suggestFrom={["other"]}>\n\n\`\`\`yaml\n${JSON.stringify(FIELDS)}\n\`\`\`\n\n</Form>\n`,
      },
    )
  })

  it("stops a list begun before a switch to another account", () => {
    const { cloud, script } = oneAtATime()
    return withPage(script, ({ act, asks, signIn, until }) =>
      Effect.gen(function* () {
        yield* signIn
        const asked = yield* Effect.forkChild(asks("Region"))
        yield* settle
        yield* act({ _tag: "ChangeTarget", level: "account" })
        yield* until("ChoosingTarget")
        yield* act({ _tag: "ChooseTarget", level: "account", id: "222" })
        yield* until("ChoosingTarget")
        yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
        yield* until("Ready")
        expect(cloud.stopped).toEqual([])
        yield* act({ _tag: "SignOut" })
        yield* until("SignedOut")
        expect(cloud.stopped).toEqual(["region"])
        expect(yield* Fiber.join(asked)).toEqual(SIGN_IN)
      }),
    )
  })

  it("is the only thing that stops a list: not a change of target, a closed list or a run", () => {
    const { cloud, gate, script } = oneAtATime()
    return withPage(script, ({ act, asks, run, signIn, until }) =>
      Effect.gen(function* () {
        yield* signIn
        const asked = yield* Effect.forkChild(asks("Region"))
        yield* settle
        yield* act({ _tag: "ChangeTarget", level: "account" })
        yield* until("ChoosingTarget")
        yield* act({ _tag: "Cancel" })
        yield* until("Ready")
        yield* run("keys")
        yield* settle
        yield* Fiber.interrupt(asked)
        yield* settle
        expect(cloud.stopped).toEqual([])
        yield* Deferred.succeed(gate, undefined)
      }),
    )
  })

  it("that fails says so, and lists are asked for again after the next sign-in", () => {
    const { cloud, script } = oneAtATime()
    return withPage(
      { ...script, signOut: refusal("network", "The cloud did not answer.") },
      ({ act, asks, block, signIn, until }) =>
        Effect.gen(function* () {
          yield* signIn
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          yield* act({ _tag: "SignOut" })
          yield* until("SignedOut")
          expect(asCredential((yield* block("cloud")) as BlockView).credential).toMatchObject({
            lastError: { message: "The cloud did not answer." },
          })
          expect(yield* Fiber.join(asked)).toEqual(SIGN_IN)
          cloud.hangs = false
          yield* act({ _tag: "SignIn", method: "sso", fields: {} })
          yield* until("Ready")
          expect(yield* asks("Region")).toEqual(items(["region", "region"]))
        }),
    )
  })
})

describe("an ask while the sign-in works on its own", () => {
  const PROMPT = Stream.make({ _tag: "Waiting" as const })

  // The role picked needs a sign-in of its own, which ends when the gate opens.
  const roleBehindSignIn = (failing = false) => {
    const gate = Deferred.makeUnsafe<void>()
    let signed = false
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      info: {
        ...INFO,
        levels: [INFO.levels[0]!, { ...INFO.levels[1]!, reach: true }],
      },
      signIn: () =>
        Stream.make({
          _tag: "SignedIn" as const,
          identity: { ...identityAt("111"), targets: { account: ACCOUNTS[0]! } },
        }),
      select: () =>
        signed
          ? Effect.succeed(identityAt("111"))
          : Effect.fail(
              new CredentialError({
                kind: "interactionRequired",
                message: "Sign in to Admin first.",
                interaction: { level: "role", id: "Admin" },
              }),
            ),
      signInTo: () =>
        Stream.concat(
          PROMPT,
          Stream.fromEffectDrain(
            Effect.andThen(
              Deferred.await(gate),
              failing
                ? refusal("accessDenied")
                : Effect.sync(() => {
                    signed = true
                  }),
            ),
          ),
        ),
    }
    return { gate, script }
  }

  const signingInTo = ({ act, trust, until }: Page) =>
    Effect.gen(function* () {
      yield* trust
      yield* until("SignedOut")
      yield* act({ _tag: "SignIn", method: "sso", fields: {} })
      yield* until("ChoosingTarget")
      yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
      yield* settle
      yield* until("ChoosingTarget")
      yield* act({ _tag: "SignInTo", level: "role", id: "Admin" })
      yield* until("SigningInTo")
    })

  it("is told to sign in at once while a sign-in to a target waits for a person", () => {
    const { gate, script } = roleBehindSignIn()
    return withPage(script, (page) =>
      Effect.gen(function* () {
        yield* signingInTo(page)
        const before = listCalls(page.calls).length
        expect(yield* page.asks("Region")).toEqual(SIGN_IN)
        expect(listCalls(page.calls)).toHaveLength(before)
        yield* Deferred.succeed(gate, undefined)
        yield* page.until("Ready")
        expect(yield* page.asks("Region")).toMatchObject({ _tag: "Items" })
        expect(listCalls(page.calls).slice(before)).toEqual([["choices", "region", null]])
      }),
    )
  })

  it("is told to sign in while the sign-in to the target lasts, and after it fails", () => {
    const { gate, script } = roleBehindSignIn(true)
    return withPage(script, (page) =>
      Effect.gen(function* () {
        yield* signingInTo(page)
        const before = listCalls(page.calls).length
        expect(yield* page.asks("Region")).toEqual(SIGN_IN)
        yield* Deferred.succeed(gate, undefined)
        yield* settle
        expect(yield* page.asks("Region")).toEqual(SIGN_IN)
        expect(listCalls(page.calls)).toHaveLength(before)
      }),
    )
  })

  const KEYED = PAGE.replace("detect={false}", 'keysFrom="keys"')

  it("waits while a login that was confirmed is taken", () => {
    const gate = Deferred.makeUnsafe<void>()
    return withPage(
      {
        ...signedInAt("111"),
        detect: () => Effect.succeed(Option.some({ identity: identityAt("111"), source: "keys" })),
        env: Effect.as(Deferred.await(gate), envOf({ account: "111" })),
      },
      ({ act, asks, run, trust, until }) =>
        Effect.gen(function* () {
          yield* trust
          yield* run("keys")
          yield* until("Found")
          expect(yield* asks("Region")).toEqual(SIGN_IN)
          yield* act({ _tag: "Confirm" })
          yield* until("Confirming")
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          expect(asked.pollUnsafe()).toBeUndefined()
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(asked)).toMatchObject({ _tag: "Items" })
        }),
      { page: KEYED },
    )
  })

  const looking = () => {
    const gate = Deferred.makeUnsafe<void>()
    const script: ScriptedProvider = {
      ...signedInAt("111"),
      detect: () => Effect.as(Deferred.await(gate), Option.none()),
    }
    return { gate, script, page: PAGE.replace(" detect={false}", "") }
  }

  it("waits while a login is looked for, and is told to sign in where there is none", () => {
    const { gate, script, page } = looking()
    return withPage(
      script,
      ({ asks, trust, until }) =>
        Effect.gen(function* () {
          yield* trust
          yield* until("Detecting")
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          expect(asked.pollUnsafe()).toBeUndefined()
          yield* Deferred.succeed(gate, undefined)
          expect(yield* Fiber.join(asked)).toEqual(SIGN_IN)
        }),
      { page },
    )
  })

  it("goes on to the sign-in that starts over under it while it waits", () => {
    const { gate, script } = looking()
    let runs = 0
    const ids = defineTask({
      ...keys,
      name: "Ids",
      outputs: () => ({ account: { sensitive: false } }),
      run: () =>
        Stream.sync(() => ({ _tag: "Output" as const, key: "account", value: `${++runs}` })),
    })
    return withPage(
      script,
      ({ asks, run, trust }) =>
        Effect.gen(function* () {
          yield* trust
          yield* run("ids")
          yield* settle
          const asked = yield* Effect.forkChild(asks("Region"))
          yield* settle
          expect(asked.pollUnsafe()).toBeUndefined()
          yield* run("ids")
          yield* settle
          yield* Deferred.succeed(gate, undefined)
          yield* settle
          expect(asked.pollUnsafe()).toBeDefined()
        }),
      {
        registry: { ...registry, Ids: ids } as typeof registry,
        page: `<Ids id="ids" />\n\n${PAGE.replace("detect={false}", 'account="{{ .outputs.ids.account }}"')}`,
      },
    )
  })

  it("is told to sign in at once where the sign-in waits for a block to be run", () =>
    withPage(
      signedInAt("111"),
      ({ asks, trust }) =>
        Effect.gen(function* () {
          yield* trust
          yield* settle
          expect(yield* asks("Region")).toEqual(SIGN_IN)
        }),
      { page: KEYED },
    ))
})
