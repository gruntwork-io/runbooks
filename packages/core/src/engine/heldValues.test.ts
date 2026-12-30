import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Deferred, Effect, Exit, Layer, Option, Redacted, Schema, Scope, Stream } from "effect"
import {
  BlockId,
  CredentialError,
  defineCredential,
  ReachRole,
} from "@runbooks/blocks-core/contract"
import { givenOf } from "@runbooks/blocks-core/given"
import type { CredentialAction, CredentialState } from "../credential/lifecycle.ts"
import {
  type CredentialEnv,
  CredentialProviders,
  type Identity,
  type ProviderConfig,
  type ProviderInfo,
  type Reached,
  type SignInEvent,
  type Target,
} from "../credential/provider.ts"
import type { HeldRequest } from "../credential/heldRequest.ts"
import { MASK, sensitiveOutput } from "../domain/exec/outputValues.ts"
import { clearRegisteredSecrets, registerSecret } from "../domain/vcs/redact.ts"
import type { CredentialProvider } from "../credential/provider.ts"
import { type EnvSession, type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { firstLeak } from "../test-utils/secretLeaks.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential } from "../test-utils/views.ts"
import { makeCredentialStore } from "./credentialStore.ts"
import { makeCredentials } from "./credentials.ts"
import { Engine } from "./engine.ts"
import {
  BlockView,
  Caller,
  EventEnvelope,
  type EventEnvelope as Envelope,
  SessionView,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const HELD = "acct-REAL-0123456789"

const INFO: ProviderInfo = {
  methods: [
    {
      name: "sso",
      label: "SSO",
      fields: [{ name: "startUrl", label: "Start URL", required: true, secret: false }],
    },
  ],
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn" },
  ],
  sources: [],
  requirements: ["scopes"],
  names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "token"],
}

const who = (account: string, role: string | null = "Admin"): Identity => ({
  principal: `arn:cloud::${account}:role/${role ?? "none"}`,
  kind: "role",
  method: "sso",
  targets: {
    account: { id: account, name: `acct-${account}` },
    role: role === null ? null : { id: role, name: role },
  },
})

const cloudEnv = (token: string, account = "111"): CredentialEnv => ({
  values: [
    { name: "CLOUD_TOKEN", value: Redacted.make(token), sensitive: true, to: ["env"], file: false },
    {
      name: "CLOUD_ACCOUNT",
      value: Redacted.make(account),
      sensitive: false,
      to: ["env"],
      file: false,
    },
    {
      name: "account",
      value: Redacted.make(account),
      sensitive: false,
      to: ["output"],
      file: false,
    },
    { name: "token", value: Redacted.make(token), sensitive: true, to: ["output"], file: false },
  ],
  expiresAt: Option.none(),
})

const found = (identity: Identity, source = "env") =>
  Effect.succeed(Option.some({ identity, source }))

const credentialError = (kind: CredentialError["kind"], message: string, more = {}) =>
  new CredentialError({ kind, message, ...more })

const cloud =
  (script: Partial<ScriptedProvider> = {}) =>
  (_config: ProviderConfig): ScriptedProvider => ({
    info: INFO,
    env: Effect.succeed(cloudEnv("tok-SECRET")),
    ...script,
  })

const signedIn = (identity: Identity): SignInEvent => ({ _tag: "SignedIn", identity })

const TENANT_INFO: ProviderInfo = {
  ...INFO,
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "tenant", label: "Tenant", chosen: "afterSignIn", optional: true, reach: true },
  ],
}

const ROLE_DECL = ReachRole

const tenantLogin = defineCredential({
  name: "HeldLogin",
  since: "0.1.0",
  class: "credential",
  props: Schema.Struct({
    account: Schema.optionalKey(Schema.String),
    mode: Schema.optionalKey(
      Schema.String.check(
        Schema.makeFilter((text) =>
          /^(fast|slow|\{\{.*\}\})$/.test(text) ? undefined : `${text} is not a mode`,
        ),
      ),
    ),
    tenants: Schema.optionalKey(Schema.Array(ROLE_DECL)),
    note: Schema.optionalKey(Schema.String),
    form: Schema.optionalKey(Schema.Boolean),
    detect: Schema.optionalKey(Schema.Boolean),
    levels: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          field: Schema.optionalKey(Schema.String),
          hint: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  }),
  children: { kind: "none" },
  references: {},
  effects: ["network"],
  scope: "azure",
  provider: "cloud",
  envNames: ["CLOUD_TOKEN", "CLOUD_ACCOUNT"],
  outputs: () => ({ account: { sensitive: false }, token: { sensitive: true } }),
  request: (p) => ({
    detect: p.detect === false ? [] : [{ kind: "env", prefix: Option.none() }],
    pins: givenOf({ account: p.account }),
    requirements: [],
    settings: {},
    methods: Option.none(),
    defaultMethod: Option.none(),
    methodDefaults: {},
    levels:
      p.form === true
        ? { ...p.levels, host: { ...p.levels?.["host"], look: { label: "Host" } } }
        : (p.levels ?? {}),
  }),
  instruction: () => [],
  reach: {
    prop: "tenants",
    level: "tenant",
    noun: { one: "tenant", many: "tenants" },
    env: "TENANT_",
    roles: (p) => p.tenants ?? [],
  },
})

let calls: ProviderCall[] = []
let log: ReadonlyArray<Envelope> = []

const argsOf = (block: string, method: ProviderCall["method"]) =>
  calls.filter((call) => call.block === block && call.method === method).map((call) => call.args)

const extended = (
  extra: Partial<CredentialProvider>,
  scripts: Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>,
): Layer.Layer<CredentialProviders> =>
  Layer.effect(
    CredentialProviders,
    Effect.gen(function* () {
      const inner = yield* CredentialProviders
      return {
        open: (name: string, config: ProviderConfig) =>
          Effect.map(inner.open(name, config), (provider) => ({ ...provider, ...extra })),
      }
    }),
  ).pipe(Layer.provide(testCredentialProviders(scripts, calls)))

const withCloud = <A>(
  runbook: string,
  scripts: Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>,
  use: UseEnvSession<A>,
  options: {
    readonly extra?: Partial<CredentialProvider>
    readonly agents?: boolean
    readonly formValues?: "live"
  } = {},
): Promise<A> => {
  calls = []
  log = []
  const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: {},
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
      spawner: spawner.layer,
      providers:
        options.extra === undefined
          ? testCredentialProviders(scripts, calls)
          : extended(options.extra, scripts),
      blocks: { HeldLogin: tenantLogin },
      ...(options.formValues === undefined ? {} : { formValues: options.formValues }),
      ...(options.agents === true ? { settings: testSettingsStore({ agentAccess: true }) } : {}),
    },
    (rb) =>
      Effect.gen(function* () {
        const result = yield* use(rb)
        log = yield* rb.close
        return result
      }),
  )
}

const encodeLog = Schema.encodeSync(Schema.toCodecJson(Schema.Array(EventEnvelope)))
const encodeView = Schema.encodeSync(Schema.toCodecJson(BlockView))
const encodeSession = Schema.encodeSync(Schema.toCodecJson(SessionView))

const eventsText = (): string => JSON.stringify(encodeLog(log))

const sessionViewOf = Effect.gen(function* () {
  const engine = yield* Engine
  const [summary] = yield* engine.listSessions
  if (summary === undefined) return yield* Effect.die(new Error("no session is open"))
  return yield* engine.getSession({ session: summary.session })
})

/** What every client reads of a block now: its view, the session's, and what its outputs are. */
const clientsRead = (rb: EnvSession, block: string) =>
  Effect.gen(function* () {
    const view = yield* rb.view(block)
    const session = yield* sessionViewOf
    return JSON.stringify([
      encodeView(view),
      encodeSession(session),
      Object.keys(yield* rb.outputs),
    ])
  })

const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideService(command, Caller, { origin: "agent" })

const confirm = (approval: string) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const [open] = yield* engine.listSessions
    if (open === undefined) throw new Error("No session is open.")
    return yield* engine.resolveApproval({
      session: open.session,
      approval: approval as never,
      approve: true,
    })
  })

const formOf = (name = "acct", value = HELD) =>
  `<Form id="config">\n\`\`\`yaml\n- name: ${name}\n  type: string\n  sensitive: true\n  default: ${value}\n\`\`\`\n</Form>`

const READS = "{{ .inputs.acct }}"

const noHeldValueIn = (text: string, values: ReadonlyArray<string> = [HELD]) =>
  expect(firstLeak(text, values)).toBeUndefined()

describe("a credential block whose pin reads a sensitive input (AwsAuth's ssoAccountId, AzureAuth's tenantId)", () => {
  const runbook = `${formOf()}\n\n<CloudLogin id="cloud" account="${READS}" role="Admin" inputsId="config" />`
  const following = (config: ProviderConfig, principal?: string): ScriptedProvider => {
    let pinned = ""
    return cloud({
      detect: (_sources, { pins }) => {
        pinned = pins["account"] ?? ""
        const identity = who(pinned, "Admin")
        return found({ ...identity, principal: principal ?? identity.principal })
      },
      select: (targets) => Effect.succeed(who(pinned, targets["role"])),
    })(config)
  }
  const script = { cloud: following }

  it("gives the provider the real value, and shows the identity, the events, the block and the session with it masked", async () => {
    let read = ""
    await withCloud(runbook, script, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "Ready")
        expect(state).toMatchObject({
          identity: {
            principal: `arn:cloud::${MASK}:role/Admin`,
            targets: { account: { id: MASK, name: `acct-${MASK}` }, role: { id: "Admin" } },
          },
        })
        read = yield* clientsRead(rb, "cloud")
      }),
    )
    expect(argsOf("cloud", "detect")[0]?.[1]).toMatchObject({ pins: { account: HELD } })
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
    expect(eventsText()).toContain(`arn:cloud::${MASK}:role/Admin`)
  })

  it("shows the same state through get_block as through the event that moved it", async () => {
    let view: unknown
    await withCloud(runbook, script, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "Ready")
        view = asCredential(yield* rb.view("cloud")).credential
        expect(view).toEqual(state)
      }),
    )
  })

  it("starts over, with the new real value, when the input it reads changes", async () => {
    const keeping = { cloud: (config: ProviderConfig) => following(config, who(HELD).principal) }
    await withCloud(runbook, keeping, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        yield* rb.set("config", { acct: "acct-NEXT-9876543210" })
        expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
        yield* rb.until("cloud", "Detecting")
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(argsOf("cloud", "detect").map(([, constraints]) => constraints)).toMatchObject([
      { pins: { account: HELD } },
      { pins: { account: "acct-NEXT-9876543210" } },
    ])
    expect(log.filter(({ event }) => event._tag === "CredentialStartedOver")).toHaveLength(1)
    noHeldValueIn(eventsText(), [HELD, "acct-NEXT-9876543210"])
  })
})

describe("a sign-in method's default that reads a sensitive input (AzureAuth's tenantId)", () => {
  const runbook = `${formOf()}\n\n<CloudLogin id="cloud" detect={false} defaults={{ sso: { startUrl: "${READS}" } }} inputsId="config" />`
  const SSO = (fields: Record<string, string>): CredentialAction => ({
    _tag: "SignIn",
    method: "sso",
    fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Redacted.make(v)])),
  })
  const script = {
    cloud: cloud({
      signIn: () => Stream.make(signedIn(who("111"))),
      targets: () => Effect.succeed([{ id: "Admin", name: "Admin" }]),
      select: (targets) => Effect.succeed(who("111", targets["role"])),
    }),
  }
  const startUrlGiven = () => {
    const [, fields] = argsOf("cloud", "signIn")[0] ?? []
    const given = (fields as Record<string, Redacted.Redacted<string>> | undefined)?.["startUrl"]
    return given === undefined ? undefined : Redacted.value(given)
  }

  it("shows the default as <redacted>", async () => {
    let read = ""
    await withCloud(runbook, script, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "SignedOut")
        expect(state._tag === "SignedOut" && state.methods[0]?.defaults).toEqual({ startUrl: MASK })
        read = yield* clientsRead(rb, "cloud")
      }),
    )
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
  })

  it("signs in with the real value when the form sends the default back untouched", async () => {
    await withCloud(runbook, script, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SSO({ startUrl: MASK }))
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(startUrlGiven()).toBe(HELD)
    noHeldValueIn(eventsText())
  })

  it("signs in with the real value when the form sends no field", async () => {
    await withCloud(runbook, script, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SSO({}))
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(startUrlGiven()).toBe(HELD)
  })

  for (const agent of [false, true]) {
    it(`refuses a default read before its value changed, from ${agent ? "an agent" : "a person"}, and takes the one shown now`, async () => {
      await withCloud(
        runbook,
        script,
        (rb) =>
          Effect.gen(function* () {
            const startUrl = (state: { readonly _tag: string }) =>
              (state as Extract<CredentialState, { _tag: "SignedOut" }>).methods[0]?.defaults[
                "startUrl"
              ]
            yield* rb.submit("config")
            expect(startUrl(yield* rb.until("cloud", "SignedOut"))).toBe(MASK)
            yield* rb.set("config", { acct: "acct-NEXT-9876543210" })
            expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
            const now = startUrl(yield* rb.until("cloud", "SignedOut")) ?? ""
            expect(now).toStartWith(`${MASK} (`)
            const send = rb.act("cloud", SSO({ startUrl: MASK }))
            expect((yield* agent ? asAgent(send) : send)._tag).toBe("NotOffered")
            expect(argsOf("cloud", "signIn")).toEqual([])
            expect(yield* rb.act("cloud", SSO({ startUrl: now }))).toEqual({ _tag: "Accepted" })
            yield* rb.until("cloud", "Ready")
          }),
        { agents: true },
      )
      expect(startUrlGiven()).toBe("acct-NEXT-9876543210")
    })
  }

  for (const agent of [false, true]) {
    it(`refuses a default read before it became empty, from ${agent ? "an agent" : "a person"}, and hands the provider nothing`, async () => {
      let refused: unknown
      await withCloud(
        runbook,
        script,
        (rb) =>
          Effect.gen(function* () {
            yield* rb.submit("config")
            yield* rb.until("cloud", "SignedOut")
            yield* rb.set("config", { acct: "" })
            expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
            yield* rb.until("cloud", "SignedOut")
            const send = rb.act("cloud", SSO({ startUrl: MASK }))
            refused = yield* agent ? asAgent(send) : send
          }),
        { agents: true },
      )
      expect(refused).toMatchObject({
        _tag: "NotOffered",
        message: `Start URL: ${MASK} stands for no value now. Type a value.`,
      })
      expect(argsOf("cloud", "signIn")).toEqual([])
    })
  }

  it("signs in with a <redacted> the author wrote as the default", async () => {
    await withCloud(runbook.replace(READS, MASK), script, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.act("cloud", SSO({ startUrl: MASK }))).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(startUrlGiven()).toBe(MASK)
  })

  it("refuses a secret field sent as its held default's mask, and takes any other text", async () => {
    const secret: ProviderInfo = {
      ...INFO,
      methods: [
        {
          name: "sso",
          label: "SSO",
          fields: [{ name: "startUrl", label: "Token", required: true, secret: true }],
        },
      ],
    }
    const withSecret = (config: ProviderConfig) => ({ ...script.cloud(config), info: secret })
    await withCloud(runbook, { cloud: withSecret }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        expect((yield* rb.act("cloud", SSO({ startUrl: MASK })))._tag).toBe("NotOffered")
        expect(argsOf("cloud", "signIn")).toEqual([])
        expect(yield* rb.act("cloud", SSO({ startUrl: `my-${MASK}` }))).toEqual({
          _tag: "Accepted",
        })
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(startUrlGiven()).toBe(`my-${MASK}`)
  })

  it("signs in with what a person typed over the default", async () => {
    await withCloud(runbook, script, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SSO({ startUrl: "https://typed.example/start" }))
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(startUrlGiven()).toBe("https://typed.example/start")
  })
})

