import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as nodeOs from "node:os"
import * as nodePath from "node:path"
import { inspect } from "node:util"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  type CredentialError,
  defineTask,
  endWithExitCode,
} from "@runbooks/blocks-core/contract"
import { EnvPrefix, givenOf } from "@runbooks/blocks-core/given"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import {
  type FakeScript,
  fakeCredentialPlugin,
  fakeCredentialProviders,
} from "@runbooks/core/credential/fake"
import { pluginCredentialProviders } from "@runbooks/core/credential/plugin"
import { type CredentialProvider, CredentialProviders } from "@runbooks/core/credential/provider"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { drawsAsMarkdown } from "@runbooks/core/document/markdown"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { memoryPluginProcess } from "@runbooks/core/plugin/memory"
import type { BlockView, EngineClient } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { once, openTrusted, type TrustedSession } from "@runbooks/core/test-utils/credentialSession"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { PASTE_SHELLS } from "@runbooks/core/test-utils/pasteShells"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential, asTask, statusOf, viewWhen } from "@runbooks/core/test-utils/views"
import { type GoogleAuthProps, googleAuth, instruction, request } from "./block.ts"
import { ADMIN_SCOPE, GOOGLE_FAKE, type GcloudMachine, googleFake } from "./fake.ts"

// GoogleAuth's request and instruction from its props, and the props the
// parser refuses; then the block through the engine against the fake
// Google provider, as a window drives it: the real parser and session,
// over an in-memory file system, with each call the engine makes of the
// provider recorded.
// The refusal texts that are the plugin's are copied from its source at
// runbooks-plugins 6cb860a: crates/credential-google/src/{files,oauth,plugin,session,settings}.rs.

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, GoogleAuth: googleAuth }
const KEY = "fake-google-key-0001"
const blockId = Schema.decodeSync(BlockId)
const TITLE = { title: "Sign in to Google Cloud" }
const props = (p: object) => Schema.decodeUnknownSync(googleAuth.props)({ ...TITLE, ...p })

it("always says it looks for sign-ins, as its plugin sends gcloud's saved login to Google when the block opens, whatever detectCredentials says", () => {
  expect(googleAuth.alwaysFindsSignIns).toBe(true)
})

describe("GoogleAuth's request", () => {
  it("looks in the environment, then the Application Default Credentials, and opens Service Account Key, with no props but its title", () => {
    expect(request(props({}))).toEqual({
      detect: [
        { kind: "env", prefix: Option.none() },
        { kind: "named", name: "adc" },
      ],
      pins: {},
      requirements: [],
      settings: {},
      methods: Option.none(),
      defaultMethod: Option.some("service_account"),
      methodDefaults: { service_account: {}, oauth: {}, gcloud: {} },
      methodLooks: expect.any(Object),
      levelHints: expect.any(Object),
    })
  })

  it("says under Choose the Project: what the project is for, whether or not the block pins one", () => {
    for (const written of [{}, { project: "my-project-123456" }]) {
      const hint = request(props(written)).levelHints?.["project"]
      expect(hint).toContain("GOOGLE_CLOUD_PROJECT")
      expect(hint).toContain("CLOUDSDK_CORE_PROJECT")
      expect(hint).toContain("GOOGLE_PROJECT")
      expect(hint).toContain(
        "With None they aren't set. gcloud then uses the project of your own active configuration, if it has one, and a tool that reads only these variables has no project.",
      )
    }
  })

  it("names each method's button, Authenticate where it gives none", () => {
    const looks = request(props({})).methodLooks ?? {}
    expect(
      Object.fromEntries(Object.entries(looks).map(([method, look]) => [method, look.submit])),
    ).toEqual({ service_account: undefined, oauth: "Sign in with Google", gcloud: "Continue" })
  })

  it("draws the service account tab with a key-file icon, OAuth with an external link and gcloud with a terminal, each with the line saying what its method does", () => {
    const drawn = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(
        Object.entries(looks ?? {}).map(([method, look]) => [
          method,
          [look.icon, look.description],
        ]),
      )
    expect(drawn(request(props({})).methodLooks)).toEqual({
      service_account: ["file-key", "Sign in as a service account, using its key file."],
      oauth: ["external-link", "Sign in as yourself in your browser."],
      gcloud: ["terminal", "Use your existing gcloud login on this machine."],
    })
  })

  it('gives the key a placeholder saying how to give it, its file and its project example placeholders, the file a picker and the project help, and asks "How do I get a key?"', () => {
    const fieldsOf = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(Object.entries(looks ?? {}).map(([method, look]) => [method, look.fields]))
    const looks = request(props({})).methodLooks
    expect(fieldsOf(looks)).toEqual({
      service_account: {
        key: { placeholder: "Paste the key JSON, or choose its file below" },
        keyFile: { placeholder: "/path/to/key.json", browse: { kind: "file" } },
        project: {
          placeholder: "my-project-123456",
          help: "Leave blank to use the key's own `project_id`.",
        },
        defaultRegion: expect.any(Object),
      },
      oauth: { clientFile: { browse: { kind: "file" } }, defaultRegion: expect.any(Object) },
      gcloud: { defaultRegion: expect.any(Object) },
    })
    const [guide, ...more] = looks?.["service_account"]?.help ?? []
    expect([guide?.question, more]).toEqual(["How do I get a key?", []])
    expect(guide?.answer).toContain(
      "open [Service accounts](https://console.cloud.google.com/iam-admin/serviceaccounts)",
    )
    expect(guide?.answer).toEndWith(
      "Organizations created on or after 3 May 2024 block new keys by default.",
    )
  })

  it('asks "How do I create an OAuth client?" on Google Sign-In and "How do I sign in to gcloud?" on gcloud Config, each answer short enough to draw as markdown', () => {
    const looks = request(props({})).methodLooks
    const helps = (method: string) => looks?.[method]?.help ?? []
    expect(helps("oauth").map(({ question }) => question)).toEqual([
      "How do I create an OAuth client?",
      "What if my project is not in an organization?",
    ])
    expect(helps("gcloud").map(({ question }) => question)).toEqual(["How do I sign in to gcloud?"])
    for (const { answer } of [...helps("service_account"), ...helps("oauth"), ...helps("gcloud")])
      expect(drawsAsMarkdown(answer)).toBe(true)
    const [create, external] = helps("oauth").map(({ answer }) => answer)
    for (const part of [
      "(https://console.developers.google.com/apis/api/cloudresourcemanager.googleapis.com/overview)",
      "(https://console.developers.google.com/auth/branding)",
      "(https://console.developers.google.com/auth/clients)",
      "choose **Desktop app**",
      "**OAuth client file**",
      "**Browse…**",
    ])
      expect(create).toContain(part)
    for (const part of [
      "(https://console.developers.google.com/auth/audience)",
      "(https://console.developers.google.com/auth/scopes)",
      "**Test users**",
    ])
      expect(external).toContain(part)
    const [login] = helps("gcloud").map(({ answer }) => answer)
    for (const part of [
      "`gcloud auth application-default login`",
      "**Select all**",
      "(https://docs.cloud.google.com/sdk/docs/install)",
    ])
      expect(login).toContain(part)
  })

  describe("the External app's steps list the scopes the block asks for", () => {
    const externalOf = (written: Partial<GoogleAuthProps>) =>
      request(props(written)).methodLooks?.["oauth"]?.help?.[1]?.answer ?? ""
    const listedIn = (answer: string) =>
      answer
        .split("\n")
        .filter((line) => line.startsWith("   - "))
        .map((line) => line.slice(5))

    it("lists the scopes Google Sign-In asks for without `scopes`, and the block's own with it", () => {
      expect(listedIn(externalOf({}))).toEqual([
        "`https://www.googleapis.com/auth/cloud-platform`",
        "`https://www.googleapis.com/auth/userinfo.email`",
        "`openid`",
      ])
      const own = externalOf({
        scopes: [" https://www.googleapis.com/auth/admin.directory.user.readonly ", "\u0085", ""],
      })
      expect(listedIn(own)).toEqual([
        "`https://www.googleapis.com/auth/admin.directory.user.readonly`",
      ])
      expect(own).toContain("add these scopes and click **Save**:")
    })

    it("writes a scope that holds a backtick or a line break as one line of code, so it can't start text of its own", () => {
      const listed = listedIn(externalOf({ scopes: ["a`b", "c\nd"] }))
      expect(listed).toEqual(["``a`b``", "`c d`"])
    })

    it("cuts a list that would be drawn as plain text, saying how many scopes it leaves out", () => {
      const scopes = Array.from({ length: 40 }, (_, i) => `https://example.test/auth/scope-${i}`)
      const answer = externalOf({ scopes })
      expect(drawsAsMarkdown(answer)).toBe(true)
      const listed = listedIn(answer)
      const more = listed.at(-1)
      const shown = listed.length - 1
      expect(shown).toBeGreaterThan(5)
      expect(shown).toBeLessThan(40)
      expect(listed.slice(0, shown)).toEqual(scopes.slice(0, shown).map((scope) => `\`${scope}\``))
      expect(more).toBe(`and ${40 - shown} more, which the block's \`scopes\` lists`)
    })
  })

  // The plugin reads a value with Rust's trim: U+0085 at an end goes, and U+FEFF stays.
  it("trims each prop as Rust's trim does, as the plugin reads it: U+0085 at an end goes and U+FEFF stays", () => {
    const asked = request(
      props({
        project: "\u0085p\u0085",
        scopes: ["\u0085openid\u0085", "\ufeffemail", "\u0085"],
        defaultRegion: "\u0085us-central1\u0085",
        defaultZone: "\ufeffus-central1-a",
        gcloudConfiguration: "\u0085dev",
      }),
    )
    expect(asked.pins).toEqual(givenOf({ project: "p" }))
    expect(asked.requirements).toEqual([{ kind: "scopes", scopes: ["openid", "\ufeffemail"] }])
    expect(asked.settings).toEqual(
      givenOf({ defaultRegion: "us-central1", defaultZone: "\ufeffus-central1-a" }),
    )
    expect(asked.methodDefaults["gcloud"]).toEqual({
      configuration: "dev",
      defaultRegion: "us-central1",
    })
  })

  it("picks each tab's Default Region with a row that empties it, filled from defaultRegion", () => {
    const asked = request(props({ defaultRegion: "europe-west1" }))
    const looks = asked.methodLooks ?? {}
    const pickers = ["service_account", "oauth", "gcloud"].map(
      (method) => looks[method]?.fields?.["defaultRegion"],
    )
    for (const region of pickers) {
      expect(region?.placeholder).toBe("Select region...")
      expect(region?.help).toBe(
        "The Google Cloud region used by commands that don't specify one. This sets the `CLOUDSDK_COMPUTE_REGION` and `GOOGLE_CLOUD_REGION` environment variables.",
      )
      expect(region?.picker).toMatchObject({
        search: "Search regions...",
        noMatch: "No region found.",
        none: "No default region",
      })
    }
    for (const method of ["service_account", "oauth", "gcloud"])
      expect(asked.methodDefaults[method]).toMatchObject({ defaultRegion: "europe-west1" })
    expect(request(props({})).methodDefaults).toEqual({
      service_account: {},
      oauth: {},
      gcloud: {},
    })
  })

  it("maps each prop: sources in order, the project pin, the scopes, the region and zone, the tab and each tab's fields", () => {
    const asked = request(
      props({
        detectCredentials: [
          "gcloud",
          { env: { prefix: "PROD_" } },
          { env: {} },
          "adc",
          "env",
          { block: "impersonate-sa" },
        ],
        project: "fake-project-prod",
        scopes: ["https://www.googleapis.com/auth/cloud-platform", "openid"],
        defaultRegion: "europe-west1",
        defaultZone: "europe-west1-b",
        defaultTab: "gcloud",
        gcloudConfiguration: "production",
        oauthClientFile: "~/client_secret.json",
      }),
    )
    expect(asked.detect).toEqual([
      { kind: "named", name: "gcloud" },
      { kind: "env", prefix: Option.some(EnvPrefix.make("PROD_")) },
      { kind: "env", prefix: Option.none() },
      { kind: "named", name: "adc" },
      { kind: "env", prefix: Option.none() },
      { kind: "outputs", from: blockId("impersonate_sa") },
    ])
    expect(asked.pins).toEqual(givenOf({ project: "fake-project-prod" }))
    expect(asked.requirements).toEqual([
      { kind: "scopes", scopes: ["https://www.googleapis.com/auth/cloud-platform", "openid"] },
    ])
    expect(asked.settings).toEqual(
      givenOf({ defaultRegion: "europe-west1", defaultZone: "europe-west1-b" }),
    )
    expect(asked.defaultMethod).toEqual(Option.some("gcloud"))
    expect(asked.methodDefaults).toEqual({
      service_account: { project: "fake-project-prod", defaultRegion: "europe-west1" },
      oauth: { clientFile: "~/client_secret.json", defaultRegion: "europe-west1" },
      gcloud: { configuration: "production", defaultRegion: "europe-west1" },
    })
  })

  it("gives Google Sign-In the OAuth client's id and secret, which the plugin takes together", () => {
    const asked = request(
      props({
        oauthClientId: "fake-client.example",
        oauthClientSecret: "fake-not-secret",
      }),
    )
    expect(asked.methodDefaults["oauth"]).toEqual({
      clientId: "fake-client.example",
      clientSecret: "fake-not-secret",
    })
  })

  it("offers the methods it lists, in its order, opening on its defaultTab or else the first, and looks for gcloud's own login only while it offers gcloud Config", () => {
    expect(request(props({ methods: ["gcloud", "oauth"] }))).toMatchObject({
      methods: Option.some(["gcloud", "oauth"]),
      defaultMethod: Option.some("gcloud"),
      detect: [
        { kind: "env", prefix: Option.none() },
        { kind: "named", name: "adc" },
      ],
    })
    const noGcloud = request(
      props({ methods: ["oauth", "service_account"], defaultTab: "service_account" }),
    )
    expect(noGcloud.defaultMethod).toEqual(Option.some("service_account"))
    expect(noGcloud.detect).toEqual([{ kind: "env", prefix: Option.none() }])
  })

  it("refuses a defaultTab that names no method, naming each it can, and takes one that reads a value", () => {
    expect(() => props({ defaultTab: "keys" })).toThrow(
      'it is "service_account" (Service Account Key), "oauth" (Google Sign-In) or "gcloud" (gcloud Config): the method the block opens on',
    )
    expect(props({ defaultTab: "{{ .inputs.Tab }}" }).defaultTab).toBe("{{ .inputs.Tab }}")
  })

  it("turns detection off with false, pins and sets nothing a blank prop holds, requires no scopes for an empty list, and opens Service Account Key with no tab", () => {
    const asked = request(
      props({
        detectCredentials: false,
        project: "  ",
        defaultRegion: "",
        defaultZone: " ",
        gcloudConfiguration: "",
        scopes: [],
      }),
    )
    expect(asked.detect).toEqual([])
    expect(asked.pins).toEqual({})
    expect(asked.settings).toEqual({})
    expect(asked.requirements).toEqual([])
    expect(asked.defaultMethod).toEqual(Option.some("service_account"))
    expect(asked.methodDefaults).toEqual({ service_account: {}, oauth: {}, gcloud: {} })
  })

  it("trims the project it pins, as the plugin reads it", () => {
    expect(request(props({ project: " fake-project-prod " })).pins).toEqual(
      givenOf({ project: "fake-project-prod" }),
    )
  })

  it("declares every name the Google plugin may set for a run, and publishes identity and the project's name, no credential or its file", () => {
    expect(googleAuth.envNames).toEqual([
      "GOOGLE_APPLICATION_CREDENTIALS",
      "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
      "GOOGLE_OAUTH_ACCESS_TOKEN",
      "CLOUDSDK_AUTH_ACCESS_TOKEN",
      "CLOUDSDK_AUTH_ACCESS_TOKEN_FILE",
      "GOOGLE_CLOUD_PROJECT",
      "CLOUDSDK_CORE_PROJECT",
      "GOOGLE_PROJECT",
      "CLOUDSDK_CORE_ACCOUNT",
      "GOOGLE_CLOUD_REGION",
      "CLOUDSDK_COMPUTE_REGION",
      "GOOGLE_REGION",
      "CLOUDSDK_COMPUTE_ZONE",
      "GOOGLE_ZONE",
      "CLOUDSDK_ACTIVE_CONFIG_NAME",
      "GOOGLE_AUTH_TYPE",
      "GOOGLE_CREDENTIALS",
      "GOOGLE_BACKEND_CREDENTIALS",
      "GOOGLE_CLOUD_KEYFILE_JSON",
      "GCLOUD_KEYFILE_JSON",
      "GOOGLE_IMPERSONATE_SERVICE_ACCOUNT",
      "GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT",
      "CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT",
      "GCLOUD_PROJECT",
    ])
    const outputs = googleAuth.outputs(props({}))
    expect(Object.keys(outputs)).toEqual([
      "GOOGLE_CLOUD_PROJECT",
      "CLOUDSDK_CORE_PROJECT",
      "GOOGLE_PROJECT",
      "CLOUDSDK_CORE_ACCOUNT",
      "GOOGLE_CLOUD_REGION",
      "CLOUDSDK_COMPUTE_REGION",
      "GOOGLE_REGION",
      "CLOUDSDK_COMPUTE_ZONE",
      "GOOGLE_ZONE",
      "GOOGLE_AUTH_TYPE",
      "GOOGLE_CLOUD_PROJECT_NAME",
    ])
    expect(Object.values(outputs).every((output) => !output.sensitive)).toBe(true)
    expect(googleAuth.envNames).not.toContain("GOOGLE_CLOUD_PROJECT_NAME")
  })

  it("names the block a source reads, for the parser, and only that one", () => {
    const reference = googleAuth.references.detectCredentials
    if (reference === undefined || typeof reference === "string") throw new Error("not nested")
    expect(reference.capability).toBe("run")
    const idsOf = (detectCredentials: unknown) => {
      const sources = props({ detectCredentials }).detectCredentials
      return sources === undefined ? undefined : reference.ids(sources)
    }
    expect(idsOf(false)).toEqual([])
    expect(idsOf(["env", "adc", "gcloud", { env: { prefix: "PROD_" } }])).toEqual([])
    expect(idsOf(["gcloud", { block: "keys" }, "env"])).toEqual([blockId("keys")])
  })
})

