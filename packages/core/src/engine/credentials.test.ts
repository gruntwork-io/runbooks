import path from "node:path"
import { afterAll, describe, expect, it } from "bun:test"
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Record as Rec,
  Redacted,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  CredentialError,
  defineCredential,
  defineLookup,
  defineTask,
  ReachRole,
} from "@runbooks/blocks-core/contract"
import { EnvPrefix, givenOf } from "@runbooks/blocks-core/given"
import type { AnyBlock, Registry } from "@runbooks/blocks-core/registry"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import {
  type CredentialAction,
  type CredentialState,
  type CredentialStateTag,
  MAX_PROVIDER_WORDS,
  MAX_UNMET_NAME,
} from "../credential/lifecycle.ts"
import { TRANSITIONS } from "./credentialMachine.ts"
import { FAKE_SCRIPT, type FakeScript, fakeCredentialPlugin } from "../credential/fake.ts"
import { CREDENTIAL_LIMITS, pluginCredentialProviders } from "../credential/plugin.ts"
import {
  type CredentialEnv,
  CredentialProviders,
  type Identity,
  type Level,
  MAX_SIGN_IN_FIELD,
  MAX_TYPED_TARGET,
  type ProviderConfig,
  type ProviderInfo,
  type ResolvedSource,
  type SignInEvent,
  type Target,
} from "../credential/provider.ts"
import type { SystemTrustShape } from "../services/SystemTrust.ts"
import { TargetsParams } from "../plugin/generated/credential.ts"
import { type EnvSession, type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { settle } from "../test-utils/settle.ts"
import { type Hold, makeHold } from "../test-utils/TestSessionDatabase.ts"
import { asCredential, asTask, statusOf } from "../test-utils/views.ts"
import { stateDirOf } from "../credential/stateDir.ts"
import {
  blockOfStateDir,
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { memoryPluginProcess, type PluginFactory } from "../plugin/memory.ts"
import { LIMITS as PLUGIN_LIMITS } from "../plugin/transport.ts"
import type { FileSystem } from "../services/FileSystem.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { unchangedSystemTrust } from "../test-utils/TestSystemTrust.ts"
import { makeRecordingSpawner, type RecordedSpawn } from "../test-utils/TestSpawner.ts"
import { TOY_PICKER, TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import {
  clearRegisteredSecrets,
  compiledListCount,
  redactor,
  registerSecret,
} from "../domain/vcs/redact.ts"
import { makeCredentialStore } from "./credentialStore.ts"
import {
  makeCredentials,
  PROVIDER_CALL_TIMEOUT_MILLIS,
  SIGN_IN_TIMEOUT_MILLIS,
  MAX_UNMET_NAMES,
} from "./credentials.ts"
import { Engine, type LiveEnvironment } from "./engine.ts"
import { EngineHandlers } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"
import {
  type ActResult,
  type ApprovalId,
  Caller,
  EventEnvelope,
  type EventEnvelope as Envelope,
  Forbidden,
  UnknownApproval,
} from "./protocol.ts"
import { type FormValues, SessionWork } from "./session.ts"
import { SettingsStore } from "./settings.ts"
import type { MethodLookView } from "../credential/lifecycle.ts"
import { MAX_BLOCK_MARKDOWN_CHARS } from "../document/markdown.ts"
import { MAX_INLINE_MARKS } from "../document/markdownWork.ts"
import type { TreeNode } from "../document/tree.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const done: BlockStatus = { _tag: "Done", outcome: "success" }

const CLOUD_INFO: ProviderInfo = {
  methods: [
    {
      name: "sso",
      label: "SSO",
      fields: [{ name: "startUrl", label: "Start URL", required: true, secret: false }],
    },
    {
      name: "keys",
      label: "Access keys",
      fields: [
        { name: "accessKey", label: "Access key", required: true, secret: false },
        { name: "secretKey", label: "Secret key", required: true, secret: true },
      ],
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

const GIT_INFO: ProviderInfo = {
  methods: [
    {
      name: "token",
      label: "Token",
      fields: [{ name: "token", label: "Token", required: true, secret: true }],
    },
  ],
  levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
  sources: [],
  requirements: [],
  names: ["GITHUB_TOKEN", "GITLAB_TOKEN"],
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

const cloud =
  (script: Partial<ScriptedProvider> = {}) =>
  (_config: ProviderConfig): ScriptedProvider => ({
    info: CLOUD_INFO,
    env: Effect.succeed(cloudEnv("tok-SECRET")),
    ...script,
  })

const signedIn = (identity: Identity): SignInEvent => ({ _tag: "SignedIn", identity })
const WAITING: SignInEvent = { _tag: "Waiting" }

const LACKS = "The signed-in identity does not hold what the block requires."

const credentialError = (kind: CredentialError["kind"], message: string, more = {}) =>
  new CredentialError({ kind, message, ...more })

const followingItsRolePin = (config: ProviderConfig, principal?: string): ScriptedProvider => {
  let pinned: string | undefined
  return cloud({
    detect: (_sources, { pins }) => {
      pinned = pins["role"]
      const identity = who("111", pins["role"] ?? null)
      return found({ ...identity, principal: principal ?? identity.principal })
    },
    select: (targets) =>
      pinned !== undefined && targets["role"] !== pinned
        ? Effect.fail(
            credentialError(
              "pinMismatch",
              `The block pins role ${pinned}, not ${targets["role"]}.`,
            ),
          )
        : Effect.succeed(who(targets["account"] ?? "", targets["role"])),
  })(config)
}

let calls: ProviderCall[] = []
let spawns: RecordedSpawn[] = []
let log: ReadonlyArray<Envelope> = []

const callsOf = (block: string) =>
  calls.filter((call) => call.block === block).map((call) => call.method)

const argsOf = (block: string, method: ProviderCall["method"]) =>
  calls.filter((call) => call.block === block && call.method === method).map((call) => call.args)

/** `toMatchObject` matches an expected `Option.none()` to anything. */
const networkOf = (block: string) =>
  argsOf(block, "open").map(([, config]) => {
    const { caBundleFile, proxy } = config as ProviderConfig
    return { caBundleFile: Option.getOrNull(caBundleFile), proxy: Option.getOrNull(proxy) }
  })

const madeMoves = new Set<string>()

function expectEveryMoveAllowed(events: ReadonlyArray<Envelope>) {
  const last = new Map<string, CredentialStateTag>()
  for (const { event } of events) {
    if (event._tag === "CredentialStartedOver") last.delete(event.block)
    if (event._tag !== "CredentialChanged") continue
    const from = last.get(event.block)
    const to = event.state._tag
    const allowed = from === undefined ? to === "Detecting" : TRANSITIONS[from].includes(to)
    expect({ block: event.block, from, to, allowed }).toEqual({
      block: event.block,
      from,
      to,
      allowed: true,
    })
    if (from !== undefined) madeMoves.add(`${from} to ${to}`)
    last.set(event.block, to)
  }
}

const movesOf = (block: string) =>
  log.flatMap(({ event }) =>
    event._tag === "CredentialChanged" && event.block === block ? [event.state._tag] : [],
  )

const credentialOf = (rb: EnvSession, block: string) => Effect.map(rb.view(block), asCredential)

const settles = (rb: EnvSession, block: string) =>
  Effect.race(rb.until(block, "Ready"), rb.until(block, "SignedOut"))

const withCloud = <A>(
  runbook: string,
  scripts: Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>,
  use: UseEnvSession<A>,
  options: {
    readonly testClock?: boolean
    readonly wallClockAhead?: () => number
    readonly settings?: Layer.Layer<SettingsStore>
    readonly processEnvironment?: Readonly<Record<string, string>>
    readonly liveEnvironment?: LiveEnvironment
    readonly formValues?: FormValues
    readonly envPrefixes?: ReadonlyMap<BlockId, EnvPrefix>
    readonly systemTrust?: SystemTrustShape
    readonly providers?: Layer.Layer<CredentialProviders, never, FileSystem>
    readonly blocks?: Registry
  } = {},
): Promise<A> => {
  calls = []
  log = []
  const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
  spawns = spawner.calls
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: {},
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
      spawner: spawner.layer,
      providers: testCredentialProviders(scripts, calls),
      ...options,
    },
    (rb) =>
      Effect.gen(function* () {
        const result = yield* use(rb)
        log = yield* rb.close
        expectEveryMoveAllowed(log)
        return result
      }),
  )
}

/** Holds the settings read that comes after `pass` others, once `gate.hold` is set. */
const heldSettings = (pass: number) => {
  const gate: { hold?: Hold } = {}
  let reads = 0
  const settings = Layer.effect(
    SettingsStore,
    Effect.map(SettingsStore, (store) => ({
      ...store,
      get: Effect.suspend(() => {
        const { hold } = gate
        if (hold === undefined || ++reads <= pass) return store.get
        delete gate.hold
        return Deferred.succeed(hold.reached, undefined).pipe(
          Effect.andThen(Deferred.await(hold.release)),
          Effect.andThen(store.get),
        )
      }),
    })),
  ).pipe(Layer.provide(testSettingsStore({ agentAccess: true })))
  return { gate, settings }
}

const roleLogin = defineCredential({
  name: "RoleLogin",
  since: "0.1.0",
  class: "credential",
  props: Schema.Struct({ roles: Schema.Array(ReachRole) }),
  children: { kind: "none" },
  references: {},
  effects: ["network"],
  scope: "aws",
  provider: "cloud",
  envNames: ["CLOUD_TOKEN", "CLOUD_ACCOUNT"],
  outputs: () => ({ account: { sensitive: false }, token: { sensitive: true } }),
  request: () => ({
    detect: [{ kind: "env", prefix: Option.none() }],
    pins: {},
    requirements: [],
    settings: {},
    methods: Option.none(),
    defaultMethod: Option.none(),
    methodDefaults: {},
  }),
  instruction: () => [],
  reach: {
    prop: "roles",
    level: "role",
    noun: { one: "role", many: "roles" },
    env: "ROLE_",
    roles: (p) => p.roles,
  },
})

const DEPLOY = '<Run id="deploy" command="deploy" envFrom={["cloud"]} />'

let named: Array<string> = []
let namedOnResume: string | undefined

const namedKeys = () => Array.from(new Set(named))

const namingItsKey = () => {
  named = []
  namedOnResume = undefined
  const as = (key: string) => ({ ...who("111"), principal: `user:${key}` })
  return cloud({
    detect: (sources) =>
      Effect.suspend(() => {
        const read = sources.find((source) => source.kind === "values")
        if (read?.kind !== "values") return Effect.succeed(Option.none())
        const key = read.values["secretKey"]?.value
        if (key === undefined)
          return found(as(namedOnResume ?? named.at(-1) ?? "nobody"), read.from)
        named.push(Redacted.value(key))
        return found(as(Redacted.value(key)), "keys")
      }),
    signIn: () => Stream.make(signedIn(as("keys-SECRET"))),
  })
}
const WAITING_FOR_CLOUD: BlockStatus = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("cloud"), capability: "env" }],
}

const runbookOf = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

const KEYS =
  '<Script id="keys" label="keys" writesOutput={["accessKey=AKIAKEYS", "secretKey=keys-SECRET"]} declares={["accessKey", "secretKey"]} />'

const pinned = '<CloudLogin id="cloud" account="111" role="Admin" />'
const ready = cloud({ detect: () => found(who("111")) })

const KEYS_REFUSED =
  '<Script id="keys" label="keys" writesOutput={["accessKey=AKIAKEYS", "secretKey=bad-SECRET"]} declares={["accessKey", "secretKey"]} />'
const NO_KEYS = '<Script id="keys" label="keys" writesOutput={["note=none"]} declares={["note"]} />'
const KEYS_FAIL =
  '<Script id="keys" label="keys" writesOutput={["accessKey=AKIAKEYS", "secretKey=keys-SECRET"]} declares={["accessKey", "secretKey"]} ends={[1]} />'

const WAITING_FOR_KEYS: BlockStatus = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("keys"), capability: "run" }],
}

type Holds = "none" | "login" | "refused"

const heldIn = (source: Extract<ResolvedSource, { readonly kind: "values" }>): Holds => {
  const key = Object.hasOwn(source.values, "secretKey") ? source.values.secretKey : undefined
  if (key === undefined) return "none"
  return Redacted.value(key.value) === "keys-SECRET" ? "login" : "refused"
}

const walking = (env: () => Holds) =>
  cloud({
    detect: (sources) =>
      Effect.gen(function* () {
        for (const source of sources) {
          const name = source.kind === "values" ? source.from : source.kind
          const holds =
            source.kind === "env" ? env() : source.kind === "values" ? heldIn(source) : "none"
          if (holds === "login")
            return Option.some({
              identity: who(source.kind === "env" ? "111" : "222"),
              source: name,
            })
          if (holds === "refused")
            return yield* credentialError("accessDenied", `The login in ${name} is not valid.`)
        }
        return Option.none()
      }),
  })

const nameOf = (source: ResolvedSource | undefined) =>
  source?.kind === "values" ? source.from : source?.kind

const askedOf = (block: string) =>
  argsOf(block, "detect").flatMap(([sources]) =>
    (sources as ReadonlyArray<ResolvedSource>).map(nameOf),
  )

const statusesOf = (block: string) =>
  log.flatMap(({ event }) =>
    event._tag === "BlockStatusChanged" && event.block === block ? [event.status] : [],
  )

describe("detecting a credential", () => {
  it("opens the block's provider once trusted, with its own state folder and settings", async () => {
    await withCloud('<CloudLogin id="cloud" region="eu-west-1" />', { cloud: cloud() }, (rb) =>
      rb.until("cloud", "SignedOut"),
    )
    const [name, config] = argsOf("cloud", "open")[0] ?? []
    expect(name).toBe("cloud")
    expect(config).toMatchObject({ settings: { defaultRegion: "eu-west-1" } })
    expect(networkOf("cloud")).toEqual([{ caBundleFile: null, proxy: null }])
    const { stateDir } = config as ProviderConfig
    expect(stateDir).toBe(stateDirOf(path.dirname(stateDir), blockId("cloud")))
    expect(path.dirname(path.dirname(stateDir))).toBe("/state")
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect"])
  })

  it("opens a provider with detectionOff only when nothing is left to look for a login in, a block and a test's prefix each being something", async () => {
    const blocks = ["off", "fed", "prefixed"]
    await withCloud(
      runbookOf(
        KEYS,
        '<CloudLogin id="off" detect={false} />',
        '<CloudLogin id="fed" sources={[{ block: "keys" }]} />',
        '<CloudLogin id="prefixed" detect={false} />',
      ),
      { cloud: cloud() },
      (rb) =>
        Effect.andThen(
          rb.run("keys"),
          Effect.forEach(blocks, (block) => rb.wait(block)),
        ),
      { envPrefixes: new Map([[blockId("prefixed"), EnvPrefix.make("CI_")]]) },
    )
    const toldOff = blocks.map((block) =>
      argsOf(block, "open").map(([, config]) =>
        Predicate.hasProperty(config, "detectionOff") ? config.detectionOff : "no key",
      ),
    )
    expect(toldOff).toEqual([[true], ["no key"], ["no key"]])
  })

  it("opens the block's provider with the person's own environment, every sign-in name in it too, and no name Runbooks sets for a run", async () => {
    const processEnvironment = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/someone",
      CLOUD_TOKEN: "tok-AMBIENT",
      GITHUB_TOKEN: "ghp_AMBIENT",
      RUNBOOK_OUTPUT: "/outer/output",
    }
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud() },
      (rb) => rb.until("cloud", "SignedOut"),
      { processEnvironment },
    )
    const [, config] = argsOf("cloud", "open")[0] ?? []
    const { environment } = config as ProviderConfig
    expect(
      Object.fromEntries(Array.from(environment, ([name, value]) => [name, Redacted.value(value)])),
    ).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/someone",
      CLOUD_TOKEN: "tok-AMBIENT",
      GITHUB_TOKEN: "ghp_AMBIENT",
    })
  })

  it("gives a run that names one sign-in block that block's variables, and none of the runbook's other sign-in blocks' from the person", async () => {
    const env = await withCloud(
      runbookOf(pinned, '<GitLogin id="git" />', DEPLOY),
      { cloud: ready },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.run("deploy")
          return rb.envOf("deploy")
        }),
      {
        processEnvironment: {
          PATH: "/usr/bin:/bin",
          CLOUD_TOKEN: "tok-AMBIENT",
          GITHUB_TOKEN: "ghp_AMBIENT",
          GITLAB_TOKEN: "glpat_AMBIENT",
        },
      },
    )
    expect(env).toEqual({ PATH: "/usr/bin:/bin", CLOUD_TOKEN: "tok-SECRET", CLOUD_ACCOUNT: "111" })
  })

  it("opens a provider again on CheckAgain with the PATH the entry point has then, so a tool installed since the app started is found", async () => {
    let searchPath = "/usr/bin"
    const liveEnvironment: LiveEnvironment = {
      now: Effect.sync(() => ({ PATH: searchPath })),
      freshPath: Effect.succeedNone,
    }
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          searchPath = "/usr/bin:/opt/homebrew/bin"
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "SignedOut")
        }),
      { processEnvironment: { PATH: "/usr/bin", HOME: "/home/someone" }, liveEnvironment },
    )
    expect(
      argsOf("cloud", "open").map(([, config]) =>
        Redacted.value((config as ProviderConfig).environment.get("PATH") ?? Redacted.make("")),
      ),
    ).toEqual(["/usr/bin", "/usr/bin:/opt/homebrew/bin"])
  })

  it("opens the block's provider with the CA bundle main hands on and the proxy the settings hold, never the custom CA setting's own file", async () => {
    const settings = testSettingsStore({
      caBundleFile: "/etc/corp/ca.cer",
      proxy: "http://proxy.corp:3128",
    })
    const systemTrust: SystemTrustShape = {
      reread: Effect.succeedNone,
      caBundleFile: Effect.succeed(Option.some("/data/plugins-ca-bundle-1.pem")),
    }
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud() },
      (rb) => rb.until("cloud", "SignedOut"),
      { settings, systemTrust },
    )
    expect(networkOf("cloud")).toEqual([
      { caBundleFile: "/data/plugins-ca-bundle-1.pem", proxy: "http://proxy.corp:3128" },
    ])
  })

  it("opens the block's provider with no CA bundle where the entry point hands none on, whatever the setting names", async () => {
    for (const systemTrust of [undefined, unchangedSystemTrust]) {
      await withCloud(
        '<CloudLogin id="cloud" />',
        { cloud: cloud() },
        (rb) => rb.until("cloud", "SignedOut"),
        {
          settings: testSettingsStore({ caBundleFile: "/etc/corp/ca.pem" }),
          ...(systemTrust === undefined ? {} : { systemTrust }),
        },
      )
      expect(networkOf("cloud")).toEqual([{ caBundleFile: null, proxy: null }])
    }
  })

  it("keeps an open provider's CA bundle and proxy when they change, until CheckAgain opens it with the new ones", async () => {
    let file: string | undefined
    const systemTrust: SystemTrustShape = {
      reread: Effect.succeedNone,
      caBundleFile: Effect.sync(() => Option.fromUndefinedOr(file)),
    }
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const settings = yield* SettingsStore
          file = "/data/plugins-ca-bundle-1.pem"
          yield* settings.change({ proxy: "http://proxy.corp:3128" })
          expect(callsOf("cloud")).toEqual(["open", "describe", "detect"])

          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "SignedOut")
          expect(callsOf("cloud")).toEqual([
            "open",
            "describe",
            "detect",
            "open",
            "describe",
            "detect",
          ])

          yield* settings.change({ proxy: null })
          yield* rb.act("cloud", { _tag: "CheckAgain" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "SignedOut")
        }),
      { systemTrust },
    )
    expect(networkOf("cloud")).toEqual([
      { caBundleFile: null, proxy: null },
      { caBundleFile: "/data/plugins-ca-bundle-1.pem", proxy: "http://proxy.corp:3128" },
      { caBundleFile: "/data/plugins-ca-bundle-1.pem", proxy: null },
    ])
  })

  it("reads the system's trust store again on CheckAgain, before the detection it starts, and not before the first", async () => {
    const seenAtRead: Array<ReadonlyArray<string>> = []
    const systemTrust: SystemTrustShape = {
      reread: Effect.sync(() => {
        seenAtRead.push(callsOf("cloud"))
        return Option.none()
      }),
      caBundleFile: Effect.succeedNone,
    }
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          expect(seenAtRead).toEqual([])
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "SignedOut")
        }),
      { systemTrust },
    )
    expect(seenAtRead).toEqual([["open", "describe", "detect"]])
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "open", "describe", "detect"])
  })

  it("describes the provider again on CheckAgain, so a choice it lists now shows, and a fresh provider answers the detection after", async () => {
    let profiles = ["dev"]
    const listing = (): ScriptedProvider => ({
      info: {
        ...CLOUD_INFO,
        methods: [
          {
            name: "profile",
            label: "Profile",
            fields: [
              {
                name: "profile",
                label: "Profile",
                required: true,
                secret: false,
                choices: profiles.map((value) => ({ value, label: value })),
              },
            ],
          },
        ],
      },
    })
    const listed = (state: CredentialState) =>
      state._tag === "SignedOut"
        ? state.methods.flatMap((method) =>
            method.fields.flatMap((field) =>
              !field.secret && field.choices !== undefined
                ? [field.choices.map((choice) => choice.value)]
                : [],
            ),
          )
        : []
    await withCloud('<CloudLogin id="cloud" />', { cloud: listing }, (rb) =>
      Effect.gen(function* () {
        expect(listed(yield* rb.until("cloud", "SignedOut"))).toEqual([["dev"]])
        profiles = ["dev", "prod"]
        expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "Detecting")
        expect(listed(yield* rb.until("cloud", "SignedOut"))).toEqual([["dev", "prod"]])
      }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "open", "describe", "detect"])
  })

  it("opens a provider again on each CheckAgain, with the CA bundle the trust store's read gave it", async () => {
    let file: string | undefined
    const systemTrust: SystemTrustShape = {
      reread: Effect.sync(() => {
        file = "/data/plugins-ca-bundle-1.pem"
        return Option.none()
      }),
      caBundleFile: Effect.sync(() => Option.fromUndefinedOr(file)),
    }
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          for (let press = 0; press < 2; press += 1) {
            expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
            yield* rb.until("cloud", "Detecting")
            yield* rb.until("cloud", "SignedOut")
          }
        }),
      { systemTrust, settings: testSettingsStore({ caBundleFile: "/etc/corp/ca.pem" }) },
    )
    expect(networkOf("cloud")).toEqual([
      { caBundleFile: null, proxy: null },
      { caBundleFile: "/data/plugins-ca-bundle-1.pem", proxy: null },
      { caBundleFile: "/data/plugins-ca-bundle-1.pem", proxy: null },
    ])
    expect(callsOf("cloud")).toEqual([
      "open",
      "describe",
      "detect",
      "open",
      "describe",
      "detect",
      "open",
      "describe",
      "detect",
    ])
  })

  it("keeps a Ready credential on the provider it opened, whatever the settings change to", async () => {
    await withCloud(runbookOf(pinned, DEPLOY), { cloud: ready }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        yield* (yield* SettingsStore).change({ proxy: "http://proxy.corp:3128" })
        expect(yield* rb.run("deploy")).toEqual(done)
        expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-SECRET" })
        expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
        expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
      }),
    )
    expect(argsOf("cloud", "open")).toHaveLength(1)
  })

  it("prompts with the detected account for a found and valid reply (default source)", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" />', DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "Found")).toEqual({
            _tag: "Found",
            identity: who("111"),
            source: "env",
          })
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Idle" })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
        }),
    )
    expect(argsOf("cloud", "detect")).toEqual([
      [[{ kind: "env", prefix: Option.none() }], { pins: {}, requirements: [] }],
    ])
    expect(callsOf("cloud")).not.toContain("env")
  })

  it("shows a found login's warnings, and keeps them once it is used", async () => {
    const warnings = [{ message: "Region eu-south-2 is not enabled." }]
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => found({ ...who("111"), warnings }) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "Found")).toMatchObject({ identity: { warnings } })
          yield* rb.act("cloud", { _tag: "Confirm" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ identity: { warnings } })
        }),
    )
  })

  it("tells an action on a sign-in with a configuration error that it is misconfigured", async () => {
    await withCloud('<CloudLogin id="cloud" detect="later" />', { cloud: cloud() }, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.status("cloud")).toEqual({ _tag: "Misconfigured" })
        for (const action of [
          { _tag: "SignIn", method: "sso", fields: {} },
          { _tag: "SignOut" },
          { _tag: "CheckAgain" },
        ] as const)
          expect(yield* rb.act("cloud", action)).toEqual({
            _tag: "NotAllowed",
            state: "Misconfigured",
          })
      }),
    )
    expect(callsOf("cloud")).toEqual([])
  })

  it("falls through to manual auth when nothing is found", async () => {
    await withCloud('<CloudLogin id="cloud" method="sso" />', { cloud: cloud() }, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "SignedOut")
        expect(state).toMatchObject({ _tag: "SignedOut", defaultMethod: "sso" })
        expect(state).not.toHaveProperty("lastError")
        expect(state._tag === "SignedOut" && state.methods.map((m) => m.name)).toEqual([
          "sso",
          "keys",
        ])
      }),
    )
  })

  it("says it found nothing once each source was looked in, and not for a block that looks nowhere", async () => {
    await withCloud('<CloudLogin id="cloud" />', { cloud: cloud() }, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({ nothingFound: true })
      }),
    )
    await withCloud('<CloudLogin id="cloud" detect={false} />', { cloud: cloud() }, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.until("cloud", "SignedOut")).not.toHaveProperty("nothingFound")
      }),
    )
  })

  it("detect={false} starts signed out and never probes for credentials", async () => {
    await withCloud('<CloudLogin id="cloud" detect={false} />', { cloud: cloud() }, (rb) =>
      rb.until("cloud", "SignedOut"),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe"])
  })

  it("ends detection without trying anything", async () => {
    await withCloud('<GitLogin id="git" />', { git: () => ({ info: GIT_INFO }) }, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.until("git", "SignedOut")).toMatchObject({ _tag: "SignedOut" })
        expect(yield* rb.status("git")).toEqual({ _tag: "Idle" })
      }),
    )
    expect(callsOf("git")).toEqual(["open", "describe"])
  })

  it("has no hint with detection off", async () => {
    await withCloud('<CloudLogin id="cloud" detect={false} />', { cloud: cloud() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({
          _tag: "NotAllowed",
          state: "SignedOut",
        })
      }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe"])
  })

  it("'Check again' re-runs detection", async () => {
    let looks = 0
    const detect = () =>
      Effect.suspend(() => (++looks === 1 ? found(who("111")) : found(who("222"))))
    await withCloud('<CloudLogin id="cloud" />', { cloud: cloud({ detect }) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Found")
        yield* rb.act("cloud", { _tag: "Decline" })
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "Detecting")
        expect(yield* rb.until("cloud", "Found")).toMatchObject({ identity: who("222") })
      }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "open", "describe", "detect"])
  })

  it("rejecting the prompt falls through to the manual tabs", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" />', DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          expect(yield* rb.act("cloud", { _tag: "Decline" })).toEqual({ _tag: "Accepted" })
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.methods.length).toBe(2)
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
        }),
    )
    expect(callsOf("cloud")).not.toContain("env")
  })

  it.each([
    ["SignedOut", { _tag: "CheckAgain" }, "Found"],
    ["SignedOut", { _tag: "SignIn", method: "sso", fields: {} }, "Ready"],
    ["Confirming", { _tag: "Cancel" }, "Found"],
  ] as const)(
    "goes on from %s after %o, though the request for it ends meanwhile",
    async (from, action, to) => {
      // Holds the second settings read, before the action's change; for `Confirming`, the end of the call it stops.
      const { gate, settings } = heldSettings(1)
      let looks = 0
      const hold = makeHold()
      const stopping = () =>
        Deferred.succeed(hold.reached, undefined).pipe(Effect.andThen(Deferred.await(hold.release)))
      await withCloud(
        '<CloudLogin id="cloud" />',
        {
          cloud: cloud({
            detect: () =>
              from === "SignedOut" && ++looks === 1
                ? Effect.succeed(Option.none())
                : found(who("111")),
            signIn: () => Stream.make(signedIn(who("111"))),
            ...(from === "Confirming" && { env: Effect.onInterrupt(Effect.never, stopping) }),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            if (from === "Confirming") {
              yield* rb.until("cloud", "Found")
              yield* rb.act("cloud", { _tag: "Confirm" })
            }
            yield* rb.until("cloud", from)
            if (from !== "Confirming") gate.hold = hold
            const now = { startImmediately: true }
            const acting = yield* Effect.forkChild(rb.act("cloud", action), now)
            yield* Deferred.await(hold.reached)
            const tag = Effect.map(rb.view("cloud"), (view) => asCredential(view).credential?._tag)
            expect(yield* tag).toBe(from)
            const gone = yield* Effect.forkChild(Fiber.interrupt(acting), now)
            yield* Deferred.succeed(hold.release, undefined)
            yield* Fiber.join(gone)
            yield* settle
            expect(yield* tag).toBe(to)
          }),
        { settings },
      )
    },
  )

  it("waits, as a task does, for the block whose outputs its props read, but not for what its title reads", async () => {
    await withCloud(
      runbookOf(
        KEYS,
        '<Script id="later" label="later" writesOutput={["name=later"]} declares={["name"]} />',
        '<Form id="config">\n```yaml\n- name: role\n  type: string\n  default: Admin\n```\n</Form>',
        '<CloudLogin id="cloud" title="For {{ .outputs.later.name }}" account="{{ .outputs.keys.accessKey }}" role="{{ .inputs.role }}" inputsId="config" />',
      ),
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.status("cloud")).toEqual(WAITING_FOR_KEYS)
          expect(callsOf("cloud")).toEqual([])
          expect(yield* rb.run("keys")).toEqual(done)
          yield* rb.until("cloud", "SignedOut")
          expect(yield* rb.status("later")).toEqual({ _tag: "Idle" })
        }),
    )
    expect(argsOf("cloud", "detect")[0]?.[1]).toMatchObject({
      pins: { account: "AKIAKEYS", role: "Admin" },
    })
  })

  it("waits for an output of a block its detection walks, when its props read it, before it starts", async () => {
    await withCloud(
      runbookOf(
        KEYS,
        '<CloudLogin id="cloud" keysFrom="keys" account="{{ .outputs.keys.accessKey }}" />',
      ),
      { cloud: cloud({ detect: () => found(who("AKIAKEYS")) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.status("cloud")).toEqual(WAITING_FOR_KEYS)
          expect(callsOf("cloud")).toEqual([])
          expect(yield* rb.run("keys")).toEqual(done)
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(argsOf("cloud", "detect")[0]?.[1]).toMatchObject({ pins: { account: "AKIAKEYS" } })
  })

  it("is neither held nor failed by what its title reads, and logs it filled", async () => {
    const config =
      '<Form id="config">\n```yaml\n- name: team\n  type: string\n  sensitive: true\n```\n</Form>'
    await withCloud(
      runbookOf(
        KEYS,
        config,
        '<CloudLogin id="cloud" account="111" title="For {{ .inputs.team }} with {{ .outputs.keys.accessKey }}, as {{ .inputs.gone }}" inputsId="config" />',
      ),
      { cloud: ready },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.set("config", { team: "team-FAKE-SECRET" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.run("keys")).toEqual(done)
        }),
    )
    const notes = log.flatMap(({ event }) =>
      event._tag === "ShownChanged" && event.shown.index === 2 ? [event.shown.title] : [],
    )
    expect(notes).toEqual([
      "For  with {{ .outputs.keys.accessKey }}, as {{ .inputs.gone }}",
      "For <redacted> with {{ .outputs.keys.accessKey }}, as {{ .inputs.gone }}",
      "For <redacted> with AKIAKEYS, as {{ .inputs.gone }}",
    ])
    expect(callsOf("cloud").filter((method) => method === "detect")).toEqual(["detect"])
  })

  it("fails with PropError while its props do not fill, and starts once they do", async () => {
    const config =
      '<Form id="config">\n```yaml\n- name: role\n  type: string\n  default: Admin\n```\n</Form>'
    await withCloud(
      runbookOf(
        config,
        `<CloudLogin id="cloud" account="111" role="{{ .inputs.role }}" region='{{ if eq .inputs.role "Ops" }}eu-west-1{{ end }}' inputsId="config" />`,
        '<CloudLogin id="other" account="{{ .inputs.acct }}" inputsId="config" />',
      ),
      { cloud: cloud({ detect: (_sources, { pins }) => found(who("111", pins["role"] ?? null)) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.status("cloud")).toMatchObject({
            _tag: "Failed",
            error: {
              _tag: "PropError",
              prop: "region",
              message: "is refused once filled: Expected a value with a length of at least 1",
            },
          })
          expect(yield* rb.status("other")).toMatchObject({
            _tag: "Failed",
            error: {
              _tag: "PropError",
              prop: "account",
              message: "reads {{ .inputs.acct }}, which has no value.",
            },
          })
          expect([callsOf("cloud"), callsOf("other")]).toEqual([[], []])
          const instruction = Effect.map(credentialOf(rb, "cloud"), (view) =>
            view.instruction?.map((step) => (step.kind === "text" ? step.markdown : step.kind)),
          )
          expect(yield* instruction).toEqual([
            'Signs in to {{ if eq .inputs.role "Ops" }}eu-west-1{{ end }}.',
          ])

          yield* rb.set("config", { role: "Ops" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.until("cloud", "Ready")
          expect(yield* instruction).toEqual(["Signs in to eu-west-1."])
          expect((yield* rb.status("other"))?._tag).toBe("Failed")
        }),
    )
    expect(argsOf("cloud", "open")[0]?.[1]).toMatchObject({
      settings: { defaultRegion: "eu-west-1" },
    })
    expect(argsOf("cloud", "detect")[0]?.[1]).toMatchObject({
      pins: { account: "111", role: "Ops" },
    })
    expect(callsOf("other")).toEqual([])
  })

  it("fails with PropError on a prop that still holds {{ }} once filled: an action left as written, a value that holds one", async () => {
    const config =
      '<Form id="config">\n```yaml\n- name: acct\n  type: string\n  default: "111"\n- name: key\n  type: string\n  sensitive: true\n  default: "k"\n```\n</Form>'
    await withCloud(
      runbookOf(
        config,
        '<CloudLogin id="secret" account="111" role="{{ .inputs.key }}" inputsId="config" />',
        '<CloudLogin id="cloud" account="{{ .inputs.acct }}" title="{{ upper .inputs.acct }}" inputsId="config" />',
        '<CloudLogin id="upper" account="111" role="{{ upper .inputs.acct }}" inputsId="config" />',
      ),
      { cloud: ready, upper: ready, secret: ready },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.status("upper")).toMatchObject({
            _tag: "Failed",
            error: { _tag: "PropError", prop: "role" },
          })
          yield* rb.until("cloud", "Ready")
          yield* rb.set("config", { acct: "{{x}}", key: "{{ tok-FAKESECRET }}" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.status("cloud")).toMatchObject({
            _tag: "Failed",
            error: { _tag: "PropError", prop: "account" },
          })
          const messages = [
            yield* rb.status("upper"),
            yield* rb.status("cloud"),
            yield* rb.status("secret"),
          ].map((status) =>
            status?._tag === "Failed" && status.error._tag === "PropError"
              ? status.error.message
              : undefined,
          )
          expect(messages).toEqual([
            "is refused once filled: it still holds {{ }} at character 1, which nothing fills in.",
            "is refused once filled: it still holds {{ }} at character 1, which nothing fills in.",
            "is refused once filled: it still holds {{ }}, which nothing fills in.",
          ])
          expect(yield* rb.status("secret")).toMatchObject({
            _tag: "Failed",
            error: { _tag: "PropError", prop: "role" },
          })
        }),
    )
    expect(JSON.stringify(log)).not.toContain("FAKESECRET")
    expect(argsOf("cloud", "detect").map(([, request]) => request)).toEqual([
      expect.objectContaining({ pins: expect.objectContaining({ account: "111" }) }),
    ])
    expect(callsOf("upper")).toEqual([])
  })

  it("starts over when a block whose output its props read runs again, waiting for it, and starts once it is done", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" account="{{ .outputs.keys.accessKey }}" />'),
      { cloud: cloud({ detect: () => found(who("AKIAKEYS")) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("keys")).toEqual(done)
          yield* rb.until("cloud", "Ready")
          yield* rb.start("keys")
          expect(yield* rb.wait("keys")).toEqual(done)
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Detecting", "Ready"])
    expect(statusesOf("cloud")).toContainEqual(WAITING_FOR_KEYS)
    expect(log.filter(({ event }) => event._tag === "CredentialStartedOver")).toHaveLength(1)
  })

  describe("with nothing else moving the session", () => {
    // Agent access on, so the first settings emission moves nothing: off, it denies approvals, a step of its own.
    const QUIET = { settings: testSettingsStore({ agentAccess: true }) }

    it("starts once the credential block whose output its props read is ready", async () => {
      await withCloud(
        runbookOf(
          '<CloudLogin id="first" account="111" role="Admin" />',
          '<CloudLogin id="second" account="{{ .outputs.first.account }}" role="Admin" />',
        ),
        {
          cloud: cloud({
            detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("first", "Ready")
            yield* rb.until("second", "Ready")
          }),
        QUIET,
      )
      expect(movesOf("second")).toEqual(["Detecting", "Ready"])
      expect(statusesOf("second").map((status) => status._tag)).toEqual([
        "Blocked",
        "Blocked",
        "Running",
        "Done",
      ])
    })

    it("starts once the form whose output its props read is submitted", async () => {
      const config = '<Form id="config">\n```yaml\n- name: account\n  type: string\n```\n</Form>'
      await withCloud(
        runbookOf(
          config,
          '<CloudLogin id="cloud" account="{{ .outputs.config.account }}" role="Admin" />',
        ),
        {
          cloud: cloud({
            detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.set("config", { account: "222" })
            expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
            yield* rb.until("cloud", "Ready")
          }),
        QUIET,
      )
      expect(argsOf("cloud", "detect")[0]?.[1]).toMatchObject({ pins: { account: "222" } })
      expect(statusesOf("cloud").map((status) => status._tag)).not.toContain("Failed")
    })

    it("reads the form whose output its props read as of its latest Submit: an edit does not start it over, a Submit does", async () => {
      const config = '<Form id="config">\n```yaml\n- name: account\n  type: string\n```\n</Form>'
      await withCloud(
        runbookOf(
          config,
          '<CloudLogin id="cloud" account="{{ .outputs.config.account }}" role="Admin" title="For {{ .outputs.config.account }}" />',
        ),
        {
          cloud: cloud({
            detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
            select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.set("config", { account: "222" })
            expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
            yield* rb.until("cloud", "Ready")
            yield* rb.set("config", { account: "333" })
            expect(yield* rb.status("cloud")).toEqual(done)
            expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
            yield* rb.until("cloud", "Detecting")
            yield* rb.until("cloud", "Ready")
          }),
        QUIET,
      )
      const accounts = argsOf("cloud", "detect").map(
        ([, args]) => (args as { readonly pins: Record<string, string> }).pins["account"],
      )
      expect([accounts[0], [...new Set(accounts.slice(1))]]).toEqual(["222", ["333"]])
      expect(log.filter(({ event }) => event._tag === "CredentialStartedOver")).toHaveLength(1)
      const notes = log.flatMap(({ event }) =>
        event._tag === "ShownChanged" && event.shown.index === 1 ? [event.shown.title] : [],
      )
      expect(notes).toEqual(["For {{ .outputs.config.account }}", "For 222", "For 333"])
    })

    it("starts, with no false failure, once the form after it whose output its props read is submitted", async () => {
      const config = '<Form id="config">\n```yaml\n- name: account\n  type: string\n```\n</Form>'
      await withCloud(
        runbookOf(
          '<CloudLogin id="cloud" account="{{ .outputs.config.account }}" role="Admin" />',
          config,
        ),
        {
          cloud: cloud({
            detect: (_sources, { pins }) => found(who(pins["account"] ?? "", "Admin")),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.set("config", { account: "222" })
            expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
            yield* rb.until("cloud", "Ready")
          }),
        QUIET,
      )
      expect(statusesOf("cloud").map((status) => status._tag)).toEqual([
        "Blocked",
        "Blocked",
        "Running",
        "Done",
      ])
    })
  })

  it("starts over in the step the credential block whose output its props read does, as that block no longer is done", async () => {
    const config =
      '<Form id="config">\n```yaml\n- name: role\n  type: string\n  default: Admin\n```\n</Form>'
    await withCloud(
      runbookOf(
        config,
        '<CloudLogin id="first" account="111" role="{{ .inputs.role }}" inputsId="config" />',
        '<CloudLogin id="second" account="{{ .outputs.first.account }}" role="Admin" />',
      ),
      {
        cloud: cloud({
          detect: (_sources, { pins }) => found(who("111", pins["role"] ?? null)),
          select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("second", "Ready")
          yield* rb.set("config", { role: "Ops" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.until("second", "Detecting")
          yield* rb.until("second", "Ready")
        }),
    )
    const over = log.flatMap(({ sequence, event }) =>
      event._tag === "CredentialStartedOver" ? [[sequence, event.block] as const] : [],
    )
    expect(over.map(([, block]) => block)).toEqual([blockId("first"), blockId("second")])
    expect((over[1]?.[0] ?? 0) - (over[0]?.[0] ?? 0)).toBe(1)
  })

  it("starts over when the request its props make changes, trying its login again, and not when only its title's text does", async () => {
    const config =
      '<Form id="config">\n```yaml\n- name: role\n  type: string\n  default: Admin\n- name: name\n  type: string\n  default: x\n```\n</Form>'
    await withCloud(
      runbookOf(
        config,
        '<CloudLogin id="cloud" title="As {{ .inputs.name }}" account="111" role="{{ .inputs.role }}" inputsId="config" />',
      ),
      {
        cloud: (provided) => followingItsRolePin(provided, who("111").principal),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.set("config", { role: "Ops", name: "y" })
          expect(yield* rb.status("cloud")).toEqual(done)
          yield* rb.set("config", { role: "Admin" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.status("cloud")).toEqual(done)
          yield* rb.set("config", { role: "Ops" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Detecting", "Ready"])
    expect(askedOf("cloud")).toEqual(["env", "cloud", "env"])
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "Admin" }]])
    expect(argsOf("cloud", "detect").map(([, constraints]) => constraints)).toMatchObject([
      { pins: { role: "Admin" } },
      { pins: { role: "Ops" } },
      { pins: { role: "Ops" } },
    ])
    expect(callsOf("cloud").filter((call) => call === "open")).toHaveLength(2)
    const over = log.find(({ event }) => event._tag === "CredentialStartedOver")
    expect(
      log
        .filter(({ sequence, event }) => sequence >= (over?.sequence ?? -1) && "block" in event)
        .flatMap(({ event }) =>
          "block" in event && event.block === blockId("cloud") ? [event] : [],
        )
        .slice(0, 4)
        .map((event) => (event._tag === "BlockStatusChanged" ? event.status._tag : event._tag)),
    ).toEqual(["CredentialStartedOver", "OutputsWithdrawn", "Idle", "CredentialChanged"])
  })

  const SIGNS_IN_WITH_FORM = runbookOf(
    '<Form id="config">\n```yaml\n- name: role\n  type: string\n  required: true\n  default: Admin\n- name: region\n  type: string\n  default: eu-west-1\n```\n</Form>',
    '<CloudLogin id="cloud" title="As {{ .inputs.role }}" account="111" role="{{ .inputs.role }}" region="{{ .inputs.region }}" inputsId="config" />',
  )

  it("reads a form as of its latest Submit: an edit not submitted starts nothing over and makes no new request, and its Submit starts it over once", async () => {
    await withCloud(
      SIGNS_IN_WITH_FORM,
      {
        cloud: followingItsRolePin,
      },
      (rb) =>
        Effect.gen(function* () {
          const instruction = Effect.map(credentialOf(rb, "cloud"), (view) =>
            view.instruction?.map((step) => (step.kind === "text" ? step.markdown : step.kind)),
          )
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          const called = callsOf("cloud").length
          for (const role of ["", "O", "Op", "Ops"]) yield* rb.set("config", { role })
          yield* rb.set("config", { region: "us-east-1" })
          expect(yield* rb.status("cloud")).toEqual(done)
          expect(yield* instruction).toEqual(["Signs in to eu-west-1."])
          expect(callsOf("cloud")).toHaveLength(called)
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "Ready")
          expect(yield* instruction).toEqual(["Signs in to us-east-1."])
        }),
    )
    const marks = log.flatMap(({ event }) =>
      event._tag === "CredentialStartedOver"
        ? ["started over"]
        : event._tag === "ShownChanged"
          ? [event.shown.title]
          : [],
    )
    expect(marks).toEqual(["As Admin", "As ", "As O", "As Op", "As Ops", "started over"])
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Detecting", "Ready"])
    expect(callsOf("cloud").filter((call) => call === "open")).toHaveLength(2)
    expect(argsOf("cloud", "detect").map(([, constraints]) => constraints)).toMatchObject([
      { pins: { role: "Admin" } },
      { pins: { role: "Ops" } },
      { pins: { role: "Ops" } },
    ])
  })

  it("compares a sensitive value in a credential's prop as the page shows it, <redacted>, never as it is", async () => {
    const region = JSON.stringify(
      '{{ if eq .inputs.token "tok-FAKE-1" }}leak{{ else if eq .inputs.token "<redacted>" }}masked{{ else }}other{{ end }}',
    )
    await withCloud(
      runbookOf(
        '<Form id="config">\n```yaml\n- name: token\n  type: string\n  sensitive: true\n  default: tok-FAKE-1\n```\n</Form>',
        `<CloudLogin id="cloud" account="111" region={${region}} inputsId="config" />`,
      ),
      { cloud: followingItsRolePin },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const view = yield* credentialOf(rb, "cloud")
          expect(
            view.instruction?.map((step) => (step.kind === "text" ? step.markdown : step.kind)),
          ).toEqual(["Signs in to masked."])
        }),
    )
  })

  it("reads a form a person reset as of its latest Submit: an edit not submitted before the reset starts nothing over", async () => {
    await withCloud(
      SIGNS_IN_WITH_FORM,
      {
        cloud: cloud({
          detect: (_sources, { pins }) => found(who("111", pins["role"] ?? null)),
          select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          const called = callsOf("cloud").length
          yield* rb.set("config", { role: "Ops" })
          yield* rb.reset("config")
          expect(yield* rb.status("cloud")).toEqual(done)
          expect(callsOf("cloud")).toHaveLength(called)
        }),
    )
    expect(log.filter(({ event }) => event._tag === "CredentialStartedOver")).toEqual([])
    expect(argsOf("cloud", "detect").map(([, constraints]) => constraints)).toMatchObject([
      { pins: { role: "Admin" } },
    ])
  })

  it("starts over, failing with PropError, when a Submit leaves its started props refused, and starts again once a Submit fills them", async () => {
    await withCloud(
      SIGNS_IN_WITH_FORM,
      {
        cloud: cloud({
          detect: (_sources, { pins }) => found(who("111", pins["role"] ?? null)),
          select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.outputs).toHaveProperty("cloud")
          yield* rb.set("config", { region: "" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          expect(yield* rb.status("cloud")).toMatchObject({
            _tag: "Failed",
            error: {
              _tag: "PropError",
              prop: "region",
              message: "is refused once filled: Expected a value with a length of at least 1",
            },
          })
          expect(yield* rb.outputs).not.toHaveProperty("cloud")
          yield* rb.set("config", { region: "us-east-1" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.until("cloud", "Ready")
        }),
    )
    const moves = log.flatMap(({ event }) =>
      "block" in event && event.block === blockId("cloud")
        ? [event._tag === "BlockStatusChanged" ? event.status._tag : event._tag]
        : [],
    )
    expect(moves.slice(moves.indexOf("CredentialStartedOver"))).toEqual([
      "CredentialStartedOver",
      "OutputsWithdrawn",
      "Failed",
      "Idle",
      "CredentialChanged",
      "Running",
      "CredentialChanged",
      "OutputsPublished",
      "Done",
    ])
    expect(moves.filter((move) => move === "CredentialStartedOver")).toHaveLength(1)
    expect(argsOf("cloud", "open").map(([, config]) => config)).toMatchObject([
      { settings: { defaultRegion: "eu-west-1" } },
      { settings: { defaultRegion: "us-east-1" } },
    ])
  })

  it("reads a form live under the test runner's form values, which give a form's readers each change with no Submit", async () => {
    await withCloud(
      SIGNS_IN_WITH_FORM,
      {
        cloud: cloud({
          detect: (_sources, { pins }) => found(who("111", pins["role"] ?? null)),
          select: (targets) => Effect.succeed(who(targets["account"] ?? "", targets["role"])),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.set("config", { region: "us-east-1" })
          const view = asCredential(yield* rb.view("cloud"))
          expect(
            view.instruction?.map((step) => (step.kind === "text" ? step.markdown : "")),
          ).toEqual(["Signs in to us-east-1."])
        }),
      { formValues: "live" },
    )
  })

  it("pauses on a block source that has not executed, then resumes when it has", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" keysFrom="keys" />'),
      { cloud: walking(() => "none") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          expect(askedOf("cloud")).toEqual(["env"])
          expect(yield* rb.run("keys")).toEqual(done)
          yield* rb.until("cloud", "Found")
        }),
    )
    const [sources] = argsOf("cloud", "detect")[1] ?? []
    expect(sources).toEqual([
      {
        kind: "values",
        from: "keys",
        values: {
          accessKey: { value: expect.anything(), secret: false },
          secretKey: { value: expect.anything(), secret: true },
        },
      },
    ])
    const source = (sources as ReadonlyArray<ResolvedSource>)[0]
    const values = source?.kind === "values" ? Object.values(source.values) : []
    expect(values.every(({ value }) => Redacted.isRedacted(value))).toBe(true)
    expect(values.map(({ value }) => Redacted.value(value))).toEqual(["AKIAKEYS", "keys-SECRET"])
  })

  it("pauses on a block a prop names inside its value until it has run, then detects from its outputs", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={[{ block: "keys" }]} />'),
      { cloud: cloud({ detect: () => found(who("111"), "keys") }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          expect(calls).toEqual([])
          expect(yield* rb.run("keys")).toEqual(done)
          yield* rb.until("cloud", "Found")
        }),
    )
    const [sources] = argsOf("cloud", "detect")[0] ?? []
    expect(sources).toEqual([
      {
        kind: "values",
        from: "keys",
        values: {
          accessKey: { value: expect.anything(), secret: false },
          secretKey: { value: expect.anything(), secret: true },
        },
      },
    ])
  })

  it("names the block a login was found through", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" keysFrom="keys" />'),
      {
        cloud: cloud({
          detect: (sources) =>
            Effect.suspend(() => {
              const read = sources.find((source) => source.kind === "values")
              return read?.kind === "values"
                ? found(who("111"), read.from)
                : Effect.succeed(Option.none())
            }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          expect(yield* rb.until("cloud", "Found")).toMatchObject({ source: "keys" })
        }),
    )
  })

  it("masks a sensitive output of the block its keys come from in what its provider says of the login, in its view and its events", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" keysFrom="keys" />'),
      { cloud: namingItsKey() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: { principal: "user:<redacted>" },
          })
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Ready")
          const shown = JSON.stringify(yield* rb.view("cloud"))
          expect([shown.includes("keys-SECRET"), shown.includes("user:<redacted>")]).toEqual([
            false,
            true,
          ])
        }),
    )
    const events = JSON.stringify(log)
    expect([events.includes("keys-SECRET"), events.includes("user:<redacted>")]).toEqual([
      false,
      true,
    ])
  })
})

describe("a login made from a sensitive output of another block", () => {
  const FROM_KEYS = '<CloudLogin id="cloud" keysFrom="keys" />'
  const KEYS_HANG_AGAIN =
    '<Script id="keys" label="keys" writesOutput={["accessKey=AKIAKEYS", "secretKey=keys-SECRET"]} declares={["accessKey", "secretKey"]} ends={[0, "never"]} />'
  const AGENTS = { settings: testSettingsStore({ agentAccess: true }) }

  const ROTATING_KEYS = '<Keys id="keys" />'
  const rotatingKeys = () => {
    let runs = 0
    return {
      Keys: defineTask({
        ...TOY_REGISTRY.Run,
        name: "Keys",
        outputs: () => ({ secretKey: { sensitive: true } }),
        run: () =>
          Stream.suspend(() =>
            Stream.make({
              _tag: "Output",
              key: "secretKey",
              value: runs++ === 0 ? "keys-SECRET" : "other-SECRET",
            } as const),
          ),
      }),
    }
  }

  const signedInFromKeys = (rb: EnvSession, tag: "Found" | "Ready") =>
    Effect.gen(function* () {
      yield* rb.until("cloud", "Found")
      if (tag === "Found") return
      yield* rb.act("cloud", { _tag: "Confirm" })
      yield* rb.until("cloud", "Ready")
    })

  const expectMasked = (rb: EnvSession) =>
    Effect.gen(function* () {
      const person = JSON.stringify(yield* rb.view("cloud"))
      const agent = JSON.stringify(
        yield* Effect.provideService(rb.view("cloud"), Caller, { origin: "agent" }),
      )
      for (const shown of [person, agent])
        expect([shown.includes("SECRET"), shown.includes("user:<redacted>")]).toEqual([false, true])
    })

  const expectNoKeyInEvents = () => {
    for (const key of ["keys-SECRET", "other-SECRET"])
      expect(JSON.stringify(log)).not.toContain(key)
  }

  it.each(["Found", "Ready"] as const)(
    "stays masked, to a person and an agent, while %s after the source block is reset",
    async (tag) => {
      await withCloud(
        runbookOf(KEYS, FROM_KEYS),
        { cloud: namingItsKey() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* signedInFromKeys(rb, tag)
            yield* rb.reset("keys")
            yield* expectMasked(rb)
          }),
        AGENTS,
      )
      expectNoKeyInEvents()
    },
  )

  it.each(["Found", "Ready"] as const)(
    "stays masked, to a person and an agent, while %s as the source block runs again",
    async (tag) => {
      await withCloud(
        runbookOf(KEYS_HANG_AGAIN, FROM_KEYS),
        { cloud: namingItsKey() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* signedInFromKeys(rb, tag)
            yield* rb.start("keys")
            expect(yield* rb.status("keys")).toEqual({ _tag: "Running" })
            yield* expectMasked(rb)
          }),
        AGENTS,
      )
      expectNoKeyInEvents()
    },
  )

  it.each(["Found", "Ready"] as const)(
    "stays masked, to a person and an agent, while %s after the source block gives another key",
    async (tag) => {
      await withCloud(
        runbookOf(ROTATING_KEYS, FROM_KEYS),
        { cloud: namingItsKey() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* signedInFromKeys(rb, tag)
            yield* rb.run("keys")
            expect(yield* rb.status("keys")).toEqual(done)
            yield* expectMasked(rb)
          }),
        { ...AGENTS, blocks: rotatingKeys() },
      )
      expectNoKeyInEvents()
    },
  )

  it("masks the new key of a login detected again after the source block gave another, once that block is reset", async () => {
    await withCloud(
      runbookOf(ROTATING_KEYS, FROM_KEYS),
      { cloud: namingItsKey() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* signedInFromKeys(rb, "Found")
          yield* rb.run("keys")
          yield* rb.act("cloud", { _tag: "Decline" })
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "CheckAgain" })
          yield* rb.until("cloud", "Found")
          yield* rb.reset("keys")
          yield* expectMasked(rb)
        }),
      { ...AGENTS, blocks: rotatingKeys() },
    )
    expect(namedKeys()).toEqual(["keys-SECRET", "other-SECRET"])
    expectNoKeyInEvents()
  })

  it("stays masked, to a person and an agent, in an expired login that still names it", async () => {
    let envs = 0
    const expiring = cloud({
      detect: (sources) =>
        sources.some((source) => source.kind === "values" && source.from === "keys")
          ? found({ ...who("111"), principal: "user:keys-SECRET" }, "keys")
          : Effect.succeed(Option.none()),
      env: Effect.suspend(() =>
        ++envs === 1
          ? Effect.succeed(cloudEnv("tok-SECRET"))
          : Effect.fail(credentialError("expired", "The session ended.")),
      ),
    })
    await withCloud(
      runbookOf(KEYS, FROM_KEYS, DEPLOY),
      { cloud: expiring },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* signedInFromKeys(rb, "Ready")
          yield* rb.reset("keys")
          yield* rb.run("deploy")
          yield* rb.until("cloud", "Expired")
          yield* expectMasked(rb)
        }),
      AGENTS,
    )
    expectNoKeyInEvents()
  })

  const plainFromKeys = (script: Partial<ScriptedProvider>) =>
    cloud({
      detect: (sources) =>
        sources.some((source) => source.kind === "values" && source.from === "keys")
          ? found(who("111"), "keys")
          : Effect.succeed(Option.none()),
      ...script,
    })

  it("hides an output of the login that holds the key once the source block is reset", async () => {
    const [account] = cloudEnv("tok-SECRET").values.filter(({ name }) => name === "account")
    const naming = plainFromKeys({
      env: Effect.succeed({
        ...cloudEnv("tok-SECRET"),
        values: [{ ...account!, value: Redacted.make("acct keys-SECRET") }],
      }),
    })
    await withCloud(runbookOf(KEYS, FROM_KEYS), { cloud: naming }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("keys")
        yield* signedInFromKeys(rb, "Ready")
        yield* rb.reset("keys")
        expect((yield* rb.outputs)["cloud"]).toEqual({ account: { _tag: "Hidden" } })
      }),
    )
    expectNoKeyInEvents()
  })

  it("stays masked in the provider's words after the login's target is changed", async () => {
    let lists = 0
    const changing = plainFromKeys({
      targets: () =>
        ++lists === 1
          ? Effect.succeed([{ id: "ReadOnly", name: "ReadOnly" }])
          : Effect.fail(credentialError("accessDenied", "No list for user keys-SECRET.")),
      select: (targets) => Effect.succeed(who("111", targets["role"])),
    })
    const changeRole = { _tag: "ChangeTarget", level: "role" } as const
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" keysFrom="keys" account="111" />'),
      { cloud: changing },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.until("cloud", "Ready")
          yield* rb.reset("keys")
          yield* rb.act("cloud", changeRole)
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.act("cloud", changeRole)).toEqual({
            _tag: "ListingFailed",
            level: "role",
            message: "No list for user <redacted>.",
          })
        }),
    )
  })

  it("masks the key of each source block it was given, once they are reset", async () => {
    await withCloud(
      runbookOf(
        KEYS,
        '<Script id="later" label="later" writesOutput={["secretKey=later-SECRET"]} declares={["secretKey"]} />',
        '<CloudLogin id="cloud" sources={[{ block: "keys" }, { block: "later" }]} />',
      ),
      {
        cloud: cloud({
          detect: (sources) =>
            sources.some((source) => source.kind === "values" && source.from === "later")
              ? found({ ...who("111"), principal: "keys-SECRET, later-SECRET" }, "later")
              : Effect.succeed(Option.none()),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.run("later")
          yield* rb.until("cloud", "Found")
          yield* rb.reset("keys")
          yield* rb.reset("later")
          expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
            identity: { principal: "<redacted>, <redacted>" },
          })
        }),
    )
    expectNoKeyInEvents()
  })

  it.each([
    ["SignOut", "Ready"],
    ["Decline", "Found"],
    ["SignOut", "Expired"],
  ] as const)(
    "is kept no longer once %s from %s ends the login: a later answer that reads as the key shows as it is",
    async (ending, tag) => {
      const provider = namingItsKey()
      let lapsed = false
      const lapsing = (config: ProviderConfig): ScriptedProvider => ({
        ...provider(config),
        env: Effect.suspend(() =>
          lapsed
            ? Effect.fail(credentialError("expired", "The session ended."))
            : Effect.succeed(cloudEnv("tok-SECRET")),
        ),
      })
      await withCloud(
        runbookOf(ROTATING_KEYS, FROM_KEYS, DEPLOY),
        { cloud: lapsing },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* signedInFromKeys(rb, tag === "Found" ? "Found" : "Ready")
            yield* rb.reset("keys")
            if (tag === "Expired") {
              lapsed = true
              yield* rb.run("deploy")
              yield* rb.until("cloud", "Expired")
              lapsed = false
            }
            yield* rb.act("cloud", { _tag: ending })
            yield* rb.until("cloud", "SignedOut")
            yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
            expect(yield* rb.until("cloud", "Ready")).toMatchObject({
              identity: { principal: "user:<redacted>" },
            })
            yield* rb.act("cloud", { _tag: "SignOut" })
            yield* rb.until("cloud", "SignedOut")
            yield* rb.run("keys")
            yield* rb.act("cloud", { _tag: "CheckAgain" })
            yield* rb.until("cloud", "Found")
            yield* rb.act("cloud", { _tag: "Decline" })
            yield* rb.until("cloud", "SignedOut")
            yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
            expect(yield* rb.until("cloud", "Ready")).toMatchObject({
              identity: { principal: "user:keys-SECRET" },
            })
          }),
        { blocks: rotatingKeys() },
      )
    },
  )

  const inLapsedLogin = <A>(
    state: "Expired" | "RequirementNotMet",
    script: Partial<ScriptedProvider>,
    use: UseEnvSession<A>,
    source: { readonly runbook: string; readonly blocks?: Registry } = { runbook: KEYS },
  ) => {
    let lapsed = state === "RequirementNotMet"
    const provider = plainFromKeys({
      env: Effect.suspend(() =>
        lapsed
          ? Effect.fail(
              credentialError(
                state === "Expired" ? "expired" : "requirementNotMet",
                "The login cannot be used.",
              ),
            )
          : Effect.succeed(cloudEnv("tok-SECRET")),
      ),
      ...script,
    })
    return withCloud(
      runbookOf(source.runbook, '<CloudLogin id="cloud" keysFrom="keys" account="111" />', DEPLOY),
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          if (state === "Expired") {
            yield* rb.until("cloud", "Ready")
            lapsed = true
            yield* rb.run("deploy")
          }
          yield* rb.until("cloud", state)
          yield* rb.reset("keys")
          lapsed = false
          return yield* use(rb)
        }),
      { ...AGENTS, ...(source.blocks === undefined ? {} : { blocks: source.blocks }) },
    )
  }

  const FORGET_FAILS = Effect.fail(
    credentialError("providerFailed", "Could not forget keys-SECRET."),
  )
  const signOut = { _tag: "SignOut" } as const
  const signInAgain = { _tag: "SignIn", method: "sso", fields: {} } as const

  it.each([
    ["SignOut", "Expired", signOut],
    ["SignOut", "RequirementNotMet", signOut],
    ["SignIn", "Expired", signInAgain],
    ["SignIn", "RequirementNotMet", signInAgain],
  ] as const)(
    "stays masked, to a person and an agent, when %s from %s fails naming the key",
    async (_name, state, action) => {
      const failing = {
        signOut: FORGET_FAILS,
        signIn: () => Stream.fail(credentialError("accessDenied", "Could not forget keys-SECRET.")),
      }
      await inLapsedLogin(state, failing, (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.act("cloud", action)).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "SignedOut")
          const person = JSON.stringify(yield* rb.view("cloud"))
          const agent = JSON.stringify(
            yield* Effect.provideService(rb.view("cloud"), Caller, { origin: "agent" }),
          )
          for (const shown of [person, agent])
            expect([
              shown.includes("keys-SECRET"),
              shown.includes("Could not forget <redacted>."),
            ]).toEqual([false, true])
        }),
      )
      expectNoKeyInEvents()
    },
  )

  it.each([
    ["", who("111")],
    [
      ", its target chosen after",
      { ...who("111"), targets: { account: { id: "111", name: "acct-111" } } },
    ],
  ])(
    "is kept no longer once a new sign-in from Expired replaces the login%s",
    async (_name, identity) => {
      const signingInAgain = {
        signOut: FORGET_FAILS,
        signIn: () => Stream.make(signedIn(identity)),
        targets: () => Effect.succeed([{ id: "ReadOnly", name: "ReadOnly" }]),
        select: () => Effect.succeed(who("111", "ReadOnly")),
      }
      await inLapsedLogin(
        "Expired",
        signingInAgain,
        (rb) =>
          Effect.gen(function* () {
            yield* rb.act("cloud", signInAgain)
            if (!("role" in identity.targets)) {
              yield* rb.until("cloud", "ChoosingTarget")
              yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
            }
            yield* rb.until("cloud", "Ready")
            yield* rb.act("cloud", signOut)
            expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
              lastError: { message: "Could not forget <redacted>." },
            })
            yield* rb.run("keys")
            yield* rb.act("cloud", { _tag: "CheckAgain" })
            yield* rb.until("cloud", "Ready")
            yield* rb.act("cloud", signOut)
            expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
              lastError: { message: "Could not forget keys-SECRET." },
            })
          }),
        { runbook: ROTATING_KEYS, blocks: rotatingKeys() },
      )
    },
  )

  const gitFromKeys = defineCredential({
    ...TOY_REGISTRY.GitLogin,
    request: (props) => ({
      ...TOY_REGISTRY.GitLogin.request(props),
      detect: [{ kind: "outputs" as const, from: blockId("keys") }],
    }),
  })
  const atHost = (principal: string, host: string): Identity => ({
    principal,
    kind: "user",
    method: "token",
    targets: { host: { id: host, name: host } },
  })
  const gitNamingItsKey =
    (signIn: NonNullable<ScriptedProvider["signIn"]>) => (): ScriptedProvider => ({
      info: {
        methods: [{ name: "token", label: "Token", fields: [] }],
        levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }],
        sources: [],
        requirements: [],
        names: ["GITHUB_TOKEN"],
      },
      targets: () =>
        Effect.succeed([
          { id: "github.com", name: "GitHub" },
          { id: "gitlab.com", name: "GitLab" },
        ]),
      detect: () => found(atHost("user:keys-SECRET", "github.com"), "keys"),
      signIn,
      env: Effect.succeed(cloudEnv("tok-SECRET")),
    })

  const readyFromKeys = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.run("keys")
      yield* rb.until("git", "Found")
      yield* rb.act("git", { _tag: "Confirm" })
      expect(yield* rb.until("git", "Ready")).toMatchObject({
        identity: { principal: "user:<redacted>" },
      })
      yield* rb.reset("keys")
    })

  const switchTo = (rb: EnvSession, host: string) =>
    Effect.gen(function* () {
      yield* rb.act("git", { _tag: "Switch", level: "host" })
      yield* rb.until("git", "Switching")
      yield* rb.act("git", { _tag: "SignIn", method: "token", fields: {}, targets: { host } })
    })

  const withGit = <A>(provider: () => ScriptedProvider, use: UseEnvSession<A>) =>
    withCloud(runbookOf(KEYS, '<GitLogin id="git" form />'), { git: provider }, use, {
      blocks: { GitLogin: gitFromKeys },
    })

  it("is kept no longer once a switch signs in another login", async () => {
    let signIns = 0
    const provider = gitNamingItsKey((_method, _fields, { pins }) =>
      Stream.make(
        signedIn(atHost(signIns++ === 0 ? "octocat" : "user:keys-SECRET", pins["host"] ?? "")),
      ),
    )
    await withGit(provider, (rb) =>
      Effect.gen(function* () {
        yield* readyFromKeys(rb)
        yield* switchTo(rb, "gitlab.com")
        yield* rb.until("git", "Ready")
        yield* switchTo(rb, "github.com")
        expect(yield* rb.until("git", "Ready")).toMatchObject({
          identity: { principal: "user:keys-SECRET" },
        })
      }),
    )
  })

  it.each([
    ["cancelled before it signs in", false],
    ["cancelled after its sign-in failed, naming the key", true],
  ])("stays masked through a switch %s", async (_name, fails) => {
    const provider = gitNamingItsKey(() =>
      Stream.fail(credentialError("accessDenied", "No access for user keys-SECRET.")),
    )
    await withGit(provider, (rb) =>
      Effect.gen(function* () {
        const masked = Effect.map(rb.view("git"), (view) => {
          const shown = JSON.stringify(view)
          expect([shown.includes("keys-SECRET"), shown.includes("user:<redacted>")]).toEqual([
            false,
            true,
          ])
        })
        yield* readyFromKeys(rb)
        if (fails) {
          yield* switchTo(rb, "gitlab.com")
          yield* rb.until("git", "SigningIn")
          expect(yield* rb.until("git", "Switching")).toMatchObject({
            lastError: { message: "No access for user <redacted>." },
          })
        } else {
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          yield* rb.until("git", "Switching")
        }
        yield* masked
        yield* rb.act("git", { _tag: "Cancel" })
        yield* rb.until("git", "Ready")
        yield* masked
      }),
    )
    expectNoKeyInEvents()
  })

  const FAILS_NAMING_THE_KEY: NonNullable<ScriptedProvider["signIn"]> = () =>
    Stream.fail(credentialError("accessDenied", "No access for user keys-SECRET."))
  const MASKED_FAILURE = { lastError: { message: "No access for user <redacted>." } }

  it("stays masked in the error of a switch's failed sign-in when the login itself doesn't name it", async () => {
    const provider = () => ({
      ...gitNamingItsKey(FAILS_NAMING_THE_KEY)(),
      detect: () => found(atHost("octocat", "github.com"), "keys"),
    })
    await withGit(provider, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("keys")
        yield* rb.until("git", "Found")
        yield* rb.act("git", { _tag: "Confirm" })
        yield* rb.until("git", "Ready")
        yield* rb.reset("keys")
        yield* switchTo(rb, "gitlab.com")
        yield* rb.until("git", "SigningIn")
        expect(yield* rb.until("git", "Switching")).toMatchObject(MASKED_FAILURE)
      }),
    )
    expectNoKeyInEvents()
  })

  it("stays masked in the error of a sign-in from Expired that asks for its host first", async () => {
    let lapsed = false
    const provider = () => ({
      ...gitNamingItsKey(FAILS_NAMING_THE_KEY)(),
      detect: () => found(atHost("octocat", "github.com"), "keys"),
      env: Effect.suspend(() =>
        lapsed
          ? Effect.fail(credentialError("expired", "The session ended."))
          : Effect.succeed(cloudEnv("tok-SECRET")),
      ),
    })
    await withCloud(
      runbookOf(
        KEYS,
        '<GitLogin id="git" />',
        '<Run id="deploy" command="deploy" envFrom={["git"]} />',
      ),
      { git: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.until("git", "Found")
          yield* rb.act("git", { _tag: "Confirm" })
          yield* rb.until("git", "Ready")
          yield* rb.reset("keys")
          lapsed = true
          yield* rb.run("deploy")
          yield* rb.until("git", "Expired")
          yield* rb.act("git", { _tag: "SignIn", method: "token", fields: {} })
          yield* rb.until("git", "ChoosingTarget")
          yield* rb.act("git", { _tag: "ChooseTarget", level: "host", id: "gitlab.com" })
          expect(yield* rb.until("git", "SignedOut")).toMatchObject(MASKED_FAILURE)
        }),
      { blocks: { GitLogin: gitFromKeys } },
    )
    expectNoKeyInEvents()
  })

  it("shows no part of the key in the error of a run whose env read SignOut ended", async () => {
    const answer = Deferred.makeUnsafe<CredentialEnv, CredentialError>()
    const asked = Deferred.makeUnsafe<void>()
    let envs = 0
    const late = cloud({
      detect: (sources) =>
        sources.some((source) => source.kind === "values" && source.from === "keys")
          ? found(who("111"), "keys")
          : Effect.succeed(Option.none()),
      env: Effect.suspend(() =>
        ++envs === 1
          ? Effect.succeed(cloudEnv("tok-SECRET"))
          : Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer)),
      ),
    })
    await withCloud(runbookOf(KEYS, FROM_KEYS, DEPLOY), { cloud: late }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("keys")
        yield* signedInFromKeys(rb, "Ready")
        yield* rb.reset("keys")
        yield* rb.start("deploy")
        yield* Deferred.await(asked)
        expect(yield* rb.act("cloud", { _tag: "SignOut" })).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "SignedOut")
        yield* Deferred.fail(
          answer,
          credentialError("providerFailed", "No session for user keys-SECRET."),
        )
        const failed = JSON.stringify(yield* rb.wait("deploy"))
        expect(failed).toContain("cloud is no longer signed in.")
        expect(failed).not.toContain("keys-SECRET")
        expect(failed).not.toContain("No session")
      }),
    )
    expectNoKeyInEvents()
  })

  it("stays masked in the error of a run whose provider refuses while the block is signed in", async () => {
    let envs = 0
    const refusing = cloud({
      detect: (sources) =>
        sources.some((source) => source.kind === "values" && source.from === "keys")
          ? found(who("111"), "keys")
          : Effect.succeed(Option.none()),
      env: Effect.suspend(() =>
        ++envs === 1
          ? Effect.succeed(cloudEnv("tok-SECRET"))
          : Effect.fail(credentialError("providerFailed", "No session for user keys-SECRET.")),
      ),
    })
    await withCloud(runbookOf(KEYS, FROM_KEYS, DEPLOY), { cloud: refusing }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("keys")
        yield* signedInFromKeys(rb, "Ready")
        yield* rb.reset("keys")
        const failed = JSON.stringify(yield* rb.run("deploy"))
        expect([failed.includes("keys-SECRET"), failed.includes("user <redacted>")]).toEqual([
          false,
          true,
        ])
        expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
      }),
    )
    expectNoKeyInEvents()
  })

  const givenTheKey = (sources: ReadonlyArray<ResolvedSource>) =>
    sources.some(
      (source) =>
        source.kind === "values" &&
        Object.hasOwn(source.values, "secretKey") &&
        Redacted.value(source.values["secretKey"]!.value) === "keys-SECRET",
    )
  const COULD_NOT_FORGET = credentialError("accessDenied", "Could not forget keys-SECRET.")
  const refusingSignIn = () => Stream.fail(COULD_NOT_FORGET)

  interface EndedLogin {
    readonly block: "cloud" | "git"
    readonly signIn: CredentialAction
    readonly provider: () => Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>
    /** Ends the login, its source block reset, on an act that fails naming the key. */
    readonly end: (rb: EnvSession) => Effect.Effect<void, unknown, Engine | Caller | SettingsStore>
  }

  const cloudGiven = (
    signOutOfIt: ScriptedProvider["signOut"],
    signIn: NonNullable<ScriptedProvider["signIn"]>,
  ) => ({
    cloud: cloud({
      detect: (sources) =>
        givenTheKey(sources) ? found(who("111"), "keys") : Effect.succeed(Option.none()),
      signIn,
      ...(signOutOfIt === undefined ? {} : { signOut: signOutOfIt }),
    }),
  })

  const signInAtHost: CredentialAction = {
    _tag: "SignIn",
    method: "token",
    fields: {},
    targets: { host: "github.com" },
  }

  const gitGiven = (finds: boolean) => () => ({
    git: (): ScriptedProvider => ({
      ...gitNamingItsKey(refusingSignIn)(),
      detect: (sources, { pins }) =>
        finds && pins["host"] === undefined && givenTheKey(sources)
          ? found(atHost("octocat", "github.com"), "keys")
          : Effect.succeed(Option.none()),
    }),
  })

  const lookAtHostAndFail = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.act("git", { _tag: "CheckAgain", targets: { host: "gitlab.com" } })
      yield* rb.until("git", "Detecting")
      yield* rb.until("git", "SignedOut")
      yield* rb.reset("keys")
      yield* rb.act("git", signInAtHost)
      yield* rb.until("git", "SigningIn")
    })

  const ENDED_LOGINS: ReadonlyArray<readonly [string, EndedLogin]> = [
    [
      "Decline, SignIn, Cancel and a sign-out that fails",
      {
        block: "cloud",
        signIn: signInAgain,
        provider: () => {
          let signIns = 0
          return cloudGiven(Effect.fail(COULD_NOT_FORGET), () =>
            signIns++ === 0 ? Stream.never : refusingSignIn(),
          )
        },
        end: (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* rb.until("cloud", "Found")
            yield* rb.reset("keys")
            yield* rb.act("cloud", { _tag: "Decline" })
            yield* rb.until("cloud", "SignedOut")
            yield* rb.act("cloud", signInAgain)
            yield* rb.until("cloud", "SigningIn")
            yield* rb.act("cloud", { _tag: "Cancel" })
          }),
      },
    ],
    [
      "Decline, a Check again at a host picked that finds nothing and a sign-in that fails",
      {
        block: "git",
        signIn: signInAtHost,
        provider: gitGiven(true),
        end: (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* rb.until("git", "Found")
            yield* rb.act("git", { _tag: "Decline" })
            yield* rb.until("git", "SignedOut")
            yield* lookAtHostAndFail(rb)
          }),
      },
    ],
    [
      "a first detection and a Check again at a host picked that find nothing, and a sign-in that fails",
      {
        block: "git",
        signIn: signInAtHost,
        provider: gitGiven(false),
        end: (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* rb.until("git", "SignedOut")
            yield* lookAtHostAndFail(rb)
          }),
      },
    ],
    [
      "SignOut from Ready and a sign-in that fails",
      {
        block: "cloud",
        signIn: signInAgain,
        provider: () => cloudGiven(Effect.void, refusingSignIn),
        end: (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            yield* signedInFromKeys(rb, "Ready")
            yield* rb.reset("keys")
            yield* rb.act("cloud", signOut)
            yield* rb.until("cloud", "SignedOut")
            yield* rb.act("cloud", signInAgain)
          }),
      },
    ],
  ]

  const afterEnding = <A>(login: EndedLogin, use: UseEnvSession<A>) =>
    withCloud(
      runbookOf(ROTATING_KEYS, login.block === "git" ? '<GitLogin id="git" form />' : FROM_KEYS),
      login.provider(),
      (rb) =>
        Effect.gen(function* () {
          yield* login.end(rb)
          yield* rb.until(login.block, "SignedOut")
          return yield* use(rb)
        }),
      { ...AGENTS, blocks: { ...rotatingKeys(), GitLogin: gitFromKeys } },
    )

  it.each(ENDED_LOGINS)(
    "stays masked, to a person and an agent, while the provider given it is open: %s",
    async (_name, login) => {
      await afterEnding(login, (rb) =>
        Effect.gen(function* () {
          const person = JSON.stringify(yield* rb.view(login.block))
          const agent = JSON.stringify(
            yield* Effect.provideService(rb.view(login.block), Caller, { origin: "agent" }),
          )
          for (const shown of [person, agent])
            expect([
              shown.includes("keys-SECRET"),
              shown.includes("Could not forget <redacted>."),
            ]).toEqual([false, true])
        }),
      )
      expectNoKeyInEvents()
    },
  )

  it.each(ENDED_LOGINS)(
    "is kept no longer once Check again has opened another provider: %s",
    async (_name, login) => {
      await afterEnding(login, (rb) =>
        Effect.gen(function* () {
          const opened = argsOf(login.block, "open").length
          yield* rb.run("keys")
          yield* rb.act(login.block, { _tag: "CheckAgain" })
          yield* rb.until(login.block, "SignedOut")
          expect(argsOf(login.block, "open")).toHaveLength(opened + 1)
          yield* rb.act(login.block, login.signIn)
          expect(yield* rb.until(login.block, "SignedOut")).toMatchObject({
            lastError: { message: "Could not forget keys-SECRET." },
          })
        }),
      )
    },
  )

  const gitFromEnvThenKeys = defineCredential({
    ...TOY_REGISTRY.GitLogin,
    request: (props) => ({
      ...TOY_REGISTRY.GitLogin.request(props),
      detect: [
        { kind: "env" as const, prefix: Option.none() },
        { kind: "outputs" as const, from: blockId("keys") },
      ],
      pins: {},
      settings: givenOf({ region: props.host }),
    }),
  })

  /**
   * Signed out, the choices naming a key that only the open provider still holds: it was given with
   * a saved login that provider did not take, and listed them afterwards.
   */
  const signedOutWithGivenKeyInChoices = <A>(
    use: (
      rb: EnvSession,
      provider: { unmet: boolean; signsIn: boolean },
    ) => ReturnType<UseEnvSession<A>>,
  ) => {
    let lists = 0
    const told = { unmet: false, signsIn: false }
    const provider = (): ScriptedProvider => ({
      ...gitNamingItsKey((_method, _fields, { pins }) =>
        told.signsIn
          ? Stream.make(signedIn(atHost("octocat", pins["host"] ?? "")))
          : Stream.fail(COULD_NOT_FORGET),
      )(),
      detect: (sources, { pins }) => {
        if (told.unmet && sources.some((source) => source.kind === "env"))
          return Effect.fail(credentialError("requirementNotMet", "No repo scope.", { unmet: [] }))
        if (pins["host"] !== undefined) return found(atHost("octocat", pins["host"]), "env")
        return lists === 0 && givenTheKey(sources)
          ? found(atHost("octocat", "github.com"), "keys")
          : Effect.succeed(Option.none())
      },
      targets: () =>
        Effect.sync(() => [
          { id: "github.com", name: ++lists === 2 ? "Hub of keys-SECRET" : "Hub" },
          { id: "gitlab.com", name: "Lab" },
        ]),
    })
    return withCloud(
      runbookOf(
        ROTATING_KEYS,
        '<Form id="config">\n```yaml\n- name: region\n  type: string\n  default: a\n```\n</Form>',
        '<GitLogin id="git" form host="{{ .inputs.region }}" inputsId="config" />',
      ),
      { git: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("config")
          yield* rb.run("keys")
          yield* rb.until("git", "Found")
          yield* rb.act("git", { _tag: "Confirm" })
          yield* rb.until("git", "Ready")
          yield* rb.run("keys")
          yield* rb.set("config", { region: "b" })
          yield* rb.submit("config")
          yield* rb.until("git", "SignedOut")
          return yield* use(rb, told)
        }),
      { ...AGENTS, blocks: { ...rotatingKeys(), GitLogin: gitFromEnvThenKeys } },
    )
  }

  /** Signed out by a SignOut after a Check again that listed nothing. */
  const signedOutWithOldChoices = <A>(use: UseEnvSession<A>) =>
    signedOutWithGivenKeyInChoices<A>((rb, provider) =>
      Effect.gen(function* () {
        provider.unmet = true
        yield* rb.act("git", { _tag: "CheckAgain" })
        yield* rb.until("git", "RequirementNotMet")
        yield* rb.act("git", signOut)
        yield* rb.until("git", "SignedOut")
        provider.unmet = false
        return yield* use(rb)
      }),
    )

  const expectChoiceMasked = (rb: EnvSession) =>
    Effect.gen(function* () {
      const person = JSON.stringify(yield* rb.view("git"))
      const agent = JSON.stringify(
        yield* Effect.provideService(rb.view("git"), Caller, { origin: "agent" }),
      )
      for (const shown of [person, agent])
        expect([shown.includes("keys-SECRET"), shown.includes("Hub of <redacted>")]).toEqual([
          false,
          true,
        ])
    })

  it("stays masked, to a person and an agent, in choices listed by a provider a Check again closed", async () => {
    await signedOutWithOldChoices(expectChoiceMasked)
    expectNoKeyInEvents()
  })

  it("is kept no longer once the choices that showed it are listed again", async () => {
    await signedOutWithOldChoices((rb) =>
      Effect.gen(function* () {
        yield* rb.act("git", { _tag: "CheckAgain" })
        yield* rb.until("git", "SignedOut")
        yield* rb.act("git", signInAtHost)
        expect(yield* rb.until("git", "SignedOut")).toMatchObject({
          lastError: { message: "Could not forget keys-SECRET." },
        })
      }),
    )
  })

  const REPLACED = {
    "a switch": (rb: EnvSession) =>
      Effect.gen(function* () {
        yield* rb.act("git", signInAtHost)
        yield* rb.until("git", "Ready")
        yield* switchTo(rb, "gitlab.com")
        yield* rb.until("git", "Ready")
        yield* rb.act("git", signOut)
      }),
    "a look at a host picked, its login declined": (rb: EnvSession) =>
      Effect.gen(function* () {
        yield* rb.act("git", { _tag: "CheckAgain", targets: { host: "gitlab.com" } })
        yield* rb.until("git", "Found")
        yield* rb.act("git", { _tag: "Decline" })
      }),
    "a look at a host picked, its login confirmed and signed out": (rb: EnvSession) =>
      Effect.gen(function* () {
        yield* rb.act("git", { _tag: "CheckAgain", targets: { host: "gitlab.com" } })
        yield* rb.until("git", "Found")
        yield* rb.act("git", { _tag: "Confirm" })
        yield* rb.until("git", "Ready")
        yield* rb.act("git", signOut)
      }),
  }

  const REPLACEMENTS = [
    "a switch",
    "a look at a host picked, its login declined",
    "a look at a host picked, its login confirmed and signed out",
  ] as const

  const afterReplacing = <A>(replaced: keyof typeof REPLACED, use: UseEnvSession<A>) =>
    signedOutWithGivenKeyInChoices<A>((rb, provider) =>
      Effect.gen(function* () {
        provider.signsIn = true
        yield* REPLACED[replaced](rb)
        yield* rb.until("git", "SignedOut")
        provider.signsIn = false
        expect(argsOf("git", "open")).toHaveLength(3)
        return yield* use(rb)
      }),
    )

  it.each(REPLACEMENTS)(
    "stays masked, to a person and an agent, in choices listed by a provider replaced by %s",
    async (replaced) => {
      await afterReplacing(replaced, expectChoiceMasked)
      expectNoKeyInEvents()
    },
  )

  it.each(REPLACEMENTS)(
    "is kept no longer once the choices are listed again after %s",
    async (replaced) => {
      await afterReplacing(replaced, (rb) =>
        Effect.gen(function* () {
          yield* rb.act("git", { _tag: "CheckAgain" })
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", signInAtHost)
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({
            lastError: { message: "Could not forget keys-SECRET." },
          })
        }),
      )
    },
  )

  it("stays masked in a login its provider named it in, taken again once a setting changed", async () => {
    const provider = plainFromKeys({
      detect: (sources) =>
        sources.some((source) => source.kind === "values" && source.from === "cloud")
          ? found({ ...who("111"), principal: "user:keys-SECRET" }, "sso")
          : givenTheKey(sources)
            ? found(who("111"), "keys")
            : Effect.succeed(Option.none()),
      signIn: () => Stream.make(signedIn({ ...who("111"), principal: "user:keys-SECRET" })),
    })
    await withCloud(
      runbookOf(
        '<Form id="config">\n```yaml\n- name: region\n  type: string\n  default: us-east-1\n```\n</Form>',
        KEYS,
        '<CloudLogin id="cloud" keysFrom="keys" region="{{ .inputs.region }}" inputsId="config" />',
      ),
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* signedInFromKeys(rb, "Ready")
          yield* rb.reset("keys")
          yield* rb.act("cloud", signOut)
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", signInAgain)
          yield* rb.until("cloud", "Ready")
          yield* rb.set("config", { region: "eu-west-1" })
          yield* rb.submit("config")
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "Ready")
          yield* expectMasked(rb)
        }),
      AGENTS,
    )
    expect(argsOf("cloud", "open")).toHaveLength(2)
    expectNoKeyInEvents()
  })

  it("stays masked in the choices of a form that outlives the provider that named it", async () => {
    let opened = 0
    const provider = (): ScriptedProvider => {
      const first = opened++ === 0
      return {
        ...gitNamingItsKey(refusingSignIn)(),
        targets: () =>
          Effect.succeed([
            { id: "github.com", name: "GitHub of keys-SECRET" },
            { id: "gitlab.com", name: "GitLab" },
          ]),
        detect: () =>
          first ? Effect.succeed(Option.none()) : found(atHost("octocat", "gitlab.com"), "env"),
      }
    }
    const envThenKeys = defineCredential({
      ...TOY_REGISTRY.GitLogin,
      request: (props) => ({
        ...TOY_REGISTRY.GitLogin.request(props),
        detect: [
          { kind: "env" as const, prefix: Option.none() },
          { kind: "outputs" as const, from: blockId("keys") },
        ],
      }),
    })
    await withCloud(
      runbookOf(KEYS, '<GitLogin id="git" form />'),
      { git: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.until("git", "SignedOut")
          yield* rb.reset("keys")
          yield* rb.act("git", { _tag: "CheckAgain", targets: { host: "gitlab.com" } })
          yield* rb.until("git", "Found")
          yield* rb.act("git", { _tag: "Decline" })
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({
            choices: [{ options: [{ name: "GitHub of <redacted>" }, { name: "GitLab" }] }],
          })
        }),
      { blocks: { GitLogin: envThenKeys } },
    )
    expectNoKeyInEvents()
  })

  it("leaves what the source block gave that is not sensitive as its provider says it", async () => {
    const provider = plainFromKeys({
      signOut: Effect.fail(
        credentialError("accessDenied", "Could not forget AKIAKEYS with keys-SECRET."),
      ),
    })
    await withCloud(runbookOf(KEYS, FROM_KEYS), { cloud: provider }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("keys")
        yield* signedInFromKeys(rb, "Ready")
        yield* rb.reset("keys")
        yield* rb.act("cloud", signOut)
        expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
          lastError: { message: "Could not forget AKIAKEYS with <redacted>." },
        })
      }),
    )
  })

  it("is kept, of a source that gave its outputs after the login was Ready, only where the login names it", async () => {
    const provider = cloud({
      detect: () => found({ ...who("111"), principal: "user:keys-SECRET" }),
      signOut: Effect.fail(
        credentialError("accessDenied", "Could not forget keys-SECRET and spare-SECRET."),
      ),
    })
    await withCloud(
      runbookOf(
        '<Script id="keys" label="keys" writesOutput={["secretKey=keys-SECRET", "secretSpare=spare-SECRET"]} declares={["secretKey", "secretSpare"]} />',
        '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} account="111" role="Admin" />',
      ),
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.run("keys")
          yield* rb.reset("keys")
          yield* rb.act("cloud", signOut)
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { message: "Could not forget <redacted> and spare-SECRET." },
          })
        }),
    )
  })

  it("is kept no longer once Check again restarts a detection that waits on another source", async () => {
    await withCloud(
      runbookOf(
        ROTATING_KEYS,
        '<Script id="later" label="later" writesOutput={["note=none"]} declares={["note"]} />',
        '<CloudLogin id="cloud" sources={[{ block: "keys" }, { block: "later" }]} />',
      ),
      {
        cloud: cloud({
          detect: (sources) =>
            sources.some((source) => source.kind === "values" && source.from === "later")
              ? found({ ...who("111"), principal: "user:keys-SECRET" }, "later")
              : Effect.succeed(Option.none()),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.wait("cloud")
          yield* rb.run("keys")
          yield* rb.act("cloud", { _tag: "CheckAgain" })
          yield* rb.run("later")
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: { principal: "user:keys-SECRET" },
          })
        }),
      { blocks: rotatingKeys() },
    )
  })

  it.each([
    ["the key it was made from", "keys-SECRET"],
    ["a key the block gave since", "other-SECRET"],
  ])(
    "stays masked after the login is taken again, a prop it reads changed, and then the source block is reset: %s",
    async (_name, key) => {
      const provider = namingItsKey()
      await withCloud(
        runbookOf(
          ROTATING_KEYS,
          '<Form id="config">\n```yaml\n- name: region\n  type: string\n  default: eu-west-1\n```\n</Form>',
          '<CloudLogin id="cloud" keysFrom="keys" region="{{ .inputs.region }}" inputsId="config" />',
        ),
        { cloud: provider },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.submit("config")
            yield* rb.run("keys")
            yield* signedInFromKeys(rb, "Ready")
            if (key !== "keys-SECRET") yield* rb.run("keys")
            if (key === "keys-SECRET") yield* rb.reset("keys")
            namedOnResume = key
            yield* rb.set("config", { region: "us-east-1" })
            yield* rb.submit("config")
            yield* rb.until("cloud", "Detecting")
            if (key === "keys-SECRET") yield* rb.until("cloud", "Ready")
            else yield* signedInFromKeys(rb, "Ready")
            if (key !== "keys-SECRET") yield* rb.reset("keys")
            yield* expectMasked(rb)
          }),
        { ...AGENTS, blocks: rotatingKeys() },
      )
      expect(log.filter(({ event }) => event._tag === "CredentialStartedOver")).toHaveLength(1)
      expectNoKeyInEvents()
    },
  )

  it("stays masked in the error of a run that finds the login lost, and in the block's", async () => {
    let envs = 0
    const losing = cloud({
      detect: (sources) =>
        sources.some((source) => source.kind === "values" && source.from === "keys")
          ? found(who("111"), "keys")
          : Effect.succeed(Option.none()),
      env: Effect.suspend(() =>
        ++envs === 1
          ? Effect.succeed(cloudEnv("tok-SECRET"))
          : Effect.fail(credentialError("notSignedIn", "No session for user keys-SECRET.")),
      ),
    })
    await withCloud(runbookOf(KEYS, FROM_KEYS, DEPLOY), { cloud: losing }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("keys")
        yield* signedInFromKeys(rb, "Ready")
        yield* rb.reset("keys")
        const failed = JSON.stringify(yield* rb.run("deploy"))
        const block = JSON.stringify(yield* rb.view("cloud"))
        for (const shown of [failed, block])
          expect([shown.includes("keys-SECRET"), shown.includes("user <redacted>")]).toEqual([
            false,
            true,
          ])
      }),
    )
  })
})

describe("confirming a found login", () => {
  const answersLate = (answer: Deferred.Deferred<CredentialEnv>) =>
    cloud({ detect: () => found(who("111")), env: Deferred.await(answer) })

  it("is Confirming, and running, from the Confirm until the provider has checked the login", async () => {
    const answer = Deferred.makeUnsafe<CredentialEnv>()
    await withCloud(
      runbookOf('<CloudLogin id="cloud" />', DEPLOY),
      { cloud: answersLate(answer) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          expect(yield* rb.act("cloud", { _tag: "Confirm" })).toEqual({ _tag: "Accepted" })
          const confirming = asCredential(yield* rb.view("cloud"))
          expect(confirming.credential).toEqual({
            _tag: "Confirming",
            identity: who("111"),
            source: "env",
          })
          expect(confirming.status).toEqual({ _tag: "Running" })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
          yield* Deferred.succeed(answer, cloudEnv("tok-SECRET"))
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: who("111"),
            source: "env",
          })
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Found", "Confirming", "Ready"])
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
  })

  it("is blocked by a changed form it reads, though a login was found", async () => {
    await withCloud(
      runbookOf(
        '<Form id="config">\n```yaml\n- name: role\n  type: string\n  default: ops\n```\n</Form>',
        '<CloudLogin id="cloud" title="As {{ .inputs.role }}" inputsId="config" />',
      ),
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.set("config", { role: "dev" })
          expect(yield* rb.status("cloud")).toEqual({
            _tag: "Blocked",
            by: [{ _tag: "Unsubmitted", block: blockId("config") }],
          })
        }),
    )
  })

  it("takes only Cancel while confirming, and the check goes on", async () => {
    const answer = Deferred.makeUnsafe<CredentialEnv>()
    await withCloud('<CloudLogin id="cloud" />', { cloud: answersLate(answer) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Found")
        yield* rb.act("cloud", { _tag: "Confirm" })
        yield* rb.until("cloud", "Confirming")
        for (const action of [
          { _tag: "Confirm" },
          { _tag: "Decline" },
          { _tag: "SignIn", method: "sso", fields: {} },
          { _tag: "ChooseTarget", level: "account", id: "111" },
          { _tag: "CheckAgain" },
          { _tag: "SignOut" },
        ] as const)
          expect(yield* rb.act("cloud", action)).toEqual({
            _tag: "NotAllowed",
            state: "Confirming",
          })
        yield* Deferred.succeed(answer, cloudEnv("tok-SECRET"))
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Found", "Confirming", "Ready"])
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
  })

  it("looks again on Cancel, stopping the check and signing nothing out, and offers the login it finds", async () => {
    let stopped = false
    let checks = 0
    await withCloud(
      runbookOf('<CloudLogin id="cloud" />', DEPLOY),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.suspend(() =>
            ++checks === 1
              ? Effect.never.pipe(Effect.ensuring(Effect.sync(() => (stopped = true))))
              : Effect.succeed(cloudEnv("tok-SECRET")),
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Confirming")
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(stopped).toBe(true)
          yield* rb.until("cloud", "Detecting")
          expect(yield* rb.until("cloud", "Found")).toEqual({
            _tag: "Found",
            identity: who("111"),
            source: "env",
          })
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Idle" })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(movesOf("cloud")).toEqual([
      "Detecting",
      "Found",
      "Confirming",
      "Detecting",
      "Found",
      "Confirming",
      "Ready",
    ])
    expect(callsOf("cloud")).toEqual([
      "open",
      "describe",
      "detect",
      "env",
      "open",
      "describe",
      "detect",
      "env",
    ])
  })
  it("looks for the login again on Cancel, so a plugin the cancelled check stopped finds it once more", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      prefix: "CLOUD",
      names: { token: "CLOUD_TOKEN", account: "CLOUD_ACCOUNT" },
      logins: [
        {
          token: "fake-key-0001",
          principal: "fake-key@example.com",
          kind: "user",
          targets: { account: "111111111111", role: "Admin" },
        },
      ],
    }
    let envs = 0
    const firstEnvNeverAnswers: PluginFactory<FileSystem> = (environment) =>
      Effect.map(fakeCredentialPlugin(() => script)(environment), (plugin) => ({
        answer: (method, params, notify) =>
          method === "env" && ++envs === 1 ? Effect.never : plugin.answer(method, params, notify),
      }))
    const providers = pluginCredentialProviders.pipe(
      Layer.provide(
        memoryPluginProcess("runbooks/test", { "credential/cloud": firstEnvNeverAnswers }),
      ),
    )
    await withCloud(
      '<CloudLogin id="cloud" />',
      {},
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Confirming")
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: { principal: "fake-key@example.com" },
            source: "env",
          })
          yield* rb.act("cloud", { _tag: "Confirm" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: { principal: "fake-key@example.com" },
          })
        }),
      { providers, processEnvironment: { CLOUD_TOKEN: "fake-key-0001" } },
    )
    expect(envs).toBe(2)
  })
  it("chooses a target the found login doesn't name after it is confirmed, as an AWS SSO login's role", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: selecting(CLOUD_INFO, roleNotChosen) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "role" },
            identity: roleNotChosen,
          })
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ identity: who("111") })
        }),
    )
    expect(movesOf("cloud")).toEqual([
      "Detecting",
      "Found",
      "Confirming",
      "ChoosingTarget",
      "Ready",
    ])
  })

  it("is signed out, showing the sign-in methods and why, when the provider refuses the login it checks", async () => {
    for (const refusal of [
      credentialError("requirementNotMet", "Missing Contributor.", {
        unmet: [{ kind: "roles", roles: [{ role: "Contributor" }] }],
      }),
      credentialError("providerFailed", "The plugin stopped."),
    ]) {
      await withCloud(
        '<CloudLogin id="cloud" />',
        { cloud: cloud({ detect: () => found(who("111")), env: Effect.fail(refusal) }) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Found")
            yield* rb.act("cloud", { _tag: "Confirm" })
            const state = yield* rb.until("cloud", "SignedOut")
            expect(state).toMatchObject({
              lastError: { kind: refusal.kind, message: refusal.message },
            })
            expect(state._tag === "SignedOut" && state.methods.map(({ name }) => name)).toEqual([
              "sso",
              "keys",
            ])
          }),
      )
      expect(movesOf("cloud")).toEqual(["Detecting", "Found", "Confirming", "SignedOut"])
    }
  })

  describe("a detection that fails with a target the person must sign in to", () => {
    const wantingAccount = (name: string) =>
      cloud({
        detect: () =>
          Effect.fail(
            credentialError("interactionRequired", "It wants multi-factor authentication.", {
              interaction: { level: "account", id: "222222222222", name },
            }),
          ),
      })

    it("fills the field the block names for the level with the target's id, in each method that has it, in place of the block's default", async () => {
      await withCloud(
        '<CloudLogin id="cloud" levels={{ account: { field: "startUrl" } }} defaults={{ sso: { startUrl: "https://start.example/" } }} />',
        { cloud: wantingAccount("Staging") },
        (rb) =>
          Effect.gen(function* () {
            const state = yield* rb.until("cloud", "SignedOut")
            expect(state).toMatchObject({
              lastError: {
                kind: "interactionRequired",
                interaction: { level: "account", id: "222222222222", name: "Staging" },
              },
            })
            expect(
              state._tag === "SignedOut" &&
                state.methods.map(({ name, defaults }) => [name, defaults]),
            ).toEqual([
              ["sso", { startUrl: "222222222222" }],
              ["keys", {}],
            ])
          }),
      )
    })

    it("fills nothing for a level the block pins: the field keeps the pin as the block wrote it", async () => {
      await withCloud(
        '<CloudLogin id="cloud" account="staging.example" levels={{ account: { field: "startUrl" } }} defaults={{ sso: { startUrl: "staging.example" } }} />',
        { cloud: wantingAccount("Staging") },
        (rb) =>
          Effect.gen(function* () {
            const state = yield* rb.until("cloud", "SignedOut")
            expect(
              state._tag === "SignedOut" &&
                state.methods.map(({ name, defaults }) => [name, defaults]),
            ).toEqual([
              ["sso", { startUrl: "staging.example" }],
              ["keys", {}],
            ])
          }),
      )
    })

    it("fills nothing for a level the block names no field for, or a secret field", async () => {
      for (const attributes of [
        "",
        ' levels={{ role: { field: "startUrl" } }}',
        ' levels={{ account: { field: "secretKey" } }}',
      ]) {
        await withCloud(
          `<CloudLogin id="cloud"${attributes} />`,
          { cloud: wantingAccount("Staging") },
          (rb) =>
            Effect.gen(function* () {
              const state = yield* rb.until("cloud", "SignedOut")
              expect(
                state._tag === "SignedOut" && state.methods.map(({ defaults }) => defaults),
              ).toEqual([{}, {}])
            }),
        )
      }
    })

    it("marks each invisible character in the target's name, and cuts it to 200 characters", async () => {
      for (const [given, shown] of [
        ["Stag\u202eing", "Stag[U+202E]ing"],
        ["n".repeat(400_000), `${"n".repeat(199)}…`],
      ] as const)
        await withCloud(
          '<CloudLogin id="cloud" levels={{ account: { field: "startUrl" } }} />',
          { cloud: wantingAccount(given) },
          (rb) =>
            Effect.gen(function* () {
              const state = yield* rb.until("cloud", "SignedOut")
              expect(state._tag === "SignedOut" && state.lastError?.interaction?.name).toBe(shown)
            }),
        )
    })
  })

  it("drops the end of a check that ignored the Cancel, which came after it started", async () => {
    let checks = 0
    await withCloud(
      '<CloudLogin id="cloud" />',
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.suspend(() =>
            ++checks === 1
              ? Effect.uninterruptibleMask((restore) =>
                  restore(Effect.never).pipe(
                    Effect.catchCause(() => Effect.succeed(cloudEnv("tok-SECRET"))),
                  ),
                )
              : Effect.never,
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Confirming")
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Found")).toMatchObject({ identity: who("111") })
          expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Found")
        }),
    )
    expect(checks).toBe(1)
    expect(movesOf("cloud")).toEqual(["Detecting", "Found", "Confirming", "Detecting", "Found"])
  })

  it("gives up a check the provider doesn't answer once a plugin would have, and is signed out", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => found(who("111")), env: Effect.never }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Confirming")
          yield* TestClock.adjust(159_999)
          expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Confirming")
          yield* TestClock.adjust(1)
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "timedOut", message: "The credential provider did not answer." },
          })
        }),
      { testClock: true },
    )
  })
})

describe("a credential block the engine gives a prefix (a test step's env_prefix)", () => {
  const none = cloud({ detect: () => Effect.succeed(Option.none()) })
  const CI = { kind: "env", prefix: Option.some("CI_") }
  const ENV = { kind: "env", prefix: Option.none() }
  const sourcesOf = (block: string) => argsOf(block, "detect").map(([sources]) => sources)

  it("asks the environment under it first, then its own sources, and another block only its own", async () => {
    await withCloud(
      runbookOf(
        KEYS,
        '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />',
        '<CloudLogin id="other" />',
      ),
      { cloud: none },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("other")).toEqual({ _tag: "Idle" })
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
        }),
      { envPrefixes: new Map([[blockId("cloud"), EnvPrefix.make("CI_")]]) },
    )
    expect(sourcesOf("cloud")).toEqual([[CI], [ENV]])
    expect(sourcesOf("other")).toEqual([[ENV]])
  })

  it("asks it once when the block asks it too, and asks it with detection turned off, whatever the block said", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" prefix="CI_" />', '<CloudLogin id="off" detect={false} />'),
      { cloud: none },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual({ _tag: "Idle" })
          expect(yield* rb.wait("off")).toEqual({ _tag: "Idle" })
        }),
      {
        envPrefixes: new Map([
          [blockId("cloud"), EnvPrefix.make("CI_")],
          [blockId("off"), EnvPrefix.make("CI_")],
        ]),
      },
    )
    expect(sourcesOf("cloud")).toEqual([[CI]])
    expect(sourcesOf("off")).toEqual([[CI]])
  })
})

describe("walking a credential block's detection sources in order", () => {
  it("takes a login the environment holds before a block source that has not run, and never waits for that block", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />'),
      { cloud: walking(() => "login") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual({ _tag: "Idle" })
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: who("111"),
            source: "env",
          })
          expect(yield* rb.status("keys")).toEqual({ _tag: "Idle" })
        }),
    )
    expect(statusesOf("cloud")).not.toContainEqual(WAITING_FOR_KEYS)
    expect(askedOf("cloud")).toEqual(["env"])
  })

  it("waits for a block source once the environment before it holds no login, then detects from that block's outputs", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />'),
      { cloud: walking(() => "none") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          expect(asCredential(yield* rb.view("cloud")).credential).toBeUndefined()
          expect(askedOf("cloud")).toEqual(["env"])
          expect(yield* rb.run("keys")).toEqual(done)
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: who("222"),
            source: "keys",
          })
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Idle" })
        }),
    )
    expect(askedOf("cloud")).toEqual(["env", "keys"])
  })

  it("waits at a block source listed first, and asks of no source after it before that block has run", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={[{ block: "keys" }, "env"]} />'),
      { cloud: walking(() => "login") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          expect(askedOf("cloud")).toEqual([])
          expect(yield* rb.run("keys")).toEqual(done)
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: who("222"),
            source: "keys",
          })
        }),
    )
    expect(askedOf("cloud")).toEqual(["keys"])
  })

  it("passes over a block source whose block failed, reading none of its outputs, and finds the login in a source after it", async () => {
    await withCloud(
      runbookOf(KEYS_FAIL, '<CloudLogin id="cloud" sources={[{ block: "keys" }, "env"]} />'),
      { cloud: walking(() => "login") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          expect((yield* rb.run("keys"))?._tag).toBe("Failed")
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: who("111"),
            source: "env",
          })
        }),
    )
    expect(askedOf("cloud")).toEqual(["env"])
  })

  it("goes on past a block source whose block ran and published no login, as past a failed one", async () => {
    await withCloud(
      runbookOf(NO_KEYS, '<CloudLogin id="cloud" sources={[{ block: "keys" }, "env"]} />'),
      { cloud: walking(() => "login") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("keys")).toEqual(done)
          expect(yield* rb.until("cloud", "Found")).toMatchObject({
            identity: who("111"),
            source: "env",
          })
        }),
    )
    expect(askedOf("cloud")).toEqual(["keys", "env"])
  })

  it("goes on past a source whose login the provider refuses, a block's outputs or the environment", async () => {
    await withCloud(
      runbookOf(KEYS_REFUSED, '<CloudLogin id="cloud" sources={[{ block: "keys" }, "env"]} />'),
      { cloud: walking(() => "login") },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          expect(yield* rb.until("cloud", "Found")).toMatchObject({ source: "env" })
        }),
    )
    expect(askedOf("cloud")).toEqual(["keys", "env"])
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />'),
      { cloud: walking(() => "refused") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          yield* rb.run("keys")
          expect(yield* rb.until("cloud", "Found")).toMatchObject({ source: "keys" })
        }),
    )
    expect(askedOf("cloud")).toEqual(["env", "keys"])
  })

  it("is signed out with the first refusal when no source after it holds a login", async () => {
    await withCloud(
      runbookOf(KEYS_REFUSED, '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />'),
      { cloud: walking(() => "refused") },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "accessDenied", message: "The login in env is not valid." },
          })
        }),
    )
  })

  it("stops at an error that means the provider cannot serve the block, asking of no source after it", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />'),
      {
        cloud: cloud({
          detect: () => Effect.fail(credentialError("toolMissing", "Install the cloud CLI.")),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          expect(yield* rb.until("cloud", "Unavailable")).toMatchObject({
            error: { kind: "toolMissing" },
          })
        }),
    )
    expect(askedOf("cloud")).toEqual(["env"])
  })

  it.each(["requirementNotMet", "pinMismatch"] as const)(
    "goes past a login that lacks what the block requires, to a later source's login that meets it: %s",
    async (kind) => {
      const unmet = [{ kind: "scopes" as const, scopes: ["repo"] }]
      await withCloud(
        runbookOf(
          KEYS,
          '<CloudLogin id="cloud" scopes={["repo"]} sources={["env", { block: "keys" }]} />',
        ),
        {
          cloud: cloud({
            detect: (sources) =>
              sources[0]?.kind === "env"
                ? Effect.fail(credentialError(kind, "No repo scope.", { unmet }))
                : Effect.succeed(Option.some({ identity: who("222"), source: "keys" })),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            expect(yield* rb.until("cloud", "Found")).toEqual({
              _tag: "Found",
              identity: who("222"),
              source: "keys",
            })
          }),
      )
      expect(askedOf("cloud")).toEqual(["env", "keys"])
    },
  )

  it("asks each source it goes on to with the block's pins and what it requires", async () => {
    const unmet = [{ kind: "scopes" as const, scopes: ["repo"] }]
    await withCloud(
      runbookOf(
        KEYS,
        '<CloudLogin id="cloud" account="222" role="Admin" scopes={["repo"]} sources={["env", { block: "keys" }]} />',
      ),
      {
        cloud: cloud({
          detect: (sources) =>
            sources[0]?.kind === "env"
              ? Effect.fail(credentialError("requirementNotMet", "No repo scope.", { unmet }))
              : Effect.succeed(Option.some({ identity: who("222"), source: "keys" })),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.until("cloud", "Ready")
        }),
    )
    const constraints = { pins: { account: "222", role: "Admin" }, requirements: unmet }
    expect(argsOf("cloud", "detect").map(([, asked]) => asked)).toEqual([constraints, constraints])
  })

  it("keeps at most 20 of what a login lacks, each redacted and cut, and counts the rest in unmetMore", async () => {
    expect(MAX_UNMET_NAMES).toBe(20)
    const TOKEN = "tok-unmet-SECRET-0042"
    const huge = `${TOKEN}${"s".repeat(1_040_000)}`
    const others = Array.from({ length: MAX_UNMET_NAMES + 4 }, (_, at) => `scope${at + 1}`)
    let state: unknown
    let status: unknown
    await withCloud(
      '<CloudLogin id="cloud" scopes={["repo"]} sources={["env"]} />',
      {
        cloud: cloud({
          detect: () =>
            Effect.fail(
              credentialError("requirementNotMet", "Lacks scopes.", {
                unmet: [
                  { kind: "scopes", scopes: [huge, ...others] },
                  { kind: "roles", roles: [{ role: "Owner", scope: "/" }] },
                ],
              }),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          state = yield* rb.until("cloud", "RequirementNotMet")
          status = statusOf(yield* rb.view("cloud"))
        }),
      { processEnvironment: { CLOUD_TOKEN: TOKEN } },
    )
    const first = `[REDACTED]${"s".repeat(MAX_UNMET_NAME - 1 - "[REDACTED]".length)}…`
    const kept = {
      unmet: [{ kind: "scopes", scopes: [first, ...others.slice(0, MAX_UNMET_NAMES - 1)] }],
      unmetMore: [huge, ...others].length + 1 - MAX_UNMET_NAMES,
    }
    expect(state).toEqual({ _tag: "RequirementNotMet", message: "Lacks scopes.", ...kept })
    expect(status).toMatchObject({ _tag: "Failed", error: { kind: "requirementNotMet", ...kept } })
    expect(JSON.stringify(state).length).toBeLessThan(MAX_UNMET_NAMES * (MAX_UNMET_NAME + 10) + 500)
  })

  const UNMET_TOKEN = "tok-unmet-SECRET-0042"

  const refusedLacking = async (unmet: NonNullable<CredentialError["unmet"]>) => {
    let state: unknown
    await withCloud(
      '<CloudLogin id="cloud" scopes={["repo"]} sources={["env"]} />',
      {
        cloud: cloud({
          detect: () =>
            Effect.fail(credentialError("requirementNotMet", "Lacks scopes.", { unmet })),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          state = yield* rb.until("cloud", "RequirementNotMet")
        }),
      { processEnvironment: { CLOUD_TOKEN: UNMET_TOKEN } },
    )
    return state
  }

  const longName = (letter: string) => `${UNMET_TOKEN}${letter.repeat(1_000)}`
  const keptName = (letter: string) =>
    `[REDACTED]${letter.repeat(MAX_UNMET_NAME - 1 - "[REDACTED]".length)}…`

  it("keeps at most MAX_UNMET_NAMES roles, each role and scope redacted and cut, and counts the rest in unmetMore", async () => {
    const others = Array.from({ length: MAX_UNMET_NAMES + 2 }, (_, at) => ({
      role: `Role${at + 1}`,
      scope: `/s${at + 1}`,
    }))
    expect(
      await refusedLacking([
        {
          kind: "roles",
          roles: [
            { role: longName("r"), scope: longName("s") },
            { role: longName("q") },
            ...others,
          ],
        },
      ]),
    ).toEqual({
      _tag: "RequirementNotMet",
      message: "Lacks scopes.",
      unmet: [
        {
          kind: "roles",
          roles: [
            { role: keptName("r"), scope: keptName("s") },
            { role: keptName("q") },
            ...others.slice(0, MAX_UNMET_NAMES - 2),
          ],
        },
      ],
      unmetMore: others.length + 2 - MAX_UNMET_NAMES,
    })
  })

  it("keeps the first MAX_UNMET_NAMES names across scopes and roles, in order, leaving out a requirement with none kept", async () => {
    const names = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, at) => `${prefix}${at + 1}`)
    const scopes = names("scope", MAX_UNMET_NAMES - 5)
    const roles = names("Role", 10).map((role) => ({ role }))
    const later = names("later", 3)
    expect(
      await refusedLacking([
        { kind: "scopes", scopes },
        { kind: "roles", roles },
        { kind: "scopes", scopes: later },
      ]),
    ).toEqual({
      _tag: "RequirementNotMet",
      message: "Lacks scopes.",
      unmet: [
        { kind: "scopes", scopes },
        { kind: "roles", roles: roles.slice(0, MAX_UNMET_NAMES - scopes.length) },
      ],
      unmetMore: scopes.length + roles.length + later.length - MAX_UNMET_NAMES,
    })
  })

  it("keeps at most MAX_UNMET_NAMES of what a login lacks in a refused confirmation's last error, each cut, and counts the rest", async () => {
    const scopes = [
      longName("s"),
      ...Array.from({ length: MAX_UNMET_NAMES + 4 }, (_, at) => `scope${at + 1}`),
    ]
    let state: unknown
    await withCloud(
      '<CloudLogin id="cloud" />',
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.fail(
            credentialError("requirementNotMet", "Lacks scopes.", {
              unmet: [{ kind: "scopes", scopes }],
            }),
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          state = yield* rb.until("cloud", "SignedOut")
        }),
      { processEnvironment: { CLOUD_TOKEN: UNMET_TOKEN } },
    )
    expect(state).toMatchObject({
      lastError: {
        kind: "requirementNotMet",
        unmet: [{ kind: "scopes", scopes: [keptName("s"), ...scopes.slice(1, MAX_UNMET_NAMES)] }],
        unmetMore: scopes.length - MAX_UNMET_NAMES,
      },
    })
  })

  it("keeps a name of MAX_UNMET_NAME whole, and cuts a longer one to MAX_UNMET_NAME, its ellipsis included", async () => {
    expect(
      await refusedLacking([
        { kind: "scopes", scopes: ["s".repeat(MAX_UNMET_NAME), "t".repeat(MAX_UNMET_NAME + 1)] },
      ]),
    ).toMatchObject({
      unmet: [
        {
          kind: "scopes",
          scopes: ["s".repeat(MAX_UNMET_NAME), `${"t".repeat(MAX_UNMET_NAME - 1)}…`],
        },
      ],
    })
  })

  it("is RequirementNotMet with what the first source's login lacks, when no source's login meets what the block requires", async () => {
    const lacks = (scope: string) => [{ kind: "scopes" as const, scopes: [scope] }]
    await withCloud(
      runbookOf(
        KEYS,
        '<CloudLogin id="cloud" scopes={["repo", "admin"]} sources={["env", { block: "keys" }]} />',
      ),
      {
        cloud: cloud({
          detect: (sources) =>
            Effect.fail(
              sources[0]?.kind === "env"
                ? credentialError("requirementNotMet", "No repo scope.", { unmet: lacks("repo") })
                : credentialError("requirementNotMet", "No admin scope.", {
                    unmet: lacks("admin"),
                  }),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          expect(yield* rb.until("cloud", "RequirementNotMet")).toEqual({
            _tag: "RequirementNotMet",
            unmet: lacks("repo"),
            message: "No repo scope.",
          })
        }),
    )
    expect(askedOf("cloud")).toEqual(["env", "keys"])
  })

  it.each([
    ["a later", "env"],
    ["an earlier", "keys"],
  ] as const)(
    "is RequirementNotMet when no source's login meets what the block requires, though %s source's is refused",
    async (_, lacking) => {
      const unmet = [{ kind: "scopes" as const, scopes: ["repo"] }]
      await withCloud(
        runbookOf(
          KEYS,
          '<CloudLogin id="cloud" scopes={["repo"]} sources={["env", { block: "keys" }]} />',
        ),
        {
          cloud: cloud({
            detect: (sources) =>
              Effect.fail(
                nameOf(sources[0]) === lacking
                  ? credentialError("requirementNotMet", "No repo scope.", { unmet })
                  : credentialError("accessDenied", "The login is not valid."),
              ),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.run("keys")
            expect(yield* rb.until("cloud", "RequirementNotMet")).toEqual({
              _tag: "RequirementNotMet",
              unmet,
              message: "No repo scope.",
            })
          }),
      )
      expect(askedOf("cloud")).toEqual(["env", "keys"])
    },
  )

  it("stays Ready while the block source it found its login in runs again, and so does a run that names it", async () => {
    await withCloud(
      runbookOf(
        '<Script id="keys" label="keys" writesOutput={["accessKey=AKIAKEYS", "secretKey=keys-SECRET"]} declares={["accessKey", "secretKey"]} ends={[0, "never"]} />',
        '<CloudLogin id="cloud" account="222" role="Admin" sources={[{ block: "keys" }]} />',
        DEPLOY,
      ),
      { cloud: walking(() => "none") },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.until("cloud", "Ready")
          yield* rb.start("keys")
          expect(yield* rb.status("keys")).toEqual({ _tag: "Running" })
          expect(yield* rb.status("cloud")).toEqual(done)
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
          expect(yield* rb.stop("keys")).toMatchObject({
            _tag: "Failed",
            error: { _tag: "TaskCancelled" },
          })
          expect(yield* rb.status("cloud")).toEqual(done)
          expect(Object.keys((yield* rb.outputs).keys ?? {})).toEqual(["accessKey", "secretKey"])
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        }),
    )
    const statuses = statusesOf("cloud")
    expect(statuses.slice(statuses.findIndex((status) => status._tag === "Done"))).toEqual([done])
  })

  it("finds its login, once it looks again, in the outputs a block source kept when its rerun was cancelled", async () => {
    await withCloud(
      runbookOf(
        '<Script id="keys" label="keys" writesOutput={["accessKey=AKIAKEYS", "secretKey=keys-SECRET"]} declares={["accessKey", "secretKey"]} ends={[0, "never"]} />',
        '<CloudLogin id="cloud" account="222" role="Admin" sources={[{ block: "keys" }]} />',
      ),
      { cloud: walking(() => "none") },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.until("cloud", "Ready")
          yield* rb.start("keys")
          yield* rb.stop("keys")
          yield* rb.act("cloud", { _tag: "SignOut" })
          yield* rb.until("cloud", "SignedOut")
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ source: "keys" })
        }),
    )
    expect(askedOf("cloud")).toEqual(["keys", "keys"])
  })

  it("starts its walk over on Check again while it waits, and takes no other action then", async () => {
    let env: Holds = "none"
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />'),
      { cloud: walking(() => env) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          expect((yield* rb.view("cloud")).actions).toEqual(["credential"])
          expect(yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })).toEqual({
            _tag: "NotAllowed",
            state: "Blocked",
          })
          env = "login"
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Found")).toMatchObject({ source: "env" })
        }),
    )
    expect(askedOf("cloud")).toEqual(["env", "env"])
  })

  it("waits on a block source that never runs, naming it, and Check again starts the walk over", async () => {
    await withCloud(
      runbookOf(
        '<Script id="setup" label="setup" />',
        '<Script id="keys" label="keys" dependsOn={["setup"]} />',
        '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />',
      ),
      { cloud: walking(() => "none") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
        }),
    )
    expect(askedOf("cloud")).toEqual(["env", "env"])
  })

  it("leaves a task's edges waits: a task that depends on a block a credential block walks waits for it", async () => {
    await withCloud(
      runbookOf(
        KEYS,
        '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />',
        '<Run id="after" command="after" dependsOn={["keys"]} />',
      ),
      { cloud: walking(() => "login") },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual({ _tag: "Idle" })
          expect(yield* rb.status("after")).toEqual(WAITING_FOR_KEYS)
        }),
    )
  })
})

describe("a detected login the block pins", () => {
  it("signs straight in when the block pins the account and role", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" account="111" role="Admin" />', DEPLOY),
      { cloud: cloud({ detect: () => found(who("111", "Admin")) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "Ready")).toEqual({
            _tag: "Ready",
            identity: who("111", "Admin"),
            source: "env",
          })
          expect(yield* rb.status("cloud")).toEqual(done)
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
    expect(argsOf("cloud", "detect")[0]?.[1]).toEqual({
      pins: { account: "111", role: "Admin" },
      requirements: [],
    })
  })

  it("selects a pinned target the detected login does not name, then takes what the provider answers", async () => {
    const accountOnly: Identity = {
      ...who("111"),
      targets: { account: who("111").targets.account! },
    }
    await withCloud(
      '<CloudLogin id="cloud" account="111" role="Admin" />',
      {
        cloud: cloud({
          detect: () => found(accountOnly),
          select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
        }),
      },
      (rb) => rb.until("cloud", "Ready"),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "Admin" }]])
  })

  it("waits to choose a target after sign-in that the block does not pin, then takes the one chosen", async () => {
    const accountOnly: Identity = {
      ...who("111"),
      targets: { account: who("111").targets.account! },
    }
    const roles = [
      { id: "Admin", name: "Admin" },
      { id: "ReadOnly", name: "ReadOnly" },
    ]
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      {
        cloud: cloud({
          detect: () => found(accountOnly),
          targets: () => Effect.succeed(roles),
          select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "role" },
            options: roles,
            chosen: { account: { id: "111" } },
            identity: accountOnly,
          })
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Idle" })
          expect(
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }),
          ).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: who("111", "ReadOnly"),
          })
        }),
    )
    expect(argsOf("cloud", "targets")).toEqual([["role", Option.some("111"), Option.none()]])
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "ReadOnly" }]])
  })

  it("refuses a login the provider answers with no target at a level the block pins", async () => {
    const noAccount: Identity = {
      ...who("222"),
      targets: { role: who("222").targets["role"] ?? null },
    }
    await withCloud(
      runbookOf('<CloudLogin id="cloud" account="111" />', DEPLOY),
      {
        cloud: cloud({
          detect: () => found(noAccount),
          select: () => Effect.succeed(noAccount),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state).toMatchObject({ lastError: { kind: "pinMismatch" } })
          expect(state._tag === "SignedOut" && state.lastError?.message).toBe(
            "The block pins account 111; arn:cloud::222:role/Admin is at no account.",
          )
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
          expect((yield* rb.outputs).cloud).toBeUndefined()
        }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "select"])
  })

  // The provider decides if a target meets a pin: a tenant by domain or id in either case, a subscription by name.
  it("takes the target the provider answers at a pinned level, whatever its id, because the provider matched it", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" account="111" />', DEPLOY),
      { cloud: cloud({ detect: () => found(who("222")) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* settles(rb, "cloud")).toMatchObject({
            _tag: "Ready",
            identity: who("222"),
          })
          expect(yield* rb.status("cloud")).toEqual(done)
        }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
  })

  it("refuses a select that leaves a pinned level with no target", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" role="Admin" />',
      {
        cloud: cloud({
          detect: () => found({ ...who("111"), targets: {} }),
          select: () => Effect.succeed({ ...who("111"), targets: {} }),
        }),
      },
      (rb) => rb.until("cloud", "SignedOut"),
    )
    expect(callsOf("cloud")).not.toContain("env")
  })

  it("takes the target a select answers at a pinned level, whatever its id, because the provider matched it", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" role="Admin" />',
      {
        cloud: cloud({
          detect: () => found({ ...who("111"), targets: {} }),
          select: () => Effect.succeed(who("111", "ReadOnly")),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* settles(rb, "cloud")).toMatchObject({
            _tag: "Ready",
            identity: who("111", "ReadOnly"),
          })
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "Admin" }]])
  })
})

const HOSTS = [
  { id: "github.com", name: "GitHub" },
  { id: "gitlab.com", name: "GitLab" },
]

describe("signing in", () => {
  it("keeps a sign-in's URL and code while it waits, then is ready", async () => {
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const prompts: ReadonlyArray<SignInEvent> = [
      { _tag: "OpenUrl", url: "https://device.example/", code: Option.some("ABCD-1234") },
      { _tag: "Waiting" },
    ]
    await withCloud(
      runbookOf(
        '<CloudLogin id="cloud" detect={false} defaults={{ sso: { startUrl: "https://start.example/" } }} />',
        DEPLOY,
      ),
      {
        cloud: cloud({
          signIn: () =>
            Stream.concat(
              Stream.fromIterable(prompts),
              Stream.fromEffect(
                Effect.as(
                  Effect.promise(() => released),
                  signedIn(who("111")),
                ),
              ),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          expect(yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })).toEqual({
            _tag: "Accepted",
          })
          expect(yield* rb.until("cloud", "SigningIn")).toEqual({
            _tag: "SigningIn",
            method: "sso",
            waiting: false,
          })
          expect(yield* rb.until("cloud", "SigningIn")).toEqual({
            _tag: "SigningIn",
            method: "sso",
            url: "https://device.example/",
            code: "ABCD-1234",
            waiting: false,
          })
          expect(yield* rb.until("cloud", "SigningIn")).toEqual({
            _tag: "SigningIn",
            method: "sso",
            url: "https://device.example/",
            code: "ABCD-1234",
            waiting: true,
          })
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Running" })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
          release()
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ source: "sso" })
          expect(yield* rb.run("deploy")).toEqual(done)
        }),
    )
    const [method, fields, constraints] = argsOf("cloud", "signIn")[0] ?? []
    expect(method).toBe("sso")
    expect(
      Object.fromEntries(
        Object.entries(fields as Record<string, Redacted.Redacted<string>>).map(([name, value]) => [
          name,
          Redacted.value(value),
        ]),
      ),
    ).toEqual({ startUrl: "https://start.example/" })
    expect(constraints).toEqual({ pins: {}, requirements: [] })
  })

  it("chooses the levels before sign-in first, then signs in to the one chosen", async () => {
    await withCloud(
      '<GitLogin id="git" />',
      {
        git: () => ({
          info: GIT_INFO,
          targets: () => Effect.succeed(HOSTS),
          signIn: (_method, _fields, { pins }) =>
            Stream.make(
              signedIn({
                principal: "octocat",
                kind: "user",
                method: "token",
                targets: { host: { id: pins.host ?? "", name: pins.host ?? "" } },
              }),
            ),
          env: Effect.succeed({
            values: [
              {
                name: "GITLAB_TOKEN",
                value: Redacted.make("glpat-SECRET"),
                sensitive: true,
                to: ["env"],
                file: false,
              },
            ],
            expiresAt: Option.none(),
          }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          const fields = { token: Redacted.make("glpat-SECRET") }
          yield* rb.act("git", { _tag: "SignIn", method: "token", fields })
          yield* rb.until("git", "SigningIn")
          const choosing = yield* rb.until("git", "ChoosingTarget")
          expect(choosing).toEqual({
            _tag: "ChoosingTarget",
            level: GIT_INFO.levels[0]!,
            options: HOSTS,
            chosen: {},
          })
          expect(
            yield* rb.act("git", { _tag: "ChooseTarget", level: "host", id: "gitlab.com" }),
          ).toEqual({ _tag: "Accepted" })
          yield* rb.until("git", "SigningIn")
          expect(yield* rb.until("git", "Ready")).toMatchObject({
            identity: { targets: { host: { id: "gitlab.com" } } },
          })
        }),
    )
    expect(argsOf("git", "targets")).toEqual([["host", Option.none(), Option.none()]])
    const [method, fields, constraints] = argsOf("git", "signIn")[0] ?? []
    expect(method).toBe("token")
    expect(Redacted.value((fields as Record<string, Redacted.Redacted<string>>).token!)).toBe(
      "glpat-SECRET",
    )
    expect(constraints).toEqual({ pins: { host: "gitlab.com" }, requirements: [] })
    expect(movesOf("git")).toEqual([
      "Detecting",
      "SignedOut",
      "SigningIn",
      "ChoosingTarget",
      "SigningIn",
      "Ready",
    ])
  })

  const gitSignIn = (
    _method: string,
    _fields: unknown,
    { pins }: { readonly pins: { readonly [level: string]: string } },
  ) =>
    Stream.make(
      signedIn({
        principal: "octocat",
        kind: "user",
        method: "token",
        targets: Object.fromEntries(
          Object.entries(pins).map(([level, id]) => [level, { id, name: id }] as const),
        ),
      }),
    )
  const TOKEN_SIGN_IN = {
    _tag: "SignIn",
    method: "token",
    fields: { token: Redacted.make("glpat-SECRET") },
  } as const

  it("chooses a level's lone target itself before sign-in, with no ChooseTarget act", async () => {
    await withCloud(
      '<GitLogin id="git" />',
      {
        git: () => ({
          info: GIT_INFO,
          targets: () => Effect.succeed(HOSTS.slice(0, 1)),
          signIn: gitSignIn,
          env: Effect.succeed({ values: [], expiresAt: Option.none() }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", TOKEN_SIGN_IN)
          expect(yield* rb.until("git", "Ready")).toMatchObject({
            identity: { targets: { host: { id: "github.com" } } },
          })
        }),
    )
    const [, , constraints] = argsOf("git", "signIn")[0] ?? []
    expect(constraints).toEqual({ pins: { host: "github.com" }, requirements: [] })
    expect(movesOf("git")).toEqual(["Detecting", "SignedOut", "SigningIn", "Ready"])
  })

  it("chooses a lone target and stops at the next level that offers two, listing them under the one it chose", async () => {
    const levels = [
      { name: "provider", label: "Provider", chosen: "beforeSignIn" },
      GIT_INFO.levels[0]!,
    ] as const
    await withCloud(
      '<GitLogin id="git" />',
      {
        git: () => ({
          info: { ...GIT_INFO, levels },
          targets: (level) =>
            Effect.succeed(level === "provider" ? [{ id: "gitlab", name: "GitLab" }] : HOSTS),
          signIn: gitSignIn,
          env: Effect.succeed({ values: [], expiresAt: Option.none() }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", TOKEN_SIGN_IN)
          expect(yield* rb.until("git", "ChoosingTarget")).toEqual({
            _tag: "ChoosingTarget",
            level: levels[1],
            options: HOSTS,
            chosen: { provider: { id: "gitlab", name: "GitLab" } },
          })
          yield* rb.act("git", { _tag: "ChooseTarget", level: "host", id: "gitlab.com" })
          yield* rb.until("git", "Ready")
        }),
    )
    expect(argsOf("git", "targets")).toEqual([
      ["provider", Option.none(), Option.none()],
      ["host", Option.some("gitlab"), Option.none()],
    ])
    const [, , constraints] = argsOf("git", "signIn")[0] ?? []
    expect(constraints).toEqual({
      pins: { provider: "gitlab", host: "gitlab.com" },
      requirements: [],
    })
  })

  it("still asks at an optional level that offers one target, since none is a choice too", async () => {
    const optional = { ...GIT_INFO.levels[0]!, optional: true }
    await withCloud(
      '<GitLogin id="git" />',
      {
        git: () => ({
          info: { ...GIT_INFO, levels: [optional] },
          targets: () => Effect.succeed(HOSTS.slice(0, 1)),
          signIn: gitSignIn,
          env: Effect.succeed({ values: [], expiresAt: Option.none() }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", TOKEN_SIGN_IN)
          expect(yield* rb.until("git", "ChoosingTarget")).toMatchObject({
            level: optional,
            options: HOSTS.slice(0, 1),
          })
        }),
    )
    expect(argsOf("git", "signIn")).toEqual([])
  })

  it("stops a sign-in that is still polling", async () => {
    let stopped = false
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      {
        cloud: cloud({
          signIn: () =>
            Stream.concat(Stream.make(WAITING), Stream.never).pipe(
              Stream.ensuring(Effect.sync(() => (stopped = true))),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          yield* rb.until("cloud", "SigningIn")
          yield* rb.until("cloud", "SigningIn")
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(stopped).toBe(true)
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "cancelled" },
          })
        }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "signIn", "signOut"])
  })

  it("stops a sign-in in progress when the session closes", async () => {
    let stopped = false
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      {
        cloud: cloud({
          signIn: () => Stream.never.pipe(Stream.ensuring(Effect.sync(() => (stopped = true)))),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          yield* rb.until("cloud", "SigningIn")
        }),
    )
    expect(stopped).toBe(true)
  })

  it("says what it offers when an action names a method or target it does not", async () => {
    await withCloud(
      '<GitLogin id="git" />',
      { git: () => ({ info: GIT_INFO, targets: () => Effect.succeed(HOSTS) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          expect(yield* rb.act("git", { _tag: "SignIn", method: "oauth", fields: {} })).toEqual({
            _tag: "NotOffered",
            field: "method",
            value: "oauth",
            offered: ["token"],
          })
          yield* rb.act("git", { _tag: "SignIn", method: "token", fields: {} })
          yield* rb.until("git", "ChoosingTarget")
          expect(
            yield* rb.act("git", { _tag: "ChooseTarget", level: "host", id: "bitbucket.org" }),
          ).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: "bitbucket.org",
            offered: ["github.com", "gitlab.com"],
          })
          expect(yield* rb.act("git", { _tag: "ChooseTarget", level: "org", id: "acme" })).toEqual({
            _tag: "NotOffered",
            field: "level",
            value: "org",
            offered: ["host"],
          })
          expect(asCredential(yield* rb.view("git")).credential?._tag).toBe("ChoosingTarget")
        }),
    )
    expect(callsOf("git")).toEqual(["open", "describe", "targets"])
  })

  it("echoes the first 1,024 UTF-16 code units of a method, level or target it does not offer, then …", async () => {
    const long = `${"i".repeat(100)}${"x".repeat(1_000_000)}`
    const cut = `${"i".repeat(100)}${"x".repeat(1_024 - 100)}…`
    await withCloud(
      '<GitLogin id="git" />',
      { git: () => ({ info: GIT_INFO, targets: () => Effect.succeed(HOSTS) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          expect(yield* rb.act("git", { _tag: "SignIn", method: long, fields: {} })).toEqual({
            _tag: "NotOffered",
            field: "method",
            value: cut,
            offered: ["token"],
          })
          yield* rb.act("git", { _tag: "SignIn", method: "token", fields: {} })
          yield* rb.until("git", "ChoosingTarget")
          expect(
            yield* rb.act("git", { _tag: "ChooseTarget", level: "host", id: long }),
          ).toMatchObject({ _tag: "NotOffered", field: "id", value: cut })
          expect(
            yield* rb.act("git", { _tag: "ChooseTarget", level: long, id: "github.com" }),
          ).toMatchObject({ _tag: "NotOffered", field: "level", value: cut })
          expect(
            yield* rb.act("git", { _tag: "ChooseTarget", level: "host", id: "a\u202Eb\nc" }),
          ).toMatchObject({ value: "a<U+202E>b<U+000A>c" })
        }),
    )
  })

  // An emoji is two UTF-16 code units: a cut between them would echo half a character.
  it("cuts what a NotOffered echoes before a character past U+FFFF that the limit falls in", async () => {
    const long = `${"x".repeat(1_023)}${"😀".repeat(10)}`
    await withCloud(
      '<GitLogin id="git" />',
      { git: () => ({ info: GIT_INFO, targets: () => Effect.succeed(HOSTS) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          expect(yield* rb.act("git", { _tag: "SignIn", method: long, fields: {} })).toMatchObject({
            _tag: "NotOffered",
            value: `${"x".repeat(1_023)}…`,
          })
        }),
    )
  })

  it("leaves a provider's line room for each field of a method at the most a field may hold", () => {
    const widest = Math.max(...CLOUD_INFO.methods.map((method) => method.fields.length))
    expect(MAX_SIGN_IN_FIELD * widest).toBeLessThan(PLUGIN_LIMITS.maxLineBytes)
  })

  it("takes a sign-in's field of exactly 32,768 characters", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const fields = {
            accessKey: Redacted.make("AKIAFITS"),
            secretKey: Redacted.make("s".repeat(32_768)),
          }
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(callsOf("cloud")).toContain("signIn")
  })

  // A label a megabyte long would push the limit off the end of the message, which is cut at 2,000 characters.
  it("cuts the label of a sign-in's field in the message that names the limit, so the limit is always said", async () => {
    const label = "L".repeat(1_000_000)
    const info: ProviderInfo = {
      ...CLOUD_INFO,
      methods: CLOUD_INFO.methods.map((method) => ({
        ...method,
        fields: method.fields.map((field) =>
          field.name === "secretKey" ? { ...field, label } : field,
        ),
      })),
    }
    await withCloud('<CloudLogin id="cloud" detect={false} />', { cloud: cloud({ info }) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        const fields = {
          accessKey: Redacted.make("AKIAFITS"),
          secretKey: Redacted.make("s".repeat(40_000)),
        }
        yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })
        const state = yield* rb.until("cloud", "SignedOut")
        const message = state._tag === "SignedOut" ? (state.lastError?.message ?? "") : ""
        expect(message).toBe(
          `${"L".repeat(60)}… (40,000) is longer than 32,768 characters, the most a sign-in takes. Shorten it and sign in again.`,
        )
      }),
    )
  })

  // An emoji is two UTF-16 code units: counted in units, the limit would take half as many of them as of letters.
  it("counts a sign-in's field in characters: 32,768 emoji are taken", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const fields = {
            accessKey: Redacted.make("AKIAFITS"),
            secretKey: Redacted.make("😀".repeat(32_768)),
          }
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(callsOf("cloud")).toContain("signIn")
  })

  it("counts a sign-in's field in characters: 32,769 emoji are refused, naming the field and the limit", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const fields = {
            accessKey: Redacted.make("AKIAFITS"),
            secretKey: Redacted.make("😀".repeat(32_769)),
          }
          expect(yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })).toEqual({
            _tag: "Accepted",
          })
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state).toMatchObject({ lastError: { kind: "invalidParams" } })
          const message = state._tag === "SignedOut" ? (state.lastError?.message ?? "") : ""
          expect(message).toBe(
            "Secret key (32,769) is longer than 32,768 characters, the most a sign-in takes. Shorten it and sign in again.",
          )
        }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe"])
  })

  it("names each field of a sign-in that holds more than 32,768 characters, with its length, and none of their text", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const fields = {
            accessKey: Redacted.make(`KEY${"k".repeat(49_997)}`),
            secretKey: Redacted.make(`SECRET${"s".repeat(39_994)}`),
          }
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })
          const state = yield* rb.until("cloud", "SignedOut")
          const message = state._tag === "SignedOut" ? (state.lastError?.message ?? "") : ""
          expect(message).toBe(
            "Access key (50,000) and Secret key (40,000) are longer than 32,768 characters, the most a sign-in takes. Shorten them and sign in again.",
          )
          expect(message).not.toMatch(/KEY|SECRET/u)
        }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe"])
  })

  it("names at most five of the fields it refuses, then how many more, so the limit is always said", async () => {
    const refusal = (count: number) =>
      withCloud(
        '<CloudLogin id="cloud" detect={false} />',
        { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "SignedOut")
            const fields = Object.fromEntries(
              Array.from({ length: count }, (_, at) => [
                `f${at + 1}`,
                Redacted.make("x".repeat(33_000 + at)),
              ]),
            )
            yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })
            const state = yield* rb.until("cloud", "SignedOut")
            return state._tag === "SignedOut" ? (state.lastError?.message ?? "") : ""
          }),
      )
    const limit = "longer than 32,768 characters, the most a sign-in takes."
    expect(await refusal(3)).toBe(
      `f1 (33,000), f2 (33,001) and f3 (33,002) are ${limit} Shorten them and sign in again.`,
    )
    expect(await refusal(5)).toBe(
      `f1 (33,000), f2 (33,001), f3 (33,002), f4 (33,003) and f5 (33,004) are ${limit} Shorten them and sign in again.`,
    )
    expect(await refusal(6)).toBe(
      `f1 (33,000), f2 (33,001), f3 (33,002), f4 (33,003), f5 (33,004) and 1 more are ${limit} Shorten them and sign in again.`,
    )
    expect(await refusal(8)).toBe(
      `f1 (33,000), f2 (33,001), f3 (33,002), f4 (33,003), f5 (33,004) and 3 more are ${limit} Shorten them and sign in again.`,
    )
  })

  // Named in eight each: five names of 59 invisible characters and a digit make 2,500, past a message's 2,000.
  it("keeps the limit in the refusal whatever the fields are named: names of 59 invisible characters and a digit", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const fields = Object.fromEntries(
            Array.from({ length: 8 }, (_, at) => [
              `${"\u200B".repeat(59)}${at + 1}`,
              Redacted.make("x".repeat(33_000 + at)),
            ]),
          )
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })
          const state = yield* rb.until("cloud", "SignedOut")
          const message = state._tag === "SignedOut" ? (state.lastError?.message ?? "") : ""
          expect(message.length).toBeLessThan(MAX_PROVIDER_WORDS / 4)
          const name = `${"<U+200B>".repeat(7)}…`
          expect(message).toBe(
            `${name} (33,000), ${name} (33,001), ${name} (33,002), ${name} (33,003), ${name} (33,004) and 3 more are longer than 32,768 characters, the most a sign-in takes. Shorten them and sign in again.`,
          )
        }),
    )
  })

  it("refuses an action the block's state does not take, and changes nothing", async () => {
    await withCloud('<CloudLogin id="cloud" detect={false} />', { cloud: cloud() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "SignedOut")
        for (const action of [
          { _tag: "Confirm" },
          { _tag: "Decline" },
          { _tag: "Cancel" },
          { _tag: "ChooseTarget", level: "account", id: "111" },
          { _tag: "CheckAgain" },
          { _tag: "SignOut" },
        ] as const)
          expect(yield* rb.act("cloud", action)).toEqual({ _tag: "NotAllowed", state: "SignedOut" })
        expect((yield* rb.view("cloud")).actions).toEqual(["credential"])
      }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "SignedOut"])
  })

  it("takes only Cancel while signing in, and the sign-in goes on", async () => {
    let stopped = false
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      {
        cloud: cloud({
          signIn: () =>
            Stream.concat(Stream.make(WAITING), Stream.never).pipe(
              Stream.ensuring(Effect.sync(() => (stopped = true))),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          yield* rb.until("cloud", "SigningIn")
          yield* rb.until("cloud", "SigningIn")
          for (const action of [
            { _tag: "Confirm" },
            { _tag: "Decline" },
            { _tag: "SignIn", method: "sso", fields: {} },
            { _tag: "ChooseTarget", level: "account", id: "111" },
            { _tag: "CheckAgain" },
            { _tag: "SignOut" },
          ] as const)
            expect(yield* rb.act("cloud", action)).toEqual({
              _tag: "NotAllowed",
              state: "SigningIn",
            })
          expect(stopped).toBe(false)
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "SignedOut", "SigningIn", "SigningIn"])
    expect(callsOf("cloud")).toEqual(["open", "describe", "signIn"])
  })

  it("changes the target of a ready block at a level it does not pin", async () => {
    const roles = [
      { id: "Admin", name: "Admin" },
      { id: "ReadOnly", name: "ReadOnly" },
    ]
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      {
        cloud: cloud({
          detect: () => found(who("111")),
          targets: () => Effect.succeed(roles),
          select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: "222" }),
          ).toEqual({ _tag: "NotOffered", field: "level", value: "account", offered: ["role"] })
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: who("111", "ReadOnly"),
          })
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Gone" })
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "role" },
            options: roles,
            chosen: { account: { id: "111" } },
          })
          expect((yield* rb.outputs).cloud).toBeUndefined()
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "ReadOnly" }]])
  })
  it("keeps a Ready login whose provider refuses to list a level, and answers ListingFailed in the provider's words", async () => {
    const words = "There is no role to choose for these credentials: their targets are fixed."
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      {
        cloud: cloud({
          detect: () => found(who("111")),
          targets: () => Effect.fail(credentialError("invalidParams", words)),
          select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }),
          ).toEqual({ _tag: "ListingFailed", level: "role", message: words })
          expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: who("111"),
          })
          expect((yield* rb.outputs).cloud).toBeDefined()
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
    expect(argsOf("cloud", "select")).toEqual([])
  })

  describe("a target typed at a level that takes one", () => {
    const TYPED_HOST = {
      name: "host",
      label: "Host",
      chosen: "beforeSignIn",
      typed: { label: "Other instance…", placeholder: "git.example.com" },
    } as const
    const NOT_A_HOST = "That is not a host, such as git.example.com."

    const typedGit =
      (check: (typed: string) => Effect.Effect<ReadonlyArray<Target>, CredentialError>) =>
      (): ScriptedProvider => ({
        info: { ...GIT_INFO, levels: [TYPED_HOST] },
        targets: (_level, _parent, typed) =>
          Option.match(typed, { onNone: () => Effect.succeed(HOSTS), onSome: check }),
        signIn: gitSignIn,
        env: Effect.succeed({ values: [], expiresAt: Option.none() }),
      })
    const hostOf = (typed: string) =>
      Effect.succeed([{ id: `https://${typed.toLowerCase()}`, name: typed.toLowerCase() }])
    const choose = (id: string) => ({ _tag: "ChooseTarget", level: "host", id }) as const

    it("asks the provider about an id the level does not list, and signs in to the one target it names", async () => {
      await withCloud('<GitLogin id="git" />', { git: typedGit(hostOf) }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", TOKEN_SIGN_IN)
          expect(yield* rb.until("git", "ChoosingTarget")).toMatchObject({
            level: TYPED_HOST,
            options: HOSTS,
          })
          expect(yield* rb.act("git", choose("Git.Example.com"))).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("git", "Ready")).toMatchObject({
            identity: { targets: { host: { id: "https://git.example.com" } } },
          })
        }),
      )
      expect(argsOf("git", "targets")).toEqual([
        ["host", Option.none(), Option.none()],
        ["host", Option.none(), Option.some("Git.Example.com")],
      ])
      const [, fields, constraints] = argsOf("git", "signIn")[0] ?? []
      expect(Redacted.value((fields as Record<string, Redacted.Redacted<string>>).token!)).toBe(
        "glpat-SECRET",
      )
      expect(constraints).toEqual({ pins: { host: "https://git.example.com" }, requirements: [] })
    })

    it("still asks at a level that offers one target, since one typed is a choice too", async () => {
      await withCloud(
        '<GitLogin id="git" />',
        {
          git: () => ({
            ...typedGit(hostOf)(),
            targets: (_level, _parent, typed) =>
              Option.isNone(typed) ? Effect.succeed(HOSTS.slice(0, 1)) : hostOf(typed.value),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            yield* rb.act("git", TOKEN_SIGN_IN)
            expect(yield* rb.until("git", "ChoosingTarget")).toMatchObject({
              level: TYPED_HOST,
              options: HOSTS.slice(0, 1),
            })
            yield* rb.act("git", choose("git.example.com"))
            expect(yield* rb.until("git", "Ready")).toMatchObject({
              identity: { targets: { host: { id: "https://git.example.com" } } },
            })
          }),
      )
    })

    it("chooses an id the level lists as listed, asking the provider nothing more", async () => {
      await withCloud(
        '<GitLogin id="git" />',
        { git: typedGit(() => Effect.die(new Error("a listed id was typed"))) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            yield* rb.act("git", TOKEN_SIGN_IN)
            yield* rb.until("git", "ChoosingTarget")
            expect(yield* rb.act("git", choose("gitlab.com"))).toEqual({ _tag: "Accepted" })
            yield* rb.until("git", "Ready")
          }),
      )
      expect(argsOf("git", "targets")).toEqual([["host", Option.none(), Option.none()]])
    })

    it.each([
      ["invalidParams", NOT_A_HOST],
      ["providerFailed", "The instance did not answer."],
    ] as const)(
      "refuses an id the provider fails with %s for, in its words, and the block stays where it was",
      async (kind, message) => {
        await withCloud(
          '<GitLogin id="git" />',
          { git: typedGit(() => Effect.fail(credentialError(kind, message))) },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("git", "SignedOut")
              yield* rb.act("git", TOKEN_SIGN_IN)
              const choosing = yield* rb.until("git", "ChoosingTarget")
              expect(yield* rb.act("git", choose("not a host"))).toEqual({
                _tag: "NotOffered",
                field: "id",
                value: null,
                offered: ["github.com", "gitlab.com"],
                message,
              })
              expect(asCredential(yield* rb.view("git")).credential).toEqual(choosing)
              yield* rb.act("git", choose("gitlab.com"))
              yield* rb.until("git", "Ready")
            }),
        )
        expect(argsOf("git", "signIn").map(([, , constraints]) => constraints)).toEqual([
          { pins: { host: "gitlab.com" }, requirements: [] },
        ])
        expect(movesOf("git")).toEqual([
          "Detecting",
          "SignedOut",
          "SigningIn",
          "ChoosingTarget",
          "SigningIn",
          "Ready",
        ])
      },
    )

    it("gives the provider's words for an id it refuses before sign-in redacted of its environment's secrets, cut and marked", async () => {
      const TOKEN = "ghp-typed-SECRET-0042"
      let acted: unknown
      await withCloud(
        '<GitLogin id="git" />',
        {
          git: typedGit(() =>
            Effect.fail(
              credentialError("providerFailed", `Refused ${TOKEN}\u202e ${"x".repeat(1_048_000)}`),
            ),
          ),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            yield* rb.act("git", TOKEN_SIGN_IN)
            yield* rb.until("git", "ChoosingTarget")
            acted = yield* rb.act("git", choose("not a host"))
          }),
        { processEnvironment: { GITHUB_TOKEN: TOKEN } },
      )
      const message =
        acted !== null && typeof acted === "object" && "message" in acted
          ? String(acted.message)
          : ""
      expect(message.startsWith("Refused [REDACTED][U+202E] xxx")).toBe(true)
      expect(message.length).toBe(MAX_PROVIDER_WORDS + "[U+202E]".length - 1)
    })

    it.each(["AWS_SECRET_ACCESS_KEY", "RUNBOOK_DEPLOY_TOKEN"])(
      "takes the value of %s out of the provider's words for an id it refuses before sign-in",
      async (name) => {
        const SECRET = "fake-entry-SECRET-0042"
        let acted: unknown
        await withCloud(
          '<GitLogin id="git" />',
          {
            git: typedGit(() =>
              Effect.fail(credentialError("providerFailed", `Refused with ${SECRET}.`)),
            ),
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("git", "SignedOut")
              yield* rb.act("git", TOKEN_SIGN_IN)
              yield* rb.until("git", "ChoosingTarget")
              acted = yield* rb.act("git", choose("not a host"))
            }),
          { processEnvironment: { [name]: SECRET } },
        )
        expect(acted).toMatchObject({ _tag: "NotOffered", message: "Refused with [REDACTED]." })
      },
    )

    it("leaves a defect in the provider's check a defect: the id is not answered as refused, and the block stays where it was", async () => {
      await withCloud(
        '<GitLogin id="git" />',
        { git: typedGit(() => Effect.die(new Error("the check broke"))) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            yield* rb.act("git", TOKEN_SIGN_IN)
            const choosing = yield* rb.until("git", "ChoosingTarget")
            const acted = yield* Effect.exit(rb.act("git", choose("git.example.com")))
            expect(Exit.isFailure(acted) && Cause.hasDies(acted.cause)).toBe(true)
            expect(asCredential(yield* rb.view("git")).credential).toEqual(choosing)
          }),
      )
      expect(argsOf("git", "signIn")).toEqual([])
    })

    it.each([[[]], [HOSTS]] as const)(
      "refuses an id the provider answers with %j for, saying it is not one target",
      async (answer) => {
        await withCloud(
          '<GitLogin id="git" />',
          { git: typedGit(() => Effect.succeed(answer)) },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("git", "SignedOut")
              yield* rb.act("git", TOKEN_SIGN_IN)
              yield* rb.until("git", "ChoosingTarget")
              expect(yield* rb.act("git", choose("git.example.com"))).toEqual({
                _tag: "NotOffered",
                field: "id",
                value: null,
                offered: ["github.com", "gitlab.com"],
                message: `The provider answered with ${answer.length} targets for it, not one.`,
              })
              expect(asCredential(yield* rb.view("git")).credential?._tag).toBe("ChoosingTarget")
            }),
        )
        expect(argsOf("git", "signIn")).toEqual([])
      },
    )

    it("refuses an id of more code points than the wire takes before asking the provider, and asks about one of as many", async () => {
      const decodes = (typed: string) =>
        Exit.isSuccess(Schema.decodeUnknownExit(TargetsParams)({ level: "host", typed }))
      expect([
        decodes("a".repeat(MAX_TYPED_TARGET)),
        decodes("a".repeat(MAX_TYPED_TARGET + 1)),
      ]).toEqual([true, false])
      const astral = "😀".repeat(MAX_TYPED_TARGET)
      const over = "a".repeat(MAX_TYPED_TARGET + 1)
      await withCloud('<GitLogin id="git" />', { git: typedGit(hostOf) }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", TOKEN_SIGN_IN)
          yield* rb.until("git", "ChoosingTarget")
          expect(yield* rb.act("git", choose(over))).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["github.com", "gitlab.com"],
            message: `What is typed for Host is at most ${MAX_TYPED_TARGET} characters.`,
          })
          // Half of an astral character: no UTF-8 encodes it, so the plugin would get U+FFFD.
          expect(yield* rb.act("git", choose("git.example.com\uD83D"))).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["github.com", "gitlab.com"],
            message: "What is typed for Host holds a broken character: type it again.",
          })
          expect(yield* rb.act("git", choose(astral))).toEqual({ _tag: "Accepted" })
          yield* rb.until("git", "Ready")
        }),
      )
      expect(argsOf("git", "targets").map(([, , typed]) => typed)).toEqual([
        Option.none(),
        Option.some(astral),
      ])
    })

    it("gives up on a provider that does not answer about a typed id, as on any call, and refuses it", async () => {
      const asked = Effect.runSync(Deferred.make<void>())
      let answered: ActResult | undefined
      await withCloud(
        '<GitLogin id="git" />',
        { git: typedGit(() => Effect.andThen(Deferred.succeed(asked, undefined), Effect.never)) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            yield* rb.act("git", TOKEN_SIGN_IN)
            yield* rb.until("git", "ChoosingTarget")
            const acting = yield* Effect.forkChild(
              Effect.tap(rb.act("git", choose("git.example.com")), (result) =>
                Effect.sync(() => (answered = result)),
              ),
            )
            yield* Deferred.await(asked)
            yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS - 1)
            expect(answered).toBeUndefined()
            yield* TestClock.adjust(1)
            expect(yield* Fiber.join(acting)).toEqual({
              _tag: "NotOffered",
              field: "id",
              value: null,
              offered: ["github.com", "gitlab.com"],
              message: "The credential provider did not answer.",
            })
            expect(asCredential(yield* rb.view("git")).credential?._tag).toBe("ChoosingTarget")
          }),
        { testClock: true },
      )
    })

    describe("at a ready block's level after sign-in", () => {
      const TYPED_ROLE = {
        name: "role",
        label: "Role",
        chosen: "afterSignIn",
        typed: { label: "Other role…" },
      } as const
      const ROLES = [
        { id: "Admin", name: "Admin" },
        { id: "ReadOnly", name: "ReadOnly" },
      ]
      const typedCloud = (
        check: (typed: string) => Effect.Effect<ReadonlyArray<Target>, CredentialError>,
        script: Partial<ScriptedProvider> = {},
      ) =>
        cloud({
          info: { ...CLOUD_INFO, levels: [CLOUD_INFO.levels[0]!, TYPED_ROLE] },
          detect: () => found(who("111")),
          targets: (_level, _parent, typed) =>
            Option.match(typed, { onNone: () => Effect.succeed(ROLES), onSome: check }),
          select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
          ...script,
        })
      const role = (id: string) => ({ _tag: "ChooseTarget", level: "role", id }) as const

      it("changes to the one target the provider names for an id the level does not list, by the provider's id", async () => {
        await withCloud(
          '<CloudLogin id="cloud" account="111" />',
          {
            cloud: typedCloud((typed) =>
              Effect.succeed([{ id: `roles/${typed.toLowerCase()}`, name: `${typed} role` }]),
            ),
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "Ready")
              expect(yield* rb.act("cloud", role("Custom"))).toEqual({ _tag: "Accepted" })
              expect(yield* rb.until("cloud", "Ready")).toMatchObject({
                identity: who("111", "roles/custom"),
              })
              expect(yield* rb.act("cloud", role("ReadOnly"))).toEqual({ _tag: "Accepted" })
              expect(yield* rb.until("cloud", "Ready")).toMatchObject({
                identity: who("111", "ReadOnly"),
              })
            }),
        )
        expect(argsOf("cloud", "targets")).toEqual([
          ["role", Option.some("111"), Option.none()],
          ["role", Option.some("111"), Option.some("Custom")],
          ["role", Option.some("111"), Option.none()],
        ])
        expect(argsOf("cloud", "select")).toEqual([
          [{ account: "111", role: "roles/custom" }],
          [{ account: "111", role: "ReadOnly" }],
        ])
      })

      it("refuses an id of more code points than the wire takes, or with a lone surrogate, before anything is asked", async () => {
        await withCloud(
          '<CloudLogin id="cloud" account="111" />',
          { cloud: typedCloud((typed) => Effect.succeed([{ id: typed, name: typed }])) },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "Ready")
              expect(yield* rb.act("cloud", role("a".repeat(MAX_TYPED_TARGET + 1)))).toEqual({
                _tag: "NotOffered",
                field: "id",
                value: null,
                offered: [],
                message: `What is typed for Role is at most ${MAX_TYPED_TARGET} characters.`,
              })
              expect(yield* rb.act("cloud", role("Custom\uDC00"))).toEqual({
                _tag: "NotOffered",
                field: "id",
                value: null,
                offered: [],
                message: "What is typed for Role holds a broken character: type it again.",
              })
              expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
            }),
        )
        expect(callsOf("cloud").filter((method) => method === "targets")).toEqual([])
      })

      it.each([
        [
          "the level's listing fails",
          {
            targets: () =>
              Effect.fail(credentialError("providerFailed", "Not listed: fake-entry-SECRET-0042.")),
          },
          "Not listed: [REDACTED].",
        ],
        ["the typed id is refused", {}, "Refused with [REDACTED]."],
      ] as const)(
        "takes the entry point's secrets out of the provider's words when %s, staying Ready",
        async (_case, script, message) => {
          let answered: ActResult | undefined
          await withCloud(
            '<CloudLogin id="cloud" account="111" />',
            {
              cloud: typedCloud(
                () =>
                  Effect.fail(
                    credentialError("providerFailed", "Refused with fake-entry-SECRET-0042."),
                  ),
                script,
              ),
            },
            (rb) =>
              Effect.gen(function* () {
                yield* rb.until("cloud", "Ready")
                answered = yield* rb.act("cloud", role("Custom"))
                expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
              }),
            { processEnvironment: { AWS_SECRET_ACCESS_KEY: "fake-entry-SECRET-0042" } },
          )
          expect(answered).toMatchObject({
            _tag: _case === "the level's listing fails" ? "ListingFailed" : "NotOffered",
            message,
          })
        },
      )

      it("gives up on a provider that does not list the level, as on any call, and says so, staying Ready", async () => {
        const asked = Effect.runSync(Deferred.make<void>())
        let answered: ActResult | undefined
        await withCloud(
          '<CloudLogin id="cloud" account="111" />',
          {
            cloud: typedCloud(() => Effect.succeed(ROLES), {
              targets: () => Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
            }),
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "Ready")
              const acting = yield* Effect.forkChild(
                Effect.tap(rb.act("cloud", role("Custom")), (result) =>
                  Effect.sync(() => (answered = result)),
                ),
              )
              yield* Deferred.await(asked)
              yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS - 1)
              expect(answered).toBeUndefined()
              yield* TestClock.adjust(1)
              expect(yield* Fiber.join(acting)).toEqual({
                _tag: "ListingFailed",
                level: "role",
                message: "The credential provider did not answer.",
              })
              expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
            }),
          { testClock: true },
        )
        expect(argsOf("cloud", "select")).toEqual([])
      })

      it("refuses a choice while a run reads the block's values, and leaves the run to get them", async () => {
        const reading = Effect.runSync(Deferred.make<void>())
        const give = Effect.runSync(Deferred.make<void>())
        let envs = 0
        await withCloud(
          runbookOf('<CloudLogin id="cloud" account="111" />', DEPLOY),
          {
            cloud: typedCloud(
              () => Effect.fail(credentialError("invalidParams", "No role Nope.")),
              {
                env: Effect.suspend(() =>
                  envs++ === 0
                    ? Effect.succeed(cloudEnv("tok-SECRET"))
                    : Effect.andThen(
                        Deferred.succeed(reading, undefined),
                        Effect.as(Deferred.await(give), cloudEnv("tok-SECRET")),
                      ),
                ),
              },
            ),
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "Ready")
              const running = yield* Effect.forkChild(rb.run("deploy"))
              yield* Deferred.await(reading)
              expect(yield* rb.act("cloud", role("Nope"))).toEqual({
                _tag: "InUse",
                by: [blockId("deploy")],
              })
              yield* Deferred.succeed(give, undefined)
              expect(yield* Fiber.join(running)).toEqual(done)
              expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-SECRET" })
              expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
            }),
        )
        expect(argsOf("cloud", "select")).toEqual([])
      })

      it.each([
        [
          "the provider refuses",
          { check: () => Effect.fail(credentialError("invalidParams", "No role Nope.")) },
          {
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["Admin", "ReadOnly"],
            message: "No role Nope.",
          },
        ],
        [
          "the provider cannot list the level",
          {
            check: () => Effect.succeed(ROLES),
            targets: () => Effect.fail(credentialError("providerFailed", "The list failed.")),
          },
          { _tag: "ListingFailed", level: "role", message: "The list failed." },
        ],
      ] as const)(
        "refuses an id %s and stays Ready, its values kept, watching its expiry",
        async (_, { check, ...script }, answer) => {
          await withCloud(
            '<CloudLogin id="cloud" account="111" />',
            { cloud: typedCloud(check, { ...script, env: expiring(60) }) },
            (rb) =>
              Effect.gen(function* () {
                yield* rb.until("cloud", "Ready")
                expect(yield* rb.act("cloud", role("Nope"))).toEqual(answer)
                expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
                  _tag: "Ready",
                  identity: who("111"),
                })
                expect((yield* rb.outputs).cloud).toBeDefined()
                yield* TestClock.adjust(55 * MINUTE)
                yield* rb.until("cloud", "Expired")
              }),
            { testClock: true },
          )
          expect(argsOf("cloud", "select")).toEqual([])
          expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Expired"])
        },
      )

      describe("the provider's words in a refusal", () => {
        const TOKEN = "tok-typed-SECRET-0042"
        const HOSTILE = `Refused ${TOKEN}\u202e ${"x".repeat(1_048_000)}\u001b`
        it.each([
          ["its check", { check: () => Effect.fail(credentialError("invalidParams", HOSTILE)) }],
          [
            "its listing",
            {
              check: () => Effect.succeed(ROLES),
              targets: () => Effect.fail(credentialError("providerFailed", HOSTILE)),
            },
          ],
        ] as const)(
          "are redacted of its environment's secrets, cut and marked when %s refuses an id",
          async (label, { check, ...script }) => {
            let acted: unknown
            await withCloud(
              '<CloudLogin id="cloud" account="111" />',
              { cloud: typedCloud(check, script) },
              (rb) =>
                Effect.gen(function* () {
                  yield* rb.until("cloud", "Ready")
                  acted = yield* rb.act("cloud", role("Nope"))
                }),
              { processEnvironment: { CLOUD_TOKEN: TOKEN } },
            )
            expect(acted).toMatchObject(
              label === "its check"
                ? { _tag: "NotOffered", field: "id", value: null }
                : { _tag: "ListingFailed", level: "role" },
            )
            const message =
              acted !== null && typeof acted === "object" && "message" in acted
                ? String(acted.message)
                : ""
            expect(message.startsWith("Refused [REDACTED][U+202E] xxx")).toBe(true)
            expect(message.length).toBe(MAX_PROVIDER_WORDS + "[U+202E]".length - 1)
            expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u)
          },
        )
      })

      it.each([
        ["the provider's check", { check: () => Effect.die(new Error("the check broke")) }],
        [
          "the provider's listing",
          {
            check: () => Effect.succeed(ROLES),
            targets: () => Effect.die(new Error("the listing broke")),
          },
        ],
      ] as const)(
        "leaves a defect in %s a defect: the id is not answered as refused, nothing is selected, and the block is Expired on time",
        async (_, { check, ...script }) => {
          await withCloud(
            '<CloudLogin id="cloud" account="111" />',
            { cloud: typedCloud(check, { ...script, env: expiring(60) }) },
            (rb) =>
              Effect.gen(function* () {
                yield* rb.until("cloud", "Ready")
                const acted = yield* Effect.exit(rb.act("cloud", role("Nope")))
                expect(Exit.isFailure(acted) && Cause.hasDies(acted.cause)).toBe(true)
                yield* TestClock.adjust(55 * MINUTE - 1)
                expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
                yield* TestClock.adjust(1)
                yield* rb.until("cloud", "Expired")
              }),
            { testClock: true },
          )
          expect(argsOf("cloud", "select")).toEqual([])
          expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Expired"])
        },
      )

      it("is Expired on time after an action interrupted while the provider checks an id", async () => {
        const asked = Effect.runSync(Deferred.make<void>())
        await withCloud(
          '<CloudLogin id="cloud" account="111" />',
          {
            cloud: typedCloud(
              () => Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
              {
                env: expiring(60),
              },
            ),
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "Ready")
              const acting = yield* Effect.forkChild(rb.act("cloud", role("Custom")))
              yield* Deferred.await(asked)
              yield* Fiber.interrupt(acting)
              yield* TestClock.adjust(55 * MINUTE - 1)
              expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
              yield* TestClock.adjust(1)
              yield* rb.until("cloud", "Expired")
            }),
          { testClock: true },
        )
        expect(argsOf("cloud", "select")).toEqual([])
        expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Expired"])
      })
    })

    it.each([
      ["Ready", who("111")],
      ["ChoosingTarget", { ...who("111"), targets: { account: who("111").targets.account! } }],
    ] as const)(
      "takes nothing the provider answers once the block started over, from %s",
      async (from, identity) => {
        const asked = Effect.runSync(Deferred.make<void>())
        const answer = Effect.runSync(Deferred.make<void>())
        const typedRole: Level = {
          name: "role",
          label: "Role",
          chosen: "afterSignIn",
          typed: { label: "Other role…" },
        }
        await withCloud(
          runbookOf(
            '<CloudLogin id="first" account="111" role="Admin" />',
            '<CloudLogin id="second" account="{{ .outputs.first.account }}" />',
          ),
          {
            cloud: (config) =>
              blockOfStateDir(config.stateDir) === "first"
                ? { info: CLOUD_INFO, detect: () => found(who("111")), env: expiring(6) }
                : {
                    info: { ...CLOUD_INFO, levels: [CLOUD_INFO.levels[0]!, typedRole] },
                    detect: () => found(identity),
                    targets: (_level, _parent, typed) =>
                      Option.isNone(typed)
                        ? Effect.succeed([{ id: "Admin", name: "Admin" }])
                        : Effect.andThen(
                            Deferred.succeed(asked, undefined),
                            Effect.as(Deferred.await(answer), [
                              { id: typed.value, name: typed.value },
                            ]),
                          ),
                    select: (targets) => Effect.succeed(who("111", targets.role)),
                    env: Effect.succeed(cloudEnv("tok-SECRET")),
                  },
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("first", "Ready")
              yield* rb.until("second", from)
              const acting = yield* Effect.forkChild(
                rb.act("second", { _tag: "ChooseTarget", level: "role", id: "Custom" }),
              )
              yield* Deferred.await(asked)
              yield* TestClock.adjust(MINUTE)
              yield* rb.until("first", "Expired")
              yield* Deferred.succeed(answer, undefined)
              expect(yield* Fiber.join(acting)).toEqual({ _tag: "NotAllowed", state: "Blocked" })
              expect(asCredential(yield* rb.view("second")).credential).toBeUndefined()
            }),
          { testClock: true },
        )
        expect(argsOf("second", "select")).toEqual([])
        expect(movesOf("second")).toEqual(["Detecting", from])
      },
    )
  })
})

describe("a level the sign-in form asks (its request's level's `look`)", () => {
  const FORM_HOST = {
    name: "host",
    label: "Host",
    chosen: "beforeSignIn",
    typed: { label: "Other instance…", placeholder: "git.example.com" },
  } as const
  const SIGN_IN = {
    _tag: "SignIn",
    method: "token",
    fields: { token: Redacted.make("glpat-SECRET") },
  } as const
  const signInAt = (host: string) => ({ ...SIGN_IN, targets: { host } })
  const typedAt = (host: string) => ({ ...SIGN_IN, typed: { host } })
  const FORM_BLOCK = '<GitLogin id="git" detect form />'

  const PROVIDER_LEVEL = { name: "provider", label: "Provider", chosen: "beforeSignIn" } as const

  const gitAt =
    (signedInWhen: Effect.Effect<void> = Effect.void) =>
    (_method: string, _fields: unknown, { pins }: { readonly pins: Record<string, string> }) =>
      Stream.fromEffect(
        Effect.as(
          signedInWhen,
          signedIn({
            principal: "octocat",
            kind: "user",
            method: "token",
            targets: Object.fromEntries(
              Object.entries(pins).map(([level, id]) => [level, { id, name: id }] as const),
            ),
          }),
        ),
      )

  const formGit =
    (listed: () => ReadonlyArray<Target> = () => HOSTS, script: Partial<ScriptedProvider> = {}) =>
    (): ScriptedProvider => ({
      info: { ...GIT_INFO, levels: [FORM_HOST] },
      targets: (_level, _parent, typed) =>
        Option.match(typed, {
          onNone: () => Effect.sync(listed),
          onSome: (text) =>
            text.startsWith("http://")
              ? Effect.fail(
                  credentialError(
                    "invalidParams",
                    "Runbooks sends a typed host's token only over https://.",
                  ),
                )
              : Effect.succeed([{ id: `https://${text.toLowerCase()}`, name: text.toLowerCase() }]),
        }),
      signIn: gitAt(),
      env: Effect.succeed({ values: [], expiresAt: Option.none() }),
      ...script,
    })

  it("lists the targets at the host level its form asks, with the block's words, when nothing is found", async () => {
    await withCloud(FORM_BLOCK, { git: formGit() }, (rb) =>
      Effect.gen(function* () {
        const signedOut = yield* rb.until("git", "SignedOut")
        expect(signedOut).toMatchObject({
          nothingFound: true,
          nothingFoundHint: "Sign in below, or set GIT_TOKEN.",
          choices: [
            {
              level: FORM_HOST,
              look: {
                label: "Git host",
                typed: { label: "Instance URL", placeholder: "https://git.example.com" },
              },
              options: HOSTS,
            },
          ],
        })
        const help =
          signedOut._tag === "SignedOut" ? signedOut.choices?.[0]?.look.typed?.help : undefined
        expect(JSON.stringify(help)).toContain("Leave blank for the host chosen above.")
      }),
    )
    expect(argsOf("git", "targets")).toEqual([["host", Option.none(), Option.none()]])
  })

  it("lists the form's targets in a block that looks in no source, which offers to sign in and says nothing of finding none", async () => {
    await withCloud('<GitLogin id="git" form />', { git: formGit() }, (rb) =>
      Effect.gen(function* () {
        const signedOut = yield* rb.until("git", "SignedOut")
        expect(signedOut).toMatchObject({ choices: [{ level: FORM_HOST, options: HOSTS }] })
        expect(signedOut).not.toHaveProperty("nothingFound")
        expect((yield* credentialOf(rb, "git")).credentialActions).toEqual(["SignIn"])
      }),
    )
  })

  it("asks no level in the form that the block pins or gives no look for, that is chosen after sign-in, or that follows a level it does not pin", async () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<Level>]> = [
      ['<GitLogin id="git" detect form host="gitlab.com" />', [FORM_HOST]],
      ['<GitLogin id="git" detect />', [FORM_HOST]],
      [FORM_BLOCK, [{ ...FORM_HOST, chosen: "afterSignIn" }]],
      [FORM_BLOCK, [PROVIDER_LEVEL, FORM_HOST]],
    ]
    const asked: Array<unknown> = []
    for (const [runbook, levels] of cases)
      await withCloud(
        runbook,
        { git: formGit(undefined, { info: { ...GIT_INFO, levels } }) },
        (rb) =>
          Effect.gen(function* () {
            const signedOut = yield* rb.until("git", "SignedOut")
            asked.push(signedOut._tag === "SignedOut" ? (signedOut.choices ?? "none") : "moved")
            expect(argsOf("git", "targets")).toEqual([])
          }),
      )
    expect(asked).toEqual(["none", "none", "none", "none"])
  })

  it("lists a level's targets under the level before it, which the block pins, and signs in at both", async () => {
    await withCloud(
      '<GitLogin id="git" detect form provider="gitlab" />',
      { git: formGit(undefined, { info: { ...GIT_INFO, levels: [PROVIDER_LEVEL, FORM_HOST] } }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({
            choices: [{ level: FORM_HOST, options: HOSTS }],
          })
          yield* rb.act("git", signInAt("gitlab.com"))
          yield* rb.until("git", "Ready")
        }),
    )
    expect(argsOf("git", "targets")).toEqual([["host", Option.some("gitlab"), Option.none()]])
    expect(argsOf("git", "signIn")[0]?.[2]).toEqual({
      pins: { provider: "gitlab", host: "gitlab.com" },
      requirements: [],
    })
  })

  it("gives a level its label alone, with no field for a typed target, when the level takes none", async () => {
    const HOST = { name: "host", label: "Host", chosen: "beforeSignIn" } as const
    await withCloud(
      FORM_BLOCK,
      { git: formGit(undefined, { info: { ...GIT_INFO, levels: [HOST] } }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({
            choices: [{ level: HOST, look: { label: "Git host" }, options: HOSTS }],
          })
          const view = asCredential(yield* rb.view("git")).credential
          expect(view?._tag === "SignedOut" ? view.choices?.[0]?.look : undefined).toEqual({
            label: "Git host",
          })
        }),
    )
  })

  it("gives a level that takes a typed target its label alone when the block gives no field for one", async () => {
    await withCloud('<GitLogin id="git" detect form plainLook />', { git: formGit() }, (rb) =>
      Effect.gen(function* () {
        const signedOut = yield* rb.until("git", "SignedOut")
        expect(signedOut._tag === "SignedOut" ? signedOut.choices : undefined).toEqual([
          { level: FORM_HOST, look: { label: "Git host" }, options: HOSTS },
        ])
      }),
    )
  })

  it("leaves a level whose listing fails to be asked once the sign-in starts, as it would be with no look", async () => {
    let listings = 0
    await withCloud(
      FORM_BLOCK,
      {
        git: formGit(undefined, {
          targets: () =>
            listings++ === 0
              ? Effect.fail(credentialError("network", "The host did not answer."))
              : Effect.succeed(HOSTS),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          const signedOut = yield* rb.until("git", "SignedOut")
          expect(signedOut).toMatchObject({ nothingFound: true })
          expect(signedOut._tag === "SignedOut" ? signedOut.choices : "moved").toBeUndefined()
          yield* rb.act("git", SIGN_IN)
          expect(yield* rb.until("git", "ChoosingTarget")).toMatchObject({
            level: FORM_HOST,
            options: HOSTS,
          })
        }),
    )
  })

  it("still lists the form's targets when detection fails, as when it finds nothing, so the person can pick a host to sign in at", async () => {
    const refusal = credentialError(
      "notSignedIn",
      "It checks at most 5 hosts for a provider in a source, counting the default host, so it didn't check 4.",
    )
    await withCloud(
      FORM_BLOCK,
      { git: formGit(undefined, { detect: () => Effect.fail(refusal) }) },
      (rb) =>
        Effect.gen(function* () {
          const signedOut = yield* rb.until("git", "SignedOut")
          expect(signedOut).toMatchObject({
            lastError: { kind: "notSignedIn" },
            choices: [
              { level: FORM_HOST, look: { typed: { label: "Instance URL" } }, options: HOSTS },
            ],
          })
          expect(signedOut._tag === "SignedOut" ? signedOut.lastError?.message : "moved").toBe(
            refusal.message,
          )
          expect(signedOut._tag === "SignedOut" ? signedOut.nothingFound : "moved").toBeUndefined()
          expect(yield* rb.act("git", signInAt("gitlab.com"))).toEqual({ _tag: "Accepted" })
          yield* rb.until("git", "Ready")
        }),
    )
    expect(argsOf("git", "targets")).toEqual([["host", Option.none(), Option.none()]])
  })

  it("lists the form's targets again when a Check again's detection fails", async () => {
    const lists = [HOSTS.slice(0, 1), HOSTS]
    let listings = 0
    let detections = 0
    await withCloud(
      FORM_BLOCK,
      {
        git: formGit(() => lists[Math.min(listings++, 1)]!, {
          detect: () =>
            detections++ === 0
              ? Effect.succeed(Option.none())
              : Effect.fail(credentialError("notSignedIn", "A host refused its token.")),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({
            choices: [{ options: HOSTS.slice(0, 1) }],
          })
          yield* rb.act("git", { _tag: "CheckAgain" })
          yield* rb.until("git", "Detecting")
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({
            lastError: { kind: "notSignedIn" },
            choices: [{ options: HOSTS }],
          })
        }),
    )
  })

  it("signs in at the host the form chose, asking for no target after", async () => {
    await withCloud(FORM_BLOCK, { git: formGit() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        expect(yield* rb.act("git", signInAt("gitlab.com"))).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("git", "Ready")).toMatchObject({
          identity: { targets: { host: { id: "gitlab.com" } } },
        })
      }),
    )
    expect(movesOf("git")).toEqual(["Detecting", "SignedOut", "SigningIn", "Ready"])
    expect(argsOf("git", "targets")).toHaveLength(1)
    const [, fields, constraints] = argsOf("git", "signIn")[0] ?? []
    expect(Redacted.value((fields as Record<string, Redacted.Redacted<string>>).token!)).toBe(
      "glpat-SECRET",
    )
    expect(constraints).toEqual({ pins: { host: "gitlab.com" }, requirements: [] })
  })

  it("checks a host the person typed in the form before the sign-in starts, and signs in to the one the provider names", async () => {
    await withCloud(FORM_BLOCK, { git: formGit() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        expect(yield* rb.act("git", typedAt("Git.Example.com"))).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("git", "Ready")).toMatchObject({
          identity: { targets: { host: { id: "https://git.example.com" } } },
        })
      }),
    )
    expect(argsOf("git", "targets")).toEqual([
      ["host", Option.none(), Option.none()],
      ["host", Option.none(), Option.some("Git.Example.com")],
    ])
    expect(argsOf("git", "signIn")[0]?.[2]).toEqual({
      pins: { host: "https://git.example.com" },
      requirements: [],
    })
  })

  it("refuses a typed host the provider refuses, an agent's typed host, and a level the form does not ask, staying signed out", async () => {
    const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      Effect.provideService(command, Caller, { origin: "agent" })
    await withCloud(
      FORM_BLOCK,
      { git: formGit() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          expect(yield* rb.act("git", typedAt("http://git.example.com"))).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["github.com", "gitlab.com"],
            message: "Runbooks sends a typed host's token only over https://.",
          })
          expect(yield* asAgent(rb.act("git", typedAt("git.example.com")))).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["github.com", "gitlab.com"],
            message:
              "Host: only the person types one the block does not list, in the window. Choose one it lists.",
          })
          for (const action of [
            { ...SIGN_IN, targets: { org: "acme" } },
            { ...SIGN_IN, typed: { org: "acme" } },
          ])
            expect(yield* rb.act("git", action)).toEqual({
              _tag: "NotOffered",
              field: "level",
              value: "org",
              offered: ["host"],
            })
          expect(asCredential(yield* rb.view("git")).credential?._tag).toBe("SignedOut")
        }),
      { settings: testSettingsStore({ agentAccess: true }) },
    )
    expect(argsOf("git", "signIn")).toEqual([])
  })

  it("refuses a level chosen both from the listing and by typing, and typing at a level that takes none, without saying what was typed", async () => {
    const HOST = { name: "host", label: "Host", chosen: "beforeSignIn" } as const
    await withCloud(FORM_BLOCK, { git: formGit() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        expect(
          yield* rb.act("git", {
            ...SIGN_IN,
            targets: { host: "gitlab.com" },
            typed: { host: "x" },
          }),
        ).toEqual({ _tag: "NotOffered", field: "level", value: "host", offered: [] })
        expect(asCredential(yield* rb.view("git")).credential?._tag).toBe("SignedOut")
      }),
    )
    await withCloud(
      FORM_BLOCK,
      { git: formGit(undefined, { info: { ...GIT_INFO, levels: [HOST] } }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          expect(yield* rb.act("git", typedAt("glpat-SECRET"))).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["github.com", "gitlab.com"],
            message: "Host takes no typed target: choose one the form lists.",
          })
        }),
    )
    expect(argsOf("git", "signIn")).toEqual([])
    expect(JSON.stringify(log)).not.toContain("glpat-SECRET")
  })

  it("refuses a host the listing no longer holds, picked before a Check again dropped it, rather than checking it as a typed one", async () => {
    const CORP = { id: "gitlab.corp.example", name: "gitlab.corp.example" }
    const lists = [HOSTS, [HOSTS[0]!, CORP]]
    let call = 0
    await withCloud(FORM_BLOCK, { git: formGit(() => lists[Math.min(call++, 1)]!) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        expect(yield* rb.act("git", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
        yield* rb.until("git", "Detecting")
        expect(yield* rb.until("git", "SignedOut")).toMatchObject({
          choices: [{ options: lists[1] }],
        })
        expect(yield* rb.act("git", signInAt("gitlab.com"))).toEqual({
          _tag: "NotOffered",
          field: "id",
          value: "gitlab.com",
          offered: ["github.com", "gitlab.corp.example"],
        })
        expect(asCredential(yield* rb.view("git")).credential?._tag).toBe("SignedOut")
      }),
    )
    expect(argsOf("git", "signIn")).toEqual([])
    expect(argsOf("git", "targets")).toEqual([
      ["host", Option.none(), Option.none()],
      ["host", Option.none(), Option.none()],
    ])
  })

  it("gives a token only to the host the sign-in chose, never to another after the listing changed", async () => {
    const CORP = { id: "gitlab.corp.example", name: "gitlab.corp.example" }
    const lists = [HOSTS, [HOSTS[0]!, CORP]]
    let listings = 0
    let signIns = 0
    const withToken = (token: string) => ({
      ...SIGN_IN,
      fields: { token: Redacted.make(token) },
    })
    await withCloud(
      FORM_BLOCK,
      {
        git: formGit(() => lists[Math.min(listings++, 1)]!, {
          signIn: (method, fields, constraints) =>
            signIns++ === 0
              ? Stream.fail(credentialError("accessDenied", "The host refused the token."))
              : gitAt()(method, fields, constraints),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", {
            ...withToken("glpat-FOR-GITLAB-COM"),
            targets: { host: "gitlab.com" },
          })
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", { _tag: "CheckAgain" })
          yield* rb.until("git", "Detecting")
          yield* rb.until("git", "SignedOut")
          expect(
            yield* rb.act("git", {
              ...withToken("glpat-FOR-GITLAB-COM"),
              targets: { host: "gitlab.com" },
            }),
          ).toMatchObject({ _tag: "NotOffered" })
          yield* rb.act("git", {
            ...withToken("glpat-FOR-CORP"),
            targets: { host: "gitlab.corp.example" },
          })
          yield* rb.until("git", "Ready")
        }),
    )
    expect(
      argsOf("git", "signIn").map(([, fields, constraints]) => [
        Redacted.value((fields as Record<string, Redacted.Redacted<string>>).token!),
        (constraints as { readonly pins: Record<string, string> }).pins["host"],
      ]),
    ).toEqual([
      ["glpat-FOR-GITLAB-COM", "gitlab.com"],
      ["glpat-FOR-CORP", "gitlab.corp.example"],
    ])
  })

  it("lists at most 100 targets at a level, keeping the one the provider marks, and counts the rest", async () => {
    const MANY = Array.from({ length: 120 }, (_, i) => ({
      id: `host${i}.example`,
      name: `host${i}.example`,
      ...(i === 110 ? { default: true as const } : {}),
    }))
    await withCloud(FORM_BLOCK, { git: formGit(() => MANY) }, (rb) =>
      Effect.gen(function* () {
        const signedOut = yield* rb.until("git", "SignedOut")
        const choice = signedOut._tag === "SignedOut" ? signedOut.choices?.[0] : undefined
        expect(choice?.options).toHaveLength(100)
        expect(choice?.optionsMore).toBe(20)
        expect(choice?.options.slice(0, 99)).toEqual(MANY.slice(0, 99))
        expect(choice?.options.at(-1)).toEqual(MANY[110])
      }),
    )
  })

  it("lists a level's 100 targets whole, and counts none as left out", async () => {
    const HUNDRED = Array.from({ length: 100 }, (_, i) => ({
      id: `host${i}.example`,
      name: `host${i}.example`,
    }))
    await withCloud(FORM_BLOCK, { git: formGit(() => HUNDRED) }, (rb) =>
      Effect.gen(function* () {
        const signedOut = yield* rb.until("git", "SignedOut")
        const choice = signedOut._tag === "SignedOut" ? signedOut.choices?.[0] : undefined
        expect(choice?.options).toEqual(HUNDRED)
        expect(choice?.optionsMore).toBeUndefined()
      }),
    )
  })

  it("lists the form's targets again at each Check again", async () => {
    const lists = [HOSTS.slice(0, 1), HOSTS]
    let call = 0
    await withCloud(FORM_BLOCK, { git: formGit(() => lists[Math.min(call++, 1)]!) }, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.until("git", "SignedOut")).toMatchObject({
          choices: [{ options: HOSTS.slice(0, 1) }],
        })
        expect(yield* rb.act("git", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
        yield* rb.until("git", "Detecting")
        expect(yield* rb.until("git", "SignedOut")).toMatchObject({ choices: [{ options: HOSTS }] })
        expect(yield* rb.act("git", signInAt("gitlab.com"))).toEqual({ _tag: "Accepted" })
        yield* rb.until("git", "Ready")
      }),
    )
    expect(argsOf("git", "targets")).toEqual([
      ["host", Option.none(), Option.none()],
      ["host", Option.none(), Option.none()],
    ])
  })

  it("keeps its choices in every SignedOut after, as after a cancelled sign-in", async () => {
    await withCloud(
      FORM_BLOCK,
      { git: formGit(undefined, { signIn: gitAt(Effect.never) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", signInAt("gitlab.com"))
          yield* rb.until("git", "SigningIn")
          yield* rb.act("git", { _tag: "Cancel" })
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({
            lastError: { kind: "cancelled" },
            choices: [{ options: HOSTS }],
          })
        }),
    )
  })

  it("refuses Check again while a sign-in at the form's host runs, and the sign-in ends at that host", async () => {
    const release = Effect.runSync(Deferred.make<void>())
    await withCloud(
      FORM_BLOCK,
      { git: formGit(undefined, { signIn: gitAt(Deferred.await(release)) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", signInAt("gitlab.com"))
          yield* rb.until("git", "SigningIn")
          expect(yield* rb.act("git", { _tag: "CheckAgain" })).toEqual({
            _tag: "NotAllowed",
            state: "SigningIn",
          })
          yield* Deferred.succeed(release, undefined)
          expect(yield* rb.until("git", "Ready")).toMatchObject({
            identity: { targets: { host: { id: "gitlab.com" } } },
          })
        }),
    )
    expect(callsOf("git").filter((call) => call === "detect" || call === "targets")).toEqual([
      "detect",
      "targets",
    ])
  })

  describe("a host the person picks in the signed-out form (CheckAgain's `targets`)", () => {
    const DEPLOY_GIT = '<Run id="deploy" command="deploy" envFrom={["git"]} />'
    const PINNED_BLOCK = '<GitLogin id="git" detect form provider="gitlab" />'
    const loginAt = (host: string): Identity => ({
      principal: "tanuki",
      kind: "user",
      method: "token",
      targets: { provider: { id: "gitlab", name: "GitLab" }, host: { id: host, name: host } },
    })
    const lookAt = (host: string) => ({ _tag: "CheckAgain", targets: { host } }) as const
    const atGitLab = (): ScriptedProvider => {
      let held: string | undefined
      return {
        ...formGit()(),
        signIn: (_method, fields, { pins }) =>
          Stream.fromEffect(
            Effect.sync(() => {
              held = Redacted.value(fields["token"] ?? Redacted.make(""))
              return signedIn(loginAt(pins["host"] ?? ""))
            }),
          ),
        detect: (_sources, { pins }) =>
          pins["host"] === "gitlab.com"
            ? Effect.sync(() => {
                held = "glpat-FOUND"
                return Option.some({ identity: loginAt("gitlab.com"), source: "cli" })
              })
            : Effect.succeed(Option.none()),
        env: Effect.suspend(() =>
          held === undefined
            ? Effect.fail(credentialError("notSignedIn", "Sign in first."))
            : Effect.succeed({
                values: [
                  {
                    name: "GITLAB_TOKEN",
                    value: Redacted.make(held),
                    sensitive: true,
                    to: ["env"],
                    file: false,
                  },
                ],
                expiresAt: Option.none(),
              }),
        ),
      }
    }
    const pinsOfDetect = () =>
      argsOf("git", "detect").map((args) => (args[1] as { readonly pins: unknown }).pins)

    it("looks at the host picked alone, on a provider of its own, and offers what it finds there to confirm: Use this login gives runs the token found", async () => {
      await withCloud(runbookOf(PINNED_BLOCK, DEPLOY_GIT), { git: atGitLab }, (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("git", "SignedOut")).toMatchObject({ nothingFound: true })
          expect(yield* rb.act("git", lookAt("gitlab.com"))).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("git", "Found")).toEqual({
            _tag: "Found",
            identity: loginAt("gitlab.com"),
            source: "cli",
          })
          expect(yield* rb.status("deploy")).toEqual({
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: blockId("git"), capability: "env" }],
          })
          expect((yield* rb.outputs).git).toBeUndefined()
          yield* rb.act("git", { _tag: "Confirm" })
          yield* rb.until("git", "Ready")
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ GITLAB_TOKEN: "glpat-FOUND" })
        }),
      )
      expect(pinsOfDetect()).toEqual([
        { provider: "gitlab" },
        { provider: "gitlab", host: "gitlab.com" },
      ])
      expect(argsOf("git", "open")).toHaveLength(2)
      expect(movesOf("git")).toEqual([
        "Detecting",
        "SignedOut",
        "Detecting",
        "Found",
        "Confirming",
        "Ready",
      ])
    })

    it("leaves the form as it was when the host picked has no login: nothing found, the hosts it listed, and the provider it had", async () => {
      await withCloud(FORM_BLOCK, { git: atGitLab }, (rb) =>
        Effect.gen(function* () {
          const form = yield* rb.until("git", "SignedOut")
          expect(yield* rb.act("git", lookAt("github.com"))).toEqual({ _tag: "Accepted" })
          yield* rb.until("git", "Detecting")
          expect(yield* rb.until("git", "SignedOut")).toEqual(form)
          yield* rb.act("git", { ...SIGN_IN, targets: { host: "gitlab.com" } })
          yield* rb.until("git", "Ready")
        }),
      )
      expect(pinsOfDetect()).toEqual([{}, { host: "github.com" }])
      expect(argsOf("git", "targets")).toHaveLength(1)
      expect(argsOf("git", "open")).toHaveLength(2)
      expect(callsOf("git").filter((method) => method === "signIn")).toHaveLength(1)
      expect(movesOf("git")).toEqual([
        "Detecting",
        "SignedOut",
        "Detecting",
        "SignedOut",
        "SigningIn",
        "Ready",
      ])
    })

    it("keeps the provider it had when a lookup at a host picked finds nothing: the sign-in after it is made on that one", async () => {
      let opened = 0
      const signedInOn: Array<number> = []
      const marked = (): ScriptedProvider => {
        const mine = (opened += 1)
        const base = atGitLab()
        return {
          ...base,
          signIn: (method, fields, constraints) => {
            signedInOn.push(mine)
            return base.signIn?.(method, fields, constraints) ?? Stream.never
          },
        }
      }
      await withCloud(FORM_BLOCK, { git: marked }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", lookAt("github.com"))
          yield* rb.until("git", "Detecting")
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", { ...SIGN_IN, targets: { host: "gitlab.com" } })
          yield* rb.until("git", "Ready")
        }),
      )
      expect(opened).toBe(2)
      expect(signedInOn).toEqual([1])
    })

    it("takes a CheckAgain with an empty targets as one with none: it looks everywhere and lists the hosts again", async () => {
      const LATER = { id: "later.example", name: "later.example" }
      let grown = false
      const listing = (): ScriptedProvider => ({
        ...atGitLab(),
        targets: () => Effect.sync(() => (grown ? [...HOSTS, LATER] : HOSTS)),
      })
      const hostsOf = (state: CredentialState) =>
        state._tag === "SignedOut"
          ? state.choices?.flatMap((choice) => choice.options.map((option) => option.id))
          : state._tag
      await withCloud(FORM_BLOCK, { git: listing }, (rb) =>
        Effect.gen(function* () {
          expect(hostsOf(yield* rb.until("git", "SignedOut"))).toEqual(["github.com", "gitlab.com"])
          grown = true
          expect(yield* rb.act("git", { _tag: "CheckAgain", targets: {} })).toEqual({
            _tag: "Accepted",
          })
          yield* rb.until("git", "Detecting")
          const again = yield* rb.until("git", "SignedOut")
          expect(again).toMatchObject({ nothingFound: true })
          expect(hostsOf(again)).toEqual(["github.com", "gitlab.com", LATER.id])
        }),
      )
      expect(pinsOfDetect()).toEqual([{}, {}])
    })

    it("refuses a CheckAgain with targets while the block waits for a source's block, Blocked, and moves nothing", async () => {
      await withCloud(
        runbookOf(KEYS, '<CloudLogin id="cloud" sources={[{ block: "keys" }]} />'),
        { cloud: cloud({ detect: () => found(who("111"), "keys") }) },
        (rb) =>
          Effect.gen(function* () {
            expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
            expect(
              yield* rb.act("cloud", { _tag: "CheckAgain", targets: { account: "111" } }),
            ).toEqual({
              _tag: "NotAllowed",
              state: "Blocked",
            })
            expect(yield* rb.status("cloud")).toEqual(WAITING_FOR_KEYS)
            expect(callsOf("cloud")).toEqual([])
          }),
      )
    })

    it("takes the targets only from the signed-out form, each one it lists at its level, and refuses others, an agent's too, with nothing moved", async () => {
      const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
        Effect.provideService(command, Caller, { origin: "agent" })
      await withCloud(
        FORM_BLOCK,
        { git: atGitLab },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            for (const act of [
              rb.act,
              (id: string, action: CredentialAction) => asAgent(rb.act(id, action)),
            ]) {
              expect(yield* act("git", lookAt("elsewhere.example"))).toEqual({
                _tag: "NotOffered",
                field: "id",
                value: "elsewhere.example",
                offered: ["github.com", "gitlab.com"],
              })
              expect(yield* act("git", { _tag: "CheckAgain", targets: { region: "eu" } })).toEqual({
                _tag: "NotOffered",
                field: "level",
                value: "region",
                offered: ["host"],
              })
            }
            yield* rb.act("git", lookAt("gitlab.com"))
            yield* rb.until("git", "Found")
            expect(yield* rb.act("git", lookAt("gitlab.com"))).toEqual({
              _tag: "NotAllowed",
              state: "Found",
            })
            yield* rb.act("git", { _tag: "Confirm" })
            yield* rb.until("git", "Ready")
            expect(yield* rb.act("git", lookAt("gitlab.com"))).toEqual({
              _tag: "NotAllowed",
              state: "Ready",
            })
          }),
        { settings: testSettingsStore({ agentAccess: true, confirmAgentRuns: false }) },
      )
      expect(pinsOfDetect()).toEqual([{}, { host: "gitlab.com" }])
      expect(movesOf("git")).toEqual([
        "Detecting",
        "SignedOut",
        "Detecting",
        "Found",
        "Confirming",
        "Ready",
      ])
      await withCloud('<GitLogin id="git" form />', { git: atGitLab }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          expect(yield* rb.act("git", lookAt("gitlab.com"))).toEqual({
            _tag: "NotAllowed",
            state: "SignedOut",
          })
        }),
      )
      expect(argsOf("git", "detect")).toEqual([])
    })
  })

  describe("a Ready block that switches the host its form asks", () => {
    const DEPLOY_GIT = '<Run id="deploy" command="deploy" envFrom={["git"]} />'
    const atHost = (host: string): Identity => ({
      principal: "octocat",
      kind: "user",
      method: "token",
      targets: { host: { id: host, name: host } },
    })
    const gitEnv = (token: string): CredentialEnv => ({
      values: [
        {
          name: "GITHUB_TOKEN",
          value: Redacted.make(token),
          sensitive: true,
          to: ["env"],
          file: false,
        },
      ],
      expiresAt: Option.none(),
    })
    const holding =
      (
        listed: () => ReadonlyArray<Target> = () => HOSTS,
        info?: ProviderInfo,
        loginAt: (pins: Record<string, string>) => Identity = (pins) => atHost(pins["host"] ?? ""),
      ) =>
      (): ScriptedProvider => {
        let held: { readonly host: string; readonly token: string } | undefined
        const base = formGit(listed)()
        return {
          ...base,
          ...(info === undefined ? {} : { info }),
          detect: (_sources, { pins }) => {
            if (pins["host"] !== undefined && pins["host"] !== "github.com")
              return Effect.succeed(Option.none())
            held = { host: "github.com", token: "gh-DETECTED" }
            return found(loginAt({ provider: "github", host: "github.com" }), "env")
          },
          signIn: (_method, fields, { pins }) => {
            const token = Redacted.value(fields["token"] ?? Redacted.make(""))
            if (token === "wait") return Stream.never
            if (token.startsWith("leak:"))
              return Stream.fail(credentialError("accessDenied", token.slice("leak:".length)))
            if (token.startsWith("fail:"))
              return Stream.fail(
                credentialError(
                  token.slice("fail:".length) as CredentialError["kind"],
                  "The provider could not sign in.",
                ),
              )
            if (token === "expiring")
              return Stream.fromEffect(
                Effect.sync(() => {
                  held = { host: pins["host"] ?? "", token }
                  return signedIn({
                    ...loginAt(pins),
                    expiresAt: DateTime.makeUnsafe(Date.now() + 60_000),
                  })
                }),
              )
            return token === "bad"
              ? Stream.fail(credentialError("accessDenied", "The host refused the token."))
              : Stream.fromEffect(
                  Effect.sync(() => {
                    held = { host: pins["host"] ?? "", token }
                    return signedIn(loginAt(pins))
                  }),
                )
          },
          env: Effect.suspend(() =>
            held === undefined
              ? Effect.fail(credentialError("notSignedIn", "Sign in first."))
              : Effect.succeed(gitEnv(held.token)),
          ),
          signOut: Effect.sync(() => {
            held = undefined
          }),
        }
      }
    const withToken = (token: string, host: string) => ({
      ...SIGN_IN,
      fields: { token: Redacted.make(token) },
      targets: { host },
    })

    const readyBlock = (rb: EnvSession) =>
      Effect.gen(function* () {
        const first = yield* Effect.race(rb.until("git", "Found"), rb.until("git", "Ready"))
        if (first._tag === "Ready") return first
        yield* rb.act("git", { _tag: "Confirm" })
        return yield* rb.until("git", "Ready")
      })

    it("offers the switch at the level its form asks when it offers a choice, and at none the block pins or the form leaves out", async () => {
      const offered: Array<unknown> = []
      const cases: ReadonlyArray<
        readonly [string, ReadonlyArray<Target>, ProviderInfo | undefined]
      > = [
        ['<GitLogin id="git" detect form />', HOSTS, undefined],
        ['<GitLogin id="git" detect form />', HOSTS.slice(0, 1), undefined],
        ['<GitLogin id="git" detect form host="github.com" />', HOSTS, undefined],
        ['<GitLogin id="git" detect />', HOSTS, undefined],
        [
          '<GitLogin id="git" detect form />',
          HOSTS.slice(0, 1),
          { ...GIT_INFO, levels: [{ name: "host", label: "Host", chosen: "beforeSignIn" }] },
        ],
        [
          '<GitLogin id="git" detect form />',
          HOSTS,
          { ...GIT_INFO, levels: [PROVIDER_LEVEL, FORM_HOST] },
        ],
      ]
      for (const [runbook, listed, info] of cases)
        await withCloud(runbook, { git: holding(() => listed, info) }, (rb) =>
          Effect.gen(function* () {
            const state = yield* readyBlock(rb)
            offered.push(state._tag === "Ready" ? (state.switch ?? "none") : "moved")
          }),
        )
      expect(offered).toEqual([
        { level: "host", label: "Host" },
        { level: "host", label: "Host" },
        "none",
        "none",
        "none",
        "none",
      ])
    })

    it("offers no switch to a block with a level chosen after sign-in that it doesn't pin, as its new login would need a choice and the old one would have none to go back to", async () => {
      const AFTER = { name: "account", label: "Account", chosen: "afterSignIn" } as const
      const withAccount = (pins: Record<string, string>): Identity => ({
        ...atHost(pins["host"] ?? ""),
        targets: {
          host: { id: pins["host"] ?? "", name: pins["host"] ?? "" },
          account: { id: "acct", name: "acct" },
        },
      })
      const offered: Array<unknown> = []
      for (const provider of [
        holding(),
        holding(() => HOSTS, { ...GIT_INFO, levels: [FORM_HOST, AFTER] }, withAccount),
      ])
        await withCloud(FORM_BLOCK, { git: provider }, (rb) =>
          Effect.gen(function* () {
            const state = yield* readyBlock(rb)
            offered.push(state._tag === "Ready" ? (state.switch ?? "none") : "moved")
          }),
        )
      expect(offered).toEqual([{ level: "host", label: "Host" }, "none"])
    })

    it("lists the hosts and the methods and waits, keeping the detected login: nothing is signed out, and Cancel goes back to it as it was", async () => {
      await withCloud(runbookOf(FORM_BLOCK, DEPLOY_GIT), { git: holding() }, (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* readyBlock(rb)
          const outputs = (yield* rb.outputs).git
          expect(yield* rb.act("git", { _tag: "Switch", level: "host" })).toEqual({
            _tag: "Accepted",
          })
          const switching = yield* rb.until("git", "Switching")
          expect(switching).toMatchObject({
            identity: { principal: "octocat", targets: { host: { id: "github.com" } } },
            source: "env",
            methods: [{ name: "token" }],
            choices: [
              {
                level: { name: "host" },
                look: { label: "Git host" },
                options: [{ id: "github.com", default: true }, { id: "gitlab.com" }],
              },
            ],
          })
          const options =
            switching._tag === "Switching"
              ? switching.choices[0]?.options.map((o) => o.default)
              : []
          expect(options).toEqual([true, undefined])
          expect(yield* rb.status("deploy")).toEqual({
            _tag: "Blocked",
            by: [{ _tag: "WaitingFor", block: blockId("git"), capability: "env" }],
          })
          expect((yield* rb.outputs).git).toBeUndefined()
          expect(yield* rb.act("git", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("git", "Ready")).toEqual(wasReady)
          expect((yield* rb.outputs).git).toEqual(outputs)
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ GITHUB_TOKEN: "gh-DETECTED" })
        }),
      )
      expect(argsOf("git", "signOut")).toEqual([])
      expect(argsOf("git", "detect")).toHaveLength(1)
      expect(argsOf("git", "signIn")).toEqual([])
      expect(argsOf("git", "targets")).toHaveLength(2)
      expect(movesOf("git")).toEqual([
        "Detecting",
        "Found",
        "Confirming",
        "Ready",
        "Switching",
        "Ready",
      ])
    })

    it("signs in at the host the person picks, replacing the login, and runs then get the new one", async () => {
      await withCloud(runbookOf(FORM_BLOCK, DEPLOY_GIT), { git: holding() }, (rb) =>
        Effect.gen(function* () {
          yield* readyBlock(rb)
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          yield* rb.until("git", "Switching")
          expect(yield* rb.act("git", withToken("glpat-NEW", "gitlab.com"))).toEqual({
            _tag: "Accepted",
          })
          expect(yield* rb.until("git", "SigningIn")).toMatchObject({ method: "token" })
          expect(yield* rb.until("git", "Ready")).toMatchObject({
            identity: { targets: { host: { id: "gitlab.com" } } },
            source: "token",
            switch: { level: "host" },
          })
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ GITHUB_TOKEN: "glpat-NEW" })
        }),
      )
      expect(argsOf("git", "signOut")).toEqual([])
      expect(argsOf("git", "signIn")[0]?.[2]).toEqual({
        pins: { host: "gitlab.com" },
        requirements: [],
      })
      expect(movesOf("git")).toEqual([
        "Detecting",
        "Found",
        "Confirming",
        "Ready",
        "Switching",
        "SigningIn",
        "Ready",
      ])
    })

    it("signs in at a host the person typed, which the provider checks as it does in a form", async () => {
      await withCloud(FORM_BLOCK, { git: holding() }, (rb) =>
        Effect.gen(function* () {
          yield* readyBlock(rb)
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          yield* rb.until("git", "Switching")
          expect(
            yield* rb.act("git", {
              ...SIGN_IN,
              fields: { token: Redacted.make("glpat-CORP") },
              typed: { host: "Git.Example.com" },
            }),
          ).toEqual({ _tag: "Accepted" })
          yield* rb.until("git", "SigningIn")
          expect(yield* rb.until("git", "Ready")).toMatchObject({
            identity: { targets: { host: { id: "https://git.example.com" } } },
          })
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          const again = yield* rb.until("git", "Switching")
          expect(again._tag === "Switching" ? again.choices[0]?.options : []).toEqual([
            { id: "https://git.example.com", name: "https://git.example.com", default: true },
            ...HOSTS,
          ])
        }),
      )
    })

    it("keeps the login when the sign-in fails, asking again with why, and when the person gives it up, and Cancel goes back to the login as it was", async () => {
      await withCloud(runbookOf(FORM_BLOCK, DEPLOY_GIT), { git: holding() }, (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* readyBlock(rb)
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          const form = yield* rb.until("git", "Switching")
          yield* rb.act("git", withToken("bad", "gitlab.com"))
          yield* rb.until("git", "SigningIn")
          const failed = yield* rb.until("git", "Switching")
          expect(failed).toMatchObject({
            identity: { targets: { host: { id: "github.com" } } },
            lastError: { kind: "accessDenied", message: "The host refused the token." },
          })
          expect({ ...failed, lastError: undefined }).toEqual({ ...form, lastError: undefined })
          yield* rb.act("git", withToken("wait", "gitlab.com"))
          yield* rb.until("git", "SigningIn")
          expect(yield* rb.act("git", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          const given = yield* rb.until("git", "Switching")
          expect(given._tag === "Switching" ? given.lastError : "moved").toBeUndefined()
          expect(given).toEqual(form)
          expect(yield* rb.act("git", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("git", "Ready")).toEqual(wasReady)
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ GITHUB_TOKEN: "gh-DETECTED" })
        }),
      )
      expect(argsOf("git", "signOut")).toEqual([])
    })

    const TARGET_AFTER: Level = {
      name: "provider",
      label: "Provider",
      chosen: "afterSignIn",
      reach: true,
    }
    const LOST = credentialError("notSignedIn", "The login is gone.")

    const cancelsWithNoLogin = async (
      block: string,
      gone: Partial<ScriptedProvider>,
      state: CredentialStateTag,
      info?: ProviderInfo,
    ) => {
      let left = false
      const atProvider = (pins: Record<string, string>): Identity => ({
        ...atHost(pins["host"] ?? ""),
        targets: {
          host: { id: pins["host"] ?? "", name: pins["host"] ?? "" },
          ...(info === undefined ? {} : { provider: { id: "github", name: "GitHub" } }),
        },
      })
      const provider = holding(() => HOSTS, info, atProvider)()
      const git = (): ScriptedProvider => ({
        ...provider,
        detect: (...given) =>
          left ? Effect.succeed(Option.none()) : (provider.detect?.(...given) ?? Effect.never),
        env: Effect.suspend(() => (left ? (gone.env ?? Effect.fail(LOST)) : provider.env!)),
        ...(gone.select === undefined ? {} : { select: gone.select }),
      })
      return withCloud(block, { git }, (rb) =>
        Effect.gen(function* () {
          yield* readyBlock(rb)
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          yield* rb.until("git", "Switching")
          left = true
          expect(yield* rb.act("git", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          return yield* rb.until("git", state)
        }),
      )
    }

    it("is signed out, saying why, when Cancel finds the login it goes back to gone", async () => {
      expect(await cancelsWithNoLogin(FORM_BLOCK, {}, "SignedOut")).toMatchObject({
        lastError: { kind: "notSignedIn", message: "The login is gone." },
      })
    })

    it("is unavailable when Cancel finds the provider's tool gone", async () => {
      const env = Effect.fail(credentialError("toolMissing", "Install the git CLI."))
      expect(await cancelsWithNoLogin(FORM_BLOCK, { env }, "Unavailable")).toMatchObject({
        error: { kind: "toolMissing", message: "Install the git CLI." },
      })
    })

    it("asks for the sign-in its pinned target needs, and says to choose again, when Cancel finds the login gone", async () => {
      const select = () =>
        Effect.fail(
          credentialError("interactionRequired", "Sign in to GitHub first.", {
            interaction: { level: "provider", id: "github" },
          }),
        )
      const info = { ...GIT_INFO, levels: [FORM_HOST, TARGET_AFTER] }
      const block = '<GitLogin id="git" detect form provider="github" />'
      expect(await cancelsWithNoLogin(block, { select }, "ChoosingTarget", info)).toMatchObject({
        level: { name: "provider" },
        needsSignIn: { id: "github", message: "Sign in to GitHub first." },
        note: "What you had chosen is gone from the sign-in: choose again.",
      })
    })

    it("is refused while a run that takes the block's login is running, as a ChangeTarget is, and taken once it has ended", async () => {
      const JOB = '<Script id="job" label="job" ends={["never"]} envFrom={["git"]} />'
      await withCloud(runbookOf(FORM_BLOCK, JOB), { git: holding() }, (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* readyBlock(rb)
          yield* rb.start("job")
          expect(yield* rb.act("git", { _tag: "Switch", level: "host" })).toEqual({
            _tag: "InUse",
            by: [blockId("job")],
          })
          expect(yield* credentialOf(rb, "git")).toMatchObject({ credential: wasReady })
          yield* rb.stop("job")
          expect(yield* rb.act("git", { _tag: "Switch", level: "host" })).toEqual({
            _tag: "Accepted",
          })
          yield* rb.until("git", "Switching")
        }),
      )
      expect(argsOf("git", "signOut")).toEqual([])
    })

    const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      Effect.provideService(command, Caller, { origin: "agent" })

    it("withdraws an agent's Switch the person approves while a run that takes the block's login is running, refuses it again as in use, and takes it once the run ends", async () => {
      const JOB = '<Script id="job" label="job" ends={["never"]} envFrom={["git"]} />'
      const resolve = (approval: ApprovalId) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const [open] = yield* engine.listSessions
          if (open === undefined) throw new Error("No session is open.")
          return yield* engine.resolveApproval({ session: open.session, approval, approve: true })
        })
      const awaitingSwitch = (rb: EnvSession) =>
        Effect.gen(function* () {
          const asked = yield* asAgent(rb.act("git", { _tag: "Switch", level: "host" }))
          if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
          return asked.approval
        })
      await withCloud(
        runbookOf(FORM_BLOCK, JOB),
        { git: holding() },
        (rb) =>
          Effect.gen(function* () {
            const wasReady = yield* readyBlock(rb)
            const first = yield* awaitingSwitch(rb)
            yield* rb.start("job")
            expect(yield* Effect.flip(resolve(first))).toEqual(
              new UnknownApproval({ approval: first }),
            )
            expect(yield* asAgent(rb.act("git", { _tag: "Switch", level: "host" }))).toEqual({
              _tag: "InUse",
              by: [blockId("job")],
            })
            expect(yield* credentialOf(rb, "git")).toMatchObject({ credential: wasReady })
            yield* rb.stop("job")
            yield* resolve(yield* awaitingSwitch(rb))
            yield* rb.until("git", "Switching")
          }),
        { settings: testSettingsStore({ agentAccess: true }) },
      )
      expect(argsOf("git", "signOut")).toEqual([])
    })

    it("refuses a SignIn that names no host, from an agent or a person, and the block stays in the switch with its login: Cancel goes back to it, and nothing is signed out", async () => {
      await withCloud(
        runbookOf(FORM_BLOCK, DEPLOY_GIT),
        { git: holding() },
        (rb) =>
          Effect.gen(function* () {
            const wasReady = yield* readyBlock(rb)
            yield* rb.act("git", { _tag: "Switch", level: "host" })
            const form = yield* rb.until("git", "Switching")
            const nameless = { ...SIGN_IN, fields: { token: Redacted.make("glpat-NEW") } }
            const refusal = {
              _tag: "NotOffered",
              field: "id",
              value: null,
              offered: ["github.com", "gitlab.com"],
              message: "Host: a switch signs in at the one you choose. Name one the form lists.",
            } as const
            expect(yield* asAgent(rb.act("git", nameless))).toEqual(refusal)
            expect(yield* rb.act("git", nameless)).toEqual(refusal)
            expect((yield* credentialOf(rb, "git")).credential).toEqual(form)
            expect(yield* rb.act("git", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
            expect(yield* rb.until("git", "Ready")).toEqual(wasReady)
            expect(yield* rb.run("deploy")).toEqual(done)
            expect(rb.envOf("deploy")).toMatchObject({ GITHUB_TOKEN: "gh-DETECTED" })
          }),
        { settings: testSettingsStore({ agentAccess: true, confirmAgentRuns: false }) },
      )
      expect(argsOf("git", "signOut")).toEqual([])
      expect(argsOf("git", "signIn")).toEqual([])
      expect(movesOf("git")).toEqual([
        "Detecting",
        "Found",
        "Confirming",
        "Ready",
        "Switching",
        "Ready",
      ])
    })

    it("keeps the login when the new one is made and the block won't take it, as one that expires within five minutes: the form asks again with why, the provider still holds the old token, and Cancel gives runs that token with its identity", async () => {
      await withCloud(runbookOf(FORM_BLOCK, DEPLOY_GIT), { git: holding() }, (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* readyBlock(rb)
          const outputs = (yield* rb.outputs).git
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          yield* rb.until("git", "Switching")
          yield* rb.act("git", withToken("expiring", "gitlab.com"))
          const refused = yield* rb.until("git", "Switching")
          expect(refused).toMatchObject({
            identity: { targets: { host: { id: "github.com" } } },
            lastError: { kind: "expired" },
          })
          expect(refused._tag === "Switching" ? refused.lastError?.message : "").toContain(
            "expires within 5 minutes",
          )
          expect(yield* rb.act("git", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("git", "Ready")).toEqual(wasReady)
          expect((yield* rb.outputs).git).toEqual(outputs)
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ GITHUB_TOKEN: "gh-DETECTED" })
        }),
      )
      expect(argsOf("git", "signOut")).toEqual([])
      expect(movesOf("git")).toEqual([
        "Detecting",
        "Found",
        "Confirming",
        "Ready",
        "Switching",
        "SigningIn",
        "Switching",
        "Ready",
      ])
    })

    it.each([
      "providerFailed",
      "toolMissing",
      "notConfigured",
      "unsupportedProtocolVersion",
    ] as const)(
      "keeps the login when its provider fails the sign-in with %s: the form asks again with why, not Unavailable, and runs get the token they had",
      async (kind) => {
        await withCloud(runbookOf(FORM_BLOCK, DEPLOY_GIT), { git: holding() }, (rb) =>
          Effect.gen(function* () {
            const wasReady = yield* readyBlock(rb)
            yield* rb.act("git", { _tag: "Switch", level: "host" })
            yield* rb.until("git", "Switching")
            yield* rb.act("git", withToken(`fail:${kind}`, "gitlab.com"))
            expect(yield* rb.until("git", "Switching")).toMatchObject({
              identity: { targets: { host: { id: "github.com" } } },
              lastError: { kind, message: "The provider could not sign in." },
            })
            yield* rb.act("git", { _tag: "Cancel" })
            expect(yield* rb.until("git", "Ready")).toEqual(wasReady)
            expect(yield* rb.run("deploy")).toEqual(done)
            expect(rb.envOf("deploy")).toMatchObject({ GITHUB_TOKEN: "gh-DETECTED" })
          }),
        )
        expect(argsOf("git", "signOut")).toEqual([])
        expect(movesOf("git")).not.toContain("Unavailable")
      },
    )

    describe("a secret in the provider's words, in the form of a switch", () => {
      const OWN = "tok-own-SECRET-0042"
      const REGISTERED = "tok-registered-SECRET-0042"
      const WORDS = `Refused ${OWN} and ${REGISTERED} on /usr/bin.`
      const SHOWN = "Refused [REDACTED] and [REDACTED] on /usr/bin."
      const withSecrets = <A>(
        script: (() => ScriptedProvider) | undefined,
        use: UseEnvSession<A>,
      ): Promise<A> => {
        registerSecret(REGISTERED)
        return withCloud(FORM_BLOCK, { git: script ?? holding() }, use, {
          processEnvironment: { GITHUB_TOKEN: OWN, PATH: "/usr/bin" },
        }).finally(clearRegisteredSecrets)
      }
      const noSecretIn = (view: unknown) => {
        const seen = JSON.stringify([view, log])
        expect([OWN, REGISTERED].filter((secret) => seen.includes(secret))).toEqual([])
      }

      it("redacts it from the last error of a sign-in that did not switch, in the state the window and an agent read", async () => {
        let view: unknown
        await withSecrets(undefined, (rb) =>
          Effect.gen(function* () {
            yield* readyBlock(rb)
            yield* rb.act("git", { _tag: "Switch", level: "host" })
            yield* rb.until("git", "Switching")
            yield* rb.act("git", withToken(`leak:${WORDS}`, "gitlab.com"))
            const refused = yield* rb.until("git", "Switching")
            expect(refused._tag === "Switching" && refused.lastError?.message).toBe(SHOWN)
            view = yield* rb.view("git")
          }),
        )
        noSecretIn(view)
      })

      it("redacts it from the reason a sign-in method of the form can't be used, and cuts the words to a page", async () => {
        const unusable = (): ScriptedProvider => {
          const provider = holding()()
          return {
            ...provider,
            info: {
              ...provider.info,
              methods: provider.info.methods.map((method) => ({
                ...method,
                unavailable: credentialError(
                  "toolMissing",
                  `${WORDS} ${"x".repeat(MAX_PROVIDER_WORDS)}`,
                ),
              })),
            },
          }
        }
        let view: unknown
        await withSecrets(unusable, (rb) =>
          Effect.gen(function* () {
            yield* readyBlock(rb)
            yield* rb.act("git", { _tag: "Switch", level: "host" })
            const form = yield* rb.until("git", "Switching")
            const reason = form._tag === "Switching" ? form.methods[0]?.unavailable?.message : ""
            expect(reason?.startsWith(SHOWN)).toBe(true)
            expect(reason?.length).toBe(MAX_PROVIDER_WORDS)
            view = yield* rb.view("git")
          }),
        )
        noSecretIn(view)
      })
    })

    it("names the host an agent picked before sign-in, by the name the form lists it by", async () => {
      await withCloud(
        FORM_BLOCK,
        { git: formGit() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "SignedOut")
            yield* asAgent(rb.act("git", { ...SIGN_IN, targets: { host: "gitlab.com" } }))
            expect(asCredential(yield* rb.view("git")).approval).toHaveProperty("target", {
              level: "host",
              id: "gitlab.com",
              name: "GitLab",
            })
          }),
        { settings: testSettingsStore({ agentAccess: true }) },
      )
    })

    it("names the host an agent's SignIn in a switch moves the login to, by the name the form lists it by, for the person to approve", async () => {
      await withCloud(
        runbookOf(FORM_BLOCK, DEPLOY_GIT),
        { git: holding() },
        (rb) =>
          Effect.gen(function* () {
            yield* readyBlock(rb)
            const switchAsked = yield* asAgent(rb.act("git", { _tag: "Switch", level: "host" }))
            expect(switchAsked._tag).toBe("AwaitingApproval")
            expect(asCredential(yield* rb.view("git")).approval).toMatchObject({
              action: "Switch",
              target: { level: "host" },
            })
            yield* rb.act("git", { _tag: "Switch", level: "host" })
            yield* rb.until("git", "Switching")
            const asked = yield* asAgent(rb.act("git", withToken("glpat-NEW", "gitlab.com")))
            expect(asked._tag).toBe("AwaitingApproval")
            expect(asCredential(yield* rb.view("git")).approval).toMatchObject({
              action: "SignIn",
              target: { level: "host", id: "gitlab.com", name: "GitLab" },
            })
            expect(argsOf("git", "signIn")).toEqual([])
            expect(argsOf("git", "signOut")).toEqual([])
          }),
        { settings: testSettingsStore({ agentAccess: true }) },
      )
    })

    const counting = (script: () => ScriptedProvider = holding()) => {
      const counts = { opened: 0, closed: 0 }
      const layer = Layer.effect(
        CredentialProviders,
        Effect.gen(function* () {
          const inner = yield* CredentialProviders
          return {
            open: (name: string, config: ProviderConfig) =>
              Effect.gen(function* () {
                const provider = yield* inner.open(name, config)
                counts.opened += 1
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    counts.closed += 1
                  }),
                )
                return provider
              }),
          }
        }),
      ).pipe(Layer.provide(testCredentialProviders({ git: script }, [])))
      return { counts, layer }
    }

    const openNow = (counts: { readonly opened: number; readonly closed: number }, count: number) =>
      Effect.gen(function* () {
        for (let i = 0; i < 100 && counts.opened - counts.closed !== count; i++)
          yield* Effect.sleep("10 millis")
        return counts.opened - counts.closed
      })

    it("closes every provider it opens: the one a switch leaves, a refused or given-up sign-in's, a lookup's at a host picked, and one a closed session leaves running", async () => {
      const { counts, layer } = counting()
      await withCloud(
        FORM_BLOCK,
        {},
        (rb) =>
          Effect.gen(function* () {
            const open = (count: number) => openNow(counts, count)
            yield* readyBlock(rb)
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(1)
            const form = Effect.gen(function* () {
              yield* rb.act("git", { _tag: "Switch", level: "host" })
              yield* rb.until("git", "Switching")
            })
            const cancel = Effect.gen(function* () {
              yield* rb.act("git", { _tag: "Cancel" })
              yield* rb.until("git", "Ready")
            })
            yield* form
            yield* rb.act("git", withToken("expiring", "gitlab.com"))
            yield* rb.until("git", "SigningIn")
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(2)
            yield* rb.act("git", withToken("bad", "gitlab.com"))
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(3)
            yield* rb.act("git", withToken("wait", "gitlab.com"))
            expect(yield* open(2)).toBe(2)
            yield* rb.act("git", { _tag: "Cancel" })
            expect(yield* open(1)).toBe(1)
            yield* cancel
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(4)
            yield* form
            yield* rb.act("git", withToken("glpat-NEW", "gitlab.com"))
            yield* rb.until("git", "Ready")
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(5)
            yield* rb.act("git", { _tag: "SignOut" })
            yield* rb.until("git", "SignedOut")
            yield* rb.act("git", { _tag: "CheckAgain", targets: { host: "gitlab.com" } })
            yield* rb.until("git", "SignedOut")
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(6)
            yield* rb.act("git", { _tag: "CheckAgain", targets: { host: "github.com" } })
            expect(yield* rb.until("git", "Found")).toMatchObject({ source: "env" })
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(7)
            yield* rb.act("git", { _tag: "Confirm" })
            yield* rb.until("git", "Ready")
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(7)
            yield* form
            yield* rb.act("git", withToken("wait", "gitlab.com"))
            expect(yield* open(2)).toBe(2)
          }),
        { providers: layer },
      )
      expect(counts.opened).toBe(8)
      expect(counts.closed).toBe(counts.opened)
    })

    it("closes a lookup's provider when the provider fails it, which leaves the form with why, and when the session closes while it looks", async () => {
      const STUCK = { id: "stuck.example", name: "stuck.example" }
      const REFUSING = { id: "refusing.example", name: "refusing.example" }
      const looking = (): ScriptedProvider => {
        const base = holding(() => [...HOSTS, STUCK, REFUSING])()
        return {
          ...base,
          detect: (sources, constraints) =>
            constraints.pins["host"] === STUCK.id
              ? Effect.never
              : constraints.pins["host"] === REFUSING.id
                ? Effect.fail(credentialError("accessDenied", "The host refused the token."))
                : (base.detect?.(sources, constraints) ?? Effect.succeed(Option.none())),
        }
      }
      const { counts, layer } = counting(looking)
      await withCloud(
        FORM_BLOCK,
        {},
        (rb) =>
          Effect.gen(function* () {
            const open = (count: number) => openNow(counts, count)
            yield* rb.until("git", "Found")
            yield* rb.act("git", { _tag: "Decline" })
            yield* rb.until("git", "SignedOut")
            expect(yield* open(1)).toBe(1)
            yield* rb.act("git", { _tag: "CheckAgain", targets: { host: REFUSING.id } })
            expect(yield* rb.until("git", "SignedOut")).toMatchObject({
              lastError: { kind: "accessDenied", message: "The host refused the token." },
            })
            expect(yield* open(1)).toBe(1)
            expect(counts.opened).toBe(2)
            yield* rb.act("git", { _tag: "CheckAgain", targets: { host: STUCK.id } })
            expect(yield* open(2)).toBe(2)
          }),
        { providers: layer },
      )
      expect(counts.opened).toBe(3)
      expect(counts.closed).toBe(counts.opened)
    })

    it.each([
      "providerFailed",
      "toolMissing",
      "notConfigured",
      "unsupportedProtocolVersion",
    ] as const)(
      "leaves the signed-out form as it was, with why, when the provider of a lookup at a host picked cannot serve (%s), keeping the block's own provider and closing the lookup's",
      async (kind) => {
        const BROKEN = { id: "broken.example", name: "broken.example" }
        let opened = 0
        const signedInOn: Array<number> = []
        const serving = (): ScriptedProvider => {
          const mine = (opened += 1)
          const base = holding(() => [...HOSTS, BROKEN])()
          return {
            ...base,
            detect: (sources, constraints) =>
              constraints.pins["host"] === BROKEN.id
                ? Effect.fail(credentialError(kind, "The provider cannot look."))
                : (base.detect?.(sources, constraints) ?? Effect.succeed(Option.none())),
            signIn: (method, fields, constraints) => {
              signedInOn.push(mine)
              return base.signIn?.(method, fields, constraints) ?? Stream.never
            },
          }
        }
        const { counts, layer } = counting(serving)
        await withCloud(
          FORM_BLOCK,
          {},
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("git", "Found")
              yield* rb.act("git", { _tag: "Decline" })
              const form = yield* rb.until("git", "SignedOut")
              yield* rb.act("git", { _tag: "CheckAgain", targets: { host: BROKEN.id } })
              yield* rb.until("git", "Detecting")
              expect(form._tag).toBe("SignedOut")
              expect(yield* rb.until("git", "SignedOut")).toMatchObject({
                ...(form._tag === "SignedOut"
                  ? { methods: form.methods, choices: form.choices }
                  : {}),
                lastError: { kind },
              })
              expect(yield* openNow(counts, 1)).toBe(1)
              expect(counts.opened).toBe(2)
              yield* rb.act("git", withToken("glpat-OWN", "gitlab.com"))
              yield* rb.until("git", "Ready")
            }),
          { providers: layer },
        )
        expect(signedInOn).toEqual([1])
        expect(counts.closed).toBe(counts.opened)
      },
    )

    it.each(["finds nothing", "fails (providerFailed)"] as const)(
      "goes to Unavailable when the provider of a Check again cannot serve, after a lookup at a host picked that %s",
      async (lookup) => {
        const EMPTY = { id: "empty.example", name: "empty.example" }
        const BROKEN = { id: "broken.example", name: "broken.example" }
        let failing = false
        const serving = (): ScriptedProvider => {
          const base = holding(() => [...HOSTS, EMPTY, BROKEN])()
          return {
            ...base,
            detect: (sources, constraints) =>
              constraints.pins["host"] === EMPTY.id
                ? Effect.succeed(Option.none())
                : constraints.pins["host"] === BROKEN.id
                  ? Effect.fail(credentialError("providerFailed", "The provider cannot look."))
                  : failing
                    ? Effect.fail(credentialError("providerFailed", "The provider stopped."))
                    : (base.detect?.(sources, constraints) ?? Effect.succeed(Option.none())),
          }
        }
        const { counts, layer } = counting(serving)
        await withCloud(
          FORM_BLOCK,
          {},
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("git", "Found")
              yield* rb.act("git", { _tag: "Decline" })
              yield* rb.until("git", "SignedOut")
              const host = lookup === "finds nothing" ? EMPTY.id : BROKEN.id
              yield* rb.act("git", { _tag: "CheckAgain", targets: { host } })
              yield* rb.until("git", "Detecting")
              yield* rb.until("git", "SignedOut")
              failing = true
              expect(yield* rb.act("git", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
              expect(yield* rb.until("git", "Unavailable")).toMatchObject({
                error: { kind: "providerFailed", message: "The provider stopped." },
              })
            }),
          { providers: layer },
        )
        expect(counts.closed).toBe(counts.opened)
      },
    )

    it("opens the provider of a sign-in for the switch alone, and the block has it only once the sign-in is accepted: a refused one, and one given up, close theirs", async () => {
      await withCloud(runbookOf(FORM_BLOCK, DEPLOY_GIT), { git: holding() }, (rb) =>
        Effect.gen(function* () {
          yield* readyBlock(rb)
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          yield* rb.until("git", "Switching")
          yield* rb.act("git", withToken("bad", "gitlab.com"))
          yield* rb.until("git", "Switching")
          yield* rb.act("git", withToken("wait", "gitlab.com"))
          yield* rb.until("git", "SigningIn")
          yield* rb.act("git", { _tag: "Cancel" })
          yield* rb.until("git", "Switching")
          expect(argsOf("git", "open")).toHaveLength(3)
          yield* rb.act("git", withToken("glpat-NEW", "gitlab.com"))
          yield* rb.until("git", "Ready")
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ GITHUB_TOKEN: "glpat-NEW" })
          yield* rb.act("git", { _tag: "SignOut" })
          yield* rb.until("git", "SignedOut")
        }),
      )
      expect(argsOf("git", "signOut")).toHaveLength(1)
    })

    it("switches the host of a block that pins no provider at the provider it signed in at, and never the provider", async () => {
      const info = { ...GIT_INFO, levels: [PROVIDER_LEVEL, FORM_HOST] }
      const at = (pins: Record<string, string>): Identity => ({
        ...atHost(pins["host"] ?? ""),
        targets: {
          provider: { id: pins["provider"] ?? "github", name: "GitHub" },
          host: { id: pins["host"] ?? "", name: pins["host"] ?? "" },
        },
      })
      await withCloud(FORM_BLOCK, { git: holding(() => HOSTS, info, at) }, (rb) =>
        Effect.gen(function* () {
          const switchable = yield* readyBlock(rb)
          expect(switchable).toMatchObject({ switch: { level: "host", label: "Host" } })
          yield* rb.act("git", { _tag: "Switch", level: "host" })
          expect(yield* rb.until("git", "Switching")).toMatchObject({
            choices: [
              { level: { name: "host" }, options: [{ id: "github.com", default: true }, {}] },
            ],
          })
          expect(
            yield* rb.act("git", {
              ...SIGN_IN,
              targets: { provider: "gitlab", host: "gitlab.com" },
            }),
          ).toMatchObject({ _tag: "NotOffered", field: "level" })
          yield* rb.act("git", withToken("glpat-NEW", "gitlab.com"))
          yield* rb.until("git", "SigningIn")
          expect(yield* rb.until("git", "Ready")).toMatchObject({
            identity: { targets: { provider: { id: "github" }, host: { id: "gitlab.com" } } },
          })
        }),
      )
      expect(argsOf("git", "targets").at(-1)).toEqual([
        "host",
        Option.some("github"),
        Option.none(),
      ])
      expect(argsOf("git", "signIn")[0]?.[2]).toEqual({
        pins: { provider: "github", host: "gitlab.com" },
        requirements: [],
      })
      expect(argsOf("git", "signOut")).toEqual([])
    })

    it("refuses a level it does not offer, and a block that is not Ready, and lists nothing a provider cannot, staying Ready", async () => {
      let failing = false
      await withCloud(
        runbookOf(FORM_BLOCK, DEPLOY_GIT),
        {
          git: () => {
            const provider = holding()()
            return {
              ...provider,
              targets: (level, parent, typed) =>
                failing
                  ? Effect.fail(credentialError("network", "The CLI did not answer."))
                  : (provider.targets?.(level, parent, typed) ?? Effect.succeed(HOSTS)),
            }
          },
        },
        (rb) =>
          Effect.gen(function* () {
            expect(yield* rb.until("git", "Found")).toBeDefined()
            expect(yield* rb.act("git", { _tag: "Switch", level: "host" })).toEqual({
              _tag: "NotAllowed",
              state: "Found",
            })
            yield* rb.act("git", { _tag: "Confirm" })
            const wasReady = yield* rb.until("git", "Ready")
            expect(yield* rb.act("git", { _tag: "Switch", level: "provider" })).toEqual({
              _tag: "NotOffered",
              field: "level",
              value: "provider",
              offered: ["host"],
            })
            failing = true
            expect(yield* rb.act("git", { _tag: "Switch", level: "host" })).toEqual({
              _tag: "ListingFailed",
              level: "host",
              message: "The CLI did not answer.",
            })
            expect(yield* rb.run("deploy")).toEqual(done)
            expect(wasReady._tag).toBe("Ready")
          }),
      )
      expect(movesOf("git")).toEqual(["Detecting", "Found", "Confirming", "Ready"])
    })

    it("offers a block with no switch none, and takes none from it: NotOffered with no level", async () => {
      await withCloud(
        '<GitLogin id="git" detect form host="github.com" />',
        { git: holding() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("git", "Ready")
            expect(yield* rb.act("git", { _tag: "Switch", level: "host" })).toEqual({
              _tag: "NotOffered",
              field: "level",
              value: "host",
              offered: [],
            })
          }),
      )
    })
  })
})

const OPTIONAL_ROLE: ProviderInfo = {
  ...CLOUD_INFO,
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn", optional: true },
  ],
}

const ROLES = [
  { id: "Admin", name: "Admin" },
  { id: "ReadOnly", name: "ReadOnly" },
]

const roleNotChosen: Identity = { ...who("111"), targets: { account: who("111").targets.account! } }

const selecting = (info: ProviderInfo, detected: Identity) =>
  cloud({
    info,
    detect: () => found(detected),
    targets: () => Effect.succeed(ROLES),
    select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
  })

describe("the sign-in methods a block offers (its request's `methods`)", () => {
  const offeredBy = (rb: EnvSession, block = "cloud") =>
    Effect.map(credentialOf(rb, block), (view) =>
      view.credential?._tag === "SignedOut"
        ? {
            methods: view.credential.methods.map((method) => method.name),
            defaultMethod: view.credential.defaultMethod,
          }
        : view.credential?._tag,
    )

  it("offers the methods it names, in its order and each once, and every one its provider describes, in the provider's order, when it names none", async () => {
    const cases = [
      ["", ["sso", "keys"]],
      ['methods={["keys", "sso"]}', ["keys", "sso"]],
      ['methods={["keys"]}', ["keys"]],
      ['methods={["keys", "sso", "keys"]}', ["keys", "sso"]],
      ["methods={[]}", ["sso", "keys"]],
    ] as const
    const seen: Array<unknown> = []
    for (const [methods] of cases)
      seen.push(
        await withCloud(
          `<CloudLogin id="cloud" detect={false} ${methods} />`,
          { cloud: cloud() },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "SignedOut")
              return yield* offeredBy(rb)
            }),
        ),
      )
    expect(seen).toEqual(cases.map(([, methods]) => ({ methods, defaultMethod: undefined })))
  })

  it("fills in the defaults of each method it offers, and opens on its default method only when it offers it", async () => {
    const views = await withCloud(
      runbookOf(
        '<CloudLogin id="offers" detect={false} method="keys" methods={["sso", "keys"]} defaults={{ keys: { accessKey: "AKIA1" } }} />',
        '<CloudLogin id="leaves" detect={false} method="sso" methods={["keys"]} defaults={{ sso: { startUrl: "https://x" } }} />',
      ),
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("offers", "SignedOut")
          yield* rb.until("leaves", "SignedOut")
          return [
            asCredential(yield* rb.view("offers")).credential,
            asCredential(yield* rb.view("leaves")).credential,
          ]
        }),
    )
    expect(views).toEqual([
      expect.objectContaining({
        defaultMethod: "keys",
        methods: [
          expect.objectContaining({ name: "sso", defaults: {} }),
          expect.objectContaining({ name: "keys", defaults: { accessKey: "AKIA1" } }),
        ],
      }),
      expect.objectContaining({
        methods: [expect.objectContaining({ name: "keys", defaults: {} })],
      }),
    ])
    expect(views[1]).not.toHaveProperty("defaultMethod")
  })

  it("draws each method with the block's look, its markdown parsed, for the fields the method has, and a method it gives none with no look", async () => {
    const view = await withCloud(
      runbookOf('<CloudLogin id="cloud" detect={false} looks />'),
      { cloud: cloud() },
      (rb) => rb.until("cloud", "SignedOut"),
    )
    const [sso, keys] = view._tag === "SignedOut" ? view.methods : []
    expect(sso).not.toHaveProperty("look")
    const text = (value: string): TreeNode => ({ type: "text", value })
    const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
      type: "root",
      children: [{ type: "paragraph", children }],
    })
    expect(keys?.look).toEqual({
      icon: "key-round",
      description: paragraph(
        text("Signs in with "),
        {
          type: "strong",
          children: [text("access keys")],
        },
        text("."),
      ),
      submit: "Use keys",
      help: [
        {
          question: "Where are my keys?",
          answer: paragraph(
            text("In the "),
            { type: "link", url: "https://example.com", title: null, children: [text("console")] },
            text("."),
          ),
        },
      ],
      fields: {
        accessKey: {
          placeholder: "AKIAEXAMPLE",
          help: paragraph(
            text("It starts with "),
            { type: "inlineCode", value: "AKIA" },
            text("."),
          ),
        },
        secretKey: { placeholder: "wJalrEXAMPLEKEY" },
      },
    })
  })

  // A runbook can make the look's markdown long: a tree is many times the size of its text.
  it("draws the markdown of a look as markdown up to 1,000 characters, and as its text, in a root, past them", async () => {
    const lookOf = async (text: string) => {
      const view = await withCloud(
        runbookOf(`<CloudLogin id="cloud" detect={false} lookText="${text}" />`),
        { cloud: cloud() },
        (rb) => rb.until("cloud", "SignedOut"),
      )
      const keys = view._tag === "SignedOut" ? view.methods[1]?.look : undefined
      return { keys, size: JSON.stringify(view).length }
    }
    const markdowns = (look: { keys?: MethodLookView | undefined }) => [
      look.keys?.description,
      look.keys?.help[0]?.answer,
      look.keys?.fields["accessKey"]?.help,
    ]
    const upTo = "*a* ".repeat(250)
    expect(upTo).toHaveLength(MAX_BLOCK_MARKDOWN_CHARS)
    for (const tree of markdowns(await lookOf(upTo)))
      expect(JSON.stringify(tree)).toContain('"type":"emphasis"')
    const over = `${upTo}b`
    expect(markdowns(await lookOf(over))).toEqual(
      Array.from({ length: 3 }, () => ({
        type: "root",
        children: [{ type: "text", value: over }],
      })),
    )
    const marks = "*a* ".repeat(1_400)
    expect(marks.split("*").length - 1).toBeLessThan(MAX_INLINE_MARKS)
    expect((await lookOf(marks)).size).toBeLessThan(25_000)
  })

  it("gives a field the picker the block's look lists for it, but not a secret field, or one the provider lists choices for", async () => {
    const keys = CLOUD_INFO.methods[1]!
    const info: ProviderInfo = {
      ...CLOUD_INFO,
      methods: [
        {
          ...keys,
          fields: [
            ...keys.fields,
            { name: "region", label: "Region", required: false, secret: false },
            {
              name: "zone",
              label: "Zone",
              required: false,
              secret: false,
              choices: [{ value: "a", label: "Zone A" }],
            },
            { name: "keyFile", label: "Key file", required: false, secret: false },
            { name: "token", label: "Token", required: false, secret: true },
            {
              name: "lane",
              label: "Lane",
              required: false,
              secret: false,
              choices: [{ value: "a", label: "Lane A" }],
            },
          ],
        },
      ],
    }
    const view = await withCloud(
      runbookOf('<CloudLogin id="cloud" detect={false} looks />'),
      { cloud: cloud({ info }) },
      (rb) => rb.until("cloud", "SignedOut"),
    )
    const fields = view._tag === "SignedOut" ? view.methods[0]?.look?.fields : undefined
    expect(fields?.["region"]).toEqual({ placeholder: "Select region...", picker: TOY_PICKER })
    expect(fields?.["secretKey"]).toEqual({ placeholder: "wJalrEXAMPLEKEY" })
    expect(fields?.["zone"]).toEqual({})
    expect(fields?.["keyFile"]).toEqual({
      placeholder: "/path/to/key.json",
      browse: { kind: "file" },
    })
    expect(fields?.["token"]).toEqual({})
    expect(fields?.["lane"]).toEqual({})
    expect(fields?.["region"]).toEqual({ placeholder: "Select region...", picker: TOY_PICKER })
  })

  it("is Unavailable, naming its block, method and field, when its look lists more than 1,000 choices for a field, and draws one that lists 1,000 whole", async () => {
    const keys = CLOUD_INFO.methods[1]!
    const info: ProviderInfo = {
      ...CLOUD_INFO,
      methods: [
        {
          ...keys,
          fields: [
            ...keys.fields,
            { name: "region", label: "Region", required: false, secret: false },
          ],
        },
      ],
    }
    const open = (regions: number) =>
      withCloud(
        runbookOf(`<CloudLogin id="cloud" detect={false} pickerSize={${regions}} />`),
        { cloud: cloud({ info }) },
        (rb) => rb.until("cloud", regions > 1000 ? "Unavailable" : "SignedOut"),
      )
    const fits = await open(1000)
    expect(
      fits._tag === "SignedOut" && fits.methods[0]?.look?.fields["region"]?.picker?.choices,
    ).toHaveLength(1000)
    const over = await open(1001)
    expect(over).toMatchObject({ _tag: "Unavailable", error: { kind: "providerFailed" } })
    const message = over._tag === "Unavailable" ? over.error.message : ""
    for (const part of ["CloudLogin", "cloud", "keys", "region", "1001", "1000"])
      expect(message).toContain(part)
  })

  it("gives its provider a sign-in's empty field as present, over the method's default, and the default for one the sign-in left out", async () => {
    const keys = CLOUD_INFO.methods[1]!
    const info: ProviderInfo = {
      ...CLOUD_INFO,
      methods: [
        {
          ...keys,
          fields: [
            ...keys.fields,
            { name: "region", label: "Region", required: false, secret: false },
          ],
        },
      ],
    }
    const keysFields = {
      accessKey: Redacted.make("AKIAKEYS"),
      secretKey: Redacted.make("tok-SECRET"),
    }
    await withCloud(
      '<CloudLogin id="cloud" detect={false} defaults={{ keys: { region: "eu-west-1" } }} />',
      { cloud: cloud({ info, signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", {
            _tag: "SignIn",
            method: "keys",
            fields: { ...keysFields, region: Redacted.make("") },
          })
          yield* rb.until("cloud", "Ready")
          yield* rb.act("cloud", { _tag: "SignOut" })
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields: keysFields })
          yield* rb.until("cloud", "Ready")
        }),
    )
    const regions = argsOf("cloud", "signIn").map(([, fields]) => {
      const held = fields as Record<string, Redacted.Redacted<string>>
      return Object.hasOwn(held, "region") ? Redacted.value(held["region"]!) : undefined
    })
    expect(regions).toEqual(["", "eu-west-1"])
  })

  it("refuses a sign-in with a method it doesn't offer, the person's or an agent's, naming the ones it does, and asks its provider nothing", async () => {
    const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      Effect.provideService(command, Caller, { origin: "agent" })
    const sso = { _tag: "SignIn", method: "sso", fields: {} } as const
    const refused: ActResult = {
      _tag: "NotOffered",
      field: "method",
      value: "sso",
      offered: ["keys"],
    }
    await withCloud(
      '<CloudLogin id="cloud" detect={false} methods={["keys"]} />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          expect(yield* rb.act("cloud", sso)).toEqual(refused)
          expect(yield* asAgent(rb.act("cloud", sso))).toEqual(refused)
          expect(yield* offeredBy(rb)).toEqual({ methods: ["keys"], defaultMethod: undefined })
        }),
      { settings: testSettingsStore({ agentAccess: true }) },
    )
    expect(callsOf("cloud")).toEqual(["open", "describe"])
  })

  it("is Unavailable when it offers a method its provider doesn't describe, naming the provider's, and stays so on Check again", async () => {
    const states = await withCloud(
      '<CloudLogin id="cloud" detect={false} methods={["keys", "passkey"]} />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          const first = yield* rb.until("cloud", "Unavailable")
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "Detecting")
          return [first, yield* rb.until("cloud", "Unavailable")]
        }),
    )
    for (const state of states)
      expect(state).toMatchObject({
        _tag: "Unavailable",
        error: {
          kind: "providerFailed",
          message: expect.stringMatching(
            /no sign-in method passkey, which CloudLogin offers: its methods are sso, keys\./,
          ),
        },
      })
    expect(callsOf("cloud")).toEqual(["open", "describe", "open", "describe"])
  })

  const CHOOSE =
    '<Form id="config">\n```yaml\n- name: m\n  type: string\n  default: sso\n- name: n\n  type: string\n  default: adc\n- name: region\n  type: string\n  default: eu-west-1\n```\n</Form>'

  const takesBack = cloud({
    signIn: () => Stream.make(signedIn(who("111"))),
    detect: (sources) =>
      Effect.succeed(
        Option.fromUndefinedOr(
          sources
            .map((source) =>
              source.kind === "values" && source.from === "cloud"
                ? { identity: who("111"), source: "cloud" }
                : source.kind === "named" && source.name === "adc"
                  ? { identity: who("111"), source: "adc" }
                  : undefined,
            )
            .find((detected) => detected !== undefined),
        ),
      ),
  })

  const triedAgain = () => askedOf("cloud").includes("cloud")

  it("takes back the login it signed in with, once started over, only while it still offers that method", async () => {
    const outcomes: Array<unknown> = []
    for (const next of [
      { m: "sso", region: "us-east-1" },
      { m: "keys", region: "eu-west-1" },
    ])
      outcomes.push(
        await withCloud(
          runbookOf(
            CHOOSE,
            '<CloudLogin id="cloud" account="111" role="Admin" detect={false} methods={["{{ .inputs.m }}", "keys"]} region="{{ .inputs.region }}" inputsId="config" />',
          ),
          { cloud: takesBack },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "SignedOut")
              yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
              yield* rb.until("cloud", "Ready")
              yield* rb.set("config", next)
              expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
              yield* rb.until("cloud", "Detecting")
              const state = yield* rb.until("cloud", next.m === "sso" ? "Ready" : "SignedOut")
              return { state: state._tag, triedAgain: triedAgain() }
            }),
        ),
      )
    expect(outcomes).toEqual([
      { state: "Ready", triedAgain: true },
      { state: "SignedOut", triedAgain: false },
    ])
  })

  it("takes back a login it found, once started over, only while it still detects from that source", async () => {
    const outcomes: Array<unknown> = []
    for (const next of [
      { n: "adc", region: "us-east-1" },
      { n: "gcloud", region: "eu-west-1" },
    ])
      outcomes.push(
        await withCloud(
          runbookOf(
            CHOOSE,
            '<CloudLogin id="cloud" account="111" role="Admin" sources={[]} named={["{{ .inputs.n }}"]} region="{{ .inputs.region }}" inputsId="config" />',
          ),
          { cloud: takesBack },
          (rb) =>
            Effect.gen(function* () {
              const atFirst = yield* rb.until("cloud", "Ready")
              expect(atFirst).toMatchObject({ source: "adc" })
              yield* rb.set("config", next)
              expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
              yield* rb.until("cloud", "Detecting")
              const state = yield* rb.until("cloud", next.n === "adc" ? "Ready" : "SignedOut")
              return { state: state._tag, triedAgain: triedAgain() }
            }),
        ),
      )
    expect(outcomes).toEqual([
      { state: "Ready", triedAgain: true },
      { state: "SignedOut", triedAgain: false },
    ])
  })

  it("takes back a login it found in a block's outputs, once started over, while it still detects from that block", async () => {
    await withCloud(
      runbookOf(
        CHOOSE,
        KEYS.replace('id="keys"', 'id="creds"'),
        '<CloudLogin id="cloud" account="111" role="Admin" sources={[]} keysFrom="creds" region="{{ .inputs.region }}" inputsId="config" />',
      ),
      {
        cloud: cloud({
          detect: (sources) =>
            Effect.succeed(
              Option.fromUndefinedOr(
                sources
                  .map((source) =>
                    source.kind === "values" && ["cloud", "creds"].includes(source.from)
                      ? { identity: who("111"), source: source.from }
                      : undefined,
                  )
                  .find((detected) => detected !== undefined),
              ),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("creds")
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ source: "creds" })
          yield* rb.set("config", { region: "us-east-1" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          yield* rb.until("cloud", "Detecting")
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(askedOf("cloud")).toEqual(["creds", "cloud"])
  })
})

describe("a level with no target", () => {
  it("chooses no target at an optional level, and is Ready with none", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: selecting(OPTIONAL_ROLE, roleNotChosen) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "role", optional: true },
          })
          expect(yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: null })).toEqual(
            { _tag: "Accepted" },
          )
          const state = yield* rb.until("cloud", "Ready")
          expect(state._tag === "Ready" && state.identity.targets.role).toBeNull()
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: null }]])
  })

  it("refuses no target at a level that is not optional", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: selecting(CLOUD_INFO, roleNotChosen) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "ChoosingTarget")
          expect(yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: null })).toEqual(
            { _tag: "NotOffered", field: "id", value: null, offered: ["Admin", "ReadOnly"] },
          )
          expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("ChoosingTarget")
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: null })).toEqual(
            { _tag: "NotOffered", field: "id", value: null, offered: [] },
          )
          expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: who("111", "ReadOnly"),
          })
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "ReadOnly" }]])
  })

  it("takes a detected login with no target at an optional level: Ready if pinned, else Found", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: selecting(OPTIONAL_ROLE, who("111", null)) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "Ready")
          expect(state._tag === "Ready" && state.identity.targets.role).toBeNull()
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])

    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: selecting(OPTIONAL_ROLE, who("111", null)) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "Found")).toMatchObject({ identity: who("111", null) })
          yield* rb.act("cloud", { _tag: "Confirm" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ identity: who("111", null) })
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Found", "Confirming", "Ready"])
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
  })

  it("refuses a login the provider settles as having no target at an optional level the block pins", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" account="111" role="Admin" />', DEPLOY),
      {
        cloud: cloud({
          info: OPTIONAL_ROLE,
          detect: () => found(who("111", null)),
          select: () => Effect.succeed(who("111", null)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* settles(rb, "cloud")).toMatchObject({
            _tag: "SignedOut",
            lastError: { kind: "pinMismatch" },
          })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
          expect((yield* rb.outputs).cloud).toBeUndefined()
        }),
    )
    expect(callsOf("cloud")).not.toContain("env")
  })

  it("changes a Ready block's optional level to no target and back", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: selecting(OPTIONAL_ROLE, who("111")) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: null })).toEqual(
            { _tag: "Accepted" },
          )
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ identity: who("111", null) })
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: who("111", "ReadOnly"),
          })
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([
      [{ account: "111", role: null }],
      [{ account: "111", role: "ReadOnly" }],
    ])
    expect(argsOf("cloud", "targets")).toEqual([
      ["role", Option.some("111"), Option.none()],
      ["role", Option.some("111"), Option.none()],
    ])
  })

  const withoutRole = (detected: Identity = who("111", null)) =>
    cloud({
      info: CLOUD_INFO,
      detect: () => found(detected),
      targets: () =>
        Effect.fail(
          credentialError("invalidParams", "There is no role to choose for these credentials."),
        ),
      select: (targets) => Effect.succeed(who(targets.account ?? "", null)),
    })

  const rowsOf = (state: CredentialState) =>
    "identity" in state && state.identity !== undefined ? Object.keys(state.identity.targets) : []

  it("settles a level that is not optional when the provider answers no target for it: Ready with no row for it, and the level never listed", async () => {
    await withCloud('<CloudLogin id="cloud" account="111" />', { cloud: withoutRole() }, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "Ready")
        expect(rowsOf(state)).toEqual(["account"])
      }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
  })

  it("settles it for a login the person confirms, and shows it no row for it either", async () => {
    await withCloud('<CloudLogin id="cloud" />', { cloud: withoutRole() }, (rb) =>
      Effect.gen(function* () {
        expect(rowsOf(yield* rb.until("cloud", "Found"))).toEqual(["account"])
        yield* rb.act("cloud", { _tag: "Confirm" })
        expect(rowsOf(yield* rb.until("cloud", "Ready"))).toEqual(["account"])
      }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
  })

  it("refuses a pin at a level the login has no target at, naming the pin and saying the credentials have no such level, and selects nothing", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" role="Admin" />',
      { cloud: withoutRole() },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.lastError).toMatchObject({
            kind: "pinMismatch",
            message:
              "The block pins role Admin; these credentials have no role level (arn:cloud::111:role/none).",
          })
        }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect"])
  })

  it("selects the levels it can, and never sends a null for one that is not optional", async () => {
    const accountNotChosen: Identity = { ...who("111", null), targets: { role: null } }
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: withoutRole(accountNotChosen) },
      (rb) =>
        Effect.gen(function* () {
          expect(rowsOf(yield* rb.until("cloud", "Ready"))).toEqual(["account"])
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111" }]])
  })
})

describe("a login that cannot be used", () => {
  it("shows the missing roles as the error, and stays signed out", async () => {
    const unmet = [{ kind: "roles" as const, roles: [{ role: "Contributor" }] }]
    await withCloud(
      runbookOf('<CloudLogin id="cloud" detect={false} />', DEPLOY),
      {
        cloud: cloud({
          signIn: () =>
            Stream.fail(credentialError("requirementNotMet", "Missing Contributor.", { unmet })),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          expect(yield* rb.until("cloud", "RequirementNotMet")).toEqual({
            _tag: "RequirementNotMet",
            unmet,
            message: "Missing Contributor.",
          })
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error).toMatchObject({
            kind: "requirementNotMet",
            message: `${LACKS} The provider said: Missing Contributor.`,
            unmet,
          })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
          expect((yield* rb.outputs).cloud).toBeUndefined()
        }),
    )
    expect(callsOf("cloud")).not.toContain("env")
  })

  it("is signed out when the provider says a target wants the person, and keeps which target and level it named", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" detect={false} />', DEPLOY),
      {
        cloud: cloud({
          signIn: () =>
            Stream.fail(
              credentialError("interactionRequired", "It wants multi-factor authentication.", {
                interaction: { level: "tenant", id: "t-2" },
              }),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.lastError).toMatchObject({
            kind: "interactionRequired",
            interaction: { level: "tenant", id: "t-2" },
          })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
        }),
    )
  })

  it("is RequirementNotMet when a detected login lacks what the block requires", async () => {
    const unmet = [{ kind: "scopes" as const, scopes: ["repo"] }]
    await withCloud(
      '<CloudLogin id="cloud" scopes={["repo"]} />',
      {
        cloud: cloud({
          detect: () =>
            Effect.fail(credentialError("requirementNotMet", "No repo scope.", { unmet })),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "RequirementNotMet")).toEqual({
            _tag: "RequirementNotMet",
            unmet,
            message: "No repo scope.",
          })
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error).toMatchObject({
            kind: "requirementNotMet",
            message: `${LACKS} The provider said: No repo scope.`,
            unmet,
          })
          yield* rb.act("cloud", { _tag: "SignOut" })
          yield* rb.until("cloud", "SignedOut")
        }),
    )
    expect(argsOf("cloud", "detect")[0]?.[1]).toEqual({ pins: {}, requirements: unmet })
  })

  describe("when the provider refuses the target chosen", () => {
    const accountOnly: Identity = {
      ...who("111"),
      targets: { account: who("111").targets.account! },
    }
    const choosing = (error: CredentialError, ends: CredentialStateTag) =>
      withCloud(
        '<CloudLogin id="cloud" account="111" />',
        {
          cloud: cloud({
            detect: () => found(accountOnly),
            targets: () =>
              Effect.succeed([
                { id: "Admin", name: "Admin" },
                { id: "ReadOnly", name: "ReadOnly" },
              ]),
            select: () => Effect.fail(error),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "ChoosingTarget")
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
            return yield* rb.until("cloud", ends)
          }),
      )

    it("is RequirementNotMet, naming the login, for one that lacks what the block requires", async () => {
      const unmet = [{ kind: "roles" as const, roles: [{ role: "Contributor" }] }]
      expect(
        await choosing(
          credentialError("requirementNotMet", "Missing Contributor.", { unmet }),
          "RequirementNotMet",
        ),
      ).toEqual({
        _tag: "RequirementNotMet",
        identity: accountOnly,
        unmet,
        message: "Missing Contributor.",
      })
    })

    it("is SignedOut, not Unavailable, for a tool it finds missing only then", async () => {
      expect(
        await choosing(credentialError("toolMissing", "Install the cloud CLI."), "SignedOut"),
      ).toMatchObject({
        lastError: { kind: "toolMissing", message: "Install the cloud CLI." },
      })
    })
  })

  it("says to install the Azure CLI when it's missing", async () => {
    const AZ = { name: "az", installUrl: "https://aka.ms/installazurecli" }
    let opened = 0
    await withCloud(
      '<CloudLogin id="cloud" />',
      {
        cloud: (config) =>
          ++opened === 1
            ? cloud({
                detect: () =>
                  Effect.fail(
                    credentialError("toolMissing", "Install the Azure CLI.", { tool: AZ }),
                  ),
              })(config)
            : cloud()(config),
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "Unavailable")).toMatchObject({
            error: { kind: "toolMissing", tool: AZ, message: "Install the Azure CLI." },
          })
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error).toMatchObject({ tool: AZ })
          expect(yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })).toEqual({
            _tag: "NotAllowed",
            state: "Unavailable",
          })
          yield* rb.act("cloud", { _tag: "CheckAgain" })
          yield* rb.until("cloud", "SignedOut")
        }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "open", "describe", "detect"])
  })

  const keysUnavailable = cloud({
    info: {
      ...CLOUD_INFO,
      methods: CLOUD_INFO.methods.map((method) =>
        method.name === "keys"
          ? { ...method, unavailable: credentialError("toolMissing", "Install the keys tool.") }
          : method,
      ),
    },
  })

  it("lists an unavailable method with its reason, and refuses a sign-in with it", async () => {
    await withCloud('<CloudLogin id="cloud" detect={false} />', { cloud: keysUnavailable }, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "SignedOut")
        expect(
          state._tag === "SignedOut" &&
            state.methods.map((method) => [method.name, method.unavailable?.kind]),
        ).toEqual([
          ["sso", undefined],
          ["keys", "toolMissing"],
        ])
        expect(yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields: {} })).toEqual({
          _tag: "NotOffered",
          field: "method",
          value: "keys",
          offered: ["sso"],
        })
      }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "SignedOut"])
    expect(callsOf("cloud")).toEqual(["open", "describe"])
  })

  const keysUnavailableFor = (kind: CredentialError["kind"], fields = true) =>
    cloud({
      info: {
        ...CLOUD_INFO,
        methods: CLOUD_INFO.methods.map((method) => ({
          ...method,
          fields:
            method.name === "keys" && !fields
              ? []
              : [
                  ...method.fields,
                  { name: "region", label: "Region", required: false, secret: false },
                ],
          ...(method.name === "keys"
            ? { unavailable: credentialError(kind, "The keys are not set up.") }
            : {}),
        })),
      },
      signIn: (_method, given) =>
        Object.hasOwn(given, "accessKey")
          ? Stream.make(signedIn(who("111")))
          : Stream.fail(credentialError("invalidParams", "The keys are not set up: give them.")),
    })

  const keysOf = (
    kind: CredentialError["kind"],
    defaults: string,
    typed: Readonly<Record<string, string>> = {},
    fields = true,
  ) =>
    withCloud(
      `<CloudLogin id="cloud" detect={false} defaults={${defaults}} />`,
      { cloud: keysUnavailableFor(kind, fields) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          const answer = yield* rb.act("cloud", {
            _tag: "SignIn",
            method: "keys",
            fields: Object.fromEntries(
              Object.entries(typed).map(([name, text]) => [name, Redacted.make(text)]),
            ),
          })
          const after =
            answer._tag === "Accepted"
              ? yield* Effect.raceFirst(rb.until("cloud", "Ready"), rb.until("cloud", "SignedOut"))
              : undefined
          return {
            keys:
              state._tag === "SignedOut" ? state.methods.find((m) => m.name === "keys") : undefined,
            answer,
            after,
          }
        }),
    )

  it("offers a method its provider says is not configured when the block gives it a field of its own, with no note, and signs in with the block's fields", async () => {
    const { keys, answer } = await keysOf(
      "notConfigured",
      '{ keys: { accessKey: "AKIA1", secretKey: "block-SECRET" } }',
    )
    expect(keys?.unavailable).toBeUndefined()
    expect(answer).toEqual({ _tag: "Accepted" })
    const [, fields] = argsOf("cloud", "signIn")[0] ?? []
    const given = fields as Record<string, Redacted.Redacted<string>>
    expect(Object.keys(given).sort()).toEqual(["accessKey", "secretKey"])
  })

  it("offers a method its provider says is not configured with its reason as a note when the block gives it nothing, an empty field of its own, or only a field every method has, and signs in with what the person types", async () => {
    for (const defaults of [
      "{}",
      '{ keys: { region: "eu-west-1" } }',
      '{ keys: { accessKey: "" } }',
      '{ keys: { accessKey: "", secretKey: "", region: "eu-west-1" } }',
    ]) {
      const { keys, answer, after } = await keysOf("notConfigured", defaults, {
        accessKey: "AKIA2",
        secretKey: "typed-SECRET",
      })
      expect(keys?.unavailable).toMatchObject({
        kind: "notConfigured",
        message: "The keys are not set up.",
      })
      expect(answer).toEqual({ _tag: "Accepted" })
      expect(after?._tag).toBe("Ready")
      const [, fields] = argsOf("cloud", "signIn").at(-1) ?? []
      const given = fields as Record<string, Redacted.Redacted<string>>
      expect(Redacted.value(given.accessKey!)).toBe("AKIA2")
    }
  })

  it("shows the provider's refusal, in its words, of a sign-in with a method not configured that is given nothing", async () => {
    const { answer, after } = await keysOf("notConfigured", "{}")
    expect(answer).toEqual({ _tag: "Accepted" })
    expect(after).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "invalidParams", message: "The keys are not set up: give them." },
    })
  })

  it("leaves a method unavailable for any other reason, whatever the block gives it or the person types", async () => {
    for (const kind of ["toolMissing", "providerFailed", "accessDenied"] as const) {
      const { keys, answer } = await keysOf(kind, '{ keys: { accessKey: "AKIA1" } }', {
        accessKey: "AKIA2",
      })
      expect(keys?.unavailable).toMatchObject({ kind })
      expect(answer).toMatchObject({ _tag: "NotOffered", field: "method", value: "keys" })
    }
  })

  it("leaves a method not configured unavailable when it has no field to give, as a sign-in nobody can set up", async () => {
    const { keys, answer } = await keysOf("notConfigured", "{}", {}, false)
    expect(keys?.unavailable).toMatchObject({ kind: "notConfigured" })
    expect(answer).toMatchObject({ _tag: "NotOffered", field: "method", value: "keys" })
  })

  it("does not default to an unavailable method", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} method="keys" />',
      { cloud: keysUnavailable },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "SignedOut")).not.toHaveProperty("defaultMethod")
        }),
    )
  })

  it("is unavailable when the block's provider does not exist", async () => {
    await withCloud('<GitLogin id="git" />', {}, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.until("git", "Unavailable")).toMatchObject({
          error: { kind: "providerFailed", message: "There is no credential provider named git." },
        })
        expect(asCredential(yield* rb.view("git")).credential?._tag).toBe("Unavailable")
        expect((yield* rb.view("git")).actions).toEqual(["credential"])
      }),
    )
  })

  it("is unavailable when its provider may set a name the block declares neither in envNames nor as an output", async () => {
    const extra = cloud({ info: { ...CLOUD_INFO, names: [...CLOUD_INFO.names, "CLOUD_SECRET"] } })
    await withCloud('<CloudLogin id="cloud" />', { cloud: extra }, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.until("cloud", "Unavailable")).toMatchObject({
          error: {
            kind: "providerFailed",
            message:
              "The cloud credential provider may set CLOUD_SECRET, which CloudLogin declares neither in envNames nor as an output. The app and the provider do not match: update the app.",
          },
        })
      }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe"])
  })

  it("takes a provider's defect as the provider failing", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => Effect.die(new Error("segfault")) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "Unavailable")).toMatchObject({
            error: { kind: "providerFailed" },
          })
        }),
    )
  })
})

describe("the provider's words, in each place the state carries them", () => {
  const MEGABYTE = "x".repeat(1_048_000)
  const NOTE = "… cut here: the provider's text is 1,048,000 characters long."
  const PAGE = `${"x".repeat(MAX_PROVIDER_WORDS - NOTE.length)}${NOTE}`
  const VIEW_BOUND = 4 * MAX_PROVIDER_WORDS

  it("sends words no longer than a plugin's line may hold", () => {
    expect(MEGABYTE.length).toBeLessThanOrEqual(PLUGIN_LIMITS.maxLineBytes)
  })

  it("cuts a RequirementNotMet's message to a page, in the state, the status and the block's view", async () => {
    const unmet = [{ kind: "scopes" as const, scopes: ["repo"] }]
    await withCloud(
      '<CloudLogin id="cloud" scopes={["repo"]} />',
      {
        cloud: cloud({
          detect: () => Effect.fail(credentialError("requirementNotMet", MEGABYTE, { unmet })),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "RequirementNotMet")).toEqual({
            _tag: "RequirementNotMet",
            unmet,
            message: PAGE,
          })
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error.message).toBe(
            `${LACKS} The provider said: ${PAGE}`,
          )
          expect(JSON.stringify(yield* rb.view("cloud")).length).toBeLessThan(VIEW_BOUND)
        }),
    )
  })

  it.each([
    ["no", ""],
    ["blank", " \n\t"],
  ])(
    "keeps no message for a RequirementNotMet whose provider gave %s words, so the status says the engine's sentence alone",
    async (_, words) => {
      const unmet = [{ kind: "scopes" as const, scopes: ["repo"] }]
      await withCloud(
        '<CloudLogin id="cloud" scopes={["repo"]} />',
        {
          cloud: cloud({
            detect: () => Effect.fail(credentialError("requirementNotMet", words, { unmet })),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            expect(yield* rb.until("cloud", "RequirementNotMet")).toEqual({
              _tag: "RequirementNotMet",
              unmet,
            })
            const status = yield* rb.status("cloud")
            expect(status?._tag === "Failed" && status.error.message).toBe(LACKS)
          }),
      )
    },
  )

  it("cuts a refused login's error to a page", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => Effect.fail(credentialError("accessDenied", MEGABYTE)) }) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.lastError?.message).toBe(PAGE)
          expect(JSON.stringify(yield* rb.view("cloud")).length).toBeLessThan(VIEW_BOUND)
        }),
    )
  })

  it("cuts an Unavailable's error to a page, in the state and the status", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => Effect.fail(credentialError("toolMissing", MEGABYTE)) }) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "Unavailable")
          expect(state._tag === "Unavailable" && state.error.message).toBe(PAGE)
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error.message).toBe(PAGE)
          expect(JSON.stringify(yield* rb.view("cloud")).length).toBeLessThan(VIEW_BOUND)
        }),
    )
  })

  it("cuts an unavailable method's reason to a page", async () => {
    const unusable = cloud({
      info: {
        ...CLOUD_INFO,
        methods: CLOUD_INFO.methods.map((method) =>
          method.name === "keys"
            ? { ...method, unavailable: credentialError("toolMissing", MEGABYTE) }
            : method,
        ),
      },
    })
    await withCloud('<CloudLogin id="cloud" detect={false} />', { cloud: unusable }, (rb) =>
      Effect.gen(function* () {
        const state = yield* rb.until("cloud", "SignedOut")
        expect(
          state._tag === "SignedOut" &&
            state.methods.map((method) => [method.name, method.unavailable?.message]),
        ).toEqual([
          ["sso", undefined],
          ["keys", PAGE],
        ])
        expect(JSON.stringify(yield* rb.view("cloud")).length).toBeLessThan(VIEW_BOUND)
      }),
    )
  })
})

describe("a secret in the provider's words", () => {
  const OWN = "tok-own-SECRET-0042"
  const BASE = "key-base-SECRET-0042"
  const REGISTERED = "tok-registered-SECRET-0042"
  const processEnvironment = { CLOUD_TOKEN: OWN, DEPLOY_API_KEY: BASE, PATH: "/usr/bin" }
  const WORDS = `Refused ${OWN}, ${BASE} and ${REGISTERED} on /usr/bin.`
  const SHOWN = "Refused [REDACTED], [REDACTED] and [REDACTED] on /usr/bin."
  const expectNoSecret = (view: unknown) => {
    const seen = JSON.stringify([view, log])
    expect([OWN, BASE, REGISTERED].filter((secret) => seen.includes(secret))).toEqual([])
  }

  const withSecrets = <A>(
    runbook: string,
    script: Partial<ScriptedProvider>,
    use: UseEnvSession<A>,
  ): Promise<A> => {
    registerSecret(REGISTERED)
    return withCloud(runbook, { cloud: cloud(script) }, use, { processEnvironment }).finally(
      clearRegisteredSecrets,
    )
  }

  it("redacts it from a RequirementNotMet's message, in the state and the status", async () => {
    let view: unknown
    await withSecrets(
      '<CloudLogin id="cloud" />',
      { detect: () => Effect.fail(credentialError("requirementNotMet", WORDS)) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "RequirementNotMet")
          expect(state._tag === "RequirementNotMet" && state.message).toBe(SHOWN)
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error.message).toBe(
            `${LACKS} The provider said: ${SHOWN}`,
          )
          view = yield* rb.view("cloud")
        }),
    )
    expectNoSecret(view)
  })

  it("redacts it from a refused login's last error", async () => {
    let view: unknown
    await withSecrets(
      '<CloudLogin id="cloud" />',
      { detect: () => Effect.fail(credentialError("accessDenied", WORDS)) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.lastError?.message).toBe(SHOWN)
          view = yield* rb.view("cloud")
        }),
    )
    expectNoSecret(view)
  })

  it("redacts it from the name of the target a refused login wants the person to sign in to", async () => {
    let view: unknown
    await withSecrets(
      '<CloudLogin id="cloud" />',
      {
        detect: () =>
          Effect.fail(
            credentialError("interactionRequired", "Sign in to it.", {
              interaction: { level: "account", id: "222222222222", name: `Staging ${OWN}` },
            }),
          ),
      },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(state._tag === "SignedOut" && state.lastError?.interaction?.name).toBe(
            "Staging [REDACTED]",
          )
          view = yield* rb.view("cloud")
        }),
    )
    expectNoSecret(view)
  })

  it("redacts it from an Unavailable's error, in the state and the status", async () => {
    let view: unknown
    await withSecrets(
      '<CloudLogin id="cloud" />',
      { detect: () => Effect.fail(credentialError("toolMissing", WORDS)) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "Unavailable")
          expect(state._tag === "Unavailable" && state.error.message).toBe(SHOWN)
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error.message).toBe(SHOWN)
          view = yield* rb.view("cloud")
        }),
    )
    expectNoSecret(view)
  })

  it("redacts it from an unavailable method's reason", async () => {
    let view: unknown
    await withSecrets(
      '<CloudLogin id="cloud" detect={false} />',
      {
        info: {
          ...CLOUD_INFO,
          methods: CLOUD_INFO.methods.map((method) =>
            method.name === "keys"
              ? { ...method, unavailable: credentialError("toolMissing", WORDS) }
              : method,
          ),
        },
      },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          expect(
            state._tag === "SignedOut" &&
              state.methods.find((method) => method.name === "keys")?.unavailable?.message,
          ).toBe(SHOWN)
          view = yield* rb.view("cloud")
        }),
    )
    expectNoSecret(view)
  })

  it("redacts it from a run's failure, and cuts it there, when the provider can't give the env", async () => {
    let ended: unknown
    let envCalls = 0
    await withSecrets(
      runbookOf(pinned, DEPLOY),
      {
        detect: () => found(who("111")),
        env: Effect.suspend(() =>
          (envCalls += 1) === 1
            ? Effect.succeed(cloudEnv("tok-SECRET"))
            : Effect.fail(credentialError("network", `${WORDS} ${"x".repeat(1_048_000)}`)),
        ),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("deploy")
          ended = yield* rb.wait("deploy")
        }),
    )
    const message =
      typeof ended === "object" && ended !== null && "error" in ended
        ? String((ended.error as { message?: unknown }).message)
        : ""
    expect(message.startsWith(`cloud could not give the run its credentials: ${SHOWN} x`)).toBe(
      true,
    )
    expect(message).toMatch(/… cut here: the provider's text is [\d,]+ characters long\.$/)
    expect(message.length).toBeLessThan(MAX_PROVIDER_WORDS + 100)
    expectNoSecret(ended)
  })

  it("redacts it before the cut, so no part of it is left where the page ends", async () => {
    const note = "… cut here: the provider's text is 1,047,991 characters long."
    // The secret starts four units before the cut: cut first, its start would be left.
    const at = MAX_PROVIDER_WORDS - note.length - 4
    const words = `${"x".repeat(at)}${OWN}`.padEnd(1_048_000, "x")
    await withSecrets(
      '<CloudLogin id="cloud" />',
      { detect: () => Effect.fail(credentialError("accessDenied", words)) },
      (rb) =>
        Effect.gen(function* () {
          const state = yield* rb.until("cloud", "SignedOut")
          const shown = state._tag === "SignedOut" ? state.lastError?.message : undefined
          expect(shown).toBe(`${"x".repeat(at)}[RED${note}`)
          expect(shown).not.toContain(OWN.slice(0, 4))
        }),
    )
  })
})

const UNRELATED = runbookOf(
  '<Script id="other" label="other" ends={["never"]} />',
  '<Script id="quick" label="quick" />',
)

const sessionStaysOpen = (rb: EnvSession) =>
  Effect.gen(function* () {
    yield* rb.start("other")
    expect(yield* rb.status("other")).toEqual({ _tag: "Running" })
    yield* rb.stop("other")
    expect(yield* rb.run("quick")).toEqual(done)
  }).pipe(Effect.timeoutOption("2 seconds"), Effect.map(Option.isSome))

describe("changing a ready block's target", () => {
  const CHANGEABLE_ROLES = [
    { id: "Admin", name: "Admin" },
    { id: "ReadOnly", name: "ReadOnly" },
  ]
  const BLOCK = '<CloudLogin id="cloud" account="111" />'
  const changeRole = { _tag: "ChangeTarget", level: "role" } as const
  const changing = (script: Partial<ScriptedProvider> = {}) =>
    cloud({
      detect: () => found(who("111")),
      targets: () => Effect.succeed(CHANGEABLE_ROLES),
      select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
      ...script,
    })

  it("lists the level's targets and waits for the person, with the target the block has marked and nothing selected", async () => {
    await withCloud(BLOCK, { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        expect(yield* rb.act("cloud", changeRole)).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
          level: { name: "role" },
          options: CHANGEABLE_ROLES,
          current: "Admin",
          identity: who("111"),
        })
        expect(yield* rb.status("cloud")).toEqual({ _tag: "Idle" })
      }),
    )
    expect(argsOf("cloud", "targets")).toEqual([["role", Option.some("111"), Option.none()]])
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it("changes the target to the one the person chooses, and the block is Ready with it", async () => {
    await withCloud(BLOCK, { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", changeRole)
        yield* rb.until("cloud", "ChoosingTarget")
        expect(
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }),
        ).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("cloud", "Ready")).toMatchObject({
          identity: who("111", "ReadOnly"),
        })
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "ReadOnly" }]])
  })

  it("refuses a level the block pins, or has not, naming the levels it offers", async () => {
    await withCloud(BLOCK, { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        for (const level of ["account", "nowhere"])
          expect(yield* rb.act("cloud", { _tag: "ChangeTarget", level })).toEqual({
            _tag: "NotOffered",
            field: "level",
            value: level,
            offered: ["role"],
          })
        expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("Ready")
      }),
    )
    expect(argsOf("cloud", "targets")).toEqual([])
  })

  it("refuses a level the request fixes for the login's kind, to ChangeTarget and to ChooseTarget alike, and takes it for another kind", async () => {
    const fixedFor = (kind: string) =>
      `<CloudLogin id="cloud" account="111" levels={{ role: { fixedFor: ["${kind}"] } }} />`
    await withCloud(fixedFor("role"), { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        for (const action of [
          changeRole,
          { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const,
        ])
          expect(yield* rb.act("cloud", action)).toEqual({
            _tag: "NotOffered",
            field: "level",
            value: "role",
            offered: [],
          })
        expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("Ready")
      }),
    )
    expect(argsOf("cloud", "targets")).toEqual([])
    await withCloud(fixedFor("user"), { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        expect(yield* rb.act("cloud", changeRole)).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "ChoosingTarget")
      }),
    )
  })

  it("stays Ready, saying why, when the provider cannot list the level, and a run still gets the values", async () => {
    await withCloud(
      runbookOf(BLOCK, DEPLOY),
      { cloud: changing({ targets: () => Effect.fail(credentialError("network", "Offline.")) }) },
      (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* rb.until("cloud", "Ready")
          expect(yield* rb.act("cloud", changeRole)).toEqual({
            _tag: "ListingFailed",
            level: "role",
            message: "Offline.",
          })
          expect((yield* credentialOf(rb, "cloud")).credential).toEqual(wasReady)
          expect(yield* rb.run("deploy")).toEqual(done)
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
  })

  it("keeps the login and the picker, saying why, when the provider refuses the choice, and Cancel goes back to the Ready it was", async () => {
    const MFA = "AADSTS50076: you must use multi-factor authentication to access 'ReadOnly'."
    await withCloud(
      runbookOf(BLOCK, DEPLOY),
      {
        cloud: changing({ select: () => Effect.fail(credentialError("accessDenied", MFA)) }),
      },
      (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* rb.until("cloud", "Ready")
          yield* rb.act("cloud", changeRole)
          yield* rb.until("cloud", "ChoosingTarget")
          expect(
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }),
          ).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "role" },
            options: CHANGEABLE_ROLES,
            current: "Admin",
            lastError: { kind: "accessDenied", message: MFA },
          })
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({
            CLOUD_TOKEN: "tok-SECRET",
            CLOUD_ACCOUNT: "111",
          })
        }),
    )
    expect(movesOf("cloud")).toEqual([
      "Detecting",
      "Ready",
      "ChoosingTarget",
      "ChoosingTarget",
      "Ready",
    ])
  })

  it("keeps the login and the level it was at, saying why, when the provider cannot list the next level, and a choice there goes on", async () => {
    const ACCOUNTS = [
      { id: "111", name: "acct-111" },
      { id: "222", name: "acct-222" },
    ]
    let offline = true
    await withCloud(
      '<CloudLogin id="cloud" />',
      {
        cloud: changing({
          targets: (level) =>
            level === "account"
              ? Effect.succeed(ACCOUNTS)
              : offline
                ? Effect.fail(credentialError("network", "Offline."))
                : Effect.succeed(CHANGEABLE_ROLES),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          const wasReady = yield* rb.until("cloud", "Ready")
          yield* rb.act("cloud", { _tag: "ChangeTarget", level: "account" })
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: "222" })
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "account" },
            options: ACCOUNTS,
            current: "111",
            lastError: { kind: "network", message: "Offline." },
          })
          offline = false
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: "222" })
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "role" },
            chosen: { account: { id: "222" } },
          })
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it("redacts the provider's words when it cannot list the level, cuts them to a page and marks each invisible character", async () => {
    const TOKEN = "tok-listing-SECRET-0042"
    let acted: unknown
    await withCloud(
      BLOCK,
      {
        cloud: changing({
          targets: () =>
            Effect.fail(
              credentialError(
                "providerFailed",
                `Down ${TOKEN}\u202e ${"x".repeat(1_048_000)}\u001b`,
              ),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          acted = yield* rb.act("cloud", changeRole)
        }),
      { processEnvironment: { CLOUD_TOKEN: TOKEN } },
    )
    expect(acted).toMatchObject({ _tag: "ListingFailed", level: "role" })
    const message =
      acted !== null && typeof acted === "object" && "message" in acted ? String(acted.message) : ""
    expect(message.startsWith("Down [REDACTED][U+202E] xxx")).toBe(true)
    expect(message.length).toBe(MAX_PROVIDER_WORDS + "[U+202E]".length - 1)
    expect(message).not.toContain(TOKEN)
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u)
  })

  it("goes back to the Ready it was on Cancel: the same state and values, and no call to the provider", async () => {
    await withCloud(runbookOf(BLOCK, DEPLOY), { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        const wasReady = yield* rb.until("cloud", "Ready")
        const outputs = (yield* rb.outputs).cloud
        yield* rb.act("cloud", changeRole)
        yield* rb.until("cloud", "ChoosingTarget")
        const made = calls.length
        expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
        expect(calls.length).toBe(made)
        expect((yield* rb.outputs).cloud).toEqual(outputs)
        expect(yield* rb.run("deploy")).toEqual(done)
        expect(rb.envOf("deploy")).toMatchObject({
          CLOUD_TOKEN: "tok-SECRET",
          CLOUD_ACCOUNT: "111",
        })
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "ChoosingTarget", "Ready"])
  })

  it("goes back after a level was chosen and the next is waiting, with nothing selected", async () => {
    const ACCOUNTS = [
      { id: "111", name: "acct-111" },
      { id: "222", name: "acct-222" },
    ]
    await withCloud(
      '<CloudLogin id="cloud" />',
      {
        cloud: changing({
          detect: () => found(who("111")),
          targets: (level) => Effect.succeed(level === "account" ? ACCOUNTS : CHANGEABLE_ROLES),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          const wasReady = yield* rb.until("cloud", "Ready")
          yield* rb.act("cloud", { _tag: "ChangeTarget", level: "account" })
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "account" },
            current: "111",
          })
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: "222" })
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            level: { name: "role" },
            chosen: { account: { id: "222" } },
          })
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
        }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it("goes back from the choice an id the level does not list opens", async () => {
    await withCloud(BLOCK, { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        const wasReady = yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Nope" })
        yield* rb.until("cloud", "ChoosingTarget")
        expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it("names the level a block that offers a change has a button for: the first it does not pin", async () => {
    const levelOf = (block: string) =>
      withCloud(block, { cloud: changing() }, (rb) =>
        Effect.map(rb.until("cloud", "Ready"), (state) =>
          state._tag === "Ready" ? state.change : undefined,
        ),
      )
    expect(
      await levelOf(
        '<CloudLogin id="cloud" account="111" levels={{ account: { offersChange: true }, role: { offersChange: true } }} />',
      ),
    ).toEqual({
      level: "role",
      label: "Role",
    })
    expect(
      await withCloud(
        '<CloudLogin id="cloud" levels={{ account: { offersChange: true }, role: { offersChange: true } }} />',
        { cloud: changing() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Found")
            yield* rb.act("cloud", { _tag: "Confirm" })
            const state = yield* rb.until("cloud", "Ready")
            return state._tag === "Ready" ? state.change : undefined
          }),
      ),
    ).toEqual({ level: "account", label: "Account" })
    expect(
      await levelOf(
        '<CloudLogin id="cloud" account="111" role="Admin" levels={{ account: { offersChange: true }, role: { offersChange: true } }} />',
      ),
    ).toBeUndefined()
  })

  it("names no level for a block that does not offer a change, though the engine takes one", async () => {
    await withCloud(BLOCK, { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.until("cloud", "Ready")).not.toHaveProperty("change")
        expect(yield* rb.act("cloud", changeRole)).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "ChoosingTarget")
      }),
    )
  })

  it("names no level when the first the block does not pin offers no change, though a later one does", async () => {
    const changeOn = (offers: string) =>
      withCloud(
        `<CloudLogin id="cloud" levels={{ ${offers}: { offersChange: true } }} />`,
        { cloud: changing() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Found")
            yield* rb.act("cloud", { _tag: "Confirm" })
            const state = yield* rb.until("cloud", "Ready")
            return state._tag === "Ready" ? state.change : undefined
          }),
      )
    expect(await changeOn("account")).toEqual({ level: "account", label: "Account" })
    expect(await changeOn("role")).toBeUndefined()
  })

  it("names the level again on the Ready that Cancel goes back to, and on the one a change makes", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" levels={{ account: { offersChange: true }, role: { offersChange: true } }} />',
      { cloud: changing() },
      (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* rb.until("cloud", "Ready")
          const change = { level: "role", label: "Role" }
          expect(wasReady).toMatchObject({ change })
          yield* rb.act("cloud", changeRole)
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "Cancel" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({ change })
          yield* rb.act("cloud", changeRole)
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: who("111", "ReadOnly"),
            change,
          })
        }),
    )
  })

  const JOB = '<Script id="job" label="job" ends={["never"]} envFrom={["cloud"]} />'

  it("is refused while a run that takes the block's login is running, and taken once it has ended", async () => {
    await withCloud(runbookOf(BLOCK, JOB), { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        const wasReady = yield* rb.until("cloud", "Ready")
        yield* rb.start("job")
        expect(yield* rb.status("job")).toEqual({ _tag: "Running" })
        const inUse: ActResult = { _tag: "InUse", by: [blockId("job")] }
        expect(yield* rb.act("cloud", changeRole)).toEqual(inUse)
        expect(yield* credentialOf(rb, "cloud")).toMatchObject({ credential: wasReady })
        yield* rb.stop("job")
        expect(yield* rb.act("cloud", changeRole)).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "ChoosingTarget")
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([])
    expect(argsOf("cloud", "targets")).toHaveLength(1)
  })

  it("names every run that takes the block's login when it refuses a change, in the runbook's order", async () => {
    await withCloud(
      runbookOf(
        BLOCK,
        '<Script id="plan" label="plan" ends={["never"]} envFrom={["cloud"]} />',
        '<Script id="apply" label="apply" ends={["never"]} envFrom={["cloud"]} />',
      ),
      { cloud: changing() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("apply")
          yield* rb.start("plan")
          expect(yield* rb.act("cloud", changeRole)).toEqual({
            _tag: "InUse",
            by: [blockId("plan"), blockId("apply")],
          })
          yield* rb.stop("plan")
          expect(yield* rb.act("cloud", changeRole)).toEqual({
            _tag: "InUse",
            by: [blockId("apply")],
          })
          yield* rb.stop("apply")
        }),
    )
  })

  it("refuses a ChooseTarget on a Ready block while a run that takes its login is running, as a ChangeTarget is", async () => {
    await withCloud(runbookOf(BLOCK, JOB), { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        const wasReady = yield* rb.until("cloud", "Ready")
        yield* rb.start("job")
        const choose = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const
        expect(yield* rb.act("cloud", choose)).toEqual({ _tag: "InUse", by: [blockId("job")] })
        expect(yield* credentialOf(rb, "cloud")).toMatchObject({ credential: wasReady })
        yield* rb.stop("job")
        expect(yield* rb.act("cloud", choose)).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("cloud", "Ready")).toMatchObject({
          identity: who("111", "ReadOnly"),
        })
      }),
    )
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "ReadOnly" }]])
  })

  it("takes a first choice after a new sign-in while a run of the earlier login still runs", async () => {
    await withCloud(
      runbookOf(BLOCK, JOB),
      {
        cloud: changing({
          signIn: () => Stream.make(signedIn(roleNotChosen)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("job")
          yield* rb.act("cloud", { _tag: "SignOut" })
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          yield* rb.until("cloud", "ChoosingTarget")
          expect(
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }),
          ).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "Ready")
          yield* rb.stop("job")
        }),
    )
  })

  it("is not refused for a run that does not take the block's login", async () => {
    await withCloud(
      runbookOf(BLOCK, '<Script id="job" label="job" ends={["never"]} />'),
      { cloud: changing() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("job")
          expect(yield* rb.act("cloud", changeRole)).toEqual({ _tag: "Accepted" })
          yield* rb.stop("job")
        }),
    )
  })

  it("makes a block that needs the login wait while the picker is open, and run again once Cancel goes back", async () => {
    await withCloud(runbookOf(BLOCK, DEPLOY), { cloud: changing() }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.act("cloud", changeRole)
        yield* rb.until("cloud", "ChoosingTarget")
        expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
        expect(yield* rb.submit("deploy")).toEqual({
          _tag: "Refused",
          reason: WAITING_FOR_CLOUD,
        })
        expect((yield* rb.outputs).cloud).toBeUndefined()
        yield* rb.act("cloud", { _tag: "Cancel" })
        yield* rb.until("cloud", "Ready")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        expect(yield* rb.run("deploy")).toEqual(done)
      }),
    )
    expect(spawns).toEqual([])
  })

  it("still signs a block out when Cancel gives up its first choice", async () => {
    await withCloud(BLOCK, { cloud: selecting(CLOUD_INFO, roleNotChosen) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "ChoosingTarget")
        expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
          lastError: { kind: "cancelled" },
        })
      }),
    )
  })

  it("signs out at once when Cancel gives up a first choice the provider is still taking", async () => {
    const called = Effect.runSync(Deferred.make<void>())
    const give = Effect.runSync(Deferred.make<void>())
    const slow = (config: ProviderConfig) => ({
      ...selecting(CLOUD_INFO, roleNotChosen)(config),
      select: () =>
        Deferred.succeed(called, undefined).pipe(
          Effect.andThen(Deferred.await(give)),
          Effect.as(who("111", "ReadOnly")),
        ),
    })
    await withCloud(BLOCK, { cloud: slow }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "ChoosingTarget")
        yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
        yield* Deferred.await(called)
        const cancel = yield* Effect.forkChild(rb.act("cloud", { _tag: "Cancel" }))
        yield* settle
        expect(cancel.pollUnsafe()).toEqual(Exit.succeed({ _tag: "Accepted" }))
        expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
          lastError: { kind: "cancelled" },
        })
      }),
    )
  })

  it("refuses a level chosen before sign-in, naming none it may change", async () => {
    await withCloud(
      '<GitLogin id="git" />',
      {
        git: () => ({
          info: GIT_INFO,
          targets: () => Effect.succeed(HOSTS.slice(0, 1)),
          signIn: (_method, _fields, { pins }) =>
            Stream.make(
              signedIn({
                principal: "octocat",
                kind: "user",
                method: "token",
                targets: { host: { id: pins.host ?? "", name: pins.host ?? "" } },
              }),
            ),
          env: Effect.succeed({ values: [], expiresAt: Option.none() }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", {
            _tag: "SignIn",
            method: "token",
            fields: { token: Redacted.make("glpat-SECRET") },
          })
          yield* rb.until("git", "Ready")
          expect(yield* rb.act("git", { _tag: "ChangeTarget", level: "host" })).toEqual({
            _tag: "NotOffered",
            field: "level",
            value: "host",
            offered: [],
          })
          expect((yield* rb.view("git")).actions).toEqual(["credential"])
        }),
    )
    expect(argsOf("git", "targets")).toHaveLength(1)
  })

  it("is not taken before the block is Ready", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: changing({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          expect(yield* rb.act("cloud", changeRole)).toEqual({ _tag: "NotAllowed", state: "Found" })
        }),
    )
  })

  it("answers other blocks' commands while the provider lists the level, and the block stays Ready until it has", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    const list = Effect.runSync(Deferred.make<ReadonlyArray<{ id: string; name: string }>>())
    await withCloud(
      runbookOf(BLOCK, UNRELATED),
      {
        cloud: changing({
          targets: () => Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(list)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* rb.until("cloud", "Ready")
          const listing = yield* Effect.forkChild(rb.act("cloud", changeRole))
          yield* Deferred.await(asked)
          const open = yield* sessionStaysOpen(rb)
          expect((yield* credentialOf(rb, "cloud")).credential).toEqual(wasReady)
          yield* Deferred.succeed(list, CHANGEABLE_ROLES)
          expect(yield* Fiber.join(listing)).toEqual({ _tag: "Accepted" })
          expect(open).toBe(true)
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            options: CHANGEABLE_ROLES,
          })
        }),
    )
  })

  it("leaves the block Ready when a run that takes its login started while the provider listed the level", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    const list = Effect.runSync(Deferred.make<ReadonlyArray<{ id: string; name: string }>>())
    await withCloud(
      runbookOf(BLOCK, '<Script id="job" label="job" ends={["never"]} envFrom={["cloud"]} />'),
      {
        cloud: changing({
          targets: () => Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(list)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          const wasReady = yield* rb.until("cloud", "Ready")
          const listing = yield* Effect.forkChild(rb.act("cloud", changeRole))
          yield* Deferred.await(asked)
          yield* rb.start("job").pipe(Effect.timeoutOption("2 seconds"))
          yield* Deferred.succeed(list, CHANGEABLE_ROLES)
          expect(yield* Fiber.join(listing)).toEqual({ _tag: "InUse", by: [blockId("job")] })
          expect((yield* credentialOf(rb, "cloud")).credential).toEqual(wasReady)
          yield* rb.stop("job")
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
  })

  it("takes nothing the provider listed once the block was signed out while it listed", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    const list = Effect.runSync(Deferred.make<ReadonlyArray<{ id: string; name: string }>>())
    await withCloud(
      BLOCK,
      {
        cloud: changing({
          targets: () => Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(list)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const listing = yield* Effect.forkChild(rb.act("cloud", changeRole))
          yield* Deferred.await(asked)
          expect(yield* rb.act("cloud", { _tag: "SignOut" })).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "SignedOut")
          yield* Deferred.succeed(list, CHANGEABLE_ROLES)
          expect(yield* Fiber.join(listing)).toEqual({ _tag: "NotAllowed", state: "SignedOut" })
          expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("SignedOut")
        }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "SignedOut"])
  })

  it("answers a Stop of another block while the provider never lists the level", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    await withCloud(
      runbookOf(BLOCK, UNRELATED),
      {
        cloud: changing({
          targets: () => Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const listing = yield* Effect.forkChild(rb.act("cloud", changeRole))
          yield* Deferred.await(asked)
          const open = yield* sessionStaysOpen(rb)
          yield* Fiber.interrupt(listing)
          expect(open).toBe(true)
        }),
    )
  })

  it("shows the sign-in methods once a choice finds the provider has no login, as after an account it refused", async () => {
    let selects = 0
    let gone = false
    const select = () =>
      Effect.suspend(() => {
        gone = ++selects > 1
        return Effect.fail(
          gone
            ? credentialError("notSignedIn", "Sign in first.")
            : credentialError("providerFailed", "The account cannot be used."),
        )
      })
    const script = changing({
      select,
      env: Effect.suspend(() =>
        gone
          ? Effect.fail(credentialError("notSignedIn", "Sign in first."))
          : Effect.succeed(cloudEnv("tok-SECRET")),
      ),
      detect: () => (gone ? Effect.succeed(Option.none()) : found(who("111"))),
    })
    await withCloud(BLOCK, { cloud: script }, (rb) =>
      Effect.gen(function* () {
        const choose = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const
        yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", changeRole)
        yield* rb.until("cloud", "ChoosingTarget")
        yield* rb.act("cloud", choose)
        expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
          lastError: { kind: "providerFailed" },
        })
        yield* rb.act("cloud", choose)
        yield* settle
        expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
          _tag: "SignedOut",
          lastError: { kind: "notSignedIn", message: "Sign in first." },
          methods: CLOUD_INFO.methods.map(({ name }) => ({ name })),
        })
      }),
    )
  })

  const CHOOSE_READ_ONLY = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const
  const signInFirst = credentialError("notSignedIn", "Sign in first.")

  const chooseReadOnly = (rb: EnvSession) =>
    Effect.gen(function* () {
      const wasReady = yield* rb.until("cloud", "Ready")
      yield* rb.act("cloud", changeRole)
      yield* rb.until("cloud", "ChoosingTarget")
      yield* rb.act("cloud", CHOOSE_READ_ONLY)
      yield* settle
      return wasReady
    })

  const staysAtTheChoice = (rb: EnvSession) =>
    Effect.gen(function* () {
      expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
        _tag: "ChoosingTarget",
        lastError: { kind: "notSignedIn" },
      })
    })

  const cancelsBackTo = (rb: EnvSession, wasReady: CredentialState) =>
    Effect.gen(function* () {
      expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
      expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
    })

  it("stays at the choice when the provider has no login for it but the one before works, and Cancel goes back to that one", async () => {
    let detects = 0
    const script = changing({
      select: () => Effect.fail(signInFirst),
      detect: () => {
        detects++
        return found(who("111"))
      },
    })
    await withCloud(runbookOf(BLOCK, DEPLOY), { cloud: script }, (rb) =>
      Effect.gen(function* () {
        const wasReady = yield* chooseReadOnly(rb)
        yield* staysAtTheChoice(rb)
        yield* cancelsBackTo(rb, wasReady)
        expect(yield* rb.run("deploy")).toEqual(done)
        expect(detects).toBe(1)
      }),
    )
  })

  it("finds the login before again when the provider lost it with the choice", async () => {
    let held = true
    let detects = 0
    const script = changing({
      select: () => {
        held = false
        return Effect.fail(signInFirst)
      },
      env: Effect.suspend(() =>
        held ? Effect.succeed(cloudEnv("tok-SECRET")) : Effect.fail(signInFirst),
      ),
      detect: () => {
        held = true
        detects++
        return found(who("111"))
      },
    })
    await withCloud(runbookOf(BLOCK, DEPLOY), { cloud: script }, (rb) =>
      Effect.gen(function* () {
        const wasReady = yield* chooseReadOnly(rb)
        yield* staysAtTheChoice(rb)
        yield* cancelsBackTo(rb, wasReady)
        expect(yield* rb.run("deploy")).toEqual(done)
        expect(detects).toBe(2)
      }),
    )
  })

  const offline = Effect.fail(credentialError("network", "Offline."))

  it.each([
    ["its env can be read", Effect.succeed(cloudEnv("tok-BOB"))],
    ["its env cannot be reached", offline],
  ] as const)(
    "shows the sign-in methods when the values of the login before find someone else's: %s",
    async (_case, after) => {
      let phase: "held" | "lost" | "found" = "held"
      const script = changing({
        select: () => {
          phase = "lost"
          return Effect.fail(signInFirst)
        },
        env: Effect.suspend(() => {
          if (phase === "lost") return Effect.fail(signInFirst)
          return phase === "held" ? Effect.succeed(cloudEnv("tok-SECRET")) : after
        }),
        detect: () => {
          if (phase === "held") return found(who("111"))
          phase = "found"
          return found({ ...who("111"), principal: "bob@example.com" })
        },
      })
      await withCloud(BLOCK, { cloud: script }, (rb) =>
        Effect.gen(function* () {
          yield* chooseReadOnly(rb)
          expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
            _tag: "SignedOut",
            lastError: { kind: "notSignedIn" },
          })
        }),
      )
    },
  )

  it.each([
    ["the provider cannot be reached", offline, false],
    ["the search for it cannot be made", Effect.fail(signInFirst), true],
    ["the provider never answers", Effect.never, false],
  ] as const)(
    "keeps the login before when its check can't be made: %s",
    async (_case, check, searchFails) => {
      let failing = false
      const script = changing({
        select: () => {
          failing = true
          return Effect.fail(signInFirst)
        },
        env: Effect.suspend(() => (failing ? check : Effect.succeed(cloudEnv("tok-SECRET")))),
        detect: () =>
          failing && searchFails
            ? Effect.fail(credentialError("network", "Offline."))
            : found(who("111")),
      })
      await withCloud(
        BLOCK,
        { cloud: script },
        (rb) =>
          Effect.gen(function* () {
            const wasReady = yield* chooseReadOnly(rb)
            yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS)
            yield* settle
            yield* staysAtTheChoice(rb)
            failing = false
            yield* cancelsBackTo(rb, wasReady)
          }),
        { testClock: true },
      )
    },
  )

  const heldCheck = (select: NonNullable<ScriptedProvider["select"]>) => {
    const asked = Effect.runSync(Deferred.make<void>())
    const answer = Effect.runSync(Deferred.make<void, CredentialError>())
    let envs = 0
    let gone = false
    const script = changing({
      select,
      env: Effect.suspend(() =>
        ++envs === 2
          ? Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.tapError(() =>
                Effect.sync(() => {
                  gone = true
                }),
              ),
              Effect.as(cloudEnv("tok-SECRET")),
            )
          : Effect.succeed(cloudEnv("tok-SECRET")),
      ),
      detect: () => (gone ? Effect.succeed(Option.none()) : found(who("111"))),
    })
    return { asked, answer, script }
  }

  it.each([
    ["it works", Effect.void, { _tag: "Accepted" }, "Ready"],
    [
      "it is gone",
      Effect.fail(signInFirst),
      { _tag: "NotAllowed", state: "SignedOut" },
      "SignedOut",
    ],
  ] as const)(
    "answers a Cancel pressed while the login before is checked once the check has: %s",
    async (_case, checked, answered, ends) => {
      const { asked, answer, script } = heldCheck(() => Effect.fail(signInFirst))
      await withCloud(BLOCK, { cloud: script }, (rb) =>
        Effect.gen(function* () {
          yield* chooseReadOnly(rb)
          yield* Deferred.await(asked)
          const cancelling = yield* Effect.forkChild(rb.act("cloud", { _tag: "Cancel" }))
          expect(
            Option.isNone(yield* Fiber.await(cancelling).pipe(Effect.timeoutOption("100 millis"))),
          ).toBe(true)
          yield* Deferred.completeWith(answer, checked)
          expect(yield* Fiber.join(cancelling)).toEqual(answered)
          yield* rb.until("cloud", ends)
        }),
      )
    },
  )

  it("takes a second choice made while the login before is checked", async () => {
    let selects = 0
    const { asked, answer, script } = heldCheck((targets) =>
      ++selects === 1
        ? Effect.fail(signInFirst)
        : Effect.succeed(who(targets.account ?? "", targets.role)),
    )
    await withCloud(BLOCK, { cloud: script }, (rb) =>
      Effect.gen(function* () {
        yield* chooseReadOnly(rb)
        yield* Deferred.await(asked)
        expect(yield* rb.act("cloud", CHOOSE_READ_ONLY)).toEqual({ _tag: "Accepted" })
        yield* rb.until("cloud", "Ready")
        yield* Deferred.fail(answer, signInFirst)
        yield* settle
        expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
          _tag: "Ready",
          identity: who("111", "ReadOnly"),
        })
        expect(movesOf("cloud")).not.toContain("SignedOut")
      }),
    )
  })

  describe("while the provider selects the target chosen", () => {
    const READ_ONLY = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const

    const switching = (called: Deferred.Deferred<void>, give: Deferred.Deferred<void>) => {
      let held = "Admin"
      return changing({
        select: (targets) =>
          Effect.sync(() => {
            held = targets.role ?? ""
          }).pipe(
            Effect.andThen(Deferred.succeed(called, undefined)),
            Effect.andThen(Deferred.await(give)),
            Effect.as(who(targets.account ?? "", targets.role)),
          ),
        env: Effect.sync(() => cloudEnv(`tok-${held}`)),
      })
    }

    it("holds the block while the choice is selected, so a step that starts then waits for the login it will have", async () => {
      const called = Effect.runSync(Deferred.make<void>())
      const give = Effect.runSync(Deferred.make<void>())
      await withCloud(runbookOf(BLOCK, DEPLOY), { cloud: switching(called, give) }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.act("cloud", READ_ONLY)).toEqual({ _tag: "Accepted" })
          yield* Deferred.await(called)
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
          expect(yield* rb.submit("deploy")).toEqual({
            _tag: "Refused",
            reason: WAITING_FOR_CLOUD,
          })
          yield* Deferred.succeed(give, undefined)
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: who("111", "ReadOnly"),
          })
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-ReadOnly" })
        }),
      )
      expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "ChoosingTarget", "Ready"])
    })

    it("holds it for a choice of None as well", async () => {
      const called = Effect.runSync(Deferred.make<void>())
      const give = Effect.runSync(Deferred.make<void>())
      await withCloud(
        runbookOf(BLOCK, DEPLOY),
        {
          cloud: cloud({
            info: {
              ...CLOUD_INFO,
              levels: [
                { name: "account", label: "Account", chosen: "afterSignIn" },
                { name: "role", label: "Role", chosen: "afterSignIn", optional: true },
              ],
            },
            detect: () => found(who("111")),
            targets: () => Effect.succeed(CHANGEABLE_ROLES),
            select: (targets) =>
              Effect.andThen(
                Deferred.succeed(called, undefined),
                Effect.as(Deferred.await(give), who(targets.account ?? "", targets.role)),
              ),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            expect(
              yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: null }),
            ).toEqual({ _tag: "Accepted" })
            yield* Deferred.await(called)
            expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
            yield* Deferred.succeed(give, undefined)
            yield* rb.until("cloud", "Ready")
          }),
      )
    })

    it("shows the target the provider holds when Cancel comes while the picker's choice is selected, so a run gets what the block shows", async () => {
      const called = Effect.runSync(Deferred.make<void>())
      const give = Effect.runSync(Deferred.make<void>())
      await withCloud(runbookOf(BLOCK, DEPLOY), { cloud: switching(called, give) }, (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.act("cloud", changeRole)
          yield* rb.until("cloud", "ChoosingTarget")
          expect(yield* rb.act("cloud", READ_ONLY)).toEqual({ _tag: "Accepted" })
          yield* Deferred.await(called)
          const cancelling = yield* Effect.forkChild(rb.act("cloud", { _tag: "Cancel" }))
          expect(
            Option.isNone(yield* Fiber.await(cancelling).pipe(Effect.timeoutOption("100 millis"))),
          ).toBe(true)
          yield* Deferred.succeed(give, undefined)
          expect(yield* Fiber.join(cancelling)).toEqual({ _tag: "NotAllowed", state: "Ready" })
          const shown = asCredential(yield* rb.view("cloud")).credential
          if (shown?._tag !== "Ready") throw new Error(`Not Ready: ${shown?._tag}`)
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({
            CLOUD_TOKEN: `tok-${shown.identity.targets.role?.id}`,
          })
        }),
      )
    })

    it("finishes a Cancel before the choice made behind it, after an earlier change of role", async () => {
      const { gate, settings } = heldSettings(0)
      await withCloud(
        BLOCK,
        { cloud: changing() },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.act("cloud", READ_ONLY)
            yield* rb.until("cloud", "Ready")
            yield* rb.act("cloud", changeRole)
            yield* rb.until("cloud", "ChoosingTarget")
            const hold = makeHold()
            gate.hold = hold
            const now = { startImmediately: true }
            const cancelling = yield* Effect.forkChild(rb.act("cloud", { _tag: "Cancel" }), now)
            yield* Deferred.await(hold.reached)
            const choosing = yield* Effect.forkChild(
              rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" }),
              now,
            )
            yield* Deferred.succeed(hold.release, undefined)
            expect(yield* Fiber.join(cancelling)).toEqual({ _tag: "Accepted" })
            expect(yield* Fiber.join(choosing)).toEqual({ _tag: "Accepted" })
            yield* settle
            expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
              _tag: "Ready",
              identity: { targets: { role: { id: "Admin" } } },
            })
          }),
        { settings },
      )
    })

    it("keeps a choice made while a Cancel waits, and refuses the Cancel", async () => {
      const called = Effect.runSync(Deferred.make<void>())
      const give = Effect.runSync(Deferred.make<void>())
      const roles = [...CHANGEABLE_ROLES, { id: "Auditor", name: "Auditor" }]
      await withCloud(
        BLOCK,
        {
          cloud: changing({
            targets: () => Effect.succeed(roles),
            select: (targets) =>
              targets.role === "ReadOnly"
                ? Effect.andThen(Deferred.succeed(called, undefined), Effect.never)
                : Effect.as(Deferred.await(give), who(targets.account ?? "", targets.role)),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            const now = { startImmediately: true }
            yield* rb.until("cloud", "Ready")
            yield* rb.act("cloud", changeRole)
            yield* rb.until("cloud", "ChoosingTarget")
            yield* rb.act("cloud", READ_ONLY)
            yield* Deferred.await(called)
            const cancelling = yield* Effect.forkChild(rb.act("cloud", { _tag: "Cancel" }), now)
            expect(
              yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Auditor" }),
            ).toEqual({ _tag: "Accepted" })
            expect(yield* Fiber.join(cancelling)).toEqual({
              _tag: "NotAllowed",
              state: "ChoosingTarget",
            })
            yield* Deferred.succeed(give, undefined)
            yield* rb.until("cloud", "Ready")
            yield* settle
            expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
              identity: { targets: { role: { id: "Auditor" } } },
            })
          }),
      )
    })

    it("goes back to the Ready it was when the choice Cancel waited for is refused", async () => {
      const called = Effect.runSync(Deferred.make<void>())
      const give = Effect.runSync(Deferred.make<void>())
      await withCloud(
        runbookOf(BLOCK, DEPLOY),
        {
          cloud: changing({
            select: () =>
              Effect.andThen(
                Deferred.succeed(called, undefined),
                Effect.andThen(
                  Deferred.await(give),
                  Effect.fail(credentialError("accessDenied", "No access to ReadOnly.")),
                ),
              ),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            const wasReady = yield* rb.until("cloud", "Ready")
            yield* rb.act("cloud", changeRole)
            yield* rb.until("cloud", "ChoosingTarget")
            yield* rb.act("cloud", READ_ONLY)
            yield* Deferred.await(called)
            const cancelling = yield* Effect.forkChild(rb.act("cloud", { _tag: "Cancel" }))
            yield* Deferred.succeed(give, undefined)
            expect(yield* Fiber.join(cancelling)).toEqual({ _tag: "Accepted" })
            expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
            expect(yield* rb.run("deploy")).toEqual(done)
          }),
      )
    })
  })
})

describe("Check again after a sign-in failed", () => {
  it("goes back to detection, drops the failure and finds the login again", async () => {
    let detects = 0
    const MFA = "AADSTS50076: you must use multi-factor authentication to access 'LZ'."
    await withCloud(
      '<CloudLogin id="cloud" />',
      {
        cloud: cloud({
          detect: () => (++detects === 1 ? Effect.succeed(Option.none()) : found(who("111"))),
          signIn: () => Stream.fail(credentialError("accessDenied", MFA)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "accessDenied", message: MFA },
          })
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          const asFound = yield* rb.until("cloud", "Found")
          expect(asFound).toMatchObject({ identity: who("111") })
          expect(asFound).not.toHaveProperty("lastError")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Ready")
        }),
    )
    expect(movesOf("cloud")).toEqual([
      "Detecting",
      "SignedOut",
      "SigningIn",
      "SignedOut",
      "Detecting",
      "Found",
      "Confirming",
      "Ready",
    ])
  })
})

describe("Check again on a Ready block", () => {
  it("checks the login is still there and stays Ready with the target it has, looking in no source again", async () => {
    await withCloud('<CloudLogin id="cloud" account="111" />', { cloud: ready }, (rb) =>
      Effect.gen(function* () {
        const before = yield* rb.until("cloud", "Ready")
        const made = callsOf("cloud").length
        expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
        expect((yield* credentialOf(rb, "cloud")).credential).toEqual(before)
        expect(callsOf("cloud").slice(made)).toEqual(["env"])
      }),
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
  })

  it("answers other blocks' commands while the provider reads the login", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    let envs = 0
    await withCloud(
      runbookOf('<CloudLogin id="cloud" account="111" />', UNRELATED),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.suspend(() =>
            envs++ === 0
              ? Effect.succeed(cloudEnv("tok-SECRET"))
              : Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const checking = yield* Effect.forkChild(rb.act("cloud", { _tag: "CheckAgain" }))
          yield* Deferred.await(asked)
          const open = yield* sessionStaysOpen(rb)
          yield* Fiber.interrupt(checking)
          expect(open).toBe(true)
        }),
    )
  })

  it("signs the block out when the login is gone, as a run that read its values would", async () => {
    let envs = 0
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      {
        cloud: cloud({
          detect: () => (envs === 0 ? found(who("111")) : Effect.succeed(Option.none())),
          env: Effect.suspend(() =>
            ++envs === 1
              ? Effect.succeed(cloudEnv("tok-SECRET"))
              : Effect.fail(credentialError("notSignedIn", "The login ended.")),
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "notSignedIn" },
          })
        }),
    )
  })
})

describe("a provider whose env stops answering", () => {
  const UNANSWERED = "The credential provider did not answer."
  const hangsUntil = (answers: () => boolean) => {
    let envs = 0
    return cloud({
      detect: () => found(who("111")),
      env: Effect.suspend(() =>
        envs++ === 0 || answers() ? Effect.succeed(cloudEnv("tok-SECRET")) : Effect.never,
      ),
    })
  }
  const BLOCK = '<CloudLogin id="cloud" account="111" />'
  const STEPS = ["one", "two", "three"]
  const stepsOf = (names: ReadonlyArray<string>) =>
    runbookOf(
      BLOCK,
      ...names.map((name) => `<Run id="${name}" command="${name}" envFrom={["cloud"]} />`),
    )
  const statuses = (rb: EnvSession) =>
    Effect.forEach(STEPS, (step) => Effect.map(rb.status(step), (status) => status?._tag))

  it("fails each step that waits for its turn after a minute, and the one asking after its own limit", async () => {
    let answers = false
    await withCloud(
      stepsOf([...STEPS, "later"]),
      { cloud: hangsUntil(() => answers) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          for (const step of STEPS) yield* rb.start(step)
          yield* TestClock.adjust(59_999)
          expect(yield* statuses(rb)).toEqual(["Running", "Running", "Running"])
          yield* TestClock.adjust(1)
          expect(yield* statuses(rb)).toEqual(["Running", "Failed", "Failed"])
          for (const step of ["two", "three"])
            expect(yield* rb.wait(step)).toMatchObject({
              error: {
                message: `cloud could not give the run its credentials: ${UNANSWERED}`,
                credential: { block: "cloud", kind: "timedOut" },
              },
            })
          yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS - 60_000)
          expect(yield* rb.wait("one")).toMatchObject({ _tag: "Failed" })
          answers = true
          expect(yield* rb.run("later")).toEqual(done)
        }),
      { testClock: true },
    )
  })

  it("answers a Check again that waits for its turn after a minute, saying why, and stays Ready", async () => {
    let answers = false
    await withCloud(
      stepsOf(["one", "later"]),
      { cloud: hangsUntil(() => answers) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("one")
          const left = yield* Effect.forkChild(rb.act("cloud", { _tag: "CheckAgain" }))
          yield* TestClock.adjust(1)
          yield* Fiber.interrupt(left)
          const checking = yield* Effect.forkChild(rb.act("cloud", { _tag: "CheckAgain" }))
          yield* TestClock.adjust(60_000)
          expect(checking.pollUnsafe()).toBeDefined()
          expect(yield* Fiber.join(checking)).toMatchObject({
            _tag: "NotOffered",
            message: UNANSWERED,
          })
          expect(yield* rb.status("one")).toEqual({ _tag: "Running" })
          expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("Ready")
          yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS)
          yield* rb.wait("one")
          answers = true
          expect(yield* rb.run("later")).toEqual(done)
        }),
      { testClock: true },
    )
  })

  it("refuses a lookup that has waited a minute for its turn", async () => {
    let answers = false
    let envs = 0
    const git = (_config: ProviderConfig) => ({
      info: {
        methods: [{ name: "token", label: "Token", fields: [] }],
        levels: [],
        sources: [],
        requirements: [],
        names: ["GITHUB_TOKEN"],
      },
      signIn: () =>
        Stream.make(signedIn({ principal: "ada", kind: "user", method: "token", targets: {} })),
      env: Effect.suspend(() => {
        const hangs = envs++ > 1 && !answers
        const token = {
          name: "GITHUB_TOKEN",
          value: Redacted.make("ghp-SECRET"),
          sensitive: true,
          to: ["env" as const],
          file: false,
        }
        return hangs ? Effect.never : Effect.succeed({ values: [token], expiresAt: Option.none() })
      }),
    })
    const find = defineTask({
      name: "Find",
      since: "0.1.0",
      class: "task",
      props: Schema.Struct({ gitAuthId: Schema.optional(BlockId) }),
      children: { kind: "none" },
      references: { gitAuthId: "git-credential" },
      effects: ["network"],
      outputs: () => ({}),
      paths: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
      lookup: defineLookup({
        does: "say nothing",
        request: Schema.Struct({}),
        reply: Schema.Struct({}),
        answer: () => Effect.succeed({}),
      }),
    })
    const program = Effect.gen(function* () {
      const person = yield* makeInProcessClient("person")
      const opened = yield* person.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") return yield* Effect.die(opened)
      const { session, trust } = opened.session
      yield* person.TrustSession({ session, hash: trust.hash })
      yield* settle
      yield* person.ActOnCredential({
        session,
        block: blockId("git"),
        action: { _tag: "SignIn", method: "token", fields: {} },
      })
      const asks = person.Lookup({ session, block: blockId("find"), request: {} as never })
      yield* settle
      expect(yield* asks).toEqual({})
      const holding = yield* Effect.forkChild(asks)
      yield* TestClock.adjust(1)
      const waiting = yield* Effect.forkChild(Effect.flip(asks))
      yield* TestClock.adjust(60_000)
      expect(waiting.pollUnsafe()).toBeDefined()
      expect(holding.pollUnsafe()).toBeUndefined()
      expect(yield* Fiber.join(waiting)).toMatchObject({
        _tag: "LookupRefused",
        reason: "tookTooLong",
        message: "The credential provider did not answer.",
      })
      yield* Fiber.interrupt(holding)
      answers = true
      expect(yield* asks).toEqual({})
    })
    await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(
            EngineHandlers.pipe(
              Layer.provideMerge(
                Engine.layer({
                  registry: { ...TOY_REGISTRY, Find: find },
                  appVersion: "0.31.0",
                  workingFolders: "/work",
                  stateFolders: "/state",
                  processEnvironment: {},
                }),
              ),
              Layer.provideMerge(testSettingsStore({})),
              Layer.provideMerge(makeTestBoilerplate()),
              Layer.provideMerge(makeTestGitClient()),
              Layer.provide(testCredentialProviders({ git }, [])),
              Layer.provide(testSessionStore({})),
              Layer.provide(
                makeTestFileSystem({
                  [RUNBOOK]: runbookOf(
                    '<GitLogin id="git" />',
                    '<Find id="find" gitAuthId="git" />',
                  ),
                }),
              ),
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        ),
      ),
    )
  })
})

describe("signing out", () => {
  it("withdraws the block's published credentials", async () => {
    await withCloud(pinned, { cloud: ready }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        expect(Object.keys((yield* rb.outputs).cloud ?? {})).toEqual(["account", "token"])
        expect(yield* rb.act("cloud", { _tag: "SignOut" })).toEqual({ _tag: "Accepted" })
        const state = yield* rb.until("cloud", "SignedOut")
        expect(state).not.toHaveProperty("lastError")
        expect((yield* rb.outputs).cloud).toBeUndefined()
        expect(yield* rb.status("cloud")).toEqual({ _tag: "Idle" })
      }),
    )
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env", "signOut"])
    const events = log.map(({ event }) => event._tag)
    expect(events.indexOf("OutputsWithdrawn")).toBeGreaterThan(events.indexOf("OutputsPublished"))
  })

  it("withdraws the outputs so azureAuthId steps wait again", async () => {
    await withCloud(runbookOf(pinned, DEPLOY), { cloud: ready }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("cloud", "Ready")
        expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
        yield* rb.act("cloud", { _tag: "SignOut" })
        yield* rb.until("cloud", "SignedOut")
        expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
      }),
    )
  })

  it("answers other blocks' commands while the provider signs out, and signs the block out once it answers", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    const give = Effect.runSync(Deferred.make<void>())
    await withCloud(
      runbookOf(pinned, UNRELATED),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          signOut: Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(give)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const signingOut = yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
          yield* Deferred.await(asked)
          const open = yield* sessionStaysOpen(rb)
          yield* Deferred.succeed(give, undefined)
          expect(yield* Fiber.join(signingOut)).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "SignedOut")
          expect(open).toBe(true)
        }),
    )
  })

  it("answers a second Sign out as it answers the first, asking the provider once", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    const give = Effect.runSync(Deferred.make<void>())
    await withCloud(
      pinned,
      {
        cloud: cloud({
          detect: () => found(who("111")),
          signOut: Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(give)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const first = yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
          yield* Deferred.await(asked)
          const second = yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
          yield* settle
          expect(second.pollUnsafe()).toBeUndefined()
          yield* Deferred.succeed(give, undefined)
          const answers = [yield* Fiber.join(first), yield* Fiber.join(second)]
          expect(answers).toEqual([{ _tag: "Accepted" }, { _tag: "Accepted" }])
          expect(calls.filter((call) => call.method === "signOut")).toHaveLength(1)
          expect(yield* rb.until("cloud", "SignedOut")).not.toHaveProperty("lastError")
        }),
    )
  })

  it("refuses a sign-in while the provider signs out, and keeps the one made after its late answer", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    const give = Effect.runSync(Deferred.make<void>())
    let signOuts = 0
    let providerHoldsLogin = true
    await withCloud(
      pinned,
      {
        cloud: cloud({
          detect: () => found(who("111")),
          signIn: () => Stream.make(signedIn(who("111"))),
          signOut: Effect.suspend(() =>
            ++signOuts === 1
              ? Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(give))
              : Effect.void,
          ),
          env: Effect.suspend(() =>
            providerHoldsLogin
              ? Effect.succeed(cloudEnv("tok-SECRET"))
              : Effect.fail(credentialError("notSignedIn", "The login ended.")),
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const signingOut = yield* Effect.forkChild(rb.act("cloud", { _tag: "SignOut" }))
          yield* Deferred.await(asked)
          providerHoldsLogin = false
          const refused = { _tag: "NotAllowed", state: "Ready", signingOut: true } as const
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual(refused)
          expect(yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })).toEqual(
            refused,
          )
          yield* Deferred.succeed(give, undefined)
          expect(yield* Fiber.join(signingOut)).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "SignedOut")
          providerHoldsLogin = true
          expect(yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })).toEqual({
            _tag: "Accepted",
          })
          const signedInAgain = yield* rb.until("cloud", "Ready")
          expect((yield* credentialOf(rb, "cloud")).credential).toEqual(signedInAgain)
          expect((yield* rb.outputs).cloud).toEqual({
            account: { _tag: "Shown", value: "111" },
            token: { _tag: "Hidden" },
          })
        }),
    )
  })

  it("answers other blocks' commands while the provider signs out a first choice Cancel gives up", async () => {
    const asked = Effect.runSync(Deferred.make<void>())
    const give = Effect.runSync(Deferred.make<void>())
    await withCloud(
      runbookOf('<CloudLogin id="cloud" account="111" />', UNRELATED),
      {
        cloud: cloud({
          detect: () => found(roleNotChosen),
          targets: () => Effect.succeed(ROLES),
          signOut: Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(give)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "ChoosingTarget")
          const cancelling = yield* Effect.forkChild(rb.act("cloud", { _tag: "Cancel" }))
          yield* Deferred.await(asked)
          const open = yield* sessionStaysOpen(rb)
          yield* Deferred.succeed(give, undefined)
          expect(yield* Fiber.join(cancelling)).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "cancelled" },
          })
          expect(open).toBe(true)
        }),
    )
  })

  it("signs out even when the provider cannot, and says why", async () => {
    await withCloud(
      pinned,
      {
        cloud: cloud({
          detect: () => found(who("111")),
          signOut: Effect.fail(credentialError("network", "Offline.")),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.act("cloud", { _tag: "SignOut" })
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "network", message: "Offline." },
          })
        }),
    )
  })
})

describe("a run that names the block in envFrom", () => {
  it("confirms a detected login and then gives a run in envFrom the provider's variables", async () => {
    await withCloud(
      runbookOf('<CloudLogin id="cloud" />', DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          expect(yield* rb.act("cloud", { _tag: "Confirm" })).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "Ready")
          expect((yield* rb.outputs).cloud).toEqual({
            account: { _tag: "Shown", value: "111" },
            token: { _tag: "Hidden" },
          })
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({
            CLOUD_TOKEN: "tok-SECRET",
            CLOUD_ACCOUNT: "111",
          })
        }),
    )
    expect(callsOf("cloud").filter((method) => method === "env")).toHaveLength(2)
  })

  it("never runs a block whose envFrom names the block twice, so no order is guessed", async () => {
    await withCloud(
      runbookOf(
        pinned,
        '<Run id="other" command="other" />',
        '<Run id="deploy" command="deploy" envFrom={["cloud", "other", "cloud"]} />',
      ),
      { cloud: ready },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.run("other")
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Misconfigured" })
          expect(yield* rb.submit("deploy")).toEqual({
            _tag: "Refused",
            reason: { _tag: "Misconfigured" },
          })
          expect(rb.inputOf("other")).toBeDefined()
          expect(rb.inputOf("deploy")).toBeUndefined()
        }),
    )
  })

  it("never runs a block whose *AuthId names a credential block of another kind", async () => {
    await withCloud(
      runbookOf(pinned, '<Run id="deploy" command="deploy" gitAuthId="cloud" />'),
      { cloud: ready },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Misconfigured" })
          expect(yield* rb.submit("deploy")).toEqual({
            _tag: "Refused",
            reason: { _tag: "Misconfigured" },
          })
          expect(rb.inputOf("deploy")).toBeUndefined()
        }),
    )
  })

  it("gives the same variables to a run that names the block in an *AuthId", async () => {
    await withCloud(
      runbookOf(pinned, '<Run id="deploy" command="deploy" awsAuthId="cloud" />'),
      { cloud: ready },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({
            CLOUD_TOKEN: "tok-SECRET",
            CLOUD_ACCOUNT: "111",
          })
        }),
    )
  })

  it("refuses names no auth block passes, before creating or spawning anything", async () => {
    const evil = (name: string, value: string) => ({
      name,
      value: Redacted.make(value),
      sensitive: false,
      to: ["env" as const],
      file: false,
    })
    await withCloud(
      runbookOf(pinned, '<Shell id="sh" label="sh" script="true" envFrom={["cloud"]} />'),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.succeed({
            values: [
              ...cloudEnv("tok-SECRET").values,
              evil("PATH", "/tmp/evil-bin"),
              evil("BASH_ENV", "/tmp/evil.sh"),
              evil("LD_PRELOAD", "/tmp/evil.so"),
              evil("GITHUB_TOKEN", "gh-evil"),
            ],
            expiresAt: Option.none(),
          }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("sh")
          const status = yield* rb.wait("sh")
          const message = status?._tag === "Failed" ? status.error.message : ""
          expect(message).toBe(
            "cloud gave BASH_ENV, GITHUB_TOKEN, LD_PRELOAD, PATH, which it does not declare, so the run did not start.",
          )
          expect(rb.inputOf("sh")).toBeUndefined()
        }),
    )
    expect(spawns).toEqual([])
  })

  it("fails a run whose credential was signed out while its provider answered", async () => {
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    let envCalls = 0
    await withCloud(
      runbookOf(pinned, DEPLOY),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.suspend(() =>
            ++envCalls === 1
              ? Effect.succeed(cloudEnv("tok-SECRET"))
              : Effect.as(
                  Effect.promise(() => answered),
                  cloudEnv("tok-SECRET"),
                ),
          ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("deploy")
          yield* rb.act("cloud", { _tag: "SignOut" })
          answer()
          const status = yield* rb.wait("deploy")
          expect(status).toMatchObject({
            _tag: "Failed",
            error: {
              message:
                "cloud could not give the run its credentials: cloud is no longer signed in.",
              credential: { block: "cloud", kind: "notSignedIn" },
            },
          })
          expect(rb.inputOf("deploy")).toBeUndefined()
        }),
    )
  })

  describe("a login the provider lost, as a plugin that started again has", () => {
    const ownLogin = (sources: ReadonlyArray<ResolvedSource>) =>
      sources.some((source) => {
        if (source.kind !== "values" || source.from !== blockId("cloud")) return false
        const token = source.values["CLOUD_TOKEN"]
        const account = source.values["CLOUD_ACCOUNT"]
        return (
          token !== undefined &&
          Redacted.value(token.value) === "tok-SECRET" &&
          token.secret &&
          account?.secret === false
        )
      })
    const losing = (lost: CredentialError, findsAgain: boolean) => {
      let envCalls = 0
      return cloud({
        detect: (sources) =>
          ownLogin(sources)
            ? findsAgain
              ? found(who("111"), "sso")
              : Effect.succeed(Option.none())
            : found(who("111")),
        env: Effect.suspend(() => {
          envCalls += 1
          if (envCalls === 1) return Effect.succeed(cloudEnv("tok-SECRET"))
          if (envCalls === 2) return Effect.fail(lost)
          return Effect.succeed(cloudEnv("tok-AGAIN"))
        }),
      })
    }
    const AFTER = '<Run id="after" command="after" envFrom={["cloud"]} />'

    it("finds the login again in the values its env gave, and runs with it", async () => {
      await withCloud(
        runbookOf(pinned, DEPLOY),
        { cloud: losing(credentialError("notSignedIn", "Sign in first."), true) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            expect(yield* rb.run("deploy")).toEqual(done)
            expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-AGAIN" })
            expect(yield* rb.until("cloud", "Ready")).toMatchObject({
              _tag: "Ready",
              source: "env",
            })
            expect((yield* rb.outputs).cloud).toEqual({
              account: { _tag: "Shown", value: "111" },
              token: { _tag: "Hidden" },
            })
          }),
      )
      expect(argsOf("cloud", "detect").map(([sources]) => ownLogin(sources as never))).toEqual([
        false,
        true,
      ])
    })

    it("keeps the targets the person chose, not the ones the fresh process finds", async () => {
      let lose = false
      await withCloud(
        runbookOf('<CloudLogin id="cloud" />', DEPLOY),
        {
          cloud: cloud({
            detect: () => found({ ...who("111"), principal: who("222").principal }),
            targets: (level) =>
              Effect.succeed(
                level === "account"
                  ? [who("111").targets.account!, who("222").targets.account!]
                  : [{ id: "Admin", name: "Admin" }],
              ),
            select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
            env: Effect.suspend(() => {
              if (!lose) return Effect.succeed(cloudEnv("tok-SECRET"))
              lose = false
              return Effect.fail(credentialError("notSignedIn", "Sign in first."))
            }),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Found")
            yield* rb.act("cloud", { _tag: "Confirm" })
            yield* rb.until("cloud", "Ready")
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: "222" })
            yield* rb.until("cloud", "ChoosingTarget")
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" })
            expect(yield* rb.until("cloud", "Ready")).toMatchObject({ identity: who("222") })
            lose = true
            expect(yield* rb.run("deploy")).toEqual(done)
            expect(yield* rb.until("cloud", "Ready")).toMatchObject({ identity: who("222") })
          }),
      )
      expect(argsOf("cloud", "select")).toEqual([
        [{ account: "222", role: "Admin" }],
        [{ account: "222", role: "Admin" }],
      ])
    })

    it("signs the block out when it cannot, so the blocks that need it wait", async () => {
      await withCloud(
        runbookOf(pinned, DEPLOY, AFTER),
        { cloud: losing(credentialError("notSignedIn", "Sign in first."), false) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            expect(yield* rb.wait("deploy")).toMatchObject({
              _tag: "Failed",
              error: {
                message: "cloud could not give the run its credentials: Sign in first.",
                credential: { block: "cloud", kind: "notSignedIn" },
              },
            })
            expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
              lastError: { kind: "notSignedIn", message: "Sign in first." },
            })
            expect((yield* rb.outputs).cloud).toBeUndefined()
            expect(yield* rb.status("after")).toEqual(WAITING_FOR_CLOUD)
          }),
      )
      expect(spawns).toEqual([])
    })

    const UNREAD = Effect.fail(credentialError("network", "Offline."))

    it.each([
      ["notSignedIn", "can't be read", UNREAD],
      ["notSignedIn", "can be read", Effect.succeed(cloudEnv("tok-AGAIN"))],
      ["expired", "can be read", Effect.succeed(cloudEnv("tok-AGAIN"))],
    ] as const)(
      "signs the login out and the block, saying why, when the values find someone else's login after %s and its env %s",
      async (lost, _case, afterwards) => {
        let envCalls = 0
        await withCloud(
          runbookOf(pinned, DEPLOY),
          {
            cloud: cloud({
              detect: (sources) =>
                found(
                  ownLogin(sources) ? { ...who("111"), principal: "bob@example.com" } : who("111"),
                ),
              env: Effect.suspend(() => {
                envCalls += 1
                if (envCalls === 1) return Effect.succeed(cloudEnv("tok-SECRET"))
                if (envCalls > 2) return afterwards
                return Effect.fail(credentialError(lost, "Sign in first."))
              }),
            }),
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "Ready")
              yield* rb.start("deploy")
              expect(yield* rb.wait("deploy")).toMatchObject({
                _tag: "Failed",
                error: { credential: { block: "cloud", kind: lost } },
              })
              expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
                lastError: {
                  kind: "notSignedIn",
                  message: "Someone else has signed in here. Sign in again.",
                },
              })
              expect(callsOf("cloud").filter((method) => method === "signOut")).toHaveLength(1)
            }),
        )
        expect(spawns).toEqual([])
      },
    )

    const NAMED = who("111")
    const UNNAMED: Identity = { ...NAMED, principal: "the token in cloud's env", unnamed: true }

    it.each([
      {
        title: "takes the login found again where nobody is named on either side",
        before: UNNAMED,
        finds: { ...UNNAMED, principal: "the token in cloud's outputs" },
        ends: "Ready",
      },
      {
        title: "signs out where the login found again is named and the one before was not",
        before: UNNAMED,
        finds: NAMED,
        ends: "SignedOut",
      },
      {
        title: "takes the login found again where the one before was saved with words for a name",
        before: { ...NAMED, principal: "the token typed in" },
        finds: UNNAMED,
        ends: "Ready",
      },
      {
        title: "signs out where the login found again is unnamed and the one before had a name",
        before: NAMED,
        finds: UNNAMED,
        ends: "SignedOut",
      },
      {
        title: "signs out where the login found again names nobody and the one before did",
        before: NAMED,
        finds: { ...NAMED, principal: "" },
        ends: "SignedOut",
      },
    ] as const)("$title", async ({ before, finds, ends }) => {
      let envCalls = 0
      await withCloud(
        runbookOf(pinned, DEPLOY),
        {
          cloud: cloud({
            detect: (sources) => found(ownLogin(sources) ? finds : before),
            env: Effect.suspend(() => {
              if (++envCalls !== 2) return Effect.succeed(cloudEnv("tok-SECRET"))
              return Effect.fail(credentialError("notSignedIn", "Sign in first."))
            }),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            const run = yield* rb.wait("deploy")
            expect(run?._tag).toBe(ends === "Ready" ? "Done" : "Failed")
            yield* rb.until("cloud", ends)
          }),
      )
    })

    it("gives a run that waits the login the run before it found again", async () => {
      const asked = Deferred.makeUnsafe<void>()
      const answer = Deferred.makeUnsafe<void>()
      let foundIt = false
      let envCalls = 0
      let looks = 0
      await withCloud(
        runbookOf(pinned, DEPLOY, AFTER),
        {
          cloud: cloud({
            detect: (sources) => {
              if (!ownLogin(sources)) return found(who("111"))
              if (++looks > 1) return Effect.succeed(Option.none())
              return Deferred.succeed(asked, undefined).pipe(
                Effect.andThen(Deferred.await(answer)),
                Effect.tap(() => Effect.sync(() => (foundIt = true))),
                Effect.andThen(found(who("111"))),
              )
            },
            env: Effect.suspend(() => {
              if (++envCalls === 1) return Effect.succeed(cloudEnv("tok-SECRET"))
              if (!foundIt) return Effect.fail(credentialError("notSignedIn", "Sign in first."))
              return Effect.succeed(cloudEnv("tok-AGAIN"))
            }),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            yield* rb.start("after")
            yield* Deferred.await(asked)
            yield* settle
            expect(envCalls).toBe(2)
            yield* Deferred.succeed(answer, undefined)
            expect([yield* rb.wait("deploy"), yield* rb.wait("after")]).toEqual([done, done])
            expect([rb.envOf("deploy"), rb.envOf("after")]).toMatchObject([
              { CLOUD_TOKEN: "tok-AGAIN" },
              { CLOUD_TOKEN: "tok-AGAIN" },
            ])
          }),
      )
      expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Ready"])
    })

    it("refuses a change of role asked before the login was lost and found again, though the provider answers with the identity it gave before", async () => {
      const asked = Deferred.makeUnsafe<void>()
      const answer = Deferred.makeUnsafe<void>()
      const same = who("111")
      let lost = false
      await withCloud(
        runbookOf('<CloudLogin id="cloud" account="111" />', DEPLOY),
        {
          cloud: cloud({
            detect: () => (lost ? Effect.succeed(Option.none()) : found(same)),
            env: Effect.suspend(() =>
              lost
                ? Effect.fail(credentialError("notSignedIn", "Sign in first."))
                : Effect.succeed(cloudEnv("tok-SECRET")),
            ),
            targets: () =>
              Deferred.succeed(asked, undefined).pipe(
                Effect.andThen(Deferred.await(answer)),
                Effect.as([
                  { id: "Admin", name: "Admin" },
                  { id: "ReadOnly", name: "ReadOnly" },
                ]),
              ),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            const change = yield* Effect.forkChild(
              rb.act("cloud", { _tag: "ChangeTarget", level: "role" }),
            )
            yield* Deferred.await(asked)
            lost = true
            yield* rb.run("deploy")
            yield* rb.until("cloud", "SignedOut")
            lost = false
            yield* rb.act("cloud", { _tag: "CheckAgain" })
            yield* rb.until("cloud", "Ready")
            yield* Deferred.succeed(answer, undefined)
            expect(yield* Fiber.join(change)).toMatchObject({ _tag: "NotAllowed" })
          }),
      )
    })

    it("goes on from Check again on a new provider after SignOut ended a look on the old one", async () => {
      const asked = Deferred.makeUnsafe<void>()
      const closed = Deferred.makeUnsafe<void>()
      let envCalls = 0
      const scripted = testCredentialProviders(
        {
          cloud: cloud({
            detect: (sources) => {
              if (!ownLogin(sources)) return found(who("111"))
              return Effect.andThen(Deferred.succeed(asked, undefined), Effect.never)
            },
            env: Effect.suspend(() =>
              ++envCalls === 2
                ? Effect.fail(credentialError("notSignedIn", "Sign in first."))
                : Effect.succeed(cloudEnv("tok-SECRET")),
            ),
          }),
        },
        [],
      )
      const providers = Layer.effect(
        CredentialProviders,
        Effect.map(CredentialProviders, (inner) => ({
          open: (name: string, config: ProviderConfig) =>
            Effect.tap(inner.open(name, config), () =>
              Effect.addFinalizer(() => Deferred.succeed(closed, undefined)),
            ),
        })),
      ).pipe(Layer.provide(scripted))
      await withCloud(
        runbookOf(pinned, DEPLOY, AFTER),
        {},
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            yield* rb.start("after")
            yield* Deferred.await(asked)
            yield* rb.act("cloud", { _tag: "SignOut" })
            yield* rb.until("cloud", "SignedOut")
            yield* rb.act("cloud", { _tag: "CheckAgain" })
            yield* settle
            const { credential } = asCredential(yield* rb.view("cloud"))
            expect([credential?._tag, Deferred.isDoneUnsafe(closed)]).toEqual(["Ready", true])
            expect(yield* rb.wait("after")).toMatchObject({
              _tag: "Failed",
              error: {
                message:
                  "cloud could not give the run its credentials: cloud is no longer signed in.",
                credential: { block: "cloud", kind: "notSignedIn" },
              },
            })
            expect(rb.inputOf("after")).toBeUndefined()
            expect(yield* rb.run("deploy")).toEqual(done)
            expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-SECRET" })
          }),
        { providers },
      )
    })

    const namingTheKey = { ...who("111"), principal: "user:keys-SECRET" }
    const FROM_ENV_THEN_KEYS =
      '<CloudLogin id="cloud" account="111" role="Admin" sources={["env", { block: "keys" }]} />'

    it.each(["env", "the check of the login"] as const)(
      "signs the block out when the login is lost and a source block gives a key it names while %s is being asked",
      async (held) => {
        const asked = Deferred.makeUnsafe<void>()
        const answer = Deferred.makeUnsafe<void>()
        const hold = Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer))
        const lost = Effect.fail(credentialError("notSignedIn", "Sign in first."))
        let envCalls = 0
        await withCloud(
          runbookOf(KEYS, FROM_ENV_THEN_KEYS, DEPLOY),
          {
            cloud: cloud({
              detect: (sources) =>
                !ownLogin(sources)
                  ? found(namingTheKey)
                  : Effect.as(held === "env" ? Effect.void : hold, Option.none()),
              env: Effect.suspend(() => {
                if (++envCalls === 1) return Effect.succeed(cloudEnv("tok-SECRET"))
                return held === "env" ? Effect.andThen(hold, lost) : lost
              }),
            }),
          },
          (rb) =>
            Effect.gen(function* () {
              yield* rb.until("cloud", "Ready")
              yield* rb.start("deploy")
              yield* Deferred.await(asked)
              expect(yield* rb.run("keys")).toEqual(done)
              yield* Deferred.succeed(answer, undefined)
              expect(yield* rb.wait("deploy")).toMatchObject({ _tag: "Failed" })
              expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("SignedOut")
              expect(rb.inputOf("deploy")).toBeUndefined()
            }),
        )
      },
    )

    const losingToACheckThatFails = (check: CredentialError, lost: CredentialError) => {
      let envCalls = 0
      return cloud({
        detect: (sources) => (ownLogin(sources) ? Effect.fail(check) : found(who("111"))),
        env: Effect.suspend(() => {
          envCalls += 1
          return envCalls === 2 ? Effect.fail(lost) : Effect.succeed(cloudEnv("tok-SECRET"))
        }),
      })
    }

    it("keeps the block Ready, and gives the run the values it had, when the check of the login cannot be made", async () => {
      await withCloud(
        runbookOf(pinned, DEPLOY),
        {
          cloud: losingToACheckThatFails(
            credentialError("network", "The network is down."),
            credentialError("notSignedIn", "Sign in first."),
          ),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            expect(yield* rb.run("deploy")).toEqual(done)
            expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-SECRET" })
            expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("Ready")
          }),
      )
      expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
    })

    it("signs the block out when the provider refuses the login it checks", async () => {
      await withCloud(
        runbookOf(pinned, DEPLOY),
        {
          cloud: losingToACheckThatFails(
            credentialError("accessDenied", "The token was revoked."),
            credentialError("notSignedIn", "Sign in first."),
          ),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            expect(yield* rb.wait("deploy")).toMatchObject({
              _tag: "Failed",
              error: { credential: { block: "cloud", kind: "notSignedIn" } },
            })
            yield* rb.until("cloud", "SignedOut")
          }),
      )
    })

    it("leaves the block Ready when its env fails for another reason, such as the network", async () => {
      await withCloud(
        runbookOf(pinned, DEPLOY),
        { cloud: losing(credentialError("network", "The network is down."), true) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            expect(yield* rb.wait("deploy")).toMatchObject({
              _tag: "Failed",
              error: {
                message: "cloud could not give the run its credentials: The network is down.",
              },
            })
            expect((yield* rb.outputs).cloud).toBeDefined()
          }),
      )
      expect(movesOf("cloud")).toEqual(["Detecting", "Ready"])
      expect(callsOf("cloud").filter((method) => method === "detect")).toHaveLength(1)
    })

    it("moves the block to Expired when its login expired and the check of it cannot be made", async () => {
      await withCloud(
        runbookOf(pinned, DEPLOY, AFTER),
        {
          cloud: losingToACheckThatFails(
            credentialError("network", "The network is down."),
            credentialError("expired", "The session expired."),
          ),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            expect(yield* rb.wait("deploy")).toMatchObject({
              _tag: "Failed",
              error: { credential: { block: "cloud", kind: "expired" } },
            })
            yield* rb.until("cloud", "Expired")
          }),
      )
    })

    it("moves the block to Expired when its login expired and is not found again", async () => {
      await withCloud(
        runbookOf(pinned, DEPLOY, AFTER),
        { cloud: losing(credentialError("expired", "The session expired."), false) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* rb.start("deploy")
            expect(yield* rb.wait("deploy")).toMatchObject({
              _tag: "Failed",
              error: {
                message:
                  "The login at cloud has expired or is about to. Sign in again there, then run this block again.",
                credential: { block: "cloud", kind: "expired" },
              },
            })
            yield* rb.until("cloud", "Expired")
            expect(yield* rb.status("after")).toEqual(WAITING_FOR_CLOUD)
          }),
      )
    })
  })
})

describe("a task that names the block for its git credential", () => {
  const URL = "https://github.com/acme/infra.git"
  const CLONE = `<Clone id="clone" url="${URL}" gitAuthId="git" />`
  const RUNBOOK_TEXT = runbookOf('<GitLogin id="git" />', CLONE)
  const SSO = { _tag: "SignIn", method: "sso", fields: {} } as const

  const gitEnv = (token: string): CredentialEnv => ({
    values: [
      {
        name: "GITHUB_TOKEN",
        value: Redacted.make(token),
        sensitive: true,
        to: ["env"],
        file: false,
      },
      {
        name: "GITLAB_TOKEN",
        value: Redacted.make("glpat-OUTPUT"),
        sensitive: true,
        to: ["output"],
        file: false,
      },
    ],
    expiresAt: Option.none(),
  })

  const git = (env: Effect.Effect<CredentialEnv, CredentialError>) =>
    cloud({
      info: { ...CLOUD_INFO, names: ["GITHUB_TOKEN", "GITLAB_TOKEN", "user"] },
      signIn: () => Stream.make(signedIn(who("111"))),
      targets: () => Effect.succeed(ROLES),
      select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
      env,
    })

  const revealedCredential = (url: string, rb: { inputOf: EnvSession["inputOf"] }) => {
    const input = rb.inputOf(url)
    if (input === undefined) throw new Error(`The clone of ${url} did not run.`)
    if (!("gitCredential" in input)) return undefined
    const { gitCredential } = input
    if (gitCredential === undefined)
      throw new Error(`The clone of ${url} was given a gitCredential key that holds none.`)
    return { ...gitCredential, token: Redacted.value(gitCredential.token) }
  }

  it("waits for the block until it is Ready, then gives the run the credential it maps from its provider's values", async () => {
    await withCloud(RUNBOOK_TEXT, { git: git(Effect.succeed(gitEnv("ghp-SECRET"))) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        expect(yield* rb.status("clone")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("git"), capability: "git-credential" }],
        })
        yield* rb.act("git", SSO)
        yield* rb.until("git", "Ready")
        expect(yield* rb.run("clone")).toEqual(done)
        expect(revealedCredential(URL, rb)).toEqual({
          block: blockId("git"),
          provider: "github",
          host: "github.com",
          token: "ghp-SECRET",
        })
      }),
    )
    expect(callsOf("git").filter((method) => method === "env")).toHaveLength(2)
  })

  it("gives the run the credential of a sign-in that a reload has moved", async () => {
    await withCloud(RUNBOOK_TEXT, { git: git(Effect.succeed(gitEnv("ghp-SECRET"))) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        yield* rb.act("git", SSO)
        yield* rb.until("git", "Ready")
        yield* rb.reload(`<Run id="first" command="first" />\n\n${RUNBOOK_TEXT}`)
        expect(yield* rb.run("clone")).toEqual(done)
        expect(revealedCredential(URL, rb)?.token).toBe("ghp-SECRET")
      }),
    )
  })

  it("gives none when the block's values for a run hold no git credential, or the task names no block", async () => {
    const outputsOnly: CredentialEnv = {
      ...gitEnv("ghp-SECRET"),
      values: gitEnv("x").values.slice(1),
    }
    await withCloud(
      runbookOf(
        '<GitLogin id="git" />',
        CLONE,
        '<Clone id="anon" url="https://example.com/anon.git" />',
      ),
      { git: git(Effect.succeed(outputsOnly)) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", SSO)
          yield* rb.until("git", "Ready")
          expect(yield* rb.run("clone")).toEqual(done)
          expect(yield* rb.run("anon")).toEqual(done)
          expect(revealedCredential(URL, rb)).toBeUndefined()
          expect(revealedCredential("https://example.com/anon.git", rb)).toBeUndefined()
        }),
    )
  })

  it("gives each task the credential of the block it names, of two, and none to a task that names neither", async () => {
    const only = (name: string, token: string): CredentialEnv => ({
      values: [{ name, value: Redacted.make(token), sensitive: true, to: ["env"], file: false }],
      expiresAt: Option.none(),
    })
    const perBlock = (config: ProviderConfig) =>
      git(
        Effect.succeed(
          blockOfStateDir(config.stateDir) === "gh"
            ? only("GITHUB_TOKEN", "ghp-GH")
            : only("GITLAB_TOKEN", "glpat-GL"),
        ),
      )(config)
    const [A, B, N] = [
      "https://github.com/acme/a.git",
      "https://gitlab.com/acme/b.git",
      "https://example.com/n.git",
    ]
    await withCloud(
      runbookOf(
        '<GitLogin id="gh" />',
        '<GitLogin id="gl" />',
        `<Clone id="ca" url="${A}" gitAuthId="gh" />`,
        `<Clone id="cb" url="${B}" gitAuthId="gl" />`,
        `<Clone id="cn" url="${N}" />`,
      ),
      { git: perBlock },
      (rb) =>
        Effect.gen(function* () {
          for (const id of ["gh", "gl"]) {
            yield* rb.until(id, "SignedOut")
            yield* rb.act(id, SSO)
            yield* rb.until(id, "Ready")
          }
          for (const id of ["ca", "cb", "cn"]) expect(yield* rb.run(id)).toEqual(done)
          expect(revealedCredential(A, rb)).toEqual({
            block: blockId("gh"),
            provider: "github",
            host: "github.com",
            token: "ghp-GH",
          })
          expect(revealedCredential(B, rb)).toEqual({
            block: blockId("gl"),
            provider: "gitlab",
            host: "gitlab.com",
            token: "glpat-GL",
          })
          expect(revealedCredential(N, rb)).toBeUndefined()
        }),
    )
  })

  it("fails the run, naming the block, when its provider can't give the credential", async () => {
    let envCalls = 0
    const failing = Effect.suspend(() =>
      ++envCalls === 1
        ? Effect.succeed(gitEnv("ghp-SECRET"))
        : Effect.fail(credentialError("network", "the provider is unreachable")),
    )
    await withCloud(RUNBOOK_TEXT, { git: git(failing) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        yield* rb.act("git", SSO)
        yield* rb.until("git", "Ready")
        const status = yield* rb.run("clone")
        expect(status).toMatchObject({
          _tag: "Failed",
          error: {
            message: "git could not give the run its git credential: the provider is unreachable",
            credential: { block: "git", kind: "network" },
          },
        })
        expect(rb.inputOf(URL)).toBeUndefined()
      }),
    )
  })

  it("fails the run for an expired sign-in in plain words, naming the block, which is Expired", async () => {
    let envCalls = 0
    const expiring = Effect.suspend(() =>
      ++envCalls === 1
        ? Effect.succeed(gitEnv("ghp-SECRET"))
        : Effect.fail(credentialError("expired", "The GitHub token has expired.")),
    )
    await withCloud(RUNBOOK_TEXT, { git: git(expiring) }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "SignedOut")
        yield* rb.act("git", SSO)
        yield* rb.until("git", "Ready")
        expect(yield* rb.run("clone")).toMatchObject({
          _tag: "Failed",
          error: {
            message:
              "The login at git has expired or is about to. Sign in again there, then run this block again.",
            credential: { block: "git", kind: "expired" },
          },
        })
        expect(rb.inputOf(URL)).toBeUndefined()
        yield* rb.until("git", "Expired")
      }),
    )
  })

  it("withdraws an agent's run approval when the block moves, though it stays Ready", async () => {
    const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      Effect.provideService(command, Caller, { origin: "agent" })
    await withCloud(
      RUNBOOK_TEXT,
      { git: git(Effect.succeed(gitEnv("ghp-SECRET"))) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          yield* rb.act("git", SSO)
          yield* rb.until("git", "Ready")
          const asked = yield* asAgent(rb.submit("clone"))
          expect(asked._tag).toBe("AwaitingApproval")
          expect(asTask(yield* rb.view("clone")).approval).toBeDefined()
          yield* rb.act("git", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          yield* rb.until("git", "Ready")
          expect(asTask(yield* rb.view("clone")).approval).toBeUndefined()
        }),
      { settings: testSettingsStore({ agentAccess: true }) },
    )
  })
})

const MINUTE = 60_000
const at = (minutes: number) => DateTime.makeUnsafe(minutes * MINUTE)
const expiring = (...minutes: ReadonlyArray<number>) => {
  let given = 0
  return Effect.sync((): CredentialEnv => ({
    ...cloudEnv("tok-SECRET"),
    expiresAt: Option.some(at(minutes[Math.min(given++, minutes.length - 1)] ?? 0)),
  }))
}
const envCalls = () => callsOf("cloud").filter((method) => method === "env").length

describe("a credential that expires", () => {
  it("lists the actions its state takes in its view: with detection off, CheckAgain only once Ready", async () => {
    const taken: Array<unknown> = []
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))), env: expiring(60) }) },
      (rb) =>
        Effect.gen(function* () {
          const actions = Effect.map(credentialOf(rb, "cloud"), (view) => view.credentialActions)
          yield* rb.until("cloud", "SignedOut")
          taken.push(yield* actions)
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields: {} })
          yield* rb.until("cloud", "Ready")
          taken.push(yield* actions)
          yield* TestClock.adjust(55 * MINUTE)
          yield* rb.until("cloud", "Expired")
          taken.push(yield* actions)
          expect(yield* rb.act("cloud", { _tag: "CheckAgain" })).toEqual({
            _tag: "NotAllowed",
            state: "Expired",
          })
        }),
      { testClock: true },
    )
    expect(taken).toEqual([
      ["SignIn"],
      ["ChooseTarget", "ChangeTarget", "Switch", "CheckAgain", "SignInTo", "SignOut"],
      ["SignIn", "SignOut"],
    ])
  })

  it("lists CheckAgain with detection on: signed out with nothing found, waiting for a source's block, and expired", async () => {
    const taken: Array<unknown> = []
    const actions = (rb: EnvSession) =>
      Effect.map(credentialOf(rb, "cloud"), (view) => view.credentialActions)
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => Effect.succeed(Option.none()) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          taken.push(yield* actions(rb))
        }),
    )
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={[{ block: "keys" }]} />'),
      { cloud: cloud({ detect: () => found(who("111"), "keys") }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.wait("cloud")).toEqual(WAITING_FOR_KEYS)
          taken.push(yield* actions(rb))
          yield* rb.run("keys")
          yield* rb.until("cloud", "Found")
          taken.push(yield* actions(rb))
        }),
    )
    await withCloud(
      pinned,
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(60) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* TestClock.adjust(55 * MINUTE)
          yield* rb.until("cloud", "Expired")
          taken.push(yield* actions(rb))
        }),
      { testClock: true },
    )
    expect(taken).toEqual([
      ["SignIn", "CheckAgain"],
      ["CheckAgain"],
      ["Confirm", "Decline"],
      ["SignIn", "CheckAgain", "SignOut"],
    ])
  })

  it("is Ready, then Expired for its last five minutes, which withdraws its values", async () => {
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(60) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: { expiresAt: at(60) },
          })
          yield* TestClock.adjust(54 * MINUTE + 59_999)
          expect(yield* rb.status("cloud")).toEqual(done)
          expect(yield* rb.status("deploy")).toEqual({ _tag: "Idle" })
          yield* TestClock.adjust(1)
          expect(yield* rb.until("cloud", "Expired")).toEqual({
            _tag: "Expired",
            identity: { ...who("111"), expiresAt: at(60) },
          })
          const status = yield* rb.status("cloud")
          expect(status?._tag === "Failed" && status.error).toMatchObject({ kind: "expired" })
          expect((yield* rb.outputs).cloud).toBeUndefined()
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
        }),
      { testClock: true },
    )
    expect(envCalls()).toBe(2)
  })

  it("refreshes through env in the warning window, and stays Ready while the expiry moves", async () => {
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(60, 120) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* TestClock.adjust(55 * MINUTE)
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: { expiresAt: at(120) },
          })
          expect(yield* rb.status("cloud")).toEqual(done)
          expect(yield* rb.run("deploy")).toEqual(done)
          yield* TestClock.adjust(60 * MINUTE)
          yield* rb.until("cloud", "Expired")
        }),
      { testClock: true },
    )
    expect(envCalls()).toBe(4)
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Ready", "Expired"])
  })

  const keyNamed = (key: string, minutes: number, principal: string): CredentialEnv => {
    const env = cloudEnv(key)
    const shownName = {
      name: "principal",
      value: Redacted.make(principal),
      sensitive: false,
      to: ["output"] as const,
      file: false,
    }
    return { ...env, values: [...env.values, shownName], expiresAt: Option.some(at(minutes)) }
  }

  it.each([
    ["keeps its name", who("111").principal],
    ["gives it another name, which its values hold", `${who("111").principal}/renewed`],
  ])(
    "stays Ready through a lost login that a renewal left as the same person's, where the renewal %s",
    async (_case, renewed) => {
      const given = [
        keyNamed("key-1", 60, who("111").principal),
        keyNamed("key-2", 120, renewed),
        keyNamed("key-2", 120, renewed),
        undefined,
        keyNamed("key-3", 180, renewed),
      ]
      let asked = 0
      await withCloud(
        runbookOf(pinned, DEPLOY),
        {
          cloud: cloud({
            detect: (sources) =>
              found(
                sources.some((source) => source.kind === "values")
                  ? { ...who("111"), principal: renewed, method: "keys" }
                  : who("111"),
              ),
            env: Effect.suspend(() => {
              const next = given[Math.min(asked++, given.length - 1)]
              return next === undefined
                ? Effect.fail(credentialError("notSignedIn", "Sign in first."))
                : Effect.succeed(next)
            }),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            yield* TestClock.adjust(55 * MINUTE)
            yield* rb.until("cloud", "Ready")
            for (const key of ["key-2", "key-3"]) {
              expect(yield* rb.run("deploy")).toEqual(done)
              expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: key })
            }
          }),
        { testClock: true },
      )
      expect(movesOf("cloud")).not.toContain("SignedOut")
    },
  )

  it("refuses a credential already within five minutes of its expiry", async () => {
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(4) }) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "expired" },
          })
          expect(yield* rb.status("deploy")).toEqual(WAITING_FOR_CLOUD)
        }),
      { testClock: true },
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "SignedOut"])
  })

  it("fails a run that would get a credential in its warning window, and is Expired", async () => {
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(60, 3) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("deploy")
          const status = yield* rb.wait("deploy")
          expect(status).toMatchObject({
            _tag: "Failed",
            error: {
              message:
                "The login at cloud has expired or is about to. Sign in again there, then run this block again.",
              credential: { block: "cloud", kind: "expired" },
            },
          })
          expect(rb.inputOf("deploy")).toBeUndefined()
          expect(yield* rb.until("cloud", "Expired")).toMatchObject({
            identity: { expiresAt: at(3) },
          })
          expect(spawns).toEqual([])
        }),
      { testClock: true },
    )
  })

  it("lands a refresh though a source block gave a key the login names while env was asked", async () => {
    const asked = Deferred.makeUnsafe<void>()
    const answer = Deferred.makeUnsafe<void>()
    const given = (minutes: number): CredentialEnv => ({
      ...cloudEnv("tok-SECRET"),
      expiresAt: Option.some(at(minutes)),
    })
    let envs = 0
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" sources={["env", { block: "keys" }]} />'),
      {
        cloud: cloud({
          detect: () => found({ ...who("111"), principal: "user:keys-SECRET" }),
          env: Effect.suspend(() => {
            envs += 1
            if (envs === 1) return Effect.succeed(given(60))
            if (envs > 2) return Effect.fail(credentialError("network", "The network is down."))
            return Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.as(given(120)),
            )
          }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          yield* rb.until("cloud", "Ready")
          yield* TestClock.adjust(55 * MINUTE)
          yield* Deferred.await(asked)
          expect(yield* rb.run("keys")).toEqual(done)
          yield* Deferred.succeed(answer, undefined)
          yield* TestClock.adjust(1)
          expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: { expiresAt: at(120) },
          })
        }),
      { testClock: true },
    )
  })

  it("counts a login found again as newer than the one a refresh waited to renew", async () => {
    const asked = Deferred.makeUnsafe<void>()
    const answer = Deferred.makeUnsafe<void>()
    const same = who("111")
    const given = (minutes: number): CredentialEnv => ({
      ...cloudEnv("tok-SECRET"),
      expiresAt: Option.some(at(minutes)),
    })
    let envs = 0
    await withCloud(
      runbookOf(pinned, DEPLOY),
      {
        cloud: cloud({
          detect: (sources) =>
            sources.some((source) => source.kind === "values")
              ? Deferred.succeed(asked, undefined).pipe(
                  Effect.andThen(Deferred.await(answer)),
                  Effect.andThen(found(same)),
                )
              : found(same),
          env: Effect.suspend(() => {
            envs += 1
            if (envs === 1) return Effect.succeed(given(5.5))
            if (envs === 2) return Effect.fail(credentialError("notSignedIn", "Sign in first."))
            return Effect.succeed(given(120))
          }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.start("deploy")
          yield* Deferred.await(asked)
          yield* TestClock.adjust(MINUTE / 2)
          yield* settle
          yield* Deferred.succeed(answer, undefined)
          expect(yield* rb.wait("deploy")).toEqual(done)
          yield* TestClock.adjust(1)
          expect(envs).toBe(3)
          expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: { expiresAt: at(120) },
          })
        }),
      { testClock: true },
    )
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Ready"])
  })

  it("makes a run that starts during a refresh wait for it", async () => {
    const asked = Deferred.makeUnsafe<void>()
    const answer = Deferred.makeUnsafe<void>()
    const read = Deferred.makeUnsafe<void>()
    const given = (token: string, minutes: number): CredentialEnv => ({
      ...cloudEnv(token),
      expiresAt: Option.some(at(minutes)),
    })
    let envs = 0
    await withCloud(
      runbookOf(pinned, DEPLOY),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.suspend(() => {
            envs += 1
            if (envs === 1) return Effect.succeed(given("tok-SECRET", 60))
            if (envs > 2) return Deferred.await(read).pipe(Effect.as(given("tok-LATER", 180)))
            return Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.as(given("tok-AGAIN", 120)),
            )
          }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* TestClock.adjust(55 * MINUTE)
          yield* Deferred.await(asked)
          yield* rb.start("deploy")
          yield* settle
          expect(envs).toBe(2)
          yield* Deferred.succeed(answer, undefined)
          yield* settle
          expect(envs).toBe(3)
          expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: { expiresAt: at(120) },
          })
          yield* Deferred.succeed(read, undefined)
          expect(yield* rb.wait("deploy")).toEqual(done)
          expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-LATER" })
          yield* TestClock.adjust(1)
          expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: { expiresAt: at(180) },
          })
        }),
      { testClock: true },
    )
  })

  it("tells a run that waits for a refresh which fails that the login has expired", async () => {
    const asked = Deferred.makeUnsafe<void>()
    const answer = Deferred.makeUnsafe<void>()
    let envs = 0
    await withCloud(
      runbookOf(pinned, DEPLOY),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.suspend(() => {
            envs += 1
            if (envs === 1)
              return Effect.succeed({
                ...cloudEnv("tok-SECRET"),
                expiresAt: Option.some(at(60)),
              })
            return Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.andThen(Effect.fail(credentialError("network", "The network is down."))),
            )
          }),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* TestClock.adjust(55 * MINUTE)
          yield* Deferred.await(asked)
          yield* rb.start("deploy")
          yield* settle
          yield* Deferred.succeed(answer, undefined)
          expect(yield* rb.wait("deploy")).toMatchObject({
            _tag: "Failed",
            error: {
              message:
                "The login at cloud has expired or is about to. Sign in again there, then run this block again.",
              credential: { block: "cloud", kind: "expired" },
            },
          })
          expect((yield* credentialOf(rb, "cloud")).credential).toMatchObject({ _tag: "Expired" })
        }),
      { testClock: true },
    )
  })

  it("waits for the later expiry a run's refresh gave before it refreshes again", async () => {
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(60, 120) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: { expiresAt: at(120) },
          })
          yield* TestClock.adjust(60 * MINUTE)
          expect(envCalls()).toBe(2)
          expect(yield* rb.status("cloud")).toEqual(done)
          yield* TestClock.adjust(55 * MINUTE)
          yield* rb.until("cloud", "Expired")
        }),
      { testClock: true },
    )
    expect(envCalls()).toBe(3)
  })

  it("wakes for an earlier expiry a run's refresh gave", async () => {
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(120, 15.75) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* TestClock.adjust(10.5 * MINUTE)
          expect(yield* rb.run("deploy")).toEqual(done)
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: { expiresAt: at(15.75) },
          })
          yield* TestClock.adjust(MINUTE / 4)
          expect(yield* rb.until("cloud", "Expired")).toMatchObject({
            identity: { expiresAt: at(15.75) },
          })
        }),
      { testClock: true },
    )
    expect(envCalls()).toBe(3)
  })

  it("shows Expired within a minute of the machine waking past the window", async () => {
    let ahead = 0
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(60) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          ahead = 90 * MINUTE
          expect(yield* rb.status("cloud")).toEqual(done)
          yield* TestClock.adjust(MINUTE)
          expect(yield* rb.until("cloud", "Expired")).toMatchObject({
            identity: { expiresAt: at(60) },
          })
        }),
      { testClock: true, wallClockAhead: () => ahead },
    )
    expect(envCalls()).toBe(2)
  })

  it("signs in again from Expired", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      {
        cloud: cloud({
          signIn: () => Stream.make(signedIn(who("111"))),
          env: expiring(10, 10, 80),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          yield* rb.until("cloud", "Ready")
          yield* TestClock.adjust(5 * MINUTE)
          yield* rb.until("cloud", "Expired")
          expect(yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })).toEqual({
            _tag: "Accepted",
          })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: { expiresAt: at(80) },
          })
        }),
      { testClock: true },
    )
  })
})

describe("a provider that does not answer", () => {
  it("is waited on longer than a plugin may take through the credential client", () => {
    const { configure, signIn, signInTo, ...others } = CREDENTIAL_LIMITS
    for (const limit of Object.values(others))
      expect(configure + limit).toBeLessThan(PROVIDER_CALL_TIMEOUT_MILLIS)
    expect(configure + signIn).toBeLessThan(SIGN_IN_TIMEOUT_MILLIS)
    expect(configure + signInTo).toBeLessThan(SIGN_IN_TIMEOUT_MILLIS)
  })

  it("is given up on once a plugin would have answered", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => Effect.never }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Detecting")
          yield* TestClock.adjust(PROVIDER_CALL_TIMEOUT_MILLIS - 1)
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Running" })
          yield* TestClock.adjust(1)
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "timedOut", message: "The credential provider did not answer." },
          })
        }),
      { testClock: true },
    )
  })

  it("gives a sign-in fifteen minutes, and the plugin's start", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.concat(Stream.make(WAITING), Stream.never) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          yield* rb.until("cloud", "SigningIn")
          yield* rb.until("cloud", "SigningIn")
          yield* TestClock.adjust(SIGN_IN_TIMEOUT_MILLIS - 1)
          expect(yield* rb.status("cloud")).toEqual({ _tag: "Running" })
          yield* TestClock.adjust(1)
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
            lastError: { kind: "timedOut" },
          })
        }),
      { testClock: true },
    )
  })
})

describe("each block's own credential", () => {
  const twoBlocks = runbookOf(
    '<CloudLogin id="a" account="111" />',
    '<CloudLogin id="b" account="222" />',
    '<Run id="ra" command="ra" envFrom={["a"]} />',
    '<Run id="rb" command="rb" envFrom={["b"]} />',
  )
  const perBlock =
    (...finding: ReadonlyArray<string>) =>
    (config: ProviderConfig): ScriptedProvider => {
      const block = blockOfStateDir(config.stateDir)
      const account = block === "a" ? "111" : "222"
      return cloud({
        detect: () =>
          finding.includes(block) ? found(who(account)) : Effect.succeed(Option.none()),
        env: Effect.succeed(cloudEnv(`tok-${block}`, account)),
      })(config)
    }

  it("gives each block its own credential", async () => {
    await withCloud(twoBlocks, { cloud: perBlock("a", "b") }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("a", "Ready")
        yield* rb.until("b", "Ready")
        yield* rb.run("ra")
        yield* rb.run("rb")
        expect(rb.envOf("ra")).toMatchObject({ CLOUD_TOKEN: "tok-a", CLOUD_ACCOUNT: "111" })
        expect(rb.envOf("rb")).toMatchObject({ CLOUD_TOKEN: "tok-b", CLOUD_ACCOUNT: "222" })
      }),
    )
    const dirs = calls
      .filter((call) => call.method === "open")
      .map((call) => (call.args[1] as ProviderConfig).stateDir)
    expect(new Set(dirs).size).toBe(2)
  })

  // A file system that ignores case (macOS's default) would make "cloud" and "Cloud" one folder.
  it("gives two blocks whose ids differ only in case two state folders, whatever the file system's case", async () => {
    await withCloud(
      runbookOf(
        '<CloudLogin id="cloud" account="111" />',
        '<CloudLogin id="Cloud" account="222" />',
      ),
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.until("Cloud", "SignedOut")
        }),
    )
    const dirs = calls
      .filter((call) => call.method === "open")
      .map((call) => (call.args[1] as ProviderConfig).stateDir.toLowerCase())
    expect(dirs).toHaveLength(2)
    expect(new Set(dirs).size).toBe(2)
  })

  it("never lets a block that has not authenticated borrow a neighbour's", async () => {
    await withCloud(twoBlocks, { cloud: perBlock("a") }, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("a", "Ready")
        yield* rb.until("b", "SignedOut")
        expect(yield* rb.status("rb")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("b"), capability: "env" }],
        })
        expect((yield* rb.outputs).b).toBeUndefined()
        expect(yield* rb.run("ra")).toEqual(done)
      }),
    )
    expect(callsOf("b")).not.toContain("env")
  })

  it("keeps one session's credentials from another session's", async () => {
    let opened = 0
    await withCloud(
      runbookOf('<CloudLogin id="cloud" account="111" />', DEPLOY),
      {
        cloud: (config) =>
          cloud({
            detect: () => (++opened === 1 ? found(who("111")) : Effect.succeed(Option.none())),
          })(config),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const engine = yield* Engine
          const other = yield* engine.openSession({ path: RUNBOOK })
          if (other._tag !== "Opened") throw new Error("the second session did not open")
          const { session, trust } = other.session
          yield* engine.trustSession({ session, hash: trust.hash })
          const block = (id: string) => ({ session, block: blockId(id) })
          const settled = yield* engine.waitForBlock({ ...block("cloud"), timeoutMillis: 5000 })
          expect(asCredential(settled.block).credential?._tag).toBe("SignedOut")
          expect(statusOf(yield* engine.getBlock(block("deploy")))).toEqual(WAITING_FOR_CLOUD)
          expect((yield* engine.getOutputs({ session })).cloud).toBeUndefined()
          expect(yield* rb.run("deploy")).toEqual(done)
          yield* engine.closeSession({ session })
        }),
    )
    const dirs = calls
      .filter((call) => call.method === "open")
      .map((call) => (call.args[1] as ProviderConfig).stateDir)
    expect(dirs).toHaveLength(2)
    expect(path.basename(dirs[0]!)).toBe(path.basename(dirs[1]!))
    expect(dirs[0]).not.toBe(dirs[1])
  })

  it("shows no secret in a view, an event, an output or an error", async () => {
    const other =
      '<CloudLogin id="other" detect={false} defaults={{ keys: { accessKey: "AKIAVISIBLE", secretKey: "default-SECRET" } }} />'
    await withCloud(runbookOf(pinned, other, DEPLOY), { cloud: ready }, (rb) =>
      Effect.gen(function* () {
        const signedOut = yield* rb.until("other", "SignedOut")
        expect(signedOut._tag === "SignedOut" && signedOut.methods[1]?.defaults).toEqual({
          accessKey: "AKIAVISIBLE",
        })
        yield* rb.until("cloud", "Ready")
        yield* rb.run("deploy")
        expect(rb.envOf("deploy")).toMatchObject({ CLOUD_TOKEN: "tok-SECRET" })
        const shown = [
          JSON.stringify(yield* rb.view("cloud")),
          JSON.stringify(yield* rb.view("other")),
          JSON.stringify(yield* rb.outputs),
          JSON.stringify(yield* rb.view("deploy")),
        ]
        for (const text of shown) expect(text).not.toContain("SECRET")
      }),
    )
    const wire = JSON.stringify(
      Schema.encodeSync(Schema.toCodecJson(Schema.Array(EventEnvelope)))(log),
    )
    expect(wire).toContain("AKIAVISIBLE")
    expect(wire).not.toContain("SECRET")
    expect(JSON.stringify(log)).not.toContain("SECRET")
  })

  it.each([
    {
      _case: "holds a secret of the login inside a longer text",
      token: "tok-SECRET",
      account: "acct tok-SECRET held",
      output: { _tag: "Hidden" },
      title: "Ship <redacted>",
    },
    {
      _case: "holds no secret of the login",
      token: "tok-SECRET",
      account: "acct-111",
      output: { _tag: "Shown", value: "acct-111" },
      title: "Ship acct-111",
    },
    {
      _case: "has the two letters of a short secret of the login in it",
      token: "ac",
      account: "acct-111",
      output: { _tag: "Shown", value: "acct-111" },
      title: "Ship acct-111",
    },
    {
      _case: "is a short secret of the login and nothing else",
      token: "ab12",
      account: "ab12",
      output: { _tag: "Hidden" },
      title: "Ship <redacted>",
    },
    {
      _case: "holds a secret of the login in other letter case, split by a hidden character",
      token: "tok-SECRET",
      account: "acct TOK-\u200Bsecret held",
      output: { _tag: "Hidden" },
      title: "Ship <redacted>",
    },
  ])(
    "shows a person, an agent and a step's title an unmarked output that $_case as $title",
    async ({ token, account, output, title }) => {
      let views: ReadonlyArray<unknown> = []
      await withCloud(
        runbookOf(
          pinned,
          '<Run id="deploy" title="Ship {{ .outputs.cloud.account }}" command="deploy" />',
        ),
        {
          cloud: cloud({
            detect: () => found(who("111")),
            env: Effect.succeed(cloudEnv(token, account)),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "Ready")
            const person = yield* rb.view("cloud")
            const agent = yield* Effect.provideService(rb.view("cloud"), Caller, {
              origin: "agent",
            })
            views = [person, agent]
          }),
        { settings: testSettingsStore({ agentAccess: true }) },
      )
      for (const view of views) expect(view).toMatchObject({ outputs: { account: output } })
      const titles = log.flatMap(({ event }) =>
        event._tag === "ShownChanged" && event.shown.index === 1 ? [event.shown.title] : [],
      )
      expect(titles.at(-1)).toBe(title)
    },
  )

  it("tells an agent why a block is hidden without the login's secret in an unmarked output", async () => {
    let hidden: unknown
    await withCloud(
      runbookOf(
        pinned,
        '<When of="cloud" key="account" is={["111"]}>\n\n<Run id="deploy" command="deploy" />\n\n</When>',
      ),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          env: Effect.succeed(cloudEnv("tok-SECRET", "acct tok-SECRET held")),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          hidden = yield* Effect.provideService(rb.view("deploy"), Caller, { origin: "agent" })
        }),
      { settings: testSettingsStore({ agentAccess: true }) },
    )
    expect(hidden).toMatchObject({
      hidden: true,
      hiddenBy: expect.stringContaining("it is <redacted>"),
    })
    expect(JSON.stringify(hidden)).not.toContain("SECRET")
  })

  it("never shows a sign-in's secret fields, and gives them to its provider", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} defaults={{ keys: { accessKey: "AKIAVISIBLE", secretKey: "default-SECRET" } }} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const fields = { secretKey: Redacted.make("typed-SECRET") }
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields })
          yield* rb.until("cloud", "Ready")
          expect(JSON.stringify(yield* rb.view("cloud"))).not.toContain("SECRET")
        }),
    )
    const wire = JSON.stringify(
      Schema.encodeSync(Schema.toCodecJson(Schema.Array(EventEnvelope)))(log),
    )
    expect(wire).not.toContain("SECRET")
    const [, fields] = argsOf("cloud", "signIn")[0] ?? []
    const given = fields as Record<string, Redacted.Redacted<string>>
    expect(Object.keys(given).sort()).toEqual(["accessKey", "secretKey"])
    expect(Redacted.value(given.accessKey!)).toBe("AKIAVISIBLE")
    expect(Redacted.value(given.secretKey!)).toBe("typed-SECRET")
  })

  it("gives its provider a secret field's default when the person types none, and shows it nowhere", async () => {
    await withCloud(
      '<CloudLogin id="cloud" detect={false} defaults={{ keys: { accessKey: "AKIAVISIBLE", secretKey: "default-SECRET" } }} />',
      { cloud: cloud({ signIn: () => Stream.make(signedIn(who("111"))) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "keys", fields: {} })
          yield* rb.until("cloud", "Ready")
          expect(JSON.stringify(yield* rb.view("cloud"))).not.toContain("SECRET")
        }),
    )
    const wire = JSON.stringify(
      Schema.encodeSync(Schema.toCodecJson(Schema.Array(EventEnvelope)))(log),
    )
    expect(wire).not.toContain("SECRET")
    const [, fields] = argsOf("cloud", "signIn")[0] ?? []
    const given = fields as Record<string, Redacted.Redacted<string>>
    expect(Object.keys(given).sort()).toEqual(["accessKey", "secretKey"])
    expect(Redacted.value(given.secretKey!)).toBe("default-SECRET")
  })

  it("returns found/valid identity metadata and never the key material", async () => {
    await withCloud(
      runbookOf(KEYS, '<CloudLogin id="cloud" keysFrom="keys" />'),
      { cloud: cloud({ detect: () => found(who("111"), "keys") }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("keys")
          yield* rb.until("cloud", "Found")
          expect(JSON.stringify(yield* rb.view("cloud"))).not.toContain("SECRET")
        }),
    )
    expect(
      JSON.stringify(Schema.encodeSync(Schema.toCodecJson(Schema.Array(EventEnvelope)))(log)),
    ).not.toContain("keys-SECRET")
  })
})

describe("the credential store", () => {
  it("holds a block's values exactly while the block is Ready", async () => {
    const id = blockId("cloud")
    const block: AnyBlock = TOY_REGISTRY.CloudLogin
    if (block.class !== "credential") throw new Error("CloudLogin is a credential block")
    const slot = { index: 0, id, block, outputs: block.outputs({}) }
    const request = block.request({ account: "111", role: "Admin" })
    const store = makeCredentialStore([id])
    const steps: Array<readonly [string | undefined, boolean]> = []
    let becameReady = () => {}
    const isReady = new Promise<void>((resolve) => {
      becameReady = resolve
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const providers = yield* CredentialProviders
        const credentials = makeCredentials([slot], {
          update: (change) =>
            Effect.sync(() => {
              const result = change(() => {})
              const state = credentials.stateOf(0)
              steps.push([state?._tag, store.get(id) !== undefined])
              if (state?._tag === "Ready") becameReady()
              return result
            }),
          sourceRun: () => ({ _tag: "Pending" }),
          sourceEnded: () => Effect.never,
          scope,
          stateFolder: "/state/s1",
          environmentNow: () => Effect.succeed(new Map()),
          secrets: [],
          store,
          network: Effect.succeed({ caBundleFile: Option.none(), proxy: Option.none() }),
          rereadTrust: Effect.void,
          resuming: new Map(),
          roles: () => [],
          unlocked: (work) => work,
          usersOf: () => [],
          secretsRead: () => [],
          closing: () => false,
        })
        const started = credentials.enter(
          () => request,
          () => {},
        )
        steps.push([credentials.stateOf(0)?._tag, store.get(id) !== undefined])
        yield* credentials.begin(started, providers.open)
        yield* Effect.promise(() => isReady)
        expect(store.entries().map(([held]) => held)).toEqual([id])
        expect(credentials.outputs(0)?.get("token")).toMatchObject({ sensitive: true })
        yield* credentials.act(0, { _tag: "SignOut" }, providers.open, "person")
        expect(store.entries()).toEqual([])
        expect(credentials.outputs(0)).toBeUndefined()
        yield* Scope.close(scope, Exit.void)
      }).pipe(
        Effect.provide(
          testCredentialProviders({ cloud: cloud({ detect: () => found(who("111")) }) }, []),
        ),
      ),
    )
    expect(steps).toEqual([
      ["Detecting", false],
      ["Ready", true],
      ["Ready", true],
      ["SignedOut", false],
    ])
  })

  it("drops a block's values at once when it starts over, as it has no state", async () => {
    const id = blockId("cloud")
    const block: AnyBlock = TOY_REGISTRY.CloudLogin
    if (block.class !== "credential") throw new Error("CloudLogin is a credential block")
    const store = makeCredentialStore([id])
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const providers = yield* CredentialProviders
        const isReady = yield* Deferred.make<void>()
        const credentials = makeCredentials([{ index: 0, id, block, outputs: block.outputs({}) }], {
          update: (change) =>
            Effect.suspend(() => {
              const result = change(() => {})
              return credentials.stateOf(0)?._tag === "Ready"
                ? Effect.as(Deferred.succeed(isReady, undefined), result)
                : Effect.succeed(result)
            }),
          sourceRun: () => ({ _tag: "Pending" }),
          sourceEnded: () => Effect.never,
          scope,
          stateFolder: "/state/s1",
          environmentNow: () => Effect.succeed(new Map()),
          secrets: [],
          store,
          network: Effect.succeed({ caBundleFile: Option.none(), proxy: Option.none() }),
          rereadTrust: Effect.void,
          resuming: new Map(),
          roles: () => [],
          unlocked: (work) => work,
          usersOf: () => [],
          secretsRead: () => [],
          closing: () => false,
        })
        const request = block.request({ account: "111", role: "Admin" })
        const started = credentials.enter(
          () => request,
          () => {},
        )
        yield* credentials.begin(started, providers.open)
        yield* Deferred.await(isReady)
        expect(store.entries().map(([held]) => held)).toEqual([id])
        const closing = credentials.restart(0)
        expect([credentials.stateOf(0), credentials.requestOf(0)]).toEqual([undefined, undefined])
        expect(store.entries()).toEqual([])
        expect(credentials.outputs(0)).toBeUndefined()
        yield* closing
        yield* Scope.close(scope, Exit.void)
      }).pipe(
        Effect.provide(
          testCredentialProviders({ cloud: cloud({ detect: () => found(who("111")) }) }, []),
        ),
      ),
    )
  })

  it("takes no block the session did not make it for", () => {
    const store = makeCredentialStore([blockId("a")])
    expect(() => store.set(blockId("b"), cloudEnv("t"))).toThrow(
      "This is a bug in Runbooks, not in the runbook: b is not one of the session's credential blocks.",
    )
    store.set(blockId("a"), cloudEnv("one"))
    store.set(blockId("a"), cloudEnv("two"))
    expect(store.entries()).toHaveLength(1)
  })

  it("keeps each session's store apart", () => {
    const mine = makeCredentialStore([blockId("cloud")])
    const theirs = makeCredentialStore([blockId("cloud")])
    mine.set(blockId("cloud"), cloudEnv("mine"))
    expect(theirs.get(blockId("cloud"))).toBeUndefined()
    expect(theirs.entries()).toEqual([])
    theirs.set(blockId("cloud"), cloudEnv("theirs"))
    theirs.delete(blockId("cloud"))
    expect(mine.get(blockId("cloud"))).toEqual(cloudEnv("mine"))
  })
})

describe("an agent's run that reads a sign-in's output through a form", () => {
  const THROUGH_A_FORM = runbookOf(
    '<CloudLogin id="cloud" account="111" />',
    '<Form id="config">\n```yaml\n- name: account\n  type: string\n  default: "{{ .outputs.cloud.account }}"\n```\n</Form>',
    '<Run id="deploy" command="deploy" env={{ TARGET: "{{ .outputs.config.account }}" }} />',
  )

  const askedThroughAForm = (
    after: (
      rb: EnvSession,
      resolve: Effect.Effect<boolean, never, Engine | Caller>,
    ) => ReturnType<UseEnvSession<void>>,
  ) => {
    let role = "Admin"
    return withCloud(
      THROUGH_A_FORM,
      {
        cloud: cloud({
          detect: () => found(who("111")),
          targets: () => Effect.succeed([{ id: "ReadOnly", name: "ReadOnly" }]),
          select: () =>
            Effect.sync(() => {
              role = "ReadOnly"
              return who("111", role)
            }),
          env: Effect.sync(() => cloudEnv("tok-SECRET", `acct-${role}`)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          yield* rb.submit("config")
          const asked = yield* Effect.provideService(rb.submit("deploy"), Caller, {
            origin: "agent",
          })
          if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
          const resolve = Effect.gen(function* () {
            const engine = yield* Engine
            const [open] = yield* engine.listSessions
            if (open === undefined) throw new Error("No session is open.")
            return yield* Effect.map(
              Effect.exit(
                engine.resolveApproval({
                  session: open.session,
                  approval: asked.approval,
                  approve: true,
                }),
              ),
              Exit.isSuccess,
            )
          })
          yield* after(rb, resolve)
        }),
      { settings: testSettingsStore({ agentAccess: true }) },
    )
  }

  it("starts on Approve with the value asked for when the sign-in hasn't changed", async () => {
    await askedThroughAForm((rb, resolve) =>
      Effect.gen(function* () {
        expect(yield* resolve).toBe(true)
        yield* rb.wait("deploy")
        expect(rb.envOf("deploy")["TARGET"]).toBe("acct-Admin")
      }),
    )
  })

  it("is withdrawn, starting nothing, once the person changes the sign-in's role", async () => {
    await askedThroughAForm((rb, resolve) =>
      Effect.gen(function* () {
        yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
        yield* rb.until("cloud", "Ready")
        expect(yield* resolve).toBe(false)
        expect(rb.printedBy("deploy")).toBeUndefined()
        expect(yield* rb.status("deploy")).not.toEqual(done)
      }),
    )
  })
})

describe("an agent's credential action awaiting approval", () => {
  const AGENTS = { settings: testSettingsStore({ agentAccess: true }) }

  const asAgent = <A, E, R>(command: Effect.Effect<A, E, R>) =>
    Effect.provideService(command, Caller, { origin: "agent" })

  const awaiting = (result: ActResult) => {
    if (result._tag !== "AwaitingApproval")
      throw new Error(`Not awaiting: ${JSON.stringify(result)}`)
    return result.approval
  }

  const resolve = (approval: ApprovalId, approve: boolean) =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const [open] = yield* engine.listSessions
      if (open === undefined) throw new Error("No session is open.")
      return yield* engine.resolveApproval({ session: open.session, approval, approve })
    })

  const approvals = () =>
    log.flatMap(({ event }) => {
      if (event._tag === "ApprovalRequested")
        return [`asked ${event.approval.action} ${event.approval.approval}`]
      if (event._tag === "ApprovalResolved")
        return [`${event.approved ? "approved" : "denied"} ${event.approval}`]
      return []
    })

  it("refuses an agent's Confirm or SignIn while a form its props read is not yet Submitted, naming the form, and asks for it once it is", async () => {
    const config =
      '<Form id="config">\n```yaml\n- name: region\n  type: string\n  default: us-east-1\n```\n</Form>'
    const unsubmitted: ActResult = {
      _tag: "Refused",
      reason: {
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: blockId("config"), capability: "values" }],
      },
    }
    const sso = { _tag: "SignIn", method: "sso", fields: {} } as const
    await withCloud(
      runbookOf(
        config,
        '<CloudLogin id="cloud" region="{{ .inputs.region }}" inputsId="config" />',
      ),
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          expect(yield* asAgent(rb.act("cloud", { _tag: "Confirm" }))).toEqual(unsubmitted)
          expect(yield* asAgent(rb.act("cloud", { _tag: "Decline" }))).toEqual({
            _tag: "Accepted",
          })
          yield* rb.until("cloud", "SignedOut")
          expect(yield* asAgent(rb.act("cloud", sso))).toEqual(unsubmitted)
          expect(
            yield* asAgent(rb.act("cloud", { _tag: "SignIn", method: "nope", fields: {} })),
          ).toMatchObject({ _tag: "NotOffered" })
          expect(yield* rb.submit("config")).toEqual({ _tag: "Submitted" })
          awaiting(yield* asAgent(rb.act("cloud", sso)))
        }),
      AGENTS,
    )
  })

  it("takes an agent's CheckAgain on a Ready block at once: it reads the login the block has and changes nothing", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: ready },
      (rb) =>
        Effect.gen(function* () {
          const before = yield* rb.until("cloud", "Ready")
          const made = callsOf("cloud").length
          expect(yield* asAgent(rb.act("cloud", { _tag: "CheckAgain" }))).toEqual({
            _tag: "Accepted",
          })
          expect(asCredential(yield* rb.view("cloud")).credential).toEqual(before)
          expect(callsOf("cloud").slice(made)).toEqual(["env"])
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([])
  })

  it.each([
    ["host", { host: { id: "git.example.com", name: "git.example.com" } }, "git.example.com"],
    ["principal, where it works on nothing yet", { account: null }, "octocat"],
  ])("names a found login by its %s on an agent's Confirm", async (_name, targets, name) => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => found({ ...who("111"), principal: "octocat", targets }) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          awaiting(yield* asAgent(rb.act("cloud", { _tag: "Confirm" })))
          expect(asCredential(yield* rb.view("cloud")).approval).toHaveProperty("target", { name })
        }),
      AGENTS,
    )
  })

  it("holds an agent's Confirm of a found login until the person approves it, and takes it then", async () => {
    let approval: ApprovalId | undefined
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          approval = awaiting(yield* asAgent(rb.act("cloud", { _tag: "Confirm" })))
          const view = asCredential(yield* rb.view("cloud"))
          expect([view.credential?._tag, view.approval, view.actions]).toEqual([
            "Found",
            {
              approval,
              block: blockId("cloud"),
              action: "Confirm",
              target: { name: "acct-111 (111), Admin" },
            },
            ["credential"],
          ])
          yield* resolve(approval, true)
          yield* rb.until("cloud", "Ready")
          expect(asCredential(yield* rb.view("cloud")).approval).toBeUndefined()
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([`asked Confirm ${approval}`, `approved ${approval}`])
    expect(callsOf("cloud")).toEqual(["open", "describe", "detect", "env"])
  })

  it("withdraws an agent's ChangeTarget the person has not approved once a run that uses the login starts", async () => {
    let approval: ApprovalId | undefined
    await withCloud(
      runbookOf(
        '<CloudLogin id="cloud" account="111" />',
        '<Script id="job" label="job" ends={["never"]} envFrom={["cloud"]} />',
      ),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          targets: () => Effect.succeed(ROLES),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          approval = awaiting(
            yield* asAgent(rb.act("cloud", { _tag: "ChangeTarget", level: "role" })),
          )
          expect(asCredential(yield* rb.view("cloud")).approval).toEqual({
            approval,
            block: blockId("cloud"),
            action: "ChangeTarget",
            target: { level: "role" },
          })
          yield* rb.start("job")
          expect(asCredential(yield* rb.view("cloud")).approval).toBeUndefined()
          expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("Ready")
          yield* rb.stop("job")
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([`asked ChangeTarget ${approval}`, `denied ${approval}`])
    expect(argsOf("cloud", "targets")).toEqual([])
  })

  it("withdraws an agent's ChooseTarget on a Ready block the person has not approved once a run that uses the login starts", async () => {
    let approval: ApprovalId | undefined
    await withCloud(
      runbookOf(
        '<CloudLogin id="cloud" account="111" />',
        '<Script id="job" label="job" ends={["never"]} envFrom={["cloud"]} />',
      ),
      {
        cloud: cloud({
          detect: () => found(who("111")),
          targets: () => Effect.succeed(ROLES),
          select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          approval = awaiting(
            yield* asAgent(
              rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }),
            ),
          )
          yield* rb.start("job")
          expect(asCredential(yield* rb.view("cloud")).approval).toBeUndefined()
          yield* rb.stop("job")
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([`asked ChooseTarget ${approval}`, `denied ${approval}`])
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it("names the target an agent's ChooseTarget asks for, the name too once the picker lists it, and keeps a long id to a line", async () => {
    const asked = (rb: EnvSession, id: string) =>
      Effect.gen(function* () {
        awaiting(yield* asAgent(rb.act("cloud", { _tag: "ChooseTarget", level: "role", id })))
        return asCredential(yield* rb.view("cloud")).approval
      })
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      {
        cloud: cloud({
          detect: () => found(who("111")),
          targets: () => Effect.succeed([{ id: "ReadOnly", name: "Read only" }]),
          select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const target = { level: "role", id: "ReadOnly" }
          expect(yield* asked(rb, "ReadOnly")).toMatchObject({ action: "ChooseTarget", target })
          expect((yield* asked(rb, "ReadOnly"))?.target).toEqual(target)
          const long = (yield* asked(rb, "x".repeat(10_000)))?.target
          expect(long?.id?.length).toBeLessThanOrEqual(200)
          expect(long?.id?.startsWith("xxxx")).toBe(true)
          expect(JSON.stringify(yield* rb.view("cloud")).length).toBeLessThan(5_000)
          yield* rb.act("cloud", { _tag: "ChangeTarget", level: "role" })
          yield* rb.until("cloud", "ChoosingTarget")
          expect((yield* asked(rb, "ReadOnly"))?.target).toEqual({ ...target, name: "Read only" })
        }),
      AGENTS,
    )
  })

  const ONLY_THE_PERSON_TYPES = (label: string) =>
    `${label}: only the person types one the block does not list, in the window. Choose one it lists.`

  it("takes an agent's Decline at once, and a listed target it chooses before sign-in, but refuses an id a level that takes a typed one does not list, asking nobody", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          expect(yield* asAgent(rb.act("cloud", { _tag: "Decline" }))).toEqual({
            _tag: "Accepted",
          })
          yield* rb.until("cloud", "SignedOut")
        }),
      AGENTS,
    )
    await withCloud(
      '<GitLogin id="git" />',
      {
        git: () => ({
          info: {
            ...GIT_INFO,
            levels: [{ ...GIT_INFO.levels[0]!, typed: { label: "Other instance…" } }],
          },
          targets: (_level, _parent, typed) =>
            Option.isNone(typed)
              ? Effect.succeed(HOSTS)
              : Effect.succeed([{ id: typed.value, name: typed.value }]),
          signIn: () => Stream.concat(Stream.make(WAITING), Stream.never),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "SignedOut")
          const fields = { token: Redacted.make("glpat-SECRET") }
          yield* rb.act("git", { _tag: "SignIn", method: "token", fields })
          expect(yield* rb.until("git", "ChoosingTarget")).not.toHaveProperty("identity")
          expect(
            yield* asAgent(
              rb.act("git", { _tag: "ChooseTarget", level: "host", id: "attacker.example" }),
            ),
          ).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["github.com", "gitlab.com"],
            message: ONLY_THE_PERSON_TYPES("Host"),
          })
          expect(
            yield* asAgent(
              rb.act("git", { _tag: "ChooseTarget", level: "host", id: "gitlab.com" }),
            ),
          ).toEqual({ _tag: "Accepted" })
          yield* rb.until("git", "SigningIn")
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([])
    expect(argsOf("git", "targets")).toEqual([["host", Option.none(), Option.none()]])
    expect(argsOf("git", "signIn").map(([, , constraints]) => constraints)).toEqual([
      { pins: { host: "gitlab.com" }, requirements: [] },
    ])
  })

  const typedRoleCloud = (detected: Identity) =>
    cloud({
      info: {
        ...CLOUD_INFO,
        levels: [
          CLOUD_INFO.levels[0]!,
          { ...CLOUD_INFO.levels[1]!, typed: { label: "Other role…" } },
        ],
      },
      detect: () => found(detected),
      targets: (_level, _parent, typed) =>
        Option.isNone(typed)
          ? Effect.succeed(ROLES)
          : Effect.succeed([{ id: typed.value, name: typed.value }]),
      select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
    })

  it("refuses an agent's id a level being chosen after sign-in that takes a typed one does not list, before asking", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: typedRoleCloud(roleNotChosen) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "ChoosingTarget")).toHaveProperty("identity")
          expect(
            yield* asAgent(rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Custom" })),
          ).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["Admin", "ReadOnly"],
            message: ONLY_THE_PERSON_TYPES("Role"),
          })
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([])
    expect(argsOf("cloud", "targets").map(([, , typed]) => typed)).toEqual([Option.none()])
  })

  it("refuses an agent's id a Ready block's level that takes a typed one does not list, once it is listed, and checks nothing", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: typedRoleCloud(who("111")) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(
            yield* asAgent(rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Custom" })),
          ).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: null,
            offered: ["Admin", "ReadOnly"],
            message: ONLY_THE_PERSON_TYPES("Role"),
          })
          expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: who("111"),
          })
          expect(
            yield* asAgent(
              rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }),
            ),
          ).toEqual({ _tag: "Accepted" })
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: who("111", "ReadOnly"),
          })
        }),
      { settings: testSettingsStore({ agentAccess: true, confirmAgentRuns: false }) },
    )
    expect(argsOf("cloud", "targets").map(([, , typed]) => typed)).toEqual([
      Option.none(),
      Option.none(),
    ])
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "ReadOnly" }]])
  })

  it("asks approval for an agent's id at a Ready block's level that takes a typed one, and still checks nothing once it is approved", async () => {
    let approval: ApprovalId | undefined
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: typedRoleCloud(who("111")) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          approval = awaiting(
            yield* asAgent(rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Custom" })),
          )
          yield* resolve(approval, true)
          expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: who("111"),
          })
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([`asked ChooseTarget ${approval}`, `approved ${approval}`])
    expect(argsOf("cloud", "targets").map(([, , typed]) => typed)).toEqual([Option.none()])
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it("refuses what the state does not take or the block does not offer before asking, gives the same action the same approval, and replaces it with another", async () => {
    const asked: Array<ApprovalId> = []
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          expect(yield* asAgent(rb.act("cloud", { _tag: "Confirm" }))).toEqual({
            _tag: "NotAllowed",
            state: "SignedOut",
          })
          expect(
            yield* asAgent(rb.act("cloud", { _tag: "SignIn", method: "nope", fields: {} })),
          ).toMatchObject({ _tag: "NotOffered", field: "method", value: "nope" })
          const sso = { _tag: "SignIn", method: "sso", fields: {} } as const
          asked.push(awaiting(yield* asAgent(rb.act("cloud", sso))))
          expect(awaiting(yield* asAgent(rb.act("cloud", sso)))).toBe(asked[0]!)
          const keys = {
            _tag: "SignIn",
            method: "keys",
            fields: { accessKey: Redacted.make("AKIA"), secretKey: Redacted.make("keys-SECRET") },
          } as const
          asked.push(awaiting(yield* asAgent(rb.act("cloud", keys))))
          expect(asked[1]).not.toBe(asked[0])
          expect(asCredential(yield* rb.view("cloud")).approval).toMatchObject({
            approval: asked[1],
          })
          yield* resolve(asked[1]!, false)
          expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("SignedOut")
          expect((yield* Effect.flip(resolve(asked[0]!, true)))._tag).toBe("UnknownApproval")
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([
      `asked SignIn ${asked[0]}`,
      `denied ${asked[0]}`,
      `asked SignIn ${asked[1]}`,
      `denied ${asked[1]}`,
    ])
    expect(callsOf("cloud")).not.toContain("signIn")
  })

  it("withdraws the approval once the block's state moves, as when the person signs in themselves", async () => {
    let approval: ApprovalId | undefined
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      { cloud: cloud({ signIn: () => Stream.concat(Stream.make(WAITING), Stream.never) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          const sso = { _tag: "SignIn", method: "sso", fields: {} } as const
          approval = awaiting(yield* asAgent(rb.act("cloud", sso)))
          expect(yield* rb.act("cloud", sso)).toEqual({ _tag: "Accepted" })
          yield* rb.until("cloud", "SigningIn")
          expect(asCredential(yield* rb.view("cloud")).approval).toBeUndefined()
          expect((yield* Effect.flip(resolve(approval, true)))._tag).toBe("UnknownApproval")
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([`asked SignIn ${approval}`, `denied ${approval}`])
    expect(argsOf("cloud", "signIn")).toHaveLength(1)
  })

  it("asks for a target chosen after sign-in, and another for a Ready login, and for a sign-out", async () => {
    const asked: Array<ApprovalId> = []
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: selecting(CLOUD_INFO, roleNotChosen) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "ChoosingTarget")).toHaveProperty("identity")
          const role = { _tag: "ChooseTarget", level: "role", id: "Admin" } as const
          asked.push(awaiting(yield* asAgent(rb.act("cloud", role))))
          yield* resolve(asked[0]!, true)
          yield* rb.until("cloud", "Ready")
          const another = { _tag: "ChooseTarget", level: "role", id: "ReadOnly" } as const
          asked.push(awaiting(yield* asAgent(rb.act("cloud", another))))
          asked.push(awaiting(yield* asAgent(rb.act("cloud", { _tag: "SignOut" }))))
          yield* resolve(asked[2]!, false)
          expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
            _tag: "Ready",
            identity: who("111", "Admin"),
          })
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([
      `asked ChooseTarget ${asked[0]}`,
      `approved ${asked[0]}`,
      `asked ChooseTarget ${asked[1]}`,
      `denied ${asked[1]}`,
      `asked SignOut ${asked[2]}`,
      `denied ${asked[2]}`,
    ])
    expect(callsOf("cloud")).not.toContain("signOut")
    expect(argsOf("cloud", "select")).toEqual([[{ account: "111", role: "Admin" }]])
  })

  it("refuses a target chosen after sign-in that the level does not offer, or another level, before asking", async () => {
    await withCloud(
      '<CloudLogin id="cloud" account="111" />',
      { cloud: selecting(CLOUD_INFO, roleNotChosen) },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.until("cloud", "ChoosingTarget")).toHaveProperty("identity")
          expect(
            yield* asAgent(rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Nope" })),
          ).toEqual({
            _tag: "NotOffered",
            field: "id",
            value: "Nope",
            offered: ["Admin", "ReadOnly"],
          })
          expect(
            yield* asAgent(rb.act("cloud", { _tag: "ChooseTarget", level: "account", id: "222" })),
          ).toEqual({ _tag: "NotOffered", field: "level", value: "account", offered: ["role"] })
        }),
      AGENTS,
    )
    expect(approvals()).toEqual([])
    expect(argsOf("cloud", "select")).toEqual([])
  })

  it.each([
    ["takes env from", DEPLOY],
    [
      "reads the outputs of",
      '<Run id="deploy" command="deploy" args={["{{ .outputs.cloud.account }}"]} />',
    ],
  ])(
    "withdraws a run's approval once a login it %s changes, as when the person chooses another role",
    async (_, run) => {
      let approval: ApprovalId | undefined
      await withCloud(
        runbookOf('<CloudLogin id="cloud" account="111" />', run),
        { cloud: selecting(CLOUD_INFO, roleNotChosen) },
        (rb) =>
          Effect.gen(function* () {
            yield* rb.until("cloud", "ChoosingTarget")
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
            yield* rb.until("cloud", "Ready")
            const engine = yield* Engine
            const [open] = yield* engine.listSessions
            if (open === undefined) throw new Error("No session is open.")
            const asked = yield* asAgent(
              engine.runBlock({ session: open.session, block: blockId("deploy") }),
            )
            if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
            approval = asked.approval
            yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" })
            expect(asCredential(yield* rb.view("cloud")).credential).toMatchObject({
              _tag: "Ready",
              identity: who("111", "Admin"),
            })
            expect(asTask(yield* rb.view("deploy")).approval).toBeUndefined()
            expect((yield* Effect.flip(resolve(approval, true)))._tag).toBe("UnknownApproval")
          }),
        AGENTS,
      )
      expect(approvals()).toEqual([`asked run ${approval}`, `denied ${approval}`])
      expect(spawns).toEqual([])
    },
  )

  it("takes an agent's action at once while confirmAgentRuns is off, and refuses it while agent access is off", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud({ detect: () => found(who("111")) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          expect(yield* asAgent(rb.act("cloud", { _tag: "Confirm" }))).toEqual({
            _tag: "Accepted",
          })
          yield* rb.until("cloud", "Ready")
          yield* (yield* SettingsStore).change({ agentAccess: false })
          expect(yield* Effect.flip(asAgent(rb.act("cloud", { _tag: "SignOut" })))).toEqual(
            new Forbidden({
              command: "ActOnCredential",
              origin: "agent",
              reason: "agentAccessOff",
            }),
          )
          expect(asCredential(yield* rb.view("cloud")).credential?._tag).toBe("Ready")
        }),
      { settings: testSettingsStore({ agentAccess: true, confirmAgentRuns: false }) },
    )
    expect(approvals()).toEqual([])
  })

  it.each([
    ["ChooseTarget", { _tag: "ChooseTarget", level: "role", id: "ReadOnly" }, "Ready", 1],
    ["ChangeTarget", { _tag: "ChangeTarget", level: "role" }, "ChoosingTarget", 0],
  ] as const)(
    "withdraws an agent's %s the person approves while a run that uses the login runs, refuses it again as in use, and takes it once the run ends",
    async (_, action, moved, selects) => {
      const asked: ApprovalId[] = []
      await withCloud(
        runbookOf(
          '<CloudLogin id="cloud" account="111" />',
          '<Script id="job" label="job" ends={["never"]} envFrom={["cloud"]} />',
        ),
        {
          cloud: cloud({
            detect: () => found(who("111")),
            targets: () => Effect.succeed(ROLES),
            select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
          }),
        },
        (rb) =>
          Effect.gen(function* () {
            const wasReady = yield* rb.until("cloud", "Ready")
            asked.push(awaiting(yield* asAgent(rb.act("cloud", action))))
            yield* rb.start("job")
            expect(yield* Effect.flip(resolve(asked[0]!, true))).toEqual(
              new UnknownApproval({ approval: asked[0]! }),
            )
            expect(yield* asAgent(rb.act("cloud", action))).toEqual({
              _tag: "InUse",
              by: [blockId("job")],
            })
            expect((yield* credentialOf(rb, "cloud")).credential).toEqual(wasReady)
            expect(argsOf("cloud", "select")).toEqual([])
            yield* rb.stop("job")
            asked.push(awaiting(yield* asAgent(rb.act("cloud", action))))
            yield* resolve(asked[1]!, true)
            yield* rb.until("cloud", moved)
          }),
        AGENTS,
      )
      expect(approvals()).toEqual([
        `asked ${action._tag} ${asked[0]}`,
        `denied ${asked[0]}`,
        `asked ${action._tag} ${asked[1]}`,
        `approved ${asked[1]}`,
      ])
      expect(argsOf("cloud", "select")).toHaveLength(selects)
    },
  )
})

const ROLE_AT_ITS_OWN: ProviderInfo = {
  ...CLOUD_INFO,
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn", reach: true },
  ],
}
const TO_ADMIN = { _tag: "SignInTo", level: "role", id: "Admin" } as const
const needingRole = (signInTo: NonNullable<ScriptedProvider["signInTo"]>) => {
  let signed = false
  return cloud({
    info: ROLE_AT_ITS_OWN,
    detect: () => found(roleNotChosen),
    targets: () => Effect.succeed(ROLES),
    select: () =>
      signed
        ? Effect.succeed(who("111"))
        : Effect.fail(
            credentialError("interactionRequired", "Sign in to Admin first.", {
              interaction: { level: "role", id: "Admin" },
            }),
          ),
    signInTo: (level, id) =>
      Stream.concat(
        signInTo(level, id),
        Stream.fromEffectDrain(
          Effect.sync(() => {
            signed = true
          }),
        ),
      ),
  })
}

describe("the actions a block's view lists (credentialActions)", () => {
  const PROBES: {
    readonly [A in CredentialAction["_tag"]]: Extract<CredentialAction, { readonly _tag: A }>
  } = {
    Confirm: { _tag: "Confirm" },
    Decline: { _tag: "Decline" },
    SignIn: {
      _tag: "SignIn",
      method: "keys",
      fields: { accessKey: Redacted.make("AKIAKEYS"), secretKey: Redacted.make("keys-SECRET") },
    },
    Cancel: { _tag: "Cancel" },
    ChooseTarget: { _tag: "ChooseTarget", level: "account", id: "111" },
    ChangeTarget: { _tag: "ChangeTarget", level: "account" },
    Switch: { _tag: "Switch", level: "host" },
    CheckAgain: { _tag: "CheckAgain" },
    SignInTo: { _tag: "SignInTo", role: "Admin" },
    SignOut: { _tag: "SignOut" },
  }

  const LISTED_YET_NOT_ALLOWED: ReadonlySet<string> = new Set(["ChoosingTarget:SignInTo"])

  interface Scenario {
    readonly state: CredentialStateTag | "Waiting"
    readonly detection: "on" | "off"
    readonly block: string
    readonly runbook: string
    readonly scripts: () => Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>
    readonly reach: (rb: EnvSession) => Effect.Effect<unknown, unknown, Caller>
    readonly testClock?: true
  }

  const signedInAt = (state: CredentialStateTag) => (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.until("cloud", "SignedOut")
      yield* rb.act("cloud", PROBES.SignIn)
      yield* rb.until("cloud", state)
    })

  const OFFERING: Partial<ScriptedProvider> = {
    targets: () => Effect.succeed(ROLES),
    select: (targets) => Effect.succeed(who(targets.account ?? "", targets.role)),
  }

  const afterSignIn = (detection: "on" | "off"): ReadonlyArray<Scenario> => {
    const block = (props = "") =>
      `<CloudLogin id="cloud"${detection === "off" ? " detect={false}" : ""}${props} />`
    const state = (
      tag: CredentialStateTag,
      script: () => Partial<ScriptedProvider>,
      more: Partial<Scenario> & { readonly props?: string } = {},
    ): Scenario => ({
      state: tag,
      detection,
      block: "cloud",
      runbook: block(more.props),
      scripts: () => ({ cloud: cloud({ ...OFFERING, ...script() }) }),
      reach: tag === "SignedOut" ? (rb) => rb.until("cloud", "SignedOut") : signedInAt(tag),
      ...(more.testClock === undefined ? {} : { testClock: more.testClock }),
      ...(more.reach === undefined ? {} : { reach: more.reach }),
    })
    const signs = (identity: Identity) => () => ({ signIn: () => Stream.make(signedIn(identity)) })
    const fails = (error: CredentialError) => () => ({ signIn: () => Stream.fail(error) })
    return [
      state("SignedOut", () => ({})),
      state("SigningIn", () => ({ signIn: () => Stream.never })),
      state("ChoosingTarget", signs(roleNotChosen), { props: ' account="111"' }),
      state(
        "RequirementNotMet",
        fails(
          credentialError("requirementNotMet", "No repo scope.", {
            unmet: [{ kind: "scopes", scopes: ["repo"] }],
          }),
        ),
      ),
      state("Ready", signs(who("111"))),
      state(
        "Expired",
        () => ({ signIn: () => Stream.make(signedIn(who("111"))), env: expiring(60) }),
        {
          testClock: true,
          reach: (rb) =>
            Effect.gen(function* () {
              yield* signedInAt("Ready")(rb)
              yield* TestClock.adjust(55 * MINUTE)
              yield* rb.until("cloud", "Expired")
            }),
        },
      ),
      state("Unavailable", fails(credentialError("toolMissing", "Install the cloud CLI."))),
    ]
  }

  const SCENARIOS: ReadonlyArray<Scenario> = [
    ...afterSignIn("on"),
    ...afterSignIn("off"),
    {
      state: "Detecting",
      detection: "on",
      block: "cloud",
      runbook: '<CloudLogin id="cloud" />',
      scripts: () => ({ cloud: cloud({ detect: () => Effect.never }) }),
      reach: (rb) => rb.until("cloud", "Detecting"),
    },
    {
      state: "Found",
      detection: "on",
      block: "cloud",
      runbook: '<CloudLogin id="cloud" />',
      scripts: () => ({ cloud: cloud({ detect: () => found(who("111")) }) }),
      reach: (rb) => rb.until("cloud", "Found"),
    },
    {
      state: "Confirming",
      detection: "on",
      block: "cloud",
      runbook: '<CloudLogin id="cloud" />',
      scripts: () => ({ cloud: cloud({ detect: () => found(who("111")), env: Effect.never }) }),
      reach: (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", PROBES.Confirm)
          yield* rb.until("cloud", "Confirming")
        }),
    },
    {
      state: "SigningInTo",
      detection: "on",
      block: "cloud",
      runbook: '<CloudLogin id="cloud" account="111" role="Admin" />',
      scripts: () => ({ cloud: needingRole(() => Stream.never) }),
      reach: (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "ChoosingTarget")
          yield* rb.act("cloud", TO_ADMIN)
          yield* rb.until("cloud", "SigningInTo")
        }),
    },
    {
      state: "Waiting",
      detection: "on",
      block: "cloud",
      runbook: runbookOf(KEYS, '<CloudLogin id="cloud" sources={[{ block: "keys" }]} />'),
      scripts: () => ({ cloud: cloud({ detect: () => found(who("111"), "keys") }) }),
      reach: (rb) => rb.wait("cloud"),
    },
    {
      state: "Switching",
      detection: "on",
      block: "git",
      runbook: '<GitLogin id="git" detect form />',
      scripts: () => ({
        git: () => ({
          info: {
            ...GIT_INFO,
            levels: [
              {
                name: "host",
                label: "Host",
                chosen: "beforeSignIn",
                typed: { label: "Other instance…", placeholder: "git.example.com" },
              },
            ],
          },
          detect: () =>
            found(
              {
                principal: "octocat",
                kind: "user",
                method: "token",
                targets: { host: { id: "github.com", name: "GitHub" } },
              },
              "env",
            ),
          targets: () => Effect.succeed(HOSTS),
          signIn: () => Stream.never,
          env: Effect.succeed({ values: [], expiresAt: Option.none() }),
        }),
      }),
      reach: (rb) =>
        Effect.gen(function* () {
          yield* rb.until("git", "Found")
          yield* rb.act("git", PROBES.Confirm)
          yield* rb.until("git", "Ready")
          yield* rb.act("git", PROBES.Switch)
          yield* rb.until("git", "Switching")
        }),
    },
  ]

  const probe = (scenario: Scenario, action: CredentialAction["_tag"]) =>
    withCloud(
      scenario.runbook,
      scenario.scripts(),
      (rb) =>
        Effect.gen(function* () {
          yield* scenario.reach(rb)
          const view = yield* credentialOf(rb, scenario.block)
          const result = yield* rb.act(scenario.block, PROBES[action])
          const listed: ReadonlyArray<CredentialAction["_tag"]> = view.credentialActions ?? []
          return { reached: view.credential?._tag ?? "Waiting", listed, result }
        }),
      scenario.testClock === undefined ? {} : { testClock: true },
    )

  it("has a scenario for each state", () => {
    const reached = new Set(SCENARIOS.map((scenario) => scenario.state))
    expect(Rec.keys(TRANSITIONS).filter((tag) => !reached.has(tag))).toEqual([])
  })

  it("lists an action exactly when the engine does not refuse it NotAllowed, in each state, with detection on and off", async () => {
    const problems: Array<string> = []
    const takenIn = new Map<string, Set<string>>()
    for (const scenario of SCENARIOS)
      for (const action of Rec.keys(PROBES)) {
        const where = `${scenario.state} (detection ${scenario.detection}), ${action}`
        const { reached, listed, result } = await probe(scenario, action)
        if (reached === scenario.state && result._tag !== "NotAllowed")
          takenIn.set(action, (takenIn.get(action) ?? new Set()).add(scenario.state))
        if (reached !== scenario.state) problems.push(`${where}: the block is ${reached}`)
        else if (listed.includes(action)) {
          const excepted = LISTED_YET_NOT_ALLOWED.has(`${scenario.state}:${action}`)
          if (result._tag === "NotAllowed" && !excepted)
            problems.push(`${where}: listed, and refused NotAllowed`)
          if (result._tag !== "NotAllowed" && excepted)
            problems.push(
              `${where}: listed, no longer refused NotAllowed: take it off the exceptions`,
            )
        } else if (result._tag !== "NotAllowed")
          problems.push(`${where}: not listed, and answered ${result._tag}`)
        else if (result.state !== (scenario.state === "Waiting" ? "Blocked" : scenario.state))
          problems.push(`${where}: not listed, and refused NotAllowed as ${result.state}`)
      }
    expect(problems).toEqual([])
    const statesTaking = (action: string) => [...(takenIn.get(action) ?? [])].sort()
    expect(statesTaking("ChooseTarget")).toEqual(["ChoosingTarget", "Ready"])
    expect(statesTaking("Switch")).toEqual(["Ready"])
    expect(
      Rec.keys(PROBES).filter((action) => takenIn.get(action)?.has("Unavailable") === true),
    ).toEqual(["CheckAgain"])
  }, 120_000)
})

describe("a credential block in instruction mode", () => {
  const MODE_ON = { instructionMode: true, agentAccess: true } as const

  const outcomeOf = <A, E, R>(act: Effect.Effect<A, E, R>) =>
    Effect.map(Effect.result(act), (result) =>
      Result.isFailure(result) ? result.failure : { answered: result.success },
    )

  const REFUSED = { _tag: "InstructionModeOn", command: "ActOnCredential" }

  const EVERY_ACTION: ReadonlyArray<CredentialAction> = [
    { _tag: "Confirm" },
    { _tag: "Decline" },
    { _tag: "SignIn", method: "sso", fields: {} },
    { _tag: "Cancel" },
    { _tag: "ChooseTarget", level: "account", id: "111" },
    { _tag: "ChangeTarget", level: "account" },
    { _tag: "Switch", level: "account" },
    { _tag: "CheckAgain" },
    { _tag: "SignInTo", role: "billing" },
    { _tag: "SignInTo", level: "account", id: "111" },
    { _tag: "SignOut" },
  ]

  it("refuses every action, from a person and an agent, and opens no provider", async () => {
    await withCloud(
      '<CloudLogin id="cloud" />',
      { cloud: cloud() },
      (rb) =>
        Effect.gen(function* () {
          for (const origin of ["person", "agent"] as const)
            for (const action of EVERY_ACTION)
              expect([
                origin,
                action._tag,
                yield* outcomeOf(
                  Effect.provideService(rb.act("cloud", action), Caller, { origin }),
                ),
              ]).toMatchObject([origin, action._tag, REFUSED])
          expect(callsOf("cloud")).toEqual([])
        }),
      { settings: testSettingsStore(MODE_ON) },
    )
  })

  it("detects no login in a session trusted while the mode is on, and detects it once the mode turns off", async () => {
    await withCloud(
      pinned,
      { cloud: ready },
      (rb) =>
        Effect.gen(function* () {
          yield* Effect.sleep("300 millis")
          expect(callsOf("cloud")).toEqual([])
          expect((yield* credentialOf(rb, "cloud")).credential?._tag).not.toBe("Ready")
          const settings = yield* SettingsStore
          yield* settings.change({ instructionMode: false })
          yield* rb.until("cloud", "Ready")
          expect(callsOf("cloud").slice(0, 3)).toEqual(["open", "describe", "detect"])
        }),
      { settings: testSettingsStore(MODE_ON) },
    )
  })

  it("keeps a block signed in when the mode turns on, and refreshes its login in the warning window", async () => {
    await withCloud(
      runbookOf(pinned, DEPLOY),
      { cloud: cloud({ detect: () => found(who("111")), env: expiring(60, 120) }) },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          const settings = yield* SettingsStore
          yield* settings.change({ instructionMode: true })
          expect(yield* rb.status("cloud")).toEqual(done)
          yield* TestClock.adjust(55 * MINUTE)
          expect(yield* rb.until("cloud", "Ready")).toMatchObject({
            identity: { expiresAt: at(120) },
          })
          expect(yield* rb.status("cloud")).toEqual(done)
        }),
      { testClock: true },
    )
    // Ready, and the refresh at 55.
    expect(envCalls()).toBe(2)
    expect(movesOf("cloud")).toEqual(["Detecting", "Ready", "Ready"])
  })

  it("refuses to cancel a sign-in that started before the mode turned on, and takes the cancel once it is off", async () => {
    let stopped = false
    await withCloud(
      '<CloudLogin id="cloud" detect={false} />',
      {
        cloud: cloud({
          signIn: () =>
            Stream.concat(Stream.make(WAITING), Stream.never).pipe(
              Stream.ensuring(Effect.sync(() => (stopped = true))),
            ),
        }),
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "SignedOut")
          yield* rb.act("cloud", { _tag: "SignIn", method: "sso", fields: {} })
          yield* rb.until("cloud", "SigningIn")
          const settings = yield* SettingsStore
          yield* settings.change({ instructionMode: true })
          expect(yield* outcomeOf(rb.act("cloud", { _tag: "Cancel" }))).toMatchObject(REFUSED)
          expect(stopped).toBe(false)
          expect((yield* credentialOf(rb, "cloud")).credential?._tag).toBe("SigningIn")
          yield* settings.change({ instructionMode: false })
          expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
          expect(stopped).toBe(true)
          yield* rb.until("cloud", "SignedOut")
        }),
    )
  })
})

describe("the redactor's lists a session compiles from the values it holds", () => {
  const OWN = "tok-own-SECRET-0042"
  const LEAKS = '<CloudLogin id="cloud" />'
  const leaking = cloud({
    detect: () => Effect.fail(credentialError("accessDenied", `Refused ${OWN}.`)),
  })

  it("drops every list when a session closes, and an open session compiles its own again and still masks what it holds", async () => {
    const counts: number[] = []
    const shown: string[] = []
    await withCloud(
      LEAKS,
      { cloud: leaking },
      (rb) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          yield* rb.until("cloud", "SignedOut")
          shown.push(JSON.stringify(yield* rb.view("cloud")))
          const other = yield* engine.openSession({ path: RUNBOOK })
          if (other._tag !== "Opened") throw new Error("The second session did not open.")
          counts.push(compiledListCount())
          yield* engine.closeSession({ session: other.session.session })
          counts.push(compiledListCount())
          shown.push(JSON.stringify(yield* rb.view("cloud")))
          counts.push(compiledListCount())
        }),
      { processEnvironment: { CLOUD_TOKEN: OWN } },
    )
    expect(counts.map((count) => count > 0)).toEqual([true, false, true])
    expect(shown.map((view) => [view.includes(OWN), view.includes(`Refused [REDACTED].`)])).toEqual(
      [
        [false, true],
        [false, true],
      ],
    )
  })

  it("leaves none once the session of a signed-in block that holds a sensitive value closes, though closing shows its state once more", async () => {
    const counts: number[] = []
    await withCloud(
      runbookOf(
        '<Form id="config">\n```yaml\n- name: token\n  type: string\n  sensitive: true\n  default: tok-FAKE-1\n```\n</Form>',
        '<CloudLogin id="cloud" account="111" region="{{ .inputs.token }}" inputsId="config" />',
      ),
      { cloud: followingItsRolePin },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.until("cloud", "Ready")
          expect(JSON.stringify(yield* rb.view("cloud"))).not.toContain("tok-FAKE-1")
          counts.push(compiledListCount())
        }),
    )
    counts.push(compiledListCount())
    expect([counts[0]! > 0, counts[1]]).toEqual([true, 0])
  })

  it("drops every list when a session fails while it opens", async () => {
    redactor([OWN])(OWN)
    const before = compiledListCount()
    const failed = await Effect.runPromise(
      Effect.exit(
        Effect.provideService(
          Effect.gen(function* () {
            return yield* (yield* Engine).openSession({ path: RUNBOOK })
          }),
          SessionWork,
          {
            ...SessionWork.defaultValue(),
            decided: () => {
              throw new Error("The session's first status fails.")
            },
          },
        ).pipe(
          Effect.provide(
            Engine.layer({
              registry: TOY_REGISTRY,
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: {},
            }),
          ),
          Effect.provide(testCredentialProviders({ cloud: leaking }, [])),
          Effect.provide(testSettingsStore({})),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(makeTestGitClient()),
          Effect.provide(testSessionStore({})),
          Effect.provide(makeTestFileSystem({ [RUNBOOK]: LEAKS })),
          Effect.provideService(Caller, { origin: "person" }),
        ),
      ),
    )
    expect([before > 0, failed._tag, compiledListCount()]).toEqual([true, "Failure", 0])
  })
})

describe("signing in to a target that needs a sign-in of its own (SignInTo)", () => {
  const PROMPTS = Stream.make(
    { _tag: "OpenUrl" as const, url: "https://sign-in.example.com", code: Option.none() },
    WAITING,
  )

  const asked = (rb: EnvSession) =>
    Effect.gen(function* () {
      expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
        needsSignIn: { id: "Admin", message: "Sign in to Admin first." },
      })
      expect(yield* rb.act("cloud", TO_ADMIN)).toEqual({ _tag: "Accepted" })
    })

  it("shows its prompts, then is Ready at the target", async () => {
    await withCloud(pinned, { cloud: needingRole(() => PROMPTS) }, (rb) =>
      Effect.gen(function* () {
        yield* asked(rb)
        const signingIn = { purpose: { _tag: "Choice", level: "role", target: { id: "Admin" } } }
        const page = { url: "https://sign-in.example.com", waiting: false }
        expect(yield* rb.until("cloud", "SigningInTo")).toMatchObject(signingIn)
        expect(yield* rb.until("cloud", "SigningInTo")).toMatchObject({ ...signingIn, ...page })
        expect(yield* rb.until("cloud", "SigningInTo")).toMatchObject({ ...page, waiting: true })
        yield* rb.until("cloud", "Ready")
      }),
    )
    expect(argsOf("cloud", "signInTo")).toEqual([["role", "Admin"]])
    expect(movesOf("cloud")).toEqual([
      "Detecting",
      "ChoosingTarget",
      "SigningInTo",
      "SigningInTo",
      "SigningInTo",
      "Ready",
    ])
  })

  describe("from a Ready login", () => {
    const signingInFirst = (
      refusal: CredentialError["kind"],
      { lost, finds }: { readonly lost?: CredentialError["kind"]; readonly finds?: Identity } = {},
    ) => {
      let signed = false
      let gone = false
      return cloud({
        info: ROLE_AT_ITS_OWN,
        detect: () => {
          if (!gone) return found(who("111", "ReadOnly"))
          if (finds === undefined) return Effect.succeed(Option.none())
          gone = false
          return found(finds)
        },
        targets: () => Effect.succeed(ROLES),
        select: () => {
          if (!signed) {
            return Effect.fail(
              credentialError("interactionRequired", "Sign in to Admin first.", {
                interaction: { level: "role", id: "Admin" },
              }),
            )
          }
          gone = lost !== undefined
          return Effect.fail(credentialError(refusal, "Not this one."))
        },
        env: Effect.suspend(() =>
          gone && lost !== undefined
            ? Effect.fail(credentialError(lost, "Gone."))
            : Effect.succeed(cloudEnv("tok-SECRET")),
        ),
        signInTo: () =>
          Stream.fromEffectDrain(
            Effect.sync(() => {
              signed = true
            }),
          ),
      })
    }
    const refusedAtAdmin = (rb: EnvSession) =>
      Effect.gen(function* () {
        const wasReady = yield* rb.until("cloud", "Ready")
        yield* rb.act("cloud", { _tag: "ChangeTarget", level: "role" })
        yield* rb.until("cloud", "ChoosingTarget")
        yield* rb.act("cloud", { _tag: "ChooseTarget", level: "role", id: "Admin" })
        yield* asked(rb)
        yield* rb.until("cloud", "SigningInTo")
        return wasReady
      })
    const FROM = '<CloudLogin id="cloud" account="111" />'

    it.each(["notSignedIn", "accessDenied", "network"] as const)(
      "goes back to the choice when it is refused with %s, and Cancel to the login before",
      async (kind) => {
        await withCloud(runbookOf(FROM, DEPLOY), { cloud: signingInFirst(kind) }, (rb) =>
          Effect.gen(function* () {
            const wasReady = yield* refusedAtAdmin(rb)
            const choosing = yield* rb.until("cloud", "ChoosingTarget")
            expect(choosing).toMatchObject({ lastError: { kind, message: "Not this one." } })
            expect(choosing).not.toHaveProperty("needsSignIn")
            expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
            expect(yield* rb.until("cloud", "Ready")).toEqual(wasReady)
            expect(yield* rb.run("deploy")).toEqual(done)
          }),
        )
      },
    )

    it("stays at the choice when the login before cannot be checked", async () => {
      const provider = signingInFirst("notSignedIn", { lost: "network" })
      await withCloud(FROM, { cloud: provider }, (rb) =>
        Effect.gen(function* () {
          yield* refusedAtAdmin(rb)
          expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
            lastError: { kind: "notSignedIn" },
          })
        }),
      )
    })

    it.each([
      ["the login before is gone", "notSignedIn", { lost: "notSignedIn" }],
      [
        "the login before is someone else's",
        "notSignedIn",
        { lost: "notSignedIn", finds: { ...who("111"), principal: "bob@example.com" } },
      ],
      ["the choice times out", "timedOut", {}],
    ] as const)("shows the sign-in methods when %s", async (_case, kind, after) => {
      await withCloud(FROM, { cloud: signingInFirst(kind, after) }, (rb) =>
        Effect.gen(function* () {
          yield* refusedAtAdmin(rb)
          expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({ lastError: { kind } })
        }),
      )
    })
  })

  it("asks for the target again, saying why, when it fails", async () => {
    const refused = () => Stream.fail(credentialError("accessDenied", "The page was closed."))
    await withCloud(pinned, { cloud: needingRole(refused) }, (rb) =>
      Effect.gen(function* () {
        yield* asked(rb)
        yield* rb.until("cloud", "SigningInTo")
        expect(yield* rb.until("cloud", "ChoosingTarget")).toMatchObject({
          needsSignIn: {
            id: "Admin",
            message: "Signing in to it did not finish: The page was closed.",
          },
        })
      }),
    )
  })

  it("is signed out when the person cancels it and no login was Ready before", async () => {
    await withCloud(pinned, { cloud: needingRole(() => Stream.never) }, (rb) =>
      Effect.gen(function* () {
        yield* asked(rb)
        yield* rb.until("cloud", "SigningInTo")
        expect(yield* rb.act("cloud", { _tag: "Cancel" })).toEqual({ _tag: "Accepted" })
        expect(yield* rb.until("cloud", "SignedOut")).toMatchObject({
          lastError: { kind: "cancelled" },
        })
      }),
    )
  })

  it("signs in to a role the block lists that the login doesn't reach, and is Ready again with it reached", async () => {
    let signed = false
    const provider = cloud({
      info: ROLE_AT_ITS_OWN,
      detect: () => found({ ...who("111"), kind: "user" }),
      reach: (_level, ids) =>
        Effect.sync(() => ids.map((id) => ({ id, status: signed ? "reachable" : "needsSignIn" }))),
      signInTo: () =>
        Stream.fromEffectDrain(
          Effect.sync(() => {
            signed = true
          }),
        ),
    })
    const row = (status: string) => ({ reach: [{ role: "audit", id: "Audit", status }] })
    await withCloud(
      '<RoleLogin id="cloud" roles={[{ role: "audit", id: "Audit" }]} />',
      { cloud: provider },
      (rb) =>
        Effect.gen(function* () {
          const readyWith = (status: string) =>
            Effect.gen(function* () {
              for (;;) {
                const state = yield* rb.until("cloud", "Ready")
                if (state._tag === "Ready" && state.reach?.[0]?.status === status) return state
              }
            })
          yield* rb.until("cloud", "Found")
          yield* rb.act("cloud", { _tag: "Confirm" })
          expect(yield* readyWith("needsSignIn")).toMatchObject(row("needsSignIn"))
          expect(yield* rb.act("cloud", { _tag: "SignInTo", role: "audit" })).toEqual({
            _tag: "Accepted",
          })
          expect(yield* rb.until("cloud", "SigningInTo")).toMatchObject({
            purpose: { _tag: "Role", role: "audit" },
          })
          expect(yield* readyWith("reachable")).toMatchObject(row("reachable"))
        }),
      { blocks: { ...TOY_REGISTRY, RoleLogin: roleLogin } },
    )
    expect(argsOf("cloud", "signInTo")).toEqual([["role", "Audit"]])
  })
})

let runsWhole = false
afterAll(() => {
  if (!runsWhole) return
  const allowed = Object.entries(TRANSITIONS).flatMap(([from, next]) =>
    next.map((to) => `${from} to ${to}`),
  )
  expect(allowed.filter((move) => !madeMoves.has(move))).toEqual([])
})

describe("the moves the table allows (TRANSITIONS)", () => {
  it("are each made by a sign-in in this file, so a run of all its tests finds one that can't happen", () => {
    runsWhole = true
  })
})
