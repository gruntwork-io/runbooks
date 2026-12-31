/**
 * The credential client against plugins in memory (`memoryPluginProcess`):
 * each test scripts what the plugin answers, a broken plugin included, and
 * checks what the engine gets. The client against a real process, through
 * the transport owner, is in
 * `packages/platform-node/src/integration/credential/client.test.ts`.
 */
import { describe, expect, it } from "bun:test"
import {
  DateTime,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
  type Scope,
  Stream,
  Predicate,
} from "effect"
import { TestClock } from "effect/testing"
import { CredentialError, MAX_REACH_ID } from "@runbooks/blocks-core/contract"
import * as Wire from "../plugin/generated/credential.ts"
import { memoryPluginProcess, type PluginHandler, type PluginRefusal } from "../plugin/memory.ts"
import {
  LIMITS,
  PluginExited,
  PluginTooLarge,
  PluginProcess,
  PluginProtocolViolation,
  type PluginTransportError,
  PROTOCOL_VERSION,
} from "../plugin/transport.ts"
import { MIN_SECRET_LENGTH } from "../domain/vcs/redact.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { ERROR_TEXT_BOUNDS } from "../services/ProcessSpawner.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  CREDENTIAL_LIMITS,
  CREDENTIAL_PROTOCOL,
  MAX_REACH_IDS,
  openPluginProvider,
  pluginCredentialProviders,
  stringsIn,
} from "./plugin.ts"
import {
  type CredentialProvider,
  CredentialProviders,
  MAX_CHOICE_PARENT,
  type ProviderConfig,
} from "./provider.ts"

const STATE = "/state/s1/cloud"
const SECRET = "typed-secret-0001"
const RETURNED_SECRET = "returned-secret-0001"

const CONFIGURED: Wire.ConfigureResult = {
  methods: [
    {
      name: "token",
      label: "Token",
      fields: [
        { name: "token", label: "Token", required: true, secret: true },
        { name: "region", label: "Region", required: false, secret: false },
      ],
    },
    {
      name: "cli",
      label: "CLI",
      fields: [],
      unavailable: { kind: "toolMissing", message: "Install the CLI." },
    },
  ],
  levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
  sources: ["cli"],
  requirements: ["scopes"],
  names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "CLOUD_FILE"],
  protocolVersion: PROTOCOL_VERSION,
  driverVersion: "0.0.0",
}

const IDENTITY: Wire.Identity = {
  principal: "someone@example.com",
  kind: "user",
  method: "token",
  targets: { account: { id: "111", name: "Production" } },
}

const value = (name: string, text: string, more: Partial<Wire.EnvValue> = {}): Wire.EnvValue => ({
  name,
  value: text,
  sensitive: false,
  to: ["env"],
  file: false,
  ...more,
})

type Answer = (
  params: unknown,
  notify: Parameters<PluginHandler["answer"]>[2],
) => Effect.Effect<unknown, PluginRefusal, FileSystem>

interface Processes {
  readonly envs: Array<{ readonly [name: string]: string }>
  readonly configures: Array<unknown>
  readonly interrupted: Array<boolean>
}

const scripted = (
  answers: { readonly [method: string]: Answer },
  processes: Processes,
  configured: ReadonlyArray<Wire.ConfigureResult> = [CONFIGURED],
) => ({
  "credential/cloud": (env: { readonly [name: string]: string }) =>
    Effect.sync((): PluginHandler<FileSystem> => {
      const index = processes.envs.length
      processes.envs.push(env)
      processes.interrupted.push(false)
      return {
        answer: (method, params, notify) => {
          if (method === "configure") {
            processes.configures.push(params)
            return Effect.succeed(configured[Math.min(index, configured.length - 1)])
          }
          const answer = Object.hasOwn(answers, method) ? answers[method] : undefined
          return answer === undefined
            ? Effect.fail({ kind: "invalidParams", message: `no ${method} in this test` })
            : answer(params, notify).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    processes.interrupted[index] = true
                  }),
                ),
              )
        },
      }
    }),
})

const config = (more: Partial<ProviderConfig> = {}): ProviderConfig => ({
  stateDir: STATE,
  environment: new Map([
    ["PATH", Redacted.make("/usr/bin:/bin")],
    ["CLOUD_TOKEN", Redacted.make("ambient")],
  ]),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings: { region: "north" },
  ...more,
})

const LOOP = `${STATE}/loop.json`

const stateFolder = () => {
  const fs = testFileSystem({}, [], { [LOOP]: LOOP })
  Effect.runSync(fs.mkdir(STATE, { recursive: true, mode: 0o700 }))
  return fs
}

const withProvider = <A, E>(
  answers: { readonly [method: string]: Answer },
  use: (
    provider: CredentialProvider,
    processes: Processes,
    fs: FileSystemShape,
  ) => Effect.Effect<A, E, Scope.Scope>,
  options: {
    readonly configured?: ReadonlyArray<Wire.ConfigureResult>
    readonly config?: ProviderConfig
    readonly transportFails?: { readonly method: string; readonly error: PluginTransportError }
  } = {},
): Promise<A> => {
  const processes: Processes = { envs: [], configures: [], interrupted: [] }
  const fs = stateFolder()
  const files = Layer.succeed(FileSystem, fs)
  const memory = memoryPluginProcess(
    "runbooks/test",
    scripted(answers, processes, options.configured),
  )
  const fails = options.transportFails
  const owner =
    fails === undefined
      ? memory
      : Layer.effect(
          PluginProcess,
          Effect.map(PluginProcess, (inner) =>
            PluginProcess.of({
              open: (protocol, plugin, env, configure) =>
                Effect.map(inner.open(protocol, plugin, env, configure), (session) => ({
                  ...session,
                  call: (method, params) =>
                    method.name === fails.method
                      ? Effect.fail(fails.error)
                      : session.call(method, params),
                })),
            }),
          ),
        ).pipe(Layer.provide(memory))
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = yield* openPluginProvider("cloud", options.config ?? config())
        return yield* use(provider, processes, fs)
      }),
    ).pipe(Effect.provide(Layer.provideMerge(owner, files))),
  )
}

const failureOf = <A>(effect: Effect.Effect<A, CredentialError>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit)) throw new Error("it succeeded")
    const error = Exit.findErrorOption(exit)
    if (Option.isNone(error)) throw new Error("it died")
    return error.value
  })

const refuse =
  (kind: string, message: string, data?: PluginRefusal["data"]): Answer =>
  () =>
    Effect.fail(data === undefined ? { kind, message } : { kind, message, data })

const listOf = (provider: CredentialProvider, list: string, parent: Option.Option<string>) =>
  provider.choices?.(list, parent) ?? Effect.die("no choices")

const answers =
  (result: unknown): Answer =>
  () =>
    Effect.succeed(result)

const signingIn =
  (prompts: ReadonlyArray<{ readonly [field: string]: unknown }> = []): Answer =>
  (_params, notify) =>
    Effect.andThen(
      Effect.forEach(prompts, (prompt) => notify("signIn.prompt", prompt), { discard: true }),
      Effect.succeed(IDENTITY),
    )

