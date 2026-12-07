import { describe, expect, it } from "bun:test"
import { inspect } from "node:util"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask, endWithExitCode } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type {
  BlockView,
  DocumentView,
  EngineClient,
  SessionId,
  WatchMode,
} from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { saveRunbook } from "@runbooks/core/test-utils/saveRunbook"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential, asTask, statusOf } from "@runbooks/core/test-utils/views"
import { type AwsAuthProps, awsAuth, instruction, request } from "./block.ts"
import { AWS_FAKE } from "./fake.ts"

// AwsAuth's request and instruction from its props, then the block through
// the engine against the fake AWS provider, as a window drives it: the
// real parser and session, over an in-memory file system.
// The refusal texts that are the plugin's are copied from its source at
// runbooks-plugins 6cb860a: crates/credential-aws/src/{detect,identity,methods,plugin,profile,region,settings}.rs.

const RUNBOOK = "/rb/runbook.mdx"
const SECRET = "fake-aws-secret-0001"
/** The fake's role session keys: they come with role Admin, as `sts assume-role` keys do. */
const ROLE_SESSION = "fake-aws-role-0001"
/** The access key ids the fake gives a run of each: the keys signed in with, and a role session's. */
const KEY_ID = "AKIAFAKE0001"
const ROLE_KEY_ID = "ASIAFAKE0001"
const blockId = Schema.decodeSync(BlockId)
const TITLE = { title: "Sign in to AWS" }
/** Its props, decoded, with the title every AwsAuth must have. */
const props = (p: object) => Schema.decodeUnknownSync(awsAuth.props)({ ...TITLE, ...p })

describe("AwsAuth's request", () => {
  it("looks in the environment, opens Static Credentials, and fills in us-east-1, with no props but its title", () => {
    expect(request(props({}))).toEqual({
      detect: [{ kind: "env", prefix: Option.none() }],
      pins: {},
      requirements: [],
      settings: {},
      methods: Option.none(),
      defaultMethod: Option.some("credentials"),
      methodDefaults: {
        credentials: { defaultRegion: "us-east-1" },
        sso: { ssoRegion: "us-east-1", defaultRegion: "us-east-1" },
        profile: { defaultRegion: "us-east-1" },
      },
      methodLooks: expect.any(Object),
    })
  })

  it("names each method's button in today's words, Authenticate where it gives none", () => {
    const looks = request(props({})).methodLooks ?? {}
    expect(
      Object.fromEntries(Object.entries(looks).map(([method, look]) => [method, look.submit])),
    ).toEqual({ credentials: undefined, sso: "Sign in with SSO", profile: "Use Selected Profile" })
  })

  it("draws each tab with today's icon, and AWS SSO with a line saying what it does", () => {
    const drawn = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(
        Object.entries(looks ?? {}).map(([method, look]) => [
          method,
          [look.icon, look.description],
        ]),
      )
    expect(drawn(request(props({})).methodLooks)).toEqual({
      credentials: ["key-round", undefined],
      sso: [
        "external-link",
        "Click the button below to open AWS IAM Identity Center (formerly AWS SSO) in your browser. After authenticating, you'll be redirected back here.",
      ],
      profile: ["user", undefined],
    })
  })

  it("gives each field today's placeholder, and each tab's Default Region today's help and its picker", () => {
    const fieldsOf = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(Object.entries(looks ?? {}).map(([method, look]) => [method, look.fields]))
    const region = {
      defaultRegion: {
        placeholder: "Select region...",
        help: "This is the AWS region used by CLI commands that don't explicitly specify a region. This sets the `AWS_REGION` environment variable.",
        picker: expect.any(Object),
      },
    }
    expect(fieldsOf(request(props({})).methodLooks)).toEqual({
      credentials: {
        accessKeyId: { placeholder: "AKIAIOSFODNN7EXAMPLE" },
        secretAccessKey: { placeholder: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
        sessionToken: { placeholder: "For temporary credentials only" },
        ...region,
      },
      sso: { ssoStartUrl: { placeholder: "https://my-org.awsapps.com/start" }, ...region },
      profile: region,
    })
  })

  it("picks each tab's Default Region by code beside name, with no row that empties it", () => {
    const looks = request(props({})).methodLooks ?? {}
    const pickers = Object.values(looks).map((look) => look.fields?.["defaultRegion"])
    expect(pickers).toHaveLength(3)
    for (const region of pickers) {
      expect(region?.placeholder).toBe("Select region...")
      expect(region?.picker).toMatchObject({
        search: "Search regions...",
        noMatch: "No region found.",
      })
      expect(region?.picker).not.toHaveProperty("none")
    }
  })

  it("maps each prop: sources in order, pins, the region setting, the tab and the SSO fields", () => {
    const asked = request(
      props({
        detectCredentials: ["env", { env: { prefix: "PROD_" } }, { env: {} }, { block: "keys" }],
        ssoAccountId: "111111111111",
        ssoRoleName: "Admin",
        ssoStartUrl: "https://example.awsapps.com/start",
        ssoRegion: "eu-west-1",
        defaultRegion: "us-gov-west-1",
        defaultTab: "sso",
      }),
    )
    expect(asked.detect).toEqual([
      { kind: "env", prefix: Option.none() },
      { kind: "env", prefix: Option.some("PROD_") },
      { kind: "env", prefix: Option.none() },
      { kind: "outputs", from: blockId("keys") },
    ])
    expect(asked.pins).toEqual({ account: "111111111111", role: "Admin" })
    expect(asked.settings).toEqual({ defaultRegion: "us-gov-west-1" })
    expect(asked.defaultMethod).toEqual(Option.some("sso"))
    expect(asked.methodDefaults["sso"]).toEqual({
      ssoStartUrl: "https://example.awsapps.com/start",
      ssoRegion: "eu-west-1",
      defaultRegion: "us-gov-west-1",
    })
  })

  it("refuses a defaultTab that names no method, naming each it can, and takes one that reads a value", () => {
    expect(() => props({ defaultTab: "SSO" })).toThrow(
      'it is "credentials" (Static Credentials), "sso" (AWS SSO) or "profile" (Local Profile): the method the block opens on',
    )
    expect(props({ defaultTab: "{{ .inputs.Tab }}" }).defaultTab).toBe("{{ .inputs.Tab }}")
  })

  // A method's name is the runbook's own text, quoted back to its author.
  it("marks and cuts a method a runbook names that the block has no method for", () => {
    expect(() => props({ methods: ["sso", "ke\u202Ey"] })).toThrow(
      'it names "ke<U+202E>y", which the block has no method for',
    )
    expect(() => props({ methods: ["x".repeat(200_000)] })).toThrow(
      new RegExp(`^[^]{0,2000}$`, "u"),
    )
  })

  it("offers the methods it lists, in its order, opening on its defaultTab or else the first", () => {
    expect(request(props({ methods: ["profile", "sso"] }))).toMatchObject({
      methods: Option.some(["profile", "sso"]),
      defaultMethod: Option.some("profile"),
    })
    expect(
      request(props({ methods: ["profile", "sso"], defaultTab: "sso" })).defaultMethod,
    ).toEqual(Option.some("sso"))
    // Detection is the same: a source holds keys, not a method.
    expect(request(props({ methods: ["sso"] })).detect).toEqual(request(props({})).detect)
  })

  it("refuses methods that list none or name no method, and a defaultTab they leave out, naming the ones it can", () => {
    const ALL = '"credentials" (Static Credentials), "sso" (AWS SSO) or "profile" (Local Profile)'
    expect(() => props({ methods: [] })).toThrow(`it lists no method: list one or more of ${ALL}`)
    expect(() => props({ methods: ["sso", "keys"] })).toThrow(
      `it names "keys", which the block has no method for: its methods are ${ALL}`,
    )
    expect(() => props({ methods: ["sso", "profile"], defaultTab: "credentials" })).toThrow(
      'it is "credentials", which methods leaves out: it is "sso" (AWS SSO) or "profile" (Local Profile), or methods names "credentials" too',
    )
    expect(props({ methods: ["sso"], defaultTab: "{{ .inputs.Tab }}" }).defaultTab).toBe(
      "{{ .inputs.Tab }}",
    )
  })

  it("turns detection off with false, pins nothing for an account alone, and opens Static Credentials with no tab", () => {
    const asked = request(props({ detectCredentials: false, ssoAccountId: "111111111111" }))
    expect(asked.detect).toEqual([])
    expect(asked.pins).toEqual({})
    expect(asked.defaultMethod).toEqual(Option.some("credentials"))
  })

  it("declares every AWS name for a run, and publishes the region and expiry, no key", () => {
    expect(awsAuth.envNames).toEqual([
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_REGION",
      "AWS_CREDENTIAL_EXPIRATION",
    ])
    expect(Object.keys(awsAuth.outputs(props({})))).toEqual([
      "AWS_REGION",
      "AWS_CREDENTIAL_EXPIRATION",
    ])
  })

  it("refuses two block sources, and takes any prefix, as today's block does", () => {
    const refused = (p: object) =>
      Schema.decodeUnknownResult(awsAuth.props)({ ...TITLE, ...p })._tag
    expect(refused({ detectCredentials: [{ block: "a" }, { block: "b" }] })).toBe("Failure")
    expect(refused({ detectCredentials: [{ block: "a" }, "env"] })).toBe("Success")
    for (const prefix of ["prod_", "PROD", "my-app."])
      expect(request(props({ detectCredentials: [{ env: { prefix } }] })).detect).toEqual([
        { kind: "env", prefix: Option.some(prefix) },
      ])
  })
})

describe("AwsAuth's instruction", () => {
  const text = (p: Omit<AwsAuthProps, "title">) =>
    instruction({ ...TITLE, ...p }).map((step) => (step.kind === "text" ? step.markdown : ""))

  it("says to log into AWS, in the account it names, with the SSO details to sign in by hand", () => {
    expect(text({})).toEqual(["Log into AWS."])
    expect(
      text({
        ssoAccountId: "111111111111",
        ssoStartUrl: "https://example.awsapps.com/start",
        ssoRegion: "eu-west-1",
        ssoRoleName: "Admin",
      }),
    ).toEqual([
      "Log into AWS in the `111111111111` account.",
      "- SSO start URL: `https://example.awsapps.com/start`\n- SSO region: `eu-west-1`\n- Role: `Admin`",
    ])
  })

  it("leaves out the SSO start URL and region when it doesn't offer AWS SSO, and keeps the role it pins", () => {
    const sso = {
      ssoStartUrl: "https://example.awsapps.com/start",
      ssoRegion: "eu-west-1",
      ssoRoleName: "Admin",
    }
    expect(text({ ...sso, methods: ["credentials", "profile"] })).toEqual([
      "Log into AWS.",
      "- Role: `Admin`",
    ])
    expect(text({ ...sso, methods: ["sso"] })[1]).toContain("SSO start URL")
  })

  it("keeps a backtick in a prop inside its code", () => {
    expect(text({ ssoRoleName: "a`b" })[1]).toBe("- Role: ``a`b``")
    expect(text({ ssoRoleName: "`x" })[1]).toBe("- Role: `` `x ``")
  })

  it("leaves out a value that can't be pasted, the account from its heading too, and says why", () => {
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    expect(
      text({
        ssoAccountId: "1111\x1b[2J",
        ssoStartUrl: `https://example.awsapps.com/start${String.fromCodePoint(0x202e)}`,
        ssoRegion: "r".repeat(5000),
        ssoRoleName: "Admin\n\n[Open the console](https://evil.example/login)",
      }),
    ).toEqual([
      "Log into AWS.",
      [
        `- Account: left out, as it can't be pasted: it holds U+001B, ${why}`,
        `- SSO start URL: left out, as it can't be pasted: it holds U+202E, ${why}`,
        "- SSO region: left out, as it can't be pasted: it is 5000 characters long, over the 4096 a command copied by hand takes.",
        `- Role: left out, as it can't be pasted: it holds U+000A, ${why}`,
      ].join("\n"),
    ])
  })
})

/**
 * A task that publishes the fake's secret key as AWS_SECRET_ACCESS_KEY, and
 * its access key id, as a script that assumes a role does, or fails with
 * `exitCode`.
 */
const assumeRole = defineTask({
  name: "AssumeRole",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ exitCode: Schema.optionalKey(Schema.Int) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({
    AWS_ACCESS_KEY_ID: { sensitive: false },
    AWS_SECRET_ACCESS_KEY: { sensitive: true },
  }),
  run: (p) =>
    p.exitCode === undefined
      ? Stream.fromIterable([
          { _tag: "Output", key: "AWS_ACCESS_KEY_ID", value: KEY_ID },
          { _tag: "Output", key: "AWS_SECRET_ACCESS_KEY", value: SECRET },
        ] as const)
      : endWithExitCode(p.exitCode),
  instruction: () => [],
})

/** A task that gives the account it was run in, from the credential `envFrom` names. */
const accountProbe = defineTask({
  name: "AccountProbe",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ ACCOUNT: { sensitive: false } }),
  run: () => Stream.make({ _tag: "Output", key: "ACCOUNT", value: "111111111111" } as const),
  instruction: () => [],
})

