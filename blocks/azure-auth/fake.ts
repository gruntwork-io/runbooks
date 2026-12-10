/**
 * The azure plugin's describe, copied: its methods, fields, levels, named source and
 * requirement kind.
 */
import { type FakeScript, shownName } from "@runbooks/core/credential/fake"
import { debugQuoted } from "@runbooks/core/credential/rustDebug"
import { trimLikeRust } from "@runbooks/core/credential/trimLikeRust"

export const CONTOSO = "00000000-0000-0000-0000-0000000c0501"
export const FABRIKAM = "00000000-0000-0000-0000-0000000fab01"

export const MANAGEMENT = "00000000-0000-0000-0000-00000000a001"
export const WORKLOAD = "00000000-0000-0000-0000-00000000a002"
export const FABRIKAM_PROD = "00000000-0000-0000-0000-00000000b001"

export const CLIENT_ID = "00000000-0000-0000-0000-0000000a9901"
export const SECRET = "fake-azure-secret-0001"

export const CI_CLIENT_ID = "00000000-0000-0000-0000-0000000a9902"
export const FEDERATED_TOKEN = "fake-azure-federated-0001"

const TENANT_EXPECTED = "a tenant ID (a GUID) or a domain such as contoso.onmicrosoft.com"

/** A copy of block.ts's TENANT_GUID: the plugin's tenant ID rule. */
const isGuid = (text: string): boolean =>
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text)

/** A copy of block.ts's DOMAIN_LABEL and the 253-character limit: the plugin's domain rule. */
const isDomain = (text: string): boolean => {
  const labels = text.split(".")
  return (
    text.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
  )
}

const isTenantRef = (text: string): boolean => isGuid(text) || isDomain(text)

const constraintsCheck = (
  call: "detect" | "signIn",
  pins: { readonly [level: string]: string },
  requirements: ReadonlyArray<{
    readonly kind: string
    readonly roles?: ReadonlyArray<{ readonly role: string }>
  }>,
): string | undefined => {
  const problems = [
    ...Object.keys(pins)
      .sort()
      .flatMap((level) => {
        const value = trimLikeRust(pins[level] ?? "")
        if (level === "subscription") return []
        if (level !== "tenant")
          return [`pins.${level} is not a level: the levels are tenant and subscription`]
        return value === "" || isTenantRef(value)
          ? []
          : [`pins.tenant must be ${TENANT_EXPECTED}, not ${debugQuoted(value)}`]
      }),
    ...requirements.flatMap((requirement) =>
      requirement.kind === "roles"
        ? (requirement.roles ?? [])
            .filter(({ role }) => trimLikeRust(role) === "")
            .map(() => "a required role has no name")
        : [`requirements of kind ${requirement.kind} are not supported: Azure checks roles`],
    ),
  ]
  return problems.length === 0 ? undefined : `${call}: ${problems.join("; ")}`
}

/**
 * The plugin's check, copied: a named source but cli and an env prefix off its rule,
 * refused together, in the order given.
 */
const sourcesCheck = (
  sources: ReadonlyArray<{
    readonly kind: string
    readonly prefix?: string
    readonly name?: string
  }>,
): string | undefined => {
  const problems = sources.flatMap((source) => {
    if (source.kind === "named")
      return source.name === "cli"
        ? []
        : [`source ${debugQuoted(source.name ?? "")} is not one this plugin names: it names "cli"`]
    const prefix = source.kind === "env" ? (source.prefix ?? "") : ""
    return prefix === "" || /^[A-Z][A-Z0-9_]*_$/.test(prefix)
      ? []
      : [
          `the env source's prefix must be capital letters, digits and underscores, starting with a letter and ending with _, such as CI_, not ${debugQuoted(prefix)}`,
        ]
  })
  return problems.length === 0 ? undefined : `detect: ${problems.join("; ")}`
}

const badTenant = (value: string): string | undefined =>
  value === "" || isTenantRef(value)
    ? undefined
    : `fields.tenantId must be ${TENANT_EXPECTED}, not ${debugQuoted(value)}`

const isPkcs12 = (path: string): boolean => /[^/]\.(pfx|p12)$/i.test(path)

