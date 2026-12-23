import { describe, expect, it } from "bun:test"
import { inspect } from "node:util"
import { DateTime, Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask, endWithExitCode } from "@runbooks/blocks-core/contract"
import { EnvPrefix, givenOf } from "@runbooks/blocks-core/given"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { serveEngine } from "@runbooks/core/handlers"
import type { BlockView, EngineClient, WatchMode } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { once, openTrusted, type TrustedSession } from "@runbooks/core/test-utils/credentialSession"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { saveRunbook } from "@runbooks/core/test-utils/saveRunbook"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential, asTask, statusOf, viewWhen } from "@runbooks/core/test-utils/views"
import { type AwsAuthProps, awsAuth, instruction, request } from "./block.ts"
import { AWS_FAKE } from "./fake.ts"

// AwsAuth's request and instruction from its props, then the block through
// the engine against the fake AWS provider, as a window drives it: the
// real parser and session, over an in-memory file system.
// The refusal texts that are the plugin's are copied from its source at
// runbooks-plugins 6cb860a: crates/credential-aws/src/{detect,identity,methods,plugin,profile,region,settings}.rs.

const RUNBOOK = "/rb/runbook.mdx"
const SECRET = "fake-aws-secret-0001"
const ROLE_SESSION = "fake-aws-role-0001"
const KEY_ID = "AKIAFAKE0001"
const ROLE_KEY_ID = "ASIAFAKE0001"
const blockId = Schema.decodeSync(BlockId)
const TITLE = { title: "Sign in to AWS" }
const IDENTITY_NAMES = [
  "AWS_ACCOUNT_ID",
  "AWS_ACCOUNT_NAME",
  "AWS_PRINCIPAL_ARN",
  "AWS_ROLE_NAME",
  "AWS_AUTH_TYPE",
] as const
const IDENTITY_UNSHOWN = Object.fromEntries(
  IDENTITY_NAMES.map((name) => [name, { sensitive: false }]),
)
const typedUserOutputs = (region: string) =>
  Object.fromEntries(
    Object.entries({
      AWS_REGION: region,
      AWS_DEFAULT_REGION: region,
      AWS_ACCOUNT_ID: "111111111111",
      AWS_ACCOUNT_NAME: "fake-alias-production",
      AWS_PRINCIPAL_ARN: "arn:aws:iam::111111111111:user/fake-dev",
      AWS_ROLE_NAME: "",
      AWS_AUTH_TYPE: "credentials",
    }).map(([name, value]) => [name, { _tag: "Shown" as const, value }]),
  )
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

  it("names each method's button, Authenticate where it gives none", () => {
    const looks = request(props({})).methodLooks ?? {}
    expect(
      Object.fromEntries(Object.entries(looks).map(([method, look]) => [method, look.submit])),
    ).toEqual({ credentials: undefined, sso: "Sign in with SSO", profile: "Use Selected Profile" })
  })

  it("draws the credentials tab with a key icon, the profile tab with a user and AWS SSO with an external link and a line saying what it does", () => {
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

  it("gives the access keys and the SSO start URL example values as placeholders, the session token a note that it is for temporary credentials, and each tab's Default Region its help and its picker", () => {
    const fieldsOf = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(Object.entries(looks ?? {}).map(([method, look]) => [method, look.fields]))
    const region = {
      defaultRegion: {
        placeholder: "Select region...",
        help: "This is the AWS region used by CLI commands that don't explicitly specify a region. This sets the `AWS_REGION` and `AWS_DEFAULT_REGION` environment variables.",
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
      { kind: "env", prefix: Option.some(EnvPrefix.make("PROD_")) },
      { kind: "env", prefix: Option.none() },
      { kind: "outputs", from: blockId("keys") },
    ])
    expect(asked.pins).toEqual(givenOf({ account: "111111111111", role: "Admin" }))
    expect(asked.settings).toEqual(givenOf({ defaultRegion: "us-gov-west-1" }))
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

  it("declares every name the AWS plugin sets, reads a web identity from or keeps out of a run, and publishes the region, the expiry and who signed in, how and where, none of them sensitive and no key", () => {
    expect([...awsAuth.envNames].sort()).toEqual([
      "AWS_ACCESS_KEY_ID",
      "AWS_ACCOUNT_ID",
      "AWS_CREDENTIAL_EXPIRATION",
      "AWS_DEFAULT_PROFILE",
      "AWS_DEFAULT_REGION",
      "AWS_PROFILE",
      "AWS_REGION",
      "AWS_ROLE_ARN",
      "AWS_ROLE_SESSION_NAME",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SECURITY_TOKEN",
      "AWS_SESSION_TOKEN",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
    ])
    expect(awsAuth.outputs(props({}))).toEqual({
      AWS_REGION: { sensitive: false },
      AWS_DEFAULT_REGION: { sensitive: false },
      AWS_CREDENTIAL_EXPIRATION: { sensitive: false },
      ...IDENTITY_UNSHOWN,
    })
  })

  it("pins an account ID that starts with zeros, digit for digit", () => {
    expect(request(props({ ssoAccountId: "000123456789", ssoRoleName: "Admin" })).pins).toEqual(
      givenOf({ account: "000123456789", role: "Admin" }),
    )
  })

  it("refuses two block sources", () => {
    const refused = (p: object) =>
      Schema.decodeUnknownResult(awsAuth.props)({ ...TITLE, ...p })._tag
    expect(refused({ detectCredentials: [{ block: "a" }, { block: "b" }] })).toBe("Failure")
    expect(refused({ detectCredentials: [{ block: "a" }, "env"] })).toBe("Success")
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

const AWS_VARIABLES = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SECURITY_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_CREDENTIAL_EXPIRATION",
  "AWS_ACCOUNT_ID",
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_ROLE_ARN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_SESSION_NAME",
]
const PUBLISHED_ONLY = ["AWS_ACCOUNT_NAME", "AWS_PRINCIPAL_ARN", "AWS_ROLE_NAME", "AWS_AUTH_TYPE"]

const environmentProbe = defineTask({
  name: "EnvironmentProbe",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ SEEN: { sensitive: false } }),
  run: (_, { env }) =>
    Stream.make({
      _tag: "Output",
      key: "SEEN",
      value: JSON.stringify(
        Object.fromEntries(
          [...AWS_VARIABLES, ...PUBLISHED_ONLY, "KEPT"].flatMap((name) => {
            const value = env[name]
            return value === undefined ? [] : [[name, Redacted.value(value)]]
          }),
        ),
      ),
    } as const),
  instruction: () => [],
})

const WAITING_FOR_ASSUME_ROLE: BlockStatus = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("assume_role"), capability: "run" }],
}

