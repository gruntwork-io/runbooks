import { describe, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Effect, Layer, Option, Redacted, Schema, type Scope, Stream } from "effect"
import * as blocks from "@runbooks/blocks"
import * as fakes from "@runbooks/blocks/fakes"
import type { NestedReference } from "@runbooks/blocks-core/contract"
import { fakeCredentialPlugin, type FakeScript } from "@runbooks/core/credential/fake"
import { memoryPluginProcess } from "@runbooks/core/plugin/memory"
import {
  type ConfigureFields,
  type Method,
  type PluginEntry,
  PluginProcess,
  type PluginProtocol,
  type PluginRemoteError,
  type PluginSession,
  type StreamMethod,
} from "@runbooks/core/plugin/transport"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { refusalRows } from "@runbooks/core/test-utils/refusalRows"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  BIN_DIR,
  CASE_PATH,
  credentialPins,
  offlinePath,
  PINNED,
  pinnedPlugin,
  PLATFORM,
} from "@runbooks/platform-node/credential/offline"
import { nodePluginProcess } from "@runbooks/platform-node/layers/NodePluginProcess"

const CLOSED_PORT = "http://127.0.0.1:9"
const SIGN_IN_LIMIT_MILLIS = 3_000
const TEST_MILLIS = 120_000

type Sent = ConfigureFields & { readonly [field: string]: unknown }
const SentAsItIs = Schema.Unknown as unknown as Schema.Codec<Sent, unknown>
const Any = Schema.Unknown as unknown as Schema.Codec<unknown, unknown>

const method = (name: string, timeoutMillis = 20_000): Method<unknown, unknown> => ({
  name,
  params: Any,
  result: Any,
  timeoutMillis,
})
const CONFIGURE: Method<Sent, unknown> = {
  name: "configure",
  params: SentAsItIs,
  result: Any,
  timeoutMillis: 20_000,
}
const SIGN_IN: StreamMethod<unknown, unknown, unknown> = {
  ...method("signIn", SIGN_IN_LIMIT_MILLIS),
  notification: { method: "signIn.prompt", params: Any },
}
const OTHERS = [
  "detect",
  "targets",
  "select",
  "reach",
  "signInTo",
  "choices",
  "env",
  "signOut",
  "nope",
  "no pe",
].map((name) => method(name))
const PROTOCOL: PluginProtocol<string, Sent, unknown> = {
  kind: "credential",
  errorKinds: [],
  configure: CONFIGURE,
  methods: [SIGN_IN, ...OTHERS],
}
/** A plugin answers a `detect` that waits just before the limit it was told of. */
const IMPATIENT: typeof PROTOCOL = {
  ...PROTOCOL,
  methods: [SIGN_IN, method("detect", SIGN_IN_LIMIT_MILLIS)],
}

type Session = PluginSession<string, unknown>
type Variables = { readonly [name: string]: string }
type Answer = { readonly kind?: string; readonly message?: string }

interface Request {
  readonly method: string
  readonly params: unknown
}

interface Offered {
  readonly methods: ReadonlyArray<{
    readonly name: string
    readonly fields: ReadonlyArray<{
      readonly name: string
      readonly required: boolean
      readonly secret: boolean
    }>
  }>
  readonly levels: Parameters<typeof refusalRows>[0]["levels"]
  readonly sources: ReadonlyArray<string>
  readonly requirements: ReadonlyArray<string>
  readonly names: ReadonlyArray<string>
  readonly choiceLists?: ReadonlyArray<string>
}

const answerOf = <E, R>(asked: Effect.Effect<unknown, E, R>): Effect.Effect<Answer, E, R> =>
  asked.pipe(
    Effect.map((): Answer => ({})),
    Effect.catch((error): Effect.Effect<Answer, E> => {
      const refused = error as Partial<PluginRemoteError<string>>
      return refused._tag === "PluginRemoteError" &&
        refused.rawKind !== undefined &&
        refused.message !== undefined
        ? Effect.succeed({ kind: refused.rawKind, message: refused.message })
        : Effect.fail(error)
    }),
  )

const ask = (session: Session, { method: name, params }: Request) => {
  const asked: Effect.Effect<unknown, unknown> =
    name === SIGN_IN.name
      ? Stream.runDrain(session.stream(SIGN_IN, params))
      : session.call(method(name), params)
  return answerOf(asked)
}

/** A login or the network decides between two answers that both took the request. */
const agree = (real: Answer, fake: Answer): boolean =>
  real.kind === "invalidParams" ||
  fake.kind === "invalidParams" ||
  (real.kind !== undefined && real.kind === fake.kind)
    ? real.kind === fake.kind && real.message === fake.message
    : true