describe("a credential block that reads a sensitive input, whose provider lists a target with its value", () => {
  const ACCOUNTS: ReadonlyArray<Target> = [
    { id: HELD, name: `Held ${HELD}` },
    { id: "222", name: "Other" },
  ]
  const runbook = `${formOf()}\n\n<CloudLogin id="cloud" detect={false} region="${READS}" inputsId="config" />`
  const SSO: CredentialAction = { _tag: "SignIn", method: "sso", fields: {} }
  const listing = (accounts = ACCOUNTS) =>
    cloud({
      signIn: () => Stream.make(signedIn({ ...who("111"), targets: {} })),
      targets: (level) =>
        Effect.succeed(level === "account" ? accounts : [{ id: "Admin", name: "Admin" }]),
      select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
    })
  const choosing = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.until("cloud", "SignedOut")
      yield* rb.act("cloud", SSO)
      return yield* rb.until("cloud", "ChoosingTarget")
    })

  it("opens the provider with the real value in its settings, and shows each option with the value masked", async () => {
    let read = ""
    await withCloud(runbook, { cloud: listing() }, (rb) =>
      Effect.gen(function* () {
        const state = yield* choosing(rb)
        expect(state._tag === "ChoosingTarget" && state.options).toEqual([
          { id: MASK, name: `Held ${MASK}` },
          { id: "222", name: "Other" },
        ])
        read = yield* clientsRead(rb, "cloud")
      }),
    )
    expect(argsOf("cloud", "open")[0]?.[1]).toMatchObject({ settings: { defaultRegion: HELD } })
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
  })

  it("shows <redacted> for a hint that reads the value, under a level's targets", async () => {
    let read = ""
    await withCloud(
      `${formOf()}\n\n<HeldLogin id="cloud" detect={false} levels={{ account: { hint: "Not ${READS}." } }} inputsId="config" />`,
      { cloud: listing() },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* choosing(rb)).toMatchObject({ hint: MASK })
          read = yield* clientsRead(rb, "cloud")
        }),
    )
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
  })

  it("maps a ChooseTarget with the masked id to the real target, and chooses it", async () => {
    await withCloud(runbook, { cloud: listing() }, (rb) =>
      Effect.gen(function* () {
        yield* choosing(rb)
        expect(
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: MASK }),
        ).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "ChoosingTarget")
        yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" })
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: HELD, role: "Admin" }]])
    noHeldValueIn(eventsText())
  })

  it("refuses a masked id that two targets share, listing the offered ids masked, and chooses nothing", async () => {
    const twins = [
      { id: HELD, name: "one" },
      { id: HELD.toUpperCase(), name: "two" },
    ]
    await withCloud(runbook, { cloud: listing(twins) }, (rb) =>
      Effect.gen(function* () {
        yield* choosing(rb)
        const refused = yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: MASK })
        expect(refused).toEqual({
          _tag: "NotOffered",
          field: "id",
          value: MASK,
          offered: [`${MASK} (1)`, `${MASK} (2)`],
        })
        expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("ChoosingTarget")
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
    noHeldValueIn(eventsText())
  })

  it("lists the masked ids of the targets on a refusal of an id that is none of them, not the real ones", async () => {
    await withCloud(runbook, { cloud: listing() }, (rb) =>
      Effect.gen(function* () {
        yield* choosing(rb)
        const refused = yield* rb.act("cloud", {
          _tag: "ChooseTarget",
          level: "account",
          id: "nope",
        })
        expect(refused).toEqual({
          _tag: "NotOffered",
          field: "id",
          value: "nope",
          offered: [MASK, "222"],
        })
      }),
    )
  })

  it("holds an agent's ChooseTarget for approval naming the masked id and name, and chooses the real target once approved", async () => {
    await withCloud(
      runbook,
      { cloud: listing() },
      (rb) =>
        Effect.gen(function* () {
          yield* choosing(rb)
          const asked = yield* asAgent(
            rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: MASK }),
          )
          if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
          const view = asCredential(yield* rb.view("cloud"))
          expect(view.approval).toMatchObject({
            action: "ChooseTarget",
            target: { level: "account", id: MASK, name: `Held ${MASK}` },
          })
          noHeldValueIn(JSON.stringify(encodeView(view)))
          expect(argsOf("cloud", "select")).toEqual([])
          yield* confirm(asked.approval)
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" })
          yield* rb.until("cloud", "Ready")
        }),
      { agents: true },
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: HELD, role: "Admin" }]])
    noHeldValueIn(eventsText())
  })

  const LONG = `acct-LONG-${"abcdefghij".repeat(25)}`
  const ACROSS = `${"x".repeat(190)}${HELD}`
  const accountsWith = (id: string): ReadonlyArray<Target> => [
    { id, name: `Held ${id}` },
    ...ACCOUNTS.filter((account) => account.id !== id),
  ]
  const approvalNow = (rb: EnvSession) =>
    Effect.map(rb.view("cloud"), (view) => asCredential(view).approval)
  const agentsCard = (rb: EnvSession, id: string) =>
    Effect.gen(function* () {
      yield* asAgent(rb.act("cloud", { _tag: "ChooseTarget", level: "account", id }))
      const card = yield* approvalNow(rb)
      if (card === undefined) return yield* Effect.die(new Error("no approval is open"))
      return card
    })
  const askedBeforeHiding = (
    id: string,
    after: (
      card: Effect.Success<ReturnType<typeof agentsCard>>,
      rb: EnvSession,
    ) => ReturnType<UseEnvSession<void>>,
    value = HELD,
  ) => {
    const form = `<Form id="config">\n\`\`\`yaml\n- name: acct\n  type: string\n  sensitive: true\n  default: ${value}\n- name: hide\n  type: string\n  default: ""\n\`\`\`\n</Form>`
    const region = `{{ if .inputs.hide }}${READS}{{ else }}${value}{{ end }}`
    return withCloud(
      `${form}\n\n<CloudLogin id="cloud" detect={false} region="${region}" inputsId="config" />`,
      { cloud: listing(accountsWith(id)) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* choosing(rb)
          const card = yield* agentsCard(rb, id)
          yield* rb.set("config", { hide: "yes" })
          yield* rb.submit("config")
          yield* after(card, rb)
        }),
      { agents: true },
    )
  }

  it("withdraws an agent's approval that names a value the block hides from now on, and draws the next one masked", async () => {
    await askedBeforeHiding(HELD, (card, rb) =>
      Effect.gen(function* () {
        expect(card).toMatchObject({ target: { id: HELD, name: `Held ${HELD}` } })
        expect(yield* approvalNow(rb)).toBeUndefined()
        expect(Exit.isFailure(yield* Effect.exit(confirm(card.approval)))).toBe(true)
        expect(yield* agentsCard(rb, MASK)).toMatchObject({
          target: { id: MASK, name: `Held ${MASK}` },
        })
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it("keeps an agent's approval that names nothing the block hides from now on", async () => {
    await askedBeforeHiding("222", (card, rb) =>
      Effect.gen(function* () {
        expect(yield* approvalNow(rb)).toEqual(card)
      }),
    )
  })

  for (const [what, id, value] of [
    ["of over 200 characters", LONG, LONG],
    ["that the cut at 200 characters splits", ACROSS, HELD],
  ] as const)
    it(`withdraws an agent's approval that names a value ${what}, once the block hides it`, async () => {
      await askedBeforeHiding(
        id,
        (card, rb) =>
          Effect.gen(function* () {
            expect(card).toMatchObject({ target: { id: `${id.slice(0, 199)}…` } })
            expect(yield* approvalNow(rb)).toBeUndefined()
          }),
        value,
      )
    })

  for (const [what, id, value, shown] of [
    ["a value", HELD, HELD, MASK],
    ["a value of over 200 characters", LONG, LONG, MASK],
    ["a value that the cut at 200 characters splits", ACROSS, HELD, `${"x".repeat(190)}${MASK}`],
  ] as const)
    it(`draws ${what} masked in the approval of an agent that sends it in clear, and chooses the real target once approved`, async () => {
      await withCloud(
        runbook.replace(HELD, value),
        { cloud: listing(accountsWith(id)) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.submit("config")
            yield* choosing(rb)
            const card = yield* agentsCard(rb, id)
            expect(card).toMatchObject({ target: { level: "account", id: shown } })
            noHeldValueIn(yield* clientsRead(rb, "cloud"), [value])
            yield* confirm(card.approval)
            yield* rb.until("cloud", "ChoosingTarget")
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" })
            yield* rb.until("cloud", "Ready")
            expect(yield* agentsCard(rb, id)).toMatchObject({ target: { id: shown } })
          }),
        { agents: true },
      )
      expect(argsOf("cloud", "select")).toEqual([[{ account: id, role: "Admin" }]])
      noHeldValueIn(eventsText(), [value])
    })

  it("tells two targets that mask alike apart in the approval of an agent that sends one in clear", async () => {
    const twins = [
      { id: HELD, name: "one" },
      { id: HELD.toUpperCase(), name: "two" },
    ]
    await withCloud(
      runbook,
      { cloud: listing(twins) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* choosing(rb)
          expect(yield* agentsCard(rb, HELD.toUpperCase())).toMatchObject({
            target: { id: `${MASK} (2)`, name: "two" },
          })
        }),
      { agents: true },
    )
  })
})

describe("a credential block that reads a sensitive input, whose sign-in form lists a target with its value", () => {
  const HOSTS: ReadonlyArray<Target> = [
    { id: HELD, name: `Held ${HELD}` },
    { id: "gitlab.com", name: "GitLab" },
  ]
  const FORM_INFO: ProviderInfo = {
    ...INFO,
    levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
  }
  const atHost = (host: string): Identity => ({
    principal: "octocat",
    kind: "user",
    method: "sso",
    targets: { host: { id: host, name: host } },
  })
  const runbook = `${formOf()}\n\n<HeldLogin id="cloud" form note="${READS}" inputsId="config" />`
  const provider = cloud({
    info: FORM_INFO,
    detect: () => Effect.succeed(Option.none()),
    targets: () => Effect.succeed(HOSTS),
    signIn: (_method, _fields, { pins }) => Stream.make(signedIn(atHost(pins["host"] ?? ""))),
  })
  const SIGN_IN = (targets: Record<string, string>): CredentialAction => ({
    _tag: "SignIn",
    method: "sso",
    fields: { startUrl: Redacted.make("https://x.example") },
    targets,
  })

  it("lists each option masked in the form", async () => {
    let read = ""
    await withCloud(runbook, { cloud: () => provider({} as ProviderConfig) }, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "SignedOut")
        expect(state._tag === "SignedOut" && state.choices?.[0]?.options).toEqual([
          { id: MASK, name: `Held ${MASK}` },
          { id: "gitlab.com", name: "GitLab" },
        ])
        read = yield* clientsRead(rb, "cloud")
      }),
    )
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
  })

  it("signs in at the real target when SignIn names the masked id in targets", async () => {
    await withCloud(runbook, { cloud: () => provider({} as ProviderConfig) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.act("cloud", SIGN_IN({ host: MASK }))).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(argsOf("cloud", "signIn")[0]?.[2]).toMatchObject({ pins: { host: HELD } })
    noHeldValueIn(eventsText())
  })

  it("draws the target masked in the approval of an agent whose SignIn names it in clear", async () => {
    await withCloud(
      runbook,
      { cloud: () => provider({} as ProviderConfig) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* rb.until("cloud", "SignedOut")
          yield* asAgent(rb.act("cloud", SIGN_IN({ host: HELD })))
          expect(asCredential(yield* rb.view("cloud")).approval).toMatchObject({
            target: { level: "host", id: MASK, name: `Held ${MASK}` },
          })
        }),
      { agents: true },
    )
    noHeldValueIn(eventsText())
  })

  it("looks again at the real target when CheckAgain names the masked id in targets", async () => {
    await withCloud(runbook, { cloud: () => provider({} as ProviderConfig) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.act("cloud", { _tag: "CheckAgain", targets: { host: MASK } })).toEqual({
          _tag: "Accepted",
        })
        yield* rb.until("cloud", "Detecting")
        yield* rb.until("cloud", "SignedOut")
      }),
    )
    const detects = argsOf("cloud", "detect").map(([, constraints]) => constraints)
    expect(detects.at(-1)).toMatchObject({ pins: { host: HELD } })
  })

  it("refuses a masked id that two targets share in SignIn's targets, and signs in nowhere", async () => {
    const twins = [
      { id: HELD, name: "one" },
      { id: HELD.toUpperCase(), name: "two" },
    ]
    const twinned = cloud({
      info: FORM_INFO,
      detect: () => Effect.succeed(Option.none()),
      targets: () => Effect.succeed(twins),
    })
    await withCloud(runbook, { cloud: twinned }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        const refused = yield* rb.act("cloud", SIGN_IN({ host: MASK }))
        expect(refused._tag).toBe("NotOffered")
        expect(refused._tag === "NotOffered" && refused.offered).toEqual([
          `${MASK} (1)`,
          `${MASK} (2)`,
        ])
      }),
    )
    expect(argsOf("cloud", "signIn")).toEqual([])
    noHeldValueIn(eventsText())
  })
})