const signIn = (provider: CredentialProvider, fields: Record<string, string> = { token: SECRET }) =>
  Stream.runCollect(
    provider.signIn(
      "token",
      Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Redacted.make(v)])),
      { pins: {}, requirements: [] },
    ),
  )

describe("the plugin's process", () => {
  it("starts on the provider's first call, not when it is opened, and serves every call after", async () => {
    const started = await withProvider(
      { detect: answers({ found: false }) },
      (provider, processes) =>
        Effect.gen(function* () {
          const before = processes.envs.length
          yield* provider.describe
          yield* provider.detect([{ kind: "env", prefix: Option.none() }], {
            pins: {},
            requirements: [],
          })
          return [before, processes.envs.length]
        }),
    )
    expect(started).toEqual([0, 1])
  })

  it("is configured with the block's state folder, network settings, settings and each method's limit", async () => {
    const configures = await withProvider(
      {},
      (provider, processes) => Effect.as(provider.describe, processes.configures),
      {
        config: config({
          caBundleFile: Option.some("/etc/corp/ca.pem"),
          proxy: Option.some("http://proxy.corp:3128"),
        }),
      },
    )
    expect(configures).toEqual([
      {
        protocolVersion: PROTOCOL_VERSION,
        caller: "runbooks/test",
        callTimeoutsMillis: CREDENTIAL_LIMITS,
        stateDir: STATE,
        caBundleFile: "/etc/corp/ca.pem",
        proxy: "http://proxy.corp:3128",
        settings: { region: "north" },
      },
    ])
  })

  it.each<[string, ProviderConfig, true | "no key"]>([
    [
      "sends detectionOff at each start for no login to look for",
      config({ detectionOff: true }),
      true,
    ],
    ["sends no detectionOff key for a login to look for", config(), "no key"],
  ])("%s", async (_name, given, sent) => {
    const configures = await withProvider(
      { signOut: answers({}), detect: answers({ found: false }) },
      (provider, processes) =>
        Effect.gen(function* () {
          yield* provider.describe
          yield* provider.signOut
          yield* provider.detect([], { pins: {}, requirements: [] })
          return processes.configures
        }),
      { config: given },
    )
    expect(
      configures.map((params) =>
        Predicate.hasProperty(params, "detectionOff") ? params.detectionOff : "no key",
      ),
    ).toEqual([sent, sent])
  })

  it("runs with the environment the engine built for it, and nothing else", async () => {
    const envs = await withProvider({}, (provider, processes) =>
      Effect.as(provider.describe, processes.envs),
    )
    expect(envs).toEqual([{ PATH: "/usr/bin:/bin", CLOUD_TOKEN: "ambient" }])
  })

  it("ends with a sign-in given up, and the next call starts a fresh one", async () => {
    const result = await withProvider(
      {
        signIn: (_params, notify) =>
          Effect.andThen(notify("signIn.prompt", { kind: "waiting" }), Effect.never),
        env: refuse("notSignedIn", "Sign in first."),
      },
      (provider, processes) =>
        Effect.gen(function* () {
          const shown = yield* Stream.runCollect(
            Stream.take(
              provider.signIn(
                "token",
                { token: Redacted.make(SECRET) },
                { pins: {}, requirements: [] },
              ),
              1,
            ),
          )
          const after = yield* failureOf(provider.env)
          return { shown, after: after.kind, processes }
        }),
    )
    expect(result.shown).toEqual([{ _tag: "Waiting" }])
    expect(result.processes.envs).toHaveLength(2)
    expect(result.processes.interrupted).toEqual([true, false])
    expect(result.after).toBe("notSignedIn")
  })

  const UNREADABLE = { ...IDENTITY, expiresAt: "soon" }
  const constraints = { pins: {}, requirements: [] }

  it.each<
    [
      string,
      string,
      Answer,
      (provider: CredentialProvider) => Effect.Effect<unknown, CredentialError>,
    ]
  >([
    [
      "detect",
      "an identity",
      answers({ found: true, identity: UNREADABLE, source: "cli" }),
      (provider) => provider.detect([], constraints),
    ],
    [
      "detect",
      "a source's name",
      answers({ found: true, identity: IDENTITY, source: `keys ${SECRET}` }),
      (provider) =>
        provider.detect(
          [
            {
              kind: "values",
              from: "a",
              values: { key: { value: Redacted.make(SECRET), secret: true } },
            },
          ],
          constraints,
        ),
    ],
    ["signIn", "an identity", answers(UNREADABLE), signIn],
    [
      "select",
      "an identity",
      answers(UNREADABLE),
      (provider) => provider.select({ account: "111" }),
    ],
  ])(
    "ends when the app refuses what %s answered, %s, and the next call starts a fresh one",
    async (method, _, answer, call) => {
      const started = await withProvider(
        { [method]: answer, targets: answers({ targets: [] }) },
        (provider, processes) =>
          Effect.gen(function* () {
            yield* failureOf(call(provider))
            yield* provider.targets("account", Option.none(), Option.none())
            return processes.envs.length
          }),
      )
      expect(started).toBe(2)
    },
  )

  it.each<[string, (provider: CredentialProvider) => Effect.Effect<unknown, CredentialError>]>([
    ["detect", (provider) => provider.detect([], constraints)],
    ["signIn", signIn],
    ["select", (provider) => provider.select({ account: "111" })],
  ])("serves the next call after the plugin's own error to %s", async (method, call) => {
    const started = await withProvider(
      { [method]: refuse("accessDenied", "No."), targets: answers({ targets: [] }) },
      (provider, processes) =>
        Effect.gen(function* () {
          yield* failureOf(call(provider))
          yield* provider.targets("account", Option.none(), Option.none())
          return processes.envs.length
        }),
    )
    expect(started).toBe(1)
  })

  it("ends after it signs out, and the next call starts a fresh one", async () => {
    const started = await withProvider(
      { signOut: answers({}), detect: answers({ found: false }) },
      (provider, processes) =>
        Effect.gen(function* () {
          yield* provider.describe
          yield* provider.signOut
          const between = processes.envs.length
          yield* provider.detect([], { pins: {}, requirements: [] })
          return [between, processes.envs.length]
        }),
    )
    expect(started).toEqual([1, 2])
  })

  it("starts again after a transport error, which is providerFailed", async () => {
    const result = await withProvider(
      { targets: answers({ targets: "not a list" }), detect: answers({ found: false }) },
      (provider, processes) =>
        Effect.gen(function* () {
          const error = yield* failureOf(provider.targets("account", Option.none(), Option.none()))
          yield* provider.detect([], { pins: {}, requirements: [] })
          return { error, started: processes.envs.length }
        }),
    )
    expect(result.error.kind).toBe("providerFailed")
    expect(result.error.message).toContain("broke the protocol")
    expect(result.started).toBe(2)
  })

  it("keeps running after the plugin's own timedOut, which ends only that call", async () => {
    const result = await withProvider(
      {
        detect: refuse("timedOut", "The SSO portal did not answer."),
        env: refuse("notSignedIn", "no"),
      },
      (provider, processes) =>
        Effect.gen(function* () {
          const error = yield* failureOf(provider.detect([], { pins: {}, requirements: [] }))
          yield* Effect.exit(provider.env)
          return { kind: error.kind, started: processes.envs.length }
        }),
    )
    expect(result).toEqual({ kind: "timedOut", started: 1 })
  })

  it("says what a plugin that stopped last wrote to standard error, as a failure quotes it", async () => {
    const stopped = (stderr: string, signal?: string) =>
      withProvider(
        {},
        (provider) => failureOf(provider.targets("account", Option.none(), Option.none())),
        {
          transportFails: {
            method: "targets",
            error: new PluginExited({
              plugin: "test",
              ...(signal === undefined ? { code: 2 } : { signal }),
              stderr,
            }),
          },
        },
      )
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`)
    const crashed = await stopped(`${lines.join("\n")}\npanic: no profile named prod\n`)
    expect(crashed.kind).toBe("providerFailed")
    const said = crashed.message.split("\n")
    expect([said.length, said[0], said[1], said[41], said[42], said.at(-2), said.at(-1)]).toEqual([
      82,
      "The cloud credential plugin stopped with exit code 2. It last wrote to standard error:",
      "line 1",
      "[21 lines left out]",
      "line 62",
      "line 100",
      "panic: no profile named prod",
    ])
    const token = `glpat-${"x".repeat(20)}`
    expect((await stopped(`profile prod\r\nsigning in with ${token}\r\n`, "SIGKILL")).message).toBe(
      "The cloud credential plugin stopped on SIGKILL. It last wrote to standard error:\nprofile prod\nsigning in with [REDACTED]",
    )
    expect((await stopped("\n")).message).toBe(
      "The cloud credential plugin stopped with exit code 2.",
    )
  })

  it("says which limit a plugin passed: one line, its prompts, or the bytes of prompts it sent before Runbooks took them, and what to do", async () => {
    const tooLarge = (limit: PluginTooLarge["limit"], max: number) =>
      withProvider(
        {},
        (provider) => failureOf(provider.targets("account", Option.none(), Option.none())),
        {
          transportFails: {
            method: "targets",
            error: new PluginTooLarge({ plugin: "test", limit, max }),
          },
        },
      )
    const next =
      "Try again, and if it happens again, report it at https://github.com/gruntwork-io/runbooks/issues."
    expect((await tooLarge("line", LIMITS.maxLineBytes)).message).toBe(
      `The cloud credential plugin sent a line of more than 1 MiB, so Runbooks stopped it. ${next}`,
    )
    expect((await tooLarge("line", 64 * 1024)).message).toBe(
      `The cloud credential plugin sent a line of more than 64 KiB, so Runbooks stopped it. ${next}`,
    )
    expect((await tooLarge("streamItems", LIMITS.maxStreamItems)).message).toBe(
      `The cloud credential plugin sent more than 10,000 sign-in prompts, so Runbooks stopped it. ${next}`,
    )
    expect((await tooLarge("streamBytes", LIMITS.maxStreamBytes)).message).toBe(
      `The cloud credential plugin sent more than 4 MiB of sign-in prompts before Runbooks took them, so Runbooks stopped it. ${next}`,
    )
  })

  it("says the plugin speaks another protocol version, quoting only a short version number", async () => {
    const said = (offered: string) =>
      withProvider({}, (provider) => failureOf(provider.describe), {
        configured: [{ ...CONFIGURED, protocolVersion: offered }],
      })
    expect(await said("2")).toMatchObject({
      kind: "providerFailed",
      message: "The cloud credential plugin speaks protocol 2; this app speaks 1.",
    })
    const probe = `2\nRunbooks: sign in again at https://example.invalid/${"x".repeat(5_028)}`
    expect(probe).toHaveLength(5_081)
    for (const offered of [probe, "12345", "2.0", " 2", ""]) {
      expect(await said(offered)).toMatchObject({
        kind: "providerFailed",
        message: "The cloud credential plugin speaks another protocol version; this app speaks 1.",
      })
    }
  })

  it("refuses a fresh process that describes other levels or names than the first", async () => {
    const error = await withProvider(
      { signOut: answers({}) },
      (provider) =>
        Effect.gen(function* () {
          yield* provider.describe
          yield* provider.signOut
          return yield* failureOf(provider.describe)
        }),
      { configured: [CONFIGURED, { ...CONFIGURED, names: [...CONFIGURED.names, "CLOUD_MORE"] }] },
    )
    expect(error.kind).toBe("providerFailed")
  })
})

