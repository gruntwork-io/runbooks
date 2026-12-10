import { describe, expect, it } from "bun:test"
import { inspect } from "node:util"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  CredentialError,
  defineTask,
  endWithExitCode,
  MAX_REACH_ROLES,
  reachIdIssue,
  roleEnvName,
} from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ReachRow } from "@runbooks/core/credential/lifecycle"
import { type FakeScript, fakeCredentialPlugin } from "@runbooks/core/credential/fake"
import { MAX_REACH_IDS, pluginCredentialProviders } from "@runbooks/core/credential/plugin"
import {
  type CredentialProvider,
  CredentialProviders,
  IdentityKind,
} from "@runbooks/core/credential/provider"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { azureTenantsNeeds, azureTenantsProp } from "@runbooks/core/domain/exec/scriptTask"
import { memoryPluginProcess } from "@runbooks/core/plugin/memory"
import type {
  BlockView,
  DocumentView,
  EngineClient,
  EventEnvelope,
  SessionId,
} from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential, asTask, statusOf } from "@runbooks/core/test-utils/views"
import { type AzureAuthProps, azureAuth, instruction, request, tenantIdProblem } from "./block.ts"
import {
  AZURE_FAKE,
  CI_CLIENT_ID,
  CLIENT_ID,
  CONTOSO,
  FABRIKAM,
  FABRIKAM_PROD,
  FEDERATED_TOKEN,
  MANAGEMENT,
  SECRET,
  WORKLOAD,
} from "./fake.ts"

// AzureAuth's request and instruction from its props, and the props the
// parser refuses; then the block through the engine against the fake
// Azure provider, as a window drives it: the real parser and session,
// over an in-memory file system, with each call the engine makes of the
// provider recorded.

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, AzureAuth: azureAuth }

