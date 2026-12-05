/**
 * The fake `aws` provider's script: AWS's methods, fields and levels, as
 * the AWS plugin describes them, answered from memory, for `runbooks test`
 * and the app's dev mode (`blocks/fakes.ts`). It names one value, the
 * secret key, so a run gets AWS_SECRET_ACCESS_KEY and no other key; a
 * detection source finds a login under that name. A run gets the Default
 * Region a sign-in held as AWS_REGION, as the plugin gives it, and the
 * block's own when the sign-in held none. It refuses a Default Region or
 * SSO Region the plugin refuses, in the plugin's words. Its logins:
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
 */
import type { FakeScript } from "@runbooks/core/credential/fake"

/** The longest region name the plugin takes, in bytes. */
const MAX_REGION_LENGTH = 32

/** The longest refused value the plugin shows: a longer one is more likely a key pasted into the wrong box. */
const MAX_SHOWN_LENGTH = 20

/** What Rust's `{:?}` writes for these characters in a string. */
const ESCAPED: { readonly [char: string]: string } = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\0": "\\0",
  '"': '\\"',
  "\\": "\\\\",
}

/**
 * `text` in quotes as Rust's `{:?}` writes it, which the plugin's refusal
 * shows: a control, format or separator character, or a combining mark,
 * that has no name above is written `\u{code}`.
 */
const quoted = (text: string): string =>
  `"${Array.from(text)
    .map((char) =>
      Object.hasOwn(ESCAPED, char)
        ? ESCAPED[char]
        : /[\p{C}\p{Z}\p{Mn}\p{Me}]/u.test(char) && char !== " "
          ? `\\u{${char.codePointAt(0)?.toString(16)}}`
          : char,
    )
    .join("")}"`

/**
 * The plugin's check of a region field (`Region::parse`): lower-case
 * letters, digits and hyphens, at most 32 of them, starting with a letter,
 * ending with a digit and holding a hyphen. Its refusal names the field
 * and shows the value, unless it is longer than 20 characters.
 */
const regionCheck =
  (field: string) =>
  (value: string): string | undefined => {
    if (
      value.length <= MAX_REGION_LENGTH &&
      value.includes("-") &&
      /^[a-z][a-z0-9-]*[0-9]$/.test(value)
    )
      return undefined
    const length = Array.from(value).length
    const shown = length <= MAX_SHOWN_LENGTH ? quoted(value) : `a ${length}-character value`
    return `the ${field} field is invalid: ${shown} is not an AWS region name like us-east-1`
  }

/** The field every method has: the region a run gets when the credential names none. */
const DEFAULT_REGION = {
  name: "defaultRegion",
  label: "Default Region",
  required: false,
  secret: false,
}

export const AWS_FAKE: FakeScript = {
  prefix: "AWS",
  names: { token: "AWS_SECRET_ACCESS_KEY" },
  fieldNames: { defaultRegion: "AWS_REGION" },
  fieldChecks: { defaultRegion: regionCheck("defaultRegion"), ssoRegion: regionCheck("ssoRegion") },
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
    },
    {
      token: "fake-aws-role-0001",
      principal: "arn:aws:sts::111111111111:assumed-role/Admin/fake-session",
      kind: "role",
      targets: { account: "111111111111", role: "Admin" },
      fixedTargets: true,
    },
    {
      token: "fake-aws-sso-0001",
      principal: "fake-sso@example.com",
      kind: "user",
      lifetimeMillis: 8 * 60 * 60_000,
    },
  ],
}
