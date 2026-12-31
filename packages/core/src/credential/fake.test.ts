import { EnvPrefix } from "@runbooks/blocks-core/given"
import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
  type Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import type { CredentialError } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { FileWriteError } from "../errors/index.ts"
import type { PluginRefusal } from "../plugin/memory.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import {
  credentialProviderContract,
  FAKE_SCENARIOS,
} from "../test-utils/credentialProviderContract.ts"
import { type EnvSession, type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { onQuickClock } from "../test-utils/quickClock.ts"
import { makeTestFileSystem, testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import {
  FAKE_SCRIPT,
  type FakeFault,
  type FakeLogin,
  type FakeScript,
  fakeCredentialPlugin,
  fakeCredentialProviders,
} from "./fake.ts"
import { EXPIRY_WARNING_MILLIS } from "./lifecycle.ts"
import { ANSWER_BEFORE_LIMIT_MILLIS, CREDENTIAL_LIMITS } from "./plugin.ts"
import { OWNER_ONLY_FILE_MODE } from "./stateDir.ts"
import {
  type Constraints,
  type CredentialProvider,
  CredentialProviders,
  type ProviderConfig,
} from "./provider.ts"

const STATE = "/state/s1/fake"
const TOKEN = "fake-token-0001-secret"
const DONE: BlockStatus = { _tag: "Done", outcome: "success" }
const NONE: Constraints = { pins: {}, requirements: [] }

const config = (
  environment: Record<string, string> = {},
  settings: Record<string, string> = {},
): ProviderConfig => ({
  stateDir: STATE,
  environment: new Map(Object.entries(environment).map(([k, v]) => [k, Redacted.make(v)])),
  caBundleFile: Option.none(),
  proxy: Option.none(),
  settings,
})

const withFake = <A, E>(
  use: (
    provider: CredentialProvider,
    fs: FileSystemShape,
    freshProcess: Effect.Effect<CredentialProvider, CredentialError, Scope.Scope>,
  ) => Effect.Effect<A, E, Scope.Scope>,
  options: {
    readonly script?: FakeScript
    readonly environment?: Record<string, string>
    readonly files?: Record<string, string>
    readonly settings?: Record<string, string>
  } = {},
): Promise<A> => {
  const fs = testFileSystem({ ...options.files }, [])
  Effect.runSync(fs.mkdir(STATE, { recursive: true, mode: 0o700 }))
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const providers = yield* CredentialProviders
        const open = Effect.tap(
          providers.open("fake", config(options.environment, options.settings)),
          (opened) => opened.describe,
        )
        return yield* use(yield* open, fs, open)
      }),
    ).pipe(
      Effect.provide(
        fakeCredentialProviders({ fake: options.script ?? FAKE_SCRIPT }).pipe(
          Layer.provide(Layer.succeed(FileSystem, fs)),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const signIn = (
  provider: CredentialProvider,
  method: string,
  fields: Record<string, string>,
  constraints: Constraints = NONE,
) =>
  Stream.runCollect(
    provider.signIn(
      method,
      Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Redacted.make(v)])),
      constraints,
    ),
  )

const kindOf = <A>(effect: Effect.Effect<A, CredentialError>) =>
  Effect.map(Effect.flip(effect), (error) => error.kind)

const revealedEnv = (provider: CredentialProvider) =>
  Effect.map(provider.env, (env) =>
    env.values.map((value) => ({ ...value, value: Redacted.value(value.value) })),
  )

