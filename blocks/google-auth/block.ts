/**
 * GoogleAuth: signs in to Google Cloud, and gives the blocks that name it in
 * `envFrom` (or `googleAuthId`) the credential's environment. A credential
 * block: it does no I/O, and turns its props into one request for the
 * `google` provider, whose answers the engine moves the block through. The
 * common auth view draws it.
 *
 * - It must have a `title` (`requiredTitle`): today's default, "Google
 *   Cloud Authentication", is gone.
 * - Its sign-in methods are the provider's: Service Account Key, Google
 *   Sign-In and gcloud Config. `methods` lists those it offers, in its
 *   order, and none offers all three. `defaultTab` names the one it opens
 *   on, which `methods` must list; none opens the first listed, else
 *   Service Account Key. An id it has no method for, or no method
 *   listed, is a configuration error (`methodTab`, `methodList`), where
 *   today's block opened Service Account Key.
 * - The `adc` and `gcloud` sources find gcloud's own login, a gcloud
 *   Config login (`TIES`): a block whose `methods` leaves out gcloud
 *   Config may not list them, and by default looks in the environment
 *   only. Instruction mode then leaves out the configuration, and the
 *   gcloud command too when it leaves out Google Sign-In as well, as
 *   main's does.
 * - `detectCredentials` lists where to look for a login first: the
 *   environment (`"env"`), the environment under a prefix, gcloud's
 *   Application Default Credentials (`"adc"`), its active configuration
 *   (`"gcloud"`), and a block's outputs (`{ block }`, at most one). `false`
 *   turns detection off. By default it looks in the environment, then the
 *   Application Default Credentials. A `{ block }` source is a reference:
 *   an id no block has is a configuration error, and so is a block that
 *   runs nothing, such as a form or another sign-in block. Detection waits
 *   there for that block to run unless a source before it has a login. A
 *   prefix is one the plugin reads (`PREFIX`), so another is a
 *   configuration error at its line, not a refusal once the block starts.
 * - It takes `inputsId`, and the engine fills its props from the forms that
 *   names and other blocks' outputs (the block contract's Filling), each
 *   form as of its latest Submit. A change to a value a sign-in prop reads
 *   starts the block over; one only its title or description reads does
 *   not.
 * - `project` pins the project: a login that cannot reach it is refused,
 *   one that can needs no confirmation, and the Service Account Key tab's
 *   Project ID starts on it. `scopes` are the scopes Google Sign-In asks
 *   for, and every login must hold (a service account is exempt: the
 *   plugin's rule). `defaultRegion` and `defaultZone` are the region and
 *   zone a run gets, over the ones the login comes with. `defaultRegion`
 *   also fills in each tab's Default Region, picked from today's list of
 *   regions, in the field the Google plugin describes on each method.
 * - `gcloudConfiguration` fills in the gcloud Config tab's configuration,
 *   and the OAuth client props Google Sign-In's: an id with its secret, or
 *   a client file, never both and never half of the pair.
 * - Its outputs are identity: the project, the account, the region and
 *   zone, and the credential's type. The credential, and the file that
 *   holds it, reach a run only through `envFrom`.
 */
