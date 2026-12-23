/** Refuses a bad value or a missing field as the aws plugin does, in its words, and answers describe as the plugin does. */
import { Order } from "effect"
import { type FakeIdentityInput, type FakeScript, shownName } from "@runbooks/core/credential/fake"
import { debugQuoted } from "@runbooks/core/credential/rustDebug"

/** The plugin's limit on a region name, copied. */
const MAX_REGION_LENGTH = 32

/** The plugin's length past which a refused value is only counted, copied. */
const MAX_SHOWN_LENGTH = 20

/** The plugin's Region::parse, copied: lower-case letters, digits and hyphens, a letter first, a digit last, and a hyphen inside. */
const notARegion = (value: string): string | undefined => {
  if (
    value.length <= MAX_REGION_LENGTH &&
    value.includes("-") &&
    /^[a-z][a-z0-9-]*[0-9]$/.test(value)
  )
    return undefined
  const length = Array.from(value).length
  const shown = length <= MAX_SHOWN_LENGTH ? debugQuoted(value) : `a ${length}-character value`
  return `${shown} is not an AWS region name like us-east-1`
}

const regionCheck =
  (field: string) =>
  (value: string): string | undefined => {
    const why = notARegion(value)
    return why === undefined ? undefined : `the ${field} field is invalid: ${why}`
  }

const settingChecks = (settings: { readonly [setting: string]: string }): string | undefined => {
  const unknown = [
    ...new Set(
      Object.keys(settings)
        .filter((name) => name !== "defaultRegion")
        .map(shownName),
    ),
  ].sort()
  const region = settings["defaultRegion"]
  const problems = [
    ...(unknown.length === 0
      ? []
      : [`AWS has no setting ${unknown.join(", ")}: its only setting is defaultRegion`]),
    ...(region === undefined || notARegion(region) === undefined
      ? []
      : [`settings.defaultRegion is invalid: ${notARegion(region)}`]),
  ]
  return problems.length === 0 ? undefined : problems.join("; ")
}

/** The plugin's prefix rule, copied: upper-case letters, digits and underscores, a letter first and an underscore last. */
const sourcesCheck = (
  sources: ReadonlyArray<{
    readonly kind: string
    readonly prefix?: string
    readonly name?: string
  }>,
): string | undefined => {
  for (const source of sources) {
    if (source.kind === "named")
      return `AWS has no detection source named ${debugQuoted(
        Array.from(source.name ?? "")
          .slice(0, 64)
          .join(""),
      )}: it reads env and an earlier block's values`
    const prefix = source.kind === "env" ? (source.prefix ?? "") : ""
    if (prefix !== "" && !/^[A-Z][A-Z0-9_]*_$/.test(prefix))
      return `the env source's prefix ${debugQuoted(Array.from(prefix).slice(0, 64).join(""))} is invalid: use upper-case letters, digits and underscores, starting with a letter and ending with an underscore, like PROD_`
  }
  return undefined
}

/** The plugin's account pin rule, copied: 12 digits; a refusal shows the first 32 characters. */
const accountPinCheck = (id: string): string | undefined =>
  /^[0-9]{12}$/.test(id)
    ? undefined
    : `the account pin is invalid: ${debugQuoted(Array.from(id).slice(0, 32).join(""))} is not an AWS account id: it should be 12 digits`

const constraintsCheck = (
  _call: "detect" | "signIn",
  pins: { readonly [level: string]: string },
  requirements: ReadonlyArray<unknown>,
): string | undefined => {
  for (const [level, value] of Object.entries(pins).sort(
    Order.mapInput(Order.String, ([name]) => name),
  )) {
    if (level === "account") {
      const refused = accountPinCheck(value)
      if (refused !== undefined) return refused
    } else if (level === "role") {
      if (value === "") return "the role pin is empty"
    } else
      return `pins has level ${debugQuoted(Array.from(level).slice(0, 64).join(""))}, but AWS's levels are account and role`
  }
  return requirements.length === 0
    ? undefined
    : "AWS sign-in takes no requirements: remove them from the request"
}