const blockId = Schema.decodeSync(BlockId)
/** A tenant's name in a list, as the plugin writes it with Azure's display name and domain: both, with a dot between. */
const CONTOSO_NAME = "Fake Contoso · fakecontoso.onmicrosoft.com"
const FABRIKAM_NAME = "Fake Fabrikam · fakefabrikam.onmicrosoft.com"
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
      methods: Option.none(),
      defaultMethod: Option.some("cli"),
      methodDefaults: { cli: {}, device_code: {}, service_principal: {} },
      methodLooks: expect.any(Object),
      levelFields: { tenant: "tenantId" },
      offersChange: true,
      changeFixedFor: { tenant: ["servicePrincipal"] },
    })
  })

  it("names each method's button in today's words, Authenticate where it gives none", () => {
    const looks = request(props({})).methodLooks ?? {}
    expect(
      Object.fromEntries(Object.entries(looks).map(([method, look]) => [method, look.submit])),
    ).toEqual({
      cli: "Sign in with browser",
      device_code: "Get a device code",
      service_principal: "Sign in",
    })
  })

  it("draws each tab with today's icon, and the two that sign in in a browser with a line saying how", () => {
    const drawn = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(
        Object.entries(looks ?? {}).map(([method, look]) => [
          method,
          [look.icon, look.description],
        ]),
      )
    expect(drawn(request(props({})).methodLooks)).toEqual({
      cli: [
        "terminal",
        "Signs in with az login, which opens your browser. The sign-in stays with this block and doesn't change your own az login.",
      ],
      device_code: [
        "smartphone",
        "For a remote or headless machine: open the sign-in page on any device and enter the code shown here.",
      ],
      service_principal: ["key-round", undefined],
    })
  })

  it("gives each tab's Tenant ID, and the service principal's fields, today's placeholders and help", () => {
    const fieldsOf = (looks: ReturnType<typeof request>["methodLooks"]) =>
      Object.fromEntries(Object.entries(looks ?? {}).map(([method, look]) => [method, look.fields]))
    const tenant = {
      tenantId: {
        placeholder: "00000000-0000-0000-0000-000000000000 or contoso.onmicrosoft.com",
        help: "Guest in another organization's tenant? Enter that tenant to sign in to it directly.",
      },
    }
    expect(fieldsOf(request(props({})).methodLooks)).toEqual({
      cli: tenant,
      device_code: tenant,
      service_principal: {
        clientId: { placeholder: "00000000-0000-0000-0000-000000000000" },
        ...tenant,
        clientCertificatePath: {
          placeholder: "/path/to/service-principal.pem",
          browse: { kind: "file" },
          help: "A PEM file with the private key and certificate, as `az login --certificate` takes.",
        },
      },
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

  it("offers the methods it lists, in its order, opening on its defaultTab or else the first, and looks for the az login only while it offers Azure CLI", () => {
    expect(request(props({ methods: ["cli", "device_code"] }))).toMatchObject({
      methods: Option.some(["cli", "device_code"]),
      defaultMethod: Option.some("cli"),
      detect: [
        { kind: "env", prefix: Option.none() },
        { kind: "named", name: "cli" },
      ],
    })
    const noCli = request(
      props({ methods: ["service_principal", "device_code"], defaultTab: "device_code" }),
    )
    expect(noCli.methods).toEqual(Option.some(["service_principal", "device_code"]))
    expect(noCli.defaultMethod).toEqual(Option.some("device_code"))
    expect(noCli.detect).toEqual([{ kind: "env", prefix: Option.none() }])
    expect(request(props({ methods: ["device_code"] })).defaultMethod).toEqual(
      Option.some("device_code"),
    )
  })

  it("refuses a defaultTab that names no method, naming each it can, and takes one that reads a value", () => {
    expect(() => props({ defaultTab: "browser" })).toThrow(
      'it is "cli" (Azure CLI), "device_code" (Device Code) or "service_principal" (Service Principal): the method the block opens on',
    )
    expect(props({ defaultTab: "{{ .inputs.Tab }}" }).defaultTab).toBe("{{ .inputs.Tab }}")
  })

  it("sends the cloud it names as the plugin's cloud setting, trimmed, and none for a blank cloud or none", () => {
    expect(request(props({ cloud: "usgovernment" })).settings).toEqual({ cloud: "usgovernment" })
    expect(request(props({ cloud: " public " })).settings).toEqual({ cloud: "public" })
    expect(request(props({ cloud: "  " })).settings).toEqual({})
    expect(request(props({})).settings).toEqual({})
  })

  it("refuses a cloud other than public or usgovernment, and takes one that reads a value", () => {
    for (const cloud of ["gov", "AzureUSGovernment", "USGovernment", "china"])
      expect(() => props({ cloud })).toThrow(
        'it is "public" or "usgovernment": the Azure cloud the block signs in to',
      )
    expect(props({ cloud: "{{ .inputs.Cloud }}" }).cloud).toBe("{{ .inputs.Cloud }}")
  })

  it("turns detection off with false, pins nothing a blank prop holds, requires no role with no name or for an empty list, and opens Azure CLI with no tab", () => {
    const asked = request(
      props({
        detectCredentials: false,
        tenantId: "  ",
        subscriptionId: "",
        requiredRoles: [{ role: " ", scope: "/" }, { role: "" }],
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

  // The plugin reads a value with Rust's trim: U+0085 at an end goes, and U+FEFF stays.
  it("trims each prop as Rust's trim does, as the plugin reads it: U+0085 at an end goes and U+FEFF stays", () => {
    const asked = request(
      props({
        tenantId: "\u0085contoso.onmicrosoft.com\u0085",
        subscriptionId: "\ufeffManagement",
        requiredRoles: [
          { role: "\u0085Owner\u0085", scope: "\ufeff/" },
          { role: "Reader", scope: "\u0085" },
        ],
        cloud: "\u0085usgovernment\u0085",
      }),
    )
    expect(asked.pins).toEqual({
      tenant: "contoso.onmicrosoft.com",
      subscription: "\ufeffManagement",
    })
    expect(asked.requirements).toEqual([
      { kind: "roles", roles: [{ role: "Owner", scope: "\ufeff/" }, { role: "Reader" }] },
    ])
    expect(asked.settings).toEqual({ cloud: "usgovernment" })
  })

  it("refuses a cloud with U+FEFF at an end, which the plugin does not trim", () => {
    expect(() => props({ cloud: "\ufeffpublic" })).toThrow(
      'it is "public" or "usgovernment": the Azure cloud the block signs in to',
    )
  })

  it("declares every name the Azure plugin may set for a run, a federated token's too, and publishes identity, no credential or its folder", () => {
    expect(azureAuth.envNames).toEqual([
      "AZURE_CONFIG_DIR",
      "AZURE_EXTENSION_DIR",
      "AZURE_TENANT_ID",
      "AZURE_SUBSCRIPTION_ID",
      "ARM_TENANT_ID",
      "ARM_SUBSCRIPTION_ID",
      "ARM_USE_CLI",
      "ARM_ENVIRONMENT",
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
      "ARM_USE_OIDC",
      "ARM_OIDC_TOKEN",
      "ARM_OIDC_TOKEN_FILE_PATH",
      "AZURE_FEDERATED_TOKEN_FILE",
      "ARM_OIDC_REQUEST_URL",
      "ARM_OIDC_REQUEST_TOKEN",
    ])
    const outputs = azureAuth.outputs(props({}))
    expect(Object.keys(outputs)).toEqual([
      "AZURE_TENANT_ID",
      "ARM_TENANT_ID",
      "AZURE_TENANT_NAME",
      "AZURE_SUBSCRIPTION_ID",
      "ARM_SUBSCRIPTION_ID",
      "AZURE_SUBSCRIPTION_NAME",
      "ARM_ENVIRONMENT",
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

  it("refuses methods that list none or name no method, a defaultTab they leave out, and the az login when they leave out Azure CLI, each at its prop", () => {
    const ALL =
      '"cli" (Azure CLI), "device_code" (Device Code) or "service_principal" (Service Principal)'
    expect(
      errorsIn(
        '<AzureAuth id="none" title="t" methods={[]} />',
        '<AzureAuth id="unknown" title="t" methods={["device_code", "browser"]} />',
        '<AzureAuth id="tab" title="t" methods={["service_principal"]} defaultTab="cli" detectCredentials={["env", "cli"]} />',
        '<AzureAuth id="fine" title="t" methods={["cli"]} detectCredentials={["cli"]} />',
      ).map(({ line, prop, message }) => [line, prop, message.replace(/^.*?: /, "")]),
    ).toEqual([
      [1, "methods", `it lists no method: list one or more of ${ALL}`],
      [
        3,
        "methods",
        `it names "browser", which the block has no method for: its methods are ${ALL}`,
      ],
      [
        5,
        "defaultTab",
        'it is "cli", which methods leaves out: it is "service_principal" (Service Principal), or methods names "cli" too',
      ],
      [
        5,
        "detectCredentials",
        '"cli" finds a login for Azure CLI, which methods leaves out: take it out, or add "cli" to methods',
      ],
    ])
  })

  it("refuses a cloud it can't sign in to, at its prop and line, naming the two it can", () => {
    expect(
      errorsIn(
        '<AzureAuth id="gov" title="t" cloud="gov" />',
        '<AzureAuth id="fine" title="t" cloud="usgovernment" />',
        '<AzureAuth id="later" title="t" cloud="{{ .inputs.Cloud }}" />',
      ),
    ).toEqual([
      {
        code: "badProp",
        line: 1,
        prop: "cloud",
        message: expect.stringContaining(
          'it is "public" or "usgovernment": the Azure cloud the block signs in to',
        ),
      },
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

describe("what AzureAuth takes for a tenant's id", () => {
  it("takes a tenant ID, or a domain name in any case, and nothing else", () => {
    for (const id of [
      FABRIKAM,
      FABRIKAM.toUpperCase(),
      "contoso.onmicrosoft.com",
      "Contoso.OnMicrosoft.com",
      "a-b.c1.example",
    ])
      expect(tenantIdProblem(id)).toBeUndefined()
    for (const id of [
      "--help",
      "-x.com",
      "x-.com",
      "contoso",
      "contoso..com",
      ".contoso.com",
      "contoso.com.",
      "contoso.com extra",
      "../etc/passwd",
      "a/b.com",
      `${FABRIKAM}-x`,
      "00000000-0000-0000-0000-0000000fab0",
      "\u202econtoso.com",
      "contoso.com\n",
      `${"a".repeat(64)}.com`,
    ])
      expect(tenantIdProblem(id)).toContain("tenant ID or a domain name")
  })

  it("takes no id of more than 256 characters or with a control character, whatever the provider takes, and says which", () => {
    expect(reachIdIssue("x".repeat(256))).toBeUndefined()
    expect(reachIdIssue("x".repeat(257))).toContain("257 characters")
    for (const [id, code] of [
      ["a\u0000b", "U+0000"],
      ["a\nb", "U+000A"],
      ["a\u007fb", "U+007F"],
      ["a\u0085b", "U+0085"],
      ["a\u2028b", "U+2028"],
    ] as const)
      expect(reachIdIssue(id)).toContain(code)
  })

  it("counts an id's characters as the plugin does, by code point: 256 emoji are 256 characters", () => {
    expect(reachIdIssue("\u{1F600}".repeat(256))).toBeUndefined()
    expect(reachIdIssue("\u{1F600}".repeat(257))).toContain("257 characters")
  })
})

describe("AzureAuth's tenants", () => {
  const errorsIn = (...blocks: ReadonlyArray<string>) =>
    configErrors(
      parseRunbook(blocks.join("\n\n"), REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" }),
    ).map((error) => ({
      code: error.code,
      line: error.location.span.start.line,
      prop: error.location.prop,
      message: error.message,
    }))

  it("lists the roles it names, as written, and the variable each sets", () => {
    const roles = [
      { role: "landing zone" },
      {
        role: "billing",
        id: "{{ .outputs.pick.BillingTenantId }}",
        optional: true,
        when: "creating subscriptions",
        label: "Billing tenant",
      },
    ]
    const block = props({ tenants: roles })
    const reach = azureAuth.reach
    expect(reach?.roles(block)).toEqual(roles)
    expect(reach?.level).toBe("tenant")
    expect(
      reach === undefined ? [] : reach.roles(block).map((r) => roleEnvName(reach.env, r.role)),
    ).toEqual(["AZURE_TENANT_LANDING_ZONE", "AZURE_TENANT_BILLING"])
    expect(azureAuth.reach?.roles(props({}))).toEqual([])
  })

  it("refuses a role that would set a variable the block sets itself, or one another role sets, or one with no name, each at its prop and line", () => {
    const errors = errorsIn(
      '<AzureAuth id="reserved" title="t" tenants={[{ role: "id" }, { role: "Name" }]} />',
      '<AzureAuth id="twice" title="t" tenants={[{ role: "landing zone" }, { role: "Landing-Zone" }]} />',
      '<AzureAuth id="unnamed" title="t" tenants={[{ role: "  " }, { role: "!!" }]} />',
      '<AzureAuth id="fine" title="t" tenants={[{ role: "landing zone" }, { role: "billing" }]} />',
    )
    expect(errors.map(({ code, line, prop }) => [code, line, prop])).toEqual([
      ["badProp", 1, "tenants"],
      ["badProp", 3, "tenants"],
      ["badProp", 5, "tenants"],
    ])
    const messages = errors.map(({ message }) => message).join("\n")
    expect(messages).toContain("AZURE_TENANT_ID")
    expect(messages).toContain("AZURE_TENANT_NAME")
    expect(messages).toContain("AZURE_TENANT_LANDING_ZONE")
  })

  it("refuses a role's name, label or when past a line, each naming its role, and takes an id however it is written: the row says when it is no tenant", () => {
    const text = (length: number) => "x".repeat(length)
    const errors = errorsIn(
      `<AzureAuth id="long_role" title="t" tenants={[{ role: "${text(1000)}" }]} />`,
      `<AzureAuth id="long_label" title="t" tenants={[{ role: "billing", label: "${text(1000)}" }]} />`,
      `<AzureAuth id="long_when" title="t" tenants={[{ role: "billing", when: "${text(1000)}" }]} />`,
      `<AzureAuth id="fine" title="t" tenants={[{ role: "a", id: "${FABRIKAM}" }, { role: "b", id: "Contoso.OnMicrosoft.com" }, { role: "c", id: "--help" }, { role: "d", id: "" , optional: true }]} />`,
    )
    expect(errors.map(({ line, prop }) => [line, prop])).toEqual([
      [1, "tenants"],
      [3, "tenants"],
      [5, "tenants"],
    ])
    expect(errors[0]?.message).toContain("64")
    expect(errors[1]?.message).toContain("billing")
    expect(errors[2]?.message).toContain("billing")
    // What the author wrote is not echoed whole.
    expect(errors.every(({ message }) => message.length < 600)).toBe(true)
  })

  it("says how many roles a block names when it names more than it checks", () => {
    const many = Array.from({ length: MAX_REACH_ROLES + 1 }, (_, i) => `{ role: "r${i}" }`)
    const [error] = errorsIn(`<AzureAuth id="many" title="t" tenants={[${many.join(", ")}]} />`)
    expect(error?.prop).toBe("tenants")
    expect(error?.message).toContain(`${MAX_REACH_ROLES + 1} roles`)
    expect(error?.message).toContain(`at most ${MAX_REACH_ROLES}`)
  })

  it("refuses tenants that are not a list of roles with text, and more roles than it checks", () => {
    const many = Array.from({ length: MAX_REACH_ROLES + 1 }, (_, i) => `{ role: "r${i}" }`)
    expect(
      errorsIn(
        '<AzureAuth id="as_text" title="t" tenants="billing" />',
        '<AzureAuth id="bad_id" title="t" tenants={[{ role: "billing", id: 7 }]} />',
        `<AzureAuth id="many" title="t" tenants={[${many.join(", ")}]} />`,
      ).map(({ line, prop }) => [line, prop]),
    ).toEqual([
      [1, "tenants"],
      [3, "tenants"],
      [5, "tenants"],
    ])
  })
})

describe("a task's azureTenants, checked against the AzureAuth in its envFrom", () => {
  const errorsIn = (...blocks: ReadonlyArray<string>) =>
    configErrors(
      parseRunbook(
        blocks.join("\n\n"),
        { ...REGISTRY, Needy: needy },
        {
          file: RUNBOOK,
          appVersion: "0.31.0",
        },
      ),
    ).map((error) => ({
      code: error.code,
      line: error.location.span.start.line,
      prop: error.location.prop,
      message: error.message,
      suggestion: error.suggestion,
    }))
  const AZURE =
    '<AzureAuth id="azure" title="t" tenants={[{ role: "landing zone" }, { role: "billing", id: "{{ .outputs.pick.Id }}" }]} />'
  const PICK = '<Run id="pick" outputs={["Id"]} />'

  it("takes the roles the one AzureAuth in envFrom lists, however they are spelled, and one it names with azureAuthId", () => {
    expect(
      errorsIn(
        AZURE,
        PICK,
        '<Needy id="a" envFrom={["azure"]} azureTenants={["Landing-Zone", "billing"]} />',
        '<Needy id="b" azureAuthId="azure" azureTenants="billing" />',
        '<Needy id="c" envFrom={["azure"]} azureTenants={[]} />',
        '<Needy id="d" azureTenants={[]} />',
      ),
    ).toEqual([])
  })

  it("is an error when envFrom names no AzureAuth, or two, at azureTenants", () => {
    const errors = errorsIn(
      AZURE,
      '<AzureAuth id="second" title="t" tenants={[{ role: "billing" }]} />',
      PICK,
      '<Needy id="none" azureTenants={["billing"]} />',
      '<Needy id="task_only" envFrom={["pick"]} azureTenants={["billing"]} />',
      '<Needy id="both" envFrom={["azure", "second"]} azureTenants={["billing"]} />',
    )
    expect(errors.map(({ code, line, prop }) => [code, line, prop])).toEqual([
      ["noRoleSource", 7, "azureTenants"],
      ["noRoleSource", 9, "azureTenants"],
      ["noRoleSource", 11, "azureTenants"],
    ])
    expect(errors[0]?.message).toContain("envFrom")
    expect(errors[2]?.message).toContain("azure")
    expect(errors[2]?.message).toContain("second")
  })

  it("is an error for a role the AzureAuth does not list, naming the ones it does and the nearest", () => {
    const errors = errorsIn(
      AZURE,
      PICK,
      '<AzureAuth id="bare" title="t" />',
      '<Needy id="typo" envFrom={["azure"]} azureTenants={["landing zone", "billng"]} />',
      '<Needy id="bare_user" envFrom={["bare"]} azureTenants={["billing"]} />',
    )
    expect(errors.map(({ code, line, prop }) => [code, line, prop])).toEqual([
      ["unknownRole", 7, "azureTenants"],
      ["unknownRole", 9, "azureTenants"],
    ])
    expect(errors[0]?.message).toContain("billng")
    expect(errors[0]?.message).toContain("landing zone, billing")
    expect(errors[0]?.suggestion).toBe("billing")
    expect(errors[1]?.message).toContain("lists no tenants")
  })

  it("checks what tenants reads, and no loop comes of a role's id reading a step that uses the sign-in", () => {
    const errors = errorsIn(
      '<AzureAuth id="azure" title="t" tenants={[{ role: "billing", id: "{{ .outputs.later.Id }}" }, { role: "other", id: "{{ .outputs.nobody.Id }}" }]} />',
      '<Run id="later" envFrom={["azure"]} outputs={["Id"]} />',
    )
    expect(errors.map(({ code, prop }) => [code, prop])).toEqual([["missingReference", "tenants"]])
  })
})

describe("AzureAuth's tenants against the fake", () => {
  it("is only shown, as its title is: what a role's id reads neither holds up a sign-in nor starts one over", async () => {
    const seen = await trusted(
      [
        '<AzureAuth id="azure" title="t" detectCredentials={false} tenants={[{ role: "billing", id: "{{ .outputs.probe.TENANT }}", optional: true }]} />',
        '<Probe id="probe" envFrom={["azure"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const signedOut = yield* once(s, "azure", "SignedOut")
          yield* signInWithSecret(s, "azure")
          yield* choose(s, "azure", "subscription", MANAGEMENT)
          yield* once(s, "azure", "Ready")
          const probe = yield* ran(s, "probe")
          const after = asCredential(yield* s.view("azure"))
          return {
            signedOut,
            probe,
            after,
            configures: s.calls().filter((call) => call.method === "configure").length,
          }
        }),
    )
    // Idle, waiting for the person: not Blocked on the probe its tenants read.
    expect(seen.signedOut.status).toEqual({ _tag: "Idle" })
    expect(seen.probe.status._tag).toBe("Done")
    // The probe's output moved what tenants reads, and the sign-in was not started over.
    expect(seen.after.credential?._tag).toBe("Ready")
    expect(seen.configures).toBe(1)
  })
})

describe("AzureAuth's tenant rows, against the fake", () => {
  const ROWS = [
    '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenants={[',
    '  { role: "landing zone" },',
    '  { role: "billing", id: "{{ .outputs.pick.BillingTenantId }}", optional: true, label: "Billing", when: "creating subscriptions" },',
    "]} />",
    `<Pick id="pick" value="${FABRIKAM}" />`,
  ].join("\n")

  /** Signs in with the browser, as a user who reaches both tenants, and keeps Fake Contoso with no subscription. */
  const signInAtContoso = (s: Opened) =>
    Effect.gen(function* () {
      yield* once(s, "azure", "SignedOut")
      yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
      yield* choose(s, "azure", "tenant", CONTOSO)
      yield* choose(s, "azure", "subscription", null)
      yield* once(s, "azure", "Ready")
    })

  /** The block's rows once none is unchecked and `until` holds of them. */
  const rowsWhen = (s: Opened, until: (rows: ReadonlyArray<ReachRow>) => boolean) =>
    Effect.map(
      viewWhen(
        s,
        "azure",
        asCredential,
        (view) =>
          view.credential?._tag === "Ready" &&
          view.credential.reach !== undefined &&
          view.credential.reach.every((row) => row.status !== "unchecked") &&
          until(view.credential.reach),
      ),
      (view) => (view.credential?._tag === "Ready" ? view.credential.reach : undefined),
    )

  /** The block's rows once `until` holds of them, whatever their statuses. */
  const rowsNowWhen = (s: Opened, until: (rows: ReadonlyArray<ReachRow>) => boolean) =>
    Effect.map(
      viewWhen(
        s,
        "azure",
        asCredential,
        (view) =>
          view.credential?._tag === "Ready" &&
          view.credential.reach !== undefined &&
          until(view.credential.reach),
      ),
      (view) => (view.credential?._tag === "Ready" ? view.credential.reach : undefined),
    )

  const reaches = (s: Opened) => s.calls().filter((call) => call.method === "reach")

  it("shows a row for each role once it is Ready, checks the tenants it knows, and checks a role's tenant once its id is known", async () => {
    const seen = await trusted(ROWS, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        const first = yield* rowsWhen(s, (rows) => rows[0]?.status !== "unchecked")
        const firstChecks = reaches(s).map((call) => call.params)
        yield* ran(s, "pick")
        const second = yield* rowsWhen(s, (rows) => rows[1]?.id !== undefined)
        return { first, firstChecks, second, checks: reaches(s).map((call) => call.params) }
      }),
    )
    // Its own tenant is checked at once; billing waits for the step that gives its id, which it names.
    expect(seen.first).toEqual([
      { role: "landing zone", id: CONTOSO, name: "Fake Contoso", status: "reachable" },
      {
        role: "billing",
        label: "Billing",
        when: "creating subscriptions",
        status: "pending",
        pendingOn: [blockId("pick")],
      },
    ])
    expect(seen.firstChecks).toEqual([{ level: "tenant", ids: [CONTOSO] }])
    // Then that one tenant alone, which wants multi-factor authentication.
    expect(seen.second?.[1]).toEqual({
      role: "billing",
      label: "Billing",
      when: "creating subscriptions",
      id: FABRIKAM,
      name: "Fake Fabrikam",
      status: "needsMfa",
      message: expect.any(String),
    })
    expect(seen.checks).toEqual([
      { level: "tenant", ids: [CONTOSO] },
      { level: "tenant", ids: [FABRIKAM] },
    ])
  })

  /** The block's credential state, as its view has it. */
  const stateOf = (s: Opened) =>
    Effect.map(s.view("azure"), (view) => asCredential(view).credential)

  it("checks no tenant while instruction mode is on, a role's id that changed among them, and checks it once the mode turns off", async () => {
    const runbook = [
      `<Form id="where">\n\`\`\`yaml\n- name: Billing\n  type: string\n  default: ${CONTOSO}\n\`\`\`\n</Form>`,
      '<AzureAuth id="azure" title="Sign in to Azure" inputsId="where" detectCredentials={false} tenants={[{ role: "billing", id: "{{ .inputs.Billing }}", optional: true }]} />',
    ].join("\n\n")
    const seen = await trusted(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          yield* s.client.ChangeSettings({ changes: { instructionMode: true } })
          // The mode takes a form's values, which give the role a new id as they are typed.
          const where = { session: s.session, block: blockId("where") }
          yield* s.client.SetValues({ ...where, values: { Billing: FABRIKAM } })
          const changed = yield* rowsNowWhen(s, (rows) => rows[0]?.id === FABRIKAM)
          yield* Effect.sleep("300 millis")
          const whileOn = reaches(s).map((call) => call.params)
          const stillReady = (yield* stateOf(s))?._tag
          const rowWhileOn = (yield* rowsNowWhen(s, () => true))?.[0]
          yield* s.client.ChangeSettings({ changes: { instructionMode: false } })
          const after = yield* rowsWhen(s, (rows) => rows[0]?.status === "needsMfa")
          return {
            changed: changed?.[0],
            rowWhileOn,
            whileOn,
            stillReady,
            after,
            checks: reaches(s).map((call) => call.params),
          }
        }),
      {},
      undefined,
      AZURE_FAKE,
      (provider) => provider,
      "live",
    )
    expect(seen.whileOn).toEqual([{ level: "tenant", ids: [CONTOSO] }])
    expect(seen.stillReady).toBe("Ready")
    for (const row of [seen.changed, seen.rowWhileOn])
      expect(row).toEqual({ role: "billing", id: FABRIKAM, status: "unchecked" })
    expect(seen.after?.[0]).toMatchObject({ role: "billing", id: FABRIKAM, status: "needsMfa" })
    expect(seen.checks).toEqual([
      { level: "tenant", ids: [CONTOSO] },
      { level: "tenant", ids: [FABRIKAM] },
    ])
  })

  it("asks about a tenant by the id as the runbook wrote it, trimmed, and shows the answer for that id", async () => {
    const written = FABRIKAM.toUpperCase()
    const seen = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenants={[{ role: "billing", id: " ${written} " }]} />`,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          const rows = yield* rowsWhen(s, (all) => all[0]?.status === "needsMfa")
          return { rows, asked: reaches(s).map((call) => call.params) }
        }),
    )
    expect(seen.asked).toEqual([{ level: "tenant", ids: [written] }])
    expect(seen.rows).toEqual([
      {
        role: "billing",
        id: written,
        name: "Fake Fabrikam",
        status: "needsMfa",
        message: expect.any(String),
      },
    ])
  })

  it("asks about the most tenants a block lists in one call, which the plugin takes", async () => {
    const guid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "f")}`
    const roles = Array.from(
      { length: MAX_REACH_ROLES },
      (_, n) => `{ role: "r${n}", id: "${guid(n)}" }`,
    )
    const seen = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenants={[${roles.join(", ")}]} />`,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows.length === MAX_REACH_ROLES)
          return reaches(s).map((call) => call.params)
        }),
    )
    expect(MAX_REACH_ROLES).toBeLessThanOrEqual(MAX_REACH_IDS)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual({
      level: "tenant",
      ids: Array.from({ length: MAX_REACH_ROLES }, (_, n) => guid(n)),
    })
  })

  it("signs in to a tenant that wants the person, the block not Ready meanwhile, then checks every tenant again", async () => {
    const seen = await trusted(ROWS, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* ran(s, "pick")
        yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
        // Only a tenant it can fix is offered: the landing zone's is reachable, "nobody" is no role.
        const refused = [
          yield* act(s, "azure", { _tag: "SignInTo", role: "landing zone" }),
          yield* act(s, "azure", { _tag: "SignInTo", role: "nobody" }),
        ]
        const taken = yield* act(s, "azure", { _tag: "SignInTo", role: "BILLING" })
        const rows = yield* rowsWhen(s, (all) => all[1]?.status === "reachable")
        return {
          refused,
          taken,
          rows,
          state: yield* stateOf(s),
          calls: s.calls().filter(({ method }) => method === "reach" || method === "signInTo"),
          sent: yield* s.sent(),
        }
      }),
    )
    expect(seen.refused).toEqual([
      { _tag: "NotOffered", field: "role", value: "landing zone", offered: ["billing"] },
      { _tag: "NotOffered", field: "role", value: "nobody", offered: ["billing"] },
    ])
    expect(seen.taken).toEqual({ _tag: "Accepted" })
    expect(seen.rows?.map(({ role, status }) => [role, status])).toEqual([
      ["landing zone", "reachable"],
      ["billing", "reachable"],
    ])
    // Signed in to the one tenant, then each tenant asked about again, in one check.
    expect(seen.calls.map(({ method, params }) => [method, params])).toEqual([
      ["reach", { level: "tenant", ids: [CONTOSO] }],
      ["reach", { level: "tenant", ids: [FABRIKAM] }],
      ["signInTo", { level: "tenant", id: FABRIKAM }],
      ["reach", { level: "tenant", ids: [CONTOSO, FABRIKAM] }],
    ])
    // Not Ready while it signed in, and the tenant it chose is the one it has after.
    const states = seen.sent.flatMap(({ event }) =>
      event._tag === "CredentialChanged" ? [event.state] : [],
    )
    expect(states.find((state) => state._tag === "SigningInTo")).toMatchObject({
      purpose: { _tag: "Role", role: "billing" },
      identity: { targets: { tenant: { id: CONTOSO } } },
    })
    expect(seen.state).toMatchObject({
      _tag: "Ready",
      identity: { targets: { tenant: { id: CONTOSO } } },
    })
  })

  it("gives up a sign-in to a tenant on Cancel, back to Ready with every row as it was and no check", async () => {
    const waiting: FakeScript = {
      ...AZURE_FAKE,
      reach: { level: "tenant", refused: { [FABRIKAM]: "needsMfa" }, waits: true },
    }
    const seen = await trusted(
      ROWS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* ran(s, "pick")
          const before = yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
          yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
          const signing = yield* once(s, "azure", "SigningInTo")
          const cancelled = yield* act(s, "azure", { _tag: "Cancel" })
          const after = yield* once(s, "azure", "Ready")
          return { before, signing, cancelled, after, checks: reaches(s).length }
        }),
      {},
      undefined,
      waiting,
    )
    expect(seen.signing.credential).toMatchObject({
      _tag: "SigningInTo",
      purpose: { _tag: "Role", role: "billing" },
      waiting: true,
    })
    expect(seen.cancelled).toEqual({ _tag: "Accepted" })
    expect(seen.after.credential).toMatchObject({ _tag: "Ready", reach: seen.before })
    // The two checks before it, and none after.
    expect(seen.checks).toBe(2)
  })

  it("offers no sign-in to a tenant for a service principal, which has no user to sign in", async () => {
    // A service principal that reaches both tenants, with Fake Fabrikam asking for MFA.
    const reaching: FakeScript = {
      ...AZURE_FAKE,
      logins: AZURE_FAKE.logins.map((login) =>
        login.token === SECRET ? { ...login, access: { tenant: [CONTOSO, FABRIKAM] } } : login,
      ),
    }
    const seen = await trusted(
      ROWS,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* signInWithSecret(s, "azure")
          yield* choose(s, "azure", "subscription", null)
          yield* once(s, "azure", "Ready")
          yield* ran(s, "pick")
          const rows = yield* rowsWhen(s, (all) => all[1]?.status === "noAccess")
          return {
            rows,
            refused: yield* act(s, "azure", { _tag: "SignInTo", role: "billing" }),
            calls: s.calls().filter((call) => call.method === "signInTo").length,
          }
        }),
      {},
      undefined,
      reaching,
    )
    // Entra asks a person for MFA, so the plugin answers a service principal's refusal no access.
    expect(seen.rows?.[1]?.status).toBe("noAccess")
    expect(seen.refused).toEqual({
      _tag: "NotOffered",
      field: "role",
      value: "billing",
      offered: [],
    })
    expect(seen.calls).toBe(0)
  })

  it("keeps the block Ready as it was when the sign-in to a tenant fails, the row saying why", async () => {
    const failing: FakeScript = {
      ...AZURE_FAKE,
      refuse: { signInTo: { kind: "accessDenied", message: "The page was closed." } },
    }
    const seen = await trusted(
      ROWS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* ran(s, "pick")
          const before = yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
          const ready = yield* once(s, "azure", "Ready")
          yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
          const after = yield* rowsWhen(
            s,
            (rows) => rows[1]?.message?.includes("did not finish") === true,
          )
          return {
            before,
            ready,
            after,
            now: yield* stateOf(s),
            outputs: asCredential(yield* s.view("azure")).outputs,
          }
        }),
      {},
      undefined,
      failing,
    )
    expect(seen.now).toMatchObject({
      _tag: "Ready",
      identity: { targets: { tenant: { id: CONTOSO } } },
    })
    expect(seen.after?.[1]).toMatchObject({
      status: "needsMfa",
      message: "Signing in to it did not finish: The page was closed.",
    })
    expect(seen.outputs).toEqual(seen.ready.outputs)
  })

  it("refuses a sign-in to a tenant while a run that uses the login is running", async () => {
    const seen = await trusted(`${ROWS}\n\n<Hold id="hold" envFrom={["azure"]} />`, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* ran(s, "pick")
        yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
        yield* s.client.RunBlock({ session: s.session, block: blockId("hold") })
        yield* viewWhen(s, "hold", asTask, (view) => view.status._tag === "Running")
        const refused = yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
        yield* s.client.CancelBlock({ session: s.session, block: blockId("hold") })
        yield* viewWhen(s, "hold", asTask, (view) => view.status._tag !== "Running")
        const taken = yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
        return { refused, taken }
      }),
    )
    expect(seen.refused).toEqual({ _tag: "InUse", by: [blockId("hold")] })
    expect(seen.taken).toEqual({ _tag: "Accepted" })
  })

  /** What a run of `needy` got of the roles' variables, as it reported them. */
  const envOf = (runbook: string, steps: ReadonlyArray<string>) =>
    trusted(runbook, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        for (const step of steps) yield* ran(s, step)
        const view = yield* ran(s, "needy")
        return view.outputs
      }),
    )

  it("gives a run that names the block each role's tenant ID in AZURE_TENANT_<ROLE>, and none for a role not needed or not known yet", async () => {
    const needy = '<Needy id="needy" envFrom={["azure"]} azureTenants={["landing zone"]} />'
    const known = await envOf(`${ROWS}\n\n${needy}`, ["pick"])
    expect(known).toEqual(
      shown({ TENANTS: `AZURE_TENANT_BILLING=${FABRIKAM} AZURE_TENANT_LANDING_ZONE=${CONTOSO}` }),
    )
    // The step that gives billing's id has not run: its variable is empty, and the run goes on.
    const pending = await envOf(`${ROWS}\n\n${needy}`, [])
    expect(pending).toEqual(
      shown({ TENANTS: `AZURE_TENANT_BILLING= AZURE_TENANT_LANDING_ZONE=${CONTOSO}` }),
    )
    // An optional role whose id comes to nothing is not needed.
    const empty = await envOf(`${ROWS.replace(`value="${FABRIKAM}"`, 'value=""')}\n\n${needy}`, [
      "pick",
    ])
    expect(empty).toEqual(
      shown({ TENANTS: `AZURE_TENANT_BILLING= AZURE_TENANT_LANDING_ZONE=${CONTOSO}` }),
    )
  })

  const NEEDS = [
    ROWS,
    '<Needy id="billing_step" envFrom={["azure"]} azureTenants={["landing zone", "billing"]} />',
    '<Needy id="own_step" envFrom={["azure"]} azureTenants={["landing zone"]} />',
  ].join("\n\n")

  const statusOfBlock = (s: Opened, block: string) =>
    Effect.map(s.view(block), (view) => asTask(view).status)

  it("holds a run that needs a role until what its id reads is done, then until the sign-in reaches the tenant, and holds none that does not name the role", async () => {
    const seen = await trusted(NEEDS, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
        const pending = yield* statusOfBlock(s, "billing_step")
        const own = yield* statusOfBlock(s, "own_step")
        yield* ran(s, "pick")
        yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
        const refused = yield* viewWhen(
          s,
          "billing_step",
          asTask,
          (view) => view.status._tag === "Blocked",
        )
        yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
        const ready = yield* viewWhen(
          s,
          "billing_step",
          asTask,
          (view) => view.status._tag === "Idle",
        )
        return { pending, own, refused: refused.status, ready: ready.status }
      }),
    )
    expect(seen.pending).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("pick"), capability: "run" }],
    })
    expect(seen.own).toEqual({ _tag: "Idle" })
    expect(seen.refused).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "billing" }],
    })
    expect(seen.ready).toEqual({ _tag: "Idle" })
  })

  it("checks the roles a run needs as it is asked to run, and does not start it, or fail it, for a tenant the sign-in lost", async () => {
    // Fake Contoso answers reachable until a later login elsewhere makes it refuse.
    const refused: Record<string, "needsSignIn"> = {}
    const script: FakeScript = { ...AZURE_FAKE, reach: { level: "tenant", refused } }
    const seen = await trusted(
      NEEDS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          const before = reaches(s).length
          refused[CONTOSO] = "needsSignIn"
          const result = yield* s.client.RunBlock({
            session: s.session,
            block: blockId("own_step"),
          })
          const view = asTask(yield* s.view("own_step"))
          return { before, result, view, after: reaches(s).map((call) => call.params) }
        }),
      {},
      undefined,
      script,
    )
    expect(seen.result).toEqual({
      _tag: "Refused",
      reason: {
        _tag: "Blocked",
        by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "landing zone" }],
      },
    })
    // Not run: no run failed, and its status says what it waits for.
    expect(seen.view.status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "landing zone" }],
    })
    expect(seen.view.outputs).toEqual({})
    // The check was of the role it needs alone, the one the run asked for.
    expect(seen.after.slice(seen.before)).toEqual([{ level: "tenant", ids: [CONTOSO] }])
  })

  it("checks the roles an agent's run needs again when the person approves it, and starts nothing for a tenant that stopped working", async () => {
    const refused: Record<string, "needsSignIn"> = {}
    const script: FakeScript = { ...AZURE_FAKE, reach: { level: "tenant", refused } }
    const seen = await trusted(
      NEEDS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          const asked = yield* s.agent.RunBlock({ session: s.session, block: blockId("own_step") })
          if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
          // A login elsewhere made the tenant refuse while the approval waited.
          refused[CONTOSO] = "needsSignIn"
          const before = reaches(s).length
          yield* Effect.result(
            s.client.ResolveApproval({
              session: s.session,
              approval: asked.approval,
              approve: true,
            }),
          )
          yield* Effect.sleep("300 millis")
          const view = asTask(yield* s.view("own_step"))
          return {
            view,
            checked: reaches(s)
              .slice(before)
              .map((call) => call.params),
          }
        }),
      {},
      undefined,
      script,
    )
    // The run did not start, and no failed run is recorded: the block says what it waits for.
    expect(seen.view.status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "landing zone" }],
    })
    expect(seen.view.outputs).toEqual({})
    // The approval is used up: it asks for nothing now.
    expect(seen.view.approval).toBeUndefined()
    // The tenant the run needs was asked about as the person approved.
    expect(seen.checked).toEqual([{ level: "tenant", ids: [CONTOSO] }])
  })

  /** A provider whose tenant checks never answer once `armed`, as a plugin that hangs. */
  const hangs =
    (armed: () => boolean) =>
    (provider: CredentialProvider): CredentialProvider => ({
      ...provider,
      ...(provider.reach === undefined
        ? {}
        : {
            reach: (level: string, ids: ReadonlyArray<string>) =>
              armed() ? Effect.never : (provider.reach?.(level, ids) ?? Effect.never),
          }),
    })

  it("answers other blocks' commands while a check of the tenants a run needs never answers", async () => {
    let armed = false
    const seen = await trusted(
      [
        NEEDS,
        '<Hold id="hold" envFrom={["azure"]} />',
        '<Needy id="other_step" envFrom={["azure"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          yield* s.client.RunBlock({ session: s.session, block: blockId("hold") })
          yield* viewWhen(s, "hold", asTask, (view) => view.status._tag === "Running")
          armed = true
          const waiting = yield* Effect.forkChild(
            s.client.RunBlock({ session: s.session, block: blockId("own_step") }),
          )
          yield* viewWhen(s, "azure", asCredential, () => reaches(s).length > 1)
          const others = yield* Effect.gen(function* () {
            const cancelled = yield* s.client.CancelBlock({
              session: s.session,
              block: blockId("hold"),
            })
            const started = yield* s.client.RunBlock({
              session: s.session,
              block: blockId("other_step"),
            })
            return { cancelled, started: started._tag }
          }).pipe(Effect.timeoutOption("2 seconds"))
          yield* Fiber.interrupt(waiting)
          return others
        }),
      {},
      undefined,
      AZURE_FAKE,
      hangs(() => armed),
    )
    expect(Option.isSome(seen)).toBe(true)
    expect(Option.getOrUndefined(seen)).toEqual({ cancelled: "cancelled", started: "Started" })
  })

  it("answers other blocks' commands while the sign-in to a tenant never ends", async () => {
    let armed = false
    const seen = await trusted(
      [ROWS, '<Hold id="free" />'].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* ran(s, "pick")
          yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
          armed = true
          yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
          yield* once(s, "azure", "SigningInTo")
          return yield* Effect.gen(function* () {
            const started = yield* s.client.RunBlock({
              session: s.session,
              block: blockId("free"),
            })
            const cancelled = yield* s.client.CancelBlock({
              session: s.session,
              block: blockId("free"),
            })
            return { started: started._tag, cancelled }
          }).pipe(Effect.timeoutOption("2 seconds"))
        }),
      {},
      undefined,
      AZURE_FAKE,
      neverSignsIn(() => armed),
    )
    expect(Option.isSome(seen)).toBe(true)
    expect(Option.getOrUndefined(seen)).toEqual({ started: "Started", cancelled: "cancelled" })
  })

  describe("a role's id that is no tenant", () => {
    const BAD = [
      ["a flag", "--help"],
      ["a NUL", `${FABRIKAM}\u0000x`],
      ["a line break", `${FABRIKAM}\nAZURE_TENANT_ID=1`],
      ["a bidi override", `${FABRIKAM}\u202e`],
      ["a path", "../../etc/passwd"],
      ["a space", `${FABRIKAM} --verbose`],
      ["200,000 characters", "x".repeat(200_000)],
    ] as const
    const FOR = (value: string) =>
      [
        '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenants={[',
        '  { role: "landing zone" },',
        '  { role: "billing", id: "{{ .outputs.pick.BillingTenantId }}", optional: true },',
        "]} />",
        `<Pick id="pick" value={${JSON.stringify(value)}} />`,
        '<Needy id="needy" envFrom={["azure"]} azureTenants={["billing"]} />',
        '<Needy id="other" envFrom={["azure"]} />',
      ].join("\n")

    for (const [label, value] of BAD) {
      it(`shows ${label} as a row that says so, holds the step that needs it, and sends the provider and the run nothing`, async () => {
        const seen = await trusted(FOR(value), (s) =>
          Effect.gen(function* () {
            yield* signInAtContoso(s)
            yield* ran(s, "pick")
            const rows = yield* rowsWhen(s, (all) => all[1]?.status !== "pending")
            const needy = yield* s.client.RunBlock({ session: s.session, block: blockId("needy") })
            const other = yield* ran(s, "other")
            const sent = yield* s.sent()
            const states = sent.flatMap(({ event }) =>
              event._tag === "CredentialChanged" ? [JSON.stringify(event.state)] : [],
            )
            return {
              row: rows?.[1],
              needy,
              otherOutputs: other.outputs,
              asked: reaches(s).flatMap((call) => call.params.ids as ReadonlyArray<string>),
              largestState: Math.max(...states.map((state) => state.length)),
            }
          }),
        )
        expect(seen.row).toMatchObject({ role: "billing", status: "invalid" })
        expect(seen.row).not.toHaveProperty("id")
        expect(seen.row?.message).toContain("billing")
        expect((seen.row?.message ?? "").length).toBeLessThan(400)
        expect(seen.needy).toEqual({
          _tag: "Refused",
          reason: {
            _tag: "Blocked",
            by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "billing" }],
          },
        })
        // The provider was asked about the landing zone's tenant alone, and the run's variable for the role is empty.
        expect(seen.asked.every((id) => id === CONTOSO)).toBe(true)
        expect(JSON.stringify(seen.otherOutputs)).toContain(
          "AZURE_TENANT_BILLING= AZURE_TENANT_LANDING_ZONE=",
        )
        // No state carries the id: a row is a line, not the text the runbook gave.
        expect(seen.largestState).toBeLessThan(3_000)
      })
    }

    it("takes a domain name for a tenant, and asks the provider about it as written", async () => {
      const seen = await trusted(FOR("Fabrikam.OnMicrosoft.com"), (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* ran(s, "pick")
          const rows = yield* rowsWhen(s, (all) => all[1]?.id !== undefined)
          return { row: rows?.[1], asked: reaches(s).map((call) => call.params.ids) }
        }),
      )
      expect(seen.row).toMatchObject({ role: "billing", id: "Fabrikam.OnMicrosoft.com" })
      expect(seen.row?.status).not.toBe("invalid")
      expect(seen.asked.flat()).toContain("Fabrikam.OnMicrosoft.com")
    })
  })

  describe("a role with no id, when the sign-in's own tenant has an id past what the app asks about", () => {
    const LONG = "a".repeat(300)
    const LONG_TENANT: FakeScript = {
      ...AZURE_FAKE,
      targets: {
        ...AZURE_FAKE.targets,
        tenant: [{ id: LONG, name: "Fake Long", domain: "fakelong.onmicrosoft.com" }],
      },
    }
    const PROGRAM = [
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenants={[{ role: "landing zone" }]} />',
      '<Needy id="needy" envFrom={["azure"]} azureTenants={["landing zone"]} />',
    ].join("\n")

    it("shows a row that says the id came from the sign-in and is too long, holds the step that needs it, and asks the provider nothing", async () => {
      const seen = await trusted(
        PROGRAM,
        (s) =>
          Effect.gen(function* () {
            yield* once(s, "azure", "SignedOut")
            yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
            yield* choose(s, "azure", "tenant", LONG)
            yield* choose(s, "azure", "subscription", null)
            yield* once(s, "azure", "Ready")
            const row = yield* viewWhen(
              s,
              "azure",
              asCredential,
              (view) =>
                view.credential?._tag === "Ready" &&
                view.credential.reach?.[0] !== undefined &&
                view.credential.reach[0].status !== "pending",
            ).pipe(
              Effect.map((view) =>
                view.credential?._tag === "Ready" ? view.credential.reach?.[0] : undefined,
              ),
            )
            const needy = yield* Effect.exit(
              s.client.RunBlock({ session: s.session, block: blockId("needy") }),
            )
            return {
              row,
              needy,
              asked: reaches(s).flatMap((call) => call.params.ids as ReadonlyArray<string>),
            }
          }),
        {},
        undefined,
        LONG_TENANT,
      )
      expect(seen.row).toMatchObject({ role: "landing zone", status: "invalid" })
      expect(seen.row).not.toHaveProperty("id")
      expect(seen.row?.message).toContain("landing zone")
      expect(seen.row?.message).toContain("from the sign-in")
      expect(seen.row?.message).toContain("300 characters")
      expect(seen.row?.message).not.toContain(LONG)
      expect(Exit.isSuccess(seen.needy) && seen.needy.value).toEqual({
        _tag: "Refused",
        reason: {
          _tag: "Blocked",
          by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "landing zone" }],
        },
      })
      expect(seen.asked).toEqual([])
    })
  })

  it("asks only the tenants of the roles a run names when it is asked to run, though others are known", async () => {
    const script: FakeScript = { ...AZURE_FAKE, reach: { level: "tenant", refused: {} } }
    const seen = await trusted(
      NEEDS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* ran(s, "pick")
          yield* rowsWhen(s, (rows) => rows[1]?.status === "reachable")
          const before = reaches(s).length
          yield* ran(s, "own_step")
          return reaches(s)
            .slice(before)
            .map((call) => call.params)
        }),
      {},
      undefined,
      script,
    )
    expect(seen).toEqual([{ level: "tenant", ids: [CONTOSO] }])
  })

  it("asks the provider one check at a time, however many runs ask about tenants together", async () => {
    let asking = 0
    let most = 0
    const slow = (provider: CredentialProvider): CredentialProvider => ({
      ...provider,
      ...(provider.reach === undefined
        ? {}
        : {
            reach: (level: string, ids: ReadonlyArray<string>) =>
              Effect.sync(() => {
                most = Math.max(most, ++asking)
              }).pipe(
                Effect.andThen(Effect.sleep("40 millis")),
                Effect.andThen(provider.reach?.(level, ids) ?? Effect.never),
                Effect.ensuring(Effect.sync(() => void asking--)),
              ),
          }),
    })
    const script: FakeScript = { ...AZURE_FAKE, reach: { level: "tenant", refused: {} } }
    const seen = await trusted(
      NEEDS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* ran(s, "pick")
          yield* rowsWhen(s, (rows) => rows[1]?.status === "reachable")
          const before = reaches(s).length
          yield* Effect.all(
            [
              s.client.RunBlock({ session: s.session, block: blockId("own_step") }),
              s.client.RunBlock({ session: s.session, block: blockId("billing_step") }),
            ],
            { concurrency: "unbounded" },
          )
          return reaches(s).length - before
        }),
      {},
      undefined,
      script,
      slow,
    )
    expect(seen).toBe(2)
    expect(most).toBe(1)
  })

  it("drops what a check answered for a login the block no longer has", async () => {
    const answer = Effect.runSync(Deferred.make<void>())
    let held = false
    let late = false
    const stale = (provider: CredentialProvider): CredentialProvider => ({
      ...provider,
      ...(provider.reach === undefined
        ? {}
        : {
            reach: (level: string, ids: ReadonlyArray<string>) =>
              held && !late
                ? Effect.andThen(
                    Effect.sync(() => void (late = true)),
                    Effect.andThen(
                      Deferred.await(answer),
                      Effect.succeed(
                        ids.map((id) => ({ id, status: "needsMfa" as const, message: "Stale." })),
                      ),
                    ),
                  )
                : (provider.reach?.(level, ids) ?? Effect.never),
          }),
    })
    const seen = await trusted(
      NEEDS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          held = true
          const asking = yield* Effect.forkChild(
            s.client.RunBlock({ session: s.session, block: blockId("own_step") }),
          )
          yield* viewWhen(s, "azure", asCredential, () => late)
          // The login ends, and another takes its place, while the provider has not answered.
          yield* act(s, "azure", { _tag: "SignOut" })
          yield* once(s, "azure", "SignedOut")
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          yield* Deferred.succeed(answer, undefined)
          yield* Fiber.join(asking)
          yield* Effect.sleep("100 millis")
          yield* rowsWhen(s, () => true)
          const events = yield* s.sent()
          return events.flatMap(({ event }) =>
            event._tag === "CredentialChanged" && event.state._tag === "Ready"
              ? (event.state.reach ?? []).flatMap((row) =>
                  row.role === "landing zone" ? [row.status] : [],
                )
              : [],
          )
        }),
      {},
      undefined,
      AZURE_FAKE,
      stale,
    )
    // No state ever showed the answer the old login's check gave late.
    expect(seen).not.toContain("needsMfa")
    expect(seen.at(-1)).toBe("reachable")
  })

  it("takes a change of tenant whose listing was under way while a row changed, as a row is no move of the login", async () => {
    const listing = Effect.runSync(Deferred.make<void>())
    let armed = false
    let asked = false
    const late = (provider: CredentialProvider): CredentialProvider => ({
      ...provider,
      targets: (level, parent, typed) =>
        !armed || asked
          ? provider.targets(level, parent, typed)
          : Effect.andThen(
              Effect.sync(() => void (asked = true)),
              Effect.andThen(Deferred.await(listing), provider.targets(level, parent, typed)),
            ),
    })
    const seen = await trusted(
      NEEDS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          armed = true
          const changing = yield* Effect.forkChild(
            act(s, "azure", { _tag: "ChangeTarget", level: "tenant" }),
          )
          yield* viewWhen(s, "azure", asCredential, () => asked)
          // The id of billing's tenant becomes known meanwhile: its row changes, the login does not.
          yield* ran(s, "pick")
          yield* rowsWhen(s, (rows) => rows[1]?.id !== undefined)
          yield* Deferred.succeed(listing, undefined)
          return yield* Fiber.join(changing)
        }),
      {},
      undefined,
      AZURE_FAKE,
      late,
    )
    expect(seen).toEqual({ _tag: "Accepted" })
  })

  it("keeps a row's name and last answer when the sign-in to its tenant fails, and says why", async () => {
    const failing = (provider: CredentialProvider): CredentialProvider => ({
      ...provider,
      signInTo: () =>
        Stream.fail(
          new CredentialError({ kind: "timedOut", message: "The browser sign-in timed out." }),
        ),
    })
    const seen = await trusted(
      NEEDS,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* ran(s, "pick")
          const before = yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
          yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
          const after = yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) =>
              view.credential?._tag === "Ready" &&
              view.credential.reach?.[1]?.message?.includes("did not finish") === true,
          )
          return { before: before?.[1], after: after.credential }
        }),
      {},
      undefined,
      AZURE_FAKE,
      failing,
    )
    expect(seen.before).toMatchObject({ name: "Fake Fabrikam", status: "needsMfa" })
    expect(seen.after).toMatchObject({
      _tag: "Ready",
      reach: [
        { role: "landing zone" },
        {
          role: "billing",
          id: FABRIKAM,
          name: "Fake Fabrikam",
          status: "needsMfa",
          message: "Signing in to it did not finish: The browser sign-in timed out.",
        },
      ],
    })
  })

  it("keeps each row's last answer while it asks again after a sign-in, so nothing that waits on a row changes until an answer does", async () => {
    const seen = await trusted(NEEDS, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* ran(s, "pick")
        yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
        yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
        yield* rowsWhen(s, (rows) => rows[1]?.status === "reachable")
        const events = yield* s.sent()
        return events.flatMap(({ event }) =>
          event._tag === "CredentialChanged" &&
          (event.state._tag === "Ready" || event.state._tag === "SigningInTo")
            ? [(event.state.reach ?? []).map((row) => row.status)]
            : [],
        )
      }),
    )
    // From the first answer for billing on, no row goes back to unchecked: none had been asked before.
    const asked = seen.findIndex((rows) => rows[1] === "needsMfa")
    expect(asked).toBeGreaterThan(-1)
    expect(seen.slice(asked).flat()).not.toContain("unchecked")
  })

  it("is Unavailable, saying to update the app, when the provider does not check tenants and the block lists roles, and works as before when it lists none", async () => {
    const { reach, ...plain } = AZURE_FAKE
    expect(reach).toBeDefined()
    const listing = await trusted(
      ROWS,
      (s) => Effect.map(once(s, "azure", "Unavailable"), (view) => view.credential),
      {},
      undefined,
      plain,
    )
    expect(listing).toMatchObject({
      _tag: "Unavailable",
      error: { kind: "providerFailed", message: expect.stringContaining("update the app") },
    })
    const none = await trusted(
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} />',
      (s) => Effect.map(once(s, "azure", "SignedOut"), (view) => view.credential?._tag),
      {},
      undefined,
      plain,
    )
    expect(none).toBe("SignedOut")
  })

  it("makes an agent's sign-in to a tenant wait for the person's approval, and signs in once they approve it, with the rows to read first", async () => {
    const seen = await trusted(NEEDS, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* ran(s, "pick")
        yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
        const asked = yield* s.agent.ActOnCredential({
          session: s.session,
          block: blockId("azure"),
          action: { _tag: "SignInTo", role: "billing" },
        })
        const before = {
          state: (yield* stateOf(s))?._tag,
          signIns: s.calls().filter((call) => call.method === "signInTo").length,
        }
        if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
        const card = asCredential(yield* s.view("azure")).approval
        yield* s.client.ResolveApproval({
          session: s.session,
          approval: asked.approval,
          approve: true,
        })
        const rows = yield* rowsWhen(s, (all) => all[1]?.status === "reachable")
        return { asked, before, rows, card }
      }),
    )
    expect(seen.asked._tag).toBe("AwaitingApproval")
    // The card names the tenant the sign-in is for.
    expect(seen.card).toEqual({
      approval: expect.any(String),
      block: blockId("azure"),
      action: "SignInTo",
      target: { role: "billing", id: FABRIKAM, name: "Fake Fabrikam" },
    })
    expect(seen.before).toEqual({ state: "Ready", signIns: 0 })
    expect(seen.rows?.[1]?.status).toBe("reachable")
  })

  it("names a block once when the step depends on it and a role's id reads it too", async () => {
    const seen = await trusted(
      `${ROWS}\n\n<Needy id="both" envFrom={["azure"]} dependsOn="pick" azureTenants={["billing"]} />`,
      (s) =>
        Effect.gen(function* () {
          yield* signInAtContoso(s)
          yield* rowsWhen(s, (rows) => rows[0]?.status === "reachable")
          return yield* statusOfBlock(s, "both")
        }),
    )
    expect(seen).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("pick"), capability: "run" }],
    })
  })

  it("withdraws an agent's sign-in to a tenant the person has not approved once a run that uses the login starts", async () => {
    const seen = await trusted(`${ROWS}\n\n<Hold id="hold" envFrom={["azure"]} />`, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* ran(s, "pick")
        yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
        const asked = yield* s.agent.ActOnCredential({
          session: s.session,
          block: blockId("azure"),
          action: { _tag: "SignInTo", role: "billing" },
        })
        const waiting = asCredential(yield* s.view("azure")).approval
        yield* s.client.RunBlock({ session: s.session, block: blockId("hold") })
        yield* viewWhen(s, "hold", asTask, (view) => view.status._tag === "Running")
        const after = asCredential(yield* s.view("azure"))
        yield* s.client.CancelBlock({ session: s.session, block: blockId("hold") })
        return {
          asked,
          waiting,
          after: after.approval,
          state: after.credential?._tag,
          signIns: s.calls().filter((call) => call.method === "signInTo").length,
        }
      }),
    )
    expect(seen.asked._tag).toBe("AwaitingApproval")
    expect(seen.waiting).toMatchObject({ block: "azure", action: "SignInTo" })
    expect(seen.after).toBeUndefined()
    expect(seen.state).toBe("Ready")
    expect(seen.signIns).toBe(0)
  })

  it("asks every tenant again on Check again, each row keeping its last answer until the new one comes", async () => {
    const seen = await trusted(NEEDS, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* ran(s, "pick")
        yield* rowsWhen(s, (rows) => rows[1]?.status === "needsMfa")
        const before = reaches(s).length
        const result = yield* act(s, "azure", { _tag: "CheckAgain" })
        yield* viewWhen(s, "azure", asCredential, () => reaches(s).length > before)
        const rows = yield* rowsWhen(s, (all) => all[1]?.status === "needsMfa")
        const events = yield* s.sent()
        const statuses = events.flatMap(({ event }) =>
          event._tag === "CredentialChanged" && event.state._tag === "Ready"
            ? [(event.state.reach ?? []).map((row) => row.status)]
            : [],
        )
        return { result, rows, asked: reaches(s).slice(before), statuses }
      }),
    )
    expect(seen.result).toEqual({ _tag: "Accepted" })
    expect(seen.asked.map((call) => call.params)).toEqual([
      { level: "tenant", ids: [CONTOSO, FABRIKAM] },
    ])
    expect(seen.rows?.[1]?.status).toBe("needsMfa")
    // From billing's first answer on, no row was unchecked.
    const first = seen.statuses.findIndex((rows) => rows[1] === "needsMfa")
    expect(seen.statuses.slice(first).flat()).not.toContain("unchecked")
  })

  it("holds nothing for an optional role whose id comes to nothing", async () => {
    const empty = NEEDS.replace(`value="${FABRIKAM}"`, 'value=""')
    const seen = await trusted(empty, (s) =>
      Effect.gen(function* () {
        yield* signInAtContoso(s)
        yield* ran(s, "pick")
        const rows = yield* rowsWhen(s, (all) => all[1]?.status === "notNeeded")
        const status = yield* viewWhen(
          s,
          "billing_step",
          asTask,
          (view) => view.status._tag === "Idle",
        )
        return { rows: rows?.map((row) => row.status), status: status.status }
      }),
    )
    expect(seen.rows).toEqual(["reachable", "notNeeded"])
    expect(seen.status).toEqual({ _tag: "Idle" })
  })
})

describe("a role that is not optional, whose id comes to nothing", () => {
  const FOR = [
    '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenants={[{ role: "billing", id: "{{ .outputs.pick.BillingTenantId }}" }]} />',
    '<Pick id="pick" value="" />',
    '<Needy id="billing_step" envFrom={["azure"]} azureTenants={["billing"]} />',
  ].join("\n")

  it("says so in its row and holds the step that needs it, blocked by the tenant, rather than waiting for nothing", async () => {
    const seen = await trusted(FOR, (s) =>
      Effect.gen(function* () {
        yield* once(s, "azure", "SignedOut")
        yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
        yield* choose(s, "azure", "tenant", CONTOSO)
        yield* choose(s, "azure", "subscription", null)
        yield* once(s, "azure", "Ready")
        yield* ran(s, "pick")
        const view = yield* viewWhen(
          s,
          "azure",
          asCredential,
          (v) => v.credential?._tag === "Ready" && v.credential.reach?.[0]?.status !== "pending",
        )
        const status = yield* viewWhen(
          s,
          "billing_step",
          asTask,
          (v) =>
            v.status._tag === "Blocked" &&
            v.status.by.some((blocker) => blocker._tag === "TenantUnreachable"),
        )
        return {
          row: view.credential?._tag === "Ready" ? view.credential.reach?.[0] : undefined,
          status: status.status,
        }
      }),
    )
    expect(seen.row).toMatchObject({ role: "billing", status: "invalid" })
    expect(seen.row?.message).toContain("billing")
    expect(seen.row?.message).toContain("empty")
    expect(seen.row?.message).toContain("optional")
    expect(seen.status).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "TenantUnreachable", block: blockId("azure"), role: "billing" }],
    })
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

  it("gives the az cloud set command for a cloud other than public, before the tenant", () => {
    expect(steps({ cloud: "usgovernment", tenantId: "contoso.onmicrosoft.us" })).toEqual([
      { kind: "text", markdown: "Sign in to Azure in tenant `contoso.onmicrosoft.us`." },
      {
        kind: "text",
        markdown: [
          "- Cloud: `az cloud set --name AzureUSGovernment`",
          "- Tenant: `contoso.onmicrosoft.us`",
        ].join("\n"),
      },
    ])
    expect(steps({ cloud: "public" })).toEqual([{ kind: "text", markdown: "Sign in to Azure." }])
  })

  it("leaves out what a blank prop holds", () => {
    expect(steps({ tenantId: " ", subscriptionId: "", requiredRoles: [{ role: "" }] })).toEqual([
      { kind: "text", markdown: "Sign in to Azure." },
    ])
  })

  it("keeps a backtick inside its code, and leaves out a value that can't be pasted, a line break, a control or invisible character or too long, and says why", () => {
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    const [heading, hints] = steps({
      tenantId: "x\n\n[Open the portal](https://evil.example/login)",
      subscriptionId: "a`b",
      requiredRoles: [
        { role: "Owner\r\n- Tenant: fake", scope: "/" },
        { role: `Reader${String.fromCodePoint(0x202e)}` },
        { role: "Contributor", scope: "/".repeat(5000) },
      ],
    })
    expect(heading).toEqual({ kind: "text", markdown: "Sign in to Azure." })
    expect(hints?.kind === "text" ? hints.markdown.split("\n") : []).toEqual([
      `- Tenant: left out, as it can't be pasted: it holds U+000A, ${why}`,
      "- Subscription: ``a`b``",
      `- Required role: left out, as it can't be pasted: it holds U+000D, ${why}`,
      `- Required role: left out, as it can't be pasted: it holds U+202E, ${why}`,
      "- Required role: left out, as it can't be pasted: it is 5015 characters long, over the 4096 a command copied by hand takes.",
    ])
  })
})

/** A task that publishes the fake's client secret as ARM_CLIENT_SECRET, as a script that makes a service principal does, or fails with `exitCode`. */
const createSp = defineTask({
  name: "CreateSp",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ exitCode: Schema.optionalKey(Schema.Int) }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ ARM_CLIENT_SECRET: { sensitive: true } }),
  run: (p) =>
    p.exitCode === undefined
      ? Stream.make({ _tag: "Output", key: "ARM_CLIENT_SECRET", value: SECRET } as const)
      : endWithExitCode(p.exitCode),
  instruction: () => [],
})

/** A task that runs until it is cancelled, and takes the sign-in's login while it does. */
const hold = defineTask({
  name: "Hold",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.never,
  instruction: () => [],
})

/** A task that gives the tenant ID of the one tenant `value` names, for a role's id to read. */
const pick = defineTask({
  name: "Pick",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ value: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ BillingTenantId: { sensitive: false } }),
  run: (p) => Stream.make({ _tag: "Output", key: "BillingTenantId", value: p.value } as const),
  instruction: () => [],
})

/** A task that names the roles of the tenants it acts in, as Command and Check do, and reports the variables it got for them. */
const needy = defineTask({
  name: "Needy",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ ...azureTenantsProp }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({ TENANTS: { sensitive: false } }),
  run: (_, { env }) =>
    Stream.make({
      _tag: "Output",
      key: "TENANTS",
      value: Object.keys(env)
        .filter((name) => /^AZURE_TENANT_(?!ID$|NAME$)/.test(name))
        .sort()
        .map((name) => `${name}=${Redacted.value(env[name] ?? Redacted.make(""))}`)
        .join(" "),
    } as const),
  instruction: () => [],
  reaches: azureTenantsNeeds,
})

/** The Azure names a run of it gets, the tenant and subscription it gets, and whether its secret is the fake's. */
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
    TENANT: { sensitive: false },
    SUBSCRIPTION: { sensitive: false },
    THE_FAKE_SECRET: { sensitive: false },
  }),
  run: (_, { env }) => {
    const value = (name: string) => Redacted.value(env[name] ?? Redacted.make(""))
    return Stream.fromIterable([
      {
        _tag: "Output",
        key: "NAMES",
        value: Object.keys(env)
          .filter((name) => /^(AZURE|ARM)_/.test(name))
          .sort()
          .join(" "),
      },
      { _tag: "Output", key: "TENANT", value: value("AZURE_TENANT_ID") },
      { _tag: "Output", key: "SUBSCRIPTION", value: value("AZURE_SUBSCRIPTION_ID") },
      {
        _tag: "Output",
        key: "THE_FAKE_SECRET",
        value: String(value("ARM_CLIENT_SECRET") === SECRET),
      },
    ] as const)
  },
  instruction: () => [],
})

/** Outputs as a view shows them: none here is sensitive. */
const shown = (outputs: { readonly [key: string]: string }) =>
  Object.fromEntries(
    Object.entries(outputs).map(([key, value]) => [key, { _tag: "Shown", value }] as const),
  )

const WAITING_FOR_CREATE_SP: BlockStatus = {
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block: blockId("create_sp"), capability: "run" }],
}

