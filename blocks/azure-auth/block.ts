import { Option, Schema } from "effect"
import {
  type CredentialRequest,
  defineCredential,
  type MethodLook,
  type InstructionStep,
  ReachRole,
  reachRoleIssues,
  requiredTitle,
} from "@runbooks/blocks-core/contract"
import { given, givenOf } from "@runbooks/blocks-core/given"
import {
  detectFrom,
  detectSources,
  sourceBlocks,
  sourceIssues,
} from "@runbooks/core/credential/detectSources"
import { hintLines, pastedCode } from "@runbooks/core/credential/hints"
import { IdentityKind } from "@runbooks/core/credential/provider"
import { isTemplateString } from "@runbooks/core/domain/boilerplate/templateString"
import {
  defaultSources,
  methodList,
  methodsIssues,
  methodTab,
  openingMethod,
  requestMethods,
} from "@runbooks/core/credential/methodTab"

const AZURE_NAMES = [
  "AZURE_CONFIG_DIR",
  "AZURE_EXTENSION_DIR",
  "AZURE_TENANT_ID",
  "AZURE_SUBSCRIPTION_ID",
  "ARM_TENANT_ID",
  "ARM_SUBSCRIPTION_ID",
  "ARM_USE_CLI",
  "ARM_USE_MSI",
  "ARM_USE_AKS_WORKLOAD_IDENTITY",
  "ARM_ENVIRONMENT",
  "ARM_CLIENT_ID",
  "ARM_CLIENT_SECRET",
  "ARM_CLIENT_SECRET_FILE_PATH",
  "ARM_CLIENT_CERTIFICATE_PATH",
  "ARM_CLIENT_CERTIFICATE",
  "ARM_CLIENT_CERTIFICATE_PASSWORD",
  "ARM_ACCESS_KEY",
  "ARM_SAS_TOKEN",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_CLIENT_CERTIFICATE_PATH",
  "AZURE_CLIENT_CERTIFICATE_PASSWORD",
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
] as const

const ENV_GROUPS = [
  ["AZURE_TENANT_ID", "ARM_TENANT_ID"],
  ["AZURE_SUBSCRIPTION_ID", "ARM_SUBSCRIPTION_ID"],
] as const satisfies ReadonlyArray<ReadonlyArray<(typeof AZURE_NAMES)[number]>>

const CLIENTS = ["ARM", "AZURE"] as const
const OIDC = ["ARM_CLIENT_ID", "ARM_TENANT_ID", "ARM_USE_OIDC"] as const

const NEEDS_ONE_OF = [
  ...(["CLIENT_SECRET", "CLIENT_CERTIFICATE_PATH"] as const).flatMap((key) =>
    CLIENTS.map(
      (prefix) => [`${prefix}_CLIENT_ID`, `${prefix}_TENANT_ID`, `${prefix}_${key}`] as const,
    ),
  ),
  ["AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_FEDERATED_TOKEN_FILE"],
  [...OIDC, "ARM_OIDC_TOKEN_FILE_PATH"],
  [...OIDC, "ARM_OIDC_TOKEN"],
  ...(["ARM_OIDC_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_URL"] as const).flatMap((url) =>
    (["ARM_OIDC_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"] as const).map(
      (token) => [...OIDC, url, token] as const,
    ),
  ),
  ["AZURE_CONFIG_DIR"],
] as const satisfies ReadonlyArray<
  ReadonlyArray<
    (typeof AZURE_NAMES)[number] | "ACTIONS_ID_TOKEN_REQUEST_URL" | "ACTIONS_ID_TOKEN_REQUEST_TOKEN"
  >
>

const IDENTITY_OUTPUTS = [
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
] as const satisfies ReadonlyArray<(typeof AZURE_NAMES)[number]>

const TENANTS = { one: "tenant", many: "tenants" }

const TENANT_ENV = "AZURE_TENANT_"

const OWN_TENANT_KEYS = AZURE_NAMES.flatMap((name) =>
  name.startsWith(TENANT_ENV) ? [name.slice(TENANT_ENV.length)] : [],
)

const TENANT_LEVEL = "tenant"

export const TENANT_EXPECTED = "a tenant ID (a GUID) or a domain such as contoso.onmicrosoft.com"

export const TENANT_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u

const MAX_DOMAIN = 253

export const isTenantId = (text: string): boolean =>
  TENANT_GUID.test(text) ||
  (text.length <= MAX_DOMAIN &&
    text.includes(".") &&
    text.split(".").every((label) => DOMAIN_LABEL.test(label)))

export const tenantIdProblem = (id: string): string | undefined =>
  isTenantId(id) ? undefined : "is not a tenant ID or a domain name"

const METHODS = ["cli", "device_code", "service_principal"] as const

const DEFAULT_TAB: (typeof METHODS)[number] = "cli"

const LABELS = {
  cli: "Azure CLI",
  device_code: "Device Code",
  service_principal: "Service Principal",
} satisfies Record<(typeof METHODS)[number], string>

