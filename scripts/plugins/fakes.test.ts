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
    }).pipe(Layer.provide(Layer.succeed(FileSystem, testFileSystem({}, [stateDir])))),
  }
  try {
    const answered = await Effect.runPromise(
      Effect.gen(function* () {
        const real = Context.get(yield* Layer.build(layers.real), PluginProcess)
        const fake = Context.get(yield* Layer.build(layers.fake), PluginProcess)
        const openOn = (processes: typeof real, settings: Variables) =>
          processes.open(PROTOCOL, pin.name, environment, (fields) => ({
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
      const clouds = fakes.azure.settings?.["cloud"] ?? []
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