interface Opened extends TrustedSession {
  readonly save: (runbook: string) => Effect.Effect<void, unknown>
}

const trusted = <A>(
  runbook: string,
  use: (s: Opened) => Effect.Effect<A, unknown>,
  environment: Record<string, string> = {},
  watch?: WatchMode,
  { aws = AWS_FAKE, database = memorySessionDatabase() } = {},
): Promise<A> => {
  const fs = testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/state"])
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* openTrusted(RUNBOOK, watch)
        return yield* use({
          ...s,
          save: (text) => saveRunbook(s.client, s.session, fs, RUNBOOK, text),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: {
              ...TOY_REGISTRY,
              Run: defineTask({ ...TOY_REGISTRY.Run, outputsProp: () => "outputs" }),
              AwsAuth: awsAuth,
              AssumeRole: assumeRole,
              AccountProbe: accountProbe,
              RegionProbe: regionProbe,
              NamesProbe: namesProbe,
              EnvironmentProbe: environmentProbe,
            },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...environment },
          }),
        ),
        Effect.provide(fakeCredentialProviders({ aws })),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore({ database })),
        Effect.provide(makeTestSpawner()),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    ),
  )
}

describe("AwsAuth against the fake", () => {
  const OWN_AWS = Object.fromEntries(AWS_VARIABLES.map((name) => [name, `own-${name}`]))
  const PERSON = { ...OWN_AWS, KEPT: "kept" }
  const seenBy = (s: Opened) =>
    Effect.gen(function* () {
      yield* s.client.RunBlock({ session: s.session, block: blockId("probe") })
      const { block } = yield* s.client.WaitForBlock({
        session: s.session,
        block: blockId("probe"),
        timeoutMillis: 5_000,
      })
      const seen = asTask(block).outputs.SEEN
      return seen?._tag === "Shown" ? (JSON.parse(seen.value) as Record<string, string>) : undefined
    })

  it("gives a script none of the person's AWS variables in a runbook with an AwsAuth it doesn't name, and all of them in a runbook with no sign-in block", async () => {
    const probe = '<EnvironmentProbe id="probe" />'
    const signIn = '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />'
    expect(await trusted(`${signIn}\n\n${probe}`, seenBy, PERSON)).toEqual({ KEPT: "kept" })
    expect(await trusted(probe, seenBy, PERSON)).toEqual(PERSON)
  })

  const seenNamingIt = (person: Readonly<Record<string, string>>) =>
    trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />',
        '<EnvironmentProbe id="probe" envFrom={["aws"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "SignedOut")
          yield* s.client.ActOnCredential({
            session: s.session,
            block: blockId("aws"),
            action: {
              _tag: "SignIn",
              method: "credentials",
              fields: {
                accessKeyId: Redacted.make(KEY_ID),
                secretAccessKey: Redacted.make(SECRET),
              },
            },
          })
          yield* once(s, "aws", "Ready")
          return yield* seenBy(s)
        }),
      person,
    )

  it("gives a script that names an AwsAuth signed in with keys no profile and no web identity of the person's", async () => {
    const seen = await seenNamingIt(PERSON)
    expect(seen?.AWS_ACCESS_KEY_ID).toBe(KEY_ID)
    expect(seen?.KEPT).toBe("kept")
    expect(Object.keys(seen ?? {})).not.toContain("AWS_PROFILE")
    expect(Object.keys(seen ?? {})).not.toContain("AWS_DEFAULT_PROFILE")
    expect(Object.keys(seen ?? {})).not.toContain("AWS_ROLE_ARN")
    expect(Object.keys(seen ?? {})).not.toContain("AWS_WEB_IDENTITY_TOKEN_FILE")
    expect(Object.keys(seen ?? {})).not.toContain("AWS_ROLE_SESSION_NAME")
  })

  it("gives the provider the web identity of the environment Runbooks started in, for its detection", async () => {
    const identity = {
      AWS_ROLE_ARN: "arn:aws:iam::111111111111:role/machine",
      AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token",
      AWS_ROLE_SESSION_NAME: "pod",
    }
    let given: Record<string, string | undefined> = {}
    const aws = {
      ...AWS_FAKE,
      machine: (environment: Readonly<Record<string, string>>) => {
        given = Object.fromEntries(Object.keys(identity).map((name) => [name, environment[name]]))
        return {}
      },
    }
    await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={["env"]} />',
      (s) => once(s, "aws", "SignedOut"),
      identity,
      undefined,
      { aws },
    )
    expect(given).toEqual(identity)
  })

  it("gives a script that names it the account's id and the region under both names, and no name it only publishes", async () => {
    expect(await seenNamingIt({ KEPT: "kept" })).toEqual({
      KEPT: "kept",
      AWS_ACCESS_KEY_ID: KEY_ID,
      AWS_SECRET_ACCESS_KEY: SECRET,
      AWS_REGION: "us-east-1",
      AWS_DEFAULT_REGION: "us-east-1",
      AWS_ACCOUNT_ID: "111111111111",
    })
  })

  it("leaves a script that names no sign-in block the person's own AWS_ROLE_NAME, and each other name an AwsAuth on its page only publishes", async () => {
    const own = Object.fromEntries(PUBLISHED_ONLY.map((name) => [name, `own-${name}`]))
    const seen = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />\n\n<EnvironmentProbe id="probe" />',
      seenBy,
      { ...PERSON, ...own },
    )
    expect(seen).toEqual({ KEPT: "kept", ...own })
  })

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
        targets: { account: { id: "111111111111", name: "fake-alias-production" } },
      },
    })
    expect(
      ready.credential?._tag === "Ready" && Object.keys(ready.credential.identity.targets),
    ).toEqual(["account"])
    expect(ready.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(ready.outputs).toEqual(typedUserOutputs("us-east-1"))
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
    expect(await regionOf({ defaultRegion: "us-west-2" })).toEqual(typedUserOutputs("us-west-2"))
    expect(await regionOf({})).toEqual(typedUserOutputs("eu-west-1"))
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

  it("finds the login under the prefix it names", async () => {
    const found = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={[{ env: { prefix: "PROD_" } }]} />',
      (s) => once(s, "aws", "Found"),
      { PROD_AWS_ACCESS_KEY_ID: KEY_ID, PROD_AWS_SECRET_ACCESS_KEY: SECRET },
    )
    expect(found.credential).toMatchObject({ _tag: "Found", source: "env" })
  })

  it("refuses an account a form gives that isn't 12 digits, and pins nothing for a blank one", async () => {
    const withAccount = (account: string) =>
      trusted(
        [
          `<Form id="where">\n\`\`\`yaml\n- name: Account\n  type: string\n  default: "${account}"\n\`\`\`\n</Form>`,
          '<AwsAuth title="Sign in to AWS" id="aws" inputsId="where" ssoAccountId="{{ .inputs.Account }}" ssoRoleName="Admin" />',
        ].join("\n\n"),
        (s) =>
          viewWhen(
            s,
            "aws",
            asCredential,
            (view) =>
              view.status._tag === "Failed" ||
              view.credential?._tag === "Found" ||
              (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
          ),
        { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET },
      )
    expect((await withAccount("1234")).status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "PropError",
        prop: "ssoAccountId",
        message: "is refused once filled: an AWS account ID is 12 digits, such as 111122223333",
      },
    })
    expect((await withAccount("  ")).credential).toMatchObject({ _tag: "Found", source: "env" })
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

  it("keeps the login of an SSO session's keys it finds when an agent asks to change their account or role, which come with the keys, and says so", async () => {
    const answers = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" />',
      (s) =>
        Effect.gen(function* () {
          const act = (action: Parameters<EngineClient["ActOnCredential"]>[0]["action"]) =>
            s.client.ActOnCredential({ session: s.session, block: blockId("aws"), action })
          yield* once(s, "aws", "Found")
          yield* act({ _tag: "Confirm" })
          yield* once(s, "aws", "Ready")
          const role = yield* act({ _tag: "ChooseTarget", level: "role", id: "ReadOnly" })
          const account = yield* act({
            _tag: "ChooseTarget",
            level: "account",
            id: "222222222222",
          })
          return { role, account, after: yield* s.view("aws") }
        }),
      {
        AWS_ACCESS_KEY_ID: "ASIAFAKESSO0001",
        AWS_SECRET_ACCESS_KEY: "fake-aws-sso-0001",
        AWS_SESSION_TOKEN: "fake-aws-sso-session-0001",
      },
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
    expect(asCredential(answers.after).credential).toMatchObject({
      _tag: "Ready",
      identity: { targets: { account: { id: "111111111111" }, role: { id: "Admin" } } },
    })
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

  it("needs a title with text in it, and gives none by default", async () => {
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

  it("refuses an ssoAccountId that isn't 12 digits, and takes a blank, padded or form-read one", async () => {
    const account = (id: string, pin: string) =>
      `<AwsAuth title="t" id="${id}" inputsId="where" detectCredentials={false} ${pin} />`
    const errors = await trusted(
      [
        account("alone", 'ssoAccountId="1111-2222-3333"'),
        account("pinned", 'ssoAccountId="1111-2222-3333" ssoRoleName="Admin"'),
        account("blank", 'ssoAccountId="  "'),
        account("padded", 'ssoAccountId=" 111122223333 "'),
        account("filled", 'ssoAccountId="{{ .inputs.Account }}"'),
        '<Form id="where">\n```yaml\n- name: Account\n  type: string\n```\n</Form>',
      ].join("\n\n"),
      (s) =>
        Effect.map(s.document(), ({ blocks }) =>
          blocks.flatMap((block) =>
            block._tag === "Misconfigured"
              ? block.errors.map(({ code, location, message }) => ({
                  code,
                  line: location.span.start.line,
                  prop: location.prop,
                  message,
                }))
              : [],
          ),
        ),
    )
    expect(errors).toEqual(
      [1, 3].map((line) => ({
        code: "badProp",
        line,
        prop: "ssoAccountId",
        message:
          "the `ssoAccountId` prop of <AwsAuth>: an AWS account ID is 12 digits, such as 111122223333",
      })),
    )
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
    expect(seen.typed).toEqual(everyTab("eu-west-1"))
    expect(seen.after).toEqual(everyTab("us-west-2"))
    expect(seen.edited).toEqual(everyTab("us-west-2"))
    expect(seen.ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        targets: {
          account: { id: "222222222222", name: "222222222222" },
          role: { id: "Admin", name: "Admin" },
        },
      },
    })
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
        principal:
          "arn:aws:sts::222222222222:assumed-role/AWSReservedSSO_Admin_fake/fake-sso@example.com",
        targets: {
          account: { id: "222222222222", name: "222222222222" },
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

type CredentialActionOf = Parameters<EngineClient["ActOnCredential"]>[0]["action"]

describe("AwsAuth's identity outputs, against the fake", () => {
  const AUTH_TYPES = ["credentials", "sso", "profile", "web_identity"]
  const act = (s: Opened, block: string, action: CredentialActionOf) =>
    s.client.ActOnCredential({ session: s.session, block: blockId(block), action })
  const identityOf = (view: { readonly outputs?: Record<string, unknown> }) => {
    const shown = Object.fromEntries(
      IDENTITY_NAMES.map((name) => {
        const output = view.outputs?.[name]
        return [
          name,
          typeof output === "object" && output !== null && "value" in output
            ? output.value
            : output,
        ]
      }),
    )
    expect(AUTH_TYPES).toContain(String(shown["AWS_AUTH_TYPE"]))
    expect(shown["AWS_ACCOUNT_NAME"]).not.toBe(shown["AWS_ACCOUNT_ID"])
    return shown
  }
  const sso = (s: Opened, block: string) =>
    act(s, block, {
      _tag: "SignIn",
      method: "sso",
      fields: { ssoStartUrl: Redacted.make("https://example.awsapps.com/start") },
    })

  it("says, for keys it finds, the account, its alias, the user's or the role session's ARN, the role a user's keys lack, and credentials", async () => {
    const found = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="user" />',
        '<AwsAuth title="Sign in to AWS" id="role" detectCredentials={[{ env: { prefix: "ROLE_" } }]} ssoAccountId="111111111111" ssoRoleName="Admin" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "user", "Found")
          yield* act(s, "user", { _tag: "Confirm" })
          return { user: yield* once(s, "user", "Ready"), role: yield* once(s, "role", "Ready") }
        }),
      {
        AWS_ACCESS_KEY_ID: KEY_ID,
        AWS_SECRET_ACCESS_KEY: SECRET,
        ROLE_AWS_ACCESS_KEY_ID: ROLE_KEY_ID,
        ROLE_AWS_SECRET_ACCESS_KEY: ROLE_SESSION,
        ROLE_AWS_SESSION_TOKEN: "fake-session-token-0001",
      },
    )
    expect(identityOf(found.user)).toEqual({
      AWS_ACCOUNT_ID: "111111111111",
      AWS_ACCOUNT_NAME: "fake-alias-production",
      AWS_PRINCIPAL_ARN: "arn:aws:iam::111111111111:user/fake-dev",
      AWS_ROLE_NAME: "",
      AWS_AUTH_TYPE: "credentials",
    })
    expect(identityOf(found.role)).toEqual({
      AWS_ACCOUNT_ID: "111111111111",
      AWS_ACCOUNT_NAME: "fake-alias-production",
      AWS_PRINCIPAL_ARN: "arn:aws:sts::111111111111:assumed-role/Admin/fake-session",
      AWS_ROLE_NAME: "Admin",
      AWS_AUTH_TYPE: "credentials",
    })
  })

  it("says, for an SSO session's keys it finds, the account, its alias, the role and its ARN the caller check gives, and credentials, the ARN its principal", async () => {
    const ready = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "Found")
          yield* act(s, "aws", { _tag: "Confirm" })
          return yield* once(s, "aws", "Ready")
        }),
      {
        AWS_ACCESS_KEY_ID: "ASIAFAKESSO0001",
        AWS_SECRET_ACCESS_KEY: "fake-aws-sso-0001",
        AWS_SESSION_TOKEN: "fake-aws-sso-session-0001",
      },
    )
    const arn =
      "arn:aws:sts::111111111111:assumed-role/AWSReservedSSO_Admin_fake/fake-sso@example.com"
    expect(identityOf(ready)).toEqual({
      AWS_ACCOUNT_ID: "111111111111",
      AWS_ACCOUNT_NAME: "fake-alias-production",
      AWS_PRINCIPAL_ARN: arn,
      AWS_ROLE_NAME: "Admin",
      AWS_AUTH_TYPE: "credentials",
    })
    expect(ready.credential).toMatchObject({ identity: { principal: arn } })
  })

  const FOUND_SSO = {
    AWS_ACCESS_KEY_ID: "ASIAFAKESSO0001",
    AWS_SECRET_ACCESS_KEY: "fake-aws-sso-0001",
    AWS_SESSION_TOKEN: "fake-aws-sso-session-0001",
  }

  it("refuses an SSO session's keys it finds under a pin to another account or role, saying what the login comes with, and takes them under a pin to theirs", async () => {
    const states = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="other_account" ssoAccountId="222222222222" ssoRoleName="Admin" />',
        '<AwsAuth title="Sign in to AWS" id="other_role" ssoAccountId="111111111111" ssoRoleName="ReadOnly" />',
        '<AwsAuth title="Sign in to AWS" id="theirs" ssoAccountId="111111111111" ssoRoleName="Admin" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return {
            otherAccount: yield* once(s, "other_account", "SignedOut"),
            otherRole: yield* once(s, "other_role", "SignedOut"),
            theirs: yield* once(s, "theirs", "Ready"),
          }
        }),
      FOUND_SSO,
    )
    expect(states.otherAccount.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "pinMismatch", message: "The login comes with account 111111111111." },
    })
    expect(states.otherRole.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "pinMismatch", message: "The login comes with role Admin." },
    })
    expect(states.theirs.credential).toMatchObject({
      _tag: "Ready",
      identity: { targets: { account: { id: "111111111111" }, role: { id: "Admin" } } },
    })
  })

  it("dates an SSO session's keys it finds only by AWS_CREDENTIAL_EXPIRATION, on its card and in its output, where an SSO sign-in's session ends in 8 hours", async () => {
    const seen = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="undated" />',
        '<AwsAuth title="Sign in to AWS" id="dated" detectCredentials={[{ env: { prefix: "DATED_" } }]} />',
        '<AwsAuth title="Sign in to AWS" id="signed_in" detectCredentials={false} ssoAccountId="111111111111" ssoRoleName="Admin" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          for (const block of ["undated", "dated"]) {
            yield* once(s, block, "Found")
            yield* act(s, block, { _tag: "Confirm" })
          }
          yield* once(s, "signed_in", "SignedOut")
          yield* sso(s, "signed_in")
          const expiryOf = (block: string) =>
            Effect.map(once(s, block, "Ready"), (view) => {
              const at =
                view.credential?._tag === "Ready" ? view.credential.identity.expiresAt : undefined
              return {
                card: at === undefined ? undefined : DateTime.toEpochMillis(at),
                output: view.outputs?.["AWS_CREDENTIAL_EXPIRATION"],
              }
            })
          return {
            undated: yield* expiryOf("undated"),
            dated: yield* expiryOf("dated"),
            signedIn: yield* expiryOf("signed_in"),
          }
        }),
      {
        ...FOUND_SSO,
        ...Object.fromEntries(
          Object.entries(FOUND_SSO).map(([name, value]) => [`DATED_${name}`, value]),
        ),
        DATED_AWS_CREDENTIAL_EXPIRATION: "2036-01-02T03:04:05Z",
      },
    )
    expect(seen.undated).toEqual({ card: undefined, output: undefined })
    expect(seen.dated).toEqual({
      card: Date.parse("2036-01-02T03:04:05Z"),
      output: { _tag: "Shown", value: "2036-01-02T03:04:05Z" },
    })
    const left = (seen.signedIn.card ?? 0) - Date.now()
    expect(left).toBeGreaterThan(7 * 60 * 60_000)
    expect(left).toBeLessThanOrEqual(8 * 60 * 60_000)
  })

  it("shows an SSO login on its card as a role, its account by the name it was picked by from the list, else its alias, else its id", async () => {
    const cards = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="picked" detectCredentials={false} />',
        '<AwsAuth title="Sign in to AWS" id="aliased" detectCredentials={false} ssoAccountId="111111111111" ssoRoleName="Admin" />',
        '<AwsAuth title="Sign in to AWS" id="unaliased" detectCredentials={false} ssoAccountId="222222222222" ssoRoleName="Admin" />',
        '<AwsAuth title="Sign in to AWS" id="found" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          for (const block of ["picked", "aliased", "unaliased"]) {
            yield* once(s, block, "SignedOut")
            yield* sso(s, block)
          }
          yield* once(s, "picked", "ChoosingTarget")
          yield* act(s, "picked", { _tag: "ChooseTarget", level: "account", id: "222222222222" })
          yield* once(s, "picked", "ChoosingTarget")
          yield* act(s, "picked", { _tag: "ChooseTarget", level: "role", id: "Admin" })
          yield* once(s, "found", "Found")
          yield* act(s, "found", { _tag: "Confirm" })
          const cardOf = (block: string) =>
            Effect.map(once(s, block, "Ready"), (view) =>
              view.credential?._tag === "Ready"
                ? { kind: view.credential.identity.kind, targets: view.credential.identity.targets }
                : view.credential?._tag,
            )
          return {
            picked: yield* cardOf("picked"),
            aliased: yield* cardOf("aliased"),
            unaliased: yield* cardOf("unaliased"),
            found: yield* cardOf("found"),
          }
        }),
      FOUND_SSO,
    )
    const admin = { id: "Admin", name: "Admin" }
    const asRole = (id: string, name: string) => ({
      kind: "role" as const,
      targets: { account: { id, name }, role: admin },
    })
    expect(cards).toEqual({
      picked: asRole("222222222222", "fake-staging"),
      aliased: asRole("111111111111", "fake-alias-production"),
      unaliased: asRole("222222222222", "222222222222"),
      found: asRole("111111111111", "fake-alias-production"),
    })
  })

  it("says sso, the name of the account the person chose from the list, and the role they chose, after an SSO sign-in", async () => {
    const ready = await trusted(
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "aws", "SignedOut")
          yield* sso(s, "aws")
          yield* once(s, "aws", "ChoosingTarget")
          yield* act(s, "aws", { _tag: "ChooseTarget", level: "account", id: "222222222222" })
          yield* once(s, "aws", "ChoosingTarget")
          yield* act(s, "aws", { _tag: "ChooseTarget", level: "role", id: "Admin" })
          return yield* once(s, "aws", "Ready")
        }),
    )
    expect(identityOf(ready)).toEqual({
      AWS_ACCOUNT_ID: "222222222222",
      AWS_ACCOUNT_NAME: "fake-staging",
      AWS_PRINCIPAL_ARN:
        "arn:aws:sts::222222222222:assumed-role/AWSReservedSSO_Admin_fake/fake-sso@example.com",
      AWS_ROLE_NAME: "Admin",
      AWS_AUTH_TYPE: "sso",
    })
  })

  it("gives, for an SSO sign-in that pins its account and role, the account's alias, or none, never its id", async () => {
    const pinned = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="aliased" detectCredentials={false} ssoAccountId="111111111111" ssoRoleName="Admin" />',
        '<AwsAuth title="Sign in to AWS" id="unaliased" detectCredentials={false} ssoAccountId="222222222222" ssoRoleName="Admin" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          for (const block of ["aliased", "unaliased"]) {
            yield* once(s, block, "SignedOut")
            yield* sso(s, block)
          }
          return {
            aliased: yield* once(s, "aliased", "Ready"),
            unaliased: yield* once(s, "unaliased", "Ready"),
          }
        }),
    )
    expect(identityOf(pinned.aliased)).toMatchObject({
      AWS_ACCOUNT_ID: "111111111111",
      AWS_ACCOUNT_NAME: "fake-alias-production",
      AWS_AUTH_TYPE: "sso",
    })
    expect(identityOf(pinned.unaliased)).toMatchObject({
      AWS_ACCOUNT_ID: "222222222222",
      AWS_ACCOUNT_NAME: "",
      AWS_AUTH_TYPE: "sso",
    })
  })

  it("says profile for a profile signed in, and credentials for keys typed in", async () => {
    const signedIn = await trusted(
      [
        '<AwsAuth title="Sign in to AWS" id="profile" detectCredentials={false} />',
        '<AwsAuth title="Sign in to AWS" id="typed" detectCredentials={false} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "profile", "SignedOut")
          yield* act(s, "profile", {
            _tag: "SignIn",
            method: "profile",
            fields: { profile: Redacted.make("fake-dev") },
          })
          yield* once(s, "typed", "SignedOut")
          yield* act(s, "typed", {
            _tag: "SignIn",
            method: "credentials",
            fields: {
              accessKeyId: Redacted.make(KEY_ID),
              secretAccessKey: Redacted.make(SECRET),
            },
          })
          return {
            profile: yield* once(s, "profile", "Ready"),
            typed: yield* once(s, "typed", "Ready"),
          }
        }),
    )
    const user = {
      AWS_ACCOUNT_ID: "111111111111",
      AWS_ACCOUNT_NAME: "fake-alias-production",
      AWS_PRINCIPAL_ARN: "arn:aws:iam::111111111111:user/fake-dev",
      AWS_ROLE_NAME: "",
    }
    expect(identityOf(signedIn.profile)).toEqual({ ...user, AWS_AUTH_TYPE: "profile" })
    expect(identityOf(signedIn.typed)).toEqual({ ...user, AWS_AUTH_TYPE: "credentials" })
  })

  it("says credentials for keys it reads from a block's outputs", async () => {
    const ready = await trusted(
      [
        '<AssumeRole id="assume_role" />',
        '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={[{ block: "assume_role" }]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.client.RunBlock({ session: s.session, block: blockId("assume_role") })
          yield* once(s, "aws", "Found")
          yield* act(s, "aws", { _tag: "Confirm" })
          return yield* once(s, "aws", "Ready")
        }),
    )
    expect(identityOf(ready)).toMatchObject({
      AWS_ACCOUNT_ID: "111111111111",
      AWS_AUTH_TYPE: "credentials",
    })
  })
})