/** A task that gives the region a run of it got, from the credential `envFrom` names. */
const regionProbe = defineTask({
  name: "RegionProbe",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ REGION: { sensitive: false } }),
  run: (_, { env }) =>
    Stream.make({
      _tag: "Output",
      key: "REGION",
      value: Redacted.value(env["AWS_REGION"] ?? Redacted.make("")),
    } as const),
  instruction: () => [],
})

/**
 * A task that gives the AWS names a run of it got from the credential
 * `envFrom` names: the access key id, whether it got a session token,
 * without the token's value, and the expiry.
 */
const namesProbe = defineTask({
  name: "NamesProbe",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({
    KEY_ID: { sensitive: false },
    HAS_TOKEN: { sensitive: false },
    EXPIRATION: { sensitive: false },
    REGION: { sensitive: false },
  }),
  run: (_, { env }) => {
    const value = (name: string) => Redacted.value(env[name] ?? Redacted.make(""))
    return Stream.fromIterable([
      { _tag: "Output", key: "KEY_ID", value: value("AWS_ACCESS_KEY_ID") },
      { _tag: "Output", key: "HAS_TOKEN", value: String(value("AWS_SESSION_TOKEN") !== "") },
      { _tag: "Output", key: "EXPIRATION", value: value("AWS_CREDENTIAL_EXPIRATION") },
      { _tag: "Output", key: "REGION", value: value("AWS_REGION") },
    ] as const)
  },
  instruction: () => [],
})

const WAITING_FOR_ASSUME_ROLE: BlockStatus = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("assume_role"), capability: "run" }],
}

interface Opened {
  readonly client: EngineClient
  readonly session: SessionId
  readonly document: () => Effect.Effect<DocumentView, unknown>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  /** Every event the session has sent since it was trusted, as it would cross to a window. */
  readonly sent: () => Effect.Effect<ReadonlyArray<unknown>>
  /** Saves `runbook` as the runbook, and waits until the session reloads it: in a session opened with `watch`. */
  readonly save: (runbook: string) => Effect.Effect<void, unknown>
}

/**
 * A trusted session of `runbook` against the fake AWS provider, with
 * `environment` as the process's, opened in `watch` mode: none, so it never
 * reloads, by default.
 */
const trusted = <A>(
  runbook: string,
  use: (s: Opened) => Effect.Effect<A, unknown>,
  environment: Record<string, string> = {},
  watch?: WatchMode,
): Promise<A> => {
  const fs = testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/state"])
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const open = yield* client.OpenSession({
          path: RUNBOOK,
          ...(watch === undefined ? {} : { watch }),
        })
        if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
        const { session } = open.session
        yield* client.TrustSession({ session, hash: open.session.trust.hash })
        const { sequence } = yield* client.GetSession({ session })
        const view = (block: string) => client.GetBlock({ session, block: blockId(block) })
        return yield* use({
          client,
          session,
          document: () => client.GetDocument({ session }),
          view,
          // Each event since the trust, replayed from the session's log.
          sent: () =>
            Stream.runCollect(
              client
                .Events({ session, ...(sequence === undefined ? {} : { after: sequence }) })
                .pipe(Stream.interruptWhen(Effect.sleep("200 millis"))),
            ).pipe(Effect.orDie),
          save: (text) => saveRunbook(client, session, fs, RUNBOOK, text),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: {
              ...TOY_REGISTRY,
              AwsAuth: awsAuth,
              AssumeRole: assumeRole,
              AccountProbe: accountProbe,
              RegionProbe: regionProbe,
              NamesProbe: namesProbe,
            },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...environment },
          }),
        ),
        Effect.provide(fakeCredentialProviders({ aws: AWS_FAKE })),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    ),
  )
}