import { Option, Schema } from "effect"
import {
  BlockId,
  type CredentialRequest,
  defineCredential,
  type DetectSource,
  inlineCode,
  type MethodLook,
  type InstructionStep,
  requiredTitle,
} from "@runbooks/blocks-core/contract"
import { hintLines, pastedCode } from "@runbooks/core/credential/hints"
import {
  defaultSources,
  methodList,
  methodsIssues,
  methodTab,
  openingMethod,
  requestMethods,
} from "@runbooks/core/credential/methodTab"
import { trimLikeRust } from "@runbooks/core/credential/trimLikeRust"
import { drawsAsMarkdown } from "@runbooks/core/document/markdown"
import { shellPath, shellWord, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import { GOOGLE_REGIONS } from "./regions.ts"

/**
 * Every name the provider may set for a run (the plugin's `names`), the
 * ones it only reads in detection last: GOOGLE_CREDENTIALS and
 * GCLOUD_PROJECT are stripped from every run's base environment, as the
 * OpenTofu google provider prefers GOOGLE_CREDENTIALS to the block's file.
 */
const GOOGLE_NAMES = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "CLOUDSDK_AUTH_ACCESS_TOKEN",
  "GOOGLE_CLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GOOGLE_PROJECT",
  "CLOUDSDK_CORE_ACCOUNT",
  "GOOGLE_CLOUD_REGION",
  "CLOUDSDK_COMPUTE_REGION",
  "GOOGLE_REGION",
  "CLOUDSDK_COMPUTE_ZONE",
  "GOOGLE_ZONE",
  "CLOUDSDK_ACTIVE_CONFIG_NAME",
  "GOOGLE_AUTH_TYPE",
  "GOOGLE_CREDENTIALS",
  "GCLOUD_PROJECT",
] as const

/** The names among them that say who signed in and where: what another block may read. */
const IDENTITY_OUTPUTS = [
  "GOOGLE_CLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GOOGLE_PROJECT",
  "CLOUDSDK_CORE_ACCOUNT",
  "GOOGLE_CLOUD_REGION",
  "CLOUDSDK_COMPUTE_REGION",
  "GOOGLE_REGION",
  "CLOUDSDK_COMPUTE_ZONE",
  "GOOGLE_ZONE",
  "GOOGLE_AUTH_TYPE",
] as const satisfies ReadonlyArray<(typeof GOOGLE_NAMES)[number]>

/** The provider's sign-in methods, the block's tabs, in its order. */
const METHODS = ["service_account", "oauth", "gcloud"] as const

/** The tab the block opens on without `defaultTab` or `methods`. */
const DEFAULT_TAB: (typeof METHODS)[number] = "service_account"

/** Each method's tab, by its id. */
const LABELS = {
  service_account: "Service Account Key",
  oauth: "Google Sign-In",
  gcloud: "gcloud Config",
} satisfies Record<(typeof METHODS)[number], string>

/** Today's "How do I get a key?", the key given in either field: pasted, or as a file chosen with Browse…. */
const KEY_STEPS = `1. In the Google Cloud console, open [Service accounts](https://console.cloud.google.com/iam-admin/serviceaccounts) and select a project.
2. Click the email address of the service account you want to use.
3. On the **Keys** tab, click **Add key**, then **Create new key**.
4. Select **JSON** and click **Create**. Keep the downloaded key file safe. You cannot download it again.
5. Paste the key above, or choose the downloaded file with **Browse…** beside **Key file**.

Organizations created on or after 3 May 2024 block new keys by default.`

/**
 * Today's "How do I create an OAuth client?", in two parts so that each
 * is drawn as markdown (`drawsAsMarkdown`): Google Sign-In needs a Desktop
 * app OAuth client, which the tab takes as an ID and secret or as a file.
 */
const OAUTH_STEPS = `1. Select a project you administer in the Google Cloud [project selector](https://console.cloud.google.com/projectselector2/home/dashboard), or create one.
2. Turn on the [Cloud Resource Manager API](https://console.developers.google.com/apis/api/cloudresourcemanager.googleapis.com/overview) for it. The block lists your projects through it after you sign in.
3. Open [Branding](https://console.developers.google.com/auth/branding). Give an **App name** you will recognize, such as \`Runbooks\`, your email as **User support email** and **Contact information**, and **Internal** as **Audience**. Accept the policy and click **Create**.
4. Open [Clients](https://console.developers.google.com/auth/clients), click **Create client**, choose **Desktop app**, name it, such as \`Runbooks desktop\`, and click **Create**.
5. Download the JSON file from the dialog that opens. Keep it safe: you cannot download it again.
6. Enter the file's path in **OAuth client file**, or choose it with **Browse…**.`