describe("the fake credential plugin", () => {
  it("answers notConfigured before configure, and invalidParams for a method it lacks", async () => {
    const answers = await Effect.runPromise(
      Effect.gen(function* () {
        const plugin = yield* fakeCredentialPlugin(() => FAKE_SCRIPT)({})
        const notify = () => Effect.void
        const early = yield* Effect.flip(plugin.answer("env", {}, notify))
        yield* plugin.answer(
          "configure",
          { protocolVersion: "1", caller: "test", callTimeoutsMillis: {}, stateDir: STATE },
          notify,
        )
        const unknown = yield* Effect.flip(plugin.answer("refresh", {}, notify))
        const relative = yield* Effect.flip(
          plugin.answer(
            "configure",
            { protocolVersion: "1", caller: "test", callTimeoutsMillis: {}, stateDir: "state" },
            notify,
          ),
        )
        return [early.kind, unknown.kind, relative.kind]
      }).pipe(Effect.provide(makeTestFileSystem())),
    )
    expect(answers).toEqual(["notConfigured", "invalidParams", "invalidParams"])
  })

  it("signs in with a typed token, then gives env the token, each chosen target, and an owner-only file", async () => {
    const result = await withFake((provider, fs) =>
      Effect.gen(function* () {
        const events = yield* signIn(
          provider,
          "token",
          { token: TOKEN },
          {
            pins: { account: "111111111111" },
            requirements: [],
          },
        )
        const values = yield* revealedEnv(provider)
        const stat = yield* fs.stat(`${STATE}/credentials.json`)
        return { events, values, mode: Option.getOrNull(stat.mode) }
      }),
    )
    expect(result.events).toMatchObject([
      {
        _tag: "SignedIn",
        identity: {
          principal: "fake-user@example.com",
          method: "token",
          targets: { account: { id: "111111111111", name: "Production" } },
        },
      },
    ])
    expect(
      result.values.map(({ name, value, sensitive, file }) => [name, value, sensitive, file]),
    ).toEqual([
      ["FAKE_TOKEN", TOKEN, true, false],
      ["FAKE_ACCOUNT", "111111111111", false, false],
      ["FAKE_CREDENTIALSFILE", `${STATE}/credentials.json`, false, true],
    ])
    expect(result.mode).toBe(OWNER_ONLY_FILE_MODE)
  })

  it("refuses a bad method, field, choice, pin or requirement with invalidParams, before anything else", async () => {
    const kinds = await withFake((provider) =>
      Effect.all([
        kindOf(signIn(provider, "password", {})),
        kindOf(signIn(provider, "token", {})),
        kindOf(signIn(provider, "token", { token: TOKEN, user: "me" })),
        kindOf(signIn(provider, "device", { region: "west" })),
        kindOf(
          signIn(provider, "token", { token: TOKEN }, { pins: { project: "p" }, requirements: [] }),
        ),
        kindOf(
          signIn(
            provider,
            "token",
            { token: TOKEN },
            {
              pins: {},
              requirements: [{ kind: "roles", roles: [{ role: "Owner" }] }],
            },
          ),
        ),
      ]),
    )
    expect(kinds as ReadonlyArray<string>).toEqual(Array(6).fill("invalidParams"))
  })

  it("answers pinMismatch, requirementNotMet with what is unmet, accessDenied and expired", async () => {
    const errors = await withFake((provider) =>
      Effect.all(
        [
          signIn(
            provider,
            "token",
            { token: TOKEN },
            { pins: { account: "999" }, requirements: [] },
          ),
          signIn(
            provider,
            "token",
            { token: TOKEN },
            {
              pins: {},
              requirements: [{ kind: "scopes", scopes: ["read", "admin"] }],
            },
          ),
          signIn(provider, "token", { token: "not-a-known-token" }),
          signIn(provider, "token", { token: "fake-expired-token-0001" }),
        ].map(Effect.flip),
      ),
    )
    expect(errors.map((error) => error.kind)).toEqual([
      "pinMismatch",
      "requirementNotMet",
      "accessDenied",
      "expired",
    ])
    expect(errors[1]?.unmet).toEqual([{ kind: "scopes", scopes: ["admin"] }])
  })

  it("shows a browser sign-in's prompts; a device sign-in waits until a second before its limit, then times out", async () => {
    const result = await withFake((provider) =>
      Effect.gen(function* () {
        const browser = yield* signIn(provider, "browser", {})
        const device = yield* Effect.forkChild(Effect.flip(signIn(provider, "device", {})))
        yield* TestClock.adjust(CREDENTIAL_LIMITS.signIn - ANSWER_BEFORE_LIMIT_MILLIS - 1)
        const early = device.pollUnsafe()
        yield* TestClock.adjust(1)
        const error = yield* Fiber.join(device)
        const after = yield* revealedEnv(provider)
        return { browser: browser.map((event) => event._tag), early, error, after }
      }),
    )
    expect(result.browser).toEqual(["OpenUrl", "Waiting", "SignedIn"])
    expect(result.early).toBeUndefined()
    expect(result.error.kind).toBe("timedOut")
    expect(result.after[0]?.value).toBe("fake-browser-token-0001")
  })

  it("detects a login in its environment, in values, and in a named source, in order", async () => {
    const found = await withFake(
      (provider) =>
        Effect.all([
          provider.detect([{ kind: "env", prefix: Option.none() }], NONE),
          provider.detect(
            [
              { kind: "env", prefix: Option.some(EnvPrefix.make("OTHER_")) },
              {
                kind: "values",
                from: "keys",
                values: { FAKE_TOKEN: { value: Redacted.make(TOKEN), secret: true } },
              },
            ],
            NONE,
          ),
          provider.detect([{ kind: "named", name: "cli" }], NONE),
          provider.detect([{ kind: "env", prefix: Option.some(EnvPrefix.make("OTHER_")) }], NONE),
        ]),
      { environment: { FAKE_TOKEN: "fake-browser-token-0001" } },
    )
    expect(
      found.map((detected) =>
        Option.map(detected, ({ identity, source }) => [identity.principal, source]),
      ),
    ).toEqual([
      Option.some(["fake-browser@example.com", "env"]),
      Option.some(["fake-user@example.com", "keys"]),
      Option.some(["fake-cli@example.com", "cli"]),
      Option.none(),
    ])
  })

  it("detects a login in the file the environment names under the token's name with _FILE, after the token itself", async () => {
    const env = { kind: "env", prefix: Option.none() } as const
    const prefixed = { kind: "env", prefix: Option.some(EnvPrefix.make("CI_")) } as const
    const found = await withFake(
      (provider) =>
        Effect.all([
          provider.detect([env], NONE),
          provider.detect([prefixed], NONE),
          kindOf(
            provider.detect([{ kind: "env", prefix: Option.some(EnvPrefix.make("GONE_")) }], NONE),
          ),
        ]),
      {
        environment: {
          FAKE_TOKEN_FILE: "/home/u/.fake/token",
          CI_FAKE_TOKEN: "fake-browser-token-0001",
          CI_FAKE_TOKEN_FILE: "/home/u/.fake/token",
          GONE_FAKE_TOKEN_FILE: "/home/u/.fake/gone",
        },
        files: { "/home/u/.fake/token": "fake-cli-token-0001\n" },
      },
    )
    const [inFile, inVariable, gone] = found
    expect(
      [inFile, inVariable].map((detected) =>
        Option.map(detected, ({ identity, source }) => [
          identity.principal,
          identity.method,
          source,
        ]),
      ),
    ).toEqual([
      Option.some(["fake-cli@example.com", "tokenFile", "env"]),
      Option.some(["fake-browser@example.com", "env", "env"]),
    ])
    expect(gone).toBe("accessDenied")
  })

  it("declares the lists its script holds, and answers one, all of it or under a parent, only once signed in", async () => {
    const choices = {
      region: [{ value: "eu", label: "Europe", detail: "eu-1" }],
      zone: [
        { value: "eu-a", label: "A", parent: "eu" },
        { value: "us-a", label: "A", parent: "us" },
      ],
    }
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          const list = provider.choices ?? (() => Effect.die("the fake lists nothing"))
          const { choiceLists } = yield* provider.describe
          const before = yield* kindOf(list("region", Option.none()))
          yield* signIn(provider, "browser", {})
          return {
            choiceLists,
            before,
            regions: yield* list("region", Option.none()),
            zones: yield* list("zone", Option.none()),
            zonesOfOne: yield* list("zone", Option.some("us")),
            unknown: yield* kindOf(list("toString", Option.none())),
          }
        }),
      { script: { ...FAKE_SCRIPT, choices } },
    )
    expect(result).toEqual({
      choiceLists: ["region", "zone"],
      before: "notSignedIn",
      regions: [{ value: "eu", label: "Europe", detail: "eu-1" }],
      zones: [
        { value: "eu-a", label: "A" },
        { value: "us-a", label: "A" },
      ],
      zonesOfOne: [{ value: "us-a", label: "A" }],
      unknown: "invalidParams",
    })
    expect(await withFake(({ describe: info }) => info)).not.toHaveProperty("choiceLists")
  })

  it("lists the targets the login may reach at each level, under a parent, and selects one", async () => {
    const result = await withFake((provider) =>
      Effect.gen(function* () {
        const before = yield* kindOf(provider.targets("account", Option.none(), Option.none()))
        yield* signIn(provider, "browser", {})
        const accounts = yield* provider.targets("account", Option.none(), Option.none())
        const roles = yield* provider.targets("role", Option.some("111111111111"), Option.none())
        const identity = yield* provider.select({ account: "111111111111", role: null })
        const refused = yield* kindOf(provider.select({ account: "222222222222" }))
        return { before, accounts, roles, targets: identity.targets, refused }
      }),
    )
    expect(result).toEqual({
      before: "notSignedIn",
      accounts: [{ id: "111111111111", name: "Production" }],
      roles: [
        { id: "Admin", name: "Admin" },
        { id: "ReadOnly", name: "Read only" },
      ],
      targets: { account: { id: "111111111111", name: "Production" }, role: null },
      refused: "invalidParams",
    })
  })

  it("answers typed text with the one target it names under the parent, named by its ID where the read can't say, and refuses any other in the script's words or its own", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      levels: FAKE_SCRIPT.levels.map((level) =>
        level.name === "role"
          ? { ...level, typed: { label: "Other role…", placeholder: "Admin" } }
          : level,
      ),
      targets: {
        ...FAKE_SCRIPT.targets,
        role: [
          { id: "Hidden", name: "Hidden role", parent: "111111111111", unlisted: true },
          { id: "Flaky", name: "Flaky role", parent: "111111111111", read: "unavailable" },
        ],
      },
    }
    const answers = (on: FakeScript) =>
      withFake(
        (provider) =>
          Effect.gen(function* () {
            yield* signIn(provider, "browser", {})
            const typed = (parent: string, text: string) =>
              provider.targets("role", Option.some(parent), Option.some(text)).pipe(
                Effect.match({
                  onFailure: (error) => error.message,
                  onSuccess: (targets) => targets,
                }),
              )
            return [
              yield* typed("111111111111", " Hidden "),
              yield* typed("111111111111", "Flaky"),
              yield* typed("222222222222", "Hidden"),
            ]
          }),
        { script: on },
      )
    const found = [[{ id: "Hidden", name: "Hidden role" }], [{ id: "Flaky", name: "Flaky" }]]
    expect(await answers(script)).toEqual([...found, "The login can read no such Role."])
    expect(
      await answers({
        ...script,
        typedRefusal: ({ level, principal }) => `No ${level} of that ID for ${principal}.`,
      }),
    ).toEqual([...found, "No role of that ID for fake-browser@example.com."])
  })

  it("expires by the clock: env refreshes a credential that can be, and answers expired for another", async () => {
    const lasting: FakeScript = {
      ...FAKE_SCRIPT,
      logins: [{ ...FAKE_SCRIPT.logins[0]!, refreshable: false }],
    }
    const hour = 60 * 60_000
    const [refreshed, expired] = await Promise.all(
      [FAKE_SCRIPT, lasting].map((script) =>
        withFake(
          (provider) =>
            Effect.gen(function* () {
              yield* signIn(provider, "token", { token: TOKEN })
              const first = yield* provider.env
              yield* TestClock.adjust(hour)
              const later = yield* Effect.result(provider.env)
              return { first: first.expiresAt, later }
            }),
          { script },
        ),
      ),
    )
    expect(Option.map(refreshed!.first, DateTime.toEpochMillis)).toEqual(Option.some(hour))
    expect(
      Result.isSuccess(refreshed!.later) &&
        Option.map(refreshed!.later.success.expiresAt, DateTime.toEpochMillis),
    ).toEqual(Option.some(2 * hour))
    expect(Result.isFailure(expired!.later) && expired!.later.failure.kind).toBe("expired")
  })

  it("refreshes within the window the contract states, so the engine and every plugin keep one number", () => {
    const schema = JSON.parse(
      readFileSync(
        path.resolve(import.meta.dirname, "../../../../plugin/credential.schema.json"),
        "utf8",
      ),
    ) as { readonly $defs: { readonly envResult: { readonly description: string } } }
    expect(schema.$defs.envResult.description).toContain(
      `that expires within ${EXPIRY_WARNING_MILLIS / 60_000} minutes,`,
    )
  })

  it("renews a refreshable credential from 5 minutes before its expiry, and gives another as it is", async () => {
    const lasting: FakeScript = {
      ...FAKE_SCRIPT,
      logins: [{ ...FAKE_SCRIPT.logins[0]!, refreshable: false }],
    }
    const minute = 60_000
    const expiries = await Promise.all(
      [FAKE_SCRIPT, lasting].map((script) =>
        withFake(
          (provider) =>
            Effect.gen(function* () {
              yield* signIn(provider, "token", { token: TOKEN })
              yield* TestClock.adjust(55 * minute - 1)
              const before = yield* provider.env
              yield* TestClock.adjust(1)
              const within = yield* provider.env
              return [before, within].map((env) =>
                Option.map(env.expiresAt, DateTime.toEpochMillis),
              )
            }),
          { script },
        ),
      ),
    )
    expect(expiries).toEqual([
      [Option.some(60 * minute), Option.some(115 * minute)],
      [Option.some(60 * minute), Option.some(60 * minute)],
    ])
  })

  it("signs out: env answers notSignedIn, and its credentials file is gone", async () => {
    const result = await withFake((provider, fs) =>
      Effect.gen(function* () {
        yield* signIn(provider, "token", { token: TOKEN })
        yield* provider.env
        yield* provider.signOut
        return {
          env: yield* kindOf(provider.env),
          file: yield* fs.exists(`${STATE}/credentials.json`),
        }
      }),
    )
    expect(result).toEqual({ env: "notSignedIn", file: false })
  })

  it("names its values as a script's names say, none for a part they leave out, and reads its token by that name", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      names: { token: "CLOUD_SECRET", account: "CLOUD_ACCOUNT_ID" },
      methods: [
        {
          name: "keys",
          label: "Keys",
          tokenField: "secret",
          fields: [
            { name: "keyId", label: "Key ID", required: true, secret: false },
            { name: "secret", label: "Secret", required: true, secret: true },
          ],
        },
      ],
    }
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          const names = (yield* provider.describe).names
          const detected = yield* provider.detect(
            [
              { kind: "env", prefix: Option.some(EnvPrefix.make("TEST_")) },
              {
                kind: "values",
                from: "keys",
                values: { CLOUD_SECRET: { value: Redacted.make(TOKEN), secret: true } },
              },
            ],
            NONE,
          )
          const events = yield* signIn(
            provider,
            "keys",
            { keyId: "KEY1", secret: TOKEN },
            { pins: { account: "222222222222" }, requirements: [] },
          )
          const values = yield* revealedEnv(provider)
          return { names, detected, events, values }
        }),
      { script, environment: { TEST_CLOUD_SECRET: "fake-browser-token-0001" } },
    )
    expect(result.names).toEqual(["CLOUD_SECRET", "CLOUD_ACCOUNT_ID"])
    expect(Option.map(result.detected, ({ identity }) => identity.principal)).toEqual(
      Option.some("fake-browser@example.com"),
    )
    expect(result.events).toMatchObject([{ _tag: "SignedIn", identity: { method: "keys" } }])
    expect(result.values.map(({ name, value }) => [name, value])).toEqual([
      ["CLOUD_SECRET", TOKEN],
      ["CLOUD_ACCOUNT_ID", "222222222222"],
    ])
  })

  it("gives a run what a sign-in field held, under the name fieldNames gives it, and nothing for one the sign-in left out", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      methods: [
        {
          name: "token",
          label: "Token",
          fields: [
            { name: "token", label: "Token", required: true, secret: true },
            { name: "region", label: "Region", required: false, secret: false },
          ],
        },
      ],
      fieldNames: { region: "FAKE_DEFAULT_REGION" },
    }
    const run = (fields: Record<string, string>) =>
      withFake(
        (provider) =>
          Effect.gen(function* () {
            const names = (yield* provider.describe).names
            yield* signIn(provider, "token", fields)
            const values = yield* revealedEnv(provider)
            return {
              names,
              values: values.map(({ name, value, sensitive }) => [name, value, sensitive]),
            }
          }),
        { script },
      )
    const picked = await run({ token: TOKEN, region: "us-west-2" })
    expect(picked.names).toContain("FAKE_DEFAULT_REGION")
    expect(picked.values).toContainEqual(["FAKE_DEFAULT_REGION", "us-west-2", false])
    const left = await run({ token: TOKEN })
    expect(left.values.map(([name]) => name)).not.toContain("FAKE_DEFAULT_REGION")
  })

  it("takes a choice whose value is empty as one of a field's choices, and refuses a value it does not list", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      methods: [
        {
          name: "gcloud",
          label: "gcloud Config",
          fields: [
            {
              name: "configuration",
              label: "Configuration",
              required: false,
              secret: false,
              choices: [
                { value: "", label: "No configuration" },
                { value: "default", label: "default" },
              ],
            },
          ],
          signsInAs: TOKEN,
        },
      ],
    }
    const kinds = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "gcloud", { configuration: "" })
          yield* signIn(provider, "gcloud", { configuration: "default" })
          return yield* kindOf(signIn(provider, "gcloud", { configuration: "other" }))
        }),
      { script },
    )
    expect(kinds).toBe("invalidParams")
  })

  it("lists a field's choices as its script configures them from the plugin's environment, and answers the script's refusal of its fields before their choices", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      methods: [
        {
          name: "gcloud",
          label: "gcloud Config",
          fields: [
            {
              name: "configuration",
              label: "Configuration",
              required: false,
              secret: false,
              choices: [{ value: "own", label: "The script's own" }],
            },
          ],
          signsInAs: TOKEN,
        },
      ],
      configure: (_settings, environment) => ({
        environment,
        methods: [
          {
            name: "gcloud",
            label: "gcloud Config",
            fields: [
              {
                name: "configuration",
                label: "Configuration",
                required: false,
                secret: false,
                choices: [{ value: environment["HELD"] ?? "", label: "Held" }],
              },
            ],
            signsInAs: TOKEN,
          },
        ],
      }),
      takesFields: ({ fields }) =>
        fields["configuration"] === "missing" ? "The machine has no such configuration." : fields,
    }
    const run = (environment: Record<string, string>, configuration: string) =>
      withFake(
        (provider) =>
          Effect.gen(function* () {
            const choices = (yield* provider.describe).methods[0]?.fields[0]?.choices
            const refused = yield* Effect.flip(signIn(provider, "gcloud", { configuration }))
            return { choices, refused }
          }),
        { script, environment },
      )
    expect((await run({ HELD: "dev" }, "missing")).choices).toEqual([
      { value: "dev", label: "Held" },
    ])
    expect((await run({}, "missing")).choices).toEqual([{ value: "", label: "Held" }])
    const refused = (await run({ HELD: "dev" }, "missing")).refused
    expect([refused.kind, refused.message]).toEqual([
      "invalidParams",
      "The machine has no such configuration.",
    ])
    expect((await run({ HELD: "dev" }, "own")).refused.kind).toBe("invalidParams")
  })

  it("gives a run a sign-in field under each of the names fieldNames lists for it, as the Google plugin gives a region under three", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      methods: [
        {
          name: "token",
          label: "Token",
          fields: [
            { name: "token", label: "Token", required: true, secret: true },
            { name: "region", label: "Region", required: false, secret: false },
          ],
        },
      ],
      fieldNames: { region: ["FAKE_REGION", "FAKE_COMPUTE_REGION", "FAKE_REGION_ALIAS"] },
    }
    const run = (fields: Record<string, string>) =>
      withFake(
        (provider) =>
          Effect.gen(function* () {
            const names = (yield* provider.describe).names
            yield* signIn(provider, "token", fields)
            const values = yield* revealedEnv(provider)
            return { names, values: values.map(({ name, value }) => [name, value]) }
          }),
        { script },
      )
    const given = await run({ token: TOKEN, region: "us-west-2" })
    expect(given.names).toEqual(
      expect.arrayContaining(["FAKE_REGION", "FAKE_COMPUTE_REGION", "FAKE_REGION_ALIAS"]),
    )
    for (const name of ["FAKE_REGION", "FAKE_COMPUTE_REGION", "FAKE_REGION_ALIAS"])
      expect(given.values).toContainEqual([name, "us-west-2"])
    for (const fields of [{ token: TOKEN, region: "" }, { token: TOKEN }]) {
      const none = await run(fields)
      expect(none.values.map(([name]) => name)).not.toContain("FAKE_REGION")
      expect(none.values.map(([name]) => name)).not.toContain("FAKE_COMPUTE_REGION")
    }
  })

  it("never gives a run a secret sign-in field, though a script names it in fieldNames, and still gives the field beside it", async () => {
    const NOTE = "note-secret-4411"
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      methods: [
        {
          name: "token",
          label: "Token",
          fields: [
            { name: "token", label: "Token", required: true, secret: true },
            { name: "note", label: "Note", required: false, secret: true },
            { name: "region", label: "Region", required: false, secret: false },
          ],
        },
      ],
      fieldNames: {
        token: "FAKE_TOKEN_AGAIN",
        note: "FAKE_NOTE",
        region: "FAKE_DEFAULT_REGION",
      },
    }
    const values = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN, note: NOTE, region: "us-west-2" })
          return yield* revealedEnv(provider)
        }),
      { script },
    )
    expect(values).toContainEqual(expect.objectContaining({ name: "FAKE_DEFAULT_REGION" }))
    expect(values.map(({ name }) => name)).not.toContain("FAKE_TOKEN_AGAIN")
    expect(values.map(({ name }) => name)).not.toContain("FAKE_NOTE")
    const holding = values.filter(({ value }) => value === TOKEN || value === NOTE)
    expect(holding.map(({ name, sensitive, to }) => [name, sensitive, to])).toEqual([
      ["FAKE_TOKEN", true, ["env"]],
    ])
  })

  it("reads the token from the field of its oneOf group that is filled, when tokenField names the group", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      methods: [
        {
          name: "app",
          label: "App",
          tokenField: ["secret", "federated"],
          fields: [
            { name: "clientId", label: "Client ID", required: true, secret: false },
            { name: "secret", label: "Secret", required: false, secret: true },
            { name: "certificate", label: "Certificate", required: false, secret: false },
            { name: "federated", label: "Federated token", required: false, secret: true },
          ],
          oneOf: [["secret", "certificate", "federated"]],
        },
      ],
    }
    const principalOf = (fields: Record<string, string>) =>
      withFake(
        (provider) =>
          Effect.gen(function* () {
            const events = yield* Effect.result(signIn(provider, "app", fields))
            return Result.isSuccess(events)
              ? Array.from(events.success).flatMap((event) =>
                  event._tag === "SignedIn" ? [event.identity.principal] : [],
                )
              : events.failure.kind
          }),
        { script },
      )
    expect(await principalOf({ clientId: "app1", secret: TOKEN })).toEqual([
      "fake-user@example.com",
    ])
    expect(
      await principalOf({ clientId: "app1", secret: "", federated: "fake-browser-token-0001" }),
    ).toEqual(["fake-browser@example.com"])
    expect(await principalOf({ clientId: "app1", certificate: "/certs/app.pem" })).toBe(
      "accessDenied",
    )
    expect(
      await principalOf({ clientId: "app1", secret: TOKEN, federated: "fake-browser-token-0001" }),
    ).toBe("invalidParams")
  })

  it("selects the targets a login comes with, and answers pinMismatch for a pin that names another", async () => {
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      logins: [
        ...FAKE_SCRIPT.logins,
        {
          token: "fake-key-0001",
          principal: "fake-key@example.com",
          kind: "user",
          targets: { account: "222222222222", role: "Admin" },
        },
      ],
    }
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          const detected = yield* provider.detect([{ kind: "env", prefix: Option.none() }], NONE)
          const pinned = yield* kindOf(
            Stream.runCollect(
              provider.signIn(
                "token",
                { token: Redacted.make("fake-key-0001") },
                { pins: { account: "111111111111" }, requirements: [] },
              ),
            ),
          )
          return { detected, pinned }
        }),
      { script, environment: { FAKE_TOKEN: "fake-key-0001" } },
    )
    expect(Option.map(result.detected, ({ identity }) => identity.targets)).toEqual(
      Option.some({
        account: { id: "222222222222", name: "Staging" },
        role: { id: "Admin", name: "Admin" },
      }),
    )
    expect(result.pinned).toBe("pinMismatch")
  })

  it("answers pinMismatch to a select that leaves the pins of its sign-in, as the plugins do, and takes the pinned target", async () => {
    const pinned: Constraints = {
      pins: { account: "111111111111", role: "Admin" },
      requirements: [],
    }
    const result = await withFake((provider) =>
      Effect.gen(function* () {
        yield* signIn(provider, "token", { token: TOKEN }, pinned)
        const other = yield* kindOf(provider.select({ account: "222222222222", role: "Admin" }))
        const none = yield* kindOf(provider.select({ account: "111111111111", role: null }))
        const same = yield* provider.select({ account: "111111111111", role: "Admin" })
        return { other, none, same: same.targets }
      }),
    )
    expect(result).toEqual({
      other: "pinMismatch",
      none: "pinMismatch",
      same: {
        account: { id: "111111111111", name: "Production" },
        role: { id: "Admin", name: "Admin" },
      },
    })
  })

  it("takes a pin by a target's name, in any case, at a level its script names, and at no other", async () => {
    const pinned: Constraints = { pins: { account: "PRODUCTION" }, requirements: [] }
    const answers = (script: FakeScript) =>
      withFake(
        (provider) =>
          Effect.gen(function* () {
            const signedIn = yield* Effect.result(
              signIn(provider, "token", { token: TOKEN }, pinned),
            )
            if (Result.isFailure(signedIn)) return signedIn.failure.kind
            const selected = yield* Effect.result(provider.select({ account: "111111111111" }))
            return Result.isSuccess(selected) ? "signed in" : selected.failure.kind
          }),
        { script },
      )
    const naming: FakeScript = { ...FAKE_SCRIPT, pinnedByName: ["account"] }
    expect([await answers(naming), await answers(FAKE_SCRIPT)]).toEqual([
      "signed in",
      "pinMismatch",
    ])
  })

  it("answers any error a script names, one this app does not know included", async () => {
    const kinds = await withFake(
      (provider) => Effect.all([kindOf(provider.detect([], NONE)), kindOf(provider.env)]),
      {
        script: {
          ...FAKE_SCRIPT,
          refuse: {
            detect: { kind: "quotaExceeded", message: "Too many calls." },
            env: { kind: "network", message: "The network is down." },
          },
        },
      },
    )
    expect(kinds).toEqual(["unknown", "network"])
  })
})