interface Both {
  readonly real: Session
  readonly fake: Session
}

interface Sides {
  readonly open: (settings?: Variables) => Effect.Effect<Both, unknown, Scope.Scope>
  readonly openAnswers: (
    settings: Variables,
  ) => Effect.Effect<{ readonly real: Answer; readonly fake: Answer }, unknown>
}

const HOME_FILES: Variables = {
  ".aws/config":
    "[profile fake-dev]\naws_access_key_id = contract-test-key\naws_secret_access_key = contract-test-secret\n",
  ".config/gcloud/configurations/config_default": "[core]\n",
  ".config/gcloud/configurations/config_dev": "[core]\n",
  ".config/gcloud/configurations/config_production": "[core]\n",
}

const withBoth = async <A>(
  pin: PluginEntry,
  variables: Variables,
  check: (sides: Sides) => Effect.Effect<A, unknown, Scope.Scope>,
  fakeFiles: Variables = {},
  protocol = PROTOCOL,
): Promise<A> => {
  pinnedPlugin(pin)
  const script = (fakes as { readonly [plugin: string]: FakeScript })[pin.name]
  if (script === undefined) throw new Error(`The ${pin.name} plugin has no fake.`)
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-fakes-")))
  const stateDir = path.join(root, "state")
  mkdirSync(stateDir, { mode: 0o700 })
  const home = path.join(root, "home")
  for (const [file, text] of Object.entries(HOME_FILES)) {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true })
    writeFileSync(path.join(home, file), text)
  }
  const traps = path.join(root, "traps")
  const started = path.join(root, "started")
  mkdirSync(traps)
  for (const name of ["aws", "az", "gcloud"]) {
    writeFileSync(path.join(traps, name), `#!/bin/sh\necho ${name} >> "${started}"\nexit 1\n`)
    chmodSync(path.join(traps, name), 0o755)
  }
  const dirs = offlinePath(pin.name, root).split(path.delimiter)
  dirs.splice(dirs.length - CASE_PATH.length, 0, traps)
  const environment = Object.fromEntries(
    Object.entries({ PATH: dirs.join(path.delimiter), HOME: home, ...variables }).map(
      ([name, value]) => [name, Redacted.make(value)],
    ),
  )
  const layers = {
    real: nodePluginProcess({
      binDir: BIN_DIR,
      runDir: path.join(root, "run"),
      platform: PLATFORM,
      plugins: [pin],
      caller: "runbooks/test",
      whenMissing: "run just fetch-plugins",
    }),
    fake: memoryPluginProcess("runbooks/test", {
      [`credential/${pin.name}`]: fakeCredentialPlugin(() => script),
    }).pipe(Layer.provide(Layer.succeed(FileSystem, testFileSystem({ ...fakeFiles }, [stateDir])))),
  }
  try {
    const answered = await Effect.runPromise(
      Effect.gen(function* () {
        const real = Context.get(yield* Layer.build(layers.real), PluginProcess)
        const fake = Context.get(yield* Layer.build(layers.fake), PluginProcess)
        const openOn = (processes: typeof real, settings: Variables) =>
          processes.open(protocol, pin.name, environment, (fields) => ({
            ...fields,
            stateDir,
            proxy: CLOSED_PORT,
            settings,
          }))
        return yield* check({
          open: (settings = {}) =>
            Effect.all({ real: openOn(real, settings), fake: openOn(fake, settings) }),
          openAnswers: (settings) =>
            Effect.scoped(
              Effect.all({
                real: answerOf(openOn(real, settings)),
                fake: answerOf(openOn(fake, settings)),
              }),
            ),
        })
      }).pipe(Effect.scoped),
    )
    expect(existsSync(started) ? "a real CLI was looked for" : "none").toBe("none")
    return answered
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const GUID = "00000000-0000-0000-0000-000000000002"
const START_URL = "https://example.awsapps.com/start"

const FILLED: Variables = { ssoStartUrl: START_URL, profile: "fake-dev" }

const region = (length: number) => `us-${"a".repeat(length - 5)}-1`
const url = (bytes: number) => `https://${"a".repeat(bytes - "https://".length)}`
const domain = (label: number) => `${"a".repeat(label)}.example.com`

const VALUES: ReadonlyArray<string> = [
  "",
  "   ",
  `a "quoted" 'word'`,
  "two\nlines",
  ...["\u0085", "\ufeff", "\u202e"].flatMap((hidden) => [
    `${hidden}name`,
    `na${hidden}me`,
    `name${hidden}`,
  ]),
  String.fromCodePoint(0x09be, 0x0bbe, 0x0d3e, 0x0cc2, 0x0dcf),
  String.fromCodePoint(0x115f, 0x1160, 0x3164, 0xffa0),
  String.fromCodePoint(0x0301, 0x034f, 0x0001, 0x007f, 0x00a0, 0x00ad, 0x1680, 0x200b, 0x2028),
  String.fromCodePoint(0x3000, 0xe000, 0xf0000, 0x0378, 0xfffe, 0xe0001, 0xe0100, 0x10ffff),
  String.fromCodePoint(0x0600, 0x0605, 0x06dd, 0x070f, 0xff9e, 0xff9f, 0x65e5, 0x1f600, 0x0905),
  `a${String.fromCodePoint(0x09be)}b`,
  `a"b\\c\nd\re\tf\0g'h`,
  `it's a "b"\n`,
  "ab\u202e",
  String.fromCodePoint(0x1f600).repeat(65),
  ...[20, 21, 32, 33, 63, 64, 65, 257].map((length) => "a".repeat(length)),
  ...[32, 33, 63, 64].map(region),
  ...[2048, 2049].map(url),
  ...[11, 12, 13].map((digits) => "1".repeat(digits)),
  "us-east-1",
  "US-EAST-1",
  "us_east_1",
  "1us-east-1",
  "us-east-a",
  "us-central1-",
  "PROD_",
  "PROD",
  "prod_",
  "_PROD_",
  "1PROD_",
  "https://",
  "http://example.awsapps.com/start",
  "https://a b",
  START_URL,
  GUID,
  "0000000A-0000-0000-0000-00000000000A",
  "contoso.onmicrosoft.com",
  "contoso",
  domain(63),
  domain(64),
  ...[61, 62].map((last) => `${`${"a".repeat(63)}.`.repeat(3)}${"a".repeat(last)}`),
]

const detecting = (
  sources: ReadonlyArray<unknown>,
  pins: object = {},
  requirements: ReadonlyArray<unknown> = [],
): Request => ({ method: "detect", params: { sources, pins, requirements } })

const signingIn = (
  name: string,
  fields: object,
  pins: object = {},
  requirements: ReadonlyArray<unknown> = [],
): Request => ({ method: "signIn", params: { method: name, fields, pins, requirements } })

const hardRequests = (offered: Offered): ReadonlyArray<Request> => {
  const levels = offered.levels.map((level) => level.name)
  const inEveryLevel = (value: string) => Object.fromEntries(levels.map((level) => [level, value]))
  const requests: Array<Request> = [
    { method: "env", params: {} },
    { method: "signOut", params: {} },
    ...offered.sources.map((name) => detecting([{ kind: "named", name }])),
  ]
  for (const value of VALUES) {
    requests.push(
      ...levels.map((level) => detecting([], { [level]: value })),
      detecting([{ kind: "env", prefix: value }]),
      detecting([{ kind: "named", name: value }]),
    )
    for (const { name, fields } of offered.methods) {
      const required = Object.fromEntries(
        fields
          .filter((field) => field.required)
          .map((field) => [field.name, FILLED[field.name] ?? GUID]),
      )
      requests.push(
        ...fields
          .filter((field) => !field.secret)
          .map((field) => signingIn(name, { ...required, [field.name]: value })),
      )
    }
  }
  for (const count of [2, 12]) {
    const many = Array.from({ length: count }, (_, at) => at)
    const prefixes = many.map((at) => ({ kind: "env", prefix: `bad${at}` }))
    const names = many.map((at) => ({ kind: "named", name: `bad${at}` }))
    const roles = [{ kind: "roles", roles: many.map(() => ({ role: "" })) }]
    const kinds = many.map((at) => ({ kind: "scopes", scopes: [`bad${at}`] }))
    requests.push(
      detecting([...prefixes, ...names]),
      detecting([...names, ...prefixes], inEveryLevel("not an id"), roles),
      detecting(prefixes, inEveryLevel(""), [...roles, ...kinds]),
      detecting([], inEveryLevel("a".repeat(257)), kinds),
    )
    for (const { name, fields } of offered.methods) {
      const every = Object.fromEntries(
        fields.filter((field) => !field.secret).map((field) => [field.name, "not valid"]),
      )
      requests.push(
        signingIn(name, Object.fromEntries(many.map((at) => [`bad${at}`, "1"]))),
        signingIn(name, every, inEveryLevel("not an id"), roles),
        signingIn(name, every, inEveryLevel(""), [...roles, ...kinds]),
        signingIn(name, {}, {}, kinds),
      )
    }
  }
  return requests
}

const listRequests = (offered: Offered): ReadonlyArray<Request> =>
  [...(offered.choiceLists ?? []), "nope", "a".repeat(65)].map((list) => ({
    method: "choices",
    params: { list },
  }))

const SETTINGS = ["defaultRegion", "defaultZone", "cloud"]

const unknownSettings = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, at) => [`bad${at}`, "not valid"]))