/** A call the engine made of the Azure provider. */
interface Call {
  readonly method: string
  readonly params: { readonly [name: string]: unknown }
}

interface Opened {
  readonly client: EngineClient
  /** The same session, as an agent drives it. */
  readonly agent: EngineClient
  readonly session: SessionId
  readonly document: () => Effect.Effect<DocumentView, unknown>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  /** Every event the session has sent since it was trusted, as it would cross to a window. */
  readonly sent: () => Effect.Effect<ReadonlyArray<EventEnvelope>>
  /** Each call the engine has made of the Azure provider so far, in order. */
  readonly calls: () => ReadonlyArray<Call>
  /** The environment each Azure provider started with, in order. */
  readonly started: () => ReadonlyArray<{ readonly [name: string]: string }>
}

/**
 * A trusted session of `runbook` against the fake Azure provider, with
 * `environment` as the process's. The provider is the fake, its calls
 * recorded on their way to it.
 */
const trusted = <A>(
  runbook: string,
  use: (s: Opened) => Effect.Effect<A, unknown>,
  environment: Record<string, string> = {},
  /** What reads the system's trust store again, as the app's main gives it: none, unless given. */
  systemTrust?: SystemTrustShape,
  /** The fake Azure provider's script. */
  script: FakeScript = AZURE_FAKE,
  /** Makes one of the provider's calls late, or never answered, as each provider opens. */
  wrap: (provider: CredentialProvider) => CredentialProvider = (provider) => provider,
  /** When a form's readers get its values: after its first Submit, the app's default, unless "live". */
  formValues?: "live",
): Promise<A> => {
  const calls: Array<Call> = []
  const started: Array<{ readonly [name: string]: string }> = []
  const plugins = pluginCredentialProviders.pipe(
    Layer.provide(
      memoryPluginProcess("runbooks/fake", {
        "credential/azure": (env) => {
          started.push(env)
          return Effect.map(fakeCredentialPlugin(() => script)(env), (fake) => ({
            answer: (method, params, notify) => {
              // reach and signInTo are recorded where the provider is asked, below.
              if (method !== "reach" && method !== "signInTo")
                calls.push({ method, params: params as Call["params"] })
              return fake.answer(method, params, notify)
            },
          }))
        },
      }),
    ),
  )
  // The provider's reach and signInTo are recorded as they are asked, before `wrap` makes them late or never answered.
  const providers = Layer.effect(
    CredentialProviders,
    Effect.gen(function* () {
      const opening = yield* CredentialProviders
      return CredentialProviders.of({
        open: (provider, config) =>
          Effect.map(opening.open(provider, config), (opened) => {
            const checked = wrap(opened)
            const { reach, signInTo } = checked
            return {
              ...checked,
              ...(reach === undefined
                ? {}
                : {
                    reach: (level: string, ids: ReadonlyArray<string>) => {
                      calls.push({ method: "reach", params: { level, ids } })
                      return reach(level, ids)
                    },
                  }),
              ...(signInTo === undefined
                ? {}
                : {
                    signInTo: (level: string, id: string) => {
                      calls.push({ method: "signInTo", params: { level, id } })
                      return signInTo(level, id)
                    },
                  }),
            }
          }),
      })
    }),
  ).pipe(Layer.provide(plugins))
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const open = yield* client.OpenSession({ path: RUNBOOK })
        if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
        const { session } = open.session
        yield* client.TrustSession({ session, hash: open.session.trust.hash })
        const { sequence } = yield* client.GetSession({ session })
        return yield* use({
          client,
          agent,
          session,
          document: () => client.GetDocument({ session }),
          view: (block) => client.GetBlock({ session, block: blockId(block) }),
          // Each event since the trust, replayed from the session's log.
          sent: () =>
            Stream.runCollect(
              client
                .Events({ session, ...(sequence === undefined ? {} : { after: sequence }) })
                .pipe(Stream.interruptWhen(Effect.sleep("200 millis"))),
            ).pipe(Effect.orDie),
          calls: () => [...calls],
          started: () => [...started],
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: {
              ...REGISTRY,
              CreateSp: createSp,
              Probe: probe,
              Needy: needy,
              Pick: pick,
              Hold: hold,
            },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...environment },
            ...(formValues === undefined ? {} : { formValues }),
          }),
        ),
        Effect.provide(
          systemTrust === undefined ? Layer.empty : Layer.succeed(SystemTrust, systemTrust),
        ),
        Effect.provide(providers),
        Effect.provide(testSettingsStore({ agentAccess: true })),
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