const listingScript = (login: Partial<FakeLogin>): FakeScript => ({
  ...FAKE_SCRIPT,
  logins: FAKE_SCRIPT.logins.map((each) => (each.token === TOKEN ? { ...each, ...login } : each)),
  reach: { level: "account", refused: {} },
  choices: { region: [{ value: "eu", label: "Europe" }] },
})

type Call = (method: string, params: unknown) => Effect.Effect<unknown, PluginRefusal>

const signedInPlugin = <A, E>(
  script: FakeScript,
  use: (call: Call) => Effect.Effect<A, E>,
  files: FileSystemShape = testFileSystem({}, [STATE]),
) =>
  Effect.gen(function* () {
    const plugin = yield* fakeCredentialPlugin(() => script)({}).pipe(
      Effect.provideService(FileSystem, files),
    )
    const call: Call = (method, params) =>
      plugin
        .answer(method, params, () => Effect.void)
        .pipe(Effect.provideService(FileSystem, files))
    yield* call("configure", {
      protocolVersion: "1",
      caller: "test",
      callTimeoutsMillis: {},
      stateDir: STATE,
    })
    yield* call("signIn", signInParams(TOKEN))
    return yield* use(call)
  })

const signInParams = (token: string) => ({
  method: "token",
  fields: { token },
  pins: {},
  requirements: [],
})

