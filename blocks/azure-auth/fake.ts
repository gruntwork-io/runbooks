import {
  type FakeIdentityInput,
  type FakeLogin,
  type FakeRead,
  type FakeScript,
  type FakeSource,
  type FakeSignInRequest,
  type FakeValue,
  fakeValues,
  holdsIn,
  levelValues,
  shownName,
} from "@runbooks/core/credential/fake"
import { debugQuoted, listed, quotedWithin } from "@runbooks/core/credential/rustDebug"
import type { PluginRefusal } from "@runbooks/core/plugin/memory"
import { EnvPrefix, trimLikeRust } from "@runbooks/blocks-core/given"
import { Effect, Schema } from "effect"
import { CLOUDS, isTenantId, TENANT_EXPECTED, TENANT_GUID } from "./block.ts"

export const CONTOSO = "00000000-0000-0000-0000-0000000c0501"
export const FABRIKAM = "00000000-0000-0000-0000-0000000fab01"

export const MANAGEMENT = "00000000-0000-0000-0000-00000000a001"
export const WORKLOAD = "00000000-0000-0000-0000-00000000a002"
export const FABRIKAM_PROD = "00000000-0000-0000-0000-00000000b001"

export const CLIENT_ID = "00000000-0000-0000-0000-0000000a9901"
export const SECRET = "fake-azure-secret-0001"

export const CI_CLIENT_ID = "00000000-0000-0000-0000-0000000a9902"
export const FEDERATED_TOKEN = "fake-azure-federated-0001"

const MAX_QUOTED_CHARS = 64
const MAX_LISTED_ITEMS = 10

const quoted = (value: string): string => quotedWithin(value, MAX_QUOTED_CHARS)

const refusalOf = (call: string, problems: ReadonlyArray<string>): string | undefined =>
  problems.length === 0 ? undefined : `${call}: ${listed(problems, "; ", MAX_LISTED_ITEMS)}`

const constraintsCheck = (
  call: "detect" | "signIn",
  pins: { readonly [level: string]: string },
  requirements: ReadonlyArray<{
    readonly kind: string
    readonly roles?: ReadonlyArray<{ readonly role: string }>
  }>,
): string | undefined => {
  const tenant = trimLikeRust(pins["tenant"] ?? "")
  return refusalOf(call, [
    ...(tenant === "" || isTenantId(tenant)
      ? []
      : [`pins.tenant must be ${TENANT_EXPECTED}, not ${quoted(tenant)}`]),
    ...requirements.flatMap((requirement) =>
      requirement.kind === "roles"
        ? (requirement.roles ?? [])
            .filter(({ role }) => trimLikeRust(role) === "")
            .map(() => "a required role has no name")
        : [`requirements of kind ${requirement.kind} are not supported: Azure checks roles`],
    ),
  ])
}

const isEnvPrefix = Schema.is(EnvPrefix)

const sourcesCheck = (
  sources: ReadonlyArray<{
    readonly kind: string
    readonly prefix?: string
    readonly name?: string
  }>,
): string | undefined =>
  refusalOf(
    "detect",
    sources.flatMap((source) => {
      if (source.kind === "named")
        return source.name === "cli"
          ? []
          : [`source ${quoted(source.name ?? "")} is not one this plugin names: it names "cli"`]
      const prefix = source.kind === "env" ? (source.prefix ?? "") : ""
      return prefix === "" || isEnvPrefix(prefix)
        ? []
        : [
            `the env source's prefix must be capital letters, digits and underscores, starting with a letter and ending with _, such as CI_, not ${quoted(prefix)}`,
          ]
    }),
  )

const badTenant = (value: string): string | undefined =>
  value === "" || isTenantId(value) ? undefined : `fields.tenantId must be ${TENANT_EXPECTED}`

const isPkcs12 = (path: string): boolean => /[^/]\.(pfx|p12)$/i.test(path)

