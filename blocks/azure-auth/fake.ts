/**
 * The fake `azure` provider's script: Azure's methods, fields, levels,
 * named source and requirement kind, as the Azure plugin describes them
 * (a Service Principal takes a federated token), answered from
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
 * - The token `fake-azure-mfa-0001` in ARM_CLIENT_SECRET, as an `az` login
 *   whose own tenant is Fake Fabrikam, which wants multi-factor
 *   authentication: a detection fails with interactionRequired, naming the
 *   tenant by level, id and name, in az's words, until the person signs in
 *   to it, whatever tenant the block pins.
 * - The `cli` source, the person's own `az` login: a user whose login names
 *   Fake Contoso and its Management subscription, with Reader only, so a
 *   block that requires Owner goes past it.
 *
 * It takes the plugin's `cloud` setting, `public` or `usgovernment`, and
 * gives a run that cloud in ARM_ENVIRONMENT.
 *
 * It checks tenants one by one (`reach`) and signs in to one more (`signInTo`),
 * as the plugin does: a token for Fake Contoso is always there, one for
 * Fake Fabrikam wants multi-factor authentication until the person signs in
 * to it, and any other tenant ID is one the account cannot reach. A tenant
 * may be asked by its domain, which has its name in the answer only when it
 * was reachable. An ID that is neither a tenant ID nor a domain is
 * `unknown`, a tenant ID or a domain it does not list is `noAccess`, and a
 * service principal's refusal is `noAccess`. A person's sign-in to Fake Fabrikam
 * ends that and leaves the tenant it chose as it was. Listing the
 * subscriptions of a tenant that wants the person answers
 * `interactionRequired`, naming the tenant, until they sign in to it.
 *
 * It takes a pin of the tenant by its domain as well as its id. A pin by
 * its domain of a tenant that wants the person, which the login is not in,
 * is answered by the domain as written, with no name; a pin by its id, in
 * either case, by the id and the name, as the plugin does. A Tenant ID
 * that names another tenant than the pin is refused, as the plugin refuses
 * it with pinMismatch: the id of a tenant is not its domain. It takes a
 * pin of a subscription by its id or its name, without regard to case, as
 * the plugin does.
 *
 * Unlike the plugin, it runs no `az`, so it sorts none of the text az gives
 * (the plugin sorts the codes in the block's docs), nor has a 30 second
 * limit for a check, reads no certificate, checks a role at any scope,
 * gives a run a federated token in ARM_CLIENT_SECRET (the plugin gives
 * ARM_USE_CLI and no token), gives ARM_ENVIRONMENT only for a block that
 * names a cloud (the plugin gives the cloud `az` is in), and gives a run
 * none of the other Azure names: no AZURE_CONFIG_DIR, ARM_USE_CLI or
 * AZURE_AUTH_TYPE.
 *
 * It differs from the plugin in these ways too, among others, in the
 * plugin's favour, besides what the shared fake lists
 * (`packages/core/src/credential/fake.ts`):
 * - `targets` at a level that is not tenant or subscription says "The fake has
 *   no level x" even before a sign-in; the plugin says it is not signed in
 *   first, then lists its levels.
 * - A login an env source finds has the method "env"; the plugin's is
 *   "service_principal".
 * - `reach` checks its level and how many ids it holds before it reads its
 *   params; the plugin reads them first. So a call with no level, with a
 *   level that doesn't offer reach and an id past 256 characters, or with
 *   101 ids one of which it can't read, gets the fake's level or count words
 *   where the plugin gives the words for params it can't read.
 * - The plugin lower-cases a pinned domain in what detect and signIn answer
 *   (an interaction's id, a refusal's words); the fake keeps it as written.
 * - A Tenant ID typed with no pin signs `az` in to that tenant, so the
 *   plugin's `reach` then says it is reachable; the fake records a sign-in
 *   to a tenant only where the block pins it, so `reach` still says needsMfa.
 * - For a domain pin of another tenant that wants MFA, the plugin says az
 *   could not get a token for the tenant without signing in again, with az's
 *   words (AADSTS50076) in brackets; the fake says the sign-in holds no
 *   account there.
 * - When the login's default tenant wants MFA, the plugin's `first_token`
 *   falls back to another tenant the login holds, answers found, and signs
 *   in with a warning; the fake refuses with interactionRequired.
 * - The plugin refuses with pinMismatch a subscription pin that is not in
 *   the pinned tenant or the login's own; the fake takes a subscription
 *   from any tenant.
 * - A subscription pin alone makes the plugin answer the subscription's
 *   tenant too; the fake answers the subscription only and leaves the
 *   tenant unchosen, for a login that does not come with one.
 * - The plugin refuses a select of a subscription other than the pinned one
 *   naming the chosen subscription by its name, "The block pins
 *   subscription X, not Fake Workload."; the fake names it by its id.
 * - A tenant pin written in capitals: the plugin lower-cases it in the
 *   words of a select it refuses, "The block pins tenant x, not y."; the
 *   fake keeps it as written. Both keep a subscription pin as written.
 */
import { type FakeScript, shownName } from "@runbooks/core/credential/fake"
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

/** The plugin's refusal of a tenant field that is none of a GUID and a domain, or none when it is blank or one. */
const badTenant = (value: string): string | undefined =>
  value === "" || isTenantRef(value)
    ? undefined
    : `fields.tenantId must be ${TENANT_EXPECTED}, not ${debugQuoted(value)}`

/** Whether a certificate's file name ends in what the Azure CLI doesn't read: `.pfx` or `.p12`. */
const isPkcs12 = (path: string): boolean => /[^/]\.(pfx|p12)$/i.test(path)

/**
 * The plugin's refusal of a sign-in's fields that its method has no field
 * for, and of a tenant that is none; for a service principal, every
 * problem of its client, tenant and credential at once. A field is read
 * without the white space around it, but for the secret, which counts as
 * left out when it is only white space.
 */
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

/**
 * The plugin's check of the settings `configure` gets: it has one, `cloud`,
 * which is `public` or `usgovernment` as written. A setting it lacks is
 * refused first, each shown only as an identifier; a value is shown only as
 * one too.
 */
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
    // A tenant's GUID, or its domain.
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