describe("the fake plugin's running list", () => {
  const LISTING = listingScript({ listMillis: 1000 })
  const STOPPED = {
    kind: "cancelled",
    message: "The list of locations was stopped because the sign-in changed.",
  }
  const choices = { choices: [{ value: "eu", label: "Europe" }] }

  const during = (change: readonly [method: string, params: unknown], script = LISTING) =>
    Effect.runPromise(
      signedInPlugin(script, (call) =>
        Effect.gen(function* () {
          const list = yield* Effect.forkChild(call("choices", { list: "region" }), {
            startImmediately: true,
          })
          yield* Effect.exit(call(...change))
          yield* TestClock.adjust(1000)
          return yield* Effect.result(Fiber.join(list))
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )

  it.each([
    ["a sign-out", ["signOut", {}]],
    ["a successful sign-in", ["signIn", signInParams(TOKEN)]],
  ] as const)("is stopped by %s", async (_, change) => {
    expect(await during(change)).toEqual(Result.fail(STOPPED))
  })

  it("is stopped as a sign-out arrives, before that is done", async () => {
    const ended = await Effect.runPromise(
      signedInPlugin(listingScript({ listMillis: 1000, signOutMillis: 500 }), (call) =>
        Effect.gen(function* () {
          const list = yield* Effect.forkChild(call("choices", { list: "region" }), {
            startImmediately: true,
          })
          const signOut = yield* Effect.forkChild(call("signOut", {}), { startImmediately: true })
          yield* TestClock.adjust(1)
          return { list: list.pollUnsafe(), signOut: signOut.pollUnsafe() }
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )
    expect(ended).toEqual({ list: Exit.fail(STOPPED), signOut: undefined })
  })

  it("gives its choices after a failed sign-in", async () => {
    expect(await during(["signIn", signInParams("no-such-token")])).toEqual(Result.succeed(choices))
  })

  it("gives its choices after a sign-out, when the plugin stops no list", async () => {
    const { reach: _, ...script } = LISTING
    expect(await during(["signOut", {}], script)).toEqual(Result.succeed(choices))
  })

  it.each([
    ["a signInTo", "signInTo", { level: "account", id: "222222222222" }],
    ["a select", "select", { targets: { account: "222222222222" } }],
    [
      "a detect of the block's own login",
      "detect",
      {
        sources: [{ kind: "values", from: "login", values: { FAKE_TOKEN: TOKEN } }],
        pins: {},
        requirements: [],
      },
    ],
  ])("ends before %s does", async (_, method, params) => {
    const ended = await Effect.runPromise(
      signedInPlugin(LISTING, (call) =>
        Effect.gen(function* () {
          const list = yield* Effect.forkChild(call("choices", { list: "region" }), {
            startImmediately: true,
          })
          const change = yield* Effect.forkChild(call(method, params), { startImmediately: true })
          yield* TestClock.adjust(999)
          const early = change.pollUnsafe()
          yield* TestClock.adjust(1)
          yield* Fiber.join(change)
          return { early, listed: yield* Fiber.join(list) }
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )
    expect(ended).toEqual({ early: undefined, listed: choices })
  })
})

describe("the fake plugin's sign-out", () => {
  it("deletes the credentials file when the other can't be, then answers with that failure", async () => {
    const inner = testFileSystem({}, [STATE])
    const credentials = path.join(STATE, "credentials.json")
    let refuses = false
    const files: FileSystemShape = {
      ...inner,
      rm: (at, options) =>
        refuses && at.endsWith("signed-in-to.json")
          ? Effect.fail(new FileWriteError({ path: at, cause: new Error("EPERM") }))
          : inner.rm(at, options),
    }
    const ended = await Effect.runPromise(
      signedInPlugin(
        FAKE_SCRIPT,
        (call) =>
          Effect.gen(function* () {
            yield* call("env", {})
            const before = yield* inner.exists(credentials)
            refuses = true
            const signOut = yield* Effect.result(call("signOut", {}))
            const after = yield* inner.exists(credentials)
            const env = yield* Effect.result(call("env", {}))
            return { before, signOut, after, env }
          }),
        files,
      ),
    )
    expect(ended).toMatchObject({
      before: true,
      signOut: Result.fail({
        kind: "internal",
        message: "The record of who signed in could not be deleted.",
      }),
      after: false,
      env: Result.fail({ kind: "notSignedIn" }),
    })
  })
})

describe("the fake plugin's renewal of a login whose profile now names another", () => {
  type Targets = NonNullable<FakeLogin["targets"]>

  const AS = "fake-renewed-token"
  const ADMIN = { account: "111111111111", role: "Admin" }
  const ANOTHER_ROLE = { account: "111111111111", role: "ReadOnly" }
  const OLD = [TOKEN, "session/first"]
  const NEW = [AS, "session/second"]

  const renewing = (targets: Targets): FakeScript => ({
    ...FAKE_SCRIPT,
    names: { token: "FAKE_TOKEN", principal: "FAKE_PRINCIPAL" },
    methods: [
      ...FAKE_SCRIPT.methods,
      {
        name: "profile",
        label: "Profile",
        fields: [{ name: "profile", label: "Profile", required: true, secret: false }],
        signsInAs: TOKEN,
      },
    ],
    logins: [
      {
        token: TOKEN,
        principal: "session/first",
        kind: "user",
        targets: ADMIN,
        lifetimeMillis: 2 * EXPIRY_WARNING_MILLIS,
        refreshable: true,
        renewsAs: AS,
      },
      { token: AS, principal: "session/second", kind: "user", targets },
    ],
  })

  type Enter = (provider: CredentialProvider) => Effect.Effect<unknown, CredentialError>

  const byProfile =
    (pins: Constraints["pins"] = {}): Enter =>
    (provider) =>
      signIn(provider, "profile", { profile: "dev" }, { pins, requirements: [] })

  const heldBy = (provider: CredentialProvider) =>
    Effect.map(revealedEnv(provider), (values) => values.map(({ value }) => value))

  const renewed = (targets: Targets, enter: Enter = byProfile()) =>
    withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* enter(provider)
          yield* TestClock.adjust(1.5 * EXPIRY_WARNING_MILLIS)
          const before = yield* heldBy(provider)
          yield* TestClock.adjust(EXPIRY_WARNING_MILLIS)
          return { before, after: yield* Effect.result(heldBy(provider)) }
        }),
      { script: renewing(targets), environment: { FAKE_TOKEN: TOKEN } },
    )

  it("gives the old values until they expire, then answers expired, naming both", async () => {
    expect(await renewed(ANOTHER_ROLE)).toMatchObject({
      before: OLD,
      after: Result.fail({
        kind: "expired",
        message: `profile "dev" now signs in as role "ReadOnly" in account 111111111111, not as role "Admin" in account 111111111111: sign in again`,
      }),
    })
  })

  it.each([
    [
      "is for another role",
      ANOTHER_ROLE,
      { role: "Admin" },
      `these credentials are for role "ReadOnly", but this block needs role "Admin"`,
    ],
    [
      "is for another account",
      { account: "222222222222", role: "Admin" },
      { account: "111111111111" },
      "these credentials are for account 222222222222, but this block needs account 111111111111",
    ],
    [
      "has no role",
      { account: "111111111111" },
      { role: "Admin" },
      `these credentials are for "session/second", but this block needs role "Admin"`,
    ],
  ])("answers pinMismatch then, when the new login %s", async (_, targets, pins, message) => {
    expect(await renewed(targets, byProfile(pins))).toMatchObject({
      before: OLD,
      after: Result.fail({ kind: "pinMismatch", message }),
    })
  })

  it("gives the new login's values when that has the same account and role", async () => {
    expect(await renewed(ADMIN)).toEqual({ before: NEW, after: Result.succeed(NEW) })
  })

  it.each<readonly [string, Enter]>([
    ["signed in without one", (provider) => signIn(provider, "token", { token: TOKEN })],
    ["detected", (provider) => provider.detect([{ kind: "env", prefix: Option.none() }], NONE)],
  ])("renews a login that was %s as itself", async (_, enter) => {
    expect(await renewed(ANOTHER_ROLE, enter)).toEqual({
      before: OLD,
      after: Result.succeed(OLD),
    })
  })
})

describe("the fake's reach and signInTo", () => {
  const REACHING: FakeScript = {
    ...FAKE_SCRIPT,
    reach: { level: "account", refused: { "222222222222": "needsMfa" } },
  }

  it("marks only the level it names as one it can check", async () => {
    const levels = await withFake(
      (provider) => Effect.map(provider.describe, (info) => info.levels),
      {
        script: REACHING,
      },
    )
    expect(levels.map(({ name, reach }) => [name, reach])).toEqual([
      ["account", true],
      ["role", undefined],
    ])
    const plain = await withFake((provider) => Effect.map(provider.describe, (info) => info.levels))
    expect(plain.map(({ reach }) => reach)).toEqual([undefined, undefined])
  })

  it("answers for each target in order, naming it and why it is not reachable, and changes nothing", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          const before = yield* kindOf(
            provider.reach?.("account", ["111111111111"]) ?? Effect.die("no reach"),
          )
          yield* signIn(
            provider,
            "token",
            { token: TOKEN },
            { pins: { account: "111111111111" }, requirements: [] },
          )
          const envBefore = yield* revealedEnv(provider)
          const answers = yield* (
            provider.reach?.("account", ["222222222222", "111111111111", "999"]) ??
            Effect.die("no reach")
          )
          const wrongLevel = yield* kindOf(
            provider.reach?.("role", ["Admin"]) ?? Effect.die("no reach"),
          )
          const envAfter = yield* revealedEnv(provider)
          return {
            before,
            answers,
            wrongLevel,
            same:
              envBefore.length === envAfter.length &&
              JSON.stringify(envBefore) === JSON.stringify(envAfter),
          }
        }),
      { script: REACHING },
    )
    expect(result.before).toBe("notSignedIn")
    expect(result.answers.map(({ id, status, name }) => [id, status, name])).toEqual([
      ["222222222222", "needsMfa", "Staging"],
      ["111111111111", "reachable", "Production"],
      ["999", "noAccess", undefined],
    ])
    expect(result.answers[0]?.message).toBeString()
    expect(result.wrongLevel).toBe("invalidParams")
    expect(result.same).toBe(true)
  })

  it("signs in to one target, which then answers reachable, and leaves the chosen target as it was", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(
            provider,
            "token",
            { token: TOKEN },
            { pins: { account: "111111111111" }, requirements: [] },
          )
          const events = yield* Stream.runCollect(
            provider.signInTo?.("account", "222222222222") ?? Stream.die("no signInTo"),
          )
          const answers = yield* (
            provider.reach?.("account", ["222222222222", "111111111111"]) ?? Effect.die("no reach")
          )
          const identity = yield* provider.select({ account: "111111111111" })
          return { events, answers, identity }
        }),
      { script: REACHING },
    )
    expect(result.events).toEqual([])
    expect(result.answers.map(({ id, status }) => [id, status])).toEqual([
      ["222222222222", "reachable"],
      ["111111111111", "reachable"],
    ])
    expect(result.identity.targets["account"]?.id).toBe("111111111111")
  })

  it("refuses to sign in to a target the level does not list, and one for a login with no person in it, leaving each as it was", async () => {
    const script: FakeScript = {
      ...REACHING,
      logins: [
        ...FAKE_SCRIPT.logins,
        { token: "fake-sp-token", principal: "sp", kind: "servicePrincipal" },
      ],
      methods: [
        ...FAKE_SCRIPT.methods,
        { name: "sp", label: "SP", fields: [], signsInAs: "fake-sp-token" },
      ],
    }
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          const unlisted = yield* kindOf(
            Stream.runCollect(provider.signInTo?.("account", "999") ?? Stream.die("no signInTo")),
          )
          const afterUnlisted = yield* (
            provider.reach?.("account", ["222222222222"]) ?? Effect.die("no reach")
          )
          yield* signIn(provider, "sp", {})
          const servicePrincipal = yield* kindOf(
            Stream.runCollect(
              provider.signInTo?.("account", "222222222222") ?? Stream.die("no signInTo"),
            ),
          )
          const afterSp = yield* (
            provider.reach?.("account", ["222222222222"]) ?? Effect.die("no reach")
          )
          return { unlisted, afterUnlisted, servicePrincipal, afterSp }
        }),
      { script },
    )
    expect(result.unlisted).toBe("invalidParams")
    expect(result.afterUnlisted[0]?.status).toBe("needsMfa")
    expect(result.servicePrincipal).toBe("invalidParams")
    expect(result.afterSp[0]?.status).toBe("noAccess")
  })
})