const fieldProblems = ({
  method,
  fields,
}: {
  readonly method: string
  readonly fields: { readonly [name: string]: string }
}): string | undefined => {
  const tenant = trimLikeRust(fields["tenantId"] ?? "")
  const refusedTenant = badTenant(tenant)
  if (refusedTenant !== undefined) return `signIn: ${refusedTenant}`
  if (method !== "service_principal") return undefined
  const clientId = trimLikeRust(fields["clientId"] ?? "")
  const secret = fields["clientSecret"] ?? ""
  const certificate = trimLikeRust(fields["clientCertificatePath"] ?? "")
  const token = trimLikeRust(fields["federatedToken"] ?? "")
  const credentials = [trimLikeRust(secret) !== "" ? secret : "", certificate, token].filter(
    (given) => given !== "",
  )
  const problems = [
    clientId === ""
      ? "fields.clientId is required"
      : TENANT_GUID.test(clientId)
        ? undefined
        : "fields.clientId must be the app's client ID, a GUID",
    tenant === "" ? "fields.tenantId is required for a service principal" : undefined,
    credentials.length === 0
      ? "a service principal needs fields.clientSecret, fields.clientCertificatePath or fields.federatedToken"
      : credentials.length > 1
        ? "fill in only one of fields.clientSecret, fields.clientCertificatePath and fields.federatedToken"
        : certificate !== "" && isPkcs12(certificate)
          ? "fields.clientCertificatePath: The Azure CLI takes a PEM certificate, not a PKCS#12 file. Convert it with openssl pkcs12 -in <file> -out <file>.pem -nodes."
          : certificate !== "" && !certificate.startsWith("/")
            ? "fields.clientCertificatePath must be an absolute path to a PEM certificate"
            : undefined,
  ].filter((problem) => problem !== undefined)
  return refusalOf("signIn", problems)
}

const CLOUD_NAMES = Object.keys(CLOUDS)

const settingChecks = (settings: { readonly [setting: string]: string }): string | undefined => {
  const unknown = Object.keys(settings)
    .filter((name) => name !== "cloud")
    .map(shownName)
    .sort()
  if (unknown.length > 0)
    return `configure: Azure has no setting ${listed(unknown, ", ", MAX_LISTED_ITEMS)}: its only setting is cloud`
  const cloud = settings["cloud"]
  return cloud === undefined || CLOUD_NAMES.includes(cloud)
    ? undefined
    : `configure: settings.cloud must be ${CLOUD_NAMES.join(" or ")}, not ${debugQuoted(shownName(cloud))}`
}

const TENANT_ID = { name: "tenantId", label: "Tenant ID", required: false, secret: false }

const SERVICE_PRINCIPAL_OBJECT_ID = "00000000-0000-0000-0000-0000000e9901"
const CI_SERVICE_PRINCIPAL_OBJECT_ID = "00000000-0000-0000-0000-0000000e9902"
const USER_OBJECT_ID = "00000000-0000-0000-0000-0000000e0001"
const GUEST_OBJECT_ID_IN_FABRIKAM = "00000000-0000-0000-0000-0000000e0002"
const MFA_USER_OBJECT_ID = "00000000-0000-0000-0000-0000000e0003"
const CLI_USER_OBJECT_ID = "00000000-0000-0000-0000-0000000e0004"

const TARGETS: FakeScript["targets"] = {
  tenant: [
    { id: CONTOSO, name: "Fake Contoso", domain: "fakecontoso.onmicrosoft.com" },
    { id: FABRIKAM, name: "Fake Fabrikam", domain: "fakefabrikam.onmicrosoft.com" },
  ],
  subscription: [
    { id: MANAGEMENT, name: "Fake Management", parent: CONTOSO },
    { id: WORKLOAD, name: "Fake Workload", parent: CONTOSO },
    { id: FABRIKAM_PROD, name: "Fake Fabrikam Production", parent: FABRIKAM },
  ],
}

interface AzureLogin extends FakeLogin {
  readonly objectId: string
}