const hardSettings = (takes: ReadonlyArray<string>): ReadonlyArray<Variables> => {
  const every = (value: string) => Object.fromEntries(SETTINGS.map((name) => [name, value]))
  return [
    ...SETTINGS.map((setting) => ({ [setting]: "x" })),
    ...takes.flatMap((setting) => VALUES.map((value) => ({ [setting]: value }))),
    ...[2, 12].flatMap((count) => [
      unknownSettings(count),
      { ...unknownSettings(count), ...every("!") },
    ]),
    Object.fromEntries(takes.map((name) => [name, "!"])),
  ]
}

interface MayDiffer extends Request {
  readonly plugin: string
  readonly environment?: Variables
  readonly reason: string
}

const MAY_DIFFER: ReadonlyArray<MayDiffer> = [
  {
    plugin: "google",
    ...signingIn("service_account", { key: "not a service account key" }),
    reason: "the fake takes any text as a key, as its logins are not JSON",
  },
  {
    plugin: "google",
    environment: { GOOGLE_APPLICATION_CREDENTIALS: "relative" },
    ...detecting([{ kind: "env" }]),
    reason: "the fake doesn't read GOOGLE_APPLICATION_CREDENTIALS",
  },
  {
    plugin: "google",
    environment: { CLOUDSDK_CONFIG: "relative" },
    ...signingIn("gcloud", {}),
    reason: "the fake has no gcloud folder to find, so it takes a relative CLOUDSDK_CONFIG",
  },
]

