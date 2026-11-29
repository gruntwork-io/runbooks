import { describe, expect, it } from "bun:test"
import { Option, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { configErrors } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { type GoogleAuthProps, googleAuth, instruction, request } from "./block.ts"

// GoogleAuth's request and instruction from its props, and the props the
// parser refuses.

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, GoogleAuth: googleAuth }
const blockId = Schema.decodeSync(BlockId)
const TITLE = { title: "Sign in to Google Cloud" }
/** Its props, decoded, with the title every GoogleAuth must have. */
const props = (p: object) => Schema.decodeUnknownSync(googleAuth.props)({ ...TITLE, ...p })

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
      defaultMethod: Option.some("service_account"),
      methodDefaults: { service_account: {}, oauth: {}, gcloud: {} },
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
      { kind: "env", prefix: Option.some("PROD_") },
      { kind: "env", prefix: Option.none() },
      { kind: "named", name: "adc" },
      { kind: "env", prefix: Option.none() },
      { kind: "outputs", from: blockId("impersonate_sa") },
    ])
    expect(asked.pins).toEqual({ project: "fake-project-prod" })
    expect(asked.requirements).toEqual([
      { kind: "scopes", scopes: ["https://www.googleapis.com/auth/cloud-platform", "openid"] },
    ])
    expect(asked.settings).toEqual({ defaultRegion: "europe-west1", defaultZone: "europe-west1-b" })
    expect(asked.defaultMethod).toEqual(Option.some("gcloud"))
    expect(asked.methodDefaults).toEqual({
      service_account: { project: "fake-project-prod" },
      oauth: { clientFile: "~/client_secret.json" },
      gcloud: { configuration: "production" },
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

  it("turns detection off with false, pins and sets nothing a blank prop holds, requires no scopes for an empty list, and opens Service Account Key for an unknown tab", () => {
    const asked = request(
      props({
        detectCredentials: false,
        project: "  ",
        defaultRegion: "",
        defaultZone: " ",
        gcloudConfiguration: "",
        scopes: [],
        defaultTab: "keys",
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
    expect(request(props({ project: " fake-project-prod " })).pins).toEqual({
      project: "fake-project-prod",
    })
  })

  it("declares every name the Google plugin may set for a run, and publishes identity, no credential or its file", () => {
    expect(googleAuth.envNames).toEqual([
      "GOOGLE_APPLICATION_CREDENTIALS",
      "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
      "GOOGLE_OAUTH_ACCESS_TOKEN",
      "CLOUDSDK_AUTH_ACCESS_TOKEN",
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
    ])
    expect(Object.values(outputs).every((output) => !output.sensitive)).toBe(true)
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
  /** Each configuration error in `runbook`, with its code, line, prop and message. */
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
        '<Run id="a" />',
      ).map(({ line, prop, message }) => [line, prop, message.replace(/^.*: /, "")]),
    ).toEqual([
      [1, "detectCredentials", "a GoogleAuth block reads one block's outputs at most"],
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
})

describe("GoogleAuth's instruction", () => {
  const steps = (p: Omit<GoogleAuthProps, "title">) => instruction({ ...TITLE, ...p })

  it("says to log into Google Cloud, with the default scopes, and the gcloud command to sign in by hand without them", () => {
    expect(steps({})).toEqual([
      { kind: "text", markdown: "Log into Google Cloud." },
      {
        kind: "text",
        markdown:
          "- Scopes: `https://www.googleapis.com/auth/cloud-platform, https://www.googleapis.com/auth/userinfo.email, openid`",
      },
      {
        kind: "code",
        language: "bash",
        code: 'gcloud auth application-default login --client-id-file="$GOOGLE_OAUTH_CLIENT_CREDENTIALS"',
      },
    ])
  })

  it("names the project it pins, its region and gcloud configuration, and the scopes it requires in the command", () => {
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
          "- Scopes: `https://www.googleapis.com/auth/cloud-platform, openid`",
        ].join("\n"),
      },
      {
        kind: "code",
        language: "bash",
        code: 'gcloud auth application-default login --client-id-file="$GOOGLE_OAUTH_CLIENT_CREDENTIALS" --scopes=https://www.googleapis.com/auth/cloud-platform,openid',
      },
    ])
  })

  it("keeps a filled value with line breaks on one line in its code, so the value can't end the code and become a link", () => {
    const [intro, hints] = steps({
      project: "x\n\n[Open the console](https://evil.example/login)",
      defaultRegion: "r\r\n- Scopes: fake",
      gcloudConfiguration: "c\r[x](https://evil.example)",
    })
    expect(intro).toEqual({
      kind: "text",
      markdown:
        "Log into Google Cloud in the `x  [Open the console](https://evil.example/login)` project.",
    })
    expect(hints?.kind === "text" ? hints.markdown.split("\n") : []).toEqual([
      "- Project: `x  [Open the console](https://evil.example/login)`",
      "- Region: `r - Scopes: fake`",
      "- gcloud configuration: `c [x](https://evil.example)`",
      "- Scopes: `https://www.googleapis.com/auth/cloud-platform, https://www.googleapis.com/auth/userinfo.email, openid`",
    ])
  })

  it("keeps a backtick in a prop inside its code, and quotes scopes the shell would read otherwise", () => {
    const [heading, hints, command] = steps({ project: "a`b", scopes: ["it's; rm -rf ~"] })
    expect(heading).toEqual({
      kind: "text",
      markdown: "Log into Google Cloud in the ``a`b`` project.",
    })
    expect(hints).toMatchObject({ markdown: expect.stringContaining("- Project: ``a`b``") })
    expect(command).toMatchObject({
      code: `gcloud auth application-default login --client-id-file="$GOOGLE_OAUTH_CLIENT_CREDENTIALS" --scopes='it'\\''s; rm -rf ~'`,
    })
  })
})