describe("the fake plugin's answers as the Azure plugin gives them", () => {
  const HOME = "00000000-0000-0000-0000-00000000a0a0"
  const BILLING = "00000000-0000-0000-0000-0000000b1111"
  const TENANT_ID =
    "^([0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}|[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+)$"
  const BILLING_SUBSCRIPTION = "00000000-0000-0000-0000-0000000b5b5b"
  const tenantsScript = (more: Partial<NonNullable<FakeScript["reach"]>> = {}): FakeScript => ({
    ...FAKE_SCRIPT,
    levels: [
      { name: "tenant", label: "Tenant", chosen: "afterSignIn" },
      { name: "subscription", label: "Subscription", chosen: "afterSignIn", optional: true },
    ],
    targets: {
      tenant: [
        { id: HOME, name: "Home", domain: "home.example" },
        { id: BILLING, name: "Billing", domain: "billing.example" },
      ],
      subscription: [{ id: BILLING_SUBSCRIPTION, name: "Billing Subscription", parent: BILLING }],
    },
    reach: { level: "tenant", idPattern: TENANT_ID, refused: { [BILLING]: "needsMfa" }, ...more },
  })
  const TENANTS = tenantsScript()
  const reach = (provider: CredentialProvider, ids: ReadonlyArray<string>) =>
    provider.reach?.("tenant", ids) ?? Effect.die("no reach")
  const signInTo = (provider: CredentialProvider, id: string) =>
    provider.signInTo?.("tenant", id) ?? Stream.die("no signInTo")

  it("gives each id back as it was asked, with the answer for the tenant it names", async () => {
    const upper = BILLING.toUpperCase()
    const answers = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return yield* reach(provider, [upper, ` ${HOME}`])
        }),
      { script: TENANTS },
    )
    expect(answers.map(({ id, status, name }) => [id, status, name])).toEqual([
      [upper, "needsMfa", "Billing"],
      [` ${HOME}`, "unknown", undefined],
    ])
  })

  it("answers an id that is neither a tenant id nor a domain in its row, naming its place and not its text", async () => {
    const answers = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return yield* reach(provider, [HOME, "secret-looking-text", BILLING])
        }),
      { script: TENANTS },
    )
    expect(answers.map(({ id, status }) => [id, status])).toEqual([
      [HOME, "reachable"],
      ["secret-looking-text", "unknown"],
      [BILLING, "needsMfa"],
    ])
    expect(answers[1]?.message).toBe("ids[1] is neither a tenant id nor a domain")
  })

  it.each([
    ["needsMfa", "The tenant wants multi-factor authentication: sign in to it."],
    ["needsSignIn", "The sign-in has no token for the tenant: sign in to it."],
  ] as const)(
    "names the level it checks in what it says of one that %s",
    async (status, message) => {
      const answers = await withFake(
        (provider) =>
          Effect.gen(function* () {
            yield* signIn(provider, "token", { token: TOKEN })
            return yield* reach(provider, [BILLING])
          }),
        { script: tenantsScript({ refused: { [BILLING]: status } }) },
      )
      expect(answers).toMatchObject([{ status, message }])
    },
  )

  it("answers an id of 256 characters, the most the plugin's schema takes, and the app sends none longer: the engine bounds each id first, so one would be a bug in Runbooks", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return {
            fits: yield* reach(provider, [HOME, "a".repeat(256)]),
            tooLong: yield* Effect.exit(
              provider.reach?.("tenant", [HOME, "a".repeat(257)]) ?? Effect.die("no reach"),
            ),
          }
        }),
      { script: TENANTS },
    )
    expect(result.fits.map(({ id, status }) => [id.length, status])).toEqual([
      [HOME.length, "reachable"],
      [256, "unknown"],
    ])
    if (!Exit.isFailure(result.tooLong)) throw new Error("the app sent an id of 257 characters")
    expect(Cause.hasDies(result.tooLong.cause)).toBe(true)
  })

  it("answers a tenant named by its domain, in whatever case, with the id as it was asked, and its name only once the token came back", async () => {
    const answers = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return yield* reach(provider, ["Billing.Example", "home.example"])
        }),
      { script: TENANTS },
    )
    expect(answers.map(({ id, status, name }) => [id, status, name])).toEqual([
      ["Billing.Example", "needsMfa", undefined],
      ["home.example", "reachable", "Home"],
    ])
  })

  it("answers a domain no tenant has noAccess, as it does a tenant GUID it does not list: az is asked, and refuses both", async () => {
    const unlisted = "00000000-0000-0000-0000-0000000ffff0"
    const answers = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return yield* reach(provider, ["nothing.example", unlisted])
        }),
      { script: TENANTS },
    )
    expect(answers.map(({ id, status }) => [id, status])).toEqual([
      ["nothing.example", "noAccess"],
      [unlisted, "noAccess"],
    ])
    const [domain, guid] = answers.map(({ status, name, message }) => ({ status, name, message }))
    expect(domain).toEqual(guid)
    expect(domain?.name).toBeUndefined()
  })

  it("signs in to a tenant named by its domain, which then answers reachable", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          yield* Stream.runCollect(signInTo(provider, "billing.example"))
          return yield* reach(provider, [BILLING])
        }),
      { script: TENANTS },
    )
    expect(result[0]?.status).toBe("reachable")
  })

  it("answers noAccess to any refusal of a service principal, and unknown to one that heard nothing, as the plugin does", async () => {
    const script: FakeScript = {
      ...tenantsScript({
        refused: { [BILLING]: "needsMfa", [HOME]: "needsSignIn" },
        silent: [HOME],
      }),
      logins: [
        ...FAKE_SCRIPT.logins,
        { token: "fake-sp-token", principal: "sp", kind: "servicePrincipal" },
      ],
      methods: [
        ...FAKE_SCRIPT.methods,
        { name: "sp", label: "SP", fields: [], signsInAs: "fake-sp-token" },
      ],
    }
    const answers = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "sp", {})
          return yield* reach(provider, [BILLING, HOME])
        }),
      { script },
    )
    expect(answers.map(({ id, status }) => [id, status])).toEqual([
      [BILLING, "noAccess"],
      [HOME, "unknown"],
    ])
  })

  it.each([
    ["holds only its own tenant, so has no access to billing", [HOME]],
    ["holds both tenants and is refused in billing as a person would be", [HOME, BILLING]],
  ] as const)(
    "answers a tenant that gives no answer unknown, with its name, for a service principal that %s",
    async (_case, access) => {
      const script: FakeScript = {
        ...tenantsScript({ refused: { [BILLING]: "needsMfa" }, silent: [BILLING] }),
        logins: [
          ...FAKE_SCRIPT.logins,
          {
            token: "fake-sp-token",
            principal: "sp",
            kind: "servicePrincipal",
            access: { tenant: access },
          },
        ],
        methods: [
          ...FAKE_SCRIPT.methods,
          { name: "sp", label: "SP", fields: [], signsInAs: "fake-sp-token" },
        ],
      }
      const answers = await withFake(
        (provider) =>
          Effect.gen(function* () {
            yield* signIn(provider, "sp", {})
            return yield* reach(provider, [BILLING])
          }),
        { script },
      )
      expect(answers).toEqual([
        { id: BILLING, status: "unknown", name: "Billing", message: "no answer within 30s" },
      ])
    },
  )

  it("refuses to sign in to an id that is neither a tenant id nor a domain with invalidParams", async () => {
    const kind = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return yield* kindOf(Stream.runCollect(signInTo(provider, "secret-looking-text")))
        }),
      { script: TENANTS },
    )
    expect(kind).toBe("invalidParams")
  })

  it("answers interactionRequired to a listing of the subscriptions of a tenant that wants the person, naming the tenant, until they sign in to it", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          const home = yield* provider.targets("subscription", Option.some(HOME), Option.none())
          const wants = yield* Effect.flip(
            provider.targets("subscription", Option.some(BILLING), Option.none()),
          )
          yield* Stream.runCollect(signInTo(provider, BILLING))
          const after = yield* provider.targets("subscription", Option.some(BILLING), Option.none())
          return { home, wants, after }
        }),
      { script: tenantsScript() },
    )
    expect(result.home).toEqual([])
    expect(result.wants).toMatchObject({
      kind: "interactionRequired",
      message: "Sign in to Billing to use it: this sign-in holds no account there.",
      interaction: { level: "tenant", id: BILLING, name: "Billing" },
    })
    expect(result.after).toEqual([{ id: BILLING_SUBSCRIPTION, name: "Billing Subscription" }])
  })

  it("answers reach and signInTo with invalidParams at a level it does not check, and for a script that checks none", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return {
            level: yield* kindOf(provider.reach?.("role", ["x"]) ?? Effect.die("no reach")),
            signIn: yield* kindOf(
              Stream.runCollect(provider.signInTo?.("role", "x") ?? Stream.die("no signInTo")),
            ),
          }
        }),
      { script: TENANTS },
    )
    expect(result).toEqual({ level: "invalidParams", signIn: "invalidParams" })
    const none = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return yield* kindOf(provider.reach?.("account", ["x"]) ?? Effect.die("no reach"))
        }),
      { script: FAKE_SCRIPT },
    )
    expect(none).toBe("invalidParams")
  })

  it("counts the ids a check takes by code point as the plugin does: 256 emoji reach notSignedIn, 257 are refused as invalidParams", async () => {
    const asked = await Effect.runPromise(
      Effect.gen(function* () {
        const plugin = yield* fakeCredentialPlugin(() => TENANTS)({})
        const notify = () => Effect.void
        yield* plugin.answer(
          "configure",
          { protocolVersion: "1", caller: "test", callTimeoutsMillis: {}, stateDir: STATE },
          notify,
        )
        const reachWith = (count: number) =>
          Effect.flip(
            plugin.answer(
              "reach",
              { level: "tenant", ids: [String.fromCodePoint(0x1f600).repeat(count)] },
              notify,
            ),
          )
        return { within: yield* reachWith(256), past: yield* reachWith(257) }
      }).pipe(Effect.provide(makeTestFileSystem())),
    )
    expect(asked.within.kind).toBe("notSignedIn")
    expect(asked.past.kind).toBe("invalidParams")
    expect(asked.past.message).toContain("params of reach")
    expect(asked.past.message).not.toContain(String.fromCodePoint(0x1f600))
  })

  it("answers interactionRequired for a tenant that wants the person, naming it, until they sign in to it", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          const wants = yield* Effect.flip(provider.select({ tenant: BILLING }))
          yield* Stream.runCollect(signInTo(provider, BILLING))
          const identity = yield* provider.select({ tenant: BILLING })
          return { wants, chosen: identity.targets["tenant"]?.id }
        }),
      { script: TENANTS },
    )
    expect(result.wants).toMatchObject({
      kind: "interactionRequired",
      message: "Sign in to Billing to use it: this sign-in holds no account there.",
      interaction: { level: "tenant", id: BILLING, name: "Billing" },
    })
    expect(result.chosen).toBe(BILLING)
  })

  it("answers a pin of a tenant by its id in capitals as it does the id in lower case: the id and the name, not a domain as written", async () => {
    const [capitals, lower] = await withFake(
      (provider) =>
        Effect.all(
          [BILLING.toUpperCase(), BILLING].map((pin) =>
            Effect.flip(
              signIn(
                provider,
                "token",
                { token: TOKEN },
                { pins: { tenant: pin }, requirements: [] },
              ),
            ),
          ),
        ),
      { script: TENANTS },
    )
    expect(lower).toMatchObject({
      kind: "interactionRequired",
      interaction: { level: "tenant", id: BILLING, name: "Billing" },
    })
    expect(capitals).toMatchObject({
      kind: "interactionRequired",
      interaction: { level: "tenant", id: BILLING, name: "Billing" },
    })
  })

  it("answers a pin of a tenant by its domain, which wants the person and the login is not in, by the domain and no name, as the plugin does", async () => {
    const error = await withFake(
      (provider) =>
        Effect.flip(
          signIn(
            provider,
            "token",
            { token: TOKEN },
            { pins: { tenant: "billing.example" }, requirements: [] },
          ),
        ),
      { script: TENANTS },
    )
    expect(error).toMatchObject({
      kind: "interactionRequired",
      interaction: { level: "tenant", id: "billing.example" },
    })
    expect(error.interaction).not.toHaveProperty("name")
  })

  describe("for a login whose own tenant wants the person", () => {
    const OWN = "fake-billing-token"
    const OWNED: FakeScript = {
      ...TENANTS,
      logins: [
        ...TENANTS.logins,
        { token: OWN, principal: "billing-user", kind: "user", targets: { tenant: BILLING } },
      ],
    }
    const asks = {
      kind: "interactionRequired",
      interaction: { level: "tenant", id: BILLING, name: "Billing" },
    }

    it("answers for that tenant, whatever the pin, as the plugin takes the sign-in's own token before it reads a pin", async () => {
      const [unpinned, pinnedElsewhere, pinnedByDomain] = await withFake(
        (provider) =>
          Effect.all(
            [{}, { tenant: HOME }, { tenant: "home.example" }].map((pins) =>
              Effect.flip(signIn(provider, "token", { token: OWN }, { pins, requirements: [] })),
            ),
          ),
        { script: OWNED },
      )
      expect(unpinned).toMatchObject(asks)
      expect(pinnedElsewhere).toMatchObject(asks)
      expect(pinnedByDomain).toMatchObject(asks)
    })

    it("says it in the words its script gives for the sign-in's own tenant, else as it asks for any other", async () => {
      const wordsOf = async (script: FakeScript) => {
        const error = await withFake(
          (provider) =>
            Effect.flip(signIn(provider, "token", { token: OWN }, { pins: {}, requirements: [] })),
          { script },
        )
        return error.message
      }
      expect(
        await wordsOf({
          ...OWNED,
          reach: tenantsScript({ ownNeedsMfaWords: "You must use MFA." }).reach!,
        }),
      ).toBe("You must use MFA.")
      expect(await wordsOf(OWNED)).toBe(
        "Sign in to Billing to use it: this sign-in holds no account there.",
      )
    })

    it("answers pinMismatch for a pin of another tenant once the person has signed in to the one it comes with", async () => {
      const kind = await withFake(
        (provider) =>
          Effect.gen(function* () {
            yield* signIn(provider, "token", { token: TOKEN })
            yield* Stream.runCollect(signInTo(provider, BILLING))
            return yield* kindOf(
              signIn(
                provider,
                "token",
                { token: OWN },
                { pins: { tenant: HOME }, requirements: [] },
              ),
            )
          }),
        { script: OWNED },
      )
      expect(kind).toBe("pinMismatch")
    })
  })

  it("answers interactionRequired to a sign-in without the browser that pins a tenant that wants the person", async () => {
    const kind = await withFake(
      (provider) =>
        kindOf(
          signIn(
            provider,
            "token",
            { token: TOKEN },
            { pins: { tenant: BILLING }, requirements: [] },
          ),
        ),
      { script: TENANTS },
    )
    expect(kind).toBe("interactionRequired")
  })

  it("signs a browser sign-in in to the tenant it pins, which then wants no more", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "browser", {}, { pins: { tenant: BILLING }, requirements: [] })
          return yield* reach(provider, [BILLING])
        }),
      { script: TENANTS },
    )
    expect(result[0]?.status).toBe("reachable")
  })

  it("signs a browser sign-in in to a tenant it pins by its domain, which then wants no more", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(
            provider,
            "browser",
            {},
            { pins: { tenant: "billing.example" }, requirements: [] },
          )
          return yield* reach(provider, [BILLING])
        }),
      { script: TENANTS },
    )
    expect(result[0]?.status).toBe("reachable")
  })

  it("loses its sign-in with a signInTo given up, as the plugin's process ends with it", async () => {
    const result = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "browser", {})
          const shown = yield* Stream.runCollect(Stream.take(signInTo(provider, BILLING), 1))
          return { shown: shown.length, env: yield* kindOf(provider.env) }
        }),
      { script: tenantsScript({ waits: true }) },
    )
    expect(result).toEqual({ shown: 1, env: "notSignedIn" })
  })

  it.each(["internal", "timedOut"] as const)(
    "can end a signInTo with the chosen target not put back: env fails, %s, until a choice",
    async (kind) => {
      const putBackFails = { kind, message: "It could not go back." }
      const result = await withFake(
        (provider) =>
          Effect.gen(function* () {
            yield* signIn(
              provider,
              "token",
              { token: TOKEN },
              { pins: { tenant: HOME }, requirements: [] },
            )
            yield* Stream.runCollect(signInTo(provider, BILLING))
            const env = yield* Effect.flip(provider.env)
            yield* provider.select({ tenant: HOME })
            const after = yield* revealedEnv(provider)
            return { env, tenant: after.find((v) => v.name === "FAKE_TENANT")?.value }
          }),
        { script: tenantsScript({ putBackFails }) },
      )
      expect(result.env).toMatchObject(putBackFails)
      expect(result.tenant).toBe(HOME)
    },
  )

  const signsInOthers = (more: Partial<NonNullable<FakeScript["reach"]>> = {}): FakeScript => ({
    ...tenantsScript({ signsInAs: "fake-browser-token-0001", ...more }),
    names: { token: "FAKE_TOKEN", principal: "FAKE_PRINCIPAL", tenant: "FAKE_TENANT" },
  })
  const nameAndToken = (provider: CredentialProvider) =>
    Effect.map(revealedEnv(provider), (values) =>
      Object.fromEntries(values.map(({ name, value }) => [name, value])),
    )
  const detectValues = (provider: CredentialProvider, values: Record<string, string>) =>
    Effect.map(
      provider.detect(
        [
          {
            kind: "values",
            from: "login",
            values: Object.fromEntries(
              Object.entries(values).map(([name, value]) => [
                name,
                { value: Redacted.make(value), secret: name === "FAKE_TOKEN" },
              ]),
            ),
          },
        ],
        NONE,
      ),
      Option.map(({ identity }) => identity.principal),
    )
  const ADA = "fake-user@example.com"
  const BOB = "fake-browser@example.com"
  const BOB_TOKEN = "fake-browser-token-0001"

  it("leaves the folder with another login after a signInTo as somebody else: env names the first, a look and a select find the other", async () => {
    const result = await withFake(
      (provider, _, freshProcess) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          const before = yield* nameAndToken(provider)
          yield* Stream.runCollect(signInTo(provider, BILLING))
          const after = yield* nameAndToken(provider)
          const found = yield* detectValues(yield* freshProcess, before)
          const selected = yield* provider.select({ tenant: BILLING })
          const chosen = yield* nameAndToken(provider)
          return { after, found, selected: selected.principal, chosen }
        }),
      { script: signsInOthers() },
    )
    expect(result).toEqual({
      after: { FAKE_TOKEN: BOB_TOKEN, FAKE_PRINCIPAL: ADA },
      found: Option.some(BOB),
      selected: BOB,
      chosen: { FAKE_TOKEN: BOB_TOKEN, FAKE_PRINCIPAL: BOB, FAKE_TENANT: BILLING },
    })
  })

  it("where it tells people apart, refuses env and a look by the first one's values until a select", async () => {
    const result = await withFake(
      (provider, _, freshProcess) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          const before = yield* nameAndToken(provider)
          yield* Stream.runCollect(signInTo(provider, BILLING))
          const env = yield* kindOf(provider.env)
          const found = yield* kindOf(detectValues(yield* freshProcess, before))
          const selected = yield* provider.select({ tenant: BILLING })
          const chosen = yield* nameAndToken(provider)
          return { env, found, selected: selected.principal, chosen }
        }),
      { script: signsInOthers({ tellsPeopleApart: true }) },
    )
    expect(result).toEqual({
      env: "expired",
      found: "pinMismatch",
      selected: BOB,
      chosen: { FAKE_TOKEN: BOB_TOKEN, FAKE_PRINCIPAL: BOB, FAKE_TENANT: BILLING },
    })
  })

  it.each(["signIn", "signOut"] as const)(
    "forgets who a signInTo signed in as with a %s, the first one signed in as before",
    async (after) => {
      const result = await withFake(
        (provider, _, freshProcess) =>
          Effect.gen(function* () {
            yield* signIn(provider, "token", { token: TOKEN })
            const before = yield* nameAndToken(provider)
            yield* Stream.runCollect(signInTo(provider, BILLING))
            if (after === "signOut") yield* provider.signOut
            else yield* signIn(provider, "token", { token: TOKEN })
            const env = after === "signIn" ? yield* nameAndToken(provider) : undefined
            return { env, found: yield* detectValues(yield* freshProcess, before) }
          }),
        { script: signsInOthers({ tellsPeopleApart: true }) },
      )
      expect(result).toEqual({
        env: after === "signIn" ? { FAKE_TOKEN: TOKEN, FAKE_PRINCIPAL: ADA } : undefined,
        found: Option.some(ADA),
      })
    },
  )

  it("answers a tenant it heard nothing of unknown, with its name and the plugin's words for the deadline", async () => {
    const answers = await withFake(
      (provider) =>
        Effect.gen(function* () {
          yield* signIn(provider, "token", { token: TOKEN })
          return yield* reach(provider, [HOME, BILLING])
        }),
      { script: tenantsScript({ silent: [BILLING] }) },
    )
    expect(answers).toEqual([
      { id: HOME, status: "reachable", name: "Home" },
      { id: BILLING, status: "unknown", name: "Billing", message: "no answer within 30s" },
    ])
  })
})