interface LeftOut {
  readonly plugin: keyof typeof fakes
  readonly names: ReadonlyArray<string>
  readonly reason: string
}

const FAKE_LEAVES_OUT: ReadonlyArray<LeftOut> = [
  {
    plugin: "azure",
    names: [
      "ARM_CLIENT_CERTIFICATE_PATH",
      "ARM_OIDC_REQUEST_TOKEN",
      "ARM_OIDC_REQUEST_URL",
      "ARM_OIDC_TOKEN",
      "ARM_OIDC_TOKEN_FILE_PATH",
      "ARM_USE_CLI",
      "ARM_USE_OIDC",
      "AZURE_CLIENT_CERTIFICATE_PATH",
      "AZURE_CLIENT_SECRET",
      "AZURE_CONFIG_DIR",
      "AZURE_EXTENSION_DIR",
      "AZURE_FEDERATED_TOKEN_FILE",
    ],
    reason:
      "the fake gives a client secret under its ARM_ name alone, and no value under the names for az, a certificate or OIDC",
  },
  {
    plugin: "google",
    names: ["GCLOUD_PROJECT"],
    reason: "the fake only reads it, from the environment",
  },
]

const described = (configured: unknown) => {
  const { methods, levels, sources, requirements, choiceLists } = JSON.parse(
    JSON.stringify(configured, (key, value: unknown) =>
      key === "choices" || key === "unavailable" ? undefined : value,
    ),
  ) as Offered
  return { methods, levels, sources, requirements, choiceLists }
}

const credentialBlock = (plugin: string) => {
  const found = Object.values(blocks).find(
    (block) => "provider" in block && block.provider === plugin,
  )
  if (found === undefined || !("envNames" in found)) throw new Error(`No block uses ${plugin}.`)
  return found
}

const pins = await credentialPins()

it("has a fake for each plugin the lock pins, and a plugin for each fake", () => {
  expect(Object.keys(fakes).sort()).toEqual(pins.map((pin) => pin.name).sort())
})