describe("a credential block that reads a sensitive input, whose provider asks for a sign-in to a target with its value", () => {
  const TENANT = HELD
  const TENANTS: ProviderInfo = {
    ...INFO,
    levels: [
      { name: "account", label: "Account", chosen: "afterSignIn" },
      { name: "tenant", label: "Tenant", chosen: "afterSignIn", reach: true },
    ],
  }
  const runbook = `${formOf()}\n\n<HeldLogin id="cloud" note="${READS}" inputsId="config" />`
  const needing = (config: ProviderConfig): ScriptedProvider => {
    let listed = 0
    return cloud({
      info: TENANTS,
      detect: () => found({ ...who("111"), targets: { account: { id: "111", name: "111" } } }),
      targets: (level) =>
        level !== "tenant"
          ? Effect.succeed([])
          : ++listed === 1
            ? Effect.fail(
                credentialError("interactionRequired", `Sign in to ${TENANT} first.`, {
                  interaction: { level: "tenant", id: TENANT, name: `Tenant ${TENANT}` },
                }),
              )
            : Effect.succeed([{ id: "other", name: "Other" }]),
      select: () => Effect.succeed(who("111")),
    })(config)
  }

  it("shows the target to sign in to masked, and signs in to the real one when SignInTo names the masked id", async () => {
    const signedInTo: Array<readonly [string, string]> = []
    let read = ""
    await withCloud(
      runbook,
      { cloud: needing },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          const state = yield* rb.until("cloud", "ChoosingTarget")
          expect(state._tag === "ChoosingTarget" && state.needsSignIn).toMatchObject({
            id: MASK,
            name: `Tenant ${MASK}`,
          })
          read = yield* clientsRead(rb, "cloud")
          expect(yield* rb.act("cloud", { _tag: "SignInTo", level: "tenant", id: MASK })).toEqual({
            _tag: "Accepted",
          })
          yield* rb.until("cloud", "SigningInTo")
        }),
      {
        extra: {
          signInTo: (level, id) => {
            signedInTo.push([level, id])
            return Stream.make({ _tag: "Waiting" as const })
          },
        },
      },
    )
    expect(signedInTo).toEqual([["tenant", TENANT]])
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
  })

  it("draws the target masked in the approval of an agent whose SignInTo names it in clear, and signs in to the real one once approved", async () => {
    const signedInTo: Array<readonly [string, string]> = []
    await withCloud(
      runbook,
      { cloud: needing },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "ChoosingTarget")
          yield* asAgent(rb.act("cloud", { _tag: "SignInTo", level: "tenant", id: TENANT }))
          const card = asCredential(yield* rb.view("cloud")).approval
          if (card === undefined) return yield* Effect.die(new Error("no approval is open"))
          expect(card).toMatchObject({
            target: { level: "tenant", id: MASK, name: `Tenant ${MASK}` },
          })
          noHeldValueIn(yield* clientsRead(rb, "cloud"))
          expect(signedInTo).toEqual([])
          yield* confirm(card.approval)
          yield* rb.until("cloud", "SigningInTo")
        }),
      {
        agents: true,
        extra: {
          signInTo: (level, id) => {
            signedInTo.push([level, id])
            return Stream.make({ _tag: "Waiting" as const })
          },
        },
      },
    )
    expect(signedInTo).toEqual([["tenant", TENANT]])
    noHeldValueIn(eventsText())
  })
})

describe("a tenant role whose id reads a sensitive input (AzureAuth's tenants)", () => {
  const runbook = `${formOf()}\n\n<HeldLogin id="tenants" tenants={[{ role: "prod", id: "${READS}" }, { role: "dev", id: "plain-tenant-id" }]} inputsId="config" />\n\n<Run id="deploy" command="deploy" envFrom={["tenants"]} />`
  const provider = (_config: ProviderConfig) =>
    cloud({
      info: TENANT_INFO,
      detect: () =>
        found({
          ...who("111"),
          targets: { account: { id: "111", name: "111" }, tenant: { id: "home", name: "Home" } },
        }),
    })(_config)
  const asked: Array<readonly [string, ReadonlyArray<string>]> = []
  const extra = {
    reach: (level: string, ids: ReadonlyArray<string>) => {
      asked.push([level, ids])
      return Effect.succeed(
        ids.map((id): Reached => ({ id, status: "reachable", name: `Tenant ${id}` })),
      )
    },
  }
  const settled = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.until("tenants", "Found")
      yield* rb.act("tenants", { _tag: "Confirm" })
      for (let tries = 0; tries < 6; tries++) {
        const state = yield* rb.until("tenants", "Ready")
        if (state._tag === "Ready" && state.reach?.every((row) => row.status === "reachable"))
          return state
      }
      return yield* Effect.die(new Error("the rows were never checked"))
    })

  const askedToDeploy = (
    after: (rb: EnvSession, approve: ReturnType<typeof confirm>) => ReturnType<UseEnvSession<void>>,
  ) =>
    withCloud(
      runbook,
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* rb.until("tenants", "Found")
          yield* rb.act("tenants", { _tag: "Confirm" })
          yield* rb.until("tenants", "Ready")
          const result = yield* asAgent(rb.submit("deploy"))
          if (result._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${result._tag}`)
          yield* after(rb, confirm(result.approval))
        }),
      { extra: { reach: () => Effect.never }, agents: true },
    )

  it("starts an agent's run on Approve with the role id asked for, though the provider has not checked it", async () => {
    await askedToDeploy((rb, approve) =>
      Effect.gen(function* () {
        yield* approve
        yield* rb.wait("deploy")
        expect(rb.envOf("deploy")).toMatchObject({ TENANT_PROD: HELD })
      }),
    )
  })

  it("withdraws an agent's approval, starting nothing, once a sensitive role id changes while the provider has not checked it", async () => {
    await askedToDeploy((rb, approve) =>
      Effect.gen(function* () {
        yield* rb.set("config", { acct: "acct-OTHER-9876543210" })
        yield* rb.submit("config")
        expect(Exit.isFailure(yield* Effect.exit(approve))).toBe(true)
        expect(rb.printedBy("deploy")).toBeUndefined()
      }),
    )
  })

  it("checks the tenant with the real id, shows its row masked, and gives a run the real id in its variable", async () => {
    asked.length = 0
    let read = ""
    await withCloud(
      runbook,
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* settled(rb)
          expect(state._tag === "Ready" && state.reach?.map(({ role, id }) => [role, id])).toEqual([
            ["prod", MASK],
            ["dev", "plain-tenant-id"],
          ])
          read = yield* clientsRead(rb, "tenants")
          expect(yield* rb.run("deploy")).toEqual({ _tag: "Done", outcome: "success" })
          expect(rb.envOf("deploy")).toMatchObject({
            TENANT_PROD: HELD,
            TENANT_DEV: "plain-tenant-id",
          })
        }),
      { extra },
    )
    expect(asked.flatMap(([level, ids]) => ids.map((id) => [level, id]))).toEqual(
      expect.arrayContaining([
        ["tenant", HELD],
        ["tenant", "plain-tenant-id"],
      ]),
    )
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
  })

  it("keeps a role id the provider was asked about masked in its words once the id has changed again", async () => {
    const [second, third] = ["acct-SECOND-0123456789", "acct-THIRD-0123456789"]
    asked.length = 0
    await withCloud(
      runbook,
      {
        cloud: (config) => ({
          ...provider(config),
          signOut: Effect.fail(credentialError("providerFailed", `Could not forget ${second}.`)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* settled(rb)
          for (const id of [second, third]) {
            yield* rb.set("config", { acct: id })
            yield* rb.submit("config")
            for (;;) {
              const state = yield* rb.until("tenants", "Ready")
              if (
                asked.some(([, ids]) => ids.includes(id)) &&
                state._tag === "Ready" &&
                state.reach?.every((row) => row.status === "reachable")
              )
                break
            }
          }
          yield* rb.act("tenants", { _tag: "SignOut" })
          yield* rb.until("tenants", "SignedOut")
          for (const view of [yield* rb.view("tenants"), yield* asAgent(rb.view("tenants"))]) {
            const read = JSON.stringify(encodeView(view))
            noHeldValueIn(read, [second])
            expect(read).toContain(`Could not forget ${MASK}.`)
          }
        }),
      { extra, agents: true },
    )
    noHeldValueIn(eventsText(), [second])
  })

  it("keeps a role id set once it was signed in masked, though another follows before the answer", async () => {
    const [second, third] = ["acct-SECOND-0123456789", "acct-THIRD-0123456789"]
    await withCloud(
      runbook,
      {
        cloud: (config) => ({
          ...provider(config),
          signOut: Effect.fail(credentialError("providerFailed", `Could not forget ${second}.`)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("tenants", "Found")
          yield* rb.act("tenants", { _tag: "Confirm" })
          yield* rb.until("tenants", "Ready")
          yield* rb.set("config", { acct: second })
          yield* rb.set("config", { acct: third })
          yield* rb.act("tenants", { _tag: "SignOut" })
          yield* rb.until("tenants", "SignedOut")
          for (const view of [yield* rb.view("tenants"), yield* asAgent(rb.view("tenants"))]) {
            const read = JSON.stringify(encodeView(view))
            noHeldValueIn(read, [second])
            expect(read).toContain(`Could not forget ${MASK}.`)
          }
        }),
      { extra: { reach: () => Effect.never }, formValues: "live", agents: true },
    )
  })

  it("keeps the name the provider gave a tenant free of the real id", async () => {
    let rows: unknown
    await withCloud(
      runbook,
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* settled(rb)
          rows = state._tag === "Ready" ? state.reach : undefined
        }),
      { extra },
    )
    noHeldValueIn(JSON.stringify(rows))
  })
})

describe("a sensitive value a login was made with, once nothing the block reads holds it", () => {
  const namedBy = (value: string) => ({
    cloud: cloud({
      info: TENANT_INFO,
      detect: () =>
        found({
          ...who("111"),
          principal: `user@${value}`,
          targets: { account: { id: "111", name: "111" }, tenant: { id: value, name: value } },
        }),
    }),
  })
  const tenantAt = (id: string, more = "") =>
    `<HeldLogin id="tenants" tenants={[{ role: "prod", id: "${id}" }]}${more} />`
  const fromInput = `${formOf()}\n\n${tenantAt(READS, ' inputsId="config"')}`
  const fromOutput = `<Script id="keys" label="keys" writesOutput={["secretTenant=${HELD}"]} declares={["secretTenant"]} />\n\n${tenantAt("{{ .outputs.keys.secretTenant }}")}`

  const maskedToBoth = (rb: EnvSession, block: string) =>
    Effect.gen(function* () {
      for (const view of [yield* rb.view(block), yield* asAgent(rb.view(block))]) {
        const read = JSON.stringify(encodeView(view))
        noHeldValueIn(read)
        expect(read).toContain(`user@${MASK}`)
      }
    })
  // Before its source ran, the block could not read the value, and the login showed it.
  const statesSince = (block: string, source?: string) => {
    const ran = log.find(
      ({ event }) =>
        event._tag === "BlockStatusChanged" &&
        event.block === source &&
        event.status._tag === "Done",
    )
    if (source !== undefined) expect(ran).toBeDefined()
    return log.filter(
      ({ event, sequence }) =>
        event._tag === "CredentialChanged" &&
        event.block === blockId(block) &&
        sequence > (ran?.sequence ?? -1),
    )
  }
  const noHeldValueInStates = (states: ReadonlyArray<Envelope>) =>
    noHeldValueIn(JSON.stringify(encodeLog(states)))

  it.each([
    ["Ready, then the output it came from reset", fromOutput, "Ready"],
    ["Ready, then the input it came from changed and submitted", fromInput, "Ready"],
    ["Found, then the output it came from reset", fromOutput, "Found"],
  ] as const)("keeps a tenant id masked: %s", async (_name, runbook, tag) => {
    await withCloud(
      runbook,
      namedBy(HELD),
      (rb) =>
        Effect.gen(function* () {
          if (runbook === fromOutput) yield* rb.run("keys")
          yield* rb.until("tenants", "Found")
          if (tag === "Ready") {
            yield* rb.act("tenants", { _tag: "Confirm" })
            yield* rb.until("tenants", "Ready")
          }
          if (runbook === fromOutput) yield* rb.reset("keys")
          else {
            yield* rb.set("config", { acct: "acct-NEXT-9876543210" })
            yield* rb.submit("config")
          }
          yield* maskedToBoth(rb, "tenants")
        }),
      { agents: true },
    )
    const states = statesSince("tenants", runbook === fromOutput ? "keys" : undefined)
    if (tag === "Ready") expect(states).not.toEqual([])
    noHeldValueInStates(states)
  })

  it.each(["Found", "Ready"] as const)(
    "keeps a key a source gave only after the login was %s elsewhere, and that it names",
    async (tag) => {
      const pins = tag === "Ready" ? ' account="111" role="Admin"' : ""
      await withCloud(
        `<Script id="keys" label="keys" writesOutput={["secretKey=${HELD}"]} declares={["secretKey"]} />\n\n<CloudLogin id="cloud" sources={["env", { block: "keys" }]}${pins} />`,
        { cloud: cloud({ detect: () => found({ ...who("111"), principal: `user@${HELD}` }) }) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", tag)
            yield* rb.run("keys")
            yield* rb.reset("keys")
            yield* maskedToBoth(rb, "cloud")
          }),
        { agents: true },
      )
      noHeldValueInStates(statesSince("cloud", "keys"))
    },
  )

  it("keeps a setting's old value masked in the login taken again once the input it reads changed", async () => {
    const runbook = `${formOf()}\n\n<CloudLogin id="cloud" region="${READS}" account="111" role="Admin" inputsId="config" />`
    await withCloud(
      runbook,
      {
        cloud: cloud({ detect: () => found({ ...who("111"), principal: `user@${HELD}` }) }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.set("config", { acct: "acct-NEXT-9876543210" })
          yield* rb.submit("config")
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "Ready")
          yield* maskedToBoth(rb, "cloud")
        }),
      { agents: true },
    )
    expect(argsOf("cloud", "open")).toHaveLength(2)
    noHeldValueInStates(statesSince("cloud"))
  })

  it("keeps the id a login was made with, and not one typed into its role since that it does not name", async () => {
    const [typed, last] = ["acct-TYPED-0123456789", "acct-LAST-0123456789"]
    const provider = cloud({
      info: TENANT_INFO,
      detect: (_sources, { pins }) =>
        found({
          ...who(pins["account"] ?? ""),
          targets: {
            account: { id: pins["account"] ?? "", name: "a" },
            tenant: { id: "home", name: "Home" },
          },
        }),
      select: (targets) =>
        Effect.succeed({
          ...who(targets["account"] ?? ""),
          targets: {
            account: { id: targets["account"] ?? "", name: "a" },
            tenant: { id: "home", name: "Home" },
          },
        }),
      signOut: Effect.fail(
        credentialError("providerFailed", `Could not forget ${HELD}, ${typed} and ${last}.`),
      ),
    })
    const form = `<Form id="config">\n\`\`\`yaml\n- name: acct\n  type: string\n  sensitive: true\n  default: ${HELD}\n- name: account\n  type: string\n  default: "111"\n\`\`\`\n</Form>`
    await withCloud(
      `${form}\n\n<HeldLogin id="tenants" account="{{ .inputs.account }}" tenants={[{ role: "prod", id: "${READS}" }]} inputsId="config" />`,
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("tenants", "Ready")
          yield* rb.set("config", { acct: typed })
          yield* rb.set("config", { acct: last })
          yield* rb.set("config", { account: "222" })
          yield* rb.until("tenants", "Detecting")
          yield* rb.until("tenants", "Ready")
          yield* rb.act("tenants", { _tag: "SignOut" })
          expect(yield* rb.until("tenants", "SignedOut")).toMatchObject({
            lastError: { message: `Could not forget ${MASK}, ${typed} and ${MASK}.` },
          })
        }),
      { formValues: "live" },
    )
    expect(argsOf("tenants", "open")).toHaveLength(2)
  })

  it("keeps no value typed into the form that neither a login nor its provider had", async () => {
    const [typed, last] = ["acct-TYPED-0123456789", "acct-LAST-0123456789"]
    const signingIn = cloud({
      info: TENANT_INFO,
      signIn: () =>
        Stream.make(
          signedIn({
            ...who("111"),
            principal: `user@${typed} for ${last}`,
            targets: { account: { id: "111", name: "111" }, tenant: { id: "home", name: "Home" } },
          }),
        ),
    })
    await withCloud(
      `${formOf()}\n\n${tenantAt(READS, ' detect={false} inputsId="config"')}`,
      { cloud: signingIn },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("tenants", "SignedOut")
          yield* rb.set("config", { acct: typed })
          yield* rb.set("config", { acct: last })
          yield* rb.act("tenants", { _tag: "SignIn", method: "sso", fields: {} })
          expect(yield* rb.until("tenants", "Ready")).toMatchObject({
            identity: { principal: `user@${typed} for ${MASK}` },
          })
        }),
      { formValues: "live" },
    )
  })
})

