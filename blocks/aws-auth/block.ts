/**
 * AwsAuth: signs in to AWS, and gives the blocks that name it in `envFrom`
 * (or `awsAuthId`) the credential's environment. A credential block: it
 * does no I/O, and turns its props into one request for the `aws`
 * provider, whose answers the engine moves the block through. The common
 * auth view draws it.
 *
 * - Its sign-in methods are the provider's: Static Credentials, AWS SSO
 *   and Local Profile. `methods` lists those it offers, in its order, and
 *   none offers all three. `defaultTab` names the one it opens on, which
 *   `methods` must list; none opens the first listed, else Static
 *   Credentials. An id it has no method for, or no method listed, is a
 *   configuration error (`methodTab`, `methodList`), where today's block
 *   opened Static Credentials. Detection is the same whatever it offers:
 *   a source holds keys, not a method.
 * - `detectCredentials` lists where to look for a login first: the
 *   environment (`"env"`), the environment under a prefix, and a block's
 *   outputs (`{ block }`, at most one). `false` turns detection off. By
 *   default it looks in the environment. A `{ block }` source is a
 *   reference: an id no block has is a configuration error, and so is a
 *   block that runs nothing, such as a form, whose outputs are what the
 *   person typed, or another sign-in block, whose outputs hold no keys.
 *   Detection waits there for that block to run unless a source before it
 *   has a login. It names its block as written: it fills no template.
 * - It takes `inputsId`, and the engine fills its props from the forms
 *   that names and other blocks' outputs (the block contract's Filling),
 *   each form as of its latest Submit. A change to a value a sign-in prop
 *   reads starts the block over; one only its title or description reads
 *   does not.
 * - `ssoAccountId` with `ssoRoleName` pins the account and role: a login
 *   that cannot reach them is refused, and one that can needs no
 *   confirmation. `ssoAccountId` alone pins nothing, as today.
 * - `ssoStartUrl` and `ssoRegion` fill in the SSO tab's fields, and
 *   `defaultRegion` every tab's Default Region, and is the region a run
 *   gets when the credential names none.
 * - Its outputs are the region and the credential's expiry: identity, not
 *   keys. The keys reach a run only through `envFrom`.
 */
import { Option, Schema } from "effect"
import {
  BlockId,
  type CredentialRequest,
  defineCredential,
  type DetectSource,
  type MethodLook,
  requiredTitle,
  type InstructionStep,
} from "@runbooks/blocks-core/contract"
import { hintLines, pastedCode } from "@runbooks/core/credential/hints"
import {
  methodList,
  methodsIssues,
  methodTab,
  openingMethod,
  requestMethods,
} from "@runbooks/core/credential/methodTab"
import { AWS_REGIONS } from "./regions.ts"

/** Every name the provider may set for a run, the keys among them. */
const AWS_NAMES = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_CREDENTIAL_EXPIRATION",
] as const

/** The provider's sign-in methods, the block's tabs, in its order. */
const METHODS = ["credentials", "sso", "profile"] as const

/** The tab the block opens on without `defaultTab` or `methods`. */
const DEFAULT_TAB: (typeof METHODS)[number] = "credentials"

/** Where the block looks for a login without `detectCredentials`. */
const DEFAULT_SOURCES = ["env"] as const

/** Each method's tab, by its id. */
const LABELS = {
  credentials: "Static Credentials",
  sso: "AWS SSO",
  profile: "Local Profile",
} satisfies Record<(typeof METHODS)[number], string>

/**
 * Each tab's Default Region, with today's help, picked from today's list
 * of regions. It has no row that empties it, as today's: every tab has a
 * default, `defaultRegion` or us-east-1.
 */
const REGION_LOOK = {
  defaultRegion: {
    placeholder: "Select region...",
    help: "This is the AWS region used by CLI commands that don't explicitly specify a region. This sets the `AWS_REGION` environment variable.",
    picker: { choices: AWS_REGIONS, search: "Search regions...", noMatch: "No region found." },
  },
}

/** How each method's tab is drawn, in today's words. */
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