for (const pin of PINNED ? pins : []) {
  describe(`the pinned ${pin.name} plugin and its fake`, () => {
    it(
      "offer the same sign-ins, set only names the block keeps, and refuse alike",
      async () => {
        const block = credentialBlock(pin.name)
        const props = Schema.decodeUnknownSync(block.props as Schema.Codec<unknown, unknown>)({
          title: "Sign in",
        })
        const outputs = (block.outputs as (p: unknown) => object)(props)
        const kept = new Set([...block.envNames, ...Object.keys(outputs)])
        const differences = await withBoth(pin, {}, ({ open, openAnswers }) =>
          Effect.gen(function* () {
            const { real, fake } = yield* open()
            const offered = real.configured as Offered
            expect({ plugin: pin.name, ...described(fake.configured) }).toEqual({
              plugin: pin.name,
              ...described(offered),
            })
            const notKept = offered.names.filter((name) => !kept.has(name))
            expect({ plugin: pin.name, notKept }).toEqual({ plugin: pin.name, notKept: [] })
            const pluginNames = new Set(offered.names)
            const faked = new Set((fake.configured as Offered).names)
            const onlyTheFake = [...faked].filter((name) => !pluginNames.has(name))
            const leftOut = [...pluginNames].filter((name) => !faked.has(name)).sort()
            const listedOut =
              FAKE_LEAVES_OUT.find((entry) => entry.plugin === pin.name)?.names ?? []
            expect({ plugin: pin.name, onlyTheFake, leftOut }).toEqual({
              plugin: pin.name,
              onlyTheFake: [],
              leftOut: [...listedOut].sort(),
            })

            const listed = new Set(
              MAY_DIFFER.filter((entry) => entry.plugin === pin.name && !entry.environment).map(
                ({ method: name, params }) => JSON.stringify({ method: name, params }),
              ),
            )
            const compare = (request: Request) =>
              Effect.map(
                Effect.all({ real: ask(real, request), fake: ask(fake, request) }),
                (answers) => ({ request, ...answers }),
              )
            // One at a time and first: a fake that has signed in answers these differently.
            const shared = yield* Effect.forEach(
              [...refusalRows(offered, ""), ...listRequests(offered)],
              ({ method: name, params }) => compare({ method: name, params }),
            )
            const hard = yield* Effect.forEach(
              hardRequests(offered).filter((request) => !listed.has(JSON.stringify(request))),
              compare,
              { concurrency: 16 },
            )
            const refused = yield* openAnswers(unknownSettings(1))
            const takes = SETTINGS.filter((name) => refused.real.message?.includes(name))
            expect(takes).not.toEqual([])
            const settings = yield* Effect.forEach(
              hardSettings(takes),
              (given) =>
                Effect.map(openAnswers(given), (answers) => ({
                  request: { method: "configure", params: { settings: given } },
                  ...answers,
                })),
              { concurrency: 8 },
            )
            return [...shared, ...hard, ...settings]
              .filter((asked) => !agree(asked.real, asked.fake))
              .map((asked) => ({ plugin: pin.name, ...asked }))
          }),
        )
        expect(differences.slice(0, 5)).toEqual([])
      },
      TEST_MILLIS,
    )

    it(
      "differ where the list says they may",
      async () => {
        for (const entry of MAY_DIFFER.filter(({ plugin }) => plugin === pin.name)) {
          const answers = await withBoth(pin, entry.environment ?? {}, ({ open }) =>
            Effect.flatMap(open(), ({ real, fake }) =>
              Effect.all({ real: ask(real, entry), fake: ask(fake, entry) }),
            ),
          )
          expect([entry.reason, agree(answers.real, answers.fake)]).toEqual([entry.reason, false])
        }
      },
      TEST_MILLIS,
    )
  })
}

const pinNamed = (name: string): PluginEntry => {
  const pin = pins.find((entry) => entry.name === name)
  if (pin === undefined) throw new Error(`The lock pins no ${name} plugin.`)
  return pin
}

