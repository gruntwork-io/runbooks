import { describe, expect, it } from "bun:test"
import { Option, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { configErrors } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { type AzureAuthProps, azureAuth, instruction, request } from "./block.ts"

// AzureAuth's request and instruction from its props, and the props the
// parser refuses.

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, AzureAuth: azureAuth }
const blockId = Schema.decodeSync(BlockId)
const TITLE = { title: "Sign in to Azure" }
/** Its props, decoded, with the title every AzureAuth must have. */
const props = (p: object) => Schema.decodeUnknownSync(azureAuth.props)({ ...TITLE, ...p })

const TENANT = "00000000-0000-0000-0000-00000000000a"

describe("AzureAuth's request", () => {
  it("looks in the environment, then the az login, and opens Azure CLI, with no props but its title", () => {
    expect(request(props({}))).toEqual({
      detect: [
        { kind: "env", prefix: Option.none() },
        { kind: "named", name: "cli" },
      ],
      pins: {},
      requirements: [],
      settings: {},
      defaultMethod: Option.some("cli"),
      methodDefaults: { cli: {}, device_code: {}, service_principal: {} },
    })
  })

  it("maps each prop: sources in order, the tenant and subscription pins, the roles, the tab and each tab's tenant", () => {
    const asked = request(
      props({
        detectCredentials: [
          "cli",
          { env: { prefix: "CI_" } },
          { env: {} },
          "env",
          { block: "create-sp" },
        ],
        tenantId: TENANT,
        subscriptionId: "Management",
        requiredRoles: [
          { role: "User Access Administrator", scope: "/" },
          { role: "Owner", scope: "subscription" },
          { role: "Reader" },
        ],
        defaultTab: "service_principal",
      }),
    )
    expect(asked.detect).toEqual([
      { kind: "named", name: "cli" },
      { kind: "env", prefix: Option.some("CI_") },
      { kind: "env", prefix: Option.none() },
      { kind: "env", prefix: Option.none() },
      { kind: "outputs", from: blockId("create_sp") },
    ])
    expect(asked.pins).toEqual({ tenant: TENANT, subscription: "Management" })
    expect(asked.requirements).toEqual([
      {
        kind: "roles",
        roles: [
          { role: "User Access Administrator", scope: "/" },
          { role: "Owner", scope: "subscription" },
          { role: "Reader" },
        ],
      },
    ])
    expect(asked.settings).toEqual({})
    expect(asked.defaultMethod).toEqual(Option.some("service_principal"))
    expect(asked.methodDefaults).toEqual({
      cli: { tenantId: TENANT },
      device_code: { tenantId: TENANT },
      service_principal: { tenantId: TENANT },
    })
  })

  it("opens each tab defaultTab names", () => {
    for (const tab of ["cli", "device_code", "service_principal"])
      expect(request(props({ defaultTab: tab })).defaultMethod).toEqual(Option.some(tab))
  })

  it("turns detection off with false, pins nothing a blank prop holds, requires no role with no name or for an empty list, and opens Azure CLI for an unknown tab", () => {
    const asked = request(
      props({
        detectCredentials: false,
        tenantId: "  ",
        subscriptionId: "",
        requiredRoles: [{ role: " ", scope: "/" }, { role: "" }],
        defaultTab: "browser",
      }),
    )
    expect(asked.detect).toEqual([])
    expect(asked.pins).toEqual({})
    expect(asked.requirements).toEqual([])
    expect(asked.defaultMethod).toEqual(Option.some("cli"))
    expect(asked.methodDefaults).toEqual({ cli: {}, device_code: {}, service_principal: {} })
    expect(request(props({ requiredRoles: [] })).requirements).toEqual([])
  })

  it("trims the tenant, the subscription and each role it sends, and drops a blank scope, which the plugin reads as the subscription", () => {
    const asked = request(
      props({
        tenantId: " contoso.onmicrosoft.com ",
        subscriptionId: " Management ",
        requiredRoles: [
          { role: " Owner ", scope: "  " },
          { role: "Reader", scope: " / " },
        ],
      }),
    )
    expect(asked.pins).toEqual({ tenant: "contoso.onmicrosoft.com", subscription: "Management" })
    expect(asked.requirements).toEqual([
      { kind: "roles", roles: [{ role: "Owner" }, { role: "Reader", scope: "/" }] },
    ])
    expect(asked.methodDefaults["cli"]).toEqual({ tenantId: "contoso.onmicrosoft.com" })
  })

  it("declares every name the Azure plugin it pins may set for a run, and publishes identity, no credential or its folder", () => {
    expect(azureAuth.envNames).toEqual([
      "AZURE_CONFIG_DIR",
      "AZURE_EXTENSION_DIR",
      "AZURE_TENANT_ID",
      "AZURE_SUBSCRIPTION_ID",
      "ARM_TENANT_ID",
      "ARM_SUBSCRIPTION_ID",
      "ARM_USE_CLI",
      "ARM_CLIENT_ID",
      "ARM_CLIENT_SECRET",
      "ARM_CLIENT_CERTIFICATE_PATH",
      "AZURE_CLIENT_ID",
      "AZURE_CLIENT_SECRET",
      "AZURE_CLIENT_CERTIFICATE_PATH",
      "AZURE_AUTH_TYPE",
      "AZURE_PRINCIPAL_NAME",
      "AZURE_PRINCIPAL_OBJECT_ID",
      "AZURE_PRINCIPAL_TYPE",
      "AZURE_TENANT_NAME",
      "AZURE_SUBSCRIPTION_NAME",
    ])
    const outputs = azureAuth.outputs(props({}))
    expect(Object.keys(outputs)).toEqual([
      "AZURE_TENANT_ID",
      "ARM_TENANT_ID",
      "AZURE_TENANT_NAME",
      "AZURE_SUBSCRIPTION_ID",
      "ARM_SUBSCRIPTION_ID",
      "AZURE_SUBSCRIPTION_NAME",
      "ARM_CLIENT_ID",
      "AZURE_CLIENT_ID",
      "AZURE_PRINCIPAL_NAME",
      "AZURE_PRINCIPAL_OBJECT_ID",
      "AZURE_PRINCIPAL_TYPE",
      "AZURE_AUTH_TYPE",
    ])
    expect(Object.values(outputs).every((output) => !output.sensitive)).toBe(true)
  })

  it("names the block a source reads, for the parser, and only that one", () => {
    const reference = azureAuth.references.detectCredentials
    if (reference === undefined || typeof reference === "string") throw new Error("not nested")
    expect(reference.capability).toBe("run")
    const idsOf = (detectCredentials: unknown) => {
      const sources = props({ detectCredentials }).detectCredentials
      return sources === undefined ? undefined : reference.ids(sources)
    }
    expect(idsOf(false)).toEqual([])
    expect(idsOf(["env", "cli", { env: { prefix: "CI_" } }])).toEqual([])
    expect(idsOf(["cli", { block: "create_sp" }, "env"])).toEqual([blockId("create_sp")])
  })
})