describe("each of the fake's faults", () => {
  type Steps = (provider: CredentialProvider) => Effect.Effect<unknown, CredentialError>
  const signInThenEnv =
    (method = "token", fields: Record<string, string> = { token: TOKEN }): Steps =>
    (provider) =>
      Effect.andThen(signIn(provider, method, fields), provider.env)
  const cases: ReadonlyArray<readonly [FakeFault, Steps, string]> = [
    ["undeclaredName", signInThenEnv(), "a name it did not declare"],
    ["secretNotSensitive", signInThenEnv(), "without marking it sensitive"],
    [
      "secretInIdentity",
      (provider) => signIn(provider, "token", { token: TOKEN }),
      "put a secret in",
    ],
    [
      "secretInError",
      (provider) => signIn(provider, "token", { token: "fake-unknown-token-9999" }),
      "put a secret in an error",
    ],
    [
      "secretInPrompt",
      (provider) =>
        Effect.andThen(signInThenEnv("browser", {})(provider), signIn(provider, "browser", {})),
      "put a secret in a sign-in prompt",
    ],
    ["fileOutsideStateDir", signInThenEnv(), "outside its state folder"],
    ["fileReadableByOthers", signInThenEnv(), "mode 644"],
  ]

  it.each(cases)("%s is caught by the credential client", async (fault, steps, says) => {
    const error = await withFake((provider) => Effect.flip(steps(provider)), {
      script: { ...FAKE_SCRIPT, faults: [fault] },
    })
    expect([error.kind, error.message.includes(says) ? says : error.message]).toEqual([
      "providerFailed",
      says,
    ])
  })
})