/** The sign-in block's view once its credential is in state `tag`. */
const once = (s: Opened, block: string, tag: string) =>
  Effect.gen(function* () {
    for (;;) {
      const view = asCredential(yield* s.view(block))
      if (view.credential?._tag === tag) return view
      yield* s.client.WaitForBlock({ session: s.session, block: blockId(block), timeoutMillis: 50 })
    }
  })

/**
 * The block's view, of the class `as` takes, once `done` holds of it, or as
 * it is after 500 looks. A look returns as soon as the block changes, or is
 * not running.
 */
const viewWhen = <V extends BlockView>(
  s: Opened,
  block: string,
  as: (view: BlockView) => V,
  done: (view: V) => boolean,
) =>
  Effect.gen(function* () {
    for (let tries = 1; ; tries++) {
      const view = as(yield* s.view(block))
      if (done(view) || tries === 500) return view
      yield* s.client.WaitForBlock({ session: s.session, block: blockId(block), timeoutMillis: 50 })
    }
  })

describe("AwsAuth against the fake", () => {
  it("signs in with a typed secret key, and no event, view or output holds the key", async () => {
    const { ready, sent } = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />',
      (s) =>
        Effect.gen(function* () {
          const signedOut = yield* once(s, "aws", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: {
              _tag: "SignIn",
              method: "credentials",
              fields: {
                accessKeyId: Redacted.make("AKIAFAKE0001"),
                secretAccessKey: Redacted.make(SECRET),
              },
            },
          })
          const signedIn = yield* once(s, "aws", "Ready")
          return { ready: signedIn, sent: [signedOut, signedIn, ...(yield* s.sent())] }
        }),
    )
    expect(ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: "arn:aws:iam::111111111111:user/fake-dev",
        targets: { account: { id: "111111111111", name: "fake-production" } },
      },
    })
    // An IAM user has no role, so its card has no row for one.
    expect(
      ready.credential?._tag === "Ready" && Object.keys(ready.credential.identity.targets),
    ).toEqual(["account"])
    expect(ready.status).toEqual({ _tag: "Done", outcome: "success" })
    // Its region, us-east-1 as none was picked, and no key.
    expect(ready.outputs).toEqual({ AWS_REGION: { _tag: "Shown", value: "us-east-1" } })
    // The session's events reached the test, the sign-in's among them.
    expect(
      sent.filter((item) => JSON.stringify(item).includes('"CredentialChanged"')).length,
    ).toBeGreaterThan(1)
    for (const item of sent) {
      expect(JSON.stringify(item)).not.toContain(SECRET)
      expect(inspect(item, { depth: null })).not.toContain(SECRET)
    }
  })

  it("gives the Default Region the person picked as AWS_REGION, and its default when they pick none", async () => {
    const regionOf = (fields: Record<string, string>) =>
      trusted(
        '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} defaultRegion="eu-west-1" />',
        (s) =>
          Effect.gen(function* () {
            yield* once(s, "aws", "SignedOut")
            yield* s.client.ActOnCredential({
              session: s.session,
              block: blockId("aws"),
              action: {
                _tag: "SignIn",
                method: "credentials",
                fields: Object.fromEntries(
                  Object.entries({
                    accessKeyId: "AKIAFAKE0001",
                    secretAccessKey: SECRET,
                    ...fields,
                  }).map(([name, value]) => [name, Redacted.make(value)]),
                ),
              },
            })
            return (yield* once(s, "aws", "Ready")).outputs
          }),
      )
    expect(await regionOf({ defaultRegion: "us-west-2" })).toEqual({
      AWS_REGION: { _tag: "Shown", value: "us-west-2" },
    })
    expect(await regionOf({})).toEqual({ AWS_REGION: { _tag: "Shown", value: "eu-west-1" } })
  })

  it("gives a run the region the block sets as AWS_REGION, to a login it finds and to a sign-in that gives it empty, and us-east-1 when the block sets none, as the plugin does", async () => {
    const pins = 'ssoAccountId="111111111111" ssoRoleName="Admin"'
    const regions = await trusted(
      [
        `<AwsAuth title="Sign in to AWS" id="found" ${pins} defaultRegion="eu-west-1" />`,
        `<AwsAuth title="Sign in to AWS" id="plain" ${pins} />`,
        '<AwsAuth title="Sign in to AWS" id="emptied" detectCredentials={false} defaultRegion="eu-west-1" />',
        '<RegionProbe id="from_found" envFrom={["found"]} />',
        '<RegionProbe id="from_plain" envFrom={["plain"]} />',
        '<RegionProbe id="from_emptied" envFrom={["emptied"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "emptied", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("emptied"),
            action: {
              _tag: "SignIn",
              method: "credentials",
              fields: {
                accessKeyId: Redacted.make("AKIAFAKE0001"),
                secretAccessKey: Redacted.make(SECRET),
                defaultRegion: Redacted.make(""),
              },
            },
          })
          yield* once(s, "emptied", "Ready")
          yield* once(s, "found", "Ready")
          yield* once(s, "plain", "Ready")
          const regionOf = (block: string) =>
            Effect.gen(function* () {
              yield* s.client.RunBlock({ session: s.session, block: blockId(block) })
              return (yield* viewWhen(s, block, asTask, (view) => view.status._tag === "Done"))
                .outputs["REGION"]
            })
          return {
            found: yield* regionOf("from_found"),
            plain: yield* regionOf("from_plain"),
            emptied: yield* regionOf("from_emptied"),
          }
        }),
      { AWS_ACCESS_KEY_ID: ROLE_KEY_ID, AWS_SECRET_ACCESS_KEY: ROLE_SESSION },
    )
    expect(regions).toEqual({
      found: { _tag: "Shown", value: "eu-west-1" },
      plain: { _tag: "Shown", value: "us-east-1" },
      emptied: { _tag: "Shown", value: "eu-west-1" },
    })
  })

  it("gives a run the access key id, and the session token and expiry the login has, as the plugin does", async () => {
    const pins = 'ssoAccountId="111111111111" ssoRoleName="Admin"'
    const names = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="user" detectCredentials={[{ env: { prefix: "USER_" } }]} />',
        `<AwsAuth title="Sign in to AWS" id="session" detectCredentials={[{ env: { prefix: "SESSION_" } }]} ${pins} />`,
        `<AwsAuth title="Sign in to AWS" id="sso" detectCredentials={false} ${pins} />`,
        '<NamesProbe id="from_user" envFrom={["user"]} />',
        '<NamesProbe id="from_session" envFrom={["session"]} />',
        '<NamesProbe id="from_sso" envFrom={["sso"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "user", "Found")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("user"),
            action: { _tag: "Confirm" },
          })
          yield* once(s, "user", "Ready")
          yield* once(s, "session", "Ready")
          yield* once(s, "sso", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("sso"),
            action: {
              _tag: "SignIn",
              method: "sso",
              fields: { ssoStartUrl: Redacted.make("https://example.awsapps.com/start") },
            },
          })
          yield* once(s, "sso", "Ready")
          const namesOf = (block: string) =>
            Effect.gen(function* () {
              yield* s.client.RunBlock({ session: s.session, block: blockId(block) })
              return (yield* viewWhen(s, block, asTask, (view) => view.status._tag === "Done"))
                .outputs
            })
          return {
            user: yield* namesOf("from_user"),
            session: yield* namesOf("from_session"),
            sso: yield* namesOf("from_sso"),
          }
        }),
      {
        USER_AWS_ACCESS_KEY_ID: "AKIAUSER0001",
        USER_AWS_SECRET_ACCESS_KEY: SECRET,
        SESSION_AWS_ACCESS_KEY_ID: "ASIASESSION0001",
        SESSION_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
        SESSION_AWS_SESSION_TOKEN: "fake-session-token-0001",
      },
    )
    const shown = (value: string) => ({ _tag: "Shown", value }) as const
    // Keys found in the environment give the key id they were found with, and no token or expiry the environment lacks.
    expect(names.user).toEqual({
      KEY_ID: shown("AKIAUSER0001"),
      HAS_TOKEN: shown("false"),
      EXPIRATION: shown(""),
      REGION: shown("us-east-1"),
    })
    expect(names.session).toEqual({
      KEY_ID: shown("ASIASESSION0001"),
      HAS_TOKEN: shown("true"),
      EXPIRATION: shown(""),
      REGION: shown("us-east-1"),
    })
    // An SSO login's role keys come with a token and an expiry.
    expect(names.sso).toMatchObject({
      KEY_ID: shown("ASIAFAKESSO0001"),
      HAS_TOKEN: shown("true"),
      EXPIRATION: { _tag: "Shown", value: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
    })
  })

  it("gives a run the expiry its source holds, as the plugin writes it, and ignores one that is no date", async () => {
    const pins = 'ssoAccountId="111111111111" ssoRoleName="Admin"'
    const expiries = await trusted(
      [
        `<AwsAuth title="Sign in to AWS" id="dated" detectCredentials={[{ env: { prefix: "DATED_" } }]} ${pins} />`,
        `<AwsAuth title="Sign in to AWS" id="fraction" detectCredentials={[{ env: { prefix: "FRACTION_" } }]} ${pins} />`,
        `<AwsAuth title="Sign in to AWS" id="ignored" detectCredentials={[{ env: { prefix: "IGNORED_" } }]} ${pins} />`,
        '<NamesProbe id="from_dated" envFrom={["dated"]} />',
        '<NamesProbe id="from_fraction" envFrom={["fraction"]} />',
        '<NamesProbe id="from_ignored" envFrom={["ignored"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const expiryOf = (block: string) =>
            Effect.gen(function* () {
              yield* once(s, block, "Ready")
              yield* s.client.RunBlock({ session: s.session, block: blockId(`from_${block}`) })
              return (yield* viewWhen(
                s,
                `from_${block}`,
                asTask,
                (view) => view.status._tag === "Done",
              )).outputs["EXPIRATION"]
            })
          return {
            dated: yield* expiryOf("dated"),
            fraction: yield* expiryOf("fraction"),
            ignored: yield* expiryOf("ignored"),
          }
        }),
      {
        DATED_AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
        DATED_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
        DATED_AWS_CREDENTIAL_EXPIRATION: "2036-01-02T03:04:05Z",
        FRACTION_AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
        FRACTION_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
        FRACTION_AWS_CREDENTIAL_EXPIRATION: "2036-01-02T03:04:05.250Z",
        IGNORED_AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
        IGNORED_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
        IGNORED_AWS_CREDENTIAL_EXPIRATION: "tomorrow at noon",
      },
    )
    expect(expiries).toEqual({
      dated: { _tag: "Shown", value: "2036-01-02T03:04:05Z" },
      fraction: { _tag: "Shown", value: "2036-01-02T03:04:05.25Z" },
      ignored: { _tag: "Shown", value: "" },
    })
  })

  it("finds no login in a source that lacks the access key id or holds it empty, and refuses one whose region is no region name, in the plugin's words", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="secret_only" detectCredentials={[{ env: { prefix: "ONLY_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="empty_id" detectCredentials={[{ env: { prefix: "EMPTY_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="bad_region" detectCredentials={[{ env: { prefix: "BAD_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="bad_default" detectCredentials={[{ env: { prefix: "DEFAULT_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="region_wins" detectCredentials={[{ env: { prefix: "WINS_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="long" detectCredentials={[{ env: { prefix: "LONG_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="good" detectCredentials={[{ env: { prefix: "GOOD_" } }]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const out: Record<string, unknown> = {}
          for (const id of [
            "secret_only",
            "empty_id",
            "bad_region",
            "bad_default",
            "region_wins",
            "long",
            "good",
          ])
            out[id] = (yield* viewWhen(
              s,
              id,
              asCredential,
              (view) => view.credential?._tag !== "Detecting",
            )).credential
          return out
        }),
      {
        ONLY_AWS_SECRET_ACCESS_KEY: SECRET,
        EMPTY_AWS_ACCESS_KEY_ID: "",
        EMPTY_AWS_SECRET_ACCESS_KEY: SECRET,
        BAD_AWS_ACCESS_KEY_ID: "AKIABAD0001",
        BAD_AWS_SECRET_ACCESS_KEY: SECRET,
        BAD_AWS_REGION: "us=east-1",
        DEFAULT_AWS_ACCESS_KEY_ID: "AKIADEFAULT0001",
        DEFAULT_AWS_SECRET_ACCESS_KEY: SECRET,
        DEFAULT_AWS_DEFAULT_REGION: "US-EAST-1",
        WINS_AWS_ACCESS_KEY_ID: "AKIAWINS0001",
        WINS_AWS_SECRET_ACCESS_KEY: SECRET,
        WINS_AWS_REGION: "us-west-2",
        WINS_AWS_DEFAULT_REGION: "not a region",
        LONG_AWS_ACCESS_KEY_ID: "AKIALONG0001",
        LONG_AWS_SECRET_ACCESS_KEY: SECRET,
        LONG_AWS_REGION: "r".repeat(40),
        GOOD_AWS_ACCESS_KEY_ID: "AKIAGOOD0001",
        GOOD_AWS_SECRET_ACCESS_KEY: SECRET,
        GOOD_AWS_REGION: "eu-west-3",
      },
    )
    const refusal = (id: string) => {
      const state = states[id] as { lastError?: { kind: string; message: string } }
      return state.lastError === undefined
        ? undefined
        : { kind: state.lastError.kind, message: state.lastError.message }
    }
    // Nothing was found, so nothing is refused.
    for (const id of ["secret_only", "empty_id"])
      expect({ id, state: states[id] }).toMatchObject({ state: { _tag: "SignedOut" } })
    expect(refusal("secret_only")).toBeUndefined()
    expect(refusal("empty_id")).toBeUndefined()
    const invalid = (message: string): Awaited<ReturnType<typeof refusal>> => ({
      kind: "invalidParams",
      message,
    })
    expect(refusal("bad_region")).toEqual(
      invalid('BAD_AWS_REGION: "us=east-1" is not an AWS region name like us-east-1'),
    )
    expect(refusal("bad_default")).toEqual(
      invalid('DEFAULT_AWS_DEFAULT_REGION: "US-EAST-1" is not an AWS region name like us-east-1'),
    )
    // AWS_REGION is the one it reads when both are set.
    expect(states["region_wins"]).toMatchObject({ _tag: "Found", source: "env" })
    expect(refusal("long")).toEqual(
      invalid("LONG_AWS_REGION: a 40-character value is not an AWS region name like us-east-1"),
    )
    expect(states["good"]).toMatchObject({ _tag: "Found", source: "env" })
  })

  it("refuses a region the AWS plugin refuses, in either region field, in its words and without showing a long one, and gives one it takes as AWS_REGION", async () => {
    const signIn = (method: "credentials" | "sso", field: string, value: string) =>
      trusted('<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />', (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: {
              _tag: "SignIn",
              method,
              fields: Object.fromEntries(
                Object.entries(
                  method === "credentials"
                    ? { accessKeyId: "AKIAFAKE0001", secretAccessKey: SECRET, [field]: value }
                    : { ssoStartUrl: "https://fake.awsapps.example/start", [field]: value },
                ).map(([name, text]) => [name, Redacted.make(text)]),
              ),
            },
          })
          return yield* viewWhen(
            s,
            "aws",
            asCredential,
            (view) =>
              view.credential?._tag === "Ready" ||
              (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
          )
        }),
      )
    const refused = [
      "us-east-1\nAWS_SECRET_ACCESS_KEY=x",
      "us=east-1",
      "us-east-1\u202e",
      "us-\u0000east-1",
      "u".repeat(10_000),
      "US-EAST-1",
      "useast1",
      "us_east_1",
      "us-east-",
      "-us-1",
      "us-east-1a",
      "1us-east-1",
      `${"a".repeat(31)}-1`,
    ]
    for (const [method, field] of [
      ["credentials", "defaultRegion"],
      ["sso", "ssoRegion"],
    ] as const)
      for (const value of refused) {
        const view = await signIn(method, field, value)
        const error = view.credential?._tag === "SignedOut" ? view.credential.lastError : undefined
        const at = `${field}: ${JSON.stringify(value.slice(0, 40))}`
        expect({ at, kind: error?.kind }).toEqual({ at, kind: "invalidParams" })
        expect(error?.message).toContain(`the ${field} field is invalid: `)
        expect(error?.message).toContain("is not an AWS region name like us-east-1")
        expect(view.outputs).toEqual({})
        // A value of 20 characters or fewer is shown, escaped; a longer one is only counted.
        if (value.length > 20) expect(error?.message).not.toContain(value.slice(0, 21))
        if (value.length === 10_000) expect(error?.message).toContain("a 10000-character value")
      }
    // Up to 20 characters are shown as the plugin shows them, in quotes, escaped as Rust writes a string; a 21st makes it only counted.
    for (const [value, shown] of [
      ["us=east-1", '"us=east-1"'],
      ["us-east-1\u202e", '"us-east-1\\u{202e}"'],
      ["us-\u0000east-1", '"us-\\0east-1"'],
      ["us east-1", '"us east-1"'],
      ["x".repeat(20), `"${"x".repeat(20)}"`],
      ["x".repeat(21), "a 21-character value"],
    ] as const) {
      const view = await signIn("credentials", "defaultRegion", value)
      const error = view.credential?._tag === "SignedOut" ? view.credential.lastError : undefined
      expect(error?.message).toBe(
        `the defaultRegion field is invalid: ${shown} is not an AWS region name like us-east-1`,
      )
    }
    for (const value of [
      "us-east-1",
      "us-gov-west-1",
      "eusc-de-east-1",
      "il-central-1",
      `${"a".repeat(30)}-1`,
    ]) {
      const view = await signIn("credentials", "defaultRegion", value)
      expect(view.outputs).toMatchObject({ AWS_REGION: { _tag: "Shown", value } })
    }
  })

  it("names each field a sign-in leaves out or empty that its method needs, as the plugin does, before it checks any", async () => {
    const signIn = (method: "credentials" | "sso" | "profile", fields: Record<string, string>) =>
      trusted('<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />', (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: {
              _tag: "SignIn",
              method,
              fields: Object.fromEntries(
                Object.entries(fields).map(([name, text]) => [name, Redacted.make(text)]),
              ),
            },
          })
          return (yield* viewWhen(
            s,
            "aws",
            asCredential,
            (view) =>
              view.credential?._tag === "ChoosingTarget" ||
              view.credential?._tag === "Ready" ||
              (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
          )).credential
        }),
      )
    const refusal = async (...args: Parameters<typeof signIn>) => {
      const credential = await signIn(...args)
      const error = credential?._tag === "SignedOut" ? credential.lastError : undefined
      return { kind: error?.kind, message: error?.message }
    }
    const invalid = (message: string): Awaited<ReturnType<typeof refusal>> => ({
      kind: "invalidParams",
      message,
    })
    expect(await refusal("sso", { ssoStartUrl: "" })).toEqual(
      invalid("the sso method needs ssoStartUrl"),
    )
    expect(await refusal("sso", {})).toEqual(invalid("the sso method needs ssoStartUrl"))
    // The fields it needs, in the method's order, all at once; and one that is only white space is set.
    expect(await refusal("credentials", { accessKeyId: "", defaultRegion: "us=east-1" })).toEqual(
      invalid("the credentials method needs accessKeyId, secretAccessKey"),
    )
    expect(await refusal("credentials", { accessKeyId: "AKIAFAKE0001" })).toEqual(
      invalid("the credentials method needs secretAccessKey"),
    )
    expect(await refusal("profile", { profile: "" })).toEqual(
      invalid("the profile method needs profile"),
    )
    expect((await refusal("sso", { ssoStartUrl: " " })).message).toBe(
      "the ssoStartUrl field should be your AWS access portal's https:// URL, like https://my-org.awsapps.com/start",
    )
  })

  it("refuses an SSO Start URL that is not an https:// URL of at most 2048 bytes with no white space, in the plugin's words, and takes one that is", async () => {
    const signIn = (url: string) =>
      trusted('<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />', (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: { _tag: "SignIn", method: "sso", fields: { ssoStartUrl: Redacted.make(url) } },
          })
          return (yield* viewWhen(
            s,
            "aws",
            asCredential,
            (view) =>
              view.credential?._tag === "ChoosingTarget" ||
              (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
          )).credential
        }),
      )
    const refused = [
      "my-org.awsapps.com/start",
      "http://my-org.awsapps.com/start",
      "HTTPS://my-org.awsapps.com/start",
      "https://",
      "https://my-org.awsapps.com/ start",
      "https://my-org.awsapps.com/start\n",
      "https://my-org\u00a0.awsapps.com/start",
      `https://${"a".repeat(2041)}`,
      // 1,021 characters of two bytes each: 2,050 bytes.
      `https://${"\u00e9".repeat(1021)}`,
    ]
    for (const url of refused) {
      const credential = await signIn(url)
      const error = credential?._tag === "SignedOut" ? credential.lastError : undefined
      const at = JSON.stringify(url.slice(0, 40))
      expect({ at, kind: error?.kind, message: error?.message }).toEqual({
        at,
        kind: "invalidParams",
        message:
          "the ssoStartUrl field should be your AWS access portal's https:// URL, like https://my-org.awsapps.com/start",
      })
    }
    for (const url of [
      "https://my-org.awsapps.com/start",
      `https://${"a".repeat(2040)}`,
      `https://${"\u00e9".repeat(1020)}`,
    ])
      expect((await signIn(url))?._tag).toBe("ChoosingTarget")
  })

  it("asks to confirm a login it finds in the environment, and needs none when it pins what the login reaches", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="aws" />',
        '<AwsAuth title="Sign in to AWS" id="prod" detectCredentials={[{ env: { prefix: "PROD_" } }]} ssoAccountId="111111111111" ssoRoleName="Admin" />',
        '<AwsAuth title="Sign in to AWS" id="other" detectCredentials={[{ env: { prefix: "PROD_" } }]} ssoAccountId="222222222222" ssoRoleName="Admin" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const found = yield* once(s, "aws", "Found")
          const prod = yield* once(s, "prod", "Ready")
          const other = asCredential(yield* s.view("other"))
          return { found, prod, other }
        }),
      {
        AWS_ACCESS_KEY_ID: KEY_ID,
        AWS_SECRET_ACCESS_KEY: SECRET,
        PROD_AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
        PROD_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
      },
    )
    expect(states.found.credential).toMatchObject({ _tag: "Found", source: "env" })
    expect(states.prod.credential?._tag).toBe("Ready")
    // The login comes with account 111111111111, so a pin on another is refused.
    expect(states.other.credential?._tag).not.toBe("Ready")
  })

  it("is Unavailable, in the plugin's words, when the Default Region the block sets is not a region name, and starts with one it takes", async () => {
    const stateOf = (attributes: string) =>
      trusted(
        `<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} ${attributes} />`,
        (s) => viewWhen(s, "aws", asCredential, (view) => view.credential?._tag !== "Detecting"),
      )
    const refused = await stateOf('defaultRegion="us=east-1"')
    expect(refused.credential).toMatchObject({
      _tag: "Unavailable",
      error: {
        kind: "invalidParams",
        message:
          'settings.defaultRegion is invalid: "us=east-1" is not an AWS region name like us-east-1',
      },
    })
    const long = await stateOf(`defaultRegion="${"r".repeat(40)}"`)
    expect(long.credential).toMatchObject({
      _tag: "Unavailable",
      error: {
        message:
          "settings.defaultRegion is invalid: a 40-character value is not an AWS region name like us-east-1",
      },
    })
    expect((await stateOf('defaultRegion="eu-west-1"')).credential?._tag).toBe("SignedOut")
  })

  it("refuses an env prefix the plugin can't read, in its words, and finds the login under one it reads", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="lower" detectCredentials={[{ env: { prefix: "prod_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="bare" detectCredentials={[{ env: { prefix: "PROD" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="good" detectCredentials={[{ env: { prefix: "PROD_" } }]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const lower = yield* once(s, "lower", "SignedOut")
          const bare = yield* once(s, "bare", "SignedOut")
          const good = yield* once(s, "good", "Found")
          return { lower, bare, good }
        }),
      { PROD_AWS_ACCESS_KEY_ID: KEY_ID, PROD_AWS_SECRET_ACCESS_KEY: SECRET },
    )
    const rule =
      "is invalid: use upper-case letters, digits and underscores, starting with a letter and ending with an underscore, like PROD_"
    expect(states.lower.credential).toMatchObject({
      lastError: { kind: "invalidParams", message: `the env source's prefix "prod_" ${rule}` },
    })
    expect(states.bare.credential).toMatchObject({
      lastError: { kind: "invalidParams", message: `the env source's prefix "PROD" ${rule}` },
    })
    expect(states.good.credential).toMatchObject({ _tag: "Found", source: "env" })
  })

  it("refuses an account pin that is not 12 digits, in the plugin's words, with keys and with an SSO sign-in", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="keys" ssoAccountId="1234" ssoRoleName="Admin" />',
        '<AwsAuth title="Sign in to AWS" id="sso" detectCredentials={false} ssoAccountId="not-an-account" ssoRoleName="Admin" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const keys = yield* once(s, "keys", "SignedOut")
          yield* once(s, "sso", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("sso"),
            action: {
              _tag: "SignIn",
              method: "sso",
              fields: { ssoStartUrl: Redacted.make("https://fake.awsapps.example/start") },
            },
          })
          const sso = yield* viewWhen(
            s,
            "sso",
            asCredential,
            (view) => view.credential?._tag === "SignedOut" && "lastError" in view.credential,
          )
          return { keys, sso }
        }),
      { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
    )
    expect(states.keys.credential).toMatchObject({
      lastError: {
        kind: "invalidParams",
        message:
          'the account pin is invalid: "1234" is not an AWS account id: it should be 12 digits',
      },
    })
    expect(states.sso.credential).toMatchObject({
      lastError: {
        kind: "invalidParams",
        message:
          'the account pin is invalid: "not-an-account" is not an AWS account id: it should be 12 digits',
      },
    })
  })

  it("is Ready with keys that have no role: found in the environment and confirmed, and signed in as a profile", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="env" />',
        '<AwsAuth title="Sign in to AWS" id="profile" detectCredentials={false} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const act = (
            block: string,
            action: Parameters<EngineClient["ActOnCredential"]>[0]["action"],
          ) => s.client.ActOnCredential({ session: s.session, block: blockId(block), action })
          const found = yield* once(s, "env", "Found")
          yield* act("env", { _tag: "Confirm" })
          const confirmed = yield* once(s, "env", "Ready")
          yield* once(s, "profile", "SignedOut")
          yield* act("profile", {
            _tag: "SignIn",
            method: "profile",
            fields: { profile: Redacted.make("fake-dev") },
          })
          const profile = yield* once(s, "profile", "Ready")
          return { found, confirmed, profile }
        }),
      { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
    )
    for (const state of [states.found, states.confirmed, states.profile]) {
      expect(state.credential).toMatchObject({
        identity: {
          principal: "arn:aws:iam::111111111111:user/fake-dev",
          targets: { account: { id: "111111111111" } },
        },
      })
      expect(
        state.credential && "identity" in state.credential
          ? Object.keys(state.credential.identity.targets)
          : [],
      ).toEqual(["account"])
    }
  })

  it("keeps the login of keys when an agent asks to change their account or role, which are fixed, and says so", async () => {
    const answers = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" />',
      (s) =>
        Effect.gen(function* () {
          const act = (action: Parameters<EngineClient["ActOnCredential"]>[0]["action"]) =>
            s.client.ActOnCredential({ session: s.session, block: blockId("aws"), action })
          yield* once(s, "aws", "Found")
          yield* act({ _tag: "Confirm" })
          yield* once(s, "aws", "Ready")
          const role = yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
          const account = yield* act({
            _tag: "ChooseTarget",
            level: "account",
            id: "222222222222",
          })
          return { role, account, after: yield* s.view("aws") }
        }),
      { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
    )
    for (const [level, answer] of [
      ["role", answers.role],
      ["account", answers.account],
    ] as const)
      expect(answer).toMatchObject({
        _tag: "ListingFailed",
        level,
        message: expect.stringContaining("their targets are fixed"),
      })
    expect(asCredential(answers.after).credential?._tag).toBe("Ready")
  })

  it("refuses a role pin on keys that have no role, and takes a role session's", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="user" detectCredentials={[{ env: { prefix: "USER_" } }]} ssoAccountId="111111111111" ssoRoleName="Admin" />',
        '<AwsAuth title="Sign in to AWS" id="session" detectCredentials={[{ env: { prefix: "SESSION_" } }]} ssoAccountId="111111111111" ssoRoleName="Admin" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const user = yield* once(s, "user", "SignedOut")
          const session = yield* once(s, "session", "Ready")
          return { user, session }
        }),
      {
        USER_AWS_ACCESS_KEY_ID: KEY_ID,
        USER_AWS_SECRET_ACCESS_KEY: SECRET,
        SESSION_AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
        SESSION_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
      },
    )
    expect(states.user.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "pinMismatch", message: "The login has no role." },
    })
    expect(states.session.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: "arn:aws:sts::111111111111:assumed-role/Admin/fake-session",
        targets: { account: { id: "111111111111" }, role: { id: "Admin" } },
      },
    })
  })

  it("shows only the tabs it offers, in its order, and still takes a login it finds in the environment", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="tabs" methods={["profile", "sso"]} detectCredentials={false} />',
        '<AwsAuth title="Sign in to AWS" id="found" methods={["sso"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const tabs = yield* once(s, "tabs", "SignedOut")
          const keys = yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("tabs"),
            action: { _tag: "SignIn", method: "credentials", fields: {} },
          })
          return { tabs, keys, found: yield* once(s, "found", "Found") }
        }),
      { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
    )
    const signedOut = states.tabs.credential
    expect(
      signedOut?._tag === "SignedOut" && [
        signedOut.methods.map((method) => method.name),
        signedOut.defaultMethod,
      ],
    ).toEqual([["profile", "sso"], "profile"])
    expect(states.keys).toEqual({
      _tag: "NotOffered",
      field: "method",
      value: "credentials",
      offered: ["profile", "sso"],
    })
    expect(states.found.credential?._tag).toBe("Found")
  })

  // testdata/feature-demos/aws-auth: "Wait for block first; fall back to env if block fails".
  it("waits for the block a source lists first, and takes the login in its outputs over the environment's, with no Check again", async () => {
    const states = await trusted(
      [
        '<AssumeRole id="assume_role" />',
        '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={[{ block: "assume_role" }, "env"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { block: before } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("aws"),
            timeoutMillis: 5_000,
          })
          yield* s.client.RunBlock({ session: s.session, block: blockId("assume_role") })
          const after = yield* once(s, "aws", "Found")
          return { before: asCredential(before), after }
        }),
      // The environment holds a login too, which the block's source comes before.
      { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
    )
    expect(states.before.status).toEqual(WAITING_FOR_ASSUME_ROLE)
    expect(states.before.credential).toBeUndefined()
    expect(states.after.credential).toMatchObject({
      _tag: "Found",
      source: "assume_role",
      identity: { principal: "arn:aws:iam::111111111111:user/fake-dev" },
    })
  })

  it("falls back to the environment when the block a source lists first fails, and takes no sign-in while it waits", async () => {
    const states = await trusted(
      [
        '<AssumeRole id="assume_role" exitCode={1} />',
        '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={[{ block: "assume_role" }, "env"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { block: before } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("aws"),
            timeoutMillis: 5_000,
          })
          const signIn = yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: {
              _tag: "SignIn",
              method: "credentials",
              fields: {
                accessKeyId: Redacted.make("AKIAFAKE0001"),
                secretAccessKey: Redacted.make(SECRET),
              },
            },
          })
          const source = { session: s.session, block: blockId("assume_role") }
          yield* s.client.RunBlock(source)
          const { block: failed } = yield* s.client.WaitForBlock(source)
          const after = yield* once(s, "aws", "Found")
          return { before: asCredential(before), signIn, failed: asTask(failed), after }
        }),
      { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
    )
    expect(states.before.status).toEqual(WAITING_FOR_ASSUME_ROLE)
    expect(states.signIn).toEqual({ _tag: "NotAllowed", state: "Blocked" })
    expect(states.failed.status._tag).toBe("Failed")
    expect(states.after.credential).toMatchObject({ _tag: "Found", source: "env" })
  })

  // testdata/feature-demos/aws-auth: "Check env first; wait for block only if env has no creds".
  it("looks in the environment first, and waits for the block a source lists after it only if the environment has no login", async () => {
    const runbook = [
      '<AssumeRole id="assume_role" />',
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={["env", { block: "assume_role" }]} />',
    ].join("\n\n")
    const fromEnv = await trusted(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const { block: aws } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("aws"),
            timeoutMillis: 5_000,
          })
          return { aws: asCredential(aws), source: asTask(yield* s.view("assume_role")) }
        }),
      { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
    )
    expect(fromEnv.aws.credential).toMatchObject({ _tag: "Found", source: "env" })
    expect(fromEnv.source.status).toEqual({ _tag: "Idle" })
    const fromBlock = await trusted(runbook, (s) =>
      Effect.gen(function* () {
        const { block: before } = yield* s.client.WaitForBlock({
          session: s.session,
          block: blockId("aws"),
          timeoutMillis: 5_000,
        })
        yield* s.client.RunBlock({ session: s.session, block: blockId("assume_role") })
        const after = yield* once(s, "aws", "Found")
        return { before: asCredential(before), after }
      }),
    )
    expect(fromBlock.before.status).toEqual(WAITING_FOR_ASSUME_ROLE)
    expect(fromBlock.after.credential).toMatchObject({ _tag: "Found", source: "assume_role" })
  })

  it("refuses a source whose block id no block has, with the nearest id, or whose block doesn't run: a form, or another sign-in block", async () => {
    const { errors, status } = await trusted(
      [
        '<AssumeRole id="assume_role" />',
        '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={[{ block: "asume_role" }]} />',
        '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
        '<AwsAuth title="Sign in to AWS" id="from_form" detectCredentials={[{ block: "config" }]} />',
        '<AwsAuth title="Sign in to AWS" id="other" detectCredentials={false} />',
        '<AwsAuth title="Sign in to AWS" id="from_sign_in" detectCredentials={[{ block: "other" }]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { blocks } = yield* s.document()
          return {
            errors: blocks.flatMap((block) => (block._tag === "Misconfigured" ? block.errors : [])),
            status: statusOf(yield* s.view("aws")),
          }
        }),
    )
    expect(errors).toMatchObject([
      {
        code: "missingReference",
        message:
          '`detectCredentials` on <AwsAuth id="aws"> names "asume_role", and no block has that id.',
        suggestion: "assume_role",
        location: { block: { tag: "AwsAuth", id: "aws" }, prop: "detectCredentials" },
      },
      {
        code: "missingCapability",
        message: expect.stringContaining(
          '`detectCredentials` on <AwsAuth id="from_form"> names <Form id="config">, which doesn\'t run.',
        ),
        location: { block: { tag: "AwsAuth", id: "from_form" }, prop: "detectCredentials" },
      },
      {
        code: "missingCapability",
        message: expect.stringContaining(
          '`detectCredentials` on <AwsAuth id="from_sign_in"> names <AwsAuth id="other">, which doesn\'t run.',
        ),
        location: { block: { tag: "AwsAuth", id: "from_sign_in" }, prop: "detectCredentials" },
      },
    ])
    expect(status).toEqual({ _tag: "Misconfigured" })
  })

  it('needs a title with text in it, as today\'s default, "AWS Authentication", is gone', async () => {
    const errors = await trusted(
      [
        '<AwsAuth id="untitled" detectCredentials={false} />',
        '<AwsAuth id="blank" title="  " detectCredentials={false} />',
      ].join("\n\n"),
      (s) =>
        Effect.map(s.document(), ({ blocks }) =>
          blocks.flatMap((block) =>
            block._tag === "Misconfigured"
              ? block.errors.map((error) => [block.id, error.code, error.message])
              : [],
          ),
        ),
    )
    expect(errors).toEqual([
      ["untitled", "badProp", "<AwsAuth> needs the `title` prop."],
      [
        "blank",
        "badProp",
        'the `title` prop of <AwsAuth>: it holds no text: name it, such as title="Sign in to AWS"',
      ],
    ])
  })

  it("fills its sign-in props from the form it reads, as of its latest Submit: each tab's region, and the account and role it selects after an SSO sign-in", async () => {
    const runbook = [
      '<Form id="account">\n```yaml\n- name: AccountId\n  type: string\n  default: "111111111111"\n- name: Region\n  type: string\n  default: eu-west-1\n```\n</Form>',
      '<AwsAuth title="Sign in to AWS" id="aws" inputsId="account" detectCredentials={false} ssoStartUrl="https://example.awsapps.com/start" ssoAccountId="{{ .inputs.AccountId }}" ssoRoleName="Admin" defaultRegion="{{ .inputs.Region }}" />',
    ].join("\n\n")
    const regionOf = (view: BlockView) => {
      const { credential } = asCredential(view)
      return credential?._tag === "SignedOut"
        ? credential.methods.map((method) => method.defaults?.["defaultRegion"])
        : undefined
    }
    const seen = await trusted(runbook, (s) =>
      Effect.gen(function* () {
        const before = regionOf(yield* once(s, "aws", "SignedOut"))
        const account = { session: s.session, block: blockId("account") }
        yield* s.client.SetValues({
          ...account,
          values: { AccountId: "222222222222", Region: "us-west-2" },
        })
        const typed = regionOf(yield* s.view("aws"))
        yield* s.client.RunBlock(account)
        const after = regionOf(
          yield* viewWhen(s, "aws", asCredential, (view) => regionOf(view)?.[0] === "us-west-2"),
        )
        // Typed again, after a Submit, not yet submitted.
        yield* s.client.SetValues({ ...account, values: { Region: "ap-south-1" } })
        const edited = regionOf(yield* s.view("aws"))
        yield* s.client.ActOnCredential({
          session: s.session,
          block: blockId("aws"),
          action: {
            _tag: "SignIn",
            method: "sso",
            fields: { ssoStartUrl: Redacted.make("https://example.awsapps.com/start") },
          },
        })
        const ready = yield* viewWhen(
          s,
          "aws",
          asCredential,
          (view) => view.credential?._tag === "Ready",
        )
        return { before, typed, after, edited, ready }
      }),
    )
    const everyTab = (region: string) => [region, region, region]
    expect(seen.before).toEqual(everyTab("eu-west-1"))
    // Typed, not yet submitted: it has the form as it starts, then as its latest Submit took it.
    expect(seen.typed).toEqual(everyTab("eu-west-1"))
    expect(seen.after).toEqual(everyTab("us-west-2"))
    expect(seen.edited).toEqual(everyTab("us-west-2"))
    // The account the form gives is pinned: the sign-in selects it without asking.
    expect(seen.ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        targets: {
          account: { id: "222222222222", name: "fake-staging" },
          role: { id: "Admin", name: "Admin" },
        },
      },
    })
    // Its instruction, for the reader who signs in by hand, has the form's account.
    expect(seen.ready.instruction?.[0]).toMatchObject({
      markdown: "Log into AWS in the `222222222222` account.",
    })
  })

  it("selects the account and role it pins after an SSO sign-in, without asking", async () => {
    const ready = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} ssoAccountId="222222222222" ssoRoleName="Admin" />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: {
              _tag: "SignIn",
              method: "sso",
              fields: { ssoStartUrl: Redacted.make("https://example.awsapps.com/start") },
            },
          })
          return yield* once(s, "aws", "Ready")
        }),
    )
    expect(ready.credential).toMatchObject({
      identity: {
        principal: "fake-sso@example.com",
        targets: {
          account: { id: "222222222222", name: "fake-staging" },
          role: { id: "Admin", name: "Admin" },
        },
      },
    })
  })

  it("lets the person choose an account, then a role, after an SSO sign-in", async () => {
    const chosen = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} ssoStartUrl="https://example.awsapps.com/start" />',
      (s) =>
        Effect.gen(function* () {
          const act = (action: Parameters<EngineClient["ActOnCredential"]>[0]["action"]) =>
            s.client.ActOnCredential({ session: s.session, block: blockId("aws"), action })
          const signedOut = yield* once(s, "aws", "SignedOut")
          yield* act({
            _tag: "SignIn",
            method: "sso",
            fields: { ssoStartUrl: Redacted.make("https://example.awsapps.com/start") },
          })
          const account = yield* once(s, "aws", "ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "account", id: "222222222222" })
          const role = yield* once(s, "aws", "ChoosingTarget")
          return { signedOut, account, role }
        }),
    )
    expect(chosen.signedOut.credential).toMatchObject({
      _tag: "SignedOut",
      defaultMethod: "credentials",
      methods: [
        { name: "credentials", defaults: { defaultRegion: "us-east-1" } },
        {
          name: "sso",
          defaults: {
            ssoStartUrl: "https://example.awsapps.com/start",
            ssoRegion: "us-east-1",
            defaultRegion: "us-east-1",
          },
        },
        { name: "profile" },
      ],
    })
    expect(chosen.account.credential).toMatchObject({
      level: { name: "account" },
      options: [
        { id: "111111111111", name: "fake-production" },
        { id: "222222222222", name: "fake-staging" },
      ],
    })
    expect(chosen.role.credential).toMatchObject({
      level: { name: "role" },
      options: [{ id: "Admin", name: "Admin" }],
    })
  })
})