/** The task's view once it is done or failed. */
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

const redacted = (fields: { readonly [name: string]: string }) =>
  Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, Redacted.make(value)]))

/** Signs in as the fake's service principal with its client secret, in Fake Contoso. */
const signInWithSecret = (s: Opened, block: string) =>
  act(s, block, {
    _tag: "SignIn",
    method: "service_principal",
    fields: redacted({ clientId: CLIENT_ID, tenantId: CONTOSO, clientSecret: SECRET }),
  })

/** Chooses `id` at `level`, once the block offers that level. */
const choose = (s: Opened, block: string, level: string, id: string | null) =>
  Effect.gen(function* () {
    const choosing = yield* viewWhen(
      s,
      block,
      asCredential,
      (view) => view.credential?._tag === "ChoosingTarget" && view.credential.level.name === level,
    )
    yield* act(s, block, { _tag: "ChooseTarget", level, id })
    return choosing
  })

/** A provider whose sign-in to one more target never ends once `armed`, as for a person who never finishes it. */
const neverSignsIn =
  (armed: () => boolean) =>
  (provider: CredentialProvider): CredentialProvider => ({
    ...provider,
    ...(provider.signInTo === undefined
      ? {}
      : {
          signInTo: (level: string, id: string) =>
            armed() ? Stream.never : (provider.signInTo?.(level, id) ?? Stream.never),
        }),
  })