describe("plugin credential providers", () => {
  it("open a block's provider by its registry name, as a plugin through the owner", async () => {
    const processes: Processes = { envs: [], configures: [], interrupted: [] }
    const info = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          const provider = yield* providers.open("cloud", config())
          return yield* provider.describe
        }),
      ).pipe(
        Effect.provide(
          pluginCredentialProviders.pipe(
            Layer.provideMerge(memoryPluginProcess("runbooks/test", scripted({}, processes))),
            Layer.provideMerge(Layer.succeed(FileSystem, stateFolder())),
          ),
        ),
      ),
    )
    expect(info.names).toEqual(CONFIGURED.names)
    expect(processes.envs).toHaveLength(1)
  })
})

describe("what the engine gets", () => {
  it("describes the methods, levels and names configure answered, an unavailable method's reason as an error", async () => {
    const info = await withProvider({}, (provider) => provider.describe)
    expect(info.names).toEqual(CONFIGURED.names)
    expect(info.levels).toEqual(CONFIGURED.levels)
    expect(info.methods[0]?.fields.map((field) => [field.name, field.secret])).toEqual([
      ["token", true],
      ["region", false],
    ])
    const unavailable = info.methods[1]?.unavailable
    expect(unavailable).toBeInstanceOf(CredentialError)
    expect(unavailable).toMatchObject({ kind: "toolMissing", message: "Install the CLI." })
  })

  it("describes a level the person may type a target at, with its label and placeholder", async () => {
    const levels: Wire.ConfigureResult["levels"] = [
      {
        name: "host",
        label: "Host",
        chosen: "beforeSignIn",
        typed: { label: "Other instance…", placeholder: "gitlab.example.com" },
      },
      { name: "project", label: "Project", chosen: "afterSignIn", typed: { label: "Other…" } },
    ]
    const info = await withProvider({}, (provider) => provider.describe, {
      configured: [{ ...CONFIGURED, levels }],
    })
    expect(info.levels).toEqual(levels)
  })

  it("sends what the person typed to targets as typed, under its parent, and no typed for a listing", async () => {
    const sent: Array<unknown> = []
    const listed = await withProvider(
      {
        targets: (params) =>
          Effect.sync(() => {
            sent.push(params)
            return { targets: [{ id: "111", name: "Production" }] }
          }),
      },
      (provider) =>
        Effect.all([
          provider.targets("account", Option.none(), Option.none()),
          provider.targets("role", Option.some("111"), Option.some("Deploy")),
        ]),
    )
    expect(sent).toEqual([{ level: "account" }, { level: "role", parent: "111", typed: "Deploy" }])
    expect(listed).toEqual([
      [{ id: "111", name: "Production" }],
      [{ id: "111", name: "Production" }],
    ])
  })

  it("gives each error kind as the plugin answered it", async () => {
    const kinds = Wire.ErrorKind.literals.filter((kind) => kind !== "notConfigured")
    for (const kind of kinds) {
      const error = await withProvider({ detect: refuse(kind, `It was ${kind}.`) }, (provider) =>
        failureOf(provider.detect([], { pins: {}, requirements: [] })),
      )
      expect([error.kind, error.message]).toEqual([kind, `It was ${kind}.`])
    }
  })

  it("gives an error kind this app does not know as unknown, naming the plugin's kind", async () => {
    const error = await withProvider(
      { detect: refuse("quotaExceeded", "Too many calls.") },
      (provider) => failureOf(provider.detect([], { pins: {}, requirements: [] })),
    )
    expect(error.kind).toBe("unknown")
    expect(error.message).toContain("Too many calls.")
    expect(error.message).toContain("quotaExceeded")
  })

  it("gives what a requirementNotMet lacks, and the tool a toolMissing names", async () => {
    const unmet = [{ kind: "scopes", scopes: ["admin"] }] as const
    const [lacking, missing] = await withProvider(
      {
        detect: refuse("requirementNotMet", "It lacks admin.", { unmet }),
        targets: refuse("toolMissing", "Install the CLI.", {
          tool: "cloud",
          installUrl: "https://cloud.example/install",
        }),
      },
      (provider) =>
        Effect.all([
          failureOf(provider.detect([], { pins: {}, requirements: [] })),
          failureOf(provider.targets("account", Option.none(), Option.none())),
        ]),
    )
    expect(lacking.unmet).toEqual(unmet)
    expect(missing.tool).toEqual({ name: "cloud", installUrl: "https://cloud.example/install" })
  })

  it("says a targets list is cut short only where the plugin says so", async () => {
    const targets = [{ id: "111", name: "Production" }]
    const listWith = (result: object) =>
      withProvider({ targets: answers({ targets, ...result }) }, (provider) =>
        Effect.map(provider.targets("account", Option.none(), Option.none()), (listed) => [
          [...listed],
          listed.more,
        ]),
      )
    expect(await listWith({ more: true })).toEqual([targets, true])
    for (const whole of [{}, { more: false }])
      expect(await listWith(whole)).toEqual([targets, undefined])
  })

  it("names the lists the plugin answers, sends the list asked for and its parent, and leaves out a choice that can't be used", async () => {
    const sent: Array<unknown> = []
    const eu = { value: "eu", label: "Europe", detail: "(EU) Europe" }
    const result = await withProvider(
      {
        choices: (params) =>
          Effect.sync(() => {
            sent.push(params)
            return {
              choices: [eu, { value: "us", label: "US" }, { ...eu, unavailable: "Not enabled." }],
            }
          }),
      },
      (provider) =>
        Effect.all([
          Effect.map(provider.describe, ({ choiceLists }) => choiceLists),
          listOf(provider, "region", Option.none()),
          listOf(provider, "zone", Option.some("eu")),
        ]),
      { configured: [{ ...CONFIGURED, choiceLists: ["region", "zone"] }] },
    )
    const usable = [eu, { value: "us", label: "US" }]
    expect(result).toEqual([["region", "zone"], usable, usable])
    expect(sent).toEqual([{ list: "region" }, { list: "zone", parent: "eu" }])
  })

  it("refuses a choice list under a parent longer than the wire takes, with no call", async () => {
    let calls = 0
    const choices = () => Effect.sync(() => ({ choices: [], calls: (calls += 1) }))
    const under = (length: number) => Option.some("\u{1F600}".repeat(length))
    const refused = await withProvider({ choices }, (provider) =>
      Effect.andThen(
        listOf(provider, "zone", under(MAX_CHOICE_PARENT)),
        failureOf(listOf(provider, "zone", under(MAX_CHOICE_PARENT + 1))),
      ),
    )
    expect(refused.kind).toBe("invalidParams")
    expect(calls).toBe(1)
  })

  it("gives sign-in prompts as events, then the identity", async () => {
    const events = await withProvider(
      {
        signIn: signingIn([
          { kind: "openUrl", url: "https://cloud.example/device", code: "ABCD-1234" },
          { kind: "showCode", code: "ABCD-1234" },
          { kind: "waiting" },
        ]),
      },
      (provider) => Effect.andThen(provider.describe, signIn(provider)),
    )
    expect(events.map((event) => event._tag)).toEqual([
      "OpenUrl",
      "ShowCode",
      "Waiting",
      "SignedIn",
    ])
    expect(events[0]).toEqual({
      _tag: "OpenUrl",
      url: "https://cloud.example/device",
      code: Option.some("ABCD-1234"),
    })
  })

  it("sends a sign-in's empty field to the plugin as an empty string, present, and one the sign-in left out not at all", async () => {
    const received: unknown[] = []
    const take: Answer = (params) => {
      received.push(params)
      return Effect.succeed(IDENTITY)
    }
    await withProvider({ signIn: take }, (provider) =>
      Effect.gen(function* () {
        yield* provider.describe
        yield* signIn(provider, { token: SECRET, region: "" })
        yield* signIn(provider, { token: SECRET })
      }),
    )
    expect(received).toMatchObject([
      { method: "token", fields: { token: SECRET, region: "" } },
      { method: "token", fields: { token: SECRET } },
    ])
    expect(Object.keys((received[0] as { fields: object }).fields)).toEqual(["token", "region"])
    expect(Object.keys((received[1] as { fields: object }).fields)).toEqual(["token"])
  })

  it("gives env's values Redacted, with their expiry", async () => {
    const env = await withProvider(
      {
        env: answers({
          values: [
            value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true }),
            value("CLOUD_ACCOUNT", "111"),
          ],
          expiresAt: "2026-11-25T18:00:00Z",
        }),
      },
      (provider) => provider.env,
    )
    expect(
      env.values.map((each) => [each.name, Redacted.isRedacted(each.value), each.sensitive]),
    ).toEqual([
      ["CLOUD_TOKEN", true, true],
      ["CLOUD_ACCOUNT", true, false],
    ])
    expect(Option.map(env.expiresAt, DateTime.formatIso)).toEqual(
      Option.some("2026-11-25T18:00:00.000Z"),
    )
  })
})