describe("what a credential block's outputs hold when its provider gives a sensitive value it read", () => {
  const runbook = `${formOf()}\n\n<CloudLogin id="cloud" account="${READS}" role="Admin" inputsId="config" />`
  const giving = (account: string) => ({
    cloud: cloud({
      detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
      select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
      env: Effect.succeed(cloudEnv("tok-SECRET", account)),
    }),
  })

  const outputOf = (view: BlockView | undefined, key: string) =>
    view !== undefined && "outputs" in view ? view.outputs[key] : undefined

  const publishedAccount = () =>
    log.flatMap(({ event }) =>
      event._tag === "OutputsPublished" && event.block === blockId("cloud")
        ? [event.outputs["account"]]
        : [],
    )

  it("hides an output equal to the value, in the block's view, in the event and in the outputs", async () => {
    let view: BlockView | undefined
    let outputs: unknown
    await withCloud(runbook, giving(HELD), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        view = yield* rb.view("cloud")
        outputs = yield* rb.outputs
      }),
    )
    expect(outputOf(view, "account")).toEqual({ _tag: "Hidden" })
    expect(publishedAccount()).toEqual([{ _tag: "Hidden" }])
    noHeldValueIn(JSON.stringify(outputs))
    noHeldValueIn(eventsText())
  })

  it("hides it when the provider gives the value in another case", async () => {
    let view: BlockView | undefined
    await withCloud(runbook, giving(HELD.toUpperCase()), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        view = yield* rb.view("cloud")
      }),
    )
    expect(outputOf(view, "account")).toEqual({ _tag: "Hidden" })
    expect(publishedAccount()).toEqual([{ _tag: "Hidden" }])
  })

  it("leaves an output that holds none of the values plain", async () => {
    let view: BlockView | undefined
    await withCloud(runbook, giving("333"), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        view = yield* rb.view("cloud")
      }),
    )
    expect(outputOf(view, "account")).toEqual({ _tag: "Shown", value: "333" })
    expect(publishedAccount()).toEqual([{ _tag: "Shown", value: "333" }])
  })

  it("gives a task that reads the output the real value", async () => {
    await withCloud(
      `${runbook}\n\n<Run id="deploy" command="deploy" envFrom={["cloud"]} />`,
      giving(HELD),
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.run("deploy")).toEqual({ _tag: "Done", outcome: "success" })
          expect(rb.envOf("deploy")).toMatchObject({ CLOUD_ACCOUNT: HELD })
        }),
    )
  })
})

describe("what a provider's words and a task's failure show of a value the block read", () => {
  const SSO: CredentialAction = { _tag: "SignIn", method: "sso", fields: {} }
  const textOf = (rb: EnvSession) => clientsRead(rb, "cloud")

  it("scrubs a provider's sign-in error that quotes the value, in the value's own case or another", async () => {
    for (const quoted of [HELD, HELD.toUpperCase()]) {
      let read = ""
      let message = ""
      await withCloud(
        `${formOf()}\n\n<CloudLogin id="cloud" detect={false} region="${READS}" inputsId="config" />`,
        {
          cloud: cloud({
            signIn: () =>
              Stream.fail(credentialError("providerFailed", `The login of ${quoted} was refused.`)),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "SignedOut")
            yield* rb.act("cloud", SSO)
            const state = yield* rb.until("cloud", "Unavailable")
            message = state._tag === "Unavailable" ? state.error.message : ""
            read = yield* textOf(rb)
          }),
      )
      expect(message).toBe(`The login of ${MASK} was refused.`)
      noHeldValueIn(message)
      noHeldValueIn(read)
      noHeldValueIn(eventsText())
    }
  })

  describe("a task whose run asks the credential block for its values", () => {
    const failingEnv = (message: string) => {
      let given = 0
      return Effect.suspend(() =>
        ++given === 1
          ? Effect.succeed(cloudEnv("tok-SECRET"))
          : Effect.fail(credentialError("providerFailed", message)),
      )
    }
    const runWith = (value: string, message: string) =>
      withCloud(
        `${formOf("acct", value)}\n\n<CloudLogin id="cloud" account="${READS}" role="Admin" inputsId="config" />\n\n<Run id="deploy" command="deploy" envFrom={["cloud"]} />`,
        {
          cloud: cloud({
            detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
            select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
            env: failingEnv(message),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            const status = yield* rb.wait("deploy")
            return { status, read: yield* clientsRead(rb, "deploy") }
          }),
      )
    const failureOf = (status: { readonly _tag: string } | undefined) => {
      if (status?._tag !== "Failed") throw new Error(`The run was ${status?._tag}.`)
      return JSON.stringify(status)
    }

    it("fails the run without the value the provider's words quote", async () => {
      const { status, read } = await runWith(HELD, `denied for ${HELD}`)
      const failure = failureOf(status)
      expect(failure).toContain(
        `"message":"cloud could not give the run its credentials: denied for ${MASK}"`,
      )
      noHeldValueIn(failure)
      noHeldValueIn(read)
      noHeldValueIn(eventsText())
    })

    it("fails the run without the value in another case", async () => {
      const { status } = await runWith(HELD, `denied for ${HELD.toUpperCase()}`)
      expect(failureOf(status)).toContain(`its credentials: denied for ${MASK}"`)
      noHeldValueIn(failureOf(status))
    })

    it("fails the run without a value of under 8 characters that is the whole message", async () => {
      const { status } = await runWith("ab12", "ab12")
      expect(failureOf(status)).toContain(`its credentials: ${MASK}"`)
      expect(failureOf(status)).not.toContain("ab12")
    })

    it("keeps a value of under 8 characters that is only a word in the message", async () => {
      const { status } = await runWith("ab12", "denied for ab12 today")
      expect(failureOf(status)).toContain("denied for ab12 today")
    })
  })

  it("fails a task that asks for the git credential without the value the provider's words quote", async () => {
    const URL = "https://github.com/acme/infra.git"
    const HOST_INFO: ProviderInfo = {
      ...INFO,
      levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
      names: ["GITHUB_TOKEN", "GITLAB_TOKEN", "user"],
    }
    let envCalls = 0
    let failure = ""
    await withCloud(
      `${formOf()}\n\n<GitLogin id="git" host="${READS}" inputsId="config" />\n\n<Clone id="clone" url="${URL}" gitAuthId="git" />`,
      {
        git: cloud({
          info: HOST_INFO,
          signIn: (_method, _fields, { pins }) =>
            Stream.make(
              signedIn({
                principal: "octocat",
                kind: "user",
                method: "sso",
                targets: { host: { id: pins["host"] ?? "", name: pins["host"] ?? "" } },
              }),
            ),
          env: Effect.suspend(() =>
            ++envCalls === 1
              ? Effect.succeed({
                  values: [
                    {
                      name: "GITHUB_TOKEN",
                      value: Redacted.make("ghp-SECRET"),
                      sensitive: true,
                      to: ["env" as const],
                      file: false,
                    },
                  ],
                  expiresAt: Option.none(),
                })
              : Effect.fail(credentialError("providerFailed", `refused host ${HELD} today`)),
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", SSO)
          yield* rb.until("git", "Ready")
          yield* rb.start("clone")
          failure = JSON.stringify(yield* rb.wait("clone"))
        }),
    )
    expect(failure).toContain(
      `"message":"git could not give the run its git credential: refused host ${MASK} today"`,
    )
    noHeldValueIn(failure)
    noHeldValueIn(eventsText())
  })
})

describe("a credential prop that the block's schema or a template refuses once filled", () => {
  const statusError = (rb: EnvSession, block: string) =>
    Effect.map(rb.status(block), (status) =>
      status?._tag === "Failed" && status.error._tag === "PropError" ? status.error : undefined,
    )

  it("refuses a sensitive value the prop's schema does not take, naming no part of it", async () => {
    let sensitive: { prop: string; message: string } | undefined
    let plain: { prop: string; message: string } | undefined
    await withCloud(
      `${formOf()}\n\n<Form id="open">\n\`\`\`yaml\n- name: kind\n  type: string\n  default: kind-PLAIN-QWERTY\n\`\`\`\n</Form>\n\n<HeldLogin id="secret" mode="${READS}" inputsId="config" />\n\n<HeldLogin id="open-mode" mode="{{ .inputs.kind }}" inputsId="open" />`,
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          sensitive = yield* statusError(rb, "secret")
          plain = yield* statusError(rb, "open-mode")
        }),
    )
    expect(sensitive?.prop).toBe("mode")
    expect(sensitive?.message).toStartWith("is refused once filled")
    expect(sensitive?.message).toContain("is not a mode")
    noHeldValueIn(sensitive?.message ?? "")
    noHeldValueIn(eventsText())
    expect(plain?.prop).toBe("mode")
    expect(plain?.message).toContain("kind-PLAIN-QWERTY")
  })

  it("refuses a sensitive value that holds {{ }} with no position, and a plain one with its position", async () => {
    const written = "{{ tok-FAKESECRET }}"
    const form = (id: string, sensitive: boolean) =>
      `<Form id="${id}">\n\`\`\`yaml\n- name: value\n  type: string\n  sensitive: ${sensitive}\n\`\`\`\n</Form>`
    let messages: Array<string | undefined> = []
    await withCloud(
      [
        form("secrets", true),
        form("plain", false),
        '<CloudLogin id="held" account="{{ .inputs.value }}" inputsId="secrets" />',
        '<CloudLogin id="open" account="{{ .inputs.value }}" inputsId="plain" />',
      ].join("\n\n"),
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.set("secrets", { value: written })
          yield* rb.submit("secrets")
          yield* rb.set("plain", { value: "{{x}}" })
          yield* rb.submit("plain")
          messages = [
            (yield* statusError(rb, "held"))?.message,
            (yield* statusError(rb, "open"))?.message,
          ]
        }),
    )
    expect(messages).toEqual([
      "is refused once filled: it still holds {{ }}, which nothing fills in.",
      "is refused once filled: it still holds {{ }} at character 1, which nothing fills in.",
    ])
    noHeldValueIn(eventsText(), [written])
  })
})