const TENANT_LOOK = {
  tenantId: {
    placeholder: "00000000-0000-0000-0000-000000000000 or contoso.onmicrosoft.com",
    help: "Guest in another organization's tenant? Enter that tenant to sign in to it directly.",
  },
}

const LOOKS = {
  cli: {
    icon: "terminal",
    fields: TENANT_LOOK,
    description:
      "Signs in with az login, which opens your browser. The sign-in stays with this block and doesn't change your own az login.",
    submit: "Sign in with browser",
  },
  device_code: {
    icon: "smartphone",
    description:
      "For a remote or headless machine: open the sign-in page on any device and enter the code shown here.",
    submit: "Get a device code",
    fields: TENANT_LOOK,
  },
  service_principal: {
    icon: "key-round",
    submit: "Sign in",
    fields: {
      clientId: { placeholder: "00000000-0000-0000-0000-000000000000" },
      ...TENANT_LOOK,
      clientCertificatePath: {
        placeholder: "/path/to/service-principal.pem",
        browse: { kind: "file" },
        help: "A PEM file with the private key and certificate, as `az login --certificate` takes.",
      },
    },
  },
} satisfies Record<(typeof METHODS)[number], MethodLook>

const TIES = { cli: "cli" } as const

const DEFAULT_SOURCES = ["env", "cli"] as const

const RequiredRole = Schema.Struct({
  role: Schema.String,
  scope: Schema.optionalKey(Schema.String),
})

/** The cloud names the plugin's cloud setting takes, each with az's own spelling, copied. */
export const CLOUDS = { public: "AzureCloud", usgovernment: "AzureUSGovernment" } as const

type AzureCloud = keyof typeof CLOUDS

const isCloud = (text: string): text is AzureCloud => Object.hasOwn(CLOUDS, text)

const Cloud = Schema.String.check(
  Schema.makeFilter((cloud: string) => {
    const named = given(cloud)
    return named === undefined || isCloud(named) || isTemplateString(cloud)
      ? undefined
      : 'it is "public" or "usgovernment": the Azure cloud the block signs in to'
  }),
)

const TenantId = Schema.String.check(
  Schema.makeFilter((id: string) => {
    const named = given(id)
    return named === undefined || isTemplateString(id) || isTenantId(named)
      ? undefined
      : `it is ${TENANT_EXPECTED}`
  }),
)

const AzureAuthProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Sign in to Azure"'),
  cloud: Schema.optionalKey(
    Cloud.annotate({
      description:
        'The Azure cloud the block signs in to: `"public"` or `"usgovernment"` (Azure Government). The block sets it in its own Azure CLI folder before it signs in, and in its copy of a detected `az login`, so it finds only a login in that cloud. Without it, a new sign-in is to the public cloud, and a detected `az login` keeps its own.',
    }),
  ),
  tenantId: Schema.optionalKey(
    TenantId.annotate({
      description:
        "The tenant the block signs in to, by ID or domain, such as `contoso.onmicrosoft.com`: it refuses a sign-in in another tenant, and after an Azure CLI or Device Code sign-in it selects it without asking. It also fills in each tab's Tenant ID.",
    }),
  ),
  subscriptionId: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The subscription the block selects, by ID or name: it refuses a sign-in that can't use it, and selects it without asking.",
    }),
  ),
  requiredRoles: Schema.optionalKey(
    Schema.Array(RequiredRole).annotate({
      description:
        'Roles the signed-in principal must hold, each at a scope: an ARM scope such as `/`, or `"subscription"`, the chosen subscription, which is the scope of a role that names none. The block refuses a sign-in that lacks one.',
    }),
  ),
  tenants: Schema.optionalKey(
    Schema.Array(ReachRole).annotate({
      description:
        'The tenants the runbook acts in, each by what it is for: `{ role, id?, label?, optional?, when? }`. A block that runs a script names the roles it needs in its `envFrom`, as `envFrom={[{ id: "azure", tenants: ["landing zone"] }]}`, and gets each role\'s tenant ID in `AZURE_TENANT_<ROLE>`, the role in capitals with `_` between its words, such as `AZURE_TENANT_LANDING_ZONE`. A role with no `id` is the tenant the block signed in at. An `id` may read a value, `{{ .outputs.pick.BillingTenantId }}`. `optional` makes an empty `id` mean the runbook does not need the tenant, and `when` says in words when it does. The block shows each, checks the sign-in can get a token there, and offers a sign-in to one that needs it. Nothing waits for what `tenants` reads, and a change to it does not start the sign-in over; a step that needs a role waits for what that role\'s `id` reads. `id` and `name` are the block\'s own, so no role is named either.',
    }),
  ),
  defaultTab: Schema.optionalKey(methodTab(LABELS).annotate({ default: DEFAULT_TAB })),
  methods: Schema.optionalKey(methodList(LABELS)),
  detectCredentials: Schema.optionalKey(
    detectSources(["cli"]).annotate({
      description:
        'Where the block looks for credentials before the user signs in, in order: `"env"`, a service principal in the Azure environment variables; `{ env: { prefix: "PROD_" } }`, the same under a prefix; `"cli"`, the user\'s own `az login`; `{ block: "id" }`, the outputs of a block that runs, one at most. `false` looks nowhere. `"cli"` needs `methods` to offer Azure CLI, and a block whose `methods` leaves it out looks in `["env"]` by default.',
      default: DEFAULT_SOURCES,
    }),
  ),
}).check(
  Schema.makeFilter((p) => [
    ...sourceIssues(p),
    ...methodsIssues(p, LABELS, TIES),
    ...reachRoleIssues(p.tenants ?? [], {
      env: TENANT_ENV,
      noun: TENANTS,
      reserved: OWN_TENANT_KEYS,
      at: ["tenants"],
    }),
  ]),
)
export type AzureAuthProps = typeof AzureAuthProps.Type

