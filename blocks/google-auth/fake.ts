/**
 * The fake `google` provider's script: Google's methods, fields, level and
 * named sources, as the Google plugin describes them, answered from memory,
 * for `runbooks test` and the app's dev mode (`blocks/fakes.ts`). A login
 * is found by its token in GOOGLE_CREDENTIALS, where the plugin reads an
 * inline key, and a run gets that, the project, and a credentials file
 * under GOOGLE_APPLICATION_CREDENTIALS, readable by its owner only. Its
 * logins:
 *
 * - Service Account Key `fake-google-key-0001`: a service account of the
 *   project fake-project-prod, which it comes with, as a key comes with its
 *   `project_id`. It holds every scope here, as the plugin exempts a
 *   service account from `scopes`.
 * - Google Sign-In, which opens a page and waits: a user who signs in with
 *   every scope here, and chooses a project after.
 * - gcloud Config, and the `gcloud` source: a user whose configuration
 *   names fake-project-dev, with every scope here. The machine has two
 *   gcloud configurations, `default` and `fake-dev`, which the
 *   configuration field lists as the plugin does: the one an absent field
 *   uses, labelled "(active)", then "No configuration", then the rest.
 *   `fake-dev` is active unless CLOUDSDK_ACTIVE_CONFIG_NAME in the
 *   environment the provider starts with names another. One it lacks, or
 *   gcloud would not accept, is not listed, and an absent field then fails
 *   as the plugin's does. A sign-in is the same user whichever configuration,
 *   or none, it names.
 * - The `adc` source: a user with gcloud's default scopes only, and no
 *   project, so a block that requires the admin scope goes past it.
 *
 * Service Account Key takes one of its key and its key file, as the
 * plugin's sign-in does, which refuses both and neither, and says so in its
 * describe, so the form asks for one. Every method takes an optional
 * Default Region, which a run gets as the plugin gives it: under all three
 * of its names. A sign-in that gives it empty gets none, which the plugin
 * reads as "no region from the runbook".
 *
 * Unlike the plugin, it reads no key file or client file, and tells no
 * credential type: its env gives no GOOGLE_AUTH_TYPE.
 *
 * It also answers differently from the plugin in these ways, among others:
 *
 * - A select of a project other than the pinned one is refused in other
 *   words. The plugin says "The block pins project X, so Y can't be
 *   selected."; the fake says "The block pins project X, not Y."
 * - A select with a null or empty project is invalidParams in both, whether
 *   or not the project is pinned. The plugin says "select needs
 *   targets.project" for both; the fake says "Choose a Project." for a null
 *   one and " is not a Project the login can choose." for an empty one.
 */
import type { FakeMachine, FakeScript } from "@runbooks/core/credential/fake"

/** gcloud's default scopes, which Google Sign-In asks for when a block requires none. */
const DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "openid",
]

/** A scope Google's own gcloud client is refused, which the ADC login lacks. */
export const ADMIN_SCOPE = "https://www.googleapis.com/auth/admin.directory.user.readonly"

const EVERY_SCOPE = [...DEFAULT_SCOPES, ADMIN_SCOPE]

const field = (name: string, label: string, secret = false) => ({
  name,
  label,
  required: false,
  secret,
})

/** The names the plugin gives a run's region under, from a sign-in's Default Region. */
const REGION_NAMES = ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"]

/** The gcloud configurations on the fake's machine, sorted. */
const CONFIGURATIONS = ["default", "fake-dev"]

/** The one its `active_config` names, unless CLOUDSDK_ACTIVE_CONFIG_NAME does. */
const ACTIVE_CONFIGURATION = "fake-dev"

/** The rule the plugin states for a configuration's name. */
const NAME_RULE =
  "a gcloud configuration name: up to 248 lower case letters, digits and hyphens, starting with a letter"

const isConfigurationName = (name: string) => name.length <= 248 && /^[a-z][a-z0-9-]*$/.test(name)

const NO_CONFIGURATION = { value: "", label: "No configuration" }

/**
 * The configuration an absent field uses: the variable's, trimmed, which
 * names nothing when blank, else the active one the machine's file names.
 */
const activeConfigurationOf = (environment: { readonly [name: string]: string }) => {
  const named = environment["CLOUDSDK_ACTIVE_CONFIG_NAME"]?.trim() ?? ""
  return named === "" ? ACTIVE_CONFIGURATION : named
}