describe("AzureAuth's props, as the parser reports them", () => {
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
        '<AzureAuth id="untitled" />',
        '<AzureAuth id="blank" title="  " />',
        '<AzureAuth id="fine" title="Sign in" />',
      ),
    ).toEqual([
      {
        code: "badProp",
        line: 1,
        prop: "title",
        message: "<AzureAuth> needs the `title` prop.",
      },
      {
        code: "badProp",
        line: 3,
        prop: "title",
        message:
          'the `title` prop of <AzureAuth>: it holds no text: name it, such as title="Sign in to Azure"',
      },
    ])
  })

  it("refuses a prefix the plugin can't read, at its line, and takes each it reads", () => {
    const bad = ["CI", "_CI_", "2CI_", "ci_", "C-I_", ""]
    const good = ["CI_", "A_", "PROD2_X_"]
    const errors = errorsIn(
      ...[...bad, ...good].map(
        (prefix, at) =>
          `<AzureAuth id="b${at}" title="t" detectCredentials={["env", { env: { prefix: "${prefix}" } }]} />`,
      ),
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual(
      bad.map((_, at) => [1 + 2 * at, "detectCredentials"]),
    )
    for (const { message } of errors)
      expect(message).toContain(
        "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as CI_",
      )
  })

  it("refuses a source it doesn't know, and roles that aren't a list of named roles, each at its prop and line", () => {
    expect(
      errorsIn(
        '<AzureAuth id="as_text" title="t" requiredRoles="Owner" />',
        '<AzureAuth id="adc" title="t" detectCredentials={["adc"]} />',
        '<AzureAuth id="unnamed" title="t" requiredRoles={[{ scope: "/" }]} />',
        '<AzureAuth id="fine" title="t" detectCredentials={[{ block: "a" }, "env", "cli"]} requiredRoles={[{ role: "Owner" }]} />',
        '<Run id="a" />',
      ).map(({ line, prop }) => [line, prop]),
    ).toEqual([
      [1, "requiredRoles"],
      [3, "detectCredentials"],
      [5, "requiredRoles"],
    ])
  })

  it("refuses a second block source at detectCredentials", () => {
    expect(
      errorsIn(
        '<AzureAuth id="two" title="t" detectCredentials={[{ block: "a" }, { block: "b" }]} />',
        '<Run id="a" />',
        '<Run id="b" />',
      ),
    ).toEqual([
      {
        code: "badProp",
        line: 1,
        prop: "detectCredentials",
        message: expect.stringContaining(
          "it names more than one block: an AzureAuth block reads one block's outputs at most",
        ),
      },
    ])
  })
})