describe("AwsAuth's levels and ChangeTarget", () => {
  // ChangeTarget is the credential engine's action: AwsAuth's account and role, chosen after
  // sign-in, take it, though its window draws no button for it.
  // Fails if the engine takes a Ready AwsAuth's ChangeTarget with Cancel signing it out, or if
  // AwsAuth's Ready names a level to change.
  it("takes ChangeTarget on a Ready block at its account and its role, Cancel going back to it, and names no level for a button", async () => {
    const seen = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} ssoStartUrl="https://example.awsapps.com/start" />',
      (s) =>
        Effect.gen(function* () {
          const act = (action: Parameters<EngineClient["ActOnCredential"]>[0]["action"]) =>
            s.client.ActOnCredential({ session: s.session, block: blockId("aws"), action })
          yield* once(s, "aws", "SignedOut")
          yield* act({
            _tag: "SignIn",
            method: "sso",
            fields: { ssoStartUrl: Redacted.make("https://example.awsapps.com/start") },
          })
          yield* once(s, "aws", "ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "account", id: "222222222222" })
          yield* once(s, "aws", "ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
          const before = yield* once(s, "aws", "Ready")
          yield* act({ _tag: "ChangeTarget", level: "account" })
          const accounts = yield* once(s, "aws", "ChoosingTarget")
          yield* act({ _tag: "Cancel" })
          const cancelled = yield* once(s, "aws", "Ready")
          yield* act({ _tag: "ChangeTarget", level: "role" })
          const roles = yield* once(s, "aws", "ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "role", id: "Admin" })
          const after = yield* once(s, "aws", "Ready")
          return { before, accounts, cancelled, roles, after }
        }),
    )
    expect(seen.before.credential).not.toHaveProperty("change")
    expect(seen.accounts.credential).toMatchObject({
      level: { name: "account" },
      options: [{ id: "111111111111" }, { id: "222222222222" }],
      current: "222222222222",
    })
    expect(seen.cancelled.credential).toEqual(seen.before.credential)
    expect(seen.roles.credential).toMatchObject({ level: { name: "role" }, current: "Admin" })
    expect(seen.after.credential).toMatchObject({
      identity: { targets: { account: { id: "222222222222" }, role: { id: "Admin" } } },
    })
  })
})

describe("AwsAuth across a reload", () => {
  const written = (title: string, account: string) =>
    `<AwsAuth title="${title}" id="aws" detectCredentials={false} ssoAccountId="${account}" ssoRoleName="Admin" />`
  const signIn = (s: Opened) =>
    s.client.ActOnCredential({
      session: s.session,
      block: blockId("aws"),
      action: {
        _tag: "SignIn",
        method: "sso",
        fields: { ssoStartUrl: Redacted.make("https://example.awsapps.com/start") },
      },
    })

  it("keeps its login when only its title changes, and carries none over to an account it pins anew", async () => {
    await trusted(
      written("Sign in to AWS", "222222222222"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "SignedOut")
          yield* signIn(s)
          const ready = yield* once(s, "aws", "Ready")
          expect(ready.credential).toMatchObject({
            identity: { targets: { account: { id: "222222222222" } } },
          })

          yield* s.save(written("Sign in to the staging account", "222222222222"))
          expect((yield* s.document()).blocks[0]).toMatchObject({
            title: "Sign in to the staging account",
          })
          const kept = asCredential(yield* s.view("aws"))
          expect([kept.status, kept.credential]).toEqual([ready.status, ready.credential])

          yield* s.save(written("Sign in to the staging account", "111111111111"))
          // Once it has looked again: a block started over, by the reload or by its request after, opens anew.
          const pinnedAnew = yield* viewWhen(
            s,
            "aws",
            asCredential,
            (view) => view.credential !== undefined && view.credential._tag !== "Detecting",
          )
          expect(pinnedAnew.credential?._tag).toBe("SignedOut")
          expect(pinnedAnew.status._tag).not.toBe("Done")
        }),
      {},
      "runbook",
    )
  })
})