describe("AwsAuth's levels and ChangeTarget", () => {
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

describe("AwsAuth in a session opened again", () => {
  it("says who signed in, by credentials and the account's alias, for a login saved with its region alone or with every output", async () => {
    const { identity: _, ...regionAlone } = {
      ...AWS_FAKE,
      fieldNames: { defaultRegion: "AWS_REGION" },
    }
    const runbook =
      '<AwsAuth title="Sign in to AWS" id="aws" detectCredentials={false} ssoAccountId="111111111111" ssoRoleName="Admin" />'
    for (const [aws, saved] of [
      [regionAlone, ["AWS_REGION"]],
      [AWS_FAKE, Object.keys(typedUserOutputs("us-east-1"))],
    ] as const) {
      const database = memorySessionDatabase()
      const before = await trusted(
        runbook,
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
        {},
        undefined,
        { aws, database },
      )
      expect(Object.keys(before.outputs ?? {})).toEqual(expect.arrayContaining([...saved]))
      expect(before.outputs?.["AWS_ACCOUNT_ID"] === undefined).toBe(aws === regionAlone)

      const after = await trusted(runbook, (s) => once(s, "aws", "Ready"), {}, undefined, {
        database,
      })
      expect(after.outputs).toMatchObject({
        ...typedUserOutputs("us-east-1"),
        AWS_PRINCIPAL_ARN: { value: expect.stringContaining(":assumed-role/") },
        AWS_ROLE_NAME: { value: "Admin" },
      })
    }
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
    expect(seen.before.status).toEqual({ _tag: "Idle" })
    expect(seen.before.credential?._tag).toBe("SignedOut")
    const filled = "Signed in to 111111111111"
    expect(seen.shown).toEqual([{ index: 0, title: filled }])
  })
})

describe("the AWS fake, refusing the settings it was configured with", () => {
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

  it("marks who signed in, how and where not sensitive, and gives the run the account id and the default region, and the rest to outputs only", async () => {
    const values = await valuesOf({ AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET })
    const run = { sensitive: false, to: ["env", "output"] }
    const shown = { sensitive: false, to: ["output"] }
    expect(values).toMatchObject({
      AWS_REGION: run,
      AWS_DEFAULT_REGION: run,
      AWS_ACCOUNT_ID: run,
      AWS_ACCOUNT_NAME: shown,
      AWS_PRINCIPAL_ARN: shown,
      AWS_ROLE_NAME: shown,
      AWS_AUTH_TYPE: shown,
    })
  })
})

describe("AwsAuth's suggests", () => {
  it("offers its accounts, each account's roles and its regions, and says which outputs hold the current one of each and who signed in", () => {
    expect(awsAuth.suggests?.(props({}))).toEqual({
      principal: "AWS_PRINCIPAL_ARN",
      lists: {
        account: {
          from: "targets",
          current: { id: "AWS_ACCOUNT_ID", name: "AWS_ACCOUNT_NAME" },
        },
        role: {
          from: "targets",
          under: "account",
          current: { id: "AWS_ROLE_NAME", name: "AWS_ROLE_NAME" },
        },
        region: { from: "choices", under: "account", current: { id: "AWS_REGION" } },
      },
    })
  })
})

describe("a source `detectCredentials` doesn't know", () => {
  it.each(["nope", 5, null, { foo: 1 }])("is refused with every form it takes: %j", (source) => {
    expect(() => props({ detectCredentials: [source] })).toThrow(
      'Expected "env", { env: { prefix: "PROD_" } } or { block: "some-id" }',
    )
  })
})

describe("AwsAuth, on a source block that doesn't declare a login's outputs", () => {
  const errorsFor = (...outputs: ReadonlyArray<string>) =>
    trusted(
      [
        `<Run id="keys" command="keys" outputs={${JSON.stringify(outputs)}} />`,
        '<AwsAuth title="t" id="aws" detectCredentials={[{ block: "keys" }]} />',
      ].join("\n\n"),
      (s) =>
        Effect.map(s.document(), ({ blocks }) =>
          blocks.flatMap((block) =>
            block._tag === "Misconfigured"
              ? block.errors.map(({ code, location, message }) => [code, location.prop, message])
              : [],
          ),
        ),
    )

  it("is an error that names what to declare", async () => {
    expect(await errorsFor()).toStrictEqual([
      [
        "undeclaredOutput",
        "detectCredentials",
        '<Run id="keys"> doesn\'t declare `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, which <AwsAuth id="aws"> needs to sign in. It declares no outputs. To declare them, add `outputs={["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]}` to <Run id="keys">. <AwsAuth id="aws"> can also sign in with `AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE`.',
      ],
    ])
  })

  it("counts an access key without its secret as no login", async () => {
    expect(await errorsFor("AWS_ACCESS_KEY_ID", "AWS_REGION")).toStrictEqual([
      [
        "undeclaredOutput",
        "detectCredentials",
        '<Run id="keys"> doesn\'t declare `AWS_SECRET_ACCESS_KEY`, which <AwsAuth id="aws"> needs to sign in. It declares: `AWS_ACCESS_KEY_ID`, `AWS_REGION`. To declare it, write `outputs={["AWS_ACCESS_KEY_ID", "AWS_REGION", "AWS_SECRET_ACCESS_KEY"]}` on <Run id="keys">.',
      ],
    ])
  })

  it.each([
    ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    ["AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE"],
  ])("takes %s with %s", async (first, second) => {
    expect(await errorsFor(first, second)).toStrictEqual([])
  })
})