describe.if(PINNED)("what a block copies from its plugin", () => {
  it(
    "has the cloud names the Azure plugin takes, spelled as it takes them",
    async () => {
      const refused = fakes.azure.configure?.({ cloud: "nowhere" }, {}, fakes.azure.methods)
      const clouds =
        typeof refused === "string"
          ? (/must be (.+), not/.exec(refused)?.[1]?.split(" or ") ?? [])
          : []
      expect(clouds.length).toBeGreaterThan(0)
      const spellings = clouds.flatMap((cloud) => [
        cloud.toUpperCase(),
        `${cloud.slice(0, 1).toUpperCase()}${cloud.slice(1)}`,
        ` ${cloud}`,
        `${cloud} `,
      ])
      const answered = await withBoth(pinNamed("azure"), {}, ({ openAnswers }) =>
        Effect.forEach([...clouds, ...spellings], (cloud) =>
          Effect.map(openAnswers({ cloud }), ({ real, fake }) => [cloud, real.kind, fake.kind]),
        ),
      )
      expect(answered).toEqual([
        ...clouds.map((cloud) => [cloud, undefined, undefined]),
        ...spellings.map((cloud) => [cloud, "invalidParams", "invalidParams"]),
      ])
    },
    TEST_MILLIS,
  )

  it(
    "has the scopes the Google plugin asks for when a block requires none",
    async () => {
      const block = blocks.GoogleAuth
      const hint = block
        .instruction(Schema.decodeUnknownSync(block.props)({ title: "Sign in" }))
        .flatMap((step) => (step.kind === "text" ? step.markdown.split("\n") : []))
        .find((line) => line.startsWith("- Scopes: "))
        ?.replaceAll("`", "")
      const pin = pinNamed("google")
      const asked = await withBoth(pin, {}, ({ open }) =>
        Effect.gen(function* () {
          const { real } = yield* open()
          const { method: name, fields } = pinnedPlugin(pin).scenarios.waitingSignIn
          const first = yield* Stream.runHead(real.stream(SIGN_IN, signingIn(name, fields).params))
          return Option.getOrThrow(first)
        }),
      )
      const prompt = Schema.decodeUnknownSync(
        Schema.Struct({ params: Schema.Struct({ url: Schema.String }) }),
      )(asked)
      const scopes = new URL(prompt.params.url).searchParams.get("scope")?.split(" ")
      expect(`- Scopes: ${scopes?.join(",")}`).toBe(hint ?? "no line of scopes")
    },
    TEST_MILLIS,
  )
})

const NOTHING_FOUND = "nothing found"

const TOOK_IT = [
  /^(signed in|waits)$/,
  /^refused as (network|timedOut): /,
  // The stand-in `az` answers `{}` to what it doesn't know, once the plugin has the login's copy.
  /^refused as internal: az account get-access-token printed something other than/,
]

const detectedFrom = (session: Session, values: Variables) =>
  session
    .call(method("detect", SIGN_IN_LIMIT_MILLIS), {
      sources: [{ kind: "values", from: "mint", values }],
      pins: {},
      requirements: [],
    })
    .pipe(
      Effect.map((result) => ((result as { found: boolean }).found ? "signed in" : NOTHING_FOUND)),
      Effect.catch((error) => {
        const { _tag, rawKind, message } = error as Partial<PluginRemoteError<string>>
        if ((_tag as string) === "PluginTimedOut") return Effect.succeed("waits")
        return _tag === "PluginRemoteError"
          ? Effect.succeed(`refused as ${rawKind}: ${message}`)
          : Effect.fail(error)
      }),
    )

const GUID_A = "00000000-0000-0000-0000-00000000c11e"
const GUID_B = "00000000-0000-0000-0000-00000000e4a4"

