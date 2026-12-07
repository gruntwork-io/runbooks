/**
 * The fake `aws` provider's script: AWS's methods, fields and levels, as
 * the AWS plugin describes them, answered from memory, for `runbooks test`
 * and the app's dev mode (`blocks/fakes.ts`). A detection source finds a
 * login as the plugin does: it holds the secret key, which names the login,
 * and the access key id, both set and not empty, and may hold a session token
 * and a region, which the plugin refuses when it is no region name, naming
 * the variable it read it in: AWS_REGION, else AWS_DEFAULT_REGION. A run gets
 * what the plugin gives it: AWS_SECRET_ACCESS_KEY, the access key id and
 * session token a source held, or a sign-in typed (an empty session token goes
 * to the outputs when there is none), and
 * AWS_CREDENTIAL_EXPIRATION: a source's, if it is an RFC 3339 date, else the
 * login's own when its credential expires. It gets the Default
 * Region a sign-in held as AWS_REGION, and the region the source held, else
 * the block's own, else us-east-1, when the sign-in held none or the login
 * was found. It refuses what the plugin refuses, in the plugin's words: a
 * Default Region or SSO Region that is no region name, a setting other than
 * the block's Default Region, an env source's prefix that is not upper-case
 * letters, digits and underscores ending in one, an account pin that is not
 * 12 digits, an SSO Start URL that is not an https:// URL, and a field its
 * method needs that is left out or empty, which it names with the fields its
 * method lacks, before it checks the value of any. A profile it doesn't list
 * is refused by the files that would hold it. Unlike the plugin, it reads no
 * web identity role or token file, and asks no STS: keys it knows are valid
 * whatever the access key id beside them, white space included. Its logins:
 *
 * - Static Credentials with the secret key `fake-aws-secret-0001`: an IAM
 *   user in account 111111111111, which it comes with, and with no role, as
 *   an IAM user has none: its role is null, as the plugin answers for
 *   keys, and `targets` refuses for it.
 * - The secret key `fake-aws-role-0001`: the keys of a role session in the
 *   same account as role Admin, as `sts assume-role` or a web identity
 *   gives. It comes with both, and `targets` refuses for it too.
 * - AWS SSO, which opens a page and waits: a user who reaches both
 *   accounts, so the person chooses an account, then a role.
 * - Local Profile `fake-dev`: as the static key's user.
 *
 * It differs from the plugin, in the plugin's favour, besides what the shared
 * fake lists (`packages/core/src/credential/fake.ts`):
 * - `targets` and `select` for keys say "There is no AWS account to choose
 *   for these credentials: their targets are fixed" and "There is nothing to
 *   select for these credentials: their targets are fixed"; the plugin says
 *   "AWS has no account to choose for these credentials: their account and
 *   role are fixed". An unknown level is "The fake has no level x"; the plugin
 *   lists its levels. `select` asks for a sign-in before it checks the levels;
 *   the plugin checks the levels first.
 * - A pin the credentials do not match is "The login cannot reach account B."
 *   for an account the login can't reach, "The login comes with account A."
 *   for one it can, or "The login has no role."; the plugin says "these credentials are for
 *   account A, but this block needs account B", and the same for a role.
 * - An expired login is "The login has expired: sign in again." or "The
 *   credential has expired: sign in again."; the plugin says "the AWS
 *   credentials expired at <time>: sign in again".
 * - An AWS_CREDENTIAL_EXPIRATION that is a leap second (23:59:60 in UTC) is
 *   ignored; the plugin reads it as 23:59:59.999999999.
 * - A login an env source with a prefix finds has the method "env"; the
 *   plugin's is "env:PREFIX".
 * - A select that leaves a pin is refused in other words. The plugin says
 *   "this block needs account X, not Y: choose account X", or the same of
 *   a role; the fake says "The block pins account X, not Y."
 * - For an SSO login, a select with a null target is invalidParams in both,
 *   whether or not the level is pinned, as no AWS level is optional. The
 *   plugin says "targets.account is null, but AWS's account level is not
 *   optional"; the fake says "Choose a AWS account."
 */
import { type FakeScript, shownName } from "@runbooks/core/credential/fake"
import { debugQuoted } from "@runbooks/core/credential/rustDebug"

/** The longest region name the plugin takes, in bytes. */
const MAX_REGION_LENGTH = 32

/** The longest refused value the plugin shows: a longer one is more likely a key pasted into the wrong box. */
const MAX_SHOWN_LENGTH = 20

/**
 * Why the plugin refuses `value` as a region (`Region::parse`): lower-case
 * letters, digits and hyphens, at most 32 of them, starting with a letter,
 * ending with a digit and holding a hyphen. A value of 20 characters or
 * fewer is shown, in quotes, and a longer one only counted.
 */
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

/** The plugin's check of a region field: its refusal names the field. */
const regionCheck =
  (field: string) =>
  (value: string): string | undefined => {
    const why = notARegion(value)
    return why === undefined ? undefined : `the ${field} field is invalid: ${why}`
  }

/**
 * The plugin's check of the settings `configure` gets: it has one,
 * `defaultRegion`, which must be a region name. Every problem is in its
 * one refusal, joined by `; `, and a setting's name it shows only as an
 * identifier of 64 bytes or fewer, each name once as the plugin's set holds it.
 */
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

/**
 * The plugin's check of the sources: the first it can't read, in the order
 * given. An `env` prefix is upper-case letters, digits and underscores,
 * starting with a letter and ending with an underscore (empty is none); AWS
 * names no source. Each shows the first 64 characters of what it refuses.
 */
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

/** The plugin's check of an account pin: 12 digits. It shows the first 32 characters. */
const accountPinCheck = (id: string): string | undefined =>
  /^[0-9]{12}$/.test(id)
    ? undefined
    : `the account pin is invalid: ${debugQuoted(Array.from(id).slice(0, 32).join(""))} is not an AWS account id: it should be 12 digits`

/**
 * The plugin's check of a call's pins and requirements: the first pin it
 * refuses, in level order (it reads a map, so has none), then any requirement,
 * which AWS has no kind of. A level it lacks is shown as the first 64
 * characters of its name.
 */
const constraintsCheck = (
  _call: "detect" | "signIn",
  pins: { readonly [level: string]: string },
  requirements: ReadonlyArray<unknown>,
): string | undefined => {
  for (const [level, value] of Object.entries(pins).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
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

/** The longest SSO Start URL the plugin takes, in bytes. */
const MAX_START_URL_BYTES = 2048

/**
 * The plugin's check of the SSO Start URL: `https://` and a host, at most 2048
 * bytes, and no white space (Unicode's, as Rust's `char::is_whitespace`).
 */
const startUrlCheck = (value: string): string | undefined =>
  value.length > "https://".length &&
  value.startsWith("https://") &&
  new TextEncoder().encode(value).length <= MAX_START_URL_BYTES &&
  !/\p{White_Space}/u.test(value)
    ? undefined
    : "the ssoStartUrl field should be your AWS access portal's https:// URL, like https://my-org.awsapps.com/start"

/** The field every method has: the region a run gets when the credential names none. */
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
  fieldNames: { defaultRegion: "AWS_REGION" },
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
      values: { accessKeyId: "ASIAFAKESSO0001", sessionToken: "fake-aws-sso-session-0001" },
    },
  ],
}