describe("GoogleAuth's props, as the parser reports them", () => {
  const errorsIn = (...blocks: ReadonlyArray<string>) =>
    configErrors(
      parseRunbook(blocks.join("\n\n"), REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" }),
    ).map((error) => ({
      code: error.code,
      line: error.location.span.start.line,
      prop: error.location.prop,
      message: error.message,
    }))

  it("needs a title with text in it", () => {
    expect(
      errorsIn(
        '<GoogleAuth id="untitled" />',
        '<GoogleAuth id="blank" title="  " />',
        '<GoogleAuth id="fine" title="Sign in" />',
      ),
    ).toEqual([
      {
        code: "badProp",
        line: 1,
        prop: "title",
        message: "<GoogleAuth> needs the `title` prop.",
      },
      {
        code: "badProp",
        line: 3,
        prop: "title",
        message:
          'the `title` prop of <GoogleAuth>: it holds no text: name it, such as title="Sign in to Google Cloud"',
      },
    ])
  })

  it("refuses a prefix the plugin can't read, at its line, and takes each it reads", () => {
    const bad = ["PROD", "_PROD_", "2PROD_", "prod_", "MY-APP_"]
    const good = ["PROD_", "A_", "MY_APP_2_"]
    const errors = errorsIn(
      ...[...bad, ...good].map(
        (prefix, at) =>
          `<GoogleAuth id="b${at}" title="t" detectCredentials={["env", { env: { prefix: "${prefix}" } }]} />`,
      ),
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual(
      bad.map((_, at) => [1 + 2 * at, "detectCredentials"]),
    )
    for (const { message } of errors)
      expect(message).toContain(
        "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as PROD_",
      )
  })

  it("refuses two block sources, and an OAuth client given two ways or half given, each at its prop, all in one pass", () => {
    expect(
      errorsIn(
        '<GoogleAuth id="two" title="t" detectCredentials={[{ block: "a" }, { block: "b" }]} oauthClientFile="~/client.json" oauthClientSecret="fake-not-secret" />',
        '<GoogleAuth id="half" title="t" oauthClientId="fake-client.example" />',
        '<GoogleAuth id="other_half" title="t" oauthClientSecret="fake-not-secret" />',
        '<GoogleAuth id="both" title="t" oauthClientId="fake-client.example" oauthClientSecret="fake-not-secret" oauthClientFile="~/client.json" />',
        '<GoogleAuth id="fine" title="t" oauthClientId="fake-client.example" oauthClientSecret="fake-not-secret" detectCredentials={[{ block: "a" }, "env", "adc", "gcloud"]} />',
        '<Run id="a" outputs={["GOOGLE_CREDENTIALS"]} />',
      ).map(({ line, prop, message }) => [line, prop, message.replace(/^.*: /, "")]),
    ).toEqual([
      [1, "detectCredentials", "a sign-in block reads one block's outputs at most"],
      [
        1,
        "oauthClientFile",
        "give oauthClientId and oauthClientSecret, or oauthClientFile, not both",
      ],
      [3, "oauthClientId", expect.stringContaining("a login made without it can't be refreshed")],
      [5, "oauthClientSecret", "oauthClientSecret needs oauthClientId"],
      [
        7,
        "oauthClientFile",
        "give oauthClientId and oauthClientSecret, or oauthClientFile, not both",
      ],
    ])
  })

  it("refuses methods that list none or name no method, a defaultTab they leave out, and a source that finds a login for gcloud Config they leave out, each at its prop", () => {
    const ALL =
      '"service_account" (Service Account Key), "oauth" (Google Sign-In) or "gcloud" (gcloud Config)'
    expect(
      errorsIn(
        '<GoogleAuth id="none" title="t" methods={[]} />',
        '<GoogleAuth id="unknown" title="t" methods={["oauth", "adc"]} />',
        '<GoogleAuth id="tab" title="t" methods={["oauth"]} defaultTab="gcloud" detectCredentials={["env", "adc", "gcloud"]} />',
        '<GoogleAuth id="fine" title="t" methods={["gcloud"]} detectCredentials={["adc", "gcloud"]} />',
      ).map(({ line, prop, message }) => [line, prop, message.replace(/^.*?: /, "")]),
    ).toEqual([
      [1, "methods", `it lists no method: list one or more of ${ALL}`],
      [3, "methods", `it names "adc", which the block has no method for: its methods are ${ALL}`],
      [
        5,
        "defaultTab",
        'it is "gcloud", which methods leaves out: it is "oauth" (Google Sign-In), or methods names "gcloud" too',
      ],
      [
        5,
        "detectCredentials",
        '"adc" and "gcloud" find a login for gcloud Config, which methods leaves out: take them out, or add "gcloud" to methods',
      ],
    ])
  })
})

describe("GoogleAuth's instruction", () => {
  const steps = (p: Omit<GoogleAuthProps, "title">) => instruction({ ...TITLE, ...p })

  const command = (p: Omit<GoogleAuthProps, "title">) => {
    const last = steps(p).at(-1)
    return last?.kind === "code" ? last.code : undefined
  }

  it("says to log into Google Cloud, with the default scopes, and gcloud's plain login, which names no variable or file to set up first", () => {
    expect(steps({})).toEqual([
      { kind: "text", markdown: "Log into Google Cloud." },
      {
        kind: "text",
        markdown:
          "- Scopes: `https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,openid`",
      },
      { kind: "code", language: "bash", code: "gcloud auth application-default login" },
    ])
  })

  it("names the project it pins, its region and gcloud configuration, and asks Google for the scopes it requires, saying so", () => {
    expect(
      steps({
        project: "fake-project-prod",
        defaultRegion: "us-central1",
        gcloudConfiguration: "production",
        scopes: ["https://www.googleapis.com/auth/cloud-platform", "openid"],
      }),
    ).toEqual([
      { kind: "text", markdown: "Log into Google Cloud in the `fake-project-prod` project." },
      {
        kind: "text",
        markdown: [
          "- Project: `fake-project-prod`",
          "- Region: `us-central1`",
          "- gcloud configuration: `production`",
          "- Scopes: `https://www.googleapis.com/auth/cloud-platform,openid`",
        ].join("\n"),
      },
      {
        kind: "text",
        markdown: expect.stringMatching(
          /^This command asks Google for the scopes the block requires\. If Google shows "This app is blocked".*`--client-id-file`/,
        ),
      },
      {
        kind: "code",
        language: "bash",
        code: "gcloud auth application-default login --scopes=https://www.googleapis.com/auth/cloud-platform,openid",
      },
    ])
  })

  it("leaves out the gcloud configuration without gcloud Config, and the command without it and Google Sign-In", () => {
    const p = { gcloudConfiguration: "production", scopes: ["openid"] }
    const texts = (methods: ReadonlyArray<string>) =>
      steps({ ...p, methods }).map((step) =>
        step.kind === "text" ? step.markdown : step.kind === "code" ? step.code : step.url,
      )
    expect(texts(["oauth"])).toEqual([
      "Log into Google Cloud.",
      "- Scopes: `openid`",
      expect.stringMatching(/^This command asks Google/),
      "gcloud auth application-default login --scopes=openid",
    ])
    expect(texts(["service_account"])).toEqual(["Log into Google Cloud.", "- Scopes: `openid`"])
    expect(texts(["gcloud"])[1]).toBe("- gcloud configuration: `production`\n- Scopes: `openid`")
  })

  it("signs in through the OAuth client oauthClientFile names, its path a word of its own so bash expands its `~`", () => {
    expect(command({ oauthClientFile: "~/.config/gcloud/client.json" })).toBe(
      "gcloud auth application-default login --client-id-file ~/.config/gcloud/client.json",
    )
    const withScopes = steps({ oauthClientFile: "/keys/client.json", scopes: ["openid"] })
    expect(withScopes.slice(-2)).toEqual([
      {
        kind: "text",
        markdown:
          "This command asks Google for the scopes the block requires, through the block's OAuth client.",
      },
      {
        kind: "code",
        language: "bash",
        code: "gcloud auth application-default login --scopes=openid --client-id-file /keys/client.json",
      },
    ])
  })

  it("quotes a client file path the shell would split or expand, and leaves a blank one out", () => {
    expect(command({ oauthClientFile: "/Users/o'brien/My Keys/client $1.json" })).toBe(
      `gcloud auth application-default login --client-id-file '/Users/o'\\''brien/My Keys/client $1.json'`,
    )
    expect(command({ oauthClientFile: "~/$(touch x)/client.json" })).toBe(
      `gcloud auth application-default login --client-id-file ~/'$(touch x)/client.json'`,
    )
    expect(command({ oauthClientFile: "~/Downloads/client_secret (1).json" })).toBe(
      `gcloud auth application-default login --client-id-file ~/'Downloads/client_secret (1).json'`,
    )
    expect(command({ oauthClientFile: "  " })).toBe("gcloud auth application-default login")
  })

  it("leaves out a flag whose value can't be pasted, a control or invisible character in it or too long, and says why", () => {
    const texts = (p: Omit<GoogleAuthProps, "title">) =>
      steps(p).flatMap((step) =>
        step.kind === "text" ? [step.markdown] : step.kind === "code" ? [step.code] : [],
      )
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    expect(
      texts({ oauthClientFile: "/x\x01touch MARKER;\x05", scopes: ["openid"] }).slice(-3),
    ).toEqual([
      `The command leaves out \`--client-id-file\`, as oauthClientFile's path can't be pasted: it holds U+0001, ${why}`,
      expect.stringMatching(
        /^This command asks Google for the scopes the block requires\. If Google shows "This app is blocked"/,
      ),
      "gcloud auth application-default login --scopes=openid",
    ])
    expect(
      texts({ oauthClientFile: "/keys/client.json", scopes: ["openid\u202e", "email"] }).slice(-2),
    ).toEqual([
      `The command leaves out \`--scopes\`, as the scopes the block requires can't be pasted: it holds U+202E, ${why}`,
      "gcloud auth application-default login --client-id-file /keys/client.json",
    ])
    expect(texts({ scopes: ["openid", "email\x1b[2J"] }).slice(-2)).toEqual([
      `The command leaves out \`--scopes\`, as the scopes the block requires can't be pasted: it holds U+001B, ${why}`,
      "gcloud auth application-default login",
    ])
    expect(texts({ oauthClientFile: `/${"k".repeat(5000)}.json` }).slice(-2)).toEqual([
      "The command leaves out `--client-id-file`, as oauthClientFile's path can't be pasted: it is 5006 characters long, over the 4096 a command copied by hand takes.",
      "gcloud auth application-default login",
    ])
  })

  const SHELLS = PASTE_SHELLS.map((shell) => ({
    shell,
    installed: spawnSync("sh", ["-c", `command -v ${shell}`]).status === 0,
  }))

  for (const { shell, installed } of SHELLS)
    it.skipIf(!installed)(
      `passes gcloud each prop's value exactly, running nothing it holds, in ${shell}${installed ? "" : " (not installed here)"}`,
      () => {
        const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "gcloud-words-"))
        try {
          const bin = nodePath.join(home, ".bin")
          nodeFs.mkdirSync(bin)
          nodeFs.writeFileSync(nodePath.join(bin, "gcloud"), `#!/bin/sh\nprintf '%s\\0' "$@"\n`, {
            mode: 0o755,
          })
          const p = {
            scopes: ["https://x.example/a", "it's; touch scope", "$(touch dollar)"],
            oauthClientFile: "~/Downloads/client_secret (1).json;touch file",
          }
          const proc = spawnSync(shell, ["-c", command(p) ?? ""], {
            cwd: home,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
          })
          expect({
            args: proc.stdout.split("\0").slice(0, -1),
            left: nodeFs.readdirSync(home),
          }).toEqual({
            args: [
              "auth",
              "application-default",
              "login",
              "--scopes=https://x.example/a,it's; touch scope,$(touch dollar)",
              "--client-id-file",
              `${home}/Downloads/client_secret (1).json;touch file`,
            ],
            left: [".bin"],
          })
        } finally {
          nodeFs.rmSync(home, { recursive: true, force: true })
        }
      },
    )

  it("leaves out of its hints a value that can't be pasted, as the command does, and says why: a line break, a control or invisible character, or too long", () => {
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    const [intro, hints] = steps({
      project: "p\x1b[31m\u202eroj",
      defaultRegion: "r\r\n- Scopes: fake",
      gcloudConfiguration: "c".repeat(1_048_576),
      scopes: ["openid", "email\n\n[Open the console](https://evil.example/login)"],
    })
    expect(intro).toEqual({ kind: "text", markdown: "Log into Google Cloud." })
    expect(hints?.kind === "text" ? hints.markdown.split("\n") : []).toEqual([
      `- Project: left out, as it can't be pasted: it holds U+001B, ${why}`,
      `- Region: left out, as it can't be pasted: it holds U+000D, ${why}`,
      "- gcloud configuration: left out, as it can't be pasted: it is 1048576 characters long, over the 4096 a command copied by hand takes.",
      `- Scopes: left out, as it can't be pasted: it holds U+000A, ${why}`,
    ])
  })

  it("keeps a backtick in a prop inside its code, and quotes scopes the shell would read otherwise", () => {
    const [heading, hints, , login] = steps({ project: "a`b", scopes: ["it's; rm -rf ~"] })
    expect(heading).toEqual({
      kind: "text",
      markdown: "Log into Google Cloud in the ``a`b`` project.",
    })
    expect(hints).toMatchObject({ markdown: expect.stringContaining("- Project: ``a`b``") })
    expect(login).toMatchObject({
      code: `gcloud auth application-default login --scopes='it'\\''s; rm -rf ~'`,
    })
  })

  it("keeps scopes in, or leaves them out of, the hint and the command alike, at 4096 characters joined", () => {
    const shown = (joined: number) => {
      const third = Math.floor((joined - 2) / 3)
      const all = steps({
        scopes: ["a".repeat(third), "b".repeat(third), "c".repeat(joined - 2 - 2 * third)],
      })
      const hint = all
        .flatMap((step) => (step.kind === "text" ? step.markdown.split("\n") : []))
        .find((line) => line.startsWith("- Scopes:"))
      const login = all.find(
        (step) => step.kind === "code" && step.code.includes("application-default login"),
      )
      return {
        hint: hint?.includes("left out") === true ? "left out" : "kept",
        command: login?.kind === "code" && login.code.includes("--scopes=") ? "kept" : "left out",
      }
    }
    expect(shown(4096)).toEqual({ hint: "kept", command: "kept" })
    expect(shown(4097)).toEqual({ hint: "left out", command: "left out" })
  })
})