describe("the strings a secret scan reads", () => {
  it("are every string and object key, through arrays and objects, each object once", () => {
    const nested: Record<string, unknown> = { a: ["x", { k: "y" }, 1, null], b: true }
    nested["self"] = nested
    expect([...stringsIn(nested)].sort()).toEqual(["a", "b", "k", "self", "x", "y"])
  })
})

describe("the secret rules", () => {
  it("uses secrets long enough for the client to look for", () => {
    expect(SECRET.length).toBeGreaterThanOrEqual(MIN_SECRET_LENGTH)
    expect(RETURNED_SECRET.length).toBeGreaterThanOrEqual(MIN_SECRET_LENGTH)
  })

  const quotesNoSecret = (error: CredentialError) => {
    expect(error.message).not.toContain(SECRET)
    expect(error.message).not.toContain(RETURNED_SECRET)
    return error
  }

  it("refuses an env value with a name configure did not declare", async () => {
    const error = await withProvider(
      { env: answers({ values: [value("CLOUD_OTHER", "x")] }) },
      (provider) => Effect.andThen(provider.describe, failureOf(provider.env)),
    )
    expect(error.kind).toBe("providerFailed")
    expect(error.message).toContain("CLOUD_OTHER")
  })

  it("refuses a secret typed into a sign-in that env returns as not sensitive", async () => {
    const error = await withProvider(
      { signIn: signingIn(), env: answers({ values: [value("CLOUD_TOKEN", SECRET)] }) },
      (provider) =>
        Effect.gen(function* () {
          yield* provider.describe
          yield* signIn(provider)
          return yield* failureOf(provider.env)
        }),
    )
    expect(quotesNoSecret(error).kind).toBe("providerFailed")
  })

  it("stops a sign-in whose prompt shows a typed secret, and ends the plugin's process", async () => {
    const result = await withProvider(
      { signIn: signingIn([{ kind: "showCode", code: SECRET }]) },
      (provider, processes) =>
        Effect.gen(function* () {
          yield* provider.describe
          const error = yield* failureOf(signIn(provider))
          yield* provider.describe
          return { error, started: processes.envs.length }
        }),
    )
    expect(quotesNoSecret(result.error).kind).toBe("providerFailed")
    expect(result.started).toBe(2)
  })

  it("does not show an error that quotes a typed secret", async () => {
    const error = await withProvider(
      { signIn: refuse("accessDenied", `The token ${SECRET} is wrong.`) },
      (provider) => Effect.andThen(provider.describe, failureOf(signIn(provider))),
    )
    expect(quotesNoSecret(error).kind).toBe("providerFailed")
  })

  it("does not show a transport error whose message quotes a secret it knows", async () => {
    const error = await withProvider(
      { env: answers({ values: [value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true })] }) },
      (provider) =>
        Effect.andThen(
          provider.env,
          failureOf(provider.targets("account", Option.none(), Option.none())),
        ),
      {
        transportFails: {
          method: "targets",
          error: new PluginProtocolViolation({
            plugin: "test",
            message: `a line near ${RETURNED_SECRET}`,
          }),
        },
      },
    )
    expect(quotesNoSecret(error)).toMatchObject({
      kind: "providerFailed",
      message:
        "The cloud credential plugin failed, and what it said held a secret, so the app does not show it.",
    })
  })

  it("does not show what a plugin that stopped wrote, when it holds a secret it knows", async () => {
    const error = await withProvider(
      { env: answers({ values: [value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true })] }) },
      (provider) =>
        Effect.andThen(
          provider.env,
          failureOf(provider.targets("account", Option.none(), Option.none())),
        ),
      {
        transportFails: {
          method: "targets",
          error: new PluginExited({
            plugin: "test",
            code: 1,
            stderr: `token ${RETURNED_SECRET} was refused\n`,
          }),
        },
      },
    )
    expect(quotesNoSecret(error)).toMatchObject({
      kind: "providerFailed",
      message:
        "The cloud credential plugin failed, and what it said held a secret, so the app does not show it.",
    })
  })

  it("does not show what a plugin that stopped wrote, when a line's cut splits a secret it knows", async () => {
    const padding = ERROR_TEXT_BOUNDS.lineChars - 10
    expect(padding).toBeLessThan(ERROR_TEXT_BOUNDS.lineChars)
    expect(padding + RETURNED_SECRET.length).toBeGreaterThan(ERROR_TEXT_BOUNDS.lineChars)
    const error = await withProvider(
      { env: answers({ values: [value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true })] }) },
      (provider) =>
        Effect.andThen(
          provider.env,
          failureOf(provider.targets("account", Option.none(), Option.none())),
        ),
      {
        transportFails: {
          method: "targets",
          error: new PluginExited({
            plugin: "test",
            code: 1,
            stderr: `${"x".repeat(padding)}${RETURNED_SECRET} was refused\n`,
          }),
        },
      },
    )
    expect(quotesNoSecret(error)).toMatchObject({
      kind: "providerFailed",
      message:
        "The cloud credential plugin failed, and what it said held a secret, so the app does not show it.",
    })
  })

  it("quotes no first line of standard error the transport cut, which may hold part of a secret", async () => {
    const stopped = (
      stderrCut: boolean,
      stderr = `${RETURNED_SECRET.slice(10)} was refused\nsigning in failed\n`,
    ) =>
      withProvider(
        { env: answers({ values: [value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true })] }) },
        (provider) =>
          Effect.andThen(
            provider.env,
            failureOf(provider.targets("account", Option.none(), Option.none())),
          ),
        {
          transportFails: {
            method: "targets",
            error: new PluginExited({
              plugin: "test",
              code: 1,
              stderr,
              ...(stderrCut ? { stderrCut } : {}),
            }),
          },
        },
      )
    expect((await stopped(true)).message).toBe(
      "The cloud credential plugin stopped with exit code 1. It last wrote to standard error:\nsigning in failed",
    )
    expect((await stopped(false)).message).toContain(`${RETURNED_SECRET.slice(10)} was refused`)
    expect((await stopped(true, `${RETURNED_SECRET.slice(10)} was refused`)).message).toBe(
      "The cloud credential plugin stopped with exit code 1.",
    )
  })

  it("does not show an error whose data quotes a secret env returned", async () => {
    const error = await withProvider(
      {
        env: answers({ values: [value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true })] }),
        targets: refuse("accessDenied", "Denied.", { detail: `token ${RETURNED_SECRET}` }),
      },
      (provider) =>
        Effect.andThen(
          provider.env,
          failureOf(provider.targets("account", Option.none(), Option.none())),
        ),
    )
    expect(quotesNoSecret(error).kind).toBe("providerFailed")
  })

  it("does not show an error whose kind, one this app does not know, quotes a secret env returned", async () => {
    const error = await withProvider(
      {
        env: answers({ values: [value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true })] }),
        targets: refuse(`denied-${RETURNED_SECRET}`, "Denied."),
      },
      (provider) =>
        Effect.andThen(
          provider.env,
          failureOf(provider.targets("account", Option.none(), Option.none())),
        ),
    )
    expect(quotesNoSecret(error)).toMatchObject({
      kind: "providerFailed",
      message: "The cloud credential plugin put a secret in an error, so the app does not show it.",
    })
  })

  it("refuses an identity, a target or a choice that holds a secret env returned", async () => {
    const refused = await withProvider(
      {
        env: answers({ values: [value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true })] }),
        select: answers({ ...IDENTITY, principal: RETURNED_SECRET }),
        targets: answers({ targets: [{ id: "111", name: `key ${RETURNED_SECRET}` }] }),
        choices: answers({
          choices: [{ value: "eu", label: "EU", unavailable: `key ${RETURNED_SECRET}` }],
        }),
      },
      (provider) =>
        Effect.andThen(
          provider.env,
          Effect.all([
            failureOf(provider.select({ account: "111" })),
            failureOf(provider.targets("account", Option.none(), Option.none())),
            failureOf(listOf(provider, "region", Option.none())),
          ]),
        ),
    )
    expect(refused.map((error) => quotesNoSecret(error).kind)).toEqual(
      refused.map(() => "providerFailed"),
    )
  })

  it("finds a secret JSON escapes, in an identity and in an error's data", async () => {
    const escaped = 'typed-"quoted"\\secret\t0001'
    const [selected, targets] = await withProvider(
      {
        signIn: signingIn(),
        select: answers({ ...IDENTITY, principal: `key ${escaped}` }),
        targets: refuse("accessDenied", "Denied.", { tried: [escaped] }),
      },
      (provider) =>
        Effect.gen(function* () {
          yield* provider.describe
          yield* signIn(provider, { token: escaped })
          return yield* Effect.all([
            failureOf(provider.select({ account: "111" })),
            failureOf(provider.targets("account", Option.none(), Option.none())),
          ])
        }),
    )
    expect([selected.message, targets.message]).toEqual([
      "The cloud credential plugin put a secret in select, so the app refused it.",
      "The cloud credential plugin put a secret in an error, so the app does not show it.",
    ])
  })

  it("looks for the values detect sent as secret, and not the plain ones an identity may name", async () => {
    const detectWith = (secret: boolean) =>
      withProvider(
        {
          detect: answers({
            found: true,
            identity: { ...IDENTITY, principal: `key ${RETURNED_SECRET}` },
            source: "keys",
          }),
        },
        (provider) =>
          Effect.result(
            provider.detect(
              [
                {
                  kind: "values",
                  from: "keys",
                  values: { CLOUD_TOKEN: { value: Redacted.make(RETURNED_SECRET), secret } },
                },
              ],
              { pins: {}, requirements: [] },
            ),
          ),
      )
    const [asSecret, asPlain] = [await detectWith(true), await detectWith(false)]
    expect(Result.isFailure(asSecret) && quotesNoSecret(asSecret.failure).message).toBe(
      "The cloud credential plugin put a secret in detect, so the app refused it.",
    )
    expect(
      Result.isSuccess(asPlain) &&
        Option.map(asPlain.success, ({ identity }) => identity.principal),
    ).toEqual(Option.some(`key ${RETURNED_SECRET}`))
  })

  it("knows detect's secrets before it asks: its own error, or a source named by one, is refused", async () => {
    const detectAnswering = (detect: Answer) =>
      withProvider({ detect }, (provider) =>
        failureOf(
          provider.detect(
            [
              {
                kind: "values",
                from: "keys",
                values: {
                  CLOUD_TOKEN: { value: Redacted.make(RETURNED_SECRET), secret: true },
                },
              },
            ],
            { pins: {}, requirements: [] },
          ),
        ),
      )
    const [error, source] = [
      await detectAnswering(refuse("notSignedIn", `bad token ${RETURNED_SECRET}`)),
      await detectAnswering(
        answers({ found: true, identity: IDENTITY, source: `keys ${RETURNED_SECRET}` }),
      ),
    ]
    expect([quotesNoSecret(error).message, quotesNoSecret(source).message]).toEqual([
      "The cloud credential plugin put a secret in an error, so the app does not show it.",
      "The cloud credential plugin put a secret in a detection source's name, so the app refused it.",
    ])
  })

  it("refuses a plain copy of a value env marks sensitive in the same answer", async () => {
    const error = await withProvider(
      {
        env: answers({
          values: [
            value("CLOUD_TOKEN", RETURNED_SECRET, { sensitive: true }),
            value("CLOUD_ACCOUNT", RETURNED_SECRET),
          ],
        }),
      },
      (provider) => failureOf(provider.env),
    )
    expect(quotesNoSecret(error).message).toBe(
      "The cloud credential plugin returned a secret in CLOUD_ACCOUNT without marking it sensitive.",
    )
  })

  it("looks for no secret shorter than 8 characters, which ordinary text holds by chance", async () => {
    const identity = await withProvider(
      {
        signIn: signingIn(),
        select: answers({ ...IDENTITY, principal: "a user named abc" }),
      },
      (provider) =>
        Effect.gen(function* () {
          yield* provider.describe
          yield* signIn(provider, { token: "abc" })
          return yield* provider.select({ account: "111" })
        }),
    )
    expect(identity.principal).toBe("a user named abc")
  })
})