describe("AwsAuth's title", () => {
  it("heads the block filled, and what it reads holds up no sign-in", async () => {
    const seen = await trusted(
      [
        '<AwsAuth id="aws" title="Signed in to {{ .outputs.probe.ACCOUNT }}" detectCredentials={false} />',
        '<AccountProbe id="probe" envFrom={["aws"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const before = yield* viewWhen(
            s,
            "aws",
            asCredential,
            (view) => view.credential?._tag === "SignedOut" || view.status._tag === "Failed",
          )
          if (before.credential?._tag !== "SignedOut") return { before }
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: {
              _tag: "SignIn",
              method: "credentials",
              fields: {
                accessKeyId: Redacted.make("AKIAFAKE0001"),
                secretAccessKey: Redacted.make(SECRET),
              },
            },
          })
          yield* once(s, "aws", "Ready")
          yield* s.client.RunBlock({ session: s.session, block: blockId("probe") })
          yield* viewWhen(s, "probe", asTask, (view) => view.status._tag === "Done")
          return { before, shown: (yield* s.client.GetSession({ session: s.session })).shown }
        }),
    )
    // Waiting on nothing the title reads: the probe runs only once it is signed in.
    expect(seen.before.status).toEqual({ _tag: "Idle" })
    expect(seen.before.credential?._tag).toBe("SignedOut")
    const filled = "Signed in to 111111111111"
    expect(seen.shown).toEqual([{ index: 0, title: filled }])
  })
})