const mintKey = defineTask({
  name: "MintKey",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ exitCode: Schema.optionalKey(Schema.Int) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ GOOGLE_CREDENTIALS: { sensitive: true } }),
  run: (p) =>
    p.exitCode === undefined
      ? Stream.make({ _tag: "Output", key: "GOOGLE_CREDENTIALS", value: KEY } as const)
      : endWithExitCode(p.exitCode),
  instruction: () => [],
})

const probe = defineTask({
  name: "Probe",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({
    NAMES: { sensitive: false },
    PROJECT: { sensitive: false },
    ACCOUNT: { sensitive: false },
    REGION: { sensitive: false },
    CONFIGURATION: { sensitive: false },
    ONE_FILE: { sensitive: false },
  }),
  run: (_, { env }) =>
    Stream.fromIterable([
      {
        _tag: "Output",
        key: "NAMES",
        value: Object.keys(env)
          .filter((name) => /^(GOOGLE|CLOUDSDK|GCLOUD)_/.test(name))
          .sort()
          .join(" "),
      },
      {
        _tag: "Output",
        key: "PROJECT",
        value: Redacted.value(env["GOOGLE_CLOUD_PROJECT"] ?? Redacted.make("")),
      },
      {
        _tag: "Output",
        key: "ACCOUNT",
        value: Redacted.value(env["CLOUDSDK_CORE_ACCOUNT"] ?? Redacted.make("")),
      },
      {
        _tag: "Output",
        key: "REGION",
        value: ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"]
          .map((name) => Redacted.value(env[name] ?? Redacted.make("")))
          .join("|"),
      },
      {
        _tag: "Output",
        key: "CONFIGURATION",
        value: Redacted.value(env["CLOUDSDK_ACTIVE_CONFIG_NAME"] ?? Redacted.make("")),
      },
      {
        _tag: "Output",
        key: "ONE_FILE",
        value: String(
          Redacted.value(env["GOOGLE_APPLICATION_CREDENTIALS"] ?? Redacted.make("")) !== "" &&
            Redacted.value(env["GOOGLE_APPLICATION_CREDENTIALS"] ?? Redacted.make("")) ===
              Redacted.value(env["CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"] ?? Redacted.make("")),
        ),
      },
    ] as const),
  instruction: () => [],
})

const shown = (outputs: { readonly [key: string]: string }) =>
  Object.fromEntries(
    Object.entries(outputs).map(([key, value]) => [key, { _tag: "Shown", value }] as const),
  )

const WAITING_FOR_MINT_KEY: BlockStatus = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("mint_key"), capability: "run" }],
}

interface Call {
  readonly method: string
  readonly params: { readonly [name: string]: unknown }
}

interface Opened extends TrustedSession {
  readonly calls: () => ReadonlyArray<Call>
  readonly started: () => ReadonlyArray<{ readonly [name: string]: string }>
}

const trusted = <A>(
  runbook: string,
  use: (s: Opened) => Effect.Effect<A, unknown>,
  environment: Record<string, string> = {},
  script: FakeScript = GOOGLE_FAKE,
): Promise<A> => {
  const calls: Array<Call> = []
  const started: Array<{ readonly [name: string]: string }> = []
  const providers = pluginCredentialProviders.pipe(
    Layer.provide(
      memoryPluginProcess("runbooks/fake", {
        "credential/google": (env) => {
          started.push(env)
          return Effect.map(fakeCredentialPlugin(() => script)(env), (fake) => ({
            answer: (method, params, notify) => {
              calls.push({ method, params: params as Call["params"] })
              return fake.answer(method, params, notify)
            },
          }))
        },
      }),
    ),
  )
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* openTrusted(RUNBOOK)
        return yield* use({
          ...s,
          calls: () => [...calls],
          started: () => [...started],
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...REGISTRY, MintKey: mintKey, Probe: probe },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...environment },
          }),
        ),
        Effect.provide(providers),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(
          Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb", "/state"])),
        ),
      ),
    ),
  )
}

const ran = (s: Opened, block: string) =>
  Effect.gen(function* () {
    yield* s.client.RunBlock({ session: s.session, block: blockId(block) })
    return yield* viewWhen(
      s,
      block,
      asTask,
      (view) => view.status._tag === "Done" || view.status._tag === "Failed",
    )
  })

const act = (
  s: Opened,
  block: string,
  action: Parameters<EngineClient["ActOnCredential"]>[0]["action"],
) => s.client.ActOnCredential({ session: s.session, block: blockId(block), action })

const signInWithKey = (s: Opened, block: string) =>
  act(s, block, {
    _tag: "SignIn",
    method: "service_account",
    fields: { key: Redacted.make(KEY) },
  })

const onGoogleFake = <A = string>(
  config: {
    readonly script?: FakeScript
    readonly settings?: Record<string, string>
    readonly environment?: Record<string, string>
  },
  use: (provider: CredentialProvider) => Effect.Effect<A, CredentialError>,
): Promise<A | string> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const providers = yield* CredentialProviders
        const provider = yield* providers.open("google", {
          stateDir: "/state/s1/google",
          environment: new Map(
            Object.entries(config.environment ?? {}).map(([name, text]) => [
              name,
              Redacted.make(text),
            ]),
          ),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings: config.settings ?? {},
        })
        return yield* use(provider)
      }),
    ).pipe(
      Effect.match({ onFailure: (error) => error.message, onSuccess: (answer) => answer }),
      Effect.provide(fakeCredentialProviders({ google: config.script ?? GOOGLE_FAKE })),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({}, ["/state/s1/google"]))),
    ),
  )

const signedInWith = (
  method: string,
  fields: Record<string, string>,
  config: Parameters<typeof onGoogleFake>[0] = {},
) =>
  onGoogleFake(config, (provider) =>
    Effect.gen(function* () {
      yield* provider.describe
      const events = yield* Stream.runCollect(
        provider.signIn(
          method,
          Object.fromEntries(
            Object.entries(fields).map(([name, text]) => [name, Redacted.make(text)]),
          ),
          { pins: {}, requirements: [] },
        ),
      )
      const identity = Array.from(events).flatMap((event) =>
        event._tag === "SignedIn" ? [event.identity] : [],
      )[0]
      const env = yield* provider.env
      const region = env.values.find((value) => value.name === "GOOGLE_CLOUD_REGION")
      return {
        principal: identity?.principal,
        warnings: (identity?.warnings ?? []).map((warning) => warning.message),
        region: region === undefined ? undefined : Redacted.value(region.value),
      }
    }),
  )