describe("the engine, against the fake", () => {
  const script: FakeScript = {
    ...FAKE_SCRIPT,
    prefix: "CLOUD",
    levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
    file: false,
  }
  const withCloud = <A>(use: UseEnvSession<A>, options: { readonly testClock?: boolean } = {}) =>
    withEnvSession(
      {
        file: "/rb/runbook.mdx",
        workingFolders: "/work",
        processEnvironment: { PATH: "/usr/bin" },
        fileSystem: makeTestFileSystem({
          "/rb/runbook.mdx": [
            '<CloudLogin id="cloud" account="111111111111" detect={false} />',
            '<Run id="deploy" command="deploy" envFrom={["cloud"]} />',
          ].join("\n\n"),
        }),
        spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
        providers: fakeCredentialProviders({ cloud: script }),
        ...options,
      },
      use,
    )
  const signInCloud = (rb: EnvSession) =>
    Effect.gen(function* () {
      yield* rb.until("cloud", "SignedOut")
      yield* rb.act("cloud", {
        _tag: "SignIn",
        method: "token",
        fields: { token: Redacted.make(TOKEN) },
      })
      return yield* rb.until("cloud", "Ready")
    })

  it("signs a block in, and a run gets the values the block declares", async () => {
    const env = await withCloud((rb) =>
      Effect.gen(function* () {
        yield* signInCloud(rb)
        yield* rb.run("deploy")
        const given = rb.envOf("deploy")
        yield* rb.close
        return given
      }),
    )
    expect(env).toEqual({ PATH: "/usr/bin", CLOUD_TOKEN: TOKEN, CLOUD_ACCOUNT: "111111111111" })
  })

  it("keeps a refreshable login Ready through its last 5 minutes, its expiry moved later", async () => {
    const minute = 60_000
    const at = (minutes: number) => DateTime.makeUnsafe(minutes * minute)
    const seen = await withCloud(
      (rb) =>
        Effect.gen(function* () {
          const signedIn = yield* signInCloud(rb)
          yield* TestClock.adjust(55 * minute)
          const refreshed = yield* Effect.race(
            rb.until("cloud", "Ready"),
            rb.until("cloud", "Expired"),
          )
          yield* TestClock.adjust(6 * minute)
          const status = yield* rb.status("cloud")
          const run = yield* Effect.exit(rb.run("deploy"))
          yield* rb.close
          return { signedIn, refreshed, status, run }
        }),
      { testClock: true },
    )
    expect(seen.signedIn).toMatchObject({ _tag: "Ready", identity: { expiresAt: at(60) } })
    expect(seen.refreshed).toMatchObject({ _tag: "Ready", identity: { expiresAt: at(115) } })
    expect(seen.status).toEqual(DONE)
    expect(Exit.isSuccess(seen.run) && seen.run.value).toEqual(DONE)
  })
})