/** What today's block uses when the author names no region. */
const US_EAST_1 = "us-east-1"

/**
 * Where to look for a login. A prefix is any string, as today's block
 * passes it on: `PROD_` reads PROD_AWS_ACCESS_KEY_ID.
 */
const Source = Schema.Union([
  Schema.Literal("env"),
  Schema.Struct({ env: Schema.Struct({ prefix: Schema.optionalKey(Schema.String) }) }),
  Schema.Struct({ block: BlockId }),
])

const AwsAuthProps = Schema.Struct({
  /** Its heading, which it must have (`requiredTitle`): today's default, "AWS Authentication", is gone. */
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
    Schema.String.annotate({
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
    Schema.Union([Schema.Literal(false), Schema.Array(Source)]).annotate({
      description:
        'Where the block looks for credentials before the user signs in, in order: `"env"`, the AWS environment variables; `{ env: { prefix: "PROD_" } }`, the same under a prefix; `{ block: "id" }`, the outputs of a block that runs, one at most. `false` looks nowhere.',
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
              "it names more than one block: an AwsAuth block reads one block's outputs at most",
          },
        ]
      : []),
    ...methodsIssues(p, LABELS),
  ]),
)
export type AwsAuthProps = typeof AwsAuthProps.Type

const sourceOf = (source: typeof Source.Type): DetectSource => {
  if (source === "env") return { kind: "env", prefix: Option.none() }
  if ("block" in source) return { kind: "outputs", from: source.block }
  return { kind: "env", prefix: Option.fromUndefinedOr(source.env.prefix) }
}

export const request = (p: AwsAuthProps): CredentialRequest => {
  const region = { defaultRegion: p.defaultRegion ?? US_EAST_1 }
  const tab = openingMethod(METHODS, DEFAULT_TAB, p)
  return {
    detect:
      p.detectCredentials === false ? [] : (p.detectCredentials ?? DEFAULT_SOURCES).map(sourceOf),
    pins:
      p.ssoAccountId !== undefined && p.ssoRoleName !== undefined
        ? { account: p.ssoAccountId, role: p.ssoRoleName }
        : {},
    requirements: [],
    settings: p.defaultRegion === undefined ? {} : { defaultRegion: p.defaultRegion },
    methods: requestMethods(p.methods),
    defaultMethod: Option.some(tab),
    methodDefaults: {
      credentials: region,
      sso: {
        ...(p.ssoStartUrl === undefined ? {} : { ssoStartUrl: p.ssoStartUrl }),
        ssoRegion: p.ssoRegion ?? US_EAST_1,
        ...region,
      },
      profile: region,
    },
    methodLooks: LOOKS,
  }
}

/**
 * Instruction mode's "Log into AWS", with the SSO details to sign in by
 * hand while it offers AWS SSO. A value that can't be pasted is left out
 * (`hintLines`); an account the heading can't name is a hint that says
 * why.
 */
export const instruction = (p: AwsAuthProps): ReadonlyArray<InstructionStep> => {
  const sso = p.methods === undefined || p.methods.includes("sso")
  const account = pastedCode(p.ssoAccountId)
  const hints = hintLines([
    ["Account", account === undefined ? p.ssoAccountId : undefined],
    ["SSO start URL", sso ? p.ssoStartUrl : undefined],
    ["SSO region", sso ? p.ssoRegion : undefined],
    ["Role", p.ssoRoleName],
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
  references: {
    // A source reads the block's outputs once it has run, as `{{ .outputs }}` does.
    detectCredentials: {
      capability: "run",
      ids: (sources) =>
        sources === false
          ? []
          : sources.flatMap((source) =>
              source !== "env" && "block" in source ? [source.block] : [],
            ),
    },
  },
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network", "browser"],
  scope: "aws",
  provider: "aws",
  envNames: AWS_NAMES,
  outputs: () => ({
    AWS_REGION: { sensitive: false },
    AWS_CREDENTIAL_EXPIRATION: { sensitive: false },
  }),
  request,
  instruction,
  cosmetic: ["title"],
})