const LOGINS: ReadonlyArray<AzureLogin> = [
  {
    token: SECRET,
    principal: CLIENT_ID,
    objectId: SERVICE_PRINCIPAL_OBJECT_ID,
    kind: "servicePrincipal",
    access: { tenant: [CONTOSO] },
    roles: ["Owner", "Reader"],
    targets: { tenant: CONTOSO },
    values: { clientId: CLIENT_ID, armTenant: CONTOSO },
  },
  {
    token: FEDERATED_TOKEN,
    principal: CI_CLIENT_ID,
    objectId: CI_SERVICE_PRINCIPAL_OBJECT_ID,
    kind: "servicePrincipal",
    access: { tenant: [CONTOSO] },
    roles: ["Contributor", "Reader"],
    targets: { tenant: CONTOSO },
  },
  {
    token: "fake-azure-user-0001",
    principal: "fake-user@contoso.example",
    objectId: USER_OBJECT_ID,
    kind: "user",
    roles: ["Owner", "User Access Administrator", "Reader"],
  },
  {
    token: "fake-azure-guest-0001",
    principal: "fake-guest@contoso.example",
    objectId: GUEST_OBJECT_ID_IN_FABRIKAM,
    kind: "guest",
    access: { tenant: [FABRIKAM] },
    roles: ["Reader"],
  },
  {
    token: "fake-azure-mfa-0001",
    principal: "fake-mfa@fabrikam.example",
    objectId: MFA_USER_OBJECT_ID,
    kind: "user",
    roles: ["Reader"],
    targets: { tenant: FABRIKAM },
  },
  {
    token: "fake-azure-cli-0001",
    principal: "fake-cli@contoso.example",
    objectId: CLI_USER_OBJECT_ID,
    kind: "user",
    roles: ["Reader"],
    targets: { tenant: CONTOSO, subscription: MANAGEMENT },
  },
]

const IDENTITY_NAMES = {
  armTenant: "ARM_TENANT_ID",
  clientId: ["ARM_CLIENT_ID", "AZURE_CLIENT_ID"],
  authMethod: "AZURE_AUTH_TYPE",
  objectId: "AZURE_PRINCIPAL_OBJECT_ID",
  principalType: "AZURE_PRINCIPAL_TYPE",
  tenantName: "AZURE_TENANT_NAME",
  subscriptionName: "AZURE_SUBSCRIPTION_NAME",
} as const

const nameOf = (level: string, id: string | undefined): string | undefined =>
  id === undefined ? undefined : TARGETS[level]?.find((target) => target.id === id)?.name

const detectedAuthType = (kind: FakeLogin["kind"]): string =>
  kind === "servicePrincipal" ? "service_principal" : kind === "guest" ? "device_code" : "cli"

const NAMES = {
  token: "ARM_CLIENT_SECRET",
  tenant: "AZURE_TENANT_ID",
  subscription: ["AZURE_SUBSCRIPTION_ID", "ARM_SUBSCRIPTION_ID"],
  cloud: "ARM_ENVIRONMENT",
  principal: "AZURE_PRINCIPAL_NAME",
  ...IDENTITY_NAMES,
}

const values = ({ via, login, targets, settings }: FakeIdentityInput): ReadonlyArray<FakeValue> => {
  const script = { prefix: "AZURE", names: NAMES }
  const tenant = targets["tenant"]?.id
  return [
    ...fakeValues(script, "token", login.token, ["env"], true),
    ...levelValues(script, targets),
    ...fakeValues(script, "cloud", settings["cloud"] ?? "public"),
    ...fakeValues(script, "principal", login.principal),
    ...fakeValues(
      script,
      "authMethod",
      via.kind === "signIn" ? via.method : detectedAuthType(login.kind),
    ),
    ...fakeValues(
      script,
      "objectId",
      LOGINS.find(({ principal }) => principal === login.principal)?.objectId,
    ),
    ...fakeValues(script, "principalType", login.kind),
    ...fakeValues(
      script,
      "clientId",
      login.kind === "servicePrincipal" ? login.principal : undefined,
    ),
    ...fakeValues(script, "armTenant", login.token === SECRET ? tenant : undefined),
    ...fakeValues(script, "tenantName", nameOf("tenant", tenant), ["output"]),
    ...fakeValues(script, "subscriptionName", nameOf("subscription", targets["subscription"]?.id), [
      "output",
    ]),
  ]
}