/**
 * Today's "If using an External OAuth app", for a project that is not in an
 * organization: the scopes the block asks for are the ones to add in Data
 * Access, as today's listed them. A list that would take the text past what
 * is drawn as markdown (`drawsAsMarkdown`) is cut, saying how many more.
 */
const externalSteps = (scopes: ReadonlyArray<string>): string => {
  const written = (listed: ReadonlyArray<string>, more: number): string =>
    [
      "Choose **External** as the audience only if your project is not in an organization. Then, before you create the client:",
      "",
      "1. Open [Audience](https://console.developers.google.com/auth/audience). Under **Test users**, add your own email. While the app is in **Testing**, only test users can sign in.",
      "2. Open [Data Access](https://console.developers.google.com/auth/scopes), click **Add or Remove Scopes**, add these scopes and click **Save**:",
      ...listed.map((scope) => `   - ${inlineCode(scope)}`),
      ...(more > 0 ? [`   - and ${more} more, which the block's \`scopes\` lists`] : []),
      "",
      "Google warns that the app is not verified. You can continue past the warning. While the app is in **Testing**, a sign-in lasts 7 days, and then you sign in again.",
    ].join("\n")
  let shown = 0
  while (
    shown < scopes.length &&
    drawsAsMarkdown(written(scopes.slice(0, shown + 1), scopes.length - shown - 1))
  )
    shown += 1
  return written(scopes.slice(0, shown), scopes.length - shown)
}

/** Today's login steps for gcloud Config, shown there when no login was found. */
const GCLOUD_STEPS = `1. If you do not have gcloud, [install the Google Cloud CLI](https://docs.cloud.google.com/sdk/docs/install).
2. Run \`gcloud auth application-default login\` in a terminal. It opens your browser.
3. Choose the account you want to sign in as.
4. If Google asks which permissions to allow, check **Select all**, then click **Continue**.
5. Return to Runbooks and click **Continue** here.

To sign in as another account, run the command again and choose that account.`

/**
 * Each tab's Default Region, in today's words, picked from today's list of
 * regions. A region is optional, so the list has a row that empties the
 * field, as today's, whether or not the block names a `defaultRegion`: a
 * sign-in the person emptied it for gives the plugin the field empty, and
 * the run then gets the region the credentials name.
 */
const REGION_LOOK = {
  defaultRegion: {
    placeholder: "Select region...",
    help: "The Google Cloud region used by commands that don't specify one. This sets the `CLOUDSDK_COMPUTE_REGION` and `GOOGLE_CLOUD_REGION` environment variables.",
    picker: {
      choices: GOOGLE_REGIONS,
      search: "Search regions...",
      noMatch: "No region found.",
      none: "No default region",
    },
  },
}

/**
 * How each method's tab is drawn, in today's words. `scopes` are the ones
 * Google Sign-In asks for, which its External app's steps list.
 */
const looksOf = (scopes: ReadonlyArray<string>) =>
  ({
    service_account: {
      icon: "file-key",
      description: "Sign in as a service account, using its key file.",
      help: [{ question: "How do I get a key?", answer: KEY_STEPS }],
      fields: {
        key: { placeholder: "Paste the key JSON, or choose its file below" },
        keyFile: { placeholder: "/path/to/key.json", browse: { kind: "file" } },
        project: {
          placeholder: "my-project-123456",
          help: "Leave blank to use the key's own `project_id`.",
        },
        ...REGION_LOOK,
      },
    },
    oauth: {
      icon: "external-link",
      description: "Sign in as yourself in your browser.",
      submit: "Sign in with Google",
      help: [
        { question: "How do I create an OAuth client?", answer: OAUTH_STEPS },
        {
          question: "What if my project is not in an organization?",
          answer: externalSteps(scopes),
        },
      ],
      fields: { clientFile: { browse: { kind: "file" } }, ...REGION_LOOK },
    },
    gcloud: {
      icon: "terminal",
      description: "Use your existing gcloud login on this machine.",
      submit: "Continue",
      help: [{ question: "How do I sign in to gcloud?", answer: GCLOUD_STEPS }],
      fields: REGION_LOOK,
    },
  }) satisfies Record<(typeof METHODS)[number], MethodLook>