describe("a credential block started with a request, then given the same request with other values sensitive", () => {
  const id = blockId("cloud")
  const block = TOY_REGISTRY.CloudLogin
  const plain: HeldRequest = block.request({ account: HELD, role: "Admin" })
  const held: HeldRequest = {
    ...plain,
    pins: { account: sensitiveOutput(HELD), role: "Admin" },
  }

  const started = <A>(
    scripts: Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>,
    use: (
      credentials: ReturnType<typeof makeCredentials>,
      emitted: Array<unknown>,
      open: CredentialProviders["Service"]["open"],
    ) => Effect.Effect<A>,
    {
      request = plain,
      settles = "Ready",
    }: { request?: HeldRequest; settles?: "Ready" | "SignedOut" } = {},
  ): Promise<A> => {
    calls = []
    return Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const providers = yield* CredentialProviders
        const ready = yield* Deferred.make<void>()
        const emitted: Array<unknown> = []
        const credentials = makeCredentials([{ index: 0, id, block, outputs: block.outputs({}) }], {
          update: (change) =>
            Effect.suspend(() => {
              const result = change((event) => emitted.push(event))
              return credentials.stateOf(0)?._tag === settles
                ? Effect.as(Deferred.succeed(ready, undefined), result)
                : Effect.succeed(result)
            }),
          sourceRun: () => ({ _tag: "Pending" }),
          sourceEnded: () => Effect.never,
          scope,
          stateFolder: "/state/s1",
          environmentNow: () => Effect.succeed(new Map()),
          secrets: [],
          store: makeCredentialStore([id]),
          network: Effect.succeed({ caBundleFile: Option.none(), proxy: Option.none() }),
          rereadTrust: Effect.void,
          resuming: new Map(),
          roles: () => [],
          unlocked: (work) => work,
          usersOf: () => [],
          secretsRead: () => [],
          closing: () => false,
        })
        const startedBlocks = credentials.enter(
          () => request,
          () => {},
        )
        yield* credentials.begin(startedBlocks, providers.open)
        yield* Deferred.await(ready)
        const result = yield* use(credentials, emitted, providers.open)
        yield* Scope.close(scope, Exit.void)
        return result
      }).pipe(Effect.provide(testCredentialProviders(scripts, calls))),
    )
  }

  const detecting = {
    cloud: cloud({
      detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
      select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
    }),
  }

  it("announces the state with the value masked, keeps the sign-in and its provider as they are, and holds the new request", async () => {
    await started(detecting, (credentials, emitted) =>
      Effect.sync(() => {
        const before = calls.map((call) => call.method)
        const readyBefore = credentials.stateOf(0)
        emitted.length = 0
        credentials.retake(0, held, (event) => emitted.push(event))
        expect(credentials.stateOf(0)).toBe(readyBefore)
        expect(credentials.requestOf(0)).toBe(held)
        expect(calls.map((call) => call.method)).toEqual(before)
        expect(emitted).toHaveLength(1)
        expect(emitted[0]).toMatchObject({
          _tag: "CredentialChanged",
          block: id,
          state: { _tag: "Ready", identity: { principal: `arn:cloud::${MASK}:role/Admin` } },
        })
        noHeldValueIn(JSON.stringify(emitted))
        expect(JSON.stringify(readyBefore)).toContain(HELD)
      }),
    )
  })

  it("shows a state it holds a value in masked once the request holds it as sensitive, and resumes the saved sign-in with its real identity", async () => {
    await started(detecting, (credentials, _emitted, open) =>
      Effect.gen(function* () {
        credentials.retake(0, held, () => {})
        const state = credentials.shown(0, credentials.stateOf(0))
        expect(state?._tag === "Ready" && state.identity.principal).toBe(
          `arn:cloud::${MASK}:role/Admin`,
        )
        yield* credentials.restart(0)
        expect(credentials.storeSizes().resuming).toBe(1)
        yield* credentials.begin(
          credentials.enter(
            () => held,
            () => {},
          ),
          open,
        )
        for (let tries = 0; tries < 50 && credentials.stateOf(0)?._tag !== "Ready"; tries++)
          yield* Effect.sleep(10)
        const resumed = argsOf("cloud", "detect").at(-1)?.[0]
        expect(resumed).toMatchObject([{ kind: "values", from: id }])
        const ready = credentials.stateOf(0)
        expect(ready?._tag === "Ready" && ready.identity.principal).toBe(
          `arn:cloud::${HELD}:role/Admin`,
        )
        const shown = credentials.shown(0, ready)
        expect(shown?._tag === "Ready" && shown.identity.principal).toBe(
          `arn:cloud::${MASK}:role/Admin`,
        )
      }),
    )
  })
  describe("a signed-out block whose method default holds the value", () => {
    const withDefault = (value: HeldRequest["methodDefaults"][string][string]): HeldRequest => ({
      ...block.request({ detect: false }),
      methodDefaults: { sso: { startUrl: value } },
    })
    const signedOut = {
      cloud: cloud({ detect: () => Effect.succeed(Option.none()) }),
    }

    it("shows the default as <redacted> once a rerun marks it sensitive, with no restart and no call to the provider", async () => {
      await started(
        signedOut,
        (credentials, emitted) =>
          Effect.sync(() => {
            const before = calls.map((call) => call.method)
            const state = credentials.stateOf(0)
            expect(state?._tag === "SignedOut" && state.methods[0]?.defaults).toEqual({
              startUrl: HELD,
            })
            emitted.length = 0
            credentials.retake(0, withDefault(sensitiveOutput(HELD)), (event) =>
              emitted.push(event),
            )
            expect(credentials.stateOf(0)).toBe(state)
            expect(calls.map((call) => call.method)).toEqual(before)
            expect(emitted).toHaveLength(1)
            expect(emitted[0]).toMatchObject({
              _tag: "CredentialChanged",
              block: id,
              state: { _tag: "SignedOut", methods: [{ defaults: { startUrl: MASK } }] },
            })
            noHeldValueIn(JSON.stringify(emitted))
          }),
        { request: withDefault(HELD), settles: "SignedOut" },
      )
    })
  })
})

describe("a sign-in form filled with the target a login asks for, when that target is a held value", () => {
  const WANTING = (level: string, id: string) =>
    credentialError("interactionRequired", "It wants multi-factor authentication.", {
      interaction: { level, id, name: `Account ${id}` },
    })
  const SSO = (
    fields: Record<string, string>,
    targets?: Record<string, string>,
  ): CredentialAction => ({
    _tag: "SignIn",
    method: "sso",
    fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Redacted.make(v)])),
    ...(targets === undefined ? {} : { targets }),
  })
  const startUrlGiven = () => {
    const [, fields] = argsOf("cloud", "signIn").at(-1) ?? []
    const given = (fields as Record<string, Redacted.Redacted<string>> | undefined)?.["startUrl"]
    return given === undefined ? undefined : Redacted.value(given)
  }

  describe("in a SignedOut state", () => {
    const runbook = `${formOf()}\n\n<HeldLogin id="cloud" levels={{ account: { field: "startUrl" } }} note="${READS}" inputsId="config" />`
    const wanting = (id: string) =>
      cloud({
        detect: () => Effect.fail(WANTING("account", id)),
        signIn: () => Stream.make(signedIn(who("111"))),
        targets: () => Effect.succeed([{ id: "Admin", name: "Admin" }]),
        select: (targets) => Effect.succeed(who("111", targets["role"])),
      })

    it("shows the default as <redacted>, and the target's id and name in the error as well", async () => {
      let read = ""
      await withCloud(runbook, { cloud: wanting(HELD) }, (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.methods[0]?.defaults).toEqual({
            startUrl: MASK,
          })
          expect(state._tag === "SignedOut" && state.lastError?.interaction).toEqual({
            level: "account",
            id: MASK,
            name: `Account ${MASK}`,
          })
          read = yield* clientsRead(rb, "cloud")
        }),
      )
      noHeldValueIn(read)
      noHeldValueIn(eventsText())
    })

    it("signs in with the real id when the form sends the text it was shown", async () => {
      await withCloud(runbook, { cloud: wanting(HELD) }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", SSO({ startUrl: MASK }))
          yield* rb.until("cloud", "Ready")
        }),
      )
      expect(startUrlGiven()).toBe(HELD)
      noHeldValueIn(eventsText())
    })

    it("signs in with what the person typed, as typed", async () => {
      await withCloud(runbook, { cloud: wanting(HELD) }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", SSO({ startUrl: "https://typed.example/start" }))
          yield* rb.until("cloud", "Ready")
        }),
      )
      expect(startUrlGiven()).toBe("https://typed.example/start")
    })

    it("fills a target that is no held value as it is, and signs in with it as it is", async () => {
      await withCloud(runbook, { cloud: wanting("222222222222") }, (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.methods[0]?.defaults).toEqual({
            startUrl: "222222222222",
          })
          yield* rb.act("cloud", SSO({ startUrl: "222222222222" }))
          yield* rb.until("cloud", "Ready")
        }),
      )
      expect(startUrlGiven()).toBe("222222222222")
    })
  })

  describe("in a Switching state", () => {
    const FORM_INFO: ProviderInfo = {
      ...INFO,
      levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
    }
    const atHost = (host: string): Identity => ({
      principal: "octocat",
      kind: "user",
      method: "sso",
      targets: { host: { id: host, name: host } },
    })
    const runbook = `${formOf()}\n\n<HeldLogin id="cloud" form levels={{ host: { field: "startUrl" } }} note="${READS}" inputsId="config" />`
    const switching = (id: string) => {
      let signIns = 0
      return cloud({
        info: FORM_INFO,
        detect: () => found(atHost("github.com")),
        targets: () =>
          Effect.succeed([
            { id: "github.com", name: "GitHub" },
            { id: "gitlab.com", name: "GitLab" },
          ]),
        signIn: (_method, _fields, { pins }) =>
          ++signIns === 1
            ? Stream.fail(WANTING("host", id))
            : Stream.make(signedIn(atHost(pins["host"] ?? ""))),
      })
    }
    const toSwitching = (rb: EnvSession) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Found")
        yield* rb.act("cloud", { _tag: "Confirm" })
        yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", { _tag: "Switch", level: "host" })
        yield* rb.until("cloud", "Switching")
        yield* rb.act("cloud", SSO({ startUrl: "first.example" }, { host: "gitlab.com" }))
        yield* rb.until("cloud", "SigningIn")
        return yield* rb.until("cloud", "Switching")
      })

    it("shows the default as <redacted>, and signs in with the real id when the form sends that text", async () => {
      let read = ""
      await withCloud(runbook, { cloud: switching(HELD) }, (rb) =>
        Effect.gen(function* () {
          const state = yield* toSwitching(rb)
          expect(state._tag === "Switching" && state.methods[0]?.defaults).toEqual({
            startUrl: MASK,
          })
          read = yield* clientsRead(rb, "cloud")
          yield* rb.act("cloud", SSO({ startUrl: MASK }, { host: "gitlab.com" }))
          yield* rb.until("cloud", "Ready")
        }),
      )
      expect(startUrlGiven()).toBe(HELD)
      noHeldValueIn(read)
      noHeldValueIn(eventsText())
    })

    it("signs in with what the person typed, as typed, and leaves a target that is no held value as it is", async () => {
      await withCloud(runbook, { cloud: switching(HELD) }, (rb) =>
        Effect.gen(function* () {
          yield* toSwitching(rb)
          yield* rb.act("cloud", SSO({ startUrl: "typed.example" }, { host: "gitlab.com" }))
          yield* rb.until("cloud", "Ready")
        }),
      )
      expect(startUrlGiven()).toBe("typed.example")
      calls = []
      await withCloud(runbook, { cloud: switching("plain.example") }, (rb) =>
        Effect.gen(function* () {
          const state = yield* toSwitching(rb)
          expect(state._tag === "Switching" && state.methods[0]?.defaults).toEqual({
            startUrl: "plain.example",
          })
        }),
      )
    })
  })
})