/** The plugin's limit on an SSO Start URL, copied. */
const MAX_START_URL_BYTES = 2048

/** The plugin's SSO Start URL rule, copied: https:// and a host, within MAX_START_URL_BYTES, no Unicode white space. */
const startUrlCheck = (value: string): string | undefined =>
  value.length > "https://".length &&
  value.startsWith("https://") &&
  new TextEncoder().encode(value).length <= MAX_START_URL_BYTES &&
  !/\p{White_Space}/u.test(value)
    ? undefined
    : "the ssoStartUrl field should be your AWS access portal's https:// URL, like https://my-org.awsapps.com/start"

const IDENTITY_NAMES = {
  accountId: "AWS_ACCOUNT_ID",
  accountName: "AWS_ACCOUNT_NAME",
  principalArn: "AWS_PRINCIPAL_ARN",
  roleName: "AWS_ROLE_NAME",
  authMethod: "AWS_AUTH_TYPE",
} as const

const ACCOUNT_ALIASES: ReadonlyMap<string, string> = new Map([
  ["111111111111", "fake-alias-production"],
])

const accountName = ({ via, targets, pinned }: FakeIdentityInput): string => {
  const account = targets["account"]
  if (account === undefined || account === null) return ""
  const chosenInSso =
    via.kind === "signIn" &&
    via.method === "sso" &&
    !(pinned.includes("account") && pinned.includes("role"))
  return chosenInSso ? account.name : (ACCOUNT_ALIASES.get(account.id) ?? "")
}

const principalArn = ({ login, targets }: Pick<FakeIdentityInput, "login" | "targets">): string => {
  if (login.principal.startsWith("arn:")) return login.principal
  const account = targets["account"]?.id
  const role = targets["role"]?.name
  return account === undefined || role === undefined
    ? ""
    : `arn:aws:sts::${account}:assumed-role/AWSReservedSSO_${role}_fake/${login.principal}`
}

const DEFAULT_REGION = {
  name: "defaultRegion",
  label: "Default Region",
  required: false,
  secret: false,
}