/** The detection sources that find a method's login, by source: gcloud's own login is gcloud Config's. */
const TIES = { adc: "gcloud", gcloud: "gcloud" } as const

/** The detection sources the provider names itself. */
const NAMED_SOURCES = ["adc", "gcloud"] as const

/** Where today's block looks with no `detectCredentials`. */
const DEFAULT_SOURCES = ["env", "adc"] as const

/** The scopes Google Sign-In asks for when the block requires none: the plugin's own. */
const DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "openid",
]

/** The plugin's rule for a prefix: it refuses any other. */
const PREFIX = /^[A-Z][A-Z0-9_]*_$/

const Prefix = Schema.String.check(
  Schema.isPattern(PREFIX, {
    message:
      "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as PROD_",
  }),
)

/** Where to look for a login. */
const Source = Schema.Union([
  Schema.Literals(["env", ...NAMED_SOURCES]),
  Schema.Struct({ env: Schema.Struct({ prefix: Schema.optionalKey(Prefix) }) }),
  Schema.Struct({ block: BlockId }),
])

/**
 * Text with something in it, trimmed as the plugin trims it (Rust's trim, not
 * JavaScript's), or undefined for none: a blank prop sets nothing, as today.
 */
const given = (text: string | undefined): string | undefined => {
  const trimmed = text === undefined ? undefined : trimLikeRust(text)
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

const GoogleAuthProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Sign in to Google Cloud"'),
  project: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The project the block signs in to: it refuses credentials that can't reach it, and after a Google Sign-In it selects it without asking. It also fills in the Service Account Key tab's project.",
    }),
  ),
  scopes: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "OAuth scopes the block requires: Google Sign-In asks for them, and the block refuses a user's credentials that don't grant every one. A service account key is exempt. Without it, Google Sign-In asks for `https://www.googleapis.com/auth/cloud-platform`, `https://www.googleapis.com/auth/userinfo.email` and `openid`, and the block requires none.",
    }),
  ),
  defaultRegion: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The region a run gets, such as `us-central1`, over the one the credentials name, as `GOOGLE_CLOUD_REGION`, `CLOUDSDK_COMPUTE_REGION` and `GOOGLE_REGION`.",
    }),
  ),
  defaultZone: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The zone a run gets, such as `us-central1-a`, over the one the credentials name, as `CLOUDSDK_COMPUTE_ZONE` and `GOOGLE_ZONE`.",
    }),
  ),
  gcloudConfiguration: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'Fills in the gcloud Config tab\'s configuration, which the machine must have: a sign-in with one it lacks fails, naming it and the ones the machine has. The `"gcloud"` detection source reads the active configuration, not this one.',
    }),
  ),
  defaultTab: Schema.optionalKey(methodTab(LABELS).annotate({ default: DEFAULT_TAB })),
  methods: Schema.optionalKey(methodList(LABELS)),
  oauthClientId: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The ID of the Desktop app OAuth client Google Sign-In uses. It needs `oauthClientSecret`.",
    }),
  ),
  oauthClientSecret: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The secret of the OAuth client `oauthClientId` names. It needs `oauthClientId`.",
    }),
  ),
  oauthClientFile: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The path to the Desktop app OAuth client's JSON file Google Sign-In uses, as Google Cloud Console downloads it, in place of `oauthClientId` and `oauthClientSecret`.",
    }),
  ),
  detectCredentials: Schema.optionalKey(
    Schema.Union([Schema.Literal(false), Schema.Array(Source)]).annotate({
      description:
        'Where the block looks for credentials before the user signs in, in order: `"env"`, the Google environment variables; `{ env: { prefix: "PROD_" } }`, the same under a prefix; `"adc"`, the Application Default Credentials; `"gcloud"`, the active gcloud configuration\'s; `{ block: "id" }`, the outputs of a block that runs, one at most. `false` looks nowhere. `"adc"` and `"gcloud"` need `methods` to offer gcloud Config, and a block whose `methods` leaves it out looks in `["env"]` by default.',
      default: DEFAULT_SOURCES,
    }),
  ),
}).check(
  Schema.makeFilter((p) => {
    const id = given(p.oauthClientId) !== undefined
    const secret = given(p.oauthClientSecret) !== undefined
    const blocks = Array.isArray(p.detectCredentials)
      ? p.detectCredentials.filter((source) => typeof source === "object" && "block" in source)
      : []
    return [
      ...(blocks.length > 1
        ? [
            {
              path: ["detectCredentials"],
              issue:
                "it names more than one block: a GoogleAuth block reads one block's outputs at most",
            },
          ]
        : []),
      ...(given(p.oauthClientFile) !== undefined && (id || secret)
        ? [
            {
              path: ["oauthClientFile"],
              issue: "give oauthClientId and oauthClientSecret, or oauthClientFile, not both",
            },
          ]
        : id && !secret
          ? [
              {
                path: ["oauthClientId"],
                issue:
                  "oauthClientId needs oauthClientSecret: Google issues a secret with every Desktop app client, and a login made without it can't be refreshed",
              },
            ]
          : secret && !id
            ? [{ path: ["oauthClientSecret"], issue: "oauthClientSecret needs oauthClientId" }]
            : []),
      ...methodsIssues(p, LABELS, TIES),
    ]
  }),
)
export type GoogleAuthProps = typeof GoogleAuthProps.Type