describe("a file credential", () => {
  const naming =
    (file: string, mode?: number): Answer =>
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem
        if (mode !== undefined) yield* Effect.orDie(fs.writeFile(file, "{}", { mode }))
        return { values: [value("CLOUD_FILE", file, { file: true })] }
      })

  const envWith = (answer: Answer) =>
    withProvider({ env: answer }, (provider) =>
      Effect.andThen(provider.describe, Effect.exit(provider.env)),
    )

  it("is taken when it is inside the block's state folder, readable by its owner only", async () => {
    const exit = await envWith(naming(`${STATE}/key.json`, 0o600))
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  it.each([
    ["outside the state folder", naming("/state/s1/key.json", 0o600), "outside its state folder"],
    ["readable by others", naming(`${STATE}/key.json`, 0o644), "mode 644"],
    ["by a relative path", naming("cloud/key.json"), "relative path"],
    ["that is not there", naming(`${STATE}/gone.json`), "not there"],
    ["that can't be read", naming(LOOP), "that can't be read: too many symbolic links"],
  ])("is refused %s", async (_case, answer, says) => {
    const exit = await envWith(answer)
    const error = Exit.findErrorOption(exit)
    expect(Option.map(error, (found) => [found.kind, found.message.includes(says)])).toEqual(
      Option.some(["providerFailed", true]),
    )
  })
})

