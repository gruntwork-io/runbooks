/** Refuses a bad value or a missing field as the aws plugin does, in its words, and answers describe as the plugin does. */
import {
  type FakeIdentityInput,
  type FakeLogin,
  type FakeRead,
  type FakeScript,
  type FakeSource,
  type FakeValue,
  fakeValues,
  holdsIn,
  levelValues,
  parseRfc3339,
  shownName,
} from "@runbooks/core/credential/fake"
import { debugQuoted, listed, quotedWithin } from "@runbooks/core/credential/rustDebug"
import { EnvPrefix } from "@runbooks/blocks-core/given"
import { Schema } from "effect"
import { isAccountId } from "./block.ts"

const MAX_PROFILE_NAME_CHARS = 64
const MAX_LISTED_PROFILES = 10

const quotedProfile = (name: string): string => quotedWithin(name, MAX_PROFILE_NAME_CHARS)

const MAX_REGION_LENGTH = 32

const MAX_SHOWN_LENGTH = 20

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

const isEnvPrefix = Schema.is(EnvPrefix)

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
    if (prefix !== "" && !isEnvPrefix(prefix))
      return `the env source's prefix ${debugQuoted(Array.from(prefix).slice(0, 64).join(""))} is invalid: use upper-case letters, digits and underscores, starting with a letter and ending with an underscore, like PROD_`
  }
  return undefined
}

const accountPinCheck = (id: string): string | undefined =>
  isAccountId(id)
    ? undefined
    : `the account pin is invalid: ${debugQuoted(Array.from(id).slice(0, 32).join(""))} is not an AWS account id: it should be 12 digits`

const constraintsCheck = (
  _call: "detect" | "signIn",
  pins: { readonly [level: string]: string },
  requirements: ReadonlyArray<unknown>,
): string | undefined => {
  // The role pin first, as the plugin reads them.
  if (pins["role"] === "") return "the role pin is empty"
  const account = pins["account"]
  const refused = account === undefined ? undefined : accountPinCheck(account)
  if (refused !== undefined) return refused
  return requirements.length === 0
    ? undefined
    : "AWS sign-in takes no requirements: remove them from the request"
}

const MAX_START_URL_BYTES = 2048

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

const FIELD_CHECKS: { readonly [field: string]: (value: string) => string | undefined } = {
  defaultRegion: regionCheck("defaultRegion"),
  ssoRegion: regionCheck("ssoRegion"),
  ssoStartUrl: startUrlCheck,
}

const takesFields: NonNullable<FakeScript["takesFields"]> = ({
  method,
  fields,
  missing,
  listed: offered,
}) => {
  if (missing.length > 0) return `the ${method} method needs ${missing.join(", ")}`
  for (const { name } of offered) {
    const value = fields[name]
    const why = value === undefined || value === "" ? undefined : FIELD_CHECKS[name]?.(value)
    if (why !== undefined) return why
  }
  for (const { name, choices } of offered) {
    const value = fields[name]
    if (value === undefined || choices === undefined) continue
    const values = choices.map((choice) => choice.value)
    if (!values.includes(value))
      return `there is no AWS profile ${quotedProfile(value)} in ~/.aws/config or ~/.aws/credentials: ${values.length === 0 ? "there are no profiles" : `the profiles are ${listed(values.map(quotedProfile), ", ", MAX_LISTED_PROFILES)}`}`
  }
  return fields
}

interface AwsLogin extends FakeLogin {
  readonly values: { readonly accessKeyId: string; readonly sessionToken?: string }
}