const openFake = async (_reach?: unknown, script: FakeScript = FAKE_SCRIPT) => {
  const fs = testFileSystem({}, ["/home/contract"])
  return {
    layer: Layer.merge(
      fakeCredentialProviders({ fake: script }),
      Layer.succeed(FileSystem, fs),
    ).pipe(Layer.provide(Layer.succeed(FileSystem, fs))),
    provider: "fake",
    config: config({ HOME: "/home/contract" }),
    release: async () => {},
  }
}

credentialProviderContract("the fake, in memory", {
  scenarios: FAKE_SCENARIOS,
  open: openFake,
  clock: onQuickClock,
})

const REACHING_SCRIPT: FakeScript = {
  ...FAKE_SCRIPT,
  reach: { level: "account", refused: { "222222222222": "needsMfa" }, idPattern: "^[0-9]{12}$" },
  choices: { region: [{ value: "eu", label: "Europe" }] },
}
credentialProviderContract("the fake, in memory, with a level that checks targets", {
  scenarios: {
    ...FAKE_SCENARIOS,
    reach: { level: "account", id: "111111111111", notAnId: "not an account id" },
  },
  open: (reach) => openFake(reach, REACHING_SCRIPT),
  clock: onQuickClock,
})

const fakeAccount = FAKE_SCENARIOS.account
if (fakeAccount?.pinMismatch === undefined || fakeAccount.requirementNotMet === undefined)
  throw new Error("The fake's scenarios hold its account cases, pins and requirements too.")
credentialProviderContract("the fake, in memory, with no requirementNotMet scenario", {
  scenarios: {
    ...FAKE_SCENARIOS,
    account: {
      signIn: fakeAccount.signIn,
      pinMismatch: fakeAccount.pinMismatch,
      expired: fakeAccount.expired,
      secretNames: fakeAccount.secretNames,
    },
  },
  open: openFake,
  clock: onQuickClock,
})

credentialProviderContract("the fake, in memory, with no pinMismatch scenario", {
  scenarios: {
    ...FAKE_SCENARIOS,
    account: {
      signIn: fakeAccount.signIn,
      requirementNotMet: fakeAccount.requirementNotMet,
      expired: fakeAccount.expired,
      secretNames: fakeAccount.secretNames,
    },
  },
  open: openFake,
  clock: onQuickClock,
})