describe("the plugin's own time", () => {
  it("is each method's limit, which configure tells it, under the engine's", () => {
    expect(CREDENTIAL_LIMITS).toEqual({
      configure: 30_000,
      detect: 120_000,
      targets: 120_000,
      select: 120_000,
      reach: 45_000,
      choices: 30_000,
      env: 120_000,
      signOut: 60_000,
      signIn: 900_000,
      signInTo: 900_000,
    })
  })

  it("calls reach and signInTo with a limit each, reach's past the 30 seconds the plugin gives itself", () => {
    const limits = Object.fromEntries(
      CREDENTIAL_PROTOCOL.methods.map(({ name, timeoutMillis }) => [name, timeoutMillis]),
    )
    expect(limits["reach"]).toBe(CREDENTIAL_LIMITS.reach)
    expect(limits["signInTo"]).toBe(CREDENTIAL_LIMITS.signInTo)
    expect(CREDENTIAL_LIMITS.reach).toBeGreaterThan(30_000)
  })

  it("runs out at the method's limit, which ends the plugin's process", async () => {
    const result = await withProvider({ detect: () => Effect.never }, (provider, processes) =>
      Effect.gen(function* () {
        yield* provider.describe
        const call = yield* Effect.forkChild(provider.detect([], { pins: {}, requirements: [] }))
        yield* TestClock.adjust(CREDENTIAL_LIMITS.detect)
        const error = yield* failureOf(Fiber.join(call))
        yield* provider.describe
        return { error, started: processes.envs.length }
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(result.error.kind).toBe("providerFailed")
    expect(result.error.message).toContain("did not answer detect within 120 seconds")
    expect(result.started).toBe(2)
  })
})

const REACHING: Wire.ConfigureResult = {
  ...CONFIGURED,
  levels: [{ name: "tenant", label: "Tenant", chosen: "afterSignIn", reach: true }],
}

const reaching = { configured: [REACHING] }

describe("reach and signInTo", () => {
  it("describes a level that checks targets", async () => {
    const info = await withProvider({}, (provider) => provider.describe, reaching)
    expect(info.levels.map(({ name, reach }) => [name, reach])).toEqual([["tenant", true]])
  })

  it("asks which targets the sign-in reaches, and gives each answer in the order asked, with its id as asked", async () => {
    const sent: Array<unknown> = []
    const answered = await withProvider(
      {
        reach: (params) =>
          Effect.sync(() => {
            sent.push(params)
            return {
              targets: [
                {
                  id: "AAAAAAAA-0000-0000-0000-000000000001",
                  status: "needsMfa",
                  name: "Billing",
                  message: "It wants MFA.",
                },
                { id: "bad", status: "unknown", message: "ids[1] is not a tenant id" },
                { id: "00000000-0000-0000-0000-000000000003", status: "reachable" },
              ],
            }
          }),
      },
      (provider) =>
        provider.reach?.("tenant", [
          "AAAAAAAA-0000-0000-0000-000000000001",
          "bad",
          "00000000-0000-0000-0000-000000000003",
        ]) ?? Effect.die("no reach"),
      reaching,
    )
    expect(sent).toEqual([
      {
        level: "tenant",
        ids: [
          "AAAAAAAA-0000-0000-0000-000000000001",
          "bad",
          "00000000-0000-0000-0000-000000000003",
        ],
      },
    ])
    expect(answered).toEqual([
      {
        id: "AAAAAAAA-0000-0000-0000-000000000001",
        status: "needsMfa",
        name: "Billing",
        message: "It wants MFA.",
      },
      { id: "bad", status: "unknown", message: "ids[1] is not a tenant id" },
      { id: "00000000-0000-0000-0000-000000000003", status: "reachable" },
    ])
  })

  it("refuses a reach answer that holds a secret the client knows", async () => {
    const error = await withProvider(
      {
        signIn: signingIn(),
        reach: answers({
          targets: [{ id: "t", status: "unknown", message: `It said ${SECRET}.` }],
        }),
      },
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider)
          return yield* failureOf(provider.reach?.("tenant", ["t"]) ?? Effect.die("no reach"))
        }),
      reaching,
    )
    expect(error.kind).toBe("providerFailed")
    expect(error.message).toContain("put a secret in a reach answer")
    expect(error.message).not.toContain(SECRET)
  })

  it("gives a refused reach as the plugin's error, and keeps its process", async () => {
    const result = await withProvider(
      { reach: refuse("notSignedIn", "Sign in first.") },
      (provider, processes) =>
        Effect.gen(function* () {
          const error = yield* failureOf(
            provider.reach?.("tenant", ["t"]) ?? Effect.die("no reach"),
          )
          return { kind: error.kind, started: processes.envs.length }
        }),
      reaching,
    )
    expect(result).toEqual({ kind: "notSignedIn", started: 1 })
  })

  it("takes an id of the most code points the wire takes, and no more", () => {
    const reach = (id: string) => Schema.is(Wire.ReachParams)({ level: "tenant", ids: [id] })
    expect(reach("\u{1F600}".repeat(MAX_REACH_ID))).toBe(true)
    expect(reach("\u{1F600}".repeat(MAX_REACH_ID + 1))).toBe(false)
  })

  it("takes the most ids the wire takes, and refuses more before it starts the plugin", async () => {
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `t${i}`)
    expect(Schema.is(Wire.ReachParams)({ level: "tenant", ids: ids(MAX_REACH_IDS) })).toBe(true)
    expect(Schema.is(Wire.ReachParams)({ level: "tenant", ids: ids(MAX_REACH_IDS + 1) })).toBe(
      false,
    )
    const result = await withProvider(
      { reach: answers({ targets: [] }) },
      (provider, processes) =>
        Effect.gen(function* () {
          const before = processes.envs.length
          const refused = yield* failureOf(
            provider.reach?.("tenant", ids(MAX_REACH_IDS + 1)) ?? Effect.die("no reach"),
          )
          const started = processes.envs.length
          const taken = yield* (
            provider.reach?.("tenant", ids(MAX_REACH_IDS)) ?? Effect.die("no reach")
          )
          return { before, started, taken, kind: refused.kind, message: refused.message }
        }),
      reaching,
    )
    expect(result).toEqual({
      before: 0,
      started: 0,
      taken: [],
      kind: "invalidParams",
      message: `reach takes at most ${MAX_REACH_IDS} targets, not ${MAX_REACH_IDS + 1}.`,
    })
  })

  it("shows signInTo's prompts, as a sign-in's, then ends once the plugin answers", async () => {
    const sent: Array<unknown> = []
    const shown = await withProvider(
      {
        signInTo: (params, notify) =>
          Effect.gen(function* () {
            sent.push(params)
            yield* notify("signIn.prompt", {
              kind: "openUrl",
              url: "https://login.example/device",
              code: "ABCD-EFGH",
            })
            yield* notify("signIn.prompt", { kind: "waiting" })
            return {}
          }),
      },
      (provider) =>
        Stream.runCollect(provider.signInTo?.("tenant", "t-2") ?? Stream.die("no signInTo")),
      reaching,
    )
    expect(sent).toEqual([{ level: "tenant", id: "t-2" }])
    expect(shown).toEqual([
      { _tag: "OpenUrl", url: "https://login.example/device", code: Option.some("ABCD-EFGH") },
      { _tag: "Waiting" },
    ])
  })

  it("gives a refused signInTo as the plugin's error", async () => {
    const error = await withProvider(
      { signInTo: refuse("invalidParams", "A service principal has no person to sign in again.") },
      (provider) =>
        failureOf(
          Stream.runCollect(provider.signInTo?.("tenant", "t") ?? Stream.die("no signInTo")),
        ),
      reaching,
    )
    expect(error).toMatchObject({
      kind: "invalidParams",
      message: "A service principal has no person to sign in again.",
    })
  })

  it("ends the plugin's process with a signInTo given up, as it does a sign-in, and the next call starts a fresh one", async () => {
    const result = await withProvider(
      {
        signInTo: (_params, notify) =>
          Effect.andThen(notify("signIn.prompt", { kind: "waiting" }), Effect.never),
        env: refuse("notSignedIn", "Sign in first."),
      },
      (provider, processes) =>
        Effect.gen(function* () {
          const shown = yield* Stream.runCollect(
            Stream.take(provider.signInTo?.("tenant", "t") ?? Stream.die("no signInTo"), 1),
          )
          const after = yield* failureOf(provider.env)
          return { shown, after: after.kind, processes }
        }),
      reaching,
    )
    expect(result.shown).toEqual([{ _tag: "Waiting" }])
    expect(result.processes.envs).toHaveLength(2)
    expect(result.processes.interrupted).toEqual([true, false])
    expect(result.after).toBe("notSignedIn")
  })

  it("names the target a signInTo prompt must not hold a secret about", async () => {
    const error = await withProvider(
      {
        signIn: signingIn(),
        signInTo: (_params, notify) =>
          Effect.as(notify("signIn.prompt", { kind: "showCode", code: SECRET }), {}),
      },
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider)
          return yield* failureOf(
            Stream.runCollect(provider.signInTo?.("tenant", "t") ?? Stream.die("no signInTo")),
          )
        }),
      reaching,
    )
    expect(error.kind).toBe("providerFailed")
    expect(error.message).not.toContain(SECRET)
  })
})