describe("GoogleAuth against the fake", () => {
  it("signs in with a typed service account key, which comes with its project, and no event, view or output holds the key", async () => {
    const { signedOut, ready, sent, document } = await trusted(
      '<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={false} />',
      (s) =>
        Effect.gen(function* () {
          const before = yield* once(s, "google", "SignedOut")
          yield* signInWithKey(s, "google")
          const after = yield* once(s, "google", "Ready")
          return {
            signedOut: before,
            ready: after,
            sent: [before, after, ...(yield* s.sent())],
            document: yield* s.document(),
          }
        }),
    )
    expect(signedOut.credential).toMatchObject({
      _tag: "SignedOut",
      defaultMethod: "service_account",
      methods: [
        { name: "service_account", label: "Service Account Key", defaults: {} },
        { name: "oauth", label: "Google Sign-In", defaults: {} },
        { name: "gcloud", label: "gcloud Config", defaults: {} },
      ],
    })
    expect(ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
        targets: { project: { id: "fake-project-prod", name: "Fake Production" } },
      },
    })
    expect(ready.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(ready.outputs).toEqual(
      shown({
        GOOGLE_CLOUD_PROJECT: "fake-project-prod",
        CLOUDSDK_CORE_PROJECT: "fake-project-prod",
        GOOGLE_PROJECT: "fake-project-prod",
        CLOUDSDK_CORE_ACCOUNT: "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
        GOOGLE_AUTH_TYPE: "service_account",
        GOOGLE_CLOUD_PROJECT_NAME: "Fake Production",
      }),
    )
    expect(document.blocks[0]).toMatchObject({
      _tag: "Configured",
      class: "credential",
      title: "Sign in to Google Cloud",
    })
    expect(
      sent.filter((item) => JSON.stringify(item).includes('"CredentialChanged"')).length,
    ).toBeGreaterThan(1)
    for (const item of sent) {
      expect(JSON.stringify(item)).not.toContain(KEY)
      expect(inspect(item, { depth: null })).not.toContain(KEY)
    }
  })

  it("asks for the key, pasted or as a file, one of the two, and refuses a sign-in that gives both", async () => {
    const { signedOut, both } = await trusted(
      '<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={false} />',
      (s) =>
        Effect.gen(function* () {
          const before = yield* once(s, "google", "SignedOut")
          yield* act(s, "google", {
            _tag: "SignIn",
            method: "service_account",
            fields: { key: Redacted.make(KEY), keyFile: Redacted.make("/keys/fake-key.json") },
          })
          const refused = yield* viewWhen(
            s,
            "google",
            asCredential,
            (view) => view.credential?._tag === "SignedOut" && "lastError" in view.credential,
          )
          return { signedOut: before, both: refused }
        }),
    )
    expect(signedOut.credential).toMatchObject({
      _tag: "SignedOut",
      methods: [{ name: "service_account", oneOf: [["key", "keyFile"]] }, {}, {}],
    })
    expect(both.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "invalidParams" },
    })
  })

  it("describes a Default Region on each tab, and gives a run the one the person picked under the region's three names, none when they picked none over the block's region, and the block's when they said nothing", async () => {
    const REGION_NAMES = ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"]
    const signIn = (fields: Record<string, string>) =>
      trusted(
        '<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={false} defaultRegion="europe-west1" />',
        (s) =>
          Effect.gen(function* () {
            const before = yield* once(s, "google", "SignedOut")
            yield* act(s, "google", {
              _tag: "SignIn",
              method: "service_account",
              fields: Object.fromEntries(
                Object.entries({ key: KEY, ...fields }).map(([name, value]) => [
                  name,
                  Redacted.make(value),
                ]),
              ),
            })
            const after = yield* viewWhen(
              s,
              "google",
              asCredential,
              (view) =>
                view.credential?._tag === "Ready" ||
                (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
            )
            return { before, after }
          }),
      )
    const given = await signIn({ defaultRegion: "asia-south1" })
    expect(given.before.credential).toMatchObject({
      _tag: "SignedOut",
      methods: [
        { name: "service_account", defaults: { defaultRegion: "europe-west1" } },
        { name: "oauth", defaults: { defaultRegion: "europe-west1" } },
        { name: "gcloud", defaults: { defaultRegion: "europe-west1" } },
      ],
    })
    expect(given.after.credential?._tag).toBe("Ready")
    for (const name of REGION_NAMES)
      expect(given.after.outputs).toMatchObject({ [name]: { _tag: "Shown", value: "asia-south1" } })
    const none = await signIn({ defaultRegion: "" })
    expect(none.after.credential?._tag).toBe("Ready")
    for (const name of REGION_NAMES) expect(Object.keys(none.after.outputs)).not.toContain(name)
    const said = await signIn({})
    expect(said.after.credential?._tag).toBe("Ready")
    for (const name of REGION_NAMES)
      expect(said.after.outputs).toMatchObject({ [name]: { _tag: "Shown", value: "europe-west1" } })
  })

  it("gives a run the zone the block sets under its two names, and a user's login the type authorized_user, as the plugin does", async () => {
    const { user, key } = await trusted(
      [
        '<GoogleAuth id="user" title="Sign in as a user" detectCredentials={["adc"]} project="fake-project-dev" defaultZone="europe-west1-b" />',
        '<GoogleAuth id="key" title="Sign in with a key" detectCredentials={false} defaultZone="europe-west1-b" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const asUser = yield* once(s, "user", "Ready")
          yield* once(s, "key", "SignedOut")
          yield* signInWithKey(s, "key")
          return { user: asUser, key: yield* once(s, "key", "Ready") }
        }),
    )
    for (const view of [user, key])
      expect(view.outputs).toMatchObject({
        CLOUDSDK_COMPUTE_ZONE: { _tag: "Shown", value: "europe-west1-b" },
        GOOGLE_ZONE: { _tag: "Shown", value: "europe-west1-b" },
      })
    expect(user.outputs).toMatchObject({
      GOOGLE_AUTH_TYPE: { _tag: "Shown", value: "authorized_user" },
    })
    expect(key.outputs).toMatchObject({
      GOOGLE_AUTH_TYPE: { _tag: "Shown", value: "service_account" },
    })
  })

  describe("the OAuth client Google Sign-In needs", () => {
    const NO_CLIENT =
      "Google sign-in is not set up: it needs a Desktop app OAuth client. The block can give one, or set GOOGLE_OAUTH_CLIENT_CREDENTIALS to the client's JSON file, or GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET."
    const MISSING_SECRET =
      "Google issues a client secret with every Desktop app client, and a credential signed in without it can't be refreshed."
    const BLOCK =
      '<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={false} />'
    const throughOauth = (
      attributes: string,
      fields: Record<string, string> = {},
      environment: Record<string, string> = {},
    ) =>
      trusted(
        BLOCK.replace(" />", `${attributes} />`),
        (s) =>
          Effect.gen(function* () {
            const signedOut = yield* once(s, "google", "SignedOut")
            const answer = yield* act(s, "google", {
              _tag: "SignIn",
              method: "oauth",
              fields: Object.fromEntries(
                Object.entries(fields).map(([name, text]) => [name, Redacted.make(text)]),
              ),
            })
            const after =
              answer._tag === "Accepted"
                ? yield* viewWhen(
                    s,
                    "google",
                    asCredential,
                    (now) =>
                      now.credential?._tag === "ChoosingTarget" ||
                      (now.credential?._tag === "SignedOut" && "lastError" in now.credential),
                  )
                : undefined
            return {
              method: offeredMethods(signedOut).find((offered) => offered.name === "oauth"),
              answer,
              signIn: s.calls().find((call) => call.method === "signIn"),
              after: after?.credential,
            }
          }),
        environment,
      )

    it("offers the tab with why it is not set up, while the environment holds no client or half of one, and refuses a sign-in with none in the plugin's words", async () => {
      for (const attributes of ["", ' defaultRegion="us-central1"']) {
        const none = await throughOauth(attributes)
        expect(none.method?.unavailable).toMatchObject({
          kind: "notConfigured",
          message: NO_CLIENT,
        })
        expect(none.answer).toEqual({ _tag: "Accepted" })
        expect(none.after).toMatchObject({
          _tag: "SignedOut",
          lastError: { kind: "invalidParams", message: NO_CLIENT },
        })
      }
      const half = await throughOauth("", {}, { GOOGLE_OAUTH_CLIENT_ID: "fake-client.example" })
      const words = `GOOGLE_OAUTH_CLIENT_ID is set without GOOGLE_OAUTH_CLIENT_SECRET. ${MISSING_SECRET}`
      expect(half.method?.unavailable).toMatchObject({ kind: "notConfigured", message: words })
      expect(half.after).toMatchObject({
        _tag: "SignedOut",
        lastError: { kind: "invalidParams", message: words },
      })
    })

    it("leaves the tab with no note once the environment names a client file, which configure does not read, or holds an id and a secret", async () => {
      for (const environment of [
        { GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json" },
        {
          GOOGLE_OAUTH_CLIENT_ID: "fake-client.example",
          GOOGLE_OAUTH_CLIENT_SECRET: "fake-not-secret",
        },
      ]) {
        const through = await throughOauth("", {}, environment)
        expect(through.method?.unavailable).toBeUndefined()
        expect(through.after?._tag).toBe("ChoosingTarget")
      }
    })

    const tab = (environment: Record<string, string>) =>
      onGoogleFake({ environment }, (provider) =>
        Effect.map(
          provider.describe,
          (info) =>
            info.methods.find((method) => method.name === "oauth")?.unavailable?.message ??
            "available",
        ),
      )
    const ID = "GOOGLE_OAUTH_CLIENT_ID"
    const SECRET = "GOOGLE_OAUTH_CLIENT_SECRET"

    it("reads a client variable that is only U+0085 as unset, as Rust's trim does", async () => {
      expect(await tab({ GOOGLE_OAUTH_CLIENT_CREDENTIALS: "\u0085" })).toBe(NO_CLIENT)
      expect(await tab({ [ID]: "\u0085", [SECRET]: "fake-not-secret" })).toBe(NO_CLIENT)
      expect(await tab({ [ID]: "fake-client.example", [SECRET]: "\u0085" })).toBe(
        `${ID} is set without ${SECRET}. ${MISSING_SECRET}`,
      )
    })

    it("reads a client variable that is only U+FEFF as set, as Rust's trim does", async () => {
      expect(await tab({ GOOGLE_OAUTH_CLIENT_CREDENTIALS: "\ufeff" })).toBe("available")
      expect(await tab({ [ID]: "\ufeff", [SECRET]: "\ufeff" })).toBe("available")
    })

    const FILE = "/home/someone/fake-client.json"

    it("reads a typed id and secret of only U+0085 as no client", async () => {
      expect(await signedInWith("oauth", { clientId: "\u0085", clientSecret: "\u0085" })).toBe(
        NO_CLIENT,
      )
    })

    it("reads a typed id of only U+0085 beside a client file as the file alone", async () => {
      expect(await signedInWith("oauth", { clientId: "\u0085", clientFile: FILE })).toMatchObject({
        principal: "fake-user@example.com",
      })
    })

    it("reads a typed client field of only U+FEFF as given, as Rust's trim does", async () => {
      expect(await signedInWith("oauth", { clientId: "\ufeff", clientFile: FILE })).toBe(
        "Give clientId and clientSecret, or clientFile, not both.",
      )
    })

    it("signs in with the client the block gives, with none in the environment", async () => {
      const file = await throughOauth(' oauthClientFile="/home/someone/fake-client.json"')
      expect(file.method?.unavailable).toBeUndefined()
      expect(file.answer._tag).not.toBe("NotOffered")
      expect(file.signIn?.params["fields"]).toEqual({
        clientFile: "/home/someone/fake-client.json",
      })
      const pair = await throughOauth(
        ' oauthClientId="fake-client.example" oauthClientSecret="fake-not-secret"',
      )
      expect(pair.method?.unavailable).toBeUndefined()
      expect(pair.signIn?.params["fields"]).toEqual({
        clientId: "fake-client.example",
        clientSecret: "fake-not-secret",
      })
    })

    it("signs in with a client typed into the tab, when the block gives none and the environment holds none", async () => {
      const file = await throughOauth("", { clientFile: "/home/someone/fake-client.json" })
      expect(file.answer).toEqual({ _tag: "Accepted" })
      expect(file.after?._tag).toBe("ChoosingTarget")
      expect(file.signIn?.params["fields"]).toEqual({
        clientFile: "/home/someone/fake-client.json",
      })
      const pair = await throughOauth("", {
        clientId: "fake-client.example",
        clientSecret: "fake-not-secret",
      })
      expect(pair.after?._tag).toBe("ChoosingTarget")
      expect(pair.signIn?.params["fields"]).toEqual({
        clientId: "fake-client.example",
        clientSecret: "fake-not-secret",
      })
    })

    it("refuses a typed client that is half of one, or a file with an id, in the plugin's words, with a client in the environment", async () => {
      const refusal = (fields: Record<string, string>) =>
        trusted(
          BLOCK,
          (s) =>
            Effect.gen(function* () {
              yield* once(s, "google", "SignedOut")
              yield* act(s, "google", {
                _tag: "SignIn",
                method: "oauth",
                fields: Object.fromEntries(
                  Object.entries(fields).map(([name, text]) => [name, Redacted.make(text)]),
                ),
              })
              const refused = yield* viewWhen(
                s,
                "google",
                asCredential,
                (now) => now.credential?._tag === "SignedOut" && "lastError" in now.credential,
              )
              return refused.credential?._tag === "SignedOut"
                ? refused.credential.lastError
                : undefined
            }),
          { GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json" },
        )
      expect(await refusal({ clientId: "fake-client.example" })).toMatchObject({
        kind: "invalidParams",
        message: `clientId was given without clientSecret. ${MISSING_SECRET}`,
      })
      expect(await refusal({ clientSecret: "fake-not-secret" })).toMatchObject({
        kind: "invalidParams",
        message: "clientSecret was given without clientId.",
      })
      expect(
        await refusal({ clientFile: "/home/someone/other.json", clientId: "fake-client.example" }),
      ).toMatchObject({
        kind: "invalidParams",
        message: "Give clientId and clientSecret, or clientFile, not both.",
      })
    })

    it("refuses a sign-in with no client at the plugin itself, as invalidParams", async () => {
      const refused = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const providers = yield* CredentialProviders
            const provider = yield* providers.open("google", {
              stateDir: "/state/s1/google",
              environment: new Map(),
              caBundleFile: Option.none(),
              proxy: Option.none(),
              settings: {},
            })
            yield* provider.describe
            return yield* Effect.flip(
              Stream.runCollect(provider.signIn("oauth", {}, { pins: {}, requirements: [] })),
            )
          }),
        ).pipe(
          Effect.provide(fakeCredentialProviders({ google: GOOGLE_FAKE })),
          Effect.provide(Layer.succeed(FileSystem, testFileSystem({}, ["/state/s1/google"]))),
        ),
      )
      expect(refused).toMatchObject({ kind: "invalidParams", message: NO_CLIENT })
    })
  })

  it("is Unavailable, in the plugin's words, when the region or zone the block sets is not a name, naming each, and takes a name it reads", async () => {
    const stateOf = (attributes: string) =>
      trusted(
        `<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={false} ${attributes} />`,
        (s) => viewWhen(s, "google", asCredential, (view) => view.credential?._tag !== "Detecting"),
      )
    const rule =
      "up to 63 lower case letters, digits and hyphens, starting with a letter and ending with a letter or digit"
    expect((await stateOf('defaultRegion="US Central"')).credential).toMatchObject({
      _tag: "Unavailable",
      error: {
        kind: "invalidParams",
        message: `settings.defaultRegion must be a Google Cloud region, such as us-central1: ${rule}`,
      },
    })
    expect(
      (await stateOf('defaultRegion="US Central" defaultZone="us-central1-"')).credential,
    ).toMatchObject({
      _tag: "Unavailable",
      error: {
        message: `settings.defaultRegion must be a Google Cloud region, such as us-central1: ${rule}; settings.defaultZone must be a Google Cloud zone, such as us-central1-a: ${rule}`,
      },
    })
    expect(
      (await stateOf('defaultRegion="us-central1" defaultZone="us-central1-a"')).credential?._tag,
    ).toBe("SignedOut")
  })

  it("refuses a Default Region the person types that is not a name, in the plugin's words, and takes an empty one", async () => {
    const rule =
      "up to 63 lower case letters, digits and hyphens, starting with a letter and ending with a letter or digit"
    const signIn = (region: string) =>
      trusted(
        '<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={false} />',
        (s) =>
          Effect.gen(function* () {
            yield* once(s, "google", "SignedOut")
            yield* act(s, "google", {
              _tag: "SignIn",
              method: "service_account",
              fields: { key: Redacted.make(KEY), defaultRegion: Redacted.make(region) },
            })
            return yield* viewWhen(
              s,
              "google",
              asCredential,
              (view) =>
                view.credential?._tag === "Ready" ||
                (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
            )
          }),
      )
    expect((await signIn("Europe West")).credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "invalidParams",
        message: `The defaultRegion field must be empty or a Google Cloud region, such as us-central1: ${rule}`,
      },
    })
    expect((await signIn("")).credential?._tag).toBe("Ready")
  })

  it("gives a run that names it in envFrom its key, the key's file and its project, and none of the machine's Google names, the key files and accounts to impersonate that Terraform, its gcs backend and gcloud read, and gcloud's token file, among them", async () => {
    const machine = {
      GOOGLE_CREDENTIALS: "fake-machine-key",
      GOOGLE_CLOUD_KEYFILE_JSON: "fake-machine-keyfile",
      GCLOUD_KEYFILE_JSON: "/home/someone/fake-machine-keyfile.json",
      GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:
        "fake-deployer@fake-machine-project.iam.gserviceaccount.com",
      GOOGLE_BACKEND_CREDENTIALS: "fake-machine-backend-key",
      GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT:
        "fake-backend@fake-machine-project.iam.gserviceaccount.com",
      CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT:
        "fake-gcloud@fake-machine-project.iam.gserviceaccount.com",
      CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: "/home/someone/fake-machine-token.txt",
      GOOGLE_APPLICATION_CREDENTIALS: "/home/someone/fake-machine-key.json",
      GCLOUD_PROJECT: "fake-machine-project",
      CLOUDSDK_CORE_PROJECT: "fake-machine-project",
      GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json",
    }
    const { given, without, started } = await trusted(
      [
        '<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={false} />',
        '<Probe id="given" envFrom={["google"]} />',
        '<Probe id="without" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "google", "SignedOut")
          yield* signInWithKey(s, "google")
          yield* once(s, "google", "Ready")
          return {
            given: yield* ran(s, "given"),
            without: yield* ran(s, "without"),
            started: s.started(),
          }
        }),
      machine,
    )
    expect(given.outputs).toEqual(
      shown({
        NAMES: [
          "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
          "CLOUDSDK_CORE_ACCOUNT",
          "CLOUDSDK_CORE_PROJECT",
          "GOOGLE_APPLICATION_CREDENTIALS",
          "GOOGLE_CLOUD_PROJECT",
          "GOOGLE_OAUTH_CLIENT_CREDENTIALS",
          "GOOGLE_PROJECT",
        ].join(" "),
        PROJECT: "fake-project-prod",
        ACCOUNT: "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
        REGION: "||",
        CONFIGURATION: "",
        ONE_FILE: "true",
      }),
    )
    expect(without.outputs).toEqual(
      shown({
        NAMES: "GOOGLE_OAUTH_CLIENT_CREDENTIALS",
        PROJECT: "",
        ACCOUNT: "",
        REGION: "||",
        CONFIGURATION: "",
        ONE_FILE: "false",
      }),
    )
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject(machine)
  })

  it("gives a run the region the block sets under the plugin's three names, to a login it finds and to one that signs in with none typed, and gives the one the person typed instead, or none for an empty one", async () => {
    const withRegion = (region: string | undefined) =>
      trusted(
        [
          '<GoogleAuth id="found" title="Found" detectCredentials={[{ env: { prefix: "PROD_" } }]} project="fake-project-prod" defaultRegion="europe-west1" />',
          '<GoogleAuth id="google" title="Typed" detectCredentials={false} defaultRegion="europe-west1" />',
          '<Probe id="from_found" envFrom={["found"]} />',
          '<Probe id="from_google" envFrom={["google"]} />',
        ].join("\n\n"),
        (s) =>
          Effect.gen(function* () {
            yield* once(s, "google", "SignedOut")
            yield* act(s, "google", {
              _tag: "SignIn",
              method: "service_account",
              fields: {
                key: Redacted.make(KEY),
                ...(region === undefined ? {} : { defaultRegion: Redacted.make(region) }),
              },
            })
            yield* once(s, "google", "Ready")
            yield* once(s, "found", "Ready")
            return {
              found: (yield* ran(s, "from_found")).outputs["REGION"],
              signedIn: (yield* ran(s, "from_google")).outputs["REGION"],
            }
          }),
        { PROD_GOOGLE_CREDENTIALS: KEY },
      )
    const all = (region: string) =>
      ({ _tag: "Shown", value: `${region}|${region}|${region}` }) as const
    expect(await withRegion(undefined)).toEqual({
      found: all("europe-west1"),
      signedIn: all("europe-west1"),
    })
    expect(await withRegion("us-central1")).toEqual({
      found: all("europe-west1"),
      signedIn: all("us-central1"),
    })
    expect(await withRegion("")).toEqual({
      found: all("europe-west1"),
      signedIn: { _tag: "Shown", value: "||" } as const,
    })
  })

  it("gives a run the gcloud configuration the plugin chose, and none for No configuration or a login that has none", async () => {
    const ofRun = (environment: Record<string, string>, typedConfiguration: string) =>
      trusted(
        [
          '<GoogleAuth id="typed" title="Typed" detectCredentials={false} />',
          '<GoogleAuth id="none" title="No configuration" detectCredentials={false} />',
          '<GoogleAuth id="active" title="Active" detectCredentials={false} />',
          '<GoogleAuth id="gcloud" title="From gcloud" detectCredentials={["gcloud"]} project="fake-project-dev" />',
          '<GoogleAuth id="found" title="Found" detectCredentials={[{ env: { prefix: "PROD_" } }]} project="fake-project-prod" />',
          ...["typed", "none", "active", "gcloud", "found"].map(
            (id) => `<Probe id="from_${id}" envFrom={["${id}"]} />`,
          ),
        ].join("\n\n"),
        (s) =>
          Effect.gen(function* () {
            for (const [id, configuration] of [
              ["typed", typedConfiguration],
              ["none", ""],
            ] as const) {
              yield* once(s, id, "SignedOut")
              yield* act(s, id, {
                _tag: "SignIn",
                method: "gcloud",
                fields: { configuration: Redacted.make(configuration) },
              })
            }
            yield* once(s, "active", "SignedOut")
            yield* act(s, "active", { _tag: "SignIn", method: "gcloud", fields: {} })
            const configurations: Record<string, unknown> = {}
            for (const id of ["typed", "none", "active", "gcloud", "found"]) {
              yield* once(s, id, "Ready")
              configurations[id] = (yield* ran(s, `from_${id}`)).outputs["CONFIGURATION"]
            }
            return configurations
          }),
        environment,
      )
    const shownConfiguration = (value: string) => ({ _tag: "Shown", value }) as const
    expect(
      await ofRun(
        {
          CLOUDSDK_ACTIVE_CONFIG_NAME: "dev",
          PROD_GOOGLE_CREDENTIALS: KEY,
          PROD_CLOUDSDK_ACTIVE_CONFIG_NAME: "dev",
        },
        "default",
      ),
    ).toEqual({
      typed: shownConfiguration("default"),
      none: shownConfiguration(""),
      active: shownConfiguration("dev"),
      gcloud: shownConfiguration("dev"),
      found: shownConfiguration("dev"),
    })
    expect(await ofRun({ PROD_GOOGLE_CREDENTIALS: KEY }, "dev")).toEqual({
      typed: shownConfiguration("dev"),
      none: shownConfiguration(""),
      active: shownConfiguration("default"),
      gcloud: shownConfiguration("default"),
      found: shownConfiguration(""),
    })
  })

  it("gives a run a bearer token the login was found in, under both names the plugin gives it, and no credentials file", async () => {
    const namesOf = (variable: string) =>
      trusted(
        [
          '<GoogleAuth id="google" title="From a token" detectCredentials={["env"]} project="fake-project-dev" />',
          '<Probe id="probe" envFrom={["google"]} />',
        ].join("\n\n"),
        (s) =>
          Effect.gen(function* () {
            const found = yield* viewWhen(
              s,
              "google",
              asCredential,
              (view) => view.credential?._tag !== "Detecting",
            )
            if (found.credential?._tag === "Found") yield* act(s, "google", { _tag: "Confirm" })
            else if (found.credential?._tag !== "Ready") return { state: found.credential?._tag }
            yield* once(s, "google", "Ready")
            return (yield* ran(s, "probe")).outputs
          }),
        { [variable]: "fake-google-access-0001" },
      )
    for (const variable of ["GOOGLE_OAUTH_ACCESS_TOKEN", "CLOUDSDK_AUTH_ACCESS_TOKEN"])
      expect(await namesOf(variable)).toMatchObject(
        shown({
          NAMES: [
            "CLOUDSDK_AUTH_ACCESS_TOKEN",
            "CLOUDSDK_CORE_ACCOUNT",
            "CLOUDSDK_CORE_PROJECT",
            "GOOGLE_CLOUD_PROJECT",
            "GOOGLE_OAUTH_ACCESS_TOKEN",
            "GOOGLE_PROJECT",
          ].join(" "),
          ACCOUNT: "fake-token@example.com",
          ONE_FILE: "false",
        }),
      )
  })

  it("asks to confirm a login it finds in the environment, the Application Default Credentials or gcloud's configuration, and needs none when it pins the project the login comes with", async () => {
    const states = await trusted(
      [
        '<GoogleAuth id="env" title="From the environment" />',
        '<GoogleAuth id="adc" title="From the ADC" detectCredentials={["adc"]} />',
        '<GoogleAuth id="gcloud" title="From gcloud" detectCredentials={["gcloud"]} />',
        '<GoogleAuth id="prod" title="Production" detectCredentials={[{ env: { prefix: "PROD_" } }]} project="fake-project-prod" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return {
            env: yield* once(s, "env", "Found"),
            adc: yield* once(s, "adc", "Found"),
            gcloud: yield* once(s, "gcloud", "Found"),
            prod: yield* once(s, "prod", "Ready"),
          }
        }),
      { GOOGLE_CREDENTIALS: KEY, PROD_GOOGLE_CREDENTIALS: KEY },
    )
    expect(states.env.credential).toMatchObject({
      _tag: "Found",
      source: "env",
      identity: { principal: "fake-deployer@fake-project-prod.iam.gserviceaccount.com" },
    })
    expect(states.adc.credential).toMatchObject({
      _tag: "Found",
      source: "adc",
      identity: { principal: "fake-adc@example.com" },
    })
    expect(states.gcloud.credential).toMatchObject({
      _tag: "Found",
      source: "gcloud",
      identity: {
        principal: "fake-gcloud@example.com",
        targets: { project: { id: "fake-project-dev" } },
      },
    })
    expect(states.prod.credential).toMatchObject({
      _tag: "Ready",
      identity: { targets: { project: { id: "fake-project-prod" } } },
    })
  })

  it("goes past a login that lacks a scope it requires, or can't reach the project it pins, to the next source", async () => {
    const states = await trusted(
      [
        `<GoogleAuth id="admin" title="With the admin scope" detectCredentials={["adc", "gcloud"]} scopes={["${ADMIN_SCOPE}"]} />`,
        '<GoogleAuth id="dev" title="Development" detectCredentials={["env", "gcloud"]} project="fake-project-dev" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return {
            admin: yield* once(s, "admin", "Found"),
            dev: yield* once(s, "dev", "Ready"),
            detects: s
              .calls()
              .filter((call) => call.method === "detect")
              .map((call) => call.params),
          }
        }),
      { GOOGLE_CREDENTIALS: KEY },
    )
    expect(states.admin.credential).toMatchObject({
      _tag: "Found",
      source: "gcloud",
      identity: { principal: "fake-gcloud@example.com" },
    })
    expect(states.dev.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: "fake-gcloud@example.com",
        targets: { project: { id: "fake-project-dev" } },
      },
    })
    const scopes = [{ kind: "scopes", scopes: [ADMIN_SCOPE] }]
    const dev = { project: "fake-project-dev" }
    expect(states.detects).toHaveLength(4)
    expect(states.detects).toEqual(
      expect.arrayContaining([
        { sources: [{ kind: "named", name: "adc" }], pins: {}, requirements: scopes },
        { sources: [{ kind: "named", name: "gcloud" }], pins: {}, requirements: scopes },
        { sources: [{ kind: "env" }], pins: dev, requirements: [] },
        { sources: [{ kind: "named", name: "gcloud" }], pins: dev, requirements: [] },
      ]),
    )
  })

  it("waits for the block a source lists first, and takes the login in its outputs over the environment's", async () => {
    const states = await trusted(
      [
        '<MintKey id="mint_key" />',
        '<GoogleAuth id="google" title="From a minted key" detectCredentials={[{ block: "mint_key" }, "env"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { block: before } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("google"),
            timeoutMillis: 5_000,
          })
          yield* s.client.RunBlock({ session: s.session, block: blockId("mint_key") })
          const after = yield* once(s, "google", "Found")
          return { before: asCredential(before), after }
        }),
      { GOOGLE_CREDENTIALS: KEY },
    )
    expect(states.before.status).toEqual(WAITING_FOR_MINT_KEY)
    expect(states.before.credential).toBeUndefined()
    expect(states.after.credential).toMatchObject({ _tag: "Found", source: "mint_key" })
  })

  it("falls back to the next source when the block a source lists first fails", async () => {
    const states = await trusted(
      [
        '<MintKey id="mint_key" exitCode={1} />',
        '<GoogleAuth id="google" title="From a minted key" detectCredentials={[{ block: "mint_key" }, "adc"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { block: before } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("google"),
            timeoutMillis: 5_000,
          })
          const failed = yield* ran(s, "mint_key")
          const after = yield* once(s, "google", "Found")
          return { before: asCredential(before), failed, after }
        }),
    )
    expect(states.before.status).toEqual(WAITING_FOR_MINT_KEY)
    expect(states.failed.status?._tag).toBe("Failed")
    expect(states.after.credential).toMatchObject({ _tag: "Found", source: "adc" })
  })

  it("refuses a source whose block id no block has, with the nearest id, or whose block doesn't run: a form, or another sign-in block", async () => {
    const { errors, status } = await trusted(
      [
        '<MintKey id="mint_key" />',
        '<GoogleAuth id="google" title="t" detectCredentials={[{ block: "mint_kee" }]} />',
        '<Form id="config">\n```yaml\n- name: project\n  type: string\n```\n</Form>',
        '<GoogleAuth id="from_form" title="t" detectCredentials={[{ block: "config" }]} />',
        '<GoogleAuth id="other" title="t" detectCredentials={false} />',
        '<GoogleAuth id="from_sign_in" title="t" detectCredentials={[{ block: "other" }]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { blocks } = yield* s.document()
          return {
            errors: blocks.flatMap((block) => (block._tag === "Misconfigured" ? block.errors : [])),
            status: statusOf(yield* s.view("google")),
          }
        }),
    )
    expect(errors).toMatchObject([
      {
        code: "missingReference",
        message:
          '`detectCredentials` on <GoogleAuth id="google"> names "mint_kee", and no block has that id.',
        suggestion: "mint_key",
        location: { block: { tag: "GoogleAuth", id: "google" }, prop: "detectCredentials" },
      },
      {
        code: "missingCapability",
        message: expect.stringContaining(
          '`detectCredentials` on <GoogleAuth id="from_form"> names <Form id="config">, which doesn\'t run.',
        ),
        location: { block: { tag: "GoogleAuth", id: "from_form" }, prop: "detectCredentials" },
      },
      {
        code: "missingCapability",
        message: expect.stringContaining(
          '`detectCredentials` on <GoogleAuth id="from_sign_in"> names <GoogleAuth id="other">, which doesn\'t run.',
        ),
        location: { block: { tag: "GoogleAuth", id: "from_sign_in" }, prop: "detectCredentials" },
      },
    ])
    expect(status).toEqual({ _tag: "Misconfigured" })
  })

  it("fills its props from the form it reads, as of its latest Submit: the project it pins and fills in, the gcloud configuration, and the region a run gets", async () => {
    const runbook = [
      '<Form id="where">\n```yaml\n- name: Project\n  type: string\n  default: fake-project-prod\n- name: Region\n  type: string\n  default: europe-west1\n- name: Config\n  type: string\n  default: production\n```\n</Form>',
      '<GoogleAuth id="google" title="Sign in to {{ .inputs.Project }}" inputsId="where" detectCredentials={false} project="{{ .inputs.Project }}" defaultRegion="{{ .inputs.Region }}" gcloudConfiguration="{{ .inputs.Config }}" />',
    ].join("\n\n")
    const defaultsOf = (view: BlockView) => {
      const { credential } = asCredential(view)
      return credential?._tag === "SignedOut"
        ? credential.methods.map((method) => method.defaults)
        : undefined
    }
    const seen = await trusted(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const before = defaultsOf(yield* once(s, "google", "SignedOut"))
          const where = { session: s.session, block: blockId("where") }
          yield* s.client.SetValues({
            ...where,
            values: { Project: "fake-project-dev", Region: "us-central1", Config: "dev" },
          })
          const typed = defaultsOf(yield* s.view("google"))
          yield* s.client.RunBlock(where)
          const after = defaultsOf(
            yield* viewWhen(
              s,
              "google",
              asCredential,
              (view) => defaultsOf(view)?.[0]?.["project"] === "fake-project-dev",
            ),
          )
          yield* s.client.SetValues({ ...where, values: { Project: "fake-project-prod" } })
          const edited = defaultsOf(yield* s.view("google"))
          yield* act(s, "google", { _tag: "SignIn", method: "oauth", fields: {} })
          const ready = yield* once(s, "google", "Ready")
          const configures = s
            .calls()
            .filter((call) => call.method === "configure")
            .map((call) => call.params["settings"])
          return { before, typed, after, edited, ready, configures }
        }),
      { GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json" },
    )
    expect(seen.before).toEqual([
      { project: "fake-project-prod", defaultRegion: "europe-west1" },
      { defaultRegion: "europe-west1" },
      { configuration: "production", defaultRegion: "europe-west1" },
    ])
    expect(seen.typed).toEqual(seen.before)
    expect(seen.after).toEqual([
      { project: "fake-project-dev", defaultRegion: "us-central1" },
      { defaultRegion: "us-central1" },
      { configuration: "dev", defaultRegion: "us-central1" },
    ])
    expect(seen.edited).toEqual(seen.after)
    expect(seen.ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: "fake-user@example.com",
        targets: { project: { id: "fake-project-dev", name: "Fake Development" } },
      },
    })
    expect(seen.configures.at(0)).toEqual({ defaultRegion: "europe-west1" })
    expect(seen.configures.at(-1)).toEqual({ defaultRegion: "us-central1" })
    expect(seen.ready.instruction?.[0]).toMatchObject({
      markdown: "Log into Google Cloud in the `fake-project-dev` project.",
    })
  })

  it("lets the person choose a project after Google Sign-In, which asks for the scopes it requires", async () => {
    const chosen = await trusted(
      `<GoogleAuth id="google" title="Sign in to Google Cloud" defaultTab="oauth" detectCredentials={false} scopes={["${ADMIN_SCOPE}"]} oauthClientFile="/home/someone/fake-client.json" />`,
      (s) =>
        Effect.gen(function* () {
          const signedOut = yield* once(s, "google", "SignedOut")
          yield* act(s, "google", { _tag: "SignIn", method: "oauth", fields: {} })
          const choosing = yield* once(s, "google", "ChoosingTarget")
          yield* act(s, "google", {
            _tag: "ChooseTarget",
            level: "project",
            id: "fake-project-dev",
          })
          const ready = yield* once(s, "google", "Ready")
          const signIn = s.calls().find((call) => call.method === "signIn")
          return { signedOut, choosing, ready, signIn }
        }),
      { GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json" },
    )
    expect(chosen.signedOut.credential).toMatchObject({
      _tag: "SignedOut",
      defaultMethod: "oauth",
      methods: [
        { name: "service_account" },
        { name: "oauth", defaults: { clientFile: "/home/someone/fake-client.json" } },
        { name: "gcloud" },
      ],
    })
    expect(chosen.choosing.credential).toMatchObject({
      level: { name: "project" },
      hint: expect.stringContaining("GOOGLE_CLOUD_PROJECT"),
      options: [
        { id: "fake-project-dev", name: "Fake Development" },
        { id: "fake-project-prod", name: "Fake Production" },
      ],
    })
    expect(chosen.ready.outputs).toEqual(
      shown({
        GOOGLE_CLOUD_PROJECT: "fake-project-dev",
        CLOUDSDK_CORE_PROJECT: "fake-project-dev",
        GOOGLE_PROJECT: "fake-project-dev",
        CLOUDSDK_CORE_ACCOUNT: "fake-user@example.com",
        GOOGLE_AUTH_TYPE: "authorized_user",
        GOOGLE_CLOUD_PROJECT_NAME: "Fake Development",
      }),
    )
    expect(chosen.signIn?.params).toMatchObject({
      method: "oauth",
      fields: { clientFile: "/home/someone/fake-client.json" },
      requirements: [{ kind: "scopes", scopes: [ADMIN_SCOPE] }],
    })
  })

  it("takes ChangeTarget on a Ready block at its project, Cancel going back to it, and names no level for a button", async () => {
    const seen = await trusted(
      `<GoogleAuth id="google" title="Sign in to Google Cloud" defaultTab="oauth" detectCredentials={false} oauthClientFile="/home/someone/fake-client.json" />`,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "google", "SignedOut")
          yield* act(s, "google", { _tag: "SignIn", method: "oauth", fields: {} })
          yield* once(s, "google", "ChoosingTarget")
          yield* act(s, "google", {
            _tag: "ChooseTarget",
            level: "project",
            id: "fake-project-dev",
          })
          const before = yield* once(s, "google", "Ready")
          yield* act(s, "google", { _tag: "ChangeTarget", level: "project" })
          const choosing = yield* once(s, "google", "ChoosingTarget")
          yield* act(s, "google", { _tag: "Cancel" })
          const cancelled = yield* once(s, "google", "Ready")
          yield* act(s, "google", { _tag: "ChangeTarget", level: "project" })
          yield* once(s, "google", "ChoosingTarget")
          yield* act(s, "google", {
            _tag: "ChooseTarget",
            level: "project",
            id: "fake-project-prod",
          })
          const after = yield* once(s, "google", "Ready")
          return { before, choosing, cancelled, after }
        }),
    )
    expect(seen.before.credential).not.toHaveProperty("change")
    expect(seen.choosing.credential).toMatchObject({
      level: { name: "project" },
      options: [{ id: "fake-project-dev" }, { id: "fake-project-prod" }],
      current: "fake-project-dev",
      hint: expect.stringContaining("GOOGLE_CLOUD_PROJECT"),
    })
    expect(seen.cancelled.credential).toEqual(seen.before.credential)
    expect(seen.after.outputs).toEqual(
      shown({
        GOOGLE_CLOUD_PROJECT: "fake-project-prod",
        CLOUDSDK_CORE_PROJECT: "fake-project-prod",
        GOOGLE_PROJECT: "fake-project-prod",
        CLOUDSDK_CORE_ACCOUNT: "fake-user@example.com",
        GOOGLE_AUTH_TYPE: "authorized_user",
        GOOGLE_CLOUD_PROJECT_NAME: "Fake Production",
      }),
    )
  })

  it("shows only the tabs it offers, in its order, and without gcloud Config doesn't look for gcloud's own login", async () => {
    const states = await trusted(
      [
        '<GoogleAuth id="all" title="Every method" />',
        '<GoogleAuth id="two" title="Two methods" methods={["oauth", "service_account"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return { all: yield* once(s, "all", "Found"), two: yield* once(s, "two", "SignedOut") }
        }),
      { GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json" },
    )
    expect(states.all.credential).toMatchObject({ _tag: "Found", source: "adc" })
    expect(offeredMethods(states.two).map((method) => method.name)).toEqual([
      "oauth",
      "service_account",
    ])
    expect(states.two.credential).toMatchObject({ defaultMethod: "oauth" })
  })

  it("signs in with gcloud Config with no configuration named, giving the provider none, so the plugin chooses: gcloud's active one, or the ADC alone", async () => {
    const signedIn = await trusted(
      `<GoogleAuth id="google" title="Sign in to Google Cloud" defaultTab="gcloud" detectCredentials={false} />`,
      (s) =>
        Effect.gen(function* () {
          const signedOut = yield* once(s, "google", "SignedOut")
          yield* act(s, "google", { _tag: "SignIn", method: "gcloud", fields: {} })
          const ready = yield* once(s, "google", "Ready")
          const signIn = s.calls().find((call) => call.method === "signIn")
          return { signedOut, ready, signIn }
        }),
    )
    expect(offeredMethods(signedIn.signedOut).find((method) => method.name === "gcloud")).toEqual(
      expect.objectContaining({
        defaults: {},
        fields: [
          expect.objectContaining({ name: "configuration", required: false }),
          expect.objectContaining({ name: "defaultRegion", required: false }),
        ],
      }),
    )
    expect(signedIn.signIn?.params).toMatchObject({ method: "gcloud" })
    expect(signedIn.signIn?.params["fields"]).toEqual({})
    expect(signedIn.ready.credential).toMatchObject({
      identity: { principal: "fake-gcloud@example.com" },
    })
  })
})