export const AWS_FAKE: FakeScript = {
  prefix: "AWS",
  names: {
    token: "AWS_SECRET_ACCESS_KEY",
    accessKeyId: "AWS_ACCESS_KEY_ID",
    sessionToken: "AWS_SESSION_TOKEN",
    expiresAt: "AWS_CREDENTIAL_EXPIRATION",
    ...IDENTITY_NAMES,
    securityToken: "AWS_SECURITY_TOKEN",
    profile: "AWS_PROFILE",
    defaultProfile: "AWS_DEFAULT_PROFILE",
  },
  tokenTo: ["env", "output"],
  parts: {
    accessKeyId: { required: true, typedIn: "accessKeyId" },
    sessionToken: { sensitive: true, typedIn: "sessionToken", emptyTo: ["output"] },
  },
  readsExpiry: true,
  sourceRegion: {
    field: "defaultRegion",
    env: ["AWS_REGION", "AWS_DEFAULT_REGION"],
    values: ["AWS_REGION"],
    refusal: (variable, value) => {
      const why = notARegion(value)
      return why === undefined ? undefined : `${variable}: ${why}`
    },
  },
  fieldNames: { defaultRegion: ["AWS_REGION", "AWS_DEFAULT_REGION"] },
  fieldDefaults: { defaultRegion: { otherwise: "us-east-1" } },
  fieldChecks: {
    defaultRegion: regionCheck("defaultRegion"),
    ssoRegion: regionCheck("ssoRegion"),
    ssoStartUrl: startUrlCheck,
  },
  notSignedInWords: "not signed in to AWS: sign in first",
  settingChecks,
  sourcesCheck,
  fieldProblems: ({ method, unknown, known, missing }) => {
    const parts = [
      ...(missing.length === 0 ? [] : [`the ${method} method needs ${missing.join(", ")}`]),
      ...(unknown.length === 0
        ? []
        : [
            `the ${method} method has no field ${unknown.join(", ")}: its fields are ${known.join(", ")}`,
          ]),
    ]
    return parts.length === 0 ? undefined : parts.join("; ")
  },
  notAChoice: ({ value, choices }) =>
    `there is no AWS profile ${debugQuoted(value)} in ~/.aws/config or ~/.aws/credentials: ${choices.length === 0 ? "there are no profiles" : `the profiles are ${choices.join(", ")}`}`,
  constraintsCheck,
  principalOf: (input) => principalArn(input) || input.login.principal,
  card: (input) => {
    const { account, role } = input.targets
    return {
      kind: role === undefined || role === null ? input.login.kind : "role",
      targets:
        account === undefined || account === null
          ? input.targets
          : { ...input.targets, account: { ...account, name: accountName(input) || account.id } },
    }
  },
  identity: (input) => [
    {
      name: IDENTITY_NAMES.accountId,
      value: input.targets["account"]?.id ?? "",
      to: ["env", "output"],
    },
    { name: IDENTITY_NAMES.accountName, value: accountName(input), to: ["output"] },
    { name: IDENTITY_NAMES.principalArn, value: principalArn(input), to: ["output"] },
    { name: IDENTITY_NAMES.roleName, value: input.targets["role"]?.name ?? "", to: ["output"] },
    {
      name: IDENTITY_NAMES.authMethod,
      value: input.via.kind === "signIn" ? input.via.method : "credentials",
      to: ["output"],
    },
  ],
  methods: [
    {
      name: "credentials",
      label: "Static Credentials",
      tokenField: "secretAccessKey",
      fields: [
        { name: "accessKeyId", label: "Access Key ID", required: true, secret: false },
        { name: "secretAccessKey", label: "Secret Access Key", required: true, secret: true },
        { name: "sessionToken", label: "Session Token", required: false, secret: true },
        DEFAULT_REGION,
      ],
    },
    {
      name: "sso",
      label: "AWS SSO",
      fields: [
        { name: "ssoStartUrl", label: "SSO Start URL", required: true, secret: false },
        { name: "ssoRegion", label: "SSO Region", required: false, secret: false },
        DEFAULT_REGION,
      ],
      prompts: ["openUrl", "waiting"],
      signsInAs: "fake-aws-sso-0001",
    },
    {
      name: "profile",
      label: "Local Profile",
      fields: [
        {
          name: "profile",
          label: "Profile",
          required: true,
          secret: false,
          choices: [{ value: "fake-dev", label: "fake-dev" }],
        },
        DEFAULT_REGION,
      ],
      signsInAs: "fake-aws-secret-0001",
    },
  ],
  levels: [
    { name: "account", label: "AWS account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn" },
  ],
  targets: {
    account: [
      { id: "111111111111", name: "fake-production" },
      { id: "222222222222", name: "fake-staging" },
    ],
    role: [
      { id: "Admin", name: "Admin", parent: "111111111111" },
      { id: "ReadOnly", name: "ReadOnly", parent: "111111111111" },
      { id: "Admin", name: "Admin", parent: "222222222222" },
    ],
  },
  requirements: [],
  logins: [
    {
      token: "fake-aws-secret-0001",
      principal: "arn:aws:iam::111111111111:user/fake-dev",
      kind: "user",
      targets: { account: "111111111111", role: null },
      fixedTargets: true,
      values: { accessKeyId: "AKIAFAKE0001" },
    },
    {
      token: "fake-aws-role-0001",
      principal: "arn:aws:sts::111111111111:assumed-role/Admin/fake-session",
      kind: "role",
      targets: { account: "111111111111", role: "Admin" },
      fixedTargets: true,
      values: { accessKeyId: "ASIAFAKE0001", sessionToken: "fake-aws-session-0001" },
    },
    {
      token: "fake-aws-sso-0001",
      principal: "fake-sso@example.com",
      kind: "user",
      lifetimeMillis: 8 * 60 * 60_000,
      foundTargets: { account: "111111111111", role: "Admin" },
      values: { accessKeyId: "ASIAFAKESSO0001", sessionToken: "fake-aws-sso-session-0001" },
    },
  ],
}