/** Made up, of the shape a plugin takes, with the files in `folder`. */
const madeUp = (folder: string): Variables => {
  const file = (name: string) => path.join(folder, name)
  return {
    AWS_ACCESS_KEY_ID: "AKIAMADEUPMADEUPMADE",
    AWS_ACCOUNT_ID: "000000000000",
    AWS_ACCOUNT_NAME: "made-up-account",
    AWS_AUTH_TYPE: "credentials",
    AWS_CREDENTIAL_EXPIRATION: "2099-01-01T00:00:00Z",
    AWS_DEFAULT_PROFILE: "made-up",
    AWS_DEFAULT_REGION: "us-east-1",
    AWS_PRINCIPAL_ARN: "arn:aws:iam::000000000000:user/made-up",
    AWS_PROFILE: "made-up",
    AWS_REGION: "us-east-1",
    AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/made-up",
    AWS_ROLE_NAME: "made-up",
    AWS_ROLE_SESSION_NAME: "made-up",
    AWS_SECRET_ACCESS_KEY: "made-up-secret",
    AWS_SECURITY_TOKEN: "made-up-token",
    AWS_SESSION_TOKEN: "made-up-token",
    AWS_WEB_IDENTITY_TOKEN_FILE: file("token"),
    CLOUDSDK_ACTIVE_CONFIG_NAME: "default",
    CLOUDSDK_AUTH_ACCESS_TOKEN: "made-up-token",
    CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: file("token"),
    CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: file("key.json"),
    CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT: "made-up@made-up.iam.gserviceaccount.com",
    CLOUDSDK_COMPUTE_REGION: "us-central1",
    CLOUDSDK_COMPUTE_ZONE: "us-central1-a",
    CLOUDSDK_CORE_ACCOUNT: "made-up@example.com",
    CLOUDSDK_CORE_PROJECT: "made-up-project",
    GCLOUD_KEYFILE_JSON: file("key.json"),
    GCLOUD_PROJECT: "made-up-project",
    GOOGLE_APPLICATION_CREDENTIALS: file("key.json"),
    GOOGLE_AUTH_TYPE: "service_account",
    GOOGLE_BACKEND_CREDENTIALS: file("key.json"),
    GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT: "made-up@made-up.iam.gserviceaccount.com",
    GOOGLE_CLOUD_KEYFILE_JSON: file("key.json"),
    GOOGLE_CLOUD_PROJECT: "made-up-project",
    GOOGLE_CLOUD_PROJECT_NAME: "Made up",
    GOOGLE_CLOUD_REGION: "us-central1",
    GOOGLE_CREDENTIALS:
      '{"type":"authorized_user","client_id":"a","client_secret":"b","refresh_token":"c"}',
    GOOGLE_IMPERSONATE_SERVICE_ACCOUNT: "made-up@made-up.iam.gserviceaccount.com",
    GOOGLE_OAUTH_ACCESS_TOKEN: "made-up-token",
    GOOGLE_PROJECT: "made-up-project",
    GOOGLE_REGION: "us-central1",
    GOOGLE_ZONE: "us-central1-a",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "made-up-token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.com/token",
    ARM_ACCESS_KEY: "made-up-key",
    ARM_CLIENT_CERTIFICATE: "made-up-certificate",
    ARM_CLIENT_CERTIFICATE_PASSWORD: "made-up-password",
    ARM_CLIENT_CERTIFICATE_PATH: file("cert.pem"),
    ARM_CLIENT_ID: GUID_A,
    ARM_CLIENT_SECRET: "made-up-secret",
    ARM_CLIENT_SECRET_FILE_PATH: file("token"),
    ARM_ENVIRONMENT: "public",
    ARM_OIDC_REQUEST_TOKEN: "made-up-token",
    ARM_OIDC_REQUEST_URL: "https://example.com/token",
    ARM_OIDC_TOKEN: "made-up-token",
    ARM_OIDC_TOKEN_FILE_PATH: file("token"),
    ARM_SAS_TOKEN: "made-up-token",
    ARM_SUBSCRIPTION_ID: GUID_B,
    ARM_TENANT_ID: GUID_B,
    ARM_USE_AKS_WORKLOAD_IDENTITY: "true",
    ARM_USE_CLI: "true",
    ARM_USE_MSI: "true",
    ARM_USE_OIDC: "true",
    AZURE_AUTH_TYPE: "cli",
    AZURE_CLIENT_CERTIFICATE_PASSWORD: "made-up-password",
    AZURE_CLIENT_CERTIFICATE_PATH: file("cert.pem"),
    AZURE_CLIENT_ID: GUID_A,
    AZURE_CLIENT_SECRET: "made-up-secret",
    AZURE_CONFIG_DIR: file("azure"),
    AZURE_EXTENSION_DIR: file("azure"),
    AZURE_FEDERATED_TOKEN_FILE: file("token"),
    AZURE_PRINCIPAL_NAME: "made-up@example.com",
    AZURE_PRINCIPAL_OBJECT_ID: GUID_A,
    AZURE_PRINCIPAL_TYPE: "user",
    AZURE_SUBSCRIPTION_ID: GUID_B,
    AZURE_SUBSCRIPTION_NAME: "Made up",
    AZURE_TENANT_ID: GUID_B,
    AZURE_TENANT_NAME: "Made up",
  }
}

const FAKE_KEY_FILE = "/fake-keys/key.json"

const OF_THE_FAKE: Variables = {
  AWS_ACCESS_KEY_ID: "ASIAFAKE0001",
  AWS_SECRET_ACCESS_KEY: "fake-aws-role-0001",
  GOOGLE_APPLICATION_CREDENTIALS: FAKE_KEY_FILE,
  GOOGLE_CREDENTIALS: "fake-google-key-0001",
  GOOGLE_OAUTH_ACCESS_TOKEN: "fake-google-access-0001",
  CLOUDSDK_AUTH_ACCESS_TOKEN: "fake-google-access-0001",
  ARM_CLIENT_ID: "00000000-0000-0000-0000-0000000a9901",
  ARM_TENANT_ID: "00000000-0000-0000-0000-0000000c0501",
  ARM_CLIENT_SECRET: "fake-azure-secret-0001",
}