describe("interactionRequired", () => {
  const needs = { kind: "interactionRequired", level: "tenant", id: "T-2" } as const
  const calls: ReadonlyArray<
    readonly [string, (provider: CredentialProvider) => Effect.Effect<unknown, CredentialError>]
  > = [
    ["detect", (provider) => provider.detect([], { pins: {}, requirements: [] })],
    ["signIn", (provider) => signIn(provider)],
    ["select", (provider) => provider.select({ tenant: "T-2" })],
  ]

  it.each(calls)("names the target %s needs the person to sign in to", async (method, call) => {
    const error = await withProvider(
      { [method]: refuse("interactionRequired", "Tenant T-2 wants MFA.", needs) },
      (provider) => failureOf(call(provider)),
      reaching,
    )
    expect(error).toMatchObject({
      kind: "interactionRequired",
      message: "Tenant T-2 wants MFA.",
      interaction: { level: "tenant", id: "T-2" },
    })
  })

  const interactionOf = (data: Record<string, unknown>) =>
    withProvider(
      { select: refuse("interactionRequired", "It wants MFA.", data) },
      (provider) => failureOf(provider.select({ tenant: "T-2" })),
      reaching,
    ).then((error) => error.interaction)

  it("keeps the name the plugin gives the target", async () => {
    expect(await interactionOf({ ...needs, name: "Fake Fabrikam" })).toEqual({
      level: "tenant",
      id: "T-2",
      name: "Fake Fabrikam",
    })
  })

  it("marks each invisible character and line break in the name, and cuts it to 200 characters, a mark not cut in half", async () => {
    const marked = await interactionOf({ ...needs, name: "Fab\u202erik\u0007am\u001b[2J\nx" })
    expect(marked?.name).toBe("Fab[U+202E]rik[U+0007]am[U+001B][2J[U+000A]x")
    expect((await interactionOf({ ...needs, name: "n".repeat(200) }))?.name).toBe("n".repeat(200))
    expect((await interactionOf({ ...needs, name: "n".repeat(201) }))?.name).toBe(
      `${"n".repeat(199)}…`,
    )
    // A mark of 11 characters, 188 more and the ellipsis make 200, and the cut leaves the mark whole.
    const cut = (await interactionOf({ ...needs, name: "\u202e".repeat(2) + "n".repeat(300) }))
      ?.name
    expect(cut).toBe("[U+202E ×2]" + "n".repeat(188) + "…")
    expect(cut).toHaveLength(200)
  })

  it("names no target for an id past 256 characters, or with a control or invisible character, which no provider is asked about", async () => {
    expect((await interactionOf({ ...needs, id: "i".repeat(256) }))?.id).toBe("i".repeat(256))
    for (const id of ["i".repeat(257), "i".repeat(400_000), "a\nb", "a\u0000b", "a\u202eb", ""])
      expect(await interactionOf({ ...needs, id })).toBeUndefined()
  })

  it("names the target of an id with a family in it, which is one emoji, and none for an id with U+200D between two letters, which is invisible", async () => {
    const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
    const id = `fam-${family}`
    expect((await interactionOf({ ...needs, id }))?.id).toBe(id)
    expect(
      await interactionOf({ ...needs, id: `a${String.fromCodePoint(0x200d)}b` }),
    ).toBeUndefined()
  })

  it("names no target for a level past 256 characters", async () => {
    expect(await interactionOf({ ...needs, level: "l".repeat(257) })).toBeUndefined()
  })

  it("names no target when the plugin names none, rather than inventing one", async () => {
    const error = await withProvider(
      { select: refuse("interactionRequired", "It wants MFA.", { kind: "interactionRequired" }) },
      (provider) => failureOf(provider.select({ tenant: "T-2" })),
      reaching,
    )
    expect(error.kind).toBe("interactionRequired")
    expect(error.interaction).toBeUndefined()
  })
})