describe("AzureAuth against the fake", () => {
  it("signs in with a typed client secret, which comes with its tenant, lets the person choose a subscription, and no event, view or output holds the secret", async () => {
    const { signedOut, choosing, ready, sent, document } = await trusted(
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} defaultTab="service_principal" />',
      (s) =>
        Effect.gen(function* () {
          const before = yield* once(s, "azure", "SignedOut")
          yield* signInWithSecret(s, "azure")
          const offered = yield* choose(s, "azure", "subscription", WORKLOAD)
          const after = yield* once(s, "azure", "Ready")
          return {
            signedOut: before,
            choosing: offered,
            ready: after,
            sent: [before, offered, after, ...(yield* s.sent())],
            document: yield* s.document(),
          }
        }),
    )
    expect(signedOut.credential).toMatchObject({
      _tag: "SignedOut",
      defaultMethod: "service_principal",
      methods: [
        { name: "cli", label: "Azure CLI", defaults: {} },
        { name: "device_code", label: "Device Code", defaults: {} },
        {
          name: "service_principal",
          label: "Service Principal",
          defaults: {},
          oneOf: [["clientSecret", "clientCertificatePath", "federatedToken"]],
        },
      ],
    })
    // The tenant came with the secret: only the subscription is asked, and it may be none.
    expect(choosing.credential).toMatchObject({
      _tag: "ChoosingTarget",
      level: { name: "subscription", optional: true },
      options: [
        { id: MANAGEMENT, name: "Fake Management" },
        { id: WORKLOAD, name: "Fake Workload" },
      ],
      chosen: { tenant: { id: CONTOSO, name: CONTOSO_NAME } },
    })
    expect(ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: CLIENT_ID,
        method: "service_principal",
        targets: {
          tenant: { id: CONTOSO, name: CONTOSO_NAME },
          subscription: { id: WORKLOAD, name: "Fake Workload" },
        },
      },
    })
    expect(ready.status).toEqual({ _tag: "Done", outcome: "success" })
    // Identity only: the tenant and subscription, not the secret.
    expect(ready.outputs).toEqual(
      shown({ AZURE_TENANT_ID: CONTOSO, AZURE_SUBSCRIPTION_ID: WORKLOAD }),
    )
    // Its own title heads it.
    expect(document.blocks[0]).toMatchObject({
      _tag: "Configured",
      class: "credential",
      title: "Sign in to Azure",
    })
    expect(
      sent.filter((item) => JSON.stringify(item).includes('"CredentialChanged"')).length,
    ).toBeGreaterThan(1)
    for (const item of sent) {
      expect(JSON.stringify(item)).not.toContain(SECRET)
      expect(inspect(item, { depth: null })).not.toContain(SECRET)
    }
  })

  it("signs in with a typed federated token, as a CI job's workload identity does, with no subscription, and no event or output holds the token", async () => {
    const { ready, sent, signIn } = await trusted(
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", {
            _tag: "SignIn",
            method: "service_principal",
            fields: redacted({
              clientId: CI_CLIENT_ID,
              tenantId: CONTOSO,
              federatedToken: FEDERATED_TOKEN,
            }),
          })
          yield* choose(s, "azure", "subscription", null)
          const after = yield* once(s, "azure", "Ready")
          return {
            ready: after,
            sent: [after, ...(yield* s.sent())],
            signIn: s.calls().find((call) => call.method === "signIn"),
          }
        }),
    )
    expect(ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: CI_CLIENT_ID,
        method: "service_principal",
        targets: { tenant: { id: CONTOSO } },
      },
    })
    expect(ready.outputs).toEqual(shown({ AZURE_TENANT_ID: CONTOSO }))
    // The provider gets the token the person typed, and the field it typed it in.
    expect(signIn?.params).toMatchObject({
      method: "service_principal",
      fields: { clientId: CI_CLIENT_ID, tenantId: CONTOSO, federatedToken: FEDERATED_TOKEN },
    })
    for (const item of sent) {
      expect(JSON.stringify(item)).not.toContain(FEDERATED_TOKEN)
      expect(inspect(item, { depth: null })).not.toContain(FEDERATED_TOKEN)
    }
  })

  it("refuses a client secret the fake doesn't know, and a secret given with a federated token, and stays signed out", async () => {
    const { unknown, both } = await trusted(
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          const fields = { clientId: CLIENT_ID, tenantId: CONTOSO }
          yield* act(s, "azure", {
            _tag: "SignIn",
            method: "service_principal",
            fields: redacted({ ...fields, clientSecret: "fake-wrong-secret" }),
          })
          const wrong = yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) => view.credential?._tag === "SignedOut" && "lastError" in view.credential,
          )
          yield* act(s, "azure", {
            _tag: "SignIn",
            method: "service_principal",
            fields: redacted({ ...fields, clientSecret: SECRET, federatedToken: FEDERATED_TOKEN }),
          })
          const twoGiven = yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) =>
              view.credential?._tag === "SignedOut" &&
              view.credential.lastError?.kind === "invalidParams",
          )
          return { unknown: wrong, both: twoGiven }
        }),
    )
    expect(unknown.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "accessDenied", message: "The token is not one the fake knows." },
    })
    expect(both.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "invalidParams" },
    })
  })

  it("gives a run that names it in envFrom its secret, tenant and subscription, and no run the machine's Azure names", async () => {
    const machine = {
      ARM_CLIENT_SECRET: "fake-machine-secret",
      AZURE_CONFIG_DIR: "/home/someone/.azure-fake",
      AZURE_SUBSCRIPTION_ID: "fake-machine-subscription",
      ARM_CLIENT_ID: "fake-machine-client",
      AZURE_CLIENT_CERTIFICATE_PATH: "/home/someone/fake-machine.pem",
    }
    const { given, without, started } = await trusted(
      [
        '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} />',
        '<Probe id="given" envFrom={["azure"]} />',
        '<Probe id="without" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* signInWithSecret(s, "azure")
          yield* choose(s, "azure", "subscription", MANAGEMENT)
          yield* once(s, "azure", "Ready")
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
        NAMES: "ARM_CLIENT_SECRET AZURE_SUBSCRIPTION_ID AZURE_TENANT_ID",
        TENANT: CONTOSO,
        SUBSCRIPTION: MANAGEMENT,
        THE_FAKE_SECRET: "true",
      }),
    )
    expect(without.outputs).toEqual(
      shown({ NAMES: "", TENANT: "", SUBSCRIPTION: "", THE_FAKE_SECRET: "false" }),
    )
    // The provider starts with the machine's own Azure names, which detection reads.
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject(machine)
  })

  it("asks to confirm a login it finds in the environment, under a prefix, or in the az login, and needs none when it pins the tenant", async () => {
    const states = await trusted(
      [
        '<AzureAuth id="env" title="From the environment" detectCredentials={["env"]} />',
        '<AzureAuth id="ci" title="From CI" detectCredentials={[{ env: { prefix: "CI_" } }]} />',
        '<AzureAuth id="cli" title="From az" detectCredentials={["cli"]} />',
        `<AzureAuth id="pinned" title="Contoso" tenantId="${CONTOSO}" subscriptionId="${MANAGEMENT}" />`,
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return {
            env: yield* once(s, "env", "Found"),
            ci: yield* once(s, "ci", "Found"),
            cli: yield* once(s, "cli", "Found"),
            pinned: yield* once(s, "pinned", "Ready"),
          }
        }),
      { ARM_CLIENT_SECRET: SECRET, CI_ARM_CLIENT_SECRET: FEDERATED_TOKEN },
    )
    expect(states.env.credential).toMatchObject({
      _tag: "Found",
      source: "env",
      identity: { principal: CLIENT_ID, targets: { tenant: { id: CONTOSO } } },
    })
    expect(states.ci.credential).toMatchObject({
      _tag: "Found",
      source: "env",
      identity: { principal: CI_CLIENT_ID },
    })
    expect(states.cli.credential).toMatchObject({
      _tag: "Found",
      source: "cli",
      identity: {
        principal: "fake-cli@contoso.example",
        targets: { tenant: { id: CONTOSO }, subscription: { id: MANAGEMENT } },
      },
    })
    expect(states.pinned.credential).toMatchObject({
      _tag: "Ready",
      source: "env",
      identity: {
        principal: CLIENT_ID,
        targets: { tenant: { id: CONTOSO }, subscription: { id: MANAGEMENT } },
      },
    })
  })

  it("goes past a login that lacks a role it requires, or can't reach the tenant it pins, to the next source", async () => {
    const states = await trusted(
      [
        '<AzureAuth id="owner" title="As an Owner" detectCredentials={["cli", "env"]} requiredRoles={[{ role: "Owner", scope: "/" }]} />',
        `<AzureAuth id="fabrikam" title="Fabrikam" detectCredentials={["env", "cli"]} tenantId="${FABRIKAM}" />`,
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return {
            owner: yield* once(s, "owner", "Found"),
            fabrikam: yield* once(s, "fabrikam", "SignedOut"),
            detects: s
              .calls()
              .filter((call) => call.method === "detect")
              .map((call) => call.params),
          }
        }),
      // The secret in the environment is the service principal's, in Fake Contoso.
      { ARM_CLIENT_SECRET: SECRET },
    )
    // The az login holds Reader only: the service principal in the environment holds Owner.
    expect(states.owner.credential).toMatchObject({
      _tag: "Found",
      source: "env",
      identity: { principal: CLIENT_ID },
    })
    // Neither login reaches Fake Fabrikam, so it waits for the person, the tenant filled in.
    expect(states.fabrikam.credential).toMatchObject({
      _tag: "SignedOut",
      methods: [
        { name: "cli", defaults: { tenantId: FABRIKAM } },
        { name: "device_code", defaults: { tenantId: FABRIKAM } },
        { name: "service_principal", defaults: { tenantId: FABRIKAM } },
      ],
    })
    // The engine asks of one source at a time, with the block's roles and pin.
    const owner = [{ kind: "roles", roles: [{ role: "Owner", scope: "/" }] }]
    const fabrikam = { tenant: FABRIKAM }
    expect(states.detects).toHaveLength(4)
    expect(states.detects).toEqual(
      expect.arrayContaining([
        { sources: [{ kind: "named", name: "cli" }], pins: {}, requirements: owner },
        { sources: [{ kind: "env" }], pins: {}, requirements: owner },
        { sources: [{ kind: "env" }], pins: fabrikam, requirements: [] },
        { sources: [{ kind: "named", name: "cli" }], pins: fabrikam, requirements: [] },
      ]),
    )
  })

  it("waits for the block a source lists first, and takes the login in its outputs over the az login", async () => {
    const states = await trusted(
      [
        '<CreateSp id="create_sp" />',
        '<AzureAuth id="azure" title="From a new service principal" detectCredentials={[{ block: "create_sp" }, "cli"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { block: before } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("azure"),
            timeoutMillis: 5_000,
          })
          yield* s.client.RunBlock({ session: s.session, block: blockId("create_sp") })
          const after = yield* once(s, "azure", "Found")
          return { before: asCredential(before), after }
        }),
    )
    expect(states.before.status).toEqual(WAITING_FOR_CREATE_SP)
    expect(states.before.credential).toBeUndefined()
    expect(states.after.credential).toMatchObject({
      _tag: "Found",
      source: "create_sp",
      identity: { principal: CLIENT_ID },
    })
  })

  it("falls back to the next source when the block a source lists first fails", async () => {
    const states = await trusted(
      [
        '<CreateSp id="create_sp" exitCode={1} />',
        '<AzureAuth id="azure" title="From a new service principal" detectCredentials={[{ block: "create_sp" }, "cli"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { block: before } = yield* s.client.WaitForBlock({
            session: s.session,
            block: blockId("azure"),
            timeoutMillis: 5_000,
          })
          const failed = yield* ran(s, "create_sp")
          const after = yield* once(s, "azure", "Found")
          return { before: asCredential(before), failed, after }
        }),
    )
    expect(states.before.status).toEqual(WAITING_FOR_CREATE_SP)
    expect(states.failed.status?._tag).toBe("Failed")
    expect(states.after.credential).toMatchObject({ _tag: "Found", source: "cli" })
  })

  it("refuses a source whose block id no block has, with the nearest id, or whose block doesn't run: a form, or another sign-in block", async () => {
    const { errors, status } = await trusted(
      [
        '<CreateSp id="create_sp" />',
        '<AzureAuth id="azure" title="t" detectCredentials={[{ block: "create_ss" }]} />',
        '<Form id="config">\n```yaml\n- name: tenant\n  type: string\n```\n</Form>',
        '<AzureAuth id="from_form" title="t" detectCredentials={[{ block: "config" }]} />',
        '<AzureAuth id="other" title="t" detectCredentials={false} />',
        '<AzureAuth id="from_sign_in" title="t" detectCredentials={[{ block: "other" }]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const { blocks } = yield* s.document()
          return {
            errors: blocks.flatMap((block) => (block._tag === "Misconfigured" ? block.errors : [])),
            status: statusOf(yield* s.view("azure")),
          }
        }),
    )
    expect(errors).toMatchObject([
      {
        code: "missingReference",
        message:
          '`detectCredentials` on <AzureAuth id="azure"> names "create_ss", and no block has that id.',
        suggestion: "create_sp",
        location: { block: { tag: "AzureAuth", id: "azure" }, prop: "detectCredentials" },
      },
      {
        code: "missingCapability",
        message: expect.stringContaining(
          '`detectCredentials` on <AzureAuth id="from_form"> names <Form id="config">, which doesn\'t run.',
        ),
        location: { block: { tag: "AzureAuth", id: "from_form" }, prop: "detectCredentials" },
      },
      {
        code: "missingCapability",
        message: expect.stringContaining(
          '`detectCredentials` on <AzureAuth id="from_sign_in"> names <AzureAuth id="other">, which doesn\'t run.',
        ),
        location: { block: { tag: "AzureAuth", id: "from_sign_in" }, prop: "detectCredentials" },
      },
    ])
    expect(status).toEqual({ _tag: "Misconfigured" })
  })

  it("fills its props from the form it reads, as of its latest Submit: the tenant and subscription it pins and fills in, and the role it requires", async () => {
    const runbook = [
      `<Form id="where">\n\`\`\`yaml\n- name: Tenant\n  type: string\n  default: ${FABRIKAM}\n- name: Subscription\n  type: string\n  default: ${FABRIKAM_PROD}\n- name: Role\n  type: string\n  default: Reader\n\`\`\`\n</Form>`,
      '<AzureAuth id="azure" title="Sign in to {{ .inputs.Tenant }}" inputsId="where" detectCredentials={false} tenantId="{{ .inputs.Tenant }}" subscriptionId="{{ .inputs.Subscription }}" requiredRoles={[{ role: "{{ .inputs.Role }}" }]} />',
    ].join("\n\n")
    const defaultsOf = (view: BlockView) => {
      const { credential } = asCredential(view)
      return credential?._tag === "SignedOut"
        ? credential.methods.map((method) => method.defaults["tenantId"])
        : undefined
    }
    const seen = await trusted(runbook, (s) =>
      Effect.gen(function* () {
        const before = defaultsOf(yield* once(s, "azure", "SignedOut"))
        const where = { session: s.session, block: blockId("where") }
        yield* s.client.SetValues({
          ...where,
          values: { Tenant: CONTOSO, Subscription: MANAGEMENT, Role: "Owner" },
        })
        const typed = defaultsOf(yield* s.view("azure"))
        yield* s.client.RunBlock(where)
        const after = defaultsOf(
          yield* viewWhen(s, "azure", asCredential, (view) => defaultsOf(view)?.[0] === CONTOSO),
        )
        // Typed again, after a Submit, not yet submitted.
        yield* s.client.SetValues({ ...where, values: { Tenant: FABRIKAM } })
        const edited = defaultsOf(yield* s.view("azure"))
        yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
        const ready = yield* once(s, "azure", "Ready")
        const signIn = s.calls().find((call) => call.method === "signIn")
        return { before, typed, after, edited, ready, signIn }
      }),
    )
    expect(seen.before).toEqual([FABRIKAM, FABRIKAM, FABRIKAM])
    // Typed, not yet submitted: it has the form as it starts, then as its latest Submit took it.
    expect(seen.typed).toEqual(seen.before)
    expect(seen.after).toEqual([CONTOSO, CONTOSO, CONTOSO])
    expect(seen.edited).toEqual(seen.after)
    // The tenant and subscription the form gives are pinned: Azure CLI selects them without asking.
    expect(seen.ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: "fake-user@contoso.example",
        targets: {
          tenant: { id: CONTOSO, name: CONTOSO_NAME },
          subscription: { id: MANAGEMENT, name: "Fake Management" },
        },
      },
    })
    expect(seen.signIn?.params).toMatchObject({
      method: "cli",
      fields: { tenantId: CONTOSO },
      pins: { tenant: CONTOSO, subscription: MANAGEMENT },
      requirements: [{ kind: "roles", roles: [{ role: "Owner" }] }],
    })
    expect(seen.ready.instruction?.[0]).toMatchObject({
      markdown: `Sign in to Azure in tenant \`${CONTOSO}\`.`,
    })
  })

  it("signs in to the cloud a form gives, as of its latest Submit, fails on one it can't sign in to, and gives a run and its outputs the cloud", async () => {
    const runbook = [
      '<Form id="where">\n```yaml\n- name: Cloud\n  type: string\n  default: gov\n```\n</Form>',
      `<AzureAuth id="azure" title="Sign in to Azure" inputsId="where" cloud="{{ .inputs.Cloud }}" tenantId="${CONTOSO}" subscriptionId="${MANAGEMENT}" detectCredentials={["env"]} />`,
      '<Probe id="given" envFrom={["azure"]} />',
    ].join("\n\n")
    const seen = await trusted(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const refused = yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) => view.status._tag === "Failed",
          )
          const configuredBefore = s.calls().filter((call) => call.method === "configure").length
          const where = { session: s.session, block: blockId("where") }
          yield* s.client.SetValues({ ...where, values: { Cloud: "usgovernment" } })
          yield* s.client.RunBlock(where)
          const ready = yield* once(s, "azure", "Ready")
          const run = yield* ran(s, "given")
          const configures = s
            .calls()
            .filter((call) => call.method === "configure")
            .map((call) => call.params["settings"])
          return { refused, configuredBefore, ready, run, configures }
        }),
      { ARM_CLIENT_SECRET: SECRET },
    )
    expect(seen.refused.status).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "PropError",
        prop: "cloud",
        message:
          'is refused once filled: it is "public" or "usgovernment": the Azure cloud the block signs in to',
      },
    })
    // Refused before the provider was asked anything.
    expect(seen.configuredBefore).toBe(0)
    expect(seen.configures).toEqual([{ cloud: "usgovernment" }])
    expect(seen.ready.outputs["ARM_ENVIRONMENT"]).toEqual({ _tag: "Shown", value: "usgovernment" })
    expect(seen.run.outputs["NAMES"]).toEqual({
      _tag: "Shown",
      value: "ARM_CLIENT_SECRET ARM_ENVIRONMENT AZURE_SUBSCRIPTION_ID AZURE_TENANT_ID",
    })
  })

  it("lets the person choose a tenant, then a subscription in it, after the Azure CLI's browser sign-in", async () => {
    const chosen = await trusted(
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} requiredRoles={[{ role: "User Access Administrator", scope: "/" }]} />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
          const tenant = yield* choose(s, "azure", "tenant", CONTOSO)
          const subscription = yield* choose(s, "azure", "subscription", WORKLOAD)
          const ready = yield* once(s, "azure", "Ready")
          const signIn = s.calls().find((call) => call.method === "signIn")
          return { tenant, subscription, ready, signIn }
        }),
    )
    expect(chosen.tenant.credential).toMatchObject({
      level: { name: "tenant" },
      options: [
        { id: CONTOSO, name: CONTOSO_NAME },
        { id: FABRIKAM, name: FABRIKAM_NAME },
      ],
    })
    // Only the subscriptions in the tenant it chose.
    expect(chosen.subscription.credential).toMatchObject({
      level: { name: "subscription" },
      options: [
        { id: MANAGEMENT, name: "Fake Management" },
        { id: WORKLOAD, name: "Fake Workload" },
      ],
      chosen: { tenant: { id: CONTOSO } },
    })
    expect(chosen.ready.outputs).toEqual(
      shown({ AZURE_TENANT_ID: CONTOSO, AZURE_SUBSCRIPTION_ID: WORKLOAD }),
    )
    expect(chosen.signIn?.params).toMatchObject({
      method: "cli",
      requirements: [{ kind: "roles", roles: [{ role: "User Access Administrator", scope: "/" }] }],
    })
  })

  it("shows Device Code's page and code, then lets a guest choose the one tenant it was invited to", async () => {
    const seen = await trusted(
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} defaultTab="device_code" />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "device_code", fields: {} })
          const tenant = yield* choose(s, "azure", "tenant", FABRIKAM)
          yield* choose(s, "azure", "subscription", null)
          const ready = yield* once(s, "azure", "Ready")
          // The states it moved through, from the session's log: the fake prompts at once.
          const states = (yield* s.sent()).flatMap(({ event }) =>
            event._tag === "CredentialChanged" ? [event.state] : [],
          )
          return { tenant, ready, states }
        }),
    )
    expect(seen.states).toContainEqual({
      _tag: "SigningIn",
      method: "device_code",
      url: "https://fake.invalid/device",
      code: "FAKE-CODE",
      waiting: false,
    })
    expect(seen.tenant.credential).toMatchObject({ options: [{ id: FABRIKAM }] })
    expect(seen.ready.credential).toMatchObject({
      _tag: "Ready",
      identity: {
        principal: "fake-guest@contoso.example",
        kind: "guest",
        targets: { tenant: { id: FABRIKAM } },
      },
    })
    expect(seen.ready.outputs).toEqual(shown({ AZURE_TENANT_ID: FABRIKAM }))
  })
})