const LOGINS: ReadonlyArray<AwsLogin> = [
  {
    token: "fake-aws-secret-0001",
    principal: "arn:aws:iam::111111111111:user/fake-dev",
    kind: "user",
    targets: { account: "111111111111", role: null },
    fixedTargets: true,
    values: { accessKeyId: "AKIAFAKE0001" },
  },
  {
    token: "fake-aws-slow-secret-0001",
    principal: "arn:aws:iam::111111111111:user/fake-slow",
    kind: "user",
    targets: { account: "111111111111", role: null },
    fixedTargets: true,
    values: { accessKeyId: "AKIAFAKESLOW0001" },
    signOutMillis: 3000,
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
]

const NAMES = {
  token: "AWS_SECRET_ACCESS_KEY",
  accessKeyId: "AWS_ACCESS_KEY_ID",
  sessionToken: "AWS_SESSION_TOKEN",
  expiresAt: "AWS_CREDENTIAL_EXPIRATION",
  ...IDENTITY_NAMES,
  securityToken: "AWS_SECURITY_TOKEN",
  profile: "AWS_PROFILE",
  defaultProfile: "AWS_DEFAULT_PROFILE",
}

const REGION_NAMES = ["AWS_REGION", "AWS_DEFAULT_REGION"]

const reads = (
  source: FakeSource,
  environment: { readonly [name: string]: string },
): FakeRead | string | undefined => {
  const holds = holdsIn(source, environment)
  const accessKeyId = holds(NAMES.accessKeyId)
  if (accessKeyId === undefined) return undefined
  const sessionToken = holds(NAMES.sessionToken)
  const region = (source.kind === "env" ? REGION_NAMES : ["AWS_REGION"]).find(
    (name) => holds(name) !== undefined,
  )
  const value = region === undefined ? undefined : holds(region)
  const why = value === undefined ? undefined : notARegion(value)
  if (why !== undefined)
    return `${source.kind === "env" ? (source.prefix ?? "") : ""}${region}: ${why}`
  const dated = holds(NAMES.expiresAt)
  return {
    kept: new Map([
      ["accessKeyId", accessKeyId],
      ...(sessionToken === undefined ? [] : [["sessionToken", sessionToken] as const]),
      ...(value === undefined ? [] : [["defaultRegion", value] as const]),
    ]),
    targets: {},
    expiry: (dated === undefined ? undefined : parseRfc3339(dated)) ?? "none",
    chosen: {},
  }
}

/** What was read, else what was typed, else what the login comes with: a read holds nothing else. */
const partValue = (input: FakeIdentityInput, part: "accessKeyId" | "sessionToken") => {
  const kept = input.kept.get(part)
  if (kept !== undefined || input.via.kind === "detected") return kept
  const method = input.via.method
  const typed = METHODS.some(
    ({ name, fields }) => name === method && fields.some((field) => field.name === part),
  )
  if (!typed) return LOGINS.find(({ token }) => token === input.login.token)?.values[part]
  const value = input.fields.get(part)
  return value === "" ? undefined : value
}

const values = (input: FakeIdentityInput): ReadonlyArray<FakeValue> => {
  const script = { prefix: "AWS", names: NAMES }
  const sessionToken = partValue(input, "sessionToken")
  const region =
    input.fields.get("defaultRegion") ||
    input.kept.get("defaultRegion") ||
    input.settings["defaultRegion"] ||
    "us-east-1"
  return [
    ...fakeValues(script, "token", input.login.token, ["env", "output"], true),
    ...levelValues(script, input.targets),
    ...REGION_NAMES.map((name): FakeValue => ({
      name,
      value: region,
      to: ["env", "output"],
      sensitive: false,
    })),
    ...fakeValues(script, "accessKeyId", partValue(input, "accessKeyId")),
    ...(sessionToken === undefined
      ? fakeValues(script, "sessionToken", "", ["output"], true)
      : fakeValues(script, "sessionToken", sessionToken, ["env", "output"], true)),
    ...fakeValues(script, "expiresAt", input.expiresAt),
    ...fakeValues(script, "accountId", input.targets["account"]?.id ?? ""),
    ...fakeValues(script, "accountName", accountName(input), ["output"]),
    ...fakeValues(script, "principalArn", principalArn(input), ["output"]),
    ...fakeValues(script, "roleName", input.targets["role"]?.name ?? "", ["output"]),
    ...fakeValues(
      script,
      "authMethod",
      input.via.kind === "signIn" ? input.via.method : "credentials",
      ["output"],
    ),
  ]
}

const describes: NonNullable<FakeScript["describes"]> = (input) => {
  const { account, role } = input.targets
  return {
    principal: principalArn(input) || input.login.principal,
    kind: role === undefined || role === null ? input.login.kind : "role",
    targets:
      account === undefined || account === null
        ? input.targets
        : { ...input.targets, account: { ...account, name: accountName(input) || account.id } },
    values: values(input),
    file: false,
  }
}

const METHODS: FakeScript["methods"] = [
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
]

export const AWS_FAKE: FakeScript = {
  prefix: "AWS",
  names: NAMES,
  choices: {
    region: [
      { value: "eu-west-1", label: "eu-west-1" },
      { value: "us-east-1", label: "us-east-1" },
      { value: "us-hostile-1", label: "us-\u202Eelitsoh-1", detail: "a\u200Bb" },
      { value: "us-west-2", label: "us-west-2" },
    ],
  },
  fieldNames: { defaultRegion: REGION_NAMES },
  notSignedInWords: "not signed in to AWS: sign in first",
  configure: (settings, environment, methods) =>
    settingChecks(settings) ?? { methods, environment },
  takesSources: (sources) => sourcesCheck(sources) ?? sources,
  takesRequirements: (call, pins, requirements) =>
    constraintsCheck(call, pins, requirements) ?? requirements,
  takesFields,
  reads,
  describes,
  methods: METHODS,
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
  logins: LOGINS,
}
