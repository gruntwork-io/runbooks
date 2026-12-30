import { Option, Schema } from "effect"
import {
  type CredentialRequest,
  defineCredential,
  type MethodLook,
  requiredTitle,
  type InstructionStep,
} from "@runbooks/blocks-core/contract"
import { given, givenOf } from "@runbooks/blocks-core/given"
import {
  detectFrom,
  detectSources,
  sourceBlocks,
  sourceIssues,
} from "@runbooks/core/credential/detectSources"
import { hintLines, pastedCode } from "@runbooks/core/credential/hints"
import {
  methodList,
  methodsIssues,
  methodTab,
  noBrowserWithout,
  openingMethod,
  requestMethods,
} from "@runbooks/core/credential/methodTab"
import { isTemplateString } from "@runbooks/core/domain/boilerplate/templateString"
import { AWS_REGIONS } from "./regions.ts"

const AWS_NAMES = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SECURITY_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_CREDENTIAL_EXPIRATION",
  "AWS_ACCOUNT_ID",
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_ROLE_ARN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_SESSION_NAME",
] as const

const ENV_GROUPS = [["AWS_REGION", "AWS_DEFAULT_REGION"]] as const satisfies ReadonlyArray<
  ReadonlyArray<(typeof AWS_NAMES)[number]>
>

const NEEDS_ONE_OF = [
  ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
  ["AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE"],
] as const satisfies ReadonlyArray<ReadonlyArray<(typeof AWS_NAMES)[number]>>

const IDENTITY_OUTPUTS = [
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_CREDENTIAL_EXPIRATION",
  "AWS_ACCOUNT_ID",
] as const satisfies ReadonlyArray<(typeof AWS_NAMES)[number]>

const OUTPUT_ONLY = [
  "AWS_ACCOUNT_NAME",
  "AWS_PRINCIPAL_ARN",
  "AWS_ROLE_NAME",
  "AWS_AUTH_TYPE",
] as const

const METHODS = ["credentials", "sso", "profile"] as const

const DEFAULT_TAB: (typeof METHODS)[number] = "credentials"

const DEFAULT_SOURCES = ["env"] as const

const LABELS = {
  credentials: "Static Credentials",
  sso: "AWS SSO",
  profile: "Local Profile",
} satisfies Record<(typeof METHODS)[number], string>

const REGION_LOOK = {
  defaultRegion: {
    placeholder: "Select region...",
    help: "This is the AWS region used by CLI commands that don't explicitly specify a region. This sets the `AWS_REGION` and `AWS_DEFAULT_REGION` environment variables.",
    picker: { choices: AWS_REGIONS, search: "Search regions...", noMatch: "No region found." },
  },
}

const LOOKS = {
  credentials: {
    icon: "key-round",
    fields: {
      accessKeyId: { placeholder: "AKIAIOSFODNN7EXAMPLE" },
      secretAccessKey: { placeholder: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
      sessionToken: { placeholder: "For temporary credentials only" },
      ...REGION_LOOK,
    },
  },
  sso: {
    icon: "external-link",
    description:
      "Click the button below to open AWS IAM Identity Center (formerly AWS SSO) in your browser. After authenticating, you'll be redirected back here.",
    submit: "Sign in with SSO",
    fields: { ssoStartUrl: { placeholder: "https://my-org.awsapps.com/start" }, ...REGION_LOOK },
  },
  profile: { icon: "user", submit: "Use Selected Profile", fields: REGION_LOOK },
} satisfies Record<(typeof METHODS)[number], MethodLook>

const US_EAST_1 = "us-east-1"

export const isAccountId = (text: string): boolean => /^[0-9]{12}$/.test(text)

const AccountId = Schema.String.check(
  Schema.makeFilter((id: string) => {
    const named = given(id)
    return named === undefined || isTemplateString(id) || isAccountId(named)
      ? undefined
      : "an AWS account ID is 12 digits, such as 111122223333"
  }),
)

const AwsAuthProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Sign in to AWS"'),
  ssoStartUrl: Schema.optionalKey(
    Schema.String.annotate({
      description: "Fills in the SSO tab's start URL, such as `https://my-org.awsapps.com/start`.",
    }),
  ),
  ssoRegion: Schema.optionalKey(
    Schema.String.annotate({ description: "Fills in the SSO tab's region.", default: US_EAST_1 }),
  ),
  ssoAccountId: Schema.optionalKey(
    AccountId.annotate({
      description:
        "With `ssoRoleName`, the account the block signs in to: it refuses credentials that can't reach it, and after an SSO sign-in it selects it without asking. Alone, it pins nothing.",
    }),
  ),
  ssoRoleName: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "With `ssoAccountId`, the role the block signs in as, in that account: it refuses credentials that can't reach it, and after an SSO sign-in it selects it without asking. Alone, it pins nothing.",
    }),
  ),
  defaultRegion: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Fills in each tab's Default Region, and is the region a run gets when the credentials name none.",
      default: US_EAST_1,
    }),
  ),
  defaultTab: Schema.optionalKey(methodTab(LABELS).annotate({ default: DEFAULT_TAB })),
  methods: Schema.optionalKey(methodList(LABELS)),
  detectCredentials: Schema.optionalKey(
    detectSources([]).annotate({
      description:
        'Where the block looks for credentials before the user signs in, in order: `"env"`, the AWS environment variables; `{ env: { prefix: "PROD_" } }`, the same under a prefix; `{ block: "id" }`, the outputs of a block that runs, one at most. `false` looks nowhere.',
      default: DEFAULT_SOURCES,
    }),
  ),
}).check(Schema.makeFilter((p) => [...sourceIssues(p), ...methodsIssues(p, LABELS)]))
export type AwsAuthProps = typeof AwsAuthProps.Type