describe("the project after Google Sign-In", () => {
  const BLOCK =
    '<GoogleAuth id="google" title="Sign in to Google Cloud" defaultTab="oauth" detectCredentials={false} oauthClientFile="/home/someone/fake-client.json" />'
  const atProjects = (s: Opened) =>
    Effect.gen(function* () {
      yield* once(s, "google", "SignedOut")
      yield* act(s, "google", { _tag: "SignIn", method: "oauth", fields: {} })
      return yield* once(s, "google", "ChoosingTarget")
    })
  const choose = (s: Opened, id: string | null) =>
    act(s, "google", { _tag: "ChooseTarget", level: "project", id })
  const account = { CLOUDSDK_CORE_ACCOUNT: "fake-user@example.com" }
  const userOutputs = { ...account, GOOGLE_AUTH_TYPE: "authorized_user" }
  const projectOutputs = (id: string, name: string) => ({
    ...userOutputs,
    GOOGLE_CLOUD_PROJECT: id,
    CLOUDSDK_CORE_PROJECT: id,
    GOOGLE_PROJECT: id,
    GOOGLE_CLOUD_PROJECT_NAME: name,
  })

  it("offers the listed projects, then None, and takes the ID of another", async () => {
    const choosing = await trusted(BLOCK, atProjects)
    expect(choosing.credential).toMatchObject({
      level: {
        name: "project",
        optional: true,
        typed: { label: "Other project…", placeholder: "my-project-123456" },
      },
      options: [{ id: "fake-project-dev" }, { id: "fake-project-prod" }],
    })
  })

  it("signs in with None, and a run that names it gets the credentials and the account, and no project, the machine's own among them", async () => {
    const { ready, run } = await trusted(
      [BLOCK, '<Probe id="given" envFrom={["google"]} />'].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* atProjects(s)
          yield* choose(s, null)
          return { ready: yield* once(s, "google", "Ready"), run: yield* ran(s, "given") }
        }),
      {
        GOOGLE_CLOUD_PROJECT: "fake-machine-project",
        CLOUDSDK_CORE_PROJECT: "fake-machine-project",
        GOOGLE_PROJECT: "fake-machine-project",
        GCLOUD_PROJECT: "fake-machine-project",
      },
    )
    expect(ready.credential).toMatchObject({ identity: { targets: { project: null } } })
    expect(ready.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(ready.outputs).toEqual(shown({ ...userOutputs, GOOGLE_CLOUD_PROJECT_NAME: "" }))
    expect(run.outputs).toMatchObject(
      shown({
        NAMES: [
          "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
          "CLOUDSDK_CORE_ACCOUNT",
          "GOOGLE_APPLICATION_CREDENTIALS",
        ].join(" "),
        ACCOUNT: "fake-user@example.com",
        ONE_FILE: "true",
      }),
    )
  })

  it("takes a typed ID the login can read, spaces around it aside, and gives its name, or an empty one where Google gives none", async () => {
    for (const [typed, id, name] of [
      ["  fake-project-prod ", "fake-project-prod", "Fake Production"],
      ["flaky-9999", "flaky-9999", ""],
    ] as const) {
      const ready = await trusted(BLOCK, (s) =>
        Effect.gen(function* () {
          yield* atProjects(s)
          yield* choose(s, typed)
          return yield* once(s, "google", "Ready")
        }),
      )
      expect(ready.credential).toMatchObject({ identity: { targets: { project: { id } } } })
      expect(ready.outputs).toEqual(shown(projectOutputs(id, name)))
    }
  })

  it("refuses a typed ID the login can't read, and text that is no ID, in the plugin's words, and keeps asking", async () => {
    const message =
      'Type the ID of a project "fake-user@example.com" can read, such as my-project-123456.'
    const { answers, after } = await trusted(BLOCK, (s) =>
      Effect.gen(function* () {
        yield* atProjects(s)
        return {
          answers: [yield* choose(s, "locked-9999"), yield* choose(s, "Not a project!")],
          after: yield* s.view("google"),
        }
      }),
    )
    expect(answers).toMatchObject([
      { _tag: "NotOffered", field: "id", message },
      { _tag: "NotOffered", field: "id", message },
    ])
    expect(asCredential(after).credential?._tag).toBe("ChoosingTarget")
  })

  it("changes from None to a typed project and back, and holds None as the current choice in between", async () => {
    const [first, typed, last] = await trusted(BLOCK, (s) =>
      Effect.gen(function* () {
        const change = () => act(s, "google", { _tag: "ChangeTarget", level: "project" })
        yield* atProjects(s)
        yield* choose(s, null)
        yield* once(s, "google", "Ready")
        yield* change()
        const asked = yield* once(s, "google", "ChoosingTarget")
        yield* choose(s, "flaky-9999")
        const other = yield* once(s, "google", "Ready")
        yield* change()
        yield* once(s, "google", "ChoosingTarget")
        yield* choose(s, null)
        return [asked, other, yield* once(s, "google", "Ready")] as const
      }),
    )
    expect(first.credential).toMatchObject({ current: null })
    expect(typed.outputs).toEqual(shown(projectOutputs("flaky-9999", "")))
    expect(last.outputs).toEqual(shown({ ...userOutputs, GOOGLE_CLOUD_PROJECT_NAME: "" }))
  })

  it("asks nothing where the block pins the project", async () => {
    const { ready, methods } = await trusted(
      BLOCK.replace(" />", ' project="fake-project-dev" />'),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "google", "SignedOut")
          yield* act(s, "google", { _tag: "SignIn", method: "oauth", fields: {} })
          return {
            ready: yield* once(s, "google", "Ready"),
            methods: s.calls().map((call) => call.method),
          }
        }),
    )
    expect(ready.outputs).toEqual(shown(projectOutputs("fake-project-dev", "Fake Development")))
    expect(methods).not.toContain("targets")
  })

  it("reopens a session signed in with None as signed in with none, and asks nothing", async () => {
    const { before, after, asked } = await trusted(
      '<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={["adc"]} />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "google", "Found")
          yield* act(s, "google", { _tag: "Confirm" })
          yield* once(s, "google", "ChoosingTarget")
          yield* choose(s, null)
          const first = yield* once(s, "google", "Ready")
          yield* s.client.CloseSession({ session: s.session })
          const earlier = s.calls().length
          const open = yield* s.client.OpenSession({ path: RUNBOOK })
          if (open._tag !== "Opened") return yield* Effect.die(new Error("The session is gone."))
          const { session } = open.session
          yield* s.client.TrustSession({ session, hash: open.session.trust.hash })
          const again = yield* once(
            {
              ...s,
              session,
              view: (block) => s.client.GetBlock({ session, block: blockId(block) }),
            },
            "google",
            "Ready",
          )
          return {
            before: first,
            after: again,
            asked: s
              .calls()
              .slice(earlier)
              .map((call) => call.method),
          }
        }),
    )
    expect(after.credential).toMatchObject({ identity: { targets: { project: null } } })
    expect(after.outputs).toEqual(before.outputs)
    expect(after.outputs).toMatchObject(shown({ GOOGLE_CLOUD_PROJECT_NAME: "" }))
    expect(asked).toContain("detect")
    expect(asked).not.toContain("targets")
  })
})

