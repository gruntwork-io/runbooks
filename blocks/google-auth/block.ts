import { Option, Schema } from "effect"
import {
  type CredentialRequest,
  defineCredential,
  inlineCode,
  type MethodLook,
  type InstructionStep,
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
import {
  defaultSources,
  methodList,
  methodsIssues,
  methodTab,
  openingMethod,
  requestMethods,
} from "@runbooks/core/credential/methodTab"
import { drawsAsMarkdown } from "@runbooks/core/document/markdown"
import {
  isSafeShellWord,
  shellPath,
  shellWord,
  unsafeShellWord,
} from "@runbooks/core/domain/exec/blockEnv"
import { GOOGLE_REGIONS } from "./regions.ts"

const GOOGLE_NAMES = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "CLOUDSDK_AUTH_ACCESS_TOKEN",
  "CLOUDSDK_AUTH_ACCESS_TOKEN_FILE",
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
  "GOOGLE_BACKEND_CREDENTIALS",
  "GOOGLE_CLOUD_KEYFILE_JSON",
  "GCLOUD_KEYFILE_JSON",
  "GOOGLE_IMPERSONATE_SERVICE_ACCOUNT",
  "GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT",
  "CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT",
  "GCLOUD_PROJECT",
] as const

const ENV_GROUPS = [
  ["GOOGLE_CLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "GOOGLE_PROJECT"],
  ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"],
  ["CLOUDSDK_COMPUTE_ZONE", "GOOGLE_ZONE"],
] as const satisfies ReadonlyArray<ReadonlyArray<(typeof GOOGLE_NAMES)[number]>>

const NEEDS_ONE_OF = [
  ["GOOGLE_APPLICATION_CREDENTIALS"],
  ["GOOGLE_CREDENTIALS"],
  ["GOOGLE_OAUTH_ACCESS_TOKEN"],
  ["CLOUDSDK_AUTH_ACCESS_TOKEN"],
] as const satisfies ReadonlyArray<ReadonlyArray<(typeof GOOGLE_NAMES)[number]>>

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

const OUTPUT_ONLY = ["GOOGLE_CLOUD_PROJECT_NAME"] as const

const METHODS = ["service_account", "oauth", "gcloud"] as const

const DEFAULT_TAB: (typeof METHODS)[number] = "service_account"

const LABELS = {
  service_account: "Service Account Key",
  oauth: "Google Sign-In",
  gcloud: "gcloud Config",
} satisfies Record<(typeof METHODS)[number], string>

const KEY_STEPS = `1. In the Google Cloud console, open [Service accounts](https://console.cloud.google.com/iam-admin/serviceaccounts) and select a project.
2. Click the email address of the service account you want to use.
3. On the **Keys** tab, click **Add key**, then **Create new key**.
4. Select **JSON** and click **Create**. Keep the downloaded key file safe. You cannot download it again.
5. Paste the key above, or choose the downloaded file with **Browse…** beside **Key file**.

Organizations created on or after 3 May 2024 block new keys by default.`

const OAUTH_STEPS = `1. Select a project you administer in the Google Cloud [project selector](https://console.cloud.google.com/projectselector2/home/dashboard), or create one.
2. Enable the [Cloud Resource Manager API](https://console.developers.google.com/apis/api/cloudresourcemanager.googleapis.com/overview) for it. The block lists your projects through it after you sign in.
3. Open [Branding](https://console.developers.google.com/auth/branding). Give an **App name** you will recognize, such as \`Runbooks\`, your email as **User support email** and **Contact information**, and **Internal** as **Audience**. Accept the policy and click **Create**.
4. Open [Clients](https://console.developers.google.com/auth/clients), click **Create client**, choose **Desktop app**, name it, such as \`Runbooks desktop\`, and click **Create**.
5. Download the JSON file from the dialog that opens. Keep it safe: you cannot download it again.
6. Enter the file's path in **OAuth client file**, or choose it with **Browse…**.`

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

const GCLOUD_STEPS = `1. If you do not have gcloud, [install the Google Cloud CLI](https://docs.cloud.google.com/sdk/docs/install).
2. Run \`gcloud auth application-default login\` in a terminal. It opens your browser.
3. Choose the account you want to sign in as.
4. If Google asks which permissions to allow, check **Select all**, then click **Continue**.
5. Return to Runbooks and click **Continue** here.

To sign in as another account, run the command again and choose that account.`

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

const TIES = { adc: "gcloud", gcloud: "gcloud" } as const

const NAMED_SOURCES = ["adc", "gcloud"] as const

const DEFAULT_SOURCES = ["env", "adc"] as const

export const DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "openid",
]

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
    detectSources(NAMED_SOURCES).annotate({
      description:
        'Where the block looks for credentials before the user signs in, in order: `"env"`, the Google environment variables; `{ env: { prefix: "PROD_" } }`, the same under a prefix; `"adc"`, the Application Default Credentials; `"gcloud"`, the active gcloud configuration\'s; `{ block: "id" }`, the outputs of a block that runs, one at most. `false` looks nowhere for a login to sign in with, though the block still asks Google whose Application Default Credentials these are, when they are a user\'s login and a gcloud configuration names an account. `"adc"` and `"gcloud"` need `methods` to offer gcloud Config, and a block whose `methods` leaves it out looks in `["env"]` by default.',
      default: DEFAULT_SOURCES,
    }),
  ),
}).check(
  Schema.makeFilter((p) => {
    const id = given(p.oauthClientId) !== undefined
    const secret = given(p.oauthClientSecret) !== undefined
    return [
      ...sourceIssues(p),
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

export const request = (p: GoogleAuthProps): CredentialRequest => {
  const project = given(p.project)
  const scopes = (p.scopes ?? []).flatMap((scope) => given(scope) ?? [])
  return {
    detect: detectFrom(p.detectCredentials ?? defaultSources(DEFAULT_SOURCES, p.methods, TIES)),
    pins: givenOf({ project }),
    requirements: scopes.length === 0 ? [] : [{ kind: "scopes", scopes }],
    settings: givenOf({ defaultRegion: p.defaultRegion, defaultZone: p.defaultZone }),
    methods: requestMethods(p.methods),
    defaultMethod: Option.some(openingMethod(METHODS, DEFAULT_TAB, p)),
    methodDefaults: {
      service_account: givenOf({ project, defaultRegion: p.defaultRegion }),
      oauth: givenOf({
        clientId: p.oauthClientId,
        clientSecret: p.oauthClientSecret,
        clientFile: p.oauthClientFile,
        defaultRegion: p.defaultRegion,
      }),
      gcloud: givenOf({ configuration: p.gcloudConfiguration, defaultRegion: p.defaultRegion }),
    },
    methodLooks: looksOf(scopes.length === 0 ? DEFAULT_SCOPES : scopes),
    levelHints: {
      project:
        "The project is the default project of the runbook's commands: GOOGLE_CLOUD_PROJECT, CLOUDSDK_CORE_PROJECT and GOOGLE_PROJECT are set to it. With None they aren't set. gcloud then uses the project of your own active configuration, if it has one, and a tool that reads only these variables has no project.",
    },
  }
}

/** Each word of the gcloud command is quoted by shellWord or shellPath, never by hand. */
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
    ["Scopes", (required.length === 0 ? DEFAULT_SCOPES : required).join(",")],
  ])
  const shownProject = pastedCode(project)
  // A separate word, not `--client-id-file=`: bash leaves a `~` after `--flag=` unexpanded.
  const askScopes = scopes !== undefined && isSafeShellWord(scopes)
  const useFile = clientFile !== undefined && isSafeShellWord(clientFile)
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
  references: { detectCredentials: sourceBlocks(() => NEEDS_ONE_OF) },
  runbookFiles: () => [],
  provides: ["env"],
  effects: ["network", "browser"],
  scope: "google",
  provider: "google",
  taskProp: { name: "googleAuthId" },
  envNames: GOOGLE_NAMES,
  envGroups: ENV_GROUPS,
  outputs: () =>
    Object.fromEntries(
      [...IDENTITY_OUTPUTS, ...OUTPUT_ONLY].map((name) => [name, { sensitive: false }] as const),
    ),
  suggests: () => ({
    principal: "CLOUDSDK_CORE_ACCOUNT",
    lists: {
      project: {
        from: "targets",
        current: { id: "GOOGLE_CLOUD_PROJECT", name: "GOOGLE_CLOUD_PROJECT_NAME" },
      },
      region: { from: "choices", under: "project", current: { id: "GOOGLE_CLOUD_REGION" } },
      zone: { from: "choices", under: "region", current: { id: "CLOUDSDK_COMPUTE_ZONE" } },
    },
  }),
  request,
  alwaysFindsSignIns: true,
  instruction,
  cosmetic: ["title"],
})