const setsOf = (plugin: string) => {
  const block = credentialBlock(plugin)
  const props = Schema.decodeUnknownSync(block.props as Schema.Codec<unknown, unknown>)({
    title: "Sign in",
  })
  const reference = (
    block.references as unknown as {
      readonly detectCredentials: NestedReference<unknown, unknown>
    }
  ).detectCredentials
  const outputs = (block.outputs as (p: unknown) => object)(props)
  return {
    sets: reference.needsOneOf?.(props) ?? [],
    known: [...block.envNames, ...Object.keys(outputs)],
  }
}

const picked = (values: Variables, names: ReadonlyArray<string>): Variables =>
  Object.fromEntries(
    names.map((name) => {
      const value = values[name]
      if (value === undefined) throw new Error(`The test makes up no value for ${name}.`)
      return [name, value]
    }),
  )

describe.if(PINNED)("the names a block says its sign-in needs from another block", () => {
  for (const pin of pins) {
    it(
      `are what the ${pin.name} plugin takes, no more and no less`,
      async () => {
        const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-needs-")))
        const values = madeUp(folder)
        writeFileSync(path.join(folder, "token"), "made-up-token")
        writeFileSync(path.join(folder, "key.json"), values["GOOGLE_CREDENTIALS"] ?? "")
        writeFileSync(
          path.join(folder, "cert.pem"),
          "-----BEGIN CERTIFICATE-----\nbWFkZSB1cA==\n-----END CERTIFICATE-----\n",
        )
        mkdirSync(path.join(folder, "azure"))
        writeFileSync(path.join(folder, "azure", "azureProfile.json"), '{"subscriptions":[]}')
        const { sets, known } = setsOf(pin.name)
        expect(sets.length).toBeGreaterThan(0)
        const whole = (names: ReadonlyArray<string>) =>
          sets.some((set) => set.every((name) => names.includes(name)))
        const oneShort = sets.flatMap((set) =>
          set.map((left) => set.filter((name) => name !== left)).filter((names) => !whole(names)),
        )
        try {
          await withBoth(
            pin,
            {},
            ({ open }) =>
              Effect.gen(function* () {
                const { real, fake } = yield* open()
                const offered = (real.configured as Offered).names
                const fakeSets = (fake.configured as Offered).names
                const everyName = [...new Set([...offered, ...known, ...sets.flat()])]
                const asked = (names: ReadonlyArray<string>) =>
                  Effect.scoped(
                    Effect.flatMap(open(), (sides) =>
                      Effect.map(detectedFrom(sides.real, picked(values, names)), (answer) => ({
                        plugin: pin.name,
                        given: names,
                        answer,
                      })),
                    ),
                  )
                const askedFake = (given: Variables) =>
                  Effect.scoped(
                    Effect.flatMap(open(), (sides) =>
                      Effect.map(detectedFrom(sides.fake, given), (answer) => ({
                        plugin: pin.name,
                        given: Object.keys(given),
                        answer,
                      })),
                    ),
                  )
                const atOnce = { concurrency: 8 }

                const taken = yield* Effect.forEach(sets, asked, atOnce)
                expect(
                  taken.filter(({ answer }) => !TOOK_IT.some((took) => took.test(answer))),
                ).toEqual([])

                const short = yield* Effect.forEach(oneShort, asked, atOnce)
                const shortInTheFake = yield* Effect.forEach(
                  oneShort,
                  (names) => askedFake(picked(values, names)),
                  atOnce,
                )
                expect(
                  [...short, ...shortInTheFake].filter(({ answer }) => answer !== NOTHING_FOUND),
                ).toEqual([])

                const outside = [0, -1].map((which) => {
                  const leftOut = new Set<string>(sets.map((set) => set.at(which) ?? ""))
                  return everyName.filter((name) => !leftOut.has(name))
                })
                const beyond = yield* Effect.forEach(outside, asked, atOnce)
                expect(
                  beyond
                    .filter(({ answer }) => answer !== NOTHING_FOUND)
                    .map((found) => ({
                      ...found,
                      leftOut: everyName.filter((name) => !found.given.includes(name)),
                    })),
                ).toEqual([])

                const readable = sets.filter((set) => set.every((name) => fakeSets.includes(name)))
                expect(readable.length).toBeGreaterThan(0)
                const inTheFake = yield* Effect.forEach(
                  readable,
                  (set) => askedFake(picked(OF_THE_FAKE, set)),
                  atOnce,
                )
                expect(inTheFake.filter(({ answer }) => answer !== "signed in")).toEqual([])
              }),
            { [FAKE_KEY_FILE]: JSON.stringify({ token: "fake-google-key-0001" }) },
            IMPATIENT,
          )
        } finally {
          rmSync(folder, { recursive: true, force: true })
        }
      },
      TEST_MILLIS,
    )
  }
})