/** A service principal's ID and tenant, without which there is none, unless an earlier block says who signed in. */
const reads = (
  source: FakeSource,
  environment: { readonly [name: string]: string },
): FakeRead | undefined => {
  const holds = holdsIn(source, environment)
  const saidWho = source.kind === "values" && holds(IDENTITY_NAMES.objectId) !== undefined
  const needed = [IDENTITY_NAMES.clientId[0], IDENTITY_NAMES.armTenant]
  if (
    source.kind !== "named" &&
    !saidWho &&
    needed.some((name) => trimLikeRust(holds(name) ?? "") === "")
  )
    return undefined
  return { kept: new Map(), targets: {}, expiry: "lifetime", chosen: {} }
}

const signingIn = ({ method, fields, pins }: FakeSignInRequest) => {
  const signed = { fields, token: undefined, chosen: {}, notes: [] }
  const pin = pins["tenant"]?.toLowerCase()
  const typed = trimLikeRust(fields["tenantId"] ?? "").toLowerCase()
  const label = method.fields.find(({ name }) => name === "tenantId")?.label
  return pin === undefined || typed === "" || typed === pin
    ? Effect.succeed(signed)
    : Effect.fail<PluginRefusal>({
        kind: "pinMismatch",
        message: `The block pins tenant ${pin}, but the ${label} field says ${typed}.`,
      })
}

const METHODS: FakeScript["methods"] = [
  {
    name: "cli",
    label: "Azure CLI",
    fields: [TENANT_ID],
    prompts: ["waiting"],
    signsInAs: "fake-azure-user-0001",
  },
  {
    name: "device_code",
    label: "Device Code",
    fields: [TENANT_ID],
    prompts: ["openUrl"],
    signsInAs: "fake-azure-guest-0001",
  },
  {
    name: "service_principal",
    label: "Service Principal",
    tokenField: ["clientSecret", "federatedToken"],
    fields: [
      { name: "clientId", label: "Client ID", required: true, secret: false },
      { ...TENANT_ID, required: true },
      { name: "clientSecret", label: "Client Secret", required: false, secret: true },
      {
        name: "clientCertificatePath",
        label: "Certificate (PEM file path)",
        required: false,
        secret: false,
      },
      { name: "federatedToken", label: "Federated Token", required: false, secret: true },
    ],
    oneOf: [["clientSecret", "clientCertificatePath", "federatedToken"]],
  },
]

export const AZURE_FAKE: FakeScript = {
  prefix: "AZURE",
  names: NAMES,
  choices: {
    location: [
      { value: "eastus", label: "East US", detail: "(US) East US" },
      { value: "hostile", label: "Hos\u200Btile", detail: "(US) \u202Eelitsoh" },
      { value: "westeurope", label: "West Europe", detail: "(Europe) West Europe" },
    ],
  },
  notSignedInWords: "This block isn't signed in to Azure. Sign in first.",
  configure: (settings, environment, methods) =>
    settingChecks(settings) ?? { methods, environment },
  takesSources: (sources) => sourcesCheck(sources) ?? sources,
  takesRequirements: (call, pins, requirements) =>
    constraintsCheck(call, pins, requirements) ?? requirements,
  takesFields: ({ method, fields }) => fieldProblems({ method, fields }) ?? fields,
  signingIn,
  reads,
  describes: (input) => ({
    principal: input.login.principal,
    kind: input.login.kind,
    targets: input.targets,
    values: values(input),
    file: false,
  }),
  methods: METHODS,
  levels: [
    { name: "tenant", label: "Tenant", chosen: "afterSignIn" },
    { name: "subscription", label: "Subscription", chosen: "afterSignIn", optional: true },
  ],
  targets: TARGETS,
  named: { cli: "fake-azure-cli-0001" },
  reach: {
    level: "tenant",
    refused: { [FABRIKAM]: "needsMfa" },
    idPattern:
      "^([0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}|[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+)$",
    badId: `not ${TENANT_EXPECTED}`,
    ownNeedsMfaWords:
      'az account get-access-token failed: "AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication".',
  },
  pinnedByName: ["subscription"],
  requirements: ["roles"],
  logins: LOGINS,
}