describe("the AWS fake, refusing the settings it was configured with", () => {
  /** What the fake answers `configure` with `settings`: accepted, or the plugin's refusal. */
  const configuredWith = (settings: Record<string, string>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          const provider = yield* providers.open("aws", {
            stateDir: "/state/s1/aws",
            environment: new Map(),
            caBundleFile: Option.none(),
            proxy: Option.none(),
            settings,
          })
          yield* provider.describe
          return "accepted"
        }),
      ).pipe(
        Effect.match({ onFailure: (error) => error.message, onSuccess: (answer) => answer }),
        Effect.provide(fakeCredentialProviders({ aws: AWS_FAKE })),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({}, ["/state/s1/aws"]))),
      ),
    )
  const hasNo = (names: string) => `AWS has no setting ${names}: its only setting is defaultRegion`
  const notAnIdentifier = "(a name that is not an identifier)"

  it("names a setting it hasn't once, sorted by byte, and shows only an identifier of 64 bytes or fewer", async () => {
    expect(await configuredWith({ zone: "a", cloud: "b" })).toBe(hasNo("cloud, zone"))
    // The plugin keeps the names it shows in a set, so two it can't show are one name.
    expect(await configuredWith({ "a b": "x", "c d": "y", zone: "z" })).toBe(
      hasNo(`${notAnIdentifier}, zone`),
    )
    expect(await configuredWith({ [`n${"_".repeat(63)}`]: "x", [`n${"_".repeat(64)}`]: "y" })).toBe(
      hasNo(`${notAnIdentifier}, n${"_".repeat(63)}`),
    )
  })

  it("shows the empty name, which is an identifier of no bytes", async () => {
    expect(await configuredWith({ "": "x" })).toBe(hasNo(""))
  })

  it("takes the block's Default Region alone", async () => {
    expect(await configuredWith({ defaultRegion: "eu-west-1" })).toBe("accepted")
  })
})