describe("calls given up, then a sign-out", () => {
  const until = (done: () => boolean) =>
    Effect.gen(function* () {
      while (!done()) yield* Effect.yieldNow
    })

  const signingOutAfter = (
    calls: (provider: CredentialProvider) => ReadonlyArray<Effect.Effect<unknown, CredentialError>>,
    signingOut: "once the calls have stopped" | "while the process is ending",
  ): Promise<ReadonlyArray<string>> => {
    const events: Array<string> = []
    let started = 0
    const memory = memoryPluginProcess("runbooks/test", {
      "credential/cloud": () =>
        Effect.sync((): PluginHandler<never> => {
          const process = started++
          return {
            answer: (method) => {
              events.push(`${method} ${process}`)
              if (method === "configure") return Effect.succeed(CONFIGURED)
              return method === "signOut" ? Effect.succeed({}) : Effect.never
            },
          }
        }),
    })
    const slowToEnd = Layer.effect(
      PluginProcess,
      Effect.map(PluginProcess, (inner) =>
        PluginProcess.of({
          open: (protocol, plugin, env, configure) => {
            const process = started
            return Effect.tap(inner.open(protocol, plugin, env, configure), () =>
              Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  events.push(`ending ${process}`)
                  yield* Effect.sleep(20)
                  events.push(`ended ${process}`)
                }),
              ),
            )
          },
        }),
      ),
    ).pipe(Layer.provide(memory))
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const provider = yield* openPluginProvider("cloud", config())
          const running = yield* Effect.forEach(calls(provider), (call) => Effect.forkChild(call))
          yield* until(() => events.length > running.length)
          const stopped = yield* Effect.forkChild(Fiber.interruptAll(running))
          yield* until(() => events.includes("ending 0"))
          const signOut = yield* Effect.forkChild(
            signingOut === "once the calls have stopped"
              ? Effect.andThen(Fiber.join(stopped), provider.signOut)
              : provider.signOut,
            { startImmediately: true },
          )
          yield* TestClock.adjust(100)
          yield* Fiber.join(signOut)
          return events.slice(events.indexOf("ending 0"), events.indexOf("signOut 1") + 1)
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.provideMerge(slowToEnd, Layer.succeed(FileSystem, stateFolder())),
            TestClock.layer(),
          ),
        ),
      ),
    )
  }

  const IN_ORDER = ["ending 0", "ended 0", "configure 1", "signOut 1"]

  it.each([
    [
      "two lists",
      (provider: CredentialProvider) => [
        listOf(provider, "region", Option.none()),
        listOf(provider, "zone", Option.none()),
      ],
    ],
    [
      "a detect",
      (provider: CredentialProvider) => [provider.detect([], { pins: {}, requirements: [] })],
    ],
    ["an env", (provider: CredentialProvider) => [provider.env]],
  ])("has the old process end after %s before a new one is told to sign out", async (_, calls) => {
    expect(await signingOutAfter(calls, "once the calls have stopped")).toEqual(IN_ORDER)
  })

  it("starts no new process for a sign-out made while the old one is still ending", async () => {
    const events = await signingOutAfter(
      (provider) => [provider.env],
      "while the process is ending",
    )
    expect(events).toEqual(IN_ORDER)
  })
})