const sourceOf = (source: typeof Source.Type): DetectSource => {
  if (source === "env") return { kind: "env", prefix: Option.none() }
  if (source === "adc" || source === "gcloud") return { kind: "named", name: source }
  if ("block" in source) return { kind: "outputs", from: source.block }
  return { kind: "env", prefix: Option.fromUndefinedOr(source.env.prefix) }
}

/** `fields` with each one that holds nothing left out. */
const filledIn = (fields: { readonly [name: string]: string | undefined }) =>
  Object.fromEntries(
    Object.entries(fields).flatMap(([name, value]) => {
      const text = given(value)
      return text === undefined ? [] : [[name, text] as const]
    }),
  )

export const request = (p: GoogleAuthProps): CredentialRequest => {
  const project = given(p.project)
  const scopes = (p.scopes ?? []).flatMap((scope) => given(scope) ?? [])
  return {
    detect:
      p.detectCredentials === false
        ? []
        : (p.detectCredentials ?? defaultSources(DEFAULT_SOURCES, p.methods, TIES)).map(sourceOf),
    pins: project === undefined ? {} : { project },
    requirements: scopes.length === 0 ? [] : [{ kind: "scopes", scopes }],
    settings: filledIn({ defaultRegion: p.defaultRegion, defaultZone: p.defaultZone }),
    methods: requestMethods(p.methods),
    defaultMethod: Option.some(openingMethod(METHODS, DEFAULT_TAB, p)),
    methodDefaults: {
      service_account: filledIn({ project, defaultRegion: p.defaultRegion }),
      oauth: filledIn({
        clientId: p.oauthClientId,
        clientSecret: p.oauthClientSecret,
        clientFile: p.oauthClientFile,
        defaultRegion: p.defaultRegion,
      }),
      gcloud: filledIn({ configuration: p.gcloudConfiguration, defaultRegion: p.defaultRegion }),
    },
    methodLooks: looksOf(scopes.length === 0 ? DEFAULT_SCOPES : scopes),
  }
}