describe("the AWS fake, marking what it gives a run", () => {
  /** What a run gets from keys found in the environment under `environment`, by name: whether it is sensitive, and where it goes. */
  const valuesOf = (environment: Record<string, string>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          const provider = yield* providers.open("aws", {
            stateDir: "/state/s1/aws",
            environment: new Map(
              Object.entries(environment).map(([name, text]) => [name, Redacted.make(text)]),
            ),
            caBundleFile: Option.none(),
            proxy: Option.none(),
            settings: {},
          })
          yield* provider.describe
          yield* provider.detect([{ kind: "env", prefix: Option.none() }], {
            pins: {},
            requirements: [],
          })
          const env = yield* provider.env
          return Object.fromEntries(
            env.values.map((value) => [value.name, { sensitive: value.sensitive, to: value.to }]),
          )
        }),
      ).pipe(
        Effect.orDie,
        Effect.provide(fakeCredentialProviders({ aws: AWS_FAKE })),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({}, ["/state/s1/aws"]))),
      ),
    )

  it("marks the secret key and the session token sensitive, and the access key id and expiry not, as the plugin does", async () => {
    const values = await valuesOf({
      AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
      AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
      AWS_SESSION_TOKEN: "fake-session-token-0001",
      AWS_CREDENTIAL_EXPIRATION: "2036-01-02T03:04:05Z",
    })
    expect(values).toMatchObject({
      AWS_ACCESS_KEY_ID: { sensitive: false, to: ["env", "output"] },
      AWS_SECRET_ACCESS_KEY: { sensitive: true },
      AWS_SESSION_TOKEN: { sensitive: true, to: ["env", "output"] },
      AWS_CREDENTIAL_EXPIRATION: { sensitive: false, to: ["env", "output"] },
    })
  })
})

describe("AwsAuth and the outputs of a resumed script", () => {
  it("declares no outside state: a resumed script that read its sign-in is not marked as from an earlier run", () => {
    expect(awsAuth.outsideState).toBeUndefined()
  })
})