const fieldProblems = ({
  method,
  fields,
  unknown,
  known,
}: {
  readonly method: string
  readonly fields: { readonly [name: string]: string }
  readonly unknown: ReadonlyArray<string>
  readonly known: ReadonlyArray<string>
}): string | undefined => {
  if (unknown.length > 0)
    return `signIn: the ${method} method has no field ${unknown.join(", ")}; its fields are ${known.join(", ")}`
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
      : isGuid(clientId)
        ? undefined
        : `fields.clientId must be the app's client ID, a GUID, not ${debugQuoted(clientId)}`,
    tenant === "" ? "fields.tenantId is required for a service principal" : undefined,
    credentials.length === 0
      ? "a service principal needs fields.clientSecret, fields.clientCertificatePath or fields.federatedToken"
      : credentials.length > 1
        ? "fill in only one of fields.clientSecret, fields.clientCertificatePath and fields.federatedToken"
        : certificate !== "" && isPkcs12(certificate)
          ? `fields.clientCertificatePath: The Azure CLI takes a PEM certificate, not ${certificate}. Convert it with openssl pkcs12 -in <file> -out <file>.pem -nodes.`
          : certificate !== "" && !certificate.startsWith("/")
            ? `fields.clientCertificatePath must be an absolute path, not ${certificate}`
            : undefined,
  ].filter((problem) => problem !== undefined)
  return problems.length === 0 ? undefined : `signIn: ${problems.join("; ")}`
}

/** Takes the keys of block.ts's CLOUDS, as written: the plugin's cloud setting. */
const settingChecks = (settings: { readonly [setting: string]: string }): string | undefined => {
  const unknown = Object.keys(settings)
    .filter((name) => name !== "cloud")
    .map(shownName)
    .sort()
  if (unknown.length > 0)
    return `configure: Azure has no setting ${unknown.join(", ")}: its only setting is cloud`
  const cloud = settings["cloud"]
  return cloud === undefined || cloud === "public" || cloud === "usgovernment"
    ? undefined
    : `configure: settings.cloud must be public or usgovernment, not ${debugQuoted(shownName(cloud))}`
}

const TENANT_ID = { name: "tenantId", label: "Tenant ID", required: false, secret: false }

export const AZURE_FAKE: FakeScript = {
  prefix: "AZURE",
  names: {
    token: "ARM_CLIENT_SECRET",
    tenant: "AZURE_TENANT_ID",
    subscription: "AZURE_SUBSCRIPTION_ID",
    cloud: "ARM_ENVIRONMENT",
  },
  settings: { cloud: ["public", "usgovernment"] },
  notSignedInWords: "This block isn't signed in to Azure. Sign in first.",
  settingChecks,
  constraintsCheck,
  sourcesCheck,
  fieldProblems,
  methods: [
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
  ],
  levels: [
    { name: "tenant", label: "Tenant", chosen: "afterSignIn" },
    { name: "subscription", label: "Subscription", chosen: "afterSignIn", optional: true },
  ],
  targets: {
    tenant: [
      { id: CONTOSO, name: "Fake Contoso", domain: "fakecontoso.onmicrosoft.com" },
      { id: FABRIKAM, name: "Fake Fabrikam", domain: "fakefabrikam.onmicrosoft.com" },
    ],
    subscription: [
      { id: MANAGEMENT, name: "Fake Management", parent: CONTOSO },
      { id: WORKLOAD, name: "Fake Workload", parent: CONTOSO },
      { id: FABRIKAM_PROD, name: "Fake Fabrikam Production", parent: FABRIKAM },
    ],
  },
  named: { cli: "fake-azure-cli-0001" },
  reach: {
    level: "tenant",
    refused: { [FABRIKAM]: "needsMfa" },
    field: "tenantId",
    idPattern:
      "^([0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}|[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+)$",
    badId: `not ${TENANT_EXPECTED}`,
  },
  pinnedByName: ["subscription"],
  requirements: ["roles"],
  logins: [
    {
      token: SECRET,
      principal: CLIENT_ID,
      kind: "servicePrincipal",
      access: { tenant: [CONTOSO] },
      roles: ["Owner", "Reader"],
      targets: { tenant: CONTOSO },
    },
    {
      token: FEDERATED_TOKEN,
      principal: CI_CLIENT_ID,
      kind: "servicePrincipal",
      access: { tenant: [CONTOSO] },
      roles: ["Contributor", "Reader"],
      targets: { tenant: CONTOSO },
    },
    {
      token: "fake-azure-user-0001",
      principal: "fake-user@contoso.example",
      kind: "user",
      roles: ["Owner", "User Access Administrator", "Reader"],
    },
    {
      token: "fake-azure-guest-0001",
      principal: "fake-guest@contoso.example",
      kind: "guest",
      access: { tenant: [FABRIKAM] },
      roles: ["Reader"],
    },
    {
      token: "fake-azure-mfa-0001",
      principal: "fake-mfa@fabrikam.example",
      kind: "user",
      roles: ["Reader"],
      targets: { tenant: FABRIKAM },
    },
    {
      token: "fake-azure-cli-0001",
      principal: "fake-cli@contoso.example",
      kind: "user",
      roles: ["Reader"],
      targets: { tenant: CONTOSO, subscription: MANAGEMENT },
    },
  ],
}