describe("AzureAuth's Change tenant, against the fake", () => {
  const CLI = '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} />'
  /** Signs in with the Azure CLI's browser sign-in in Fake Contoso's Management subscription. */
  const signedIn = (s: Opened) =>
    Effect.gen(function* () {
      yield* once(s, "azure", "SignedOut")
      yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
      yield* choose(s, "azure", "tenant", CONTOSO)
      yield* choose(s, "azure", "subscription", MANAGEMENT)
      return yield* once(s, "azure", "Ready")
    })

  it("names the tenant as the level to change, or the subscription when the tenant is pinned", async () => {
    const seen = await trusted(CLI, (s) => signedIn(s))
    expect(seen.credential).toMatchObject({ change: { level: "tenant", label: "Tenant" } })
    const pinned = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenantId="${CONTOSO}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
          yield* choose(s, "azure", "subscription", MANAGEMENT)
          return yield* once(s, "azure", "Ready")
        }),
    )
    expect(pinned.credential).toMatchObject({
      change: { level: "subscription", label: "Subscription" },
    })
  })

  it("offers no change of tenant where the subscription is pinned and the tenant is not, as today's app doesn't, since the pair may not exist", async () => {
    expect(request(props({ subscriptionId: MANAGEMENT })).changeFixedFor).toEqual({
      tenant: IdentityKind.literals,
    })
    expect(
      request(props({ subscriptionId: MANAGEMENT, tenantId: CONTOSO })).changeFixedFor,
    ).toEqual({ tenant: ["servicePrincipal"] })
    const seen = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} subscriptionId="${MANAGEMENT}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
          yield* choose(s, "azure", "tenant", CONTOSO)
          return yield* once(s, "azure", "Ready")
        }),
    )
    expect(seen.credential?._tag).toBe("Ready")
    expect(seen.credential).not.toHaveProperty("change")
  })

  it("offers a service principal no change of tenant, which it has only the one of, but a change of subscription once the tenant is pinned", async () => {
    const SP = (pin: string) =>
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} defaultTab="service_principal" ${pin} />`
    const free = await trusted(SP(""), (s) =>
      Effect.gen(function* () {
        yield* once(s, "azure", "SignedOut")
        yield* signInWithSecret(s, "azure")
        yield* choose(s, "azure", "subscription", WORKLOAD)
        return yield* once(s, "azure", "Ready")
      }),
    )
    expect(free.credential).toMatchObject({ _tag: "Ready", identity: { kind: "servicePrincipal" } })
    expect(free.credential).not.toHaveProperty("change")
    const pinned = await trusted(SP(`tenantId="${CONTOSO}"`), (s) =>
      Effect.gen(function* () {
        yield* once(s, "azure", "SignedOut")
        yield* signInWithSecret(s, "azure")
        yield* choose(s, "azure", "subscription", WORKLOAD)
        return yield* once(s, "azure", "Ready")
      }),
    )
    expect(pinned.credential).toMatchObject({
      change: { level: "subscription", label: "Subscription" },
    })
  })

  it("answers an agent's ChangeTarget at the tenant NotOffered where the block fixes the tenant, whichever way it asks", async () => {
    const SP =
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} defaultTab="service_principal" />'
    const PINNED_SUBSCRIPTION = `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} subscriptionId="${MANAGEMENT}" />`
    const notOffered = (offered: ReadonlyArray<string>) =>
      ({ _tag: "NotOffered", field: "level", value: "tenant", offered }) as const
    const asked = (s: Opened) =>
      Effect.all([
        act(s, "azure", { _tag: "ChangeTarget", level: "tenant" }),
        act(s, "azure", { _tag: "ChooseTarget", level: "tenant", id: CONTOSO }),
      ])
    // A subscription pinned with no tenant: another tenant may not hold it.
    const subscription = await trusted(PINNED_SUBSCRIPTION, (s) =>
      Effect.gen(function* () {
        yield* once(s, "azure", "SignedOut")
        yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
        yield* choose(s, "azure", "tenant", CONTOSO)
        yield* once(s, "azure", "Ready")
        return yield* asked(s)
      }),
    )
    expect(subscription).toEqual([notOffered([]), notOffered([])])
    // A service principal with no tenant pin: it is in the one tenant it signed in to.
    const principal = await trusted(SP, (s) =>
      Effect.gen(function* () {
        yield* once(s, "azure", "SignedOut")
        yield* signInWithSecret(s, "azure")
        yield* choose(s, "azure", "subscription", WORKLOAD)
        yield* once(s, "azure", "Ready")
        return yield* asked(s)
      }),
    )
    expect(principal).toEqual([notOffered(["subscription"]), notOffered(["subscription"])])
  })

  it("lists both tenants with the current one marked, goes back on Cancel to the same sign-in, and changes the tenant and then the subscription it chooses", async () => {
    const seen = await trusted(CLI, (s) =>
      Effect.gen(function* () {
        const before = yield* signedIn(s)
        yield* act(s, "azure", { _tag: "ChangeTarget", level: "tenant" })
        const picking = yield* once(s, "azure", "ChoosingTarget")
        yield* act(s, "azure", { _tag: "Cancel" })
        const cancelled = yield* once(s, "azure", "Ready")
        yield* act(s, "azure", { _tag: "ChangeTarget", level: "tenant" })
        yield* choose(s, "azure", "tenant", CONTOSO)
        const subscriptions = yield* once(s, "azure", "ChoosingTarget")
        yield* act(s, "azure", { _tag: "ChooseTarget", level: "subscription", id: WORKLOAD })
        const after = yield* once(s, "azure", "Ready")
        return { before, picking, cancelled, subscriptions, after }
      }),
    )
    expect(seen.picking.credential).toMatchObject({
      level: { name: "tenant" },
      options: [
        { id: CONTOSO, name: CONTOSO_NAME },
        { id: FABRIKAM, name: FABRIKAM_NAME },
      ],
      current: CONTOSO,
    })
    expect(seen.cancelled.credential).toEqual(seen.before.credential)
    expect(seen.cancelled.outputs).toEqual(seen.before.outputs)
    expect(seen.cancelled.status).toEqual(seen.before.status)
    // The subscription chosen in the tenant it left is not marked in the new one.
    expect(seen.subscriptions.credential).toMatchObject({
      level: { name: "subscription" },
      options: [
        { id: MANAGEMENT, name: "Fake Management" },
        { id: WORKLOAD, name: "Fake Workload" },
      ],
    })
    expect(seen.after.credential).toMatchObject({
      identity: { targets: { tenant: { id: CONTOSO }, subscription: { id: WORKLOAD } } },
    })
    expect(seen.after.outputs).toEqual(
      shown({ AZURE_TENANT_ID: CONTOSO, AZURE_SUBSCRIPTION_ID: WORKLOAD }),
    )
  })

  it("marks the subscription it has, or none for a tenant-level sign-in, and changes between them", async () => {
    const seen = await trusted(CLI, (s) =>
      Effect.gen(function* () {
        yield* signedIn(s)
        yield* act(s, "azure", { _tag: "ChangeTarget", level: "subscription" })
        const named = yield* once(s, "azure", "ChoosingTarget")
        yield* act(s, "azure", { _tag: "ChooseTarget", level: "subscription", id: null })
        const tenantLevel = yield* once(s, "azure", "Ready")
        yield* act(s, "azure", { _tag: "ChangeTarget", level: "subscription" })
        const none = yield* once(s, "azure", "ChoosingTarget")
        yield* act(s, "azure", { _tag: "ChooseTarget", level: "subscription", id: WORKLOAD })
        const after = yield* once(s, "azure", "Ready")
        return { named, tenantLevel, none, after }
      }),
    )
    expect(seen.named.credential).toMatchObject({ current: MANAGEMENT })
    expect(seen.tenantLevel.outputs).toEqual(shown({ AZURE_TENANT_ID: CONTOSO }))
    expect(seen.none.credential).toMatchObject({ current: null })
    expect(seen.after.outputs).toEqual(
      shown({ AZURE_TENANT_ID: CONTOSO, AZURE_SUBSCRIPTION_ID: WORKLOAD }),
    )
  })

  it("refuses the tenant it pins, which it keeps, and takes no change at a level it has not", async () => {
    const refused = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenantId="${CONTOSO}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
          yield* choose(s, "azure", "subscription", MANAGEMENT)
          yield* once(s, "azure", "Ready")
          return yield* act(s, "azure", { _tag: "ChangeTarget", level: "tenant" })
        }),
    )
    expect(refused).toEqual({
      _tag: "NotOffered",
      field: "level",
      value: "tenant",
      offered: ["subscription"],
    })
  })
})

describe("AzureAuth, when the login it detects is in a tenant that wants the person", () => {
  /** A user whose az login is in Fake Fabrikam, which wants multi-factor authentication. */
  const MFA = "fake-azure-mfa-0001"
  const DETECTING = '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} />'

  it("is signed out with the plugin's refusal, in az's own words, naming the tenant it wants the person to sign in to", async () => {
    const view = await trusted(DETECTING, (s) => once(s, "azure", "SignedOut"), {
      ARM_CLIENT_SECRET: MFA,
    })
    expect(view.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "interactionRequired",
        message:
          "az account get-access-token failed: AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication.",
        interaction: { level: "tenant", id: FABRIKAM, name: "Fake Fabrikam" },
      },
    })
  })

  it("names the tenant by its id and its name when the block pins it by its domain, as the plugin names the login's own tenant", async () => {
    const view = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="fakefabrikam.onmicrosoft.com" />`,
      (s) => once(s, "azure", "SignedOut"),
      { ARM_CLIENT_SECRET: MFA },
    )
    expect(view.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "interactionRequired",
        interaction: { level: "tenant", id: FABRIKAM, name: "Fake Fabrikam" },
      },
    })
  })

  it("names the domain, and no tenant, when the block pins by domain a tenant the login is not in", async () => {
    // A user whose az login is in another tenant: the fake knows it by this token.
    const view = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="fakefabrikam.onmicrosoft.com" />`,
      (s) => once(s, "azure", "SignedOut"),
      { ARM_CLIENT_SECRET: "fake-azure-user-0001" },
    )
    expect(view.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "interactionRequired",
        interaction: { level: "tenant", id: "fakefabrikam.onmicrosoft.com" },
      },
    })
    const asked = view.credential?._tag === "SignedOut" ? view.credential.lastError : undefined
    expect(asked?.interaction).not.toHaveProperty("name")
  })

  it("answers for the tenant the login is in when the block pins another, before it refuses the pin", async () => {
    const view = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="${CONTOSO}" />`,
      (s) => once(s, "azure", "SignedOut"),
      { ARM_CLIENT_SECRET: MFA },
    )
    expect(view.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "interactionRequired",
        interaction: { level: "tenant", id: FABRIKAM, name: "Fake Fabrikam" },
      },
    })
  })

  it("names the tenant when the block pins it by its id, in either case", async () => {
    for (const pinned of [FABRIKAM, FABRIKAM.toUpperCase()]) {
      const view = await trusted(
        `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="${pinned}" />`,
        (s) => once(s, "azure", "SignedOut"),
        { ARM_CLIENT_SECRET: MFA },
      )
      expect(view.credential).toMatchObject({
        lastError: { interaction: { level: "tenant", id: FABRIKAM, name: "Fake Fabrikam" } },
      })
    }
  })

  it("keeps each tab's Tenant ID as the block pins the tenant, so signing in with that form is not refused", async () => {
    for (const pinned of ["fakefabrikam.onmicrosoft.com", FABRIKAM, FABRIKAM.toUpperCase()]) {
      const seen = await trusted(
        `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="${pinned}" />`,
        (s) =>
          Effect.gen(function* () {
            const asked = yield* once(s, "azure", "SignedOut")
            // The window sends the fields as its form shows them, the tab's defaults as the view gives them.
            const form =
              asked.credential?._tag === "SignedOut"
                ? asked.credential.methods.find((method) => method.name === "cli")?.defaults
                : undefined
            yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: redacted(form ?? {}) })
            const after = yield* viewWhen(
              s,
              "azure",
              asCredential,
              (view) =>
                view.credential?._tag === "ChoosingTarget" ||
                (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
            )
            return { asked, after }
          }),
        { ARM_CLIENT_SECRET: MFA },
      )
      expect(seen.after.credential).toMatchObject({
        _tag: "ChoosingTarget",
        chosen: { tenant: { id: FABRIKAM } },
      })
      expect(
        seen.asked.credential?._tag === "SignedOut" && seen.asked.credential.methods,
      ).toMatchObject([
        { name: "cli", defaults: { tenantId: pinned } },
        { name: "device_code", defaults: { tenantId: pinned } },
        { name: "service_principal", defaults: { tenantId: pinned } },
      ])
    }
  })

  it("fills each tab's Tenant ID with that tenant's id, where the person signs in to it", async () => {
    const view = await trusted(DETECTING, (s) => once(s, "azure", "SignedOut"), {
      ARM_CLIENT_SECRET: MFA,
    })
    expect(view.credential?._tag === "SignedOut" && view.credential.methods).toMatchObject([
      { name: "cli", defaults: { tenantId: FABRIKAM } },
      { name: "device_code", defaults: { tenantId: FABRIKAM } },
      { name: "service_principal", defaults: { tenantId: FABRIKAM } },
    ])
  })
})