const rolesOf = (p: AzureAuthProps) =>
  (p.requiredRoles ?? []).flatMap(({ role, scope }) => {
    const name = given(role)
    if (name === undefined) return []
    const at = given(scope)
    return [at === undefined ? { role: name } : { role: name, scope: at }]
  })

const cloudOf = (p: AzureAuthProps): AzureCloud | undefined => {
  const cloud = given(p.cloud)
  return cloud !== undefined && isCloud(cloud) ? cloud : undefined
}

export const request = (p: AzureAuthProps): CredentialRequest => {
  const cloud = cloudOf(p)
  const tenant = given(p.tenantId)
  const subscription = given(p.subscriptionId)
  const roles = rolesOf(p)
  const tenantField = givenOf({ tenantId: p.tenantId })
  return {
    detect: detectFrom(p.detectCredentials ?? defaultSources(DEFAULT_SOURCES, p.methods, TIES)),
    pins: givenOf({ tenant: p.tenantId, subscription: p.subscriptionId }),
    requirements: roles.length === 0 ? [] : [{ kind: "roles", roles }],
    settings: givenOf({ cloud }),
    methods: requestMethods(p.methods),
    defaultMethod: Option.some(openingMethod(METHODS, DEFAULT_TAB, p)),
    methodDefaults: Object.fromEntries(METHODS.map((method) => [method, tenantField] as const)),
    methodLooks: LOOKS,
    levelFields: { tenant: "tenantId" },
    offersChange: true,
    // A service principal's login is in the one tenant it signed in to.
    changeFixedFor: {
      tenant:
        subscription !== undefined && tenant === undefined
          ? IdentityKind.literals
          : ["servicePrincipal"],
    },
  }
}

export const instruction = (p: AzureAuthProps): ReadonlyArray<InstructionStep> => {
  const cloud = cloudOf(p)
  const tenant = given(p.tenantId)
  const shownTenant = pastedCode(tenant)
  const hints = hintLines([
    [
      "Cloud",
      cloud === undefined || cloud === "public"
        ? undefined
        : `az cloud set --name ${CLOUDS[cloud]}`,
    ],
    ["Tenant", tenant],
    ["Subscription", given(p.subscriptionId)],
    ...rolesOf(p).map(
      ({ role, scope }) => ["Required role", `${role} at ${scope ?? "subscription"}`] as const,
    ),
  ])
  return [
    {
      kind: "text",
      markdown:
        shownTenant === undefined
          ? "Sign in to Azure."
          : `Sign in to Azure in tenant ${shownTenant}.`,
    },
    ...(hints.length === 0 ? [] : [{ kind: "text" as const, markdown: hints.join("\n") }]),
  ]
}

export const azureAuth = defineCredential({
  name: "AzureAuth",
  since: "0.30.0",
  class: "credential",
  props: AzureAuthProps,
  children: { kind: "none" },
  references: { detectCredentials: sourceBlocks(() => NEEDS_ONE_OF) },
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network", "browser"],
  scope: "azure",
  provider: "azure",
  taskProp: { name: "azureAuthId" },
  envNames: AZURE_NAMES,
  envGroups: ENV_GROUPS,
  outputs: () =>
    Object.fromEntries(IDENTITY_OUTPUTS.map((name) => [name, { sensitive: false }] as const)),
  suggests: () => ({
    principal: "AZURE_PRINCIPAL_NAME",
    lists: {
      tenant: {
        from: "targets",
        current: { id: "AZURE_TENANT_ID", name: "AZURE_TENANT_NAME" },
      },
      subscription: {
        from: "targets",
        under: "tenant",
        current: { id: "AZURE_SUBSCRIPTION_ID", name: "AZURE_SUBSCRIPTION_NAME" },
      },
      location: { from: "choices", under: "subscription" },
    },
  }),
  request,
  instruction,
  cosmetic: ["title"],
  reach: {
    prop: "tenants",
    level: TENANT_LEVEL,
    noun: TENANTS,
    env: TENANT_ENV,
    roles: (p) => p.tenants ?? [],
    idProblem: tenantIdProblem,
    taskPropBefore: "azureTenants",
  },
})