describe("a project Google won't let the account read", () => {
  const LOCKED = "fake-google-locked-0001"
  const FLAKY = "fake-google-flaky-0001"
  const detected = <A>(
    token: string,
    attributes: string,
    use: (s: Opened) => Effect.Effect<A, unknown>,
  ) =>
    trusted(
      `<GoogleAuth id="google" title="Sign in to Google Cloud" detectCredentials={["env"]}${attributes} />`,
      use,
      { GOOGLE_CREDENTIALS: token },
    )
  const readyOrNot = (s: Opened) =>
    viewWhen(
      s,
      "google",
      asCredential,
      (view) => view.credential?._tag === "Ready" || view.credential?._tag === "SignedOut",
    )
  const identityOf = (view: BlockView) => {
    const { credential } = asCredential(view)
    return credential?._tag === "Ready" ? credential.identity : undefined
  }

  it("uses the project a login comes with, and the card says the account can't read it", async () => {
    const found = await detected(LOCKED, "", (s) =>
      Effect.gen(function* () {
        yield* viewWhen(
          s,
          "google",
          asCredential,
          (view) => view.credential?._tag === "Found" || view.credential?._tag === "SignedOut",
        )
        yield* act(s, "google", { _tag: "Confirm" })
        return yield* readyOrNot(s)
      }),
    )
    expect(identityOf(found)).toMatchObject({
      principal: "fake-locked@example.com",
      targets: { project: { id: "locked-9999" } },
      warnings: [
        {
          message:
            '"fake-locked@example.com" can\'t read project "locked-9999": commands that use it may be refused.',
        },
      ],
    })
    expect(found.outputs).toMatchObject({ GOOGLE_CLOUD_PROJECT: { value: "locked-9999" } })
  })

  it("refuses a login whose pinned project it can't read, naming the account and the project", async () => {
    const refused = await detected(LOCKED, ' project="locked-9999"', readyOrNot)
    expect(refused.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "pinMismatch",
        message:
          'Credentials were found but can\'t be used: GOOGLE_CREDENTIALS: The block uses project "locked-9999", which "fake-locked@example.com" can\'t read. Sign in as an identity with access to it.',
      },
    })
  })

  it("gives no warning when Google answers that it can't say, and the project is still used", async () => {
    const ready = await detected(FLAKY, ' project="flaky-9999"', readyOrNot)
    expect(identityOf(ready)).toMatchObject({ targets: { project: { id: "flaky-9999" } } })
    expect(identityOf(ready)?.warnings ?? []).toEqual([])
  })

  it("drops the warning once the person chooses another project", async () => {
    const { before, after } = await detected(LOCKED, "", (s) =>
      Effect.gen(function* () {
        const found = yield* viewWhen(
          s,
          "google",
          asCredential,
          (view) => view.credential?._tag === "Found" || view.credential?._tag === "SignedOut",
        )
        expect(found.credential?._tag).toBe("Found")
        yield* act(s, "google", { _tag: "Confirm" })
        const ready = yield* readyOrNot(s)
        expect(identityOf(ready)?.targets["project"]?.id).toBe("locked-9999")
        yield* act(s, "google", { _tag: "ChooseTarget", level: "project", id: "fake-project-dev" })
        const changed = yield* viewWhen(
          s,
          "google",
          asCredential,
          (view) => identityOf(view)?.targets["project"]?.id === "fake-project-dev",
        )
        return { before: ready, after: changed }
      }),
    )
    expect(identityOf(before)?.warnings).toHaveLength(1)
    expect(identityOf(after)?.warnings ?? []).toEqual([])
  })
})