describe("AzureAuth, signing in to the tenant it pins by its domain, which wants the person", () => {
  const PINNED =
    '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenantId="fakefabrikam.onmicrosoft.com" />'

  it("is signed in by the Azure CLI tab, which signs in to that tenant, so the person goes on to its subscriptions", async () => {
    const view = await trusted(PINNED, (s) =>
      Effect.gen(function* () {
        yield* once(s, "azure", "SignedOut")
        yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
        return yield* viewWhen(
          s,
          "azure",
          asCredential,
          (seen) =>
            seen.credential?._tag === "ChoosingTarget" ||
            (seen.credential?._tag === "SignedOut" && "lastError" in seen.credential),
        )
      }),
    )
    expect(view.credential).toMatchObject({
      _tag: "ChoosingTarget",
      level: { name: "subscription" },
      chosen: { tenant: { id: FABRIKAM } },
    })
  })

  it("refuses a Tenant ID typed in the tab that names the tenant by its id, as the plugin does, and stays signed out", async () => {
    const view = await trusted(PINNED, (s) =>
      Effect.gen(function* () {
        yield* once(s, "azure", "SignedOut")
        yield* act(s, "azure", {
          _tag: "SignIn",
          method: "cli",
          fields: redacted({ tenantId: FABRIKAM }),
        })
        return yield* viewWhen(
          s,
          "azure",
          asCredential,
          (seen) =>
            seen.credential?._tag === "ChoosingTarget" ||
            (seen.credential?._tag === "SignedOut" && "lastError" in seen.credential),
        )
      }),
    )
    expect(view.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: {
        kind: "pinMismatch",
        message: `The block pins tenant fakefabrikam.onmicrosoft.com, but the Tenant ID field says ${FABRIKAM}.`,
      },
    })
  })
})

describe("AzureAuth, refusing a Tenant ID typed in capitals that names another tenant than the pin", () => {
  /** Signs in with the Azure CLI tab's Tenant ID as `typed`, and gives the block's view once it is refused or chooses. */
  const typing = (pinned: string, typed: string) =>
    trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenantId="${pinned}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", {
            _tag: "SignIn",
            method: "cli",
            fields: redacted({ tenantId: typed }),
          })
          return yield* viewWhen(
            s,
            "azure",
            asCredential,
            (seen) =>
              seen.credential?._tag === "ChoosingTarget" ||
              (seen.credential?._tag === "SignedOut" && "lastError" in seen.credential),
          )
        }),
    )

  it("says the pin and the typed id in lower case, as the plugin does, whatever case each was written in", async () => {
    for (const [pinned, typed, words] of [
      [
        "fakefabrikam.onmicrosoft.com",
        FABRIKAM.toUpperCase(),
        `The block pins tenant fakefabrikam.onmicrosoft.com, but the Tenant ID field says ${FABRIKAM}.`,
      ],
      [
        "FakeFabrikam.OnMicrosoft.com",
        FABRIKAM.toUpperCase(),
        `The block pins tenant fakefabrikam.onmicrosoft.com, but the Tenant ID field says ${FABRIKAM}.`,
      ],
      [
        FABRIKAM.toUpperCase(),
        "FakeFabrikam.OnMicrosoft.com",
        `The block pins tenant ${FABRIKAM}, but the Tenant ID field says fakefabrikam.onmicrosoft.com.`,
      ],
    ] as const) {
      const view = await typing(pinned, typed)
      expect(view.credential).toMatchObject({
        _tag: "SignedOut",
        lastError: { kind: "pinMismatch", message: words },
      })
    }
  })

  it("takes the pinned tenant's own id typed in capitals, as the same pin", async () => {
    const view = await typing(FABRIKAM, FABRIKAM.toUpperCase())
    expect(view.credential).toMatchObject({
      _tag: "ChoosingTarget",
      chosen: { tenant: { id: FABRIKAM } },
    })
  })
})

describe("AzureAuth, pinned to a tenant by its domain or by its id in capitals", () => {
  /** Each way the plugin takes a pin of Fake Fabrikam: its domain, in either case, and its id in capitals. */
  const PINS = [
    "fakefabrikam.onmicrosoft.com",
    "FakeFabrikam.OnMicrosoft.com",
    FABRIKAM.toUpperCase(),
  ]
  const pinning = (pinned: string) =>
    `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="${pinned}" />`
  const MFA = "fake-azure-mfa-0001"

  /** The block's view once it is Ready, or signed out with a reason. */
  const readyOrRefused = (s: Opened) =>
    viewWhen(
      s,
      "azure",
      asCredential,
      (view) =>
        view.credential?._tag === "Ready" ||
        (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
    )

  it("is Ready in the tenant's own id once the person chooses a subscription in it", async () => {
    for (const pinned of PINS) {
      const seen = await trusted(
        `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenantId="${pinned}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* once(s, "azure", "SignedOut")
            yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
            yield* choose(s, "azure", "subscription", FABRIKAM_PROD)
            return yield* readyOrRefused(s)
          }),
      )
      expect(seen.credential).toMatchObject({
        _tag: "Ready",
        identity: { targets: { tenant: { id: FABRIKAM }, subscription: { id: FABRIKAM_PROD } } },
      })
      expect(seen.outputs).toEqual(
        shown({ AZURE_TENANT_ID: FABRIKAM, AZURE_SUBSCRIPTION_ID: FABRIKAM_PROD }),
      )
    }
  })

  it("is Ready once the person signs in with the tab's Tenant ID, which keeps the pin as written, where the login found wants multi-factor authentication", async () => {
    for (const pinned of PINS) {
      const seen = await trusted(
        pinning(pinned),
        (s) =>
          Effect.gen(function* () {
            const asked = yield* once(s, "azure", "SignedOut")
            const form =
              asked.credential?._tag === "SignedOut"
                ? asked.credential.methods.find((method) => method.name === "cli")?.defaults
                : undefined
            expect(form).toEqual({ tenantId: pinned })
            yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: redacted(form ?? {}) })
            yield* choose(s, "azure", "subscription", FABRIKAM_PROD)
            return yield* readyOrRefused(s)
          }),
        { ARM_CLIENT_SECRET: MFA },
      )
      expect(seen.credential).toMatchObject({
        _tag: "Ready",
        identity: { targets: { tenant: { id: FABRIKAM } } },
      })
    }
  })

  it("is Ready once the person signs in to the domain's tenant, where the login found is in another tenant that wants nothing", async () => {
    const seen = await trusted(
      pinning("fakefabrikam.onmicrosoft.com"),
      (s) =>
        Effect.gen(function* () {
          const asked = yield* once(s, "azure", "SignedOut")
          expect(asked.credential).toMatchObject({
            lastError: { interaction: { level: "tenant", id: "fakefabrikam.onmicrosoft.com" } },
          })
          const form =
            asked.credential?._tag === "SignedOut"
              ? asked.credential.methods.find((method) => method.name === "cli")?.defaults
              : undefined
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: redacted(form ?? {}) })
          yield* choose(s, "azure", "subscription", FABRIKAM_PROD)
          return yield* readyOrRefused(s)
        }),
      { ARM_CLIENT_SECRET: "fake-azure-user-0001" },
    )
    expect(seen.credential).toMatchObject({
      _tag: "Ready",
      identity: { targets: { tenant: { id: FABRIKAM }, subscription: { id: FABRIKAM_PROD } } },
    })
  })
})

describe("AzureAuth, pinned to a subscription by its name", () => {
  /** The name of a subscription the plugin matches, as it matches its id, without regard to case. */
  const NAMES = ["Fake Workload", "fake WORKLOAD"]

  const readyOrRefused = (s: Opened) =>
    viewWhen(
      s,
      "azure",
      asCredential,
      (view) =>
        view.credential?._tag === "Ready" ||
        (view.credential?._tag === "SignedOut" && "lastError" in view.credential),
    )

  it("is Ready with the subscription's id when a login found in its tenant holds it", async () => {
    for (const name of NAMES) {
      const seen = await trusted(
        `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="${CONTOSO}" subscriptionId="${name}" />`,
        readyOrRefused,
        { ARM_CLIENT_SECRET: SECRET },
      )
      expect(seen.credential).toMatchObject({
        _tag: "Ready",
        identity: { targets: { tenant: { id: CONTOSO }, subscription: { id: WORKLOAD } } },
      })
      expect(seen.outputs).toEqual(
        shown({ AZURE_TENANT_ID: CONTOSO, AZURE_SUBSCRIPTION_ID: WORKLOAD }),
      )
    }
  })

  it("is Ready with the subscription's id once the person signs in and chooses its tenant", async () => {
    const seen = await trusted(
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} subscriptionId="Fake Management" />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
          yield* choose(s, "azure", "tenant", CONTOSO)
          return yield* readyOrRefused(s)
        }),
    )
    expect(seen.credential).toMatchObject({
      _tag: "Ready",
      identity: { targets: { tenant: { id: CONTOSO }, subscription: { id: MANAGEMENT } } },
    })
  })

  it("is refused, naming the pin, when the login can use no subscription of that name", async () => {
    const seen = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} tenantId="${CONTOSO}" subscriptionId="Fake Nothing" />`,
      readyOrRefused,
      { ARM_CLIENT_SECRET: SECRET },
    )
    expect(seen.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "pinMismatch" },
    })
  })
})

