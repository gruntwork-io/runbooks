import { Option, Schema } from "effect"
import {
  BlockId,
  type CredentialRequest,
  defineCredential,
  type DetectSource,
  type MethodLook,
  type InstructionStep,
  ReachRole,
  reachRoleIssues,
  requiredTitle,
} from "@runbooks/blocks-core/contract"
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
import { trimLikeRust } from "@runbooks/core/credential/trimLikeRust"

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

const TENANT_ENV = "AZURE_TENANT_"

/** Must be the suffixes of AZURE_TENANT_ID and AZURE_TENANT_NAME after TENANT_ENV. */
const OWN_TENANT_KEYS = ["ID", "NAME"]

const TENANT_LEVEL = "tenant"

const TENANT_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu

export const tenantIdProblem = (id: string): string | undefined =>
  TENANT_GUID.test(id) ||
  (id.includes(".") && id.split(".").every((label) => DOMAIN_LABEL.test(label)))
    ? undefined
    : "is not a tenant ID or a domain name"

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

/** The plugin's is_prefix, copied: upper-case letters, digits and underscores, a letter first and an underscore last. */
const PREFIX = /^[A-Z][A-Z0-9_]*_$/

const Prefix = Schema.String.check(
  Schema.isPattern(PREFIX, {
    message:
      "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as CI_",
  }),
)

const Source = Schema.Union([
  Schema.Literals(["env", "cli"]),
  Schema.Struct({ env: Schema.Struct({ prefix: Schema.optionalKey(Prefix) }) }),
  Schema.Struct({ block: BlockId }),
])

const RequiredRole = Schema.Struct({
  role: Schema.String,
  scope: Schema.optionalKey(Schema.String),
})

/** Trims as Rust's trim does, as the plugin does; google-auth holds a copy, and git-auth one that trims as JavaScript does. */
const given = (text: string | undefined): string | undefined => {
  const trimmed = text === undefined ? undefined : trimLikeRust(text)
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

/** The cloud names the plugin's cloud setting takes, each with az's own spelling, copied. */
const CLOUDS = { public: "AzureCloud", usgovernment: "AzureUSGovernment" } as const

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

const AzureAuthProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Sign in to Azure"'),
  cloud: Schema.optionalKey(
    Cloud.annotate({
      description:
        'The Azure cloud the block signs in to: `"public"` or `"usgovernment"` (Azure Government). The block sets it in its own Azure CLI folder before it signs in, and in its copy of a detected `az login`, so it finds only a login in that cloud. Without it, a new sign-in is to the public cloud, and a detected `az login` keeps its own.',
    }),
  ),
  tenantId: Schema.optionalKey(
    Schema.String.annotate({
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
        "The tenants the runbook acts in, each by what it is for: `{ role, id?, label?, optional?, when? }`. A `Command` or `Check` names the roles it needs in `azureTenants`, and gets each role's tenant ID in `AZURE_TENANT_<ROLE>`, the role in capitals with `_` between its words, such as `AZURE_TENANT_LANDING_ZONE`. A role with no `id` is the tenant the block signed in at. An `id` may read a value, `{{ .outputs.pick.BillingTenantId }}`. `optional` makes an empty `id` mean the runbook does not need the tenant, and `when` says in words when it does. The block shows each, checks the sign-in can get a token there, and offers a sign-in to one that needs it. Nothing waits for what `tenants` reads, and a change to it does not start the sign-in over; a step that needs a role waits for what that role's `id` reads. `id` and `name` are the block's own, so no role is named either.",
    }),
  ),
  defaultTab: Schema.optionalKey(methodTab(LABELS).annotate({ default: DEFAULT_TAB })),
  methods: Schema.optionalKey(methodList(LABELS)),
  detectCredentials: Schema.optionalKey(
    Schema.Union([Schema.Literal(false), Schema.Array(Source)]).annotate({
      description:
        'Where the block looks for credentials before the user signs in, in order: `"env"`, a service principal in the Azure environment variables; `{ env: { prefix: "PROD_" } }`, the same under a prefix; `"cli"`, the user\'s own `az login`; `{ block: "id" }`, the outputs of a block that runs, one at most. `false` looks nowhere. `"cli"` needs `methods` to offer Azure CLI, and a block whose `methods` leaves it out looks in `["env"]` by default.',
      default: DEFAULT_SOURCES,
    }),
  ),
}).check(
  Schema.makeFilter((p) => [
    ...(Array.isArray(p.detectCredentials) &&
    p.detectCredentials.filter((source) => typeof source === "object" && "block" in source).length >
      1
      ? [
          {
            path: ["detectCredentials"],
            issue:
              "it names more than one block: an AzureAuth block reads one block's outputs at most",
          },
        ]
      : []),
    ...methodsIssues(p, LABELS, TIES),
    ...reachRoleIssues(p.tenants ?? [], {
      env: TENANT_ENV,
      reserved: OWN_TENANT_KEYS,
      at: ["tenants"],
    }),
  ]),
)
export type AzureAuthProps = typeof AzureAuthProps.Type

const sourceOf = (source: typeof Source.Type): DetectSource => {
  if (source === "env") return { kind: "env", prefix: Option.none() }
  if (source === "cli") return { kind: "named", name: source }
  if ("block" in source) return { kind: "outputs", from: source.block }
  return { kind: "env", prefix: Option.fromUndefinedOr(source.env.prefix) }
}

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
  const tenantField = tenant === undefined ? {} : { tenantId: tenant }
  return {
    detect:
      p.detectCredentials === false
        ? []
        : (p.detectCredentials ?? defaultSources(DEFAULT_SOURCES, p.methods, TIES)).map(sourceOf),
    pins: {
      ...(tenant === undefined ? {} : { tenant }),
      ...(subscription === undefined ? {} : { subscription }),
    },
    requirements: roles.length === 0 ? [] : [{ kind: "roles", roles }],
    settings: cloud === undefined ? {} : { cloud },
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
  references: {
    detectCredentials: {
      capability: "run",
      ids: (sources) =>
        sources === false
          ? []
          : sources.flatMap((source) =>
              typeof source === "object" && "block" in source ? [source.block] : [],
            ),
    },
  },
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network", "browser"],
  scope: "azure",
  provider: "azure",
  outsideState: true,
  envNames: AZURE_NAMES,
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
    env: TENANT_ENV,
    roles: (p) => p.tenants ?? [],
    idProblem: tenantIdProblem,
  },
})