describe("gcloud Config, when gcloud's active configuration is gone", () => {
  const BLOCK =
    '<GoogleAuth id="google" title="Sign in to Google Cloud" defaultTab="gcloud" detectCredentials={false} />'
  const throughGcloud = (fields: Record<string, string>, environment: Record<string, string>) =>
    trusted(
      BLOCK,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "google", "SignedOut")
          yield* act(s, "google", {
            _tag: "SignIn",
            method: "gcloud",
            fields: Object.fromEntries(
              Object.entries(fields).map(([name, text]) => [name, Redacted.make(text)]),
            ),
          })
          const next = yield* viewWhen(
            s,
            "google",
            asCredential,
            (view) =>
              view.credential?._tag === "Ready" || view.credential?._tag === "ChoosingTarget",
          )
          if (next.credential?._tag === "ChoosingTarget")
            yield* act(s, "google", {
              _tag: "ChooseTarget",
              level: "project",
              id: "fake-project-dev",
            })
          return yield* once(s, "google", "Ready")
        }),
      environment,
    ).then((view) => (view.credential?._tag === "Ready" ? view.credential.identity : undefined))

  const gone = (name: string) =>
    `gcloud's active configuration "${name}" doesn't exist, so this sign-in uses the Application Default Credentials with no configuration.`

  it("signs in with the Application Default Credentials alone, and warns, naming the configuration that is gone, whether the sign-in names none or No configuration, and the choice of a project keeps the warning", async () => {
    for (const fields of [{}, { configuration: "" }]) {
      const identity = await throughGcloud(fields, { CLOUDSDK_ACTIVE_CONFIG_NAME: "gone" })
      expect(identity?.principal).toBe("fake-adc@example.com")
      expect(identity?.warnings).toEqual([{ message: gone("gone") }])
    }
  })

  const named = async (active: string) =>
    (await throughGcloud({}, { CLOUDSDK_ACTIVE_CONFIG_NAME: active }))?.warnings

  const NOT_A_NAME =
    "gcloud's active configuration, from CLOUDSDK_ACTIVE_CONFIG_NAME or /home/someone/.config/gcloud/active_config, isn't a gcloud configuration name: up to 248 lower case letters, digits and hyphens, starting with a letter, so this sign-in uses the Application Default Credentials with no configuration."

  it("warns without showing a name gcloud wouldn't accept: a quote, a line break, a hidden character, or one past 248 characters", async () => {
    const mark = String.fromCodePoint(0x09be)
    const filler = String.fromCodePoint(0x3164)
    for (const name of [
      "dev\nfoo",
      'say "hi"',
      "it's",
      "a\\b",
      "dev\u202efoo",
      `dev${mark}foo`,
      `dev${filler}foo`,
      "n".repeat(249),
    ])
      expect(await named(name)).toEqual([{ message: NOT_A_NAME }])
    expect(await named("n".repeat(248))).toEqual([{ message: gone("n".repeat(248)) }])
  })

  it("warns of nothing when the active name is only whitespace, as it names none", async () => {
    const identity = await throughGcloud({}, { CLOUDSDK_ACTIVE_CONFIG_NAME: "  \t " })
    expect(identity?.principal).toBe("fake-gcloud@example.com")
    expect(identity?.warnings ?? []).toEqual([])
  })

  // Rust's `str::trim` removes the characters with the Unicode White_Space
  // property: U+0085 among them, U+FEFF not. JavaScript's `trim` does the reverse.
  const WHITE_SPACE = [
    "\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680",
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a",
    "\u2028\u2029\u202f\u205f\u3000",
  ].join("")

  it("trims the active name of every character Rust's trim removes, from both ends", async () => {
    expect(await named(`${WHITE_SPACE}gone${WHITE_SPACE}`)).toEqual([{ message: gone("gone") }])
    const identity = await throughGcloud({}, { CLOUDSDK_ACTIVE_CONFIG_NAME: WHITE_SPACE })
    expect(identity?.principal).toBe("fake-gcloud@example.com")
    expect(identity?.warnings ?? []).toEqual([])
  })

  it("trims U+0085 from the active name, alone or at either end, as Rust's trim does", async () => {
    expect(await named("\u0085gone")).toEqual([{ message: gone("gone") }])
    expect(await named("gone\u0085")).toEqual([{ message: gone("gone") }])
    const identity = await throughGcloud({}, { CLOUDSDK_ACTIVE_CONFIG_NAME: "\u0085" })
    expect(identity?.principal).toBe("fake-gcloud@example.com")
    expect(identity?.warnings ?? []).toEqual([])
  })

  it("keeps U+FEFF in the active name, alone or at either end, as Rust's trim does", async () => {
    expect(await named("\ufeffgone")).toEqual([{ message: NOT_A_NAME }])
    expect(await named("gone\ufeff")).toEqual([{ message: NOT_A_NAME }])
    expect(await named("\ufeff")).toEqual([{ message: NOT_A_NAME }])
  })

  it("finds the active configuration under the name trimmed as Rust's trim does", async () => {
    for (const active of ["\u0085default\u0085", "\u3000default\u00a0"]) {
      const identity = await throughGcloud({}, { CLOUDSDK_ACTIVE_CONFIG_NAME: active })
      expect(identity?.principal).toBe("fake-gcloud@example.com")
      expect(identity?.warnings ?? []).toEqual([])
    }
    const identity = await throughGcloud({}, { CLOUDSDK_ACTIVE_CONFIG_NAME: "\ufeffdefault" })
    expect(identity?.principal).toBe("fake-adc@example.com")
    expect(identity?.warnings).toEqual([{ message: NOT_A_NAME }])
  })

  it("signs in as gcloud's configuration, with no warning, when the active one exists, or none is named, or the person names one", async () => {
    for (const [fields, environment] of [
      [{}, { CLOUDSDK_ACTIVE_CONFIG_NAME: "default" }],
      [{}, {}],
      [{ configuration: "dev" }, { CLOUDSDK_ACTIVE_CONFIG_NAME: "gone-9999" }],
    ] as const) {
      const identity = await throughGcloud(fields, environment)
      expect(identity?.principal).toBe("fake-gcloud@example.com")
      expect(identity?.warnings ?? []).toEqual([])
    }
  })
})

describe("gcloud Config's list of configurations", () => {
  const BLOCK =
    '<GoogleAuth id="google" title="Sign in to Google Cloud" defaultTab="gcloud" detectCredentials={false} />'
  const ME = "fake-gcloud@example.com"
  const machine = (more: Partial<GcloudMachine> = {}): GcloudMachine => ({
    configurations: [
      { name: "default", account: ME },
      { name: "other", account: "ana@example.com" },
      { name: "dev" },
    ],
    adc: { kind: "user", account: ME },
    ...more,
  })
  const choicesOn = (on: GcloudMachine, environment: Record<string, string> = {}) =>
    trusted(BLOCK, (s) => once(s, "google", "SignedOut"), environment, googleFake(on)).then(
      (view) =>
        offeredMethods(view)
          .find((method) => method.name === "gcloud")
          ?.fields.find((field) => field.name === "configuration")?.choices,
    )
  const row = (value: string, label = value) => ({ value, label })
  const NONE = row("", "No configuration")
  const ANA = String.raw`Set up for another account: "ana@example.com"`

  it("lists the active configuration first, then No configuration, then the rest sorted by name, marking one set up for another account", async () => {
    expect(await choicesOn(machine())).toEqual([
      row("default", "default (active)"),
      NONE,
      row("dev"),
      { ...row("other"), unavailable: ANA },
    ])
  })

  it("sorts the rest by name in byte order, whatever order the machine holds them in, and the active one first wherever it falls", async () => {
    const unsorted = machine({
      configurations: ["zeta", "default", "alpha10", "beta", "alpha-2", "alpha"].map((name) => ({
        name,
      })),
    })
    const sorted = ["alpha", "alpha-2", "alpha10", "beta", "default", "zeta"]
    for (const active of ["default", "beta", "zeta", "gone"]) {
      const rest = sorted.filter((name) => name !== active)
      expect(await choicesOn(unsorted, { CLOUDSDK_ACTIVE_CONFIG_NAME: active })).toEqual([
        ...(active === "gone" ? [] : [row(active, `${active} (active)`)]),
        NONE,
        ...rest.map((name) => row(name)),
      ])
    }
  })

  it("marks the active configuration too, when it is set up for another account", async () => {
    expect(await choicesOn(machine(), { CLOUDSDK_ACTIVE_CONFIG_NAME: "other" })).toEqual([
      { ...row("other", "other (active)"), unavailable: ANA },
      NONE,
      row("default"),
      row("dev"),
    ])
  })

  it("reads the active name trimmed as Rust's trim does: U+0085 removed, U+FEFF kept", async () => {
    expect(
      await choicesOn(machine(), { CLOUDSDK_ACTIVE_CONFIG_NAME: "\u0085other\u0085" }),
    ).toEqual([
      { ...row("other", "other (active)"), unavailable: ANA },
      NONE,
      row("default"),
      row("dev"),
    ])
    expect(await choicesOn(machine(), { CLOUDSDK_ACTIVE_CONFIG_NAME: "\ufeffother" })).toEqual([
      NONE,
      row("default"),
      row("dev"),
      { ...row("other"), unavailable: ANA },
    ])
  })

  it("lists No configuration first when the active configuration is gone, and marks none active", async () => {
    expect(await choicesOn(machine(), { CLOUDSDK_ACTIVE_CONFIG_NAME: "gone" })).toEqual([
      NONE,
      row("default"),
      row("dev"),
      { ...row("other"), unavailable: ANA },
    ])
  })

  it("reads an account of the same address in another case as the same account", async () => {
    const same = machine({
      configurations: [
        { name: "default", account: "FAKE-Gcloud@Example.COM" },
        { name: "dev", account: "ana@example.com" },
      ],
    })
    expect(await choicesOn(same)).toEqual([
      row("default", "default (active)"),
      NONE,
      { ...row("dev"), unavailable: ANA },
    ])
  })

  it("marks none when the credentials are a service account's, or tokeninfo can't say whose they are", async () => {
    for (const adc of [{ kind: "serviceAccount" }, { kind: "tokeninfoFails" }] as const)
      expect(await choicesOn(machine({ adc }))).toEqual([
        row("default", "default (active)"),
        NONE,
        row("dev"),
        row("other"),
      ])
  })

  it("gives each configuration's project, region and zone as its detail, cut to 96 bytes, and another account quoted, escaped and cut to 64 characters, as the plugin does", async () => {
    const on = machine({
      configurations: [
        { name: "a-none" },
        { name: "b-project", project: "acme" },
        { name: "c-region", region: "europe-west1" },
        { name: "d-zone", zone: "europe-west1-b" },
        { name: "e-all", project: "acme", region: "europe-west1", zone: "europe-west1-b" },
        { name: "f-fits", project: "p".repeat(88) },
        { name: "g-cut", project: "p".repeat(89) },
        { name: "h-dot", project: "p".repeat(84), region: "r" },
        { name: "i-64", account: `${"n".repeat(52)}@example.com` },
        { name: "j-65", account: `${"n".repeat(53)}@example.com` },
        { name: "k-odd", account: 'a"b\u202e@example.com' },
        { name: "l-control", region: "a\u001b\tb\u202e" },
      ],
    })
    const account = (quoted: string) => `Set up for another account: ${quoted}`
    expect(await choicesOn(on)).toEqual([
      NONE,
      row("a-none"),
      { ...row("b-project"), detail: "Project acme" },
      { ...row("c-region"), detail: "europe-west1" },
      { ...row("d-zone"), detail: "europe-west1-b" },
      { ...row("e-all"), detail: "Project acme · europe-west1 · europe-west1-b" },
      { ...row("f-fits"), detail: `Project ${"p".repeat(88)}` },
      { ...row("g-cut"), detail: `Project ${"p".repeat(85)}…` },
      { ...row("h-dot"), detail: `Project ${"p".repeat(84)} …` },
      { ...row("i-64"), unavailable: account(`"${"n".repeat(52)}@example.com"`) },
      { ...row("j-65"), unavailable: account(`"${"n".repeat(53)}@example.co…"`) },
      { ...row("k-odd"), unavailable: account(String.raw`"a\"b\u{202e}@example.com"`) },
      { ...row("l-control"), detail: "ab\u202e" },
    ])
  })

  it("gives the default machine's production all three texts, and refuses its sign-in naming both accounts", async () => {
    const [listed, refused] = await trusted(BLOCK, (s) =>
      Effect.gen(function* () {
        const form = yield* once(s, "google", "SignedOut")
        yield* act(s, "google", {
          _tag: "SignIn",
          method: "gcloud",
          fields: { configuration: Redacted.make("production") },
        })
        const after = yield* viewWhen(
          s,
          "google",
          asCredential,
          (v) => v.credential?._tag === "SignedOut" && "lastError" in v.credential,
        )
        return [
          offeredMethods(form).find((method) => method.name === "gcloud")?.fields[0],
          after.credential,
        ] as const
      }),
    )
    expect(listed).toMatchObject({
      choices: expect.arrayContaining([
        {
          value: "production",
          label: "production",
          detail: "Project fake-production · europe-west1",
          unavailable: 'Set up for another account: "ops@example.com"',
        },
      ]),
    })
    expect(refused).toMatchObject({
      lastError: {
        kind: "notSignedIn",
        message: expect.stringContaining(
          'set up for "ops@example.com", but the Application Default Credentials sign in as "fake-gcloud@example.com"',
        ),
      },
    })
  })
})