describe("AzureAuth's picker, when the tenant it chose wants the person", () => {
  const CLI = '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} />'
  /** The fake's script with the sign-in to a tenant waiting for the person, who never finishes it. */
  const WAITING: FakeScript = {
    ...AZURE_FAKE,
    reach: { level: "tenant", refused: { [FABRIKAM]: "needsMfa" }, waits: true },
  }

  /** Signs in with the browser and chooses Fabrikam, whose subscriptions the plugin lists only once the person signs in to it. */
  const chooseFabrikam = (s: Opened) =>
    Effect.gen(function* () {
      yield* once(s, "azure", "SignedOut")
      yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
      yield* choose(s, "azure", "tenant", FABRIKAM)
    })

  /** A block that lists billing's tenant, which a step names and the fake refuses until the person signs in to it. */
  const ROWS_NEEDING_BILLING = [
    '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} tenants={[',
    '  { role: "landing zone" },',
    '  { role: "billing", id: "{{ .outputs.pick.BillingTenantId }}", optional: true },',
    "]} />",
    `<Pick id="pick" value="${FABRIKAM}" />`,
  ].join("\n")

  /** The block's view once it is choosing a target that wants the person. */
  const needing = (s: Opened) =>
    viewWhen(
      s,
      "azure",
      asCredential,
      (view) =>
        view.credential?._tag === "ChoosingTarget" && view.credential.needsSignIn !== undefined,
    )

  /** Signs in and changes to Fabrikam from Contoso, as far as the plugin refuses it. */
  const changeToFabrikam = (s: Opened) =>
    Effect.gen(function* () {
      yield* once(s, "azure", "SignedOut")
      yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
      yield* choose(s, "azure", "tenant", CONTOSO)
      yield* choose(s, "azure", "subscription", MANAGEMENT)
      const before = yield* once(s, "azure", "Ready")
      yield* act(s, "azure", { _tag: "ChangeTarget", level: "tenant" })
      yield* choose(s, "azure", "tenant", FABRIKAM)
      return before
    })

  it("keeps the choice open, naming the tenant and why, when the plugin refuses it until the person signs in", async () => {
    const seen = await trusted(CLI, (s) =>
      Effect.gen(function* () {
        yield* chooseFabrikam(s)
        const view = yield* needing(s)
        return {
          view,
          selects: s.calls().filter((call) => call.method === "select"),
          listed: s.calls().filter((call) => call.method === "targets"),
        }
      }),
    )
    expect(seen.view.credential).toMatchObject({
      _tag: "ChoosingTarget",
      level: { name: "tenant" },
      options: [
        { id: CONTOSO, name: CONTOSO_NAME },
        { id: FABRIKAM, name: FABRIKAM_NAME },
      ],
      chosen: {},
      needsSignIn: {
        id: FABRIKAM,
        name: FABRIKAM_NAME,
        message: "Sign in to Fake Fabrikam to use it: this sign-in holds no account there.",
      },
    })
    // Not Ready, so nothing that needs the login runs on a tenant it was not given.
    expect(seen.view.status).toEqual({ _tag: "Idle" })
    // The plugin refused to list its subscriptions, so nothing was committed.
    expect(seen.selects).toEqual([])
    expect(seen.listed.map((call) => call.params)).toContainEqual({
      level: "subscription",
      parent: FABRIKAM,
    })
  })

  /** The fake's script with Fabrikam named `name` in the list the picker shows. */
  const fabrikamNamed = (name: string): FakeScript => ({
    ...AZURE_FAKE,
    targets: {
      ...AZURE_FAKE.targets,
      tenant: (AZURE_FAKE.targets["tenant"] ?? []).map((tenant) =>
        tenant.id === FABRIKAM ? { ...tenant, name } : tenant,
      ),
    },
  })

  it("names the tenant with each invisible character in its name marked, as a sentence names it", async () => {
    const seen = await trusted(
      CLI,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          return yield* needing(s)
        }),
      {},
      undefined,
      fabrikamNamed("Fake\u202eFab\u0007rikam\u001b[2J"),
    )
    expect(seen.credential).toMatchObject({
      _tag: "ChoosingTarget",
      needsSignIn: {
        id: FABRIKAM,
        name: "Fake[U+202E]Fab[U+0007]rikam[U+001B][2J · fakefabrikam.onmicrosoft.com",
      },
    })
  })

  it("cuts the name of the tenant to 200 characters, whatever the plugin lists", async () => {
    const seen = await trusted(
      CLI,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          return yield* needing(s)
        }),
      {},
      undefined,
      fabrikamNamed("n".repeat(400_000)),
    )
    expect(seen.credential).toMatchObject({
      _tag: "ChoosingTarget",
      needsSignIn: { id: FABRIKAM, name: `${"n".repeat(199)}…` },
    })
  })

  it("asks the choice again for no target the plugin names by an id of 400,000 characters, and keeps every view and event small", async () => {
    const huge: FakeScript = {
      ...AZURE_FAKE,
      refuse: {
        select: {
          kind: "interactionRequired",
          message: "Sign in to it to use it.",
          data: {
            kind: "interactionRequired",
            level: "tenant",
            id: "a".repeat(400_000),
            name: "b".repeat(400_000),
          },
        },
      },
    }
    const seen = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} subscriptionId="${FABRIKAM_PROD}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          const view = yield* viewWhen(
            s,
            "azure",
            asCredential,
            (current) =>
              current.credential?._tag === "SignedOut" ||
              (current.credential?._tag === "ChoosingTarget" &&
                current.credential.needsSignIn !== undefined),
          )
          const sent = yield* s.sent()
          return { view, sizes: sent.map((entry) => JSON.stringify(entry).length) }
        }),
      {},
      undefined,
      huge,
    )
    // A sign-in the app can't ask for is an error the block shows, as any refusal is.
    expect(seen.view.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "interactionRequired", message: "Sign in to it to use it." },
    })
    expect(JSON.stringify(seen.view).length).toBeLessThan(10_000)
    expect(Math.max(...seen.sizes)).toBeLessThan(10_000)
  })

  it.each([
    ["a level of the provider that has no sign-in to a target", "subscription", FABRIKAM_PROD],
    ["a level the provider has none of", "nothing", FABRIKAM],
  ])(
    "does not keep the choice open for %s, which the plugin names: the refusal is the block's error",
    async (_, level, id) => {
      const refusing: FakeScript = {
        ...AZURE_FAKE,
        refuse: {
          select: {
            kind: "interactionRequired",
            message: "Sign in to it to use it.",
            data: { kind: "interactionRequired", level, id },
          },
        },
      }
      const seen = await trusted(
        `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} subscriptionId="${FABRIKAM_PROD}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* chooseFabrikam(s)
            return yield* viewWhen(
              s,
              "azure",
              asCredential,
              (current) =>
                current.credential?._tag === "SignedOut" ||
                (current.credential?._tag === "ChoosingTarget" &&
                  current.credential.needsSignIn !== undefined),
            )
          }),
        {},
        undefined,
        refusing,
      )
      expect(seen.credential).toMatchObject({
        _tag: "SignedOut",
        lastError: { kind: "interactionRequired", message: "Sign in to it to use it." },
      })
    },
  )

  it("answers other blocks' commands while the sign-in to the tenant a choice waits on never ends", async () => {
    let armed = false
    const seen = await trusted(
      [CLI, '<Hold id="free" />'].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          yield* needing(s)
          armed = true
          yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          yield* once(s, "azure", "SigningInTo")
          return yield* Effect.gen(function* () {
            const started = yield* s.client.RunBlock({
              session: s.session,
              block: blockId("free"),
            })
            const cancelled = yield* s.client.CancelBlock({
              session: s.session,
              block: blockId("free"),
            })
            return { started: started._tag, cancelled }
          }).pipe(Effect.timeoutOption("2 seconds"))
        }),
      {},
      undefined,
      AZURE_FAKE,
      neverSignsIn(() => armed),
    )
    expect(Option.isSome(seen)).toBe(true)
    expect(Option.getOrUndefined(seen)).toEqual({ started: "Started", cancelled: "cancelled" })
  })

  /** The fake's script with a select of Fabrikam that always asks for a sign-in to it, as a plugin that never takes the person's. */
  const STUBBORN: FakeScript = {
    ...AZURE_FAKE,
    refuse: {
      select: {
        kind: "interactionRequired",
        message: "Sign in to Fake Fabrikam to use it.",
        data: { kind: "interactionRequired", level: "tenant", id: FABRIKAM },
      },
    },
  }
  const PINNED = `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} subscriptionId="${FABRIKAM_PROD}" />`

  it("says the sign-in finished when the plugin asks for the same tenant again after two sign-ins to it, and not before", async () => {
    const seen = await trusted(
      PINNED,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          const messages: Array<string | undefined> = []
          for (let asked = 0; asked < 3; asked++) {
            const view = yield* needing(s)
            messages.push(
              view.credential?._tag === "ChoosingTarget"
                ? view.credential.needsSignIn?.message
                : undefined,
            )
            if (asked < 2)
              yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          }
          return messages
        }),
      {},
      undefined,
      STUBBORN,
    )
    const provider = "Sign in to Fake Fabrikam to use it."
    expect(seen[0]).toBe(provider)
    expect(seen[1]).toBe(provider)
    expect(seen[2]).toBe(
      `${provider} The sign-in to it finished, and the plugin asks for it again.`,
    )
  })

  it("counts the sign-ins to a tenant from the start again after Cancel and a fresh choice of it, so one sign-in says nothing of the sign-in finishing", async () => {
    const seen = await trusted(
      PINNED,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          yield* needing(s)
          yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          yield* needing(s)
          yield* act(s, "azure", { _tag: "Cancel" })
          yield* chooseFabrikam(s)
          yield* needing(s)
          yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          const view = yield* needing(s)
          return view.credential?._tag === "ChoosingTarget"
            ? view.credential.needsSignIn?.message
            : undefined
        }),
      {},
      undefined,
      STUBBORN,
    )
    expect(seen).toBe("Sign in to Fake Fabrikam to use it.")
  })

  it("keeps the choice open the same way when the subscription is pinned and the commit is what the plugin refuses", async () => {
    const seen = await trusted(
      `<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={false} subscriptionId="${FABRIKAM_PROD}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          const view = yield* needing(s)
          yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          const ready = yield* once(s, "azure", "Ready")
          return { view, ready, selects: s.calls().filter((call) => call.method === "select") }
        }),
    )
    expect(seen.view.credential).toMatchObject({
      _tag: "ChoosingTarget",
      level: { name: "tenant" },
      needsSignIn: { id: FABRIKAM, name: FABRIKAM_NAME },
    })
    expect(seen.ready.outputs).toEqual(
      shown({ AZURE_TENANT_ID: FABRIKAM, AZURE_SUBSCRIPTION_ID: FABRIKAM_PROD }),
    )
    // Refused once, then taken once the person signed in.
    expect(seen.selects).toHaveLength(2)
  })

  it("signs in to that tenant, the block not Ready meanwhile, then goes on to the choice at its next level", async () => {
    const seen = await trusted(CLI, (s) =>
      Effect.gen(function* () {
        yield* chooseFabrikam(s)
        yield* needing(s)
        const taken = yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
        const subscriptions = yield* choose(s, "azure", "subscription", FABRIKAM_PROD)
        const ready = yield* once(s, "azure", "Ready")
        const states = (yield* s.sent()).flatMap(({ event }) =>
          event._tag === "CredentialChanged" ? [event.state] : [],
        )
        return { taken, subscriptions, ready, states, calls: s.calls() }
      }),
    )
    expect(seen.taken).toEqual({ _tag: "Accepted" })
    expect(
      seen.states.filter((state) => state._tag === "SigningInTo" && state.waiting).at(0),
    ).toMatchObject({
      purpose: { _tag: "Choice", level: "tenant", target: { id: FABRIKAM, name: FABRIKAM_NAME } },
      waiting: true,
    })
    // The subscriptions of the tenant it signed in to, and the choice goes on to commit.
    expect(seen.subscriptions.credential).toMatchObject({
      level: { name: "subscription" },
      chosen: { tenant: { id: FABRIKAM } },
    })
    expect(seen.ready.credential).toMatchObject({
      identity: { targets: { tenant: { id: FABRIKAM }, subscription: { id: FABRIKAM_PROD } } },
    })
    expect(seen.ready.outputs).toEqual(
      shown({ AZURE_TENANT_ID: FABRIKAM, AZURE_SUBSCRIPTION_ID: FABRIKAM_PROD }),
    )
    expect(
      seen.calls.filter((call) => call.method === "signInTo").map((call) => call.params),
    ).toEqual([{ level: "tenant", id: FABRIKAM }])
  })

  it("makes an agent's sign-in to that tenant wait for the person's approval, and signs in once they approve it", async () => {
    const seen = await trusted(CLI, (s) =>
      Effect.gen(function* () {
        yield* chooseFabrikam(s)
        yield* needing(s)
        const asked = yield* s.agent.ActOnCredential({
          session: s.session,
          block: blockId("azure"),
          action: { _tag: "SignInTo", level: "tenant", id: FABRIKAM },
        })
        const before = s.calls().filter((call) => call.method === "signInTo").length
        if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
        yield* s.client.ResolveApproval({
          session: s.session,
          approval: asked.approval,
          approve: true,
        })
        yield* choose(s, "azure", "subscription", FABRIKAM_PROD)
        return { asked, before, ready: yield* once(s, "azure", "Ready") }
      }),
    )
    expect(seen.asked._tag).toBe("AwaitingApproval")
    expect(seen.before).toBe(0)
    expect(seen.ready.credential).toMatchObject({
      identity: { targets: { tenant: { id: FABRIKAM } } },
    })
  })

  it("names the tenant on the approval card of an agent's sign-in to it: its level and id, and the name the choice lists it by", async () => {
    const card = await trusted(CLI, (s) =>
      Effect.gen(function* () {
        yield* chooseFabrikam(s)
        yield* needing(s)
        yield* s.agent.ActOnCredential({
          session: s.session,
          block: blockId("azure"),
          action: { _tag: "SignInTo", level: "tenant", id: FABRIKAM },
        })
        return asCredential(yield* s.view("azure")).approval
      }),
    )
    expect(card).toEqual({
      approval: expect.any(String),
      block: blockId("azure"),
      action: "SignInTo",
      target: { level: "tenant", id: FABRIKAM, name: FABRIKAM_NAME },
    })
  })

  it("takes a sign-in to that tenant only, and only while it is the choice that wants one", async () => {
    const seen = await trusted(CLI, (s) =>
      Effect.gen(function* () {
        yield* chooseFabrikam(s)
        const view = yield* needing(s)
        return {
          view,
          otherTenant: yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: CONTOSO }),
          otherLevel: yield* act(s, "azure", {
            _tag: "SignInTo",
            level: "subscription",
            id: FABRIKAM,
          }),
          aRole: yield* act(s, "azure", { _tag: "SignInTo", role: "billing" }),
          after: yield* once(s, "azure", "ChoosingTarget"),
        }
      }),
    )
    expect(seen.otherTenant).toEqual({
      _tag: "NotOffered",
      field: "id",
      value: CONTOSO,
      offered: [FABRIKAM],
    })
    expect(seen.otherLevel).toEqual({
      _tag: "NotOffered",
      field: "level",
      value: "subscription",
      offered: ["tenant"],
    })
    expect(seen.aRole).toEqual({ _tag: "NotAllowed", state: "ChoosingTarget" })
    expect(seen.after.credential).toEqual(seen.view.credential)
  })

  it("asks again, with why, when the sign-in to that tenant fails", async () => {
    const failing: FakeScript = {
      ...AZURE_FAKE,
      refuse: { signInTo: { kind: "accessDenied", message: "The page was closed." } },
    }
    const seen = await trusted(
      CLI,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          yield* needing(s)
          yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          return yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) =>
              view.credential?._tag === "ChoosingTarget" &&
              view.credential.needsSignIn?.message?.includes("did not finish") === true,
          )
        }),
      {},
      undefined,
      failing,
    )
    expect(seen.credential).toMatchObject({
      _tag: "ChoosingTarget",
      level: { name: "tenant" },
      needsSignIn: {
        id: FABRIKAM,
        message: expect.stringContaining("Signing in to it did not finish: The page was closed."),
      },
    })
  })

  it("signs out on Cancel when it is the block's first sign-in, and goes back to Ready as it was when it is a change", async () => {
    const first = await trusted(
      CLI,
      (s) =>
        Effect.gen(function* () {
          yield* chooseFabrikam(s)
          yield* needing(s)
          yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          yield* once(s, "azure", "SigningInTo")
          yield* act(s, "azure", { _tag: "Cancel" })
          return yield* once(s, "azure", "SignedOut")
        }),
      {},
      undefined,
      WAITING,
    )
    expect(first.credential).toMatchObject({
      _tag: "SignedOut",
      lastError: { kind: "cancelled" },
    })
    const change = await trusted(
      CLI,
      (s) =>
        Effect.gen(function* () {
          const before = yield* changeToFabrikam(s)
          yield* needing(s)
          yield* act(s, "azure", { _tag: "SignInTo", level: "tenant", id: FABRIKAM })
          yield* once(s, "azure", "SigningInTo")
          yield* act(s, "azure", { _tag: "Cancel" })
          const after = yield* once(s, "azure", "Ready")
          return { before, after }
        }),
      {},
      undefined,
      WAITING,
    )
    expect(change.after.credential).toEqual(change.before.credential)
    expect(change.after.outputs).toEqual(change.before.outputs)
  })

  it("finds the login and its choice again when a sign-in to a tenant ends with no default, and says the sign-in did not finish", async () => {
    const dropping: FakeScript = {
      ...AZURE_FAKE,
      reach: { level: "tenant", refused: { [FABRIKAM]: "needsMfa" }, dropsDefault: "fails" },
    }
    const seen = await trusted(
      ROWS_NEEDING_BILLING,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
          yield* choose(s, "azure", "tenant", CONTOSO)
          yield* choose(s, "azure", "subscription", null)
          const before = yield* once(s, "azure", "Ready")
          yield* ran(s, "pick")
          yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) =>
              view.credential?._tag === "Ready" &&
              view.credential.reach?.[1]?.status === "needsMfa",
          )
          yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
          const after = yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) =>
              view.credential?._tag === "Ready" &&
              view.credential.reach?.[1]?.message?.includes("did not finish") === true,
          )
          return { before, after }
        }),
      {},
      undefined,
      dropping,
    )
    expect(seen.after.outputs).toEqual(seen.before.outputs)
    expect(seen.after.credential).toMatchObject({
      _tag: "Ready",
      identity: { targets: { tenant: { id: CONTOSO } } },
    })
  })

  it("asks for the choice again when a sign-in to a tenant ends with no default and the login can't be found again", async () => {
    const dropping: FakeScript = {
      ...AZURE_FAKE,
      reach: { level: "tenant", refused: { [FABRIKAM]: "needsMfa" }, dropsDefault: "succeeds" },
      // Its own saved values find no login either, so nothing can put the choice back.
      refuse: { detect: { kind: "accessDenied", message: "No login in those values." } },
    }
    const seen = await trusted(
      ROWS_NEEDING_BILLING,
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          yield* act(s, "azure", { _tag: "SignIn", method: "cli", fields: {} })
          yield* choose(s, "azure", "tenant", CONTOSO)
          yield* choose(s, "azure", "subscription", null)
          yield* once(s, "azure", "Ready")
          yield* ran(s, "pick")
          yield* viewWhen(
            s,
            "azure",
            asCredential,
            (view) =>
              view.credential?._tag === "Ready" &&
              view.credential.reach?.[1]?.status === "needsMfa",
          )
          yield* act(s, "azure", { _tag: "SignInTo", role: "billing" })
          const asked = yield* once(s, "azure", "ChoosingTarget")
          const again = yield* choose(s, "azure", "tenant", CONTOSO)
          yield* choose(s, "azure", "subscription", null)
          const ready = yield* once(s, "azure", "Ready")
          return { asked, again, ready }
        }),
      {},
      undefined,
      dropping,
    )
    expect(seen.asked.credential).toMatchObject({
      _tag: "ChoosingTarget",
      level: { name: "tenant" },
      chosen: {},
    })
    expect(seen.asked.credential).not.toHaveProperty("needsSignIn")
    expect(seen.asked.credential).toMatchObject({ note: expect.stringContaining("choose again") })
    expect(seen.ready.outputs).toEqual(shown({ AZURE_TENANT_ID: CONTOSO }))
  })
})

describe("AzureAuth's methods, against the fake", () => {
  it("shows only the tabs it offers, in its order, and without Azure CLI doesn't look in the az login", async () => {
    const states = await trusted(
      [
        '<AzureAuth id="all" title="Every method" />',
        '<AzureAuth id="two" title="Two methods" methods={["service_principal", "device_code"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          return { all: yield* once(s, "all", "Found"), two: yield* once(s, "two", "SignedOut") }
        }),
    )
    expect(states.all.credential).toMatchObject({ _tag: "Found", source: "cli" })
    const two = states.two.credential
    expect(two?._tag === "SignedOut" ? two.methods.map((method) => method.name) : []).toEqual([
      "service_principal",
      "device_code",
    ])
    expect(two).toMatchObject({ defaultMethod: "service_principal" })
  })
})

describe("AzureAuth's title", () => {
  it("heads the block filled, as a shared title does, and what it reads neither holds up a sign-in nor starts one over", async () => {
    const seen = await trusted(
      [
        '<AzureAuth id="azure" title="Signed in for {{ .outputs.probe.SUBSCRIPTION }}" detectCredentials={false} />',
        '<Probe id="probe" envFrom={["azure"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const signedOut = yield* once(s, "azure", "SignedOut")
          const before = (yield* s.client.GetSession({ session: s.session })).shown
          yield* signInWithSecret(s, "azure")
          yield* choose(s, "azure", "subscription", MANAGEMENT)
          yield* once(s, "azure", "Ready")
          yield* ran(s, "probe")
          const after = yield* viewWhen(
            s,
            "azure",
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
    // Waiting on nothing the title reads: the probe runs only once it is signed in.
    expect(seen.signedOut.status).toEqual({ _tag: "Idle" })
    const written = "Signed in for {{ .outputs.probe.SUBSCRIPTION }}"
    expect(seen.document.blocks[0]).toMatchObject({ class: "credential", title: written })
    expect(seen.before).toEqual([{ index: 0, title: written }])
    expect(seen.shown).toEqual([{ index: 0, title: `Signed in for ${MANAGEMENT}` }])
    // Still signed in, by the one provider it opened.
    expect(seen.after.credential?._tag).toBe("Ready")
    expect(seen.configures).toBe(1)
  })
})

describe("AzureAuth after the system's trust store is read again", () => {
  it("opens its plugin again on each Check again, with main's CA bundle once a read found a CA, with no custom CA set", async () => {
    let file: string | undefined
    const systemTrust: SystemTrustShape = {
      // The first read finds a CA the store lacked at start.
      reread: Effect.sync(() => {
        file = "/data/plugins-ca-bundle-1.pem"
        return Option.none()
      }),
      caBundleFile: Effect.sync(() => Option.fromUndefinedOr(file)),
    }
    const seen = await trusted(
      // Detection in the environment alone, which holds no login: it is SignedOut.
      '<AzureAuth id="azure" title="Sign in to Azure" detectCredentials={["env"]} />',
      (s) =>
        Effect.gen(function* () {
          yield* once(s, "azure", "SignedOut")
          for (let press = 0; press < 2; press += 1) {
            expect(yield* act(s, "azure", { _tag: "CheckAgain" })).toEqual({ _tag: "Accepted" })
            yield* once(s, "azure", "SignedOut")
          }
          return {
            configured: s
              .calls()
              .filter((call) => call.method === "configure")
              .map((call) => call.params.caBundleFile ?? null),
            started: s.started().length,
          }
        }),
      {},
      systemTrust,
    )
    expect(seen).toEqual({
      configured: [null, "/data/plugins-ca-bundle-1.pem", "/data/plugins-ca-bundle-1.pem"],
      started: 3,
    })
  })
})

describe("AzureAuth and the outputs of a resumed script", () => {
  it("declares that its login stands for something outside the session, so a resumed script that read it is marked as from an earlier run", () => {
    expect(azureAuth.outsideState).toBe(true)
  })
})