describe("a provider's words that quote a held value and another secret", () => {
  const OTHER = "tok-OTHER-secret-9876"
  const SAID = `${HELD} then ${OTHER}`
  const SCRUBBED = `${MASK} then [REDACTED]`
  const READ_BY = `${formOf()}\n\n`

  beforeEach(() => registerSecret(OTHER))
  afterEach(clearRegisteredSecrets)

  const heldAndOther = (text: string) => {
    expect(text).toContain(MASK)
    expect(text).toContain("[REDACTED]")
    noHeldValueIn(text, [HELD, OTHER])
  }

  it("shows the held value as <redacted> and the other secret as [REDACTED] in a failed sign-in's words", async () => {
    let message = ""
    await withCloud(
      `${READ_BY}<CloudLogin id="cloud" detect={false} region="${READS}" inputsId="config" />`,
      {
        cloud: cloud({
          signIn: () => Stream.fail(credentialError("providerFailed", `Refused: ${SAID}.`)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          const state = yield* rb.until("cloud", "Unavailable")
          message = state._tag === "Unavailable" ? state.error.message : ""
        }),
    )
    expect(message).toBe(`Refused: ${SCRUBBED}.`)
    noHeldValueIn(eventsText(), [HELD, OTHER])
  })

  describe("in the answer to an act that lists a level", () => {
    const failing = (script: Partial<ScriptedProvider> = {}) =>
      cloud({
        detect: () => found(who("111")),
        targets: () => Effect.fail(credentialError("providerFailed", `Not listed: ${SAID}.`)),
        select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
        ...script,
      })
    const blockText = `${READ_BY}<CloudLogin id="cloud" account="111" region="${READS}" inputsId="config" />`

    it("scrubs both in a ChooseTarget's ListingFailed", async () => {
      let answered: unknown
      await withCloud(blockText, { cloud: failing() }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          answered = yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
        }),
      )
      expect(answered).toEqual({
        _tag: "ListingFailed",
        level: "role",
        message: `Not listed: ${SCRUBBED}.`,
      })
    })

    it("scrubs both in a ChangeTarget's ListingFailed", async () => {
      let answered: unknown
      await withCloud(blockText, { cloud: failing() }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          answered = yield* rb.act("cloud", { _tag: "ChangeTarget", level: "role" })
        }),
      )
      expect(answered).toEqual({
        _tag: "ListingFailed",
        level: "role",
        message: `Not listed: ${SCRUBBED}.`,
      })
    })

    it("scrubs both in a Switch's ListingFailed", async () => {
      const FORM_INFO: ProviderInfo = {
        ...INFO,
        levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
      }
      let listings = 0
      let answered: unknown
      await withCloud(
        `${READ_BY}<HeldLogin id="cloud" form note="${READS}" inputsId="config" />`,
        {
          cloud: cloud({
            info: FORM_INFO,
            detect: () =>
              found({
                principal: "octocat",
                kind: "user",
                method: "sso",
                targets: { host: { id: "github.com", name: "github.com" } },
              }),
            targets: () =>
              ++listings === 1
                ? Effect.succeed([
                    { id: "github.com", name: "GitHub" },
                    { id: "gitlab.com", name: "GitLab" },
                  ])
                : Effect.fail(credentialError("providerFailed", `Not listed: ${SAID}.`)),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Found")
            yield* rb.act("cloud", { _tag: "Confirm" })
            yield* rb.until("cloud", "Ready")
            answered = yield* rb.act("cloud", { _tag: "Switch", level: "host" })
          }),
      )
      expect(answered).toMatchObject({
        _tag: "ListingFailed",
        level: "host",
        message: `Not listed: ${SCRUBBED}.`,
      })
    })

    it("scrubs both in the refusal of a typed id, and in a NotOffered that names it", async () => {
      const TYPED_ROLE = {
        name: "role",
        label: "Role",
        chosen: "afterSignIn",
        typed: { label: "Other role…" },
      } as const
      let answered: unknown
      await withCloud(
        blockText,
        {
          cloud: cloud({
            info: { ...INFO, levels: [INFO.levels[0]!, TYPED_ROLE] },
            detect: () => found(who("111")),
            targets: (_level, _parent, typed) =>
              Option.match(typed, {
                onNone: () => Effect.succeed([{ id: "Admin", name: "Admin" }]),
                onSome: () => Effect.fail(credentialError("providerFailed", `Refused: ${SAID}.`)),
              }),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            answered = yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Custom" })
          }),
      )
      expect(JSON.stringify(answered)).toContain(`Refused: ${SCRUBBED}.`)
      heldAndOther(JSON.stringify(answered))
    })
  })

  it("scrubs both in the words of a sign-in to a target that did not finish", async () => {
    let message = ""
    const TENANTS_INFO: ProviderInfo = {
      ...INFO,
      levels: [
        { name: "account", label: "Account", chosen: "afterSignIn" },
        { name: "tenant", label: "Tenant", chosen: "afterSignIn", reach: true },
      ],
    }
    let listed = 0
    await withCloud(
      `${READ_BY}<HeldLogin id="cloud" note="${READS}" inputsId="config" />`,
      {
        cloud: cloud({
          info: TENANTS_INFO,
          detect: () => found({ ...who("111"), targets: { account: { id: "111", name: "111" } } }),
          targets: (level) =>
            level !== "tenant"
              ? Effect.succeed([])
              : ++listed === 1
                ? Effect.fail(
                    credentialError("interactionRequired", "Sign in first.", {
                      interaction: { level: "tenant", id: HELD, name: `Tenant ${HELD}` },
                    }),
                  )
                : Effect.succeed([{ id: "other", name: "Other" }]),
          select: () => Effect.succeed(who("111")),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "SignInTo", level: "tenant", id: MASK })
          yield* rb.until("cloud", "SigningInTo")
          const state = yield* rb.until("cloud", "ChoosingTarget")
          message =
            state._tag === "ChoosingTarget" ? (state.needsSignIn?.message ?? "no message") : "moved"
        }),
      {
        extra: {
          signInTo: () => Stream.fail(credentialError("accessDenied", `Refused: ${SAID}.`)),
        },
      },
    )
    expect(message).toBe(`Signing in to it did not finish: Refused: ${SCRUBBED}.`)
    noHeldValueIn(eventsText(), [HELD, OTHER])
  })

  it("scrubs both in a tenant role row's words and name", async () => {
    let rows: unknown
    await withCloud(
      `${READ_BY}<HeldLogin id="tenants" tenants={[{ role: "prod", id: "${READS}" }, { role: "dev", id: "plain-tenant-id" }]} inputsId="config" />`,
      {
        cloud: cloud({
          info: TENANT_INFO,
          detect: () =>
            found({
              ...who("111"),
              targets: {
                account: { id: "111", name: "111" },
                tenant: { id: "home", name: "Home" },
              },
            }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("tenants", "Found")
          yield* rb.act("tenants", { _tag: "Confirm" })
          for (let tries = 0; tries < 6; tries++) {
            const state = yield* rb.until("tenants", "Ready")
            if (state._tag === "Ready" && state.reach?.every((row) => row.status === "noAccess")) {
              rows = state.reach
              return
            }
          }
        }),
      {
        extra: {
          reach: (_level, ids) =>
            Effect.succeed(
              ids.map((id): Reached => ({
                id,
                status: "noAccess",
                name: `Tenant ${SAID}`,
                message: `Refused: ${SAID}.`,
              })),
            ),
        },
      },
    )
    const text = JSON.stringify(rows)
    expect(text).toContain(`Refused: ${SCRUBBED}.`)
    heldAndOther(text)
  })

  describe("in a task's failure to get the credential block's values", () => {
    const failing = (script: Partial<ScriptedProvider> = {}) => {
      let envs = 0
      return cloud({
        detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
        select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
        env: Effect.suspend(() =>
          ++envs === 1
            ? Effect.succeed(cloudEnv("tok-SECRET"))
            : Effect.fail(credentialError("providerFailed", `denied for ${SAID}`)),
        ),
        ...script,
      })
    }

    it("scrubs both in a run's failure through readEnv, and in the credential's own words", async () => {
      let failure = ""
      await withCloud(
        `${READ_BY}<CloudLogin id="cloud" account="${READS}" role="Admin" inputsId="config" />\n\n<Run id="deploy" command="deploy" envFrom={["cloud"]} />`,
        { cloud: failing() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            failure = JSON.stringify(yield* rb.wait("deploy"))
          }),
      )
      expect(failure).toContain(
        `"message":"cloud could not give the run its credentials: denied for ${SCRUBBED}"`,
      )
      expect(failure).toContain('"credential":{"block":"cloud","kind":"providerFailed"}')
      heldAndOther(failure)
      noHeldValueIn(eventsText(), [HELD, OTHER])
    })

    it("scrubs both in a clone's failure through the git credential", async () => {
      let envs = 0
      let failure = ""
      await withCloud(
        `${READ_BY}<GitLogin id="git" host="${READS}" inputsId="config" />\n\n<Clone id="clone" url="https://github.com/acme/infra.git" gitAuthId="git" />`,
        {
          git: cloud({
            info: {
              ...INFO,
              levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
              names: ["GITHUB_TOKEN", "GITLAB_TOKEN", "user"],
            },
            signIn: (_method, _fields, { pins }) =>
              Stream.make(
                signedIn({
                  principal: "octocat",
                  kind: "user",
                  method: "sso",
                  targets: { host: { id: pins["host"] ?? "", name: pins["host"] ?? "" } },
                }),
              ),
            env: Effect.suspend(() =>
              ++envs === 1
                ? Effect.succeed({
                    values: [
                      {
                        name: "GITHUB_TOKEN",
                        value: Redacted.make("ghp-SECRET"),
                        sensitive: true,
                        to: ["env" as const],
                        file: false,
                      },
                    ],
                    expiresAt: Option.none(),
                  })
                : Effect.fail(credentialError("providerFailed", `refused host ${SAID} today`)),
            ),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            yield* rb.act("git", { _tag: "SignIn", method: "sso", fields: {} })
            yield* rb.until("git", "Ready")
            yield* rb.start("clone")
            failure = JSON.stringify(yield* rb.wait("clone"))
          }),
      )
      expect(failure).toContain(
        `"message":"git could not give the run its git credential: refused host ${SCRUBBED} today"`,
      )
      heldAndOther(failure)
    })
  })
})

describe("a pin the login does not meet", () => {
  const withoutAccount = (principal: string, more: Partial<Identity> = {}): Identity => ({
    principal,
    kind: "role",
    method: "sso",
    targets: { role: { id: "Admin", name: "Admin" } },
    ...more,
  })
  const refused = async (runbook: string, identity: Identity) => {
    let message = ""
    await withCloud(
      runbook,
      {
        cloud: cloud({
          detect: () => found(identity),
          select: () => Effect.succeed(identity),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          message =
            state._tag === "SignedOut" && state.lastError?.kind === "pinMismatch"
              ? state.lastError.message
              : "no pinMismatch"
        }),
    )
    return message
  }

  it("shows a held pin and a held principal as <redacted>", async () => {
    const message = await refused(
      `${formOf()}\n\n<CloudLogin id="cloud" account="${READS}" inputsId="config" />`,
      withoutAccount(`arn:cloud::${HELD}:role/Admin`),
    )
    expect(message).toBe(
      `The block pins account ${MASK}; arn:cloud::${MASK}:role/Admin is at no account.`,
    )
    noHeldValueIn(eventsText())
  })

  it("shows a held pin as <redacted> when the credentials have no such level", async () => {
    const message = await refused(
      `${formOf()}\n\n<CloudLogin id="cloud" account="${READS}" inputsId="config" />`,
      withoutAccount(`arn:cloud::${HELD}:role/Admin`, { noTarget: ["account"] }),
    )
    expect(message).toBe(
      `The block pins account ${MASK}; these credentials have no account level (arn:cloud::${MASK}:role/Admin).`,
    )
  })

  it("shows a pin that is no held value as it is written", async () => {
    const message = await refused(
      `${formOf()}\n\n<CloudLogin id="cloud" account="111" inputsId="config" />`,
      withoutAccount("arn:cloud::222:role/Admin"),
    )
    expect(message).toBe("The block pins account 111; arn:cloud::222:role/Admin is at no account.")
  })
})

describe("a sign-in form's field that lists choices, where a choice is a held value", () => {
  const UPPER = HELD.toUpperCase()
  const profiles = (...values: ReadonlyArray<string>): ProviderInfo => ({
    ...INFO,
    methods: [
      {
        name: "sso",
        label: "SSO",
        fields: [
          {
            name: "profile",
            label: "Profile",
            required: true,
            secret: false,
            choices: values.map((value) => ({ value, label: `Profile ${value}` })),
          },
        ],
      },
    ],
  })
  const runbook = (attributes = "") =>
    `${formOf()}\n\n<CloudLogin id="cloud" detect={false} region="${READS}"${attributes} inputsId="config" />`
  const SIGN_IN = (profile: string): CredentialAction => ({
    _tag: "SignIn",
    method: "sso",
    fields: { profile: Redacted.make(profile) },
  })
  const scripted = (...values: ReadonlyArray<string>) => ({
    cloud: cloud({
      info: profiles(...values),
      signIn: () => Stream.make(signedIn(who("111"))),
      targets: () => Effect.succeed([{ id: "Admin", name: "Admin" }]),
      select: (targets) => Effect.succeed(who("111", targets["role"])),
    }),
  })
  const profileGiven = () => {
    const [, fields] = argsOf("cloud", "signIn").at(-1) ?? []
    const given = (fields as Record<string, Redacted.Redacted<string>> | undefined)?.["profile"]
    return given === undefined ? undefined : Redacted.value(given)
  }
  const signIns = () => argsOf("cloud", "signIn").length

  it("lists the choice masked in its value and label, and holds the real one nowhere a client reads", async () => {
    let read = ""
    await withCloud(runbook(), scripted(HELD, "plain-profile"), (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "SignedOut")
        expect(state._tag === "SignedOut" && state.methods[0]?.fields[0]?.choices).toEqual([
          { value: MASK, label: `Profile ${MASK}` },
          { value: "plain-profile", label: "Profile plain-profile" },
        ])
        read = yield* clientsRead(rb, "cloud")
      }),
    )
    noHeldValueIn(read)
    noHeldValueIn(eventsText())
  })

  it("signs in with the real choice when the form sends the masked one, and passes a real choice through", async () => {
    await withCloud(runbook(), scripted(HELD, "plain-profile"), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.act("cloud", SIGN_IN(MASK))).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(profileGiven()).toBe(HELD)
    calls = []
    await withCloud(runbook(), scripted(HELD, "plain-profile"), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SIGN_IN("plain-profile"))
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(profileGiven()).toBe("plain-profile")
    noHeldValueIn(eventsText())
  })

  it("passes a value that is no choice and masks like none, as typed", async () => {
    await withCloud(runbook(), scripted(HELD, "plain-profile"), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SIGN_IN("typed-elsewhere"))
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(profileGiven()).toBe("typed-elsewhere")
  })

  for (const agent of [false, true]) {
    it(`refuses a plain <redacted> read before the value behind it changed, from ${agent ? "an agent" : "a person"}, and asks the provider nothing`, async () => {
      const NEXT = "acct-NEXT-9876543210"
      await withCloud(
        runbook(),
        scripted(HELD, NEXT),
        (rb) =>
          Effect.gen(function* () {
            const rows = (state: { readonly _tag: string }) =>
              (state as Extract<CredentialState, { _tag: "SignedOut" }>).methods[0]?.fields[0]
                ?.choices
            yield* rb.submit("config")
            const before = rows(yield* rb.until("cloud", "SignedOut"))
            expect(before?.map(({ value }) => value)).toEqual([MASK, NEXT])
            yield* rb.set("config", { acct: NEXT })
            expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
            const after = rows(yield* rb.until("cloud", "SignedOut"))
            expect(after?.map(({ value }) => value)).toEqual([HELD, `${MASK} (2)`])
            const send = rb.act("cloud", SIGN_IN(MASK))
            expect((yield* agent ? asAgent(send) : send)._tag).toBe("NotOffered")
            expect(asCredential(yield* rb.view("cloud")).approval).toBeUndefined()
          }),
        { agents: true },
      )
      expect(signIns()).toBe(0)
    })
  }

  it("refuses the plain masked text once two choices are numbered, naming the field, and asks the provider nothing", async () => {
    let refused: unknown
    let after: unknown
    await withCloud(runbook(), scripted(HELD, UPPER), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        refused = yield* rb.act("cloud", SIGN_IN(MASK))
        after = asCredential(yield* rb.view("cloud")).credential?._tag
      }),
    )
    expect(refused).toMatchObject({
      _tag: "NotOffered",
      field: "id",
      value: null,
      offered: [],
      message: expect.stringContaining(`Profile: ${MASK} stands for none of its choices now.`),
    })
    expect(after).toBe("SignedOut")
    expect(signIns()).toBe(0)
    noHeldValueIn(JSON.stringify(refused))
  })

  it("refuses an agent's sign-in with two such choices before it asks for approval", async () => {
    let refused: unknown
    await withCloud(
      runbook(),
      scripted(HELD, UPPER),
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          refused = yield* asAgent(rb.act("cloud", SIGN_IN(MASK)))
        }),
      { agents: true },
    )
    expect(refused).toMatchObject({ _tag: "NotOffered", field: "id", value: null })
    expect(signIns()).toBe(0)
  })

  it("takes a masked text that is a real choice itself as that choice, so one real choice wins over another's mask", async () => {
    await withCloud(runbook(), scripted(HELD, MASK), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.act("cloud", SIGN_IN(MASK))).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(profileGiven()).toBe(MASK)
  })

  it("shows a held default that is a choice as that choice is shown, and signs in with it", async () => {
    await withCloud(
      runbook(` defaults={{ sso: { profile: "${READS}" } }}`),
      scripted(HELD, UPPER),
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.methods[0]?.defaults).toEqual({
            profile: `${MASK} (1)`,
          })
          expect(yield* rb.act("cloud", SIGN_IN(`${MASK} (1)`))).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(profileGiven()).toBe(HELD)
  })

  for (const [at, real] of [HELD, UPPER].entries()) {
    it(`numbers two choices that mask alike, and signs in with choice ${at + 1} when a person or an agent sends its number`, async () => {
      for (const agent of [false, true]) {
        await withCloud(
          runbook(),
          scripted(HELD, UPPER),
          (rb) =>
            Effect.gen(function* () {
              yield* rb.submit("config")
              const state = yield* rb.until("cloud", "SignedOut")
              expect(
                state._tag === "SignedOut" &&
                  state.methods[0]?.fields[0]?.choices?.map(({ value }) => value),
              ).toEqual([`${MASK} (1)`, `${MASK} (2)`])
              const send = rb.act("cloud", SIGN_IN(`${MASK} (${at + 1})`))
              const result = yield* agent ? asAgent(send) : send
              if (result._tag === "AwaitingApproval") yield* confirm(result.approval)
              else expect(result).toEqual({ _tag: "Accepted" })
              yield* rb.until("cloud", "Ready")
            }),
          { agents: true },
        )
        expect(profileGiven()).toBe(real)
      }
      noHeldValueIn(eventsText(), [HELD, UPPER])
    })
  }

  it("refuses a number that stands for no choice, and asks the provider nothing", async () => {
    let refused: unknown
    await withCloud(runbook(), scripted(HELD, "plain-profile"), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        refused = yield* rb.act("cloud", SIGN_IN(`${MASK} (2)`))
      }),
    )
    expect(refused).toMatchObject({ _tag: "NotOffered", field: "id", value: null })
    expect(signIns()).toBe(0)
  })

  it("numbers a held default that is no choice apart from a choice that masks like it", async () => {
    const sent: Array<string | undefined> = []
    for (const pick of ["default", "choice"]) {
      await withCloud(
        runbook(` defaults={{ sso: { profile: "${READS}" } }}`),
        scripted(UPPER, "plain-profile"),
        (rb) =>
          Effect.gen(function* () {
            const state = yield* rb.until("cloud", "SignedOut")
            if (state._tag !== "SignedOut") return
            const method = state.methods[0]
            const fallback = method?.defaults["profile"] ?? ""
            expect(method?.fields[0]?.choices?.map(({ value }) => value)).toEqual([
              MASK,
              "plain-profile",
            ])
            expect(fallback).toBe(`${MASK} (1)`)
            yield* rb.act("cloud", SIGN_IN(pick === "default" ? fallback : MASK))
            yield* rb.until("cloud", "Ready")
          }),
      )
      sent.push(profileGiven())
    }
    expect(sent).toEqual([HELD, UPPER])
  })
})