describe("the Google fake, reading a region or zone trimmed as Rust's trim does", () => {
  const rule =
    "up to 63 lower case letters, digits and hyphens, starting with a letter and ending with a letter or digit"
  const trimmed = (name: string) => [`\u0085${name}\u0085`, `${name}\u0085`, "\u0085"]
  const kept = (name: string) => [`\ufeff${name}`, `${name}\ufeff`, "\ufeff"]
  const SETTINGS = [
    ["defaultRegion", "us-central1", "region, such as us-central1"],
    ["defaultZone", "us-central1-a", "zone, such as us-central1-a"],
  ] as const
  const asSetting = (setting: string, value: string) =>
    onGoogleFake({ settings: { [setting]: value } }, (provider) =>
      Effect.as(provider.describe, "accepted"),
    )
  const asField = (region: string) =>
    onGoogleFake({}, (provider) =>
      Effect.gen(function* () {
        yield* provider.describe
        yield* Stream.runCollect(
          provider.signIn(
            "service_account",
            { key: Redacted.make(KEY), defaultRegion: Redacted.make(region) },
            { pins: {}, requirements: [] },
          ),
        )
        return "accepted"
      }),
    )
  const refusedField = `The defaultRegion field must be empty or a Google Cloud region, such as us-central1: ${rule}`

  it("takes a setting with U+0085 at either end, or alone, as the name or none", async () => {
    for (const [setting, name] of SETTINGS)
      for (const value of trimmed(name)) expect(await asSetting(setting, value)).toBe("accepted")
  })

  it("refuses a setting with U+FEFF at either end, or alone, as not a name", async () => {
    for (const [setting, name, what] of SETTINGS)
      for (const value of kept(name))
        expect(await asSetting(setting, value)).toBe(
          `settings.${setting} must be a Google Cloud ${what}: ${rule}`,
        )
  })

  it("takes a Default Region with U+0085 at either end, or alone, as the name or none", async () => {
    for (const value of trimmed("us-central1")) expect(await asField(value)).toBe("accepted")
  })

  it("refuses a Default Region with U+FEFF at either end, or alone, as not a name", async () => {
    for (const value of kept("us-central1")) expect(await asField(value)).toBe(refusedField)
  })
})

describe("the Google fake, reading the scopes a block requires as the plugin does", () => {
  const detectWith = (scopes: ReadonlyArray<string>) =>
    onGoogleFake({}, (provider) =>
      provider
        .detect([{ kind: "named", name: "adc" }], {
          pins: {},
          requirements: [{ kind: "scopes", scopes }],
        })
        .pipe(
          Effect.match({
            onFailure: (error) => ({ kind: error.kind, unmet: error.unmet }),
            onSuccess: (found) => (Option.isSome(found) ? found.value.source : "nothing"),
          }),
        ),
    )
  const EMAIL = "https://www.googleapis.com/auth/userinfo.email"

  it("splits an entry on white space, as the plugin does, and takes the login that holds each scope in it", async () => {
    expect(await detectWith([`openid ${EMAIL}`])).toBe("adc")
    // A tab, a line break and a no-break space are white space to Rust; an entry of only white space asks for none.
    expect(await detectWith([`openid\n\t${EMAIL}\u00a0`, " \u0085 "])).toBe("adc")
  })

  it("names only the scopes the login lacks, one by one, and keeps U+FEFF, which Rust's split leaves in a scope", async () => {
    expect(await detectWith([`openid ${ADMIN_SCOPE}`])).toEqual({
      kind: "requirementNotMet",
      unmet: [{ kind: "scopes", scopes: [ADMIN_SCOPE] }],
    })
    expect(await detectWith(["openid\ufeff"])).toEqual({
      kind: "requirementNotMet",
      unmet: [{ kind: "scopes", scopes: ["openid\ufeff"] }],
    })
  })
})

describe("the Google fake, refusing a setting it hasn't", () => {
  const hasNo = (names: string) =>
    `settings has no ${names}; this plugin's settings are defaultRegion and defaultZone`
  const notAnIdentifier = "(a name that is not an identifier)"
  const asSettings = (settings: Record<string, string>) =>
    onGoogleFake({ settings }, (provider) => Effect.as(provider.describe, "accepted"))

  it("names each, sorted by byte, and shows only an identifier of 64 bytes or fewer", async () => {
    expect(await asSettings({ zone: "a", cloud: "b" })).toBe(hasNo("cloud, zone"))
    // The plugin lists each name it can't show: a list, not a set.
    expect(await asSettings({ "a b": "x", "c d": "y", zone: "z" })).toBe(
      hasNo(`${notAnIdentifier}, ${notAnIdentifier}, zone`),
    )
    expect(await asSettings({ [`n${"_".repeat(63)}`]: "x", [`n${"_".repeat(64)}`]: "y" })).toBe(
      hasNo(`${notAnIdentifier}, n${"_".repeat(63)}`),
    )
  })

  it("shows the empty name, which is an identifier of no bytes", async () => {
    expect(await asSettings({ "": "x" })).toBe(hasNo(""))
  })
})

describe("the Google fake, reading a sign-in's fields trimmed as Rust's trim does", () => {
  const SERVICE_ACCOUNT = "fake-deployer@fake-project-prod.iam.gserviceaccount.com"
  const STALE = { environment: { CLOUDSDK_ACTIVE_CONFIG_NAME: "gone" } }
  const regionRequired: FakeScript = {
    ...GOOGLE_FAKE,
    methods: GOOGLE_FAKE.methods.map((method) => ({
      ...method,
      fields: method.fields.map((field) =>
        field.name === "defaultRegion" ? { ...field, required: true } : field,
      ),
    })),
  }

  it("reads a key of only U+0085 as absent, so the sign-in gives neither key nor key file", async () => {
    expect(await signedInWith("service_account", { key: "\u0085" })).toBe(
      "service_account needs key (the key's JSON) or keyFile (the key file's path).",
    )
  })

  it("uses a key with U+0085 at its ends without them", async () => {
    expect(await signedInWith("service_account", { key: `\u0085${KEY}\u0085` })).toMatchObject({
      principal: SERVICE_ACCOUNT,
    })
  })

  it("gives a run the Default Region without U+0085 at its ends", async () => {
    expect(
      await signedInWith("service_account", {
        key: KEY,
        defaultRegion: "\u0085europe-west1\u0085",
      }),
    ).toMatchObject({ region: "europe-west1" })
  })

  it("gives a run no region for a Default Region of only U+0085", async () => {
    expect(
      await signedInWith("service_account", { key: KEY, defaultRegion: "\u0085" }),
    ).toMatchObject({ principal: SERVICE_ACCOUNT, region: undefined })
  })

  it("reads a gcloud configuration of only U+0085 as none, so a stale active configuration warns", async () => {
    expect(await signedInWith("gcloud", { configuration: "\u0085" }, STALE)).toMatchObject({
      principal: "fake-adc@example.com",
      warnings: [
        `gcloud's active configuration "gone" doesn't exist, so this sign-in uses the Application Default Credentials with no configuration.`,
      ],
    })
  })

  it("takes a required field of only U+0085 as missing", async () => {
    expect(
      await signedInWith(
        "service_account",
        { key: KEY, defaultRegion: "\u0085" },
        { script: regionRequired },
      ),
    ).toBe("Default Region is required.")
  })

  it("reads a field of only U+FEFF as given: a key, a configuration that names one, a required field", async () => {
    expect(await signedInWith("service_account", { key: "\ufeff" })).toBe(
      "The token is not one the fake knows.",
    )
    expect(await signedInWith("gcloud", { configuration: "\ufeff" }, STALE)).toBe(
      "The configuration field must be a gcloud configuration name: up to 248 lower case letters, digits and hyphens, starting with a letter.",
    )
    expect(
      await signedInWith(
        "service_account",
        { key: KEY, defaultRegion: "\ufeff" },
        { script: regionRequired },
      ),
    ).toMatch(/^The defaultRegion field must be empty or a Google Cloud region/)
  })
})

const offeredMethods = (view: BlockView) => {
  const { credential } = asCredential(view)
  return credential?._tag === "SignedOut" ? credential.methods : []
}

describe("GoogleAuth's gcloud configuration, against the fake's machine", () => {
  const gcloudTab = (attributes = "") =>
    `<GoogleAuth id="google" title="Sign in to Google Cloud" defaultTab="gcloud" detectCredentials={false} ${attributes} />`

  const gcloudSignedIn = (
    fields: Record<string, string>,
    environment: Record<string, string> = {},
    attributes = "",
  ) =>
    trusted(
      gcloudTab(attributes),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "google", "SignedOut")
          yield* act(s, "google", {
            _tag: "SignIn",
            method: "gcloud",
            fields: Object.fromEntries(
              Object.entries(fields).map(([name, value]) => [name, Redacted.make(value)]),
            ),
          })
          const view = yield* viewWhen(
            s,
            "google",
            asCredential,
            (v) =>
              v.credential?._tag === "Ready" ||
              (v.credential?._tag === "SignedOut" && "lastError" in v.credential),
          )
          return {
            credential: view.credential,
            sent: s.calls().find((call) => call.method === "signIn")?.params["fields"],
          }
        }),
      environment,
    )

  it("signs in with an untouched field, a configuration the machine has, and none present and empty", async () => {
    for (const fields of [{}, { configuration: "default" }, { configuration: "" }]) {
      const signedIn = await gcloudSignedIn(fields)
      expect(signedIn.sent).toEqual(fields)
      expect(signedIn.credential).toMatchObject({
        _tag: "Ready",
        identity: { principal: "fake-gcloud@example.com" },
      })
    }
  })

  it("refuses a configuration a block names that the machine lacks, saying which and what the machine has", async () => {
    const named = await gcloudSignedIn({}, {}, 'gcloudConfiguration="prod"')
    expect(named.sent).toEqual({ configuration: "prod" })
    expect(named.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "invalidParams",
        message:
          "gcloud has no configuration prod; its configurations are default, dev, production",
      },
    })
    expect(
      (await gcloudSignedIn({}, {}, 'gcloudConfiguration="default"')).credential,
    ).toMatchObject({
      _tag: "Ready",
    })
  })

  it("refuses a name gcloud would not accept as the field's, one over 248 characters among them", async () => {
    const rule =
      "a gcloud configuration name: up to 248 lower case letters, digits and hyphens, starting with a letter"
    for (const name of ["Prod", "a".repeat(249)])
      expect((await gcloudSignedIn({ configuration: name })).credential).toMatchObject({
        _tag: "SignedOut",
        lastError: { kind: "invalidParams", message: `The configuration field must be ${rule}.` },
      })
    const longest = "a".repeat(248)
    expect((await gcloudSignedIn({ configuration: longest })).credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "invalidParams",
        message: `gcloud has no configuration ${longest}; its configurations are default, dev, production`,
      },
    })
  })
})

describe("GoogleAuth's title", () => {
  it("heads the block filled, as a shared title does, and what it reads neither holds up a sign-in nor starts one over", async () => {
    const seen = await trusted(
      [
        '<GoogleAuth id="google" title="Signed in for {{ .outputs.probe.PROJECT }}" detectCredentials={false} />',
        '<Probe id="probe" envFrom={["google"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const signedOut = yield* once(s, "google", "SignedOut")
          const before = (yield* s.client.GetSession({ session: s.session })).shown
          yield* signInWithKey(s, "google")
          yield* once(s, "google", "Ready")
          yield* ran(s, "probe")
          const after = yield* viewWhen(
            s,
            "google",
            asCredential,
            (view) => view.credential?._tag !== "Ready",
          )
          return {
            signedOut,
            before,
            after,
            shown: (yield* s.client.GetSession({ session: s.session })).shown,
            document: yield* s.document(),
            configures: s.calls().filter((call) => call.method === "configure").length,
          }
        }),
    )
    expect(seen.signedOut.status).toEqual({ _tag: "Idle" })
    const written = "Signed in for {{ .outputs.probe.PROJECT }}"
    expect(seen.document.blocks[0]).toMatchObject({ class: "credential", title: written })
    expect(seen.before).toEqual([{ index: 0, title: written }])
    const filled = "Signed in for fake-project-prod"
    expect(seen.shown).toEqual([{ index: 0, title: filled }])
    expect(seen.after.credential?._tag).toBe("Ready")
    expect(seen.configures).toBe(1)
  })
})

describe("GoogleAuth's suggests", () => {
  it("offers its projects with the current one's id and name, each project's regions and each region's zones with the current one's id, and the account signed in", () => {
    expect(googleAuth.suggests?.(props({}))).toEqual({
      principal: "CLOUDSDK_CORE_ACCOUNT",
      lists: {
        project: {
          from: "targets",
          current: { id: "GOOGLE_CLOUD_PROJECT", name: "GOOGLE_CLOUD_PROJECT_NAME" },
        },
        region: { from: "choices", under: "project", current: { id: "GOOGLE_CLOUD_REGION" } },
        zone: { from: "choices", under: "region", current: { id: "CLOUDSDK_COMPUTE_ZONE" } },
      },
    })
  })
})

describe("a source `detectCredentials` doesn't know", () => {
  it.each(["nope", 5, null, { foo: 1 }])("is refused with every form it takes: %j", (source) => {
    expect(() => props({ detectCredentials: [source] })).toThrow(
      'Expected "env", "adc", "gcloud", { env: { prefix: "PROD_" } } or { block: "some-id" }',
    )
  })
})

describe("GoogleAuth, on a source block that doesn't declare a login's outputs", () => {
  const DECLARING = {
    ...REGISTRY,
    Run: defineTask({ ...TOY_REGISTRY.Run, outputsProp: () => "outputs" }),
  }
  const errorsFor = (outputs: ReadonlyArray<string>) =>
    configErrors(
      parseRunbook(
        [
          `<Run id="keys" command="keys" outputs={${JSON.stringify(outputs)}} />`,
          '<GoogleAuth title="t" id="google" detectCredentials={[{ block: "keys" }]} />',
        ].join("\n\n"),
        DECLARING,
        { file: RUNBOOK, appVersion: "0.31.0" },
      ),
    ).map(({ code, location, message }) => [code, location.prop, message])

  it("is an error that names what to declare, and leaves the other ways to the docs", () => {
    expect(errorsFor(["GOOGLE_CLOUD_PROJECT"])).toStrictEqual([
      [
        "undeclaredOutput",
        "detectCredentials",
        '<Run id="keys"> doesn\'t declare `GOOGLE_APPLICATION_CREDENTIALS`, which <GoogleAuth id="google"> needs to sign in. It declares: `GOOGLE_CLOUD_PROJECT`. To declare it, write `outputs={["GOOGLE_CLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS"]}` on <Run id="keys">. The docs page of <GoogleAuth> lists the other outputs it can sign in with.',
      ],
    ])
  })

  it.each([
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CREDENTIALS",
    "GOOGLE_OAUTH_ACCESS_TOKEN",
    "CLOUDSDK_AUTH_ACCESS_TOKEN",
  ])("takes %s alone", (output) => {
    expect(errorsFor([output])).toStrictEqual([])
  })
})