/**
 * Instruction mode's "Log into Google Cloud", with what the block names to
 * sign in by hand, and gcloud's command for it, which runs as copied: it
 * asks Google for the scopes the block requires (gcloud's defaults with
 * none), through the Desktop OAuth client `oauthClientFile` names, or
 * gcloud's own, which Google refuses some scopes. Each word is quoted by
 * the one owner (`shellWord`, `shellPath`); one that can't be pasted
 * (`unsafeShellWord`: a control or invisible character, or too long)
 * leaves its flag out, and a step says why.
 * A block that offers neither gcloud Config nor Google Sign-In shows no
 * command, and one that leaves out gcloud Config no configuration.
 */
export const instruction = (p: GoogleAuthProps): ReadonlyArray<InstructionStep> => {
  const offers = (method: (typeof METHODS)[number]) =>
    p.methods === undefined || p.methods.includes(method)
  const project = given(p.project)
  const required = (p.scopes ?? []).flatMap((scope) => given(scope) ?? [])
  const clientFile = given(p.oauthClientFile)
  const scopes = required.length === 0 ? undefined : required.join(",")
  const scopesWhy = scopes === undefined ? undefined : unsafeShellWord(scopes)
  const fileWhy = clientFile === undefined ? undefined : unsafeShellWord(clientFile)
  const hints = hintLines([
    ["Project", project],
    ["Region", given(p.defaultRegion)],
    ["gcloud configuration", offers("gcloud") ? given(p.gcloudConfiguration) : undefined],
    // Joined as the command joins them, so the hint and the command leave the same list out.
    ["Scopes", (required.length === 0 ? DEFAULT_SCOPES : required).join(",")],
  ])
  const shownProject = pastedCode(project)
  // A separate word, not `--client-id-file=`: bash expands a `~` only at a word's start.
  const askScopes = scopes !== undefined && scopesWhy === undefined
  const useFile = clientFile !== undefined && fileWhy === undefined
  const login = [
    "gcloud auth application-default login",
    ...(askScopes ? [`--scopes=${shellWord(scopes)}`] : []),
    ...(useFile ? ["--client-id-file", shellPath(clientFile)] : []),
  ].join(" ")
  const command = offers("gcloud") || offers("oauth")
  const leftOut = [
    ...(scopesWhy === undefined
      ? []
      : [
          `The command leaves out \`--scopes\`, as the scopes the block requires can't be pasted: ${scopesWhy}.`,
        ]),
    ...(fileWhy === undefined
      ? []
      : [
          `The command leaves out \`--client-id-file\`, as oauthClientFile's path can't be pasted: ${fileWhy}.`,
        ]),
  ]
  const asks: ReadonlyArray<InstructionStep> = !command
    ? []
    : [
        ...(leftOut.length === 0 ? [] : [{ kind: "text" as const, markdown: leftOut.join(" ") }]),
        ...(!askScopes
          ? []
          : [
              {
                kind: "text" as const,
                markdown: useFile
                  ? "This command asks Google for the scopes the block requires, through the block's OAuth client."
                  : "This command asks Google for the scopes the block requires. If Google shows \"This app is blocked\", it refuses them to gcloud's own OAuth client: add `--client-id-file` and the path of your Desktop OAuth client's JSON file.",
              },
            ]),
      ]
  return [
    {
      kind: "text",
      markdown:
        shownProject === undefined
          ? "Log into Google Cloud."
          : `Log into Google Cloud in the ${shownProject} project.`,
    },
    { kind: "text", markdown: hints.join("\n") },
    ...asks,
    ...(command ? [{ kind: "code" as const, language: "bash", code: login }] : []),
  ]
}

export const googleAuth = defineCredential({
  name: "GoogleAuth",
  since: "0.20.0",
  class: "credential",
  props: GoogleAuthProps,
  children: { kind: "none" },
  references: {
    // A source reads the block's outputs once it has run, as `{{ .outputs }}` does.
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
  scope: "google",
  provider: "google",
  envNames: GOOGLE_NAMES,
  outputs: () =>
    Object.fromEntries(IDENTITY_OUTPUTS.map((name) => [name, { sensitive: false }] as const)),
  request,
  instruction,
  cosmetic: ["title"],
})