describe("a sign-in default the masker changes without its being a held value", () => {
  const OTHER = "tok-OTHER-secret-9876"
  const TEXTS: ReadonlyArray<readonly [string, string]> = [
    ["a token= parameter", "https://start.example/?token=abcdef1234567890"],
    ["a password in a URL", "https://admin:s3cretPassw0rd@start.example/path"],
    ["an Authorization header", "Authorization: Bearer abc123def456ghi789"],
    ["a registered secret", `https://start.example/${OTHER}`],
  ]
  const runbook = `${formOf()}\n\n<HeldLogin id="cloud" levels={{ account: { field: "startUrl" } }} inputsId="config" />`
  const SSO = (startUrl: string): Extract<CredentialAction, { readonly _tag: "SignIn" }> => ({
    _tag: "SignIn",
    method: "sso",
    fields: { startUrl: Redacted.make(startUrl) },
  })
  const wanting = (id: string) =>
    cloud({
      detect: () =>
        Effect.fail(
          credentialError("interactionRequired", "It wants multi-factor authentication.", {
            interaction: { level: "account", id, name: "Account" },
          }),
        ),
      signIn: () => Stream.make(signedIn(who("111"))),
      targets: () => Effect.succeed([{ id: "Admin", name: "Admin" }]),
      select: (targets) => Effect.succeed(who("111", targets["role"])),
    })
  const startUrlGiven = () => {
    const [, fields] = argsOf("cloud", "signIn").at(-1) ?? []
    const given = (fields as Record<string, Redacted.Redacted<string>> | undefined)?.["startUrl"]
    return given === undefined ? undefined : Redacted.value(given)
  }

  beforeEach(() => registerSecret(OTHER))
  afterEach(clearRegisteredSecrets)

  for (const [kind, real] of TEXTS) {
    it(`shows the target holding ${kind} masked, and signs in with the real text when the form sends what it was shown`, async () => {
      let shown = ""
      await withCloud(runbook, { cloud: wanting(real) }, (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          shown = (state._tag === "SignedOut" && state.methods[0]?.defaults["startUrl"]) || ""
          yield* rb.act("cloud", SSO(shown))
          yield* rb.until("cloud", "Ready")
        }),
      )
      expect(shown).not.toBe("")
      expect(shown).not.toBe(real)
      expect(startUrlGiven()).toBe(real)
    })

    it(`signs in with what the person typed over the default holding ${kind}, as typed`, async () => {
      await withCloud(runbook, { cloud: wanting(real) }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", SSO("https://typed.example/start"))
          yield* rb.until("cloud", "Ready")
        }),
      )
      expect(startUrlGiven()).toBe("https://typed.example/start")
    })
  }

  it("maps the shown default back in a Switching state as well", async () => {
    const real = TEXTS[1]![1]
    let signIns = 0
    const FORM_INFO: ProviderInfo = {
      ...INFO,
      levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
    }
    const atHost = (host: string): Identity => ({
      principal: "octocat",
      kind: "user",
      method: "sso",
      targets: { host: { id: host, name: host } },
    })
    await withCloud(
      `${formOf()}\n\n<HeldLogin id="cloud" form levels={{ host: { field: "startUrl" } }} inputsId="config" />`,
      {
        cloud: cloud({
          info: FORM_INFO,
          detect: () => found(atHost("github.com")),
          targets: () =>
            Effect.succeed([
              { id: "github.com", name: "GitHub" },
              { id: "gitlab.com", name: "GitLab" },
            ]),
          signIn: (_method, _fields, { pins }) =>
            ++signIns === 1
              ? Stream.fail(
                  credentialError("interactionRequired", "It wants more.", {
                    interaction: { level: "host", id: real, name: "Host" },
                  }),
                )
              : Stream.make(signedIn(atHost(pins["host"] ?? ""))),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Ready")
          yield* rb.act("cloud", { _tag: "Switch", level: "host" })
          yield* rb.until("cloud", "Switching")
          yield* rb.act("cloud", {
            ...SSO("first.example"),
            targets: { host: "gitlab.com" },
          })
          yield* rb.until("cloud", "SigningIn")
          const state = yield* rb.until("cloud", "Switching")
          const shown = (state._tag === "Switching" && state.methods[0]?.defaults["startUrl"]) || ""
          expect(shown).not.toBe(real)
          yield* rb.act("cloud", { ...SSO(shown), targets: { host: "gitlab.com" } })
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(startUrlGiven()).toBe(real)
  })
})

describe("two targets that mask alike after a sensitive role id changes", () => {
  const NEXT = "acct-NEXT-9876543210"
  const FIRST: Target = { id: HELD, name: HELD }
  const SECOND: Target = { id: NEXT, name: `Next ${NEXT}` }
  const ONE = `${MASK} (1)`
  const TWO = `${MASK} (2)`
  const info = (typed: boolean): ProviderInfo => ({
    ...TENANT_INFO,
    levels: TENANT_INFO.levels.map((level) =>
      typed && level.name === "account" ? { ...level, typed: { label: "Account ID" } } : level,
    ),
  })
  const runbook = (detect = false) =>
    `${formOf()}\n\n<HeldLogin id="cloud" ${detect ? "" : "detect={false} "}tenants={[{ role: "prod", id: "${READS}" }]} inputsId="config" />`
  const provider = (
    options: {
      readonly typed?: boolean
      readonly turns?: boolean
      readonly list?: () => ReadonlyArray<Target>
    } = {},
  ) => {
    let listed = 0
    return {
      cloud: cloud({
        info: info(options.typed === true),
        detect: () => Effect.succeed(Option.none()),
        signIn: () => Stream.make(signedIn({ ...who("111"), targets: {} })),
        targets: (level) =>
          Effect.sync(() => {
            if (level !== "account") return []
            const list = options.list?.() ?? [FIRST, SECOND]
            return options.turns === true && listed++ % 2 === 1 ? [...list].reverse() : list
          }),
        select: (targets) => Effect.succeed(who(targets["account"] ?? "", null)),
      }),
    }
  }
  const SSO: CredentialAction = { _tag: "SignIn", method: "sso", fields: {} }
  const choose = (id: string | null, level = "account"): CredentialAction => ({
    _tag: "ChooseTarget",
    level,
    id,
  })
  const CHANGE: CredentialAction = { _tag: "ChangeTarget", level: "account" }
  const picker = (rb: EnvSession) =>
    Effect.gen(function* () {
      const state = yield* rb.until("cloud", "ChoosingTarget")
      if (state._tag !== "ChoosingTarget") return yield* Effect.die(new Error(state._tag))
      return state
    })
  const offered = (rb: EnvSession) =>
    Effect.map(picker(rb), (state) => state.options.map(({ id }) => id))
  const finish = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.until("cloud", "ChoosingTarget")
      yield* rb.act("cloud", choose(null, "tenant"))
      yield* rb.until("cloud", "Ready")
    })
  const signedInAtFirst = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.until("cloud", "SignedOut")
      yield* rb.act("cloud", SSO)
      yield* rb.until("cloud", "ChoosingTarget")
      yield* rb.act("cloud", choose(MASK))
      yield* finish(rb)
    })
  const changeInput = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.set("config", { acct: NEXT })
      expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
    })
  const selected = () => argsOf("cloud", "select").map(([targets]) => targets)
  const reads = () => noHeldValueIn(eventsText())

  it("shows one alone as plain <redacted>, its name too", async () => {
    await withCloud(runbook(), provider(), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SSO)
        expect((yield* picker(rb)).options).toEqual([{ id: MASK, name: MASK }, SECOND])
      }),
    )
  })

  for (const [pick, real] of [
    [ONE, HELD],
    [TWO, NEXT],
  ] as const) {
    it(`reaches value ${pick} by ChangeTarget, for a person and for an agent`, async () => {
      for (const agent of [false, true]) {
        await withCloud(
          runbook(),
          provider(),
          (rb) =>
            Effect.gen(function* () {
              yield* rb.submit("config")
              yield* signedInAtFirst(rb)
              yield* changeInput(rb)
              yield* rb.act("cloud", CHANGE)
              const state = yield* picker(rb)
              expect(state.options).toEqual([
                { id: ONE, name: ONE },
                { id: TWO, name: `Next ${MASK}` },
              ])
              expect(state.current).toBe(ONE)
              const send = rb.act("cloud", choose(pick))
              const result = yield* agent ? asAgent(send) : send
              if (result._tag === "AwaitingApproval") {
                expect(asCredential(yield* rb.view("cloud")).approval).toMatchObject({
                  target: { level: "account", id: pick },
                })
                yield* confirm(result.approval)
              } else expect(result).toEqual({ _tag: "Accepted" })
              yield* finish(rb)
            }),
          { agents: true },
        )
        expect(selected().at(-1)).toMatchObject({ account: real })
        reads()
      }
    })

    it(`reaches value ${pick} after SignOut and SignIn with no detection`, async () => {
      await withCloud(runbook(), provider(), (rb) =>
        Effect.gen(function* () {
          yield* signedInAtFirst(rb)
          yield* changeInput(rb)
          yield* rb.act("cloud", { _tag: "SignOut" })
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", SSO)
          expect(yield* offered(rb)).toEqual([ONE, TWO])
          expect(yield* rb.act("cloud", choose(pick))).toEqual({ _tag: "Accepted" })
          yield* finish(rb)
        }),
      )
      expect(selected().at(-1)).toMatchObject({ account: real })
      reads()
    })
  }

  it("withdraws an agent's approval that names a target in clear once a role's sensitive id is that target's", async () => {
    await withCloud(
      runbook(),
      provider(),
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", SSO)
          yield* picker(rb)
          yield* asAgent(rb.act("cloud", choose(NEXT)))
          const approval = Effect.map(rb.view("cloud"), (view) => asCredential(view).approval)
          expect(yield* approval).toMatchObject({ target: { id: NEXT, name: `Next ${NEXT}` } })
          yield* changeInput(rb)
          expect(yield* approval).toBeUndefined()
        }),
      { agents: true },
    )
  })

  it("offers, on a refusal, each id as the options show it", async () => {
    await withCloud(runbook(), provider(), (rb) =>
      Effect.gen(function* () {
        yield* signedInAtFirst(rb)
        yield* changeInput(rb)
        yield* rb.act("cloud", CHANGE)
        yield* picker(rb)
        expect(yield* rb.act("cloud", choose("nope"))).toMatchObject({ offered: [ONE, TWO] })
      }),
    )
  })

  for (const id of [TWO, `${MASK} (7)`, MASK]) {
    it(`opens the picker for ${id} on a Ready block, for a person and an agent, and selects nothing`, async () => {
      for (const agent of [false, true]) {
        let before = 0
        await withCloud(
          runbook(),
          provider(),
          (rb) =>
            Effect.gen(function* () {
              yield* rb.submit("config")
              yield* signedInAtFirst(rb)
              yield* changeInput(rb)
              before = selected().length
              const send = rb.act("cloud", choose(id))
              const result = yield* agent ? asAgent(send) : send
              if (result._tag === "AwaitingApproval") yield* confirm(result.approval)
              else expect(result).toEqual({ _tag: "Accepted" })
              expect((yield* picker(rb)).options.map((option) => option.id)).toEqual([ONE, TWO])
              expect(selected()).toHaveLength(before)
              expect(yield* rb.act("cloud", choose(TWO))).toEqual({ _tag: "Accepted" })
              yield* finish(rb)
            }),
          { agents: true },
        )
        expect(selected().at(-1)).toMatchObject({ account: NEXT })
        reads()
      }
    })
  }

  it("opens the picker for a masked id on a Ready block at a level that takes typed ids", async () => {
    await withCloud(runbook(), provider({ typed: true }), (rb) =>
      Effect.gen(function* () {
        yield* signedInAtFirst(rb)
        expect(yield* rb.act("cloud", choose(MASK))).toEqual({ _tag: "Accepted" })
        yield* picker(rb)
      }),
    )
  })

  it("opens the picker when the value behind a plain <redacted> changed on a Ready block", async () => {
    let list = [FIRST]
    let before = 0
    await withCloud(
      runbook(),
      provider({ list: () => list }),
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* signedInAtFirst(rb)
          yield* changeInput(rb)
          list = [SECOND]
          before = selected().length
          const asked = yield* asAgent(rb.act("cloud", choose(MASK)))
          if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
          yield* confirm(asked.approval)
          expect((yield* picker(rb)).options.map((option) => option.id)).toEqual([ONE])
        }),
      { agents: true },
    )
    expect(selected()).toHaveLength(before)
  })

  for (const typed of [false, true]) {
    it(`refuses a plain <redacted> once only another value hides to it${typed ? ", and types it to no provider" : ""}`, async () => {
      let list = [FIRST]
      await withCloud(runbook(), provider({ typed, list: () => list }), (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", SSO)
          expect(yield* offered(rb)).toEqual([MASK])
          yield* changeInput(rb)
          yield* rb.act("cloud", { _tag: "Cancel" })
          yield* rb.until("cloud", "SignedOut")
          list = [SECOND]
          yield* rb.act("cloud", SSO)
          expect(yield* offered(rb)).toEqual([ONE])
          expect(yield* rb.act("cloud", choose(MASK))).toMatchObject({
            _tag: "NotOffered",
            offered: [ONE],
          })
          expect(selected()).toEqual([])
          expect(yield* rb.act("cloud", choose(ONE))).toEqual({ _tag: "Accepted" })
          yield* finish(rb)
        }),
      )
      expect(selected()).toEqual([{ account: NEXT, tenant: null }])
    })
  }

  it("shows each block's own value as plain <redacted>", async () => {
    const two = `${runbook()}\n\n<HeldLogin id="other" detect={false} tenants={[{ role: "prod", id: "${READS}" }]} inputsId="config" />`
    const lower: Target = { id: HELD.toLowerCase(), name: "Other" }
    let lists = 0
    const shown: Array<ReadonlyArray<string>> = []
    await withCloud(two, provider({ list: () => (lists++ === 0 ? [FIRST] : [lower]) }), (rb) =>
      Effect.gen(function* () {
        for (const block of ["cloud", "other"]) {
          yield* rb.until(block, "SignedOut")
          yield* rb.act(block, SSO)
          const state = yield* rb.until(block, "ChoosingTarget")
          shown.push(state._tag === "ChoosingTarget" ? state.options.map(({ id }) => id) : [])
        }
      }),
    )
    expect(shown).toEqual([[MASK], [MASK]])
  })

  const PAIR = [HELD, HELD.toLowerCase()]
  const SUFFIXED = [`${HELD} (1)`]
  const TRIO = [...PAIR, ...SUFFIXED]

  for (const [order, first, then] of [
    ["the suffixed id alone, then the pair", SUFFIXED, PAIR],
    ["the pair, then the suffixed id alone", PAIR, SUFFIXED],
  ] as const) {
    for (const agent of [false, true]) {
      it(`refuses a stale <redacted> (1) after ${order}, from ${agent ? "an agent" : "a person"}`, async () => {
        let ids: ReadonlyArray<string> = first
        await withCloud(
          runbook(),
          provider({ list: () => ids.map((id) => ({ id, name: id })) }),
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "SignedOut")
              yield* rb.act("cloud", SSO)
              expect(yield* offered(rb)).toContain(ONE)
              yield* rb.act("cloud", { _tag: "Cancel" })
              yield* rb.until("cloud", "SignedOut")
              ids = then
              yield* rb.act("cloud", SSO)
              expect(yield* offered(rb)).not.toContain(ONE)
              const asked = argsOf("cloud", "signIn").length
              const send = rb.act("cloud", choose(ONE))
              expect((yield* agent ? asAgent(send) : send)._tag).toBe("NotOffered")
              expect(asCredential(yield* rb.view("cloud")).approval).toBeUndefined()
              expect(argsOf("cloud", "signIn")).toHaveLength(asked)
              expect(selected()).toEqual([])
            }),
          { agents: true },
        )
      })
    }
  }

  for (const [at, text] of [ONE, TWO, `${ONE} (3)`].entries()) {
    it(`gives a real id spelled like a numbered text its own, and ${text} reaches only its id`, async () => {
      await withCloud(
        runbook(),
        provider({ list: () => TRIO.map((id) => ({ id, name: id })) }),
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "SignedOut")
            yield* rb.act("cloud", SSO)
            expect(yield* offered(rb)).toEqual([ONE, TWO, `${ONE} (3)`])
            expect(yield* rb.act("cloud", choose(text))).toEqual({ _tag: "Accepted" })
            yield* finish(rb)
          }),
      )
      expect(selected()).toEqual([{ account: TRIO[at], tenant: null }])
    })
  }

  it("keeps a number with its value when the list is read again in another order", async () => {
    await withCloud(runbook(), provider({ turns: true }), (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SSO)
        yield* rb.until("cloud", "ChoosingTarget")
        yield* rb.act("cloud", choose(MASK))
        yield* finish(rb)
        yield* changeInput(rb)
        yield* rb.act("cloud", CHANGE)
        const before = (yield* picker(rb)).options
        yield* rb.act("cloud", { _tag: "Cancel" })
        yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", CHANGE)
        expect((yield* picker(rb)).options).toEqual([...before].reverse())
        yield* rb.act("cloud", choose(before[0]?.id ?? ""))
        yield* finish(rb)
        expect(selected().at(-1)).toMatchObject({
          account: before[0]?.name.startsWith("Next") === true ? NEXT : HELD,
        })
      }),
    )
  })

  for (const typed of [false, true]) {
    it(`refuses a plain <redacted> seen before a second value was masked${typed ? ", and types it to no provider" : ""}`, async () => {
      await withCloud(runbook(), provider({ typed }), (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", SSO)
          yield* rb.until("cloud", "ChoosingTarget")
          yield* changeInput(rb)
          expect((yield* rb.act("cloud", choose(MASK)))._tag).toBe("NotOffered")
          expect(yield* rb.act("cloud", choose(NEXT))).toEqual({ _tag: "Accepted" })
          yield* finish(rb)
        }),
      )
      expect(selected()).toEqual([{ account: NEXT, tenant: null }])
      expect(
        argsOf("cloud", "targets").filter(([, , text]) =>
          Option.isSome(text as Option.Option<string>),
        ),
      ).toEqual([])
    })
  }

  it("keeps a value's number, and its first one's plain <redacted>, once the first is no longer masked", async () => {
    await withCloud(runbook(true), provider(), (rb) =>
      Effect.gen(function* () {
        yield* signedInAtFirst(rb)
        yield* changeInput(rb)
        yield* rb.act("cloud", CHANGE)
        expect(yield* offered(rb)).toEqual([ONE, TWO])
        yield* rb.act("cloud", { _tag: "Cancel" })
        yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", { _tag: "CheckAgain" })
        yield* rb.until("cloud", "Detecting")
        yield* rb.until("cloud", "SignedOut")
        yield* rb.act("cloud", SSO)
        expect(yield* offered(rb)).toEqual([HELD, TWO])
        expect((yield* rb.act("cloud", choose(MASK)))._tag).toBe("NotOffered")
        expect(yield* rb.act("cloud", choose(TWO))).toEqual({ _tag: "Accepted" })
        yield* finish(rb)
      }),
    )
    expect(selected().at(-1)).toMatchObject({ account: NEXT })
  })
})

