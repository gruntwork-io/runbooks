/**
 * The fake `azure` provider's script: Azure's methods, fields, levels,
 * named source and requirement kind, as the Azure plugin describes them
 * from 0.3.0 (a Service Principal takes a federated token), answered from
 * memory, for `runbooks test` and the app's dev mode
 * (`blocks/fakes.ts`). A login is found by its secret in ARM_CLIENT_SECRET,
 * where the plugin reads a service principal's, and a run gets that, the
 * tenant and the subscription. Its logins:
 *
 * - Service Principal with the client secret `fake-azure-secret-0001`: an
 *   app in Fake Contoso, which it comes with, as a service principal comes
 *   with its tenant; the person chooses a subscription there. It holds
 *   Owner and Reader.
 * - Service Principal with the federated token `fake-azure-federated-0001`,
 *   as a CI job's workload identity: another app in Fake Contoso, with
 *   Contributor and Reader.
 * - Azure CLI, which waits for a browser: a user who reaches both tenants,
 *   with Owner, User Access Administrator and Reader, so the person
 *   chooses a tenant, then a subscription.
 * - Device Code, which shows a page and a code: a guest in Fake Fabrikam,
 *   with Reader.
 * - The `cli` source, the person's own `az` login: a user whose login names
 *   Fake Contoso and its Management subscription, with Reader only, so a
 *   block that requires Owner goes past it.
 *
 * It takes the plugin's `cloud` setting, `public` or `usgovernment`, and
 * gives a run that cloud in ARM_ENVIRONMENT.
 *
 * Unlike the plugin, it runs no `az`, reads no certificate, takes no tenant
 * by its domain or subscription by its name, checks a role at any scope,
 * gives a run a federated token in ARM_CLIENT_SECRET (the plugin gives
 * ARM_USE_CLI and no token), gives ARM_ENVIRONMENT only for a block that
 * names a cloud (the plugin gives the cloud `az` is in), and gives a run
 * none of the other Azure names: no AZURE_CONFIG_DIR, ARM_USE_CLI or
 * AZURE_AUTH_TYPE.
 */
import type { FakeScript } from "@runbooks/core/credential/fake"
import { debugQuoted } from "@runbooks/core/credential/rustDebug"
import { trimLikeRust } from "@runbooks/core/credential/trimLikeRust"

/** The fake's tenants. */
export const CONTOSO = "00000000-0000-0000-0000-0000000c0501"
export const FABRIKAM = "00000000-0000-0000-0000-0000000fab01"

/** The fake's subscriptions: two in Fake Contoso, one in Fake Fabrikam. */
export const MANAGEMENT = "00000000-0000-0000-0000-00000000a001"
export const WORKLOAD = "00000000-0000-0000-0000-00000000a002"
export const FABRIKAM_PROD = "00000000-0000-0000-0000-00000000b001"

/** The service principal's client id, and its secret, the token the fake knows it by. */
export const CLIENT_ID = "00000000-0000-0000-0000-0000000a9901"
export const SECRET = "fake-azure-secret-0001"

/** The CI app's client id, and the federated token it signs in with. */
export const CI_CLIENT_ID = "00000000-0000-0000-0000-0000000a9902"
export const FEDERATED_TOKEN = "fake-azure-federated-0001"

/** What the plugin expects of a tenant, in its words. */
const TENANT_EXPECTED = "a tenant ID (a GUID) or a domain such as contoso.onmicrosoft.com"

/** `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`, in hex digits of either case. */
const isGuid = (text: string): boolean =>
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text)

/** Two or more dot-separated labels of letters, digits and inner hyphens, 63 characters or fewer each. */
const isDomain = (text: string): boolean => {
  const labels = text.split(".")
  return (
    text.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
  )
}

/** The plugin's check of a tenant as a person names it: its id, or one of its domains. */
const isTenantRef = (text: string): boolean => isGuid(text) || isDomain(text)

/**
 * The plugin's check of a call's pins and requirements: every problem, led
 * by the call. Pins by level: a tenant that is neither a GUID nor a domain
 * (a blank pin is none), or a level it lacks; then each requirement of a
 * kind but roles, and each role with no name.
 */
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
 * The plugin's check of the sources, all at once in the order given: a named
 * source but `cli`, and an `env` prefix that is not capital letters, digits
 * and underscores ending in one (empty is none), each shown whole and joined
 * by `; `, led by the call.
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
  constraintsCheck,
  sourcesCheck,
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
      { id: CONTOSO, name: "Fake Contoso" },
      { id: FABRIKAM, name: "Fake Fabrikam" },
    ],
    subscription: [
      { id: MANAGEMENT, name: "Fake Management", parent: CONTOSO },
      { id: WORKLOAD, name: "Fake Workload", parent: CONTOSO },
      { id: FABRIKAM_PROD, name: "Fake Fabrikam Production", parent: FABRIKAM },
    ],
  },
  named: { cli: "fake-azure-cli-0001" },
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
      token: "fake-azure-cli-0001",
      principal: "fake-cli@contoso.example",
      kind: "user",
      roles: ["Reader"],
      targets: { tenant: CONTOSO, subscription: MANAGEMENT },
    },
  ],
}