describe("AzureAuth's instruction", () => {
  const steps = (p: Omit<AzureAuthProps, "title">) => instruction({ ...TITLE, ...p })

  it("says to sign in to Azure, with nothing else when it pins and requires nothing", () => {
    expect(steps({})).toEqual([{ kind: "text", markdown: "Sign in to Azure." }])
  })

  it("names the tenant it pins in its heading, then the tenant, the subscription and each role it requires, at its scope or the subscription", () => {
    expect(
      steps({
        tenantId: "contoso.onmicrosoft.com",
        subscriptionId: "Management",
        requiredRoles: [{ role: "User Access Administrator", scope: "/" }, { role: "Owner" }],
      }),
    ).toEqual([
      { kind: "text", markdown: "Sign in to Azure in tenant `contoso.onmicrosoft.com`." },
      {
        kind: "text",
        markdown: [
          "- Tenant: `contoso.onmicrosoft.com`",
          "- Subscription: `Management`",
          "- Required role: `User Access Administrator at /`",
          "- Required role: `Owner at subscription`",
        ].join("\n"),
      },
    ])
  })

  it("leaves out what a blank prop holds", () => {
    expect(steps({ tenantId: " ", subscriptionId: "", requiredRoles: [{ role: "" }] })).toEqual([
      { kind: "text", markdown: "Sign in to Azure." },
    ])
  })

  it("keeps a filled value with line breaks or backticks inside its code, so the value can't end the code and become a link", () => {
    const [heading, hints] = steps({
      tenantId: "x\n\n[Open the portal](https://evil.example/login)",
      subscriptionId: "a`b",
      requiredRoles: [{ role: "Owner\r\n- Tenant: fake", scope: "/" }],
    })
    expect(heading).toEqual({
      kind: "text",
      markdown: "Sign in to Azure in tenant `x  [Open the portal](https://evil.example/login)`.",
    })
    expect(hints?.kind === "text" ? hints.markdown.split("\n") : []).toEqual([
      "- Tenant: `x  [Open the portal](https://evil.example/login)`",
      "- Subscription: ``a`b``",
      "- Required role: `Owner - Tenant: fake at /`",
    ])
  })
})