describe("sign-in form choices that hide to a text already shown", () => {
  const NEXT = "acct-NEXT-9876543210"
  const SSO = (more: Partial<Extract<CredentialAction, { _tag: "SignIn" }>>): CredentialAction => ({
    _tag: "SignIn",
    method: "sso",
    fields: { startUrl: Redacted.make("https://x.example") },
    ...more,
  })
  const profile = (value: string) => SSO({ fields: { profile: Redacted.make(value) } })
  const given = () =>
    argsOf("cloud", "signIn").map(([, fields]) =>
      Object.values(fields as Record<string, Redacted.Redacted<string>>).map((each) =>
        Redacted.value(each),
      ),
    )
  const runbook = `${formOf()}\n\n<HeldLogin id="cloud" form note="${READS}" inputsId="config" />`

  it("refuses a stale plain <redacted> for a host, and takes the number", async () => {
    let host = HELD
    await withCloud(
      runbook,
      {
        cloud: cloud({
          info: { ...INFO, levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }] },
          detect: () => Effect.succeed(Option.none()),
          targets: () => Effect.succeed([{ id: host, name: host }]),
          signIn: () => Stream.make(signedIn({ ...who("111"), targets: {} })),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          const hosts = Effect.map(rb.view("cloud"), (view) => {
            const state = asCredential(view).credential
            return state?._tag === "SignedOut"
              ? state.choices?.[0]?.options.map(({ id }) => id)
              : undefined
          })
          yield* rb.until("cloud", "SignedOut")
          expect(yield* hosts).toEqual([MASK])
          host = NEXT
          yield* rb.set("config", { acct: NEXT })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.act("cloud", { _tag: "CheckAgain" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "SignedOut")
          const [number] = (yield* hosts) ?? []
          expect(number).toStartWith(`${MASK} (`)
          expect(yield* rb.act("cloud", SSO({ targets: { host: MASK } }))).toMatchObject({
            _tag: "NotOffered",
            offered: [number],
          })
          expect(argsOf("cloud", "signIn")).toEqual([])
          expect(yield* rb.act("cloud", SSO({ targets: { host: number ?? "" } }))).toEqual({
            _tag: "Accepted",
          })
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(argsOf("cloud", "signIn")[0]?.[2]).toMatchObject({ pins: { host: NEXT } })
  })

  const PAIR = [HELD, HELD.toLowerCase()]
  const SUFFIXED = `${HELD} (1)`
  const profiles = (values: ReadonlyArray<string>): ProviderInfo => ({
    ...INFO,
    levels: [],
    methods: [
      {
        name: "sso",
        label: "SSO",
        fields: [
          {
            name: "profile",
            label: "Profile",
            required: true,
            secret: false,
            choices: values.map((value) => ({ value, label: value })),
          },
        ],
      },
    ],
  })
  const choosingProfile = (values: () => ReadonlyArray<string>) => ({
    cloud: (config: ProviderConfig) =>
      cloud({
        info: profiles(values()),
        signIn: () => Stream.make(signedIn({ ...who("111"), targets: {} })),
      })(config),
  })
  const rows = (rb: EnvSession) =>
    Effect.map(rb.until("cloud", "SignedOut"), (state) =>
      state._tag === "SignedOut"
        ? state.methods[0]?.fields[0]?.choices?.map(({ value }) => value)
        : undefined,
    )

  for (const agent of [false, true]) {
    it(`refuses a field's <redacted> (1) once Check again lists others, from ${agent ? "an agent" : "a person"}`, async () => {
      let values = [SUFFIXED]
      await withCloud(
        runbook,
        choosingProfile(() => values),
        (rb) =>
          Effect.gen(function* () {
            expect(yield* rows(rb)).toEqual([`${MASK} (1)`])
            values = PAIR
            yield* rb.act("cloud", { _tag: "CheckAgain" })
            yield* rb.until("cloud", "Detecting")
            expect(yield* rows(rb)).toEqual([`${MASK} (2)`, `${MASK} (3)`])
            const send = rb.act("cloud", profile(`${MASK} (1)`))
            expect((yield* agent ? asAgent(send) : send)._tag).toBe("NotOffered")
            expect(asCredential(yield* rb.view("cloud")).approval).toBeUndefined()
          }),
        { agents: true },
      )
      expect(given()).toEqual([])
    })
  }

  for (const [at, text] of [`${MASK} (1)`, `${MASK} (2)`, `${MASK} (1) (3)`].entries()) {
    const values = [...PAIR, SUFFIXED]
    it(`gives a field choice spelled like a numbered text its own, and ${text} reaches only its value`, async () => {
      await withCloud(
        runbook,
        choosingProfile(() => values),
        (rb) =>
          Effect.gen(function* () {
            expect(yield* rows(rb)).toEqual([`${MASK} (1)`, `${MASK} (2)`, `${MASK} (1) (3)`])
            expect(yield* rb.act("cloud", profile(text))).toEqual({ _tag: "Accepted" })
            yield* rb.until("cloud", "Ready")
          }),
      )
      expect(given()).toEqual([[values[at] ?? ""]])
    })
  }
})