export const request = (p: AwsAuthProps): CredentialRequest => {
  const account = given(p.ssoAccountId)
  const role = given(p.ssoRoleName)
  const region = { defaultRegion: given(p.defaultRegion) ?? US_EAST_1 }
  const tab = openingMethod(METHODS, DEFAULT_TAB, p)
  return {
    detect: detectFrom(p.detectCredentials ?? DEFAULT_SOURCES),
    pins: account !== undefined && role !== undefined ? { account, role } : {},
    requirements: [],
    settings: givenOf({ defaultRegion: p.defaultRegion }),
    methods: requestMethods(p.methods),
    defaultMethod: Option.some(tab),
    methodDefaults: {
      credentials: region,
      sso: {
        ...givenOf({ ssoStartUrl: p.ssoStartUrl }),
        ssoRegion: given(p.ssoRegion) ?? US_EAST_1,
        ...region,
      },
      profile: region,
    },
    methodLooks: LOOKS,
  }
}

export const instruction = (p: AwsAuthProps): ReadonlyArray<InstructionStep> => {
  const sso = p.methods === undefined || p.methods.includes("sso")
  const written = given(p.ssoAccountId)
  const account = pastedCode(written)
  const hints = hintLines([
    ["Account", account === undefined ? written : undefined],
    ["SSO start URL", sso ? given(p.ssoStartUrl) : undefined],
    ["SSO region", sso ? given(p.ssoRegion) : undefined],
    ["Role", given(p.ssoRoleName)],
  ])
  return [
    {
      kind: "text",
      markdown: account === undefined ? "Log into AWS." : `Log into AWS in the ${account} account.`,
    },
    ...(hints.length === 0 ? [] : [{ kind: "text" as const, markdown: hints.join("\n") }]),
  ]
}

export const awsAuth = defineCredential({
  name: "AwsAuth",
  since: "0.1.0",
  class: "credential",
  props: AwsAuthProps,
  children: { kind: "none" },
  references: { detectCredentials: sourceBlocks(() => NEEDS_ONE_OF) },
  effects: ["network", "browser"],
  unusedEffects: (p) => noBrowserWithout("sso", p.methods),
  scope: "aws",
  provider: "aws",
  taskProp: { name: "awsAuthId" },
  envNames: AWS_NAMES,
  envGroups: ENV_GROUPS,
  outputs: () => ({
    ...Object.fromEntries(
      [...IDENTITY_OUTPUTS, ...OUTPUT_ONLY].map((name) => [name, { sensitive: false }] as const),
    ),
    AWS_CREDENTIAL_EXPIRATION: { sensitive: false, renews: true as const },
  }),
  suggests: () => ({
    principal: "AWS_PRINCIPAL_ARN",
    lists: {
      account: {
        from: "targets",
        current: { id: "AWS_ACCOUNT_ID", name: "AWS_ACCOUNT_NAME" },
      },
      role: {
        from: "targets",
        under: "account",
        current: { id: "AWS_ROLE_NAME", name: "AWS_ROLE_NAME" },
      },
      region: { from: "choices", under: "account", current: { id: "AWS_REGION" } },
    },
  }),
  request,
  instruction,
})