/**
 * gcloud's configurations, as the Google plugin reads them: the field lists
 * the one an absent field uses, if it exists, then none, then the rest. A
 * name not on the machine is refused with the machine's configurations, as
 * the field's, or as the active one's when the field is absent.
 */
const gcloudMachine = (environment: { readonly [name: string]: string }): FakeMachine => {
  const active = activeConfigurationOf(environment)
  const exists = (name: string) => CONFIGURATIONS.includes(name)
  const refuses: NonNullable<FakeMachine["refuses"]> = (method, fields) => {
    if (method !== "gcloud") return undefined
    const given = fields["configuration"]
    if (given === "") return undefined
    if (given !== undefined) {
      if (!isConfigurationName(given))
        return {
          kind: "invalidParams",
          message: `The configuration field must be ${NAME_RULE}.`,
        }
      return exists(given)
        ? undefined
        : {
            kind: "invalidParams",
            message: `gcloud has no configuration ${given}; its configurations are ${CONFIGURATIONS.join(", ")}`,
          }
    }
    if (!isConfigurationName(active))
      return {
        kind: "invalidParams",
        message: `gcloud's active configuration, from CLOUDSDK_ACTIVE_CONFIG_NAME or active_config, must be ${NAME_RULE}.`,
      }
    return exists(active)
      ? undefined
      : {
          kind: "notSignedIn",
          message: `gcloud's active configuration ${active} doesn't exist; its configurations are ${CONFIGURATIONS.join(", ")}`,
        }
  }
  return {
    choices: {
      gcloud: {
        configuration: [
          ...(exists(active) ? [{ value: active, label: `${active} (active)` }] : []),
          NO_CONFIGURATION,
          ...CONFIGURATIONS.filter((name) => name !== active).map((name) => ({
            value: name,
            label: name,
          })),
        ],
      },
    },
    refuses,
  }
}

export const GOOGLE_FAKE: FakeScript = {
  prefix: "GOOGLE",
  names: {
    token: "GOOGLE_CREDENTIALS",
    project: "GOOGLE_CLOUD_PROJECT",
    credentialsFile: "GOOGLE_APPLICATION_CREDENTIALS",
  },
  fieldNames: { defaultRegion: REGION_NAMES },
  machine: gcloudMachine,
  methods: [
    {
      name: "service_account",
      label: "Service Account Key",
      tokenField: "key",
      fields: [
        field("key", "Service account key (JSON)", true),
        field("keyFile", "Key file"),
        field("project", "Project ID"),
        field("defaultRegion", "Default Region"),
      ],
      oneOf: [["key", "keyFile"]],
    },
    {
      name: "oauth",
      label: "Google Sign-In",
      fields: [
        field("clientId", "OAuth client ID"),
        field("clientSecret", "OAuth client secret", true),
        field("clientFile", "OAuth client file"),
        field("defaultRegion", "Default Region"),
      ],
      prompts: ["openUrl", "waiting"],
      signsInAs: "fake-google-user-0001",
    },
    {
      name: "gcloud",
      label: "gcloud Config",
      fields: [
        field("configuration", "gcloud configuration"),
        field("defaultRegion", "Default Region"),
      ],
      signsInAs: "fake-google-gcloud-0001",
    },
  ],
  levels: [{ name: "project", label: "Project", chosen: "afterSignIn" }],
  targets: {
    project: [
      { id: "fake-project-dev", name: "Fake Development" },
      { id: "fake-project-prod", name: "Fake Production" },
    ],
  },
  named: { adc: "fake-google-adc-0001", gcloud: "fake-google-gcloud-0001" },
  requirements: ["scopes"],
  logins: [
    {
      token: "fake-google-key-0001",
      principal: "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
      kind: "serviceAccount",
      scopes: EVERY_SCOPE,
      targets: { project: "fake-project-prod" },
    },
    {
      token: "fake-google-user-0001",
      principal: "fake-user@example.com",
      kind: "user",
      scopes: EVERY_SCOPE,
    },
    {
      token: "fake-google-gcloud-0001",
      principal: "fake-gcloud@example.com",
      kind: "user",
      scopes: EVERY_SCOPE,
      targets: { project: "fake-project-dev" },
    },
    {
      token: "fake-google-adc-0001",
      principal: "fake-adc@example.com",
      kind: "user",
      scopes: DEFAULT_SCOPES,
    },
  ],
  file: true,
}
