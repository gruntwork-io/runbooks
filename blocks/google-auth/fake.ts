/**
 * The fake `google` provider's script: Google's methods, fields, level and
 * named sources, as the Google plugin describes them, answered from memory,
 * for `runbooks test` and the app's dev mode (`blocks/fakes.ts`). A login
 * is found by its token in GOOGLE_CREDENTIALS, where the plugin reads an
 * inline key, and never given a run: as the plugin does, it gives a run the
 * credentials file under GOOGLE_APPLICATION_CREDENTIALS and
 * CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE, readable by its owner only, the
 * project under its three names, the account as CLOUDSDK_CORE_ACCOUNT, the
 * block's zone under its two, its region under its three (below), the gcloud
 * configuration it used as CLOUDSDK_ACTIVE_CONFIG_NAME, and the credential's
 * type as the output GOOGLE_AUTH_TYPE. A bearer token it finds in
 * GOOGLE_OAUTH_ACCESS_TOKEN or CLOUDSDK_AUTH_ACCESS_TOKEN is given a run
 * under both, and it gets no credentials file. Its logins:
 *
 * - Service Account Key `fake-google-key-0001`: a service account of the
 *   project fake-project-prod, which it comes with, as a key comes with its
 *   `project_id`. It holds every scope here, as the plugin exempts a
 *   service account from `scopes`.
 * - Google Sign-In, which opens a page and waits: a user who signs in with
 *   every scope here, and chooses a project after.
 * - gcloud Config, and the `gcloud` source: a user who comes with the
 *   project fake-project-dev, unless the configuration names another
 *   (`GcloudMachine`), with every scope here.
 *   Its machine has the configurations default, dev and production. The
 *   configuration field lists them as the plugin does: the one an absent
 *   field uses, labelled "(active)", then "No configuration", then the rest.
 *   A name the field gives that the machine lacks, or gcloud would not
 *   accept, is refused with the machine's configurations, as the plugin
 *   refuses it. When
 *   CLOUDSDK_ACTIVE_CONFIG_NAME in the environment names another and the
 *   sign-in names none, or "" for No configuration, it signs in as the ADC
 *   login alone and the identity warns in the plugin's words, naming the
 *   configuration as Rust's `escape_debug` writes it (`staleConfigurationWarning`).
 *   A name of only whitespace is none. A choice of a project keeps the
 *   warning. It reads no active_config file.
 * - The `adc` source: a user with gcloud's default scopes only, and no
 *   project, so a block that requires the admin scope goes past it.
 * - The token `fake-google-access-0001` in GOOGLE_OAUTH_ACCESS_TOKEN or
 *   CLOUDSDK_AUTH_ACCESS_TOKEN: a user with gcloud's default scopes, and no
 *   project, whose credential is a bearer token.
 * - The token `fake-google-locked-0001` in GOOGLE_CREDENTIALS: a user whose
 *   project is locked-9999, which no list holds and whose read Google
 *   refuses (a 403). The plugin still uses it, and says so in the
 *   identity's warnings: `<account> can't read project "<id>": commands
 *   that use it may be refused.` Choosing another project drops it. A
 *   block that pins locked-9999 is refused, as pinMismatch. The token
 *   `fake-google-flaky-0001` has flaky-9999, whose read gets a 503: used,
 *   pinned or not, with no warning.
 *
 * Service Account Key takes one of its key and its key file, as the
 * plugin's sign-in does, which refuses both and neither, and says so in its
 * describe, so the form asks for one. Every method takes an optional
 * Default Region, which a run gets as the plugin gives it: under all three
 * of its names. A login that is found, or a sign-in that gives it none, gets
 * the block's `defaultRegion`; a sign-in that gives it empty gets none, which
 * the plugin reads as "no region from the runbook". A Default Region that is
 * no name, and a block setting other than `defaultRegion` and `defaultZone`,
 * or one of those that is no name, are refused in the plugin's words. As the
 * plugin does, it trims each sign-in field and each setting as Rust's
 * `str::trim` does: one of only white space is empty, the others are used
 * without the white space at their ends.
 *
 * It splits each scope a block requires on white space, as the plugin does, so
 * one entry can name several.
 *
 * A source that holds a project, region or zone beside a login gives them to
 * it, and so does a gcloud configuration that names them (`GcloudMachine`): the
 * project behind a pin, the region and zone behind the block's own. A sign-in
 * or source whose configuration is set up for another account than the
 * credentials' is refused, as notSignedIn, naming both. The refusals of a
 * detect's sources are joined, each led by the variable it was read from.
 *
 * Google Sign-In needs an OAuth client: the plugin refuses a sign-in with
 * none, half of one, or a file and an id, and marks the method notConfigured
 * at configure while its environment holds none (GOOGLE_OAUTH_CLIENT_CREDENTIALS,
 * or GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET), whatever the
 * block's own client props say: configure sees only the environment. The
 * engine keeps the method, with the plugin's words as a note, and its
 * sign-in carries the client the block gives or the person types. With
 * none, the plugin refuses it in the same words.
 *
 * Unlike the plugin, it reads no OAuth client file, and takes the text of a
 * service account's key or key file as its token, not a JSON document.
 *
 * It differs from the plugin in these ways too, in the plugin's favour,
 * besides what the shared fake lists (`packages/core/src/credential/fake.ts`):
 * - A login that comes with a project reads only that one. A pin on another
 *   is refused as a project the account can't read, which the plugin does for
 *   a project the identity can't read; for one it can read, the plugin uses
 *   the pin.
 * - A gcloud sign-in with No configuration, and a sign-in or source whose
 *   configuration names no project, get fake-project-dev; the plugin gets
 *   none, or the quota project the Application Default Credentials' file names.
 * - The `project` field of a Service Account Key sign-in is ignored; the
 *   plugin uses it as the project.
 * - The `gcloud` source with an active configuration name gcloud would not
 *   accept finds no login; the plugin refuses it as invalidParams.
 * - An env source whose CLOUDSDK_ACTIVE_CONFIG_NAME, under its prefix, is a
 *   name gcloud would not accept finds the credentials beside it; the plugin
 *   refuses it as invalidParams, "PREFIX_CLOUDSDK_ACTIVE_CONFIG_NAME must be
 *   a gcloud configuration name".
 * - GOOGLE_APPLICATION_CREDENTIALS is not read: a file it names is not used
 *   and a missing one is not refused; the plugin's env source reads the file
 *   and refuses a missing one as notSignedIn.
 * - The credentials file a run gets goes to the environment only; the plugin
 *   sends it to the outputs too.
 * - The configuration field and the list of configurations a refusal gives
 *   keep a name gcloud would not accept; the plugin drops it.
 * - A select of a project other than the pinned one is refused in other
 *   words. The plugin says "The block pins project X, so Y can't be
 *   selected."; the fake says "The block pins project X, not Y."
 * - A select with a null or empty project is invalidParams in both, whether
 *   or not the project is pinned. The plugin says "select needs
 *   targets.project" for both; the fake says "Choose a Project." for a null
 *   one and " is not a Project the login can choose." for an empty one.
 */
import {
  type DetectFailure,
  type FakeMachine,
  type FakeScript,
  shownName,
} from "@runbooks/core/credential/fake"
import type { PluginRefusal } from "@runbooks/core/plugin/memory"
import { debugQuoted, escapeDebug } from "@runbooks/core/credential/rustDebug"
import { trimLikeRust } from "@runbooks/core/credential/trimLikeRust"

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

/** The rule for a region or zone name, as the plugin states it: Compute Engine's. */
const NAME_RULE =
  "up to 63 lower case letters, digits and hyphens, starting with a letter and ending with a letter or digit"

/** Whether `value` is a name by that rule. */
const isName = (value: string): boolean =>
  value.length <= 63 && /^[a-z][a-z0-9-]*$/.test(value) && !value.endsWith("-")

/**
 * The plugin's check of the settings `configure` gets: `defaultRegion` and
 * `defaultZone`, each empty (none) or a name once trimmed. Every problem is
 * in its one refusal, joined by `; `, and it shows no value.
 */
const settingChecks = (settings: { readonly [setting: string]: string }): string | undefined => {
  const unknown = Object.keys(settings)
    .filter((name) => name !== "defaultRegion" && name !== "defaultZone")
    .map(shownName)
    .sort()
  const bad = (name: string, what: string) => {
    const value = trimLikeRust(settings[name] ?? "")
    return value === "" || isName(value)
      ? []
      : [`settings.${name} must be a Google Cloud ${what}: ${NAME_RULE}`]
  }
  const problems = [
    ...(unknown.length === 0
      ? []
      : [
          `settings has no ${unknown.join(", ")}; this plugin's settings are defaultRegion and defaultZone`,
        ]),
    ...bad("defaultRegion", "region, such as us-central1"),
    ...bad("defaultZone", "zone, such as us-central1-a"),
  ]
  return problems.length === 0 ? undefined : problems.join("; ")
}

/**
 * The plugin's check of a call's pins and requirements: every pin on a level
 * but `project`, in level order (it reads a map, so has none), then every
 * `roles` requirement, in one refusal joined by `; `.
 */
const constraintsCheck = (
  _call: "detect" | "signIn",
  pins: { readonly [level: string]: string },
  requirements: ReadonlyArray<{ readonly kind: string }>,
): string | undefined => {
  const problems = [
    ...Object.keys(pins)
      .filter((level) => level !== "project")
      .sort()
      .map(
        (level) => `pins has level ${debugQuoted(level)}; this plugin's only level is "project"`,
      ),
    ...requirements
      .filter(({ kind }) => kind === "roles")
      .map(() => `requirements has kind "roles"; this plugin checks only "scopes"`),
  ]
  return problems.length === 0 ? undefined : problems.join("; ")
}

/**
 * The plugin's check of the sources, all at once in the order given: an
 * `env` prefix that is not upper-case letters, digits and underscores ending
 * in one (empty is none), and a named source but adc and gcloud, each shown
 * whole and joined by `; `.
 */
const sourcesCheck = (
  sources: ReadonlyArray<{
    readonly kind: string
    readonly prefix?: string
    readonly name?: string
  }>,
): string | undefined => {
  const problems = sources.flatMap((source) => {
    if (source.kind === "named")
      return source.name === "adc" || source.name === "gcloud"
        ? []
        : [
            `this plugin has no detection source named ${debugQuoted(source.name ?? "")}; its named sources are adc and gcloud`,
          ]
    const prefix = source.kind === "env" ? (source.prefix ?? "") : ""
    return prefix === "" || /^[A-Z][A-Z0-9_]*_$/.test(prefix)
      ? []
      : [`env prefix ${debugQuoted(prefix)} must match ^[A-Z][A-Z0-9_]*_$`]
  })
  return problems.length === 0 ? undefined : problems.join("; ")
}

/** The plugin's check of a sign-in's Default Region: empty, or a name, once trimmed. */
const regionCheck = (value: string): string | undefined => {
  const trimmed = trimLikeRust(value)
  return trimmed === "" || isName(trimmed)
    ? undefined
    : `The defaultRegion field must be empty or a Google Cloud region, such as us-central1: ${NAME_RULE}`
}

const NO_CLIENT =
  "Google sign-in is not set up: it needs a Desktop app OAuth client. The block can give one, or set GOOGLE_OAUTH_CLIENT_CREDENTIALS to the client's JSON file, or GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET."

const MISSING_SECRET =
  "Google issues a client secret with every Desktop app client, and a credential signed in without it can't be refreshed."

/**
 * The plugin's resolution of the OAuth client, as the words of its refusal:
 * the fields' id and secret, or client file; else the file
 * GOOGLE_OAUTH_CLIENT_CREDENTIALS names; else GOOGLE_OAUTH_CLIENT_ID and
 * GOOGLE_OAUTH_CLIENT_SECRET. It reads no file, so a file counts as a client.
 */
const clientRefusal = (
  fields: { readonly [name: string]: string },
  environment: { readonly [name: string]: string },
): string | undefined => {
  const given = (name: string) => (fields[name] ?? "") !== ""
  const set = (name: string) => trimLikeRust(environment[name] ?? "") !== ""
  if (given("clientFile") && (given("clientId") || given("clientSecret")))
    return "Give clientId and clientSecret, or clientFile, not both."
  if (given("clientId") && given("clientSecret")) return undefined
  if (given("clientId")) return `clientId was given without clientSecret. ${MISSING_SECRET}`
  if (given("clientSecret")) return "clientSecret was given without clientId."
  if (given("clientFile") || set("GOOGLE_OAUTH_CLIENT_CREDENTIALS")) return undefined
  if (set("GOOGLE_OAUTH_CLIENT_ID") && set("GOOGLE_OAUTH_CLIENT_SECRET")) return undefined
  if (set("GOOGLE_OAUTH_CLIENT_ID"))
    return `GOOGLE_OAUTH_CLIENT_ID is set without GOOGLE_OAUTH_CLIENT_SECRET. ${MISSING_SECRET}`
  return NO_CLIENT
}

/** Who the Application Default Credentials are on the fake's machine, as `configure` finds out from tokeninfo. */
export type GcloudAdc =
  | { readonly kind: "user"; readonly account: string }
  | { readonly kind: "tokeninfoFails" }
  | { readonly kind: "serviceAccount" }

/** The fake's machine: its gcloud configurations, and who its Application Default Credentials are. */
export interface GcloudMachine {
  /**
   * In any order, each with the account it is set up for, when it has one, and
   * the project, region and zone it names (`core/project`, `compute/region`,
   * `compute/zone`). Any other name is one that is gone.
   */
  readonly configurations: ReadonlyArray<{
    readonly name: string
    readonly account?: string
    readonly project?: string
    readonly region?: string
    readonly zone?: string
  }>
  readonly adc: GcloudAdc
}

/** The machine `GOOGLE_FAKE` has: the account of the gcloud tab's login holds two configurations, and another account one. */
const DEFAULT_MACHINE: GcloudMachine = {
  configurations: [
    { name: "default", account: "fake-gcloud@example.com" },
    { name: "dev", account: "fake-gcloud@example.com" },
    { name: "production", account: "ops@example.com" },
  ],
  adc: { kind: "user", account: "fake-gcloud@example.com" },
}

/** The most characters of a configuration's name, escaped, the plugin's warning holds before its ellipsis. */
const MAX_WARNED_NAME = 256

/**
 * `name` as the plugin's warning quotes it: every character escaped as Rust's
 * `str::escape_debug` writes it, the first MAX_WARNED_NAME characters of that
 * text, an ellipsis if any is left, in double quotes. An escape may be cut
 * in the middle.
 */
const quotedName = (name: string): string => {
  const chars = Array.from(escapeDebug(name))
  const head = chars.slice(0, MAX_WARNED_NAME).join("")
  return `"${head}${chars.length > MAX_WARNED_NAME ? "…" : ""}"`
}

/** Orders configurations by name, in byte order: gcloud's names are ASCII, so UTF-16 order is byte order. */
const byName = (a: { readonly name: string }, b: { readonly name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/**
 * The choices of the gcloud tab's configuration field, as the plugin lists
 * them: the active configuration, when the machine has it, then No
 * configuration, then the others, sorted by name in byte order, as the plugin
 * sorts them, whatever order the machine holds them in. A label notes `active`,
 * and, for one set up for another account than the credentials' user, as
 * tokeninfo names it, `another account:` and that account, quoted as the
 * sign-in's refusal quotes it. An account of the same address in another case,
 * none, a service account's credentials, and tokeninfo failing mark nothing.
 */
const configurationChoices = (
  machine: GcloudMachine,
  environment: { readonly [name: string]: string },
) => {
  const named = trimLikeRust(environment["CLOUDSDK_ACTIVE_CONFIG_NAME"] ?? "")
  const active = named === "" ? "default" : named
  const held = machine.configurations.some(({ name }) => name === active) ? active : undefined
  const user = machine.adc.kind === "user" ? machine.adc.account.toLowerCase() : undefined
  const listed = [...machine.configurations].sort(byName).map(({ name, account }) => {
    const notes = [
      ...(name === held ? ["active"] : []),
      ...(user !== undefined && account !== undefined && account.toLowerCase() !== user
        ? [`another account: ${quotedName(account)}`]
        : []),
    ]
    return { value: name, label: notes.length === 0 ? name : `${name} (${notes.join(", ")})` }
  })
  return [
    ...listed.filter(({ value }) => value === held),
    { value: "", label: "No configuration" },
    ...listed.filter(({ value }) => value !== held),
  ]
}

/** The plugin's warning for an active gcloud configuration that doesn't exist. */
const staleConfigurationWarning = (name: string): string =>
  `gcloud's active configuration ${quotedName(name)} doesn't exist, so this sign-in uses the Application Default Credentials with no configuration.`

/** The bearer token variables the plugin reads beside GOOGLE_CREDENTIALS, and gives a run a bearer token under. */
const ACCESS_TOKEN_NAMES = ["GOOGLE_OAUTH_ACCESS_TOKEN", "CLOUDSDK_AUTH_ACCESS_TOKEN"]

/** The variable gcloud, and the plugin, read the active configuration's name from, which a run gets beside it. */
const CONFIGURATION_VARIABLE = "CLOUDSDK_ACTIVE_CONFIG_NAME"

/**
 * The configuration the plugin uses when nothing names one: the one the
 * environment's CLOUDSDK_ACTIVE_CONFIG_NAME names, else default, if the machine
 * has it; none if it doesn't.
 */
const activeConfiguration = (
  machine: GcloudMachine,
  environment: { readonly [name: string]: string },
): { readonly [part: string]: string } => {
  const named = trimLikeRust(environment[CONFIGURATION_VARIABLE] ?? "")
  return chosenConfiguration(machine, named === "" ? "default" : named)
}

/**
 * What a sign-in or a source that uses configuration `name` chooses: its name,
 * and the region and zone it names as the sign-in's Default Region and the
 * block's default zone would give them, and the project it names as the
 * project level. None for a name the machine lacks.
 */
const chosenConfiguration = (
  machine: GcloudMachine,
  name: string,
): { readonly [part: string]: string } => {
  const held = machine.configurations.find((configuration) => configuration.name === name)
  return held === undefined
    ? {}
    : {
        configuration: name,
        ...(held.project === undefined ? {} : { project: held.project }),
        ...(held.region === undefined ? {} : { defaultRegion: held.region }),
        ...(held.zone === undefined ? {} : { defaultZone: held.zone }),
      }
}

/**
 * The plugin's refusal of a user's login whose gcloud configuration is set up
 * for another account, naming both: `notSignedIn`. Accounts are compared
 * without regard to case. Only the credentials of a user Google names are
 * compared, and a configuration set up for no account matches any.
 */
const anotherAccount = (
  machine: GcloudMachine,
  chosen: { readonly [part: string]: string },
): { readonly kind: "notSignedIn"; readonly message: string } | undefined => {
  const name = chosen["configuration"]
  const account = machine.configurations.find((held) => held.name === name)?.account
  if (machine.adc.kind !== "user" || account === undefined) return undefined
  const user = machine.adc.account
  return account.toLowerCase() === user.toLowerCase()
    ? undefined
    : {
        kind: "notSignedIn",
        message: `gcloud configuration ${name} is set up for ${quotedName(account)}, but the Application Default Credentials sign in as ${quotedName(user)}. Choose a configuration set up for ${quotedName(user)}, or sign in without one.`,
      }
}

/** The names the plugin gives a run's region under, from a sign-in's Default Region. */
const REGION_NAMES = ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"]

/** The rule the plugin states for a configuration's name. */
const CONFIGURATION_NAME_RULE =
  "a gcloud configuration name: up to 248 lower case letters, digits and hyphens, starting with a letter"

const isConfigurationName = (name: string) => name.length <= 248 && /^[a-z][a-z0-9-]*$/.test(name)

/**
 * What the plugin finds on `machine`: the choices of the gcloud tab's
 * configuration field, and its refusal of a configuration the field names that
 * the machine lacks, or gcloud would not accept, with the machine's
 * configurations, sorted by name.
 */
const gcloudMachine =
  (machine: GcloudMachine) =>
  (environment: { readonly [name: string]: string }): FakeMachine => {
    const names = machine.configurations.map(({ name }) => name).sort()
    return {
      choices: { gcloud: { configuration: configurationChoices(machine, environment) } },
      refuses: (method, fields) => {
        const given = fields["configuration"]
        if (method !== "gcloud" || given === undefined || given === "") return undefined
        if (!isConfigurationName(given))
          return {
            kind: "invalidParams",
            message: `The configuration field must be ${CONFIGURATION_NAME_RULE}.`,
          }
        return names.includes(given)
          ? undefined
          : {
              kind: "invalidParams",
              message: `gcloud has no configuration ${given}; its configurations are ${names.join(", ")}`,
            }
      },
    }
  }

/** The fake Google provider on `machine`. */
export const googleFake = (machine: GcloudMachine): FakeScript => ({
  prefix: "GOOGLE",
  // A login is found by its token in GOOGLE_CREDENTIALS, which the plugin reads and never sets.
  tokenVariable: "GOOGLE_CREDENTIALS",
  names: {
    project: ["GOOGLE_CLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "GOOGLE_PROJECT"],
    credentialsFile: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"],
    principal: "CLOUDSDK_CORE_ACCOUNT",
    authType: "GOOGLE_AUTH_TYPE",
    defaultZone: ["CLOUDSDK_COMPUTE_ZONE", "GOOGLE_ZONE"],
    accessToken: ACCESS_TOKEN_NAMES,
    configuration: CONFIGURATION_VARIABLE,
  },
  moreTokenVariables: ACCESS_TOKEN_NAMES,
  parts: { configuration: { to: ["env"] }, defaultZone: { settingWins: true } },
  // The project variables the plugin reads, in its order: gcloud's own wins.
  sourceTargets: {
    project: ["CLOUDSDK_CORE_PROJECT", "GOOGLE_CLOUD_PROJECT", "GOOGLE_PROJECT", "GCLOUD_PROJECT"],
  },
  sourceRegion: {
    field: "defaultRegion",
    env: ["CLOUDSDK_COMPUTE_REGION", "GOOGLE_CLOUD_REGION"],
    values: ["CLOUDSDK_COMPUTE_REGION", "GOOGLE_CLOUD_REGION"],
    refusal: () => undefined,
    settingWins: true,
  },
  trimmedFields: true,
  fieldNames: { defaultRegion: REGION_NAMES },
  fieldDefaults: { defaultRegion: { emptyAsksForNone: true } },
  fieldChecks: { defaultRegion: regionCheck },
  settingChecks,
  constraintsCheck,
  sourcesCheck,
  choiceRefusal: (chosen) => anotherAccount(machine, chosen),
  // A login that lacks a required scope is answered by itself, ahead of the other refusals.
  // Each is led by the variable its credential was read from.
  detectFailure: (failures) => {
    const led = ({ refusal, variable }: DetectFailure): PluginRefusal =>
      variable === undefined ? refusal : { ...refusal, message: `${variable}: ${refusal.message}` }
    const unmet = failures.find(({ refusal }) => refusal.kind === "requirementNotMet")
    return unmet !== undefined
      ? led(unmet)
      : {
          kind: failures[0]?.refusal.kind ?? "internal",
          message: `Credentials were found but can't be used: ${failures.map((failure) => led(failure).message).join("; ")}`,
        }
  },
  fieldProblems: ({ method, unknown, known }) =>
    unknown.length === 0
      ? undefined
      : `${method} has no field ${unknown.join(", ")}; its fields are ${known.join(", ")}`,
  machine: gcloudMachine(machine),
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
      fileFields: {
        keyFile: {
          into: "key",
          maxBytes: 64 * 1024,
          refusal: ({ path, problem }) => {
            switch (problem) {
              case "noHome":
                return {
                  kind: "invalidParams",
                  message: "keyFile starts with ~, but no home directory is set to expand it",
                }
              case "relative":
                return {
                  kind: "invalidParams",
                  message: `keyFile must be an absolute path, not ${path}`,
                }
              case "missing":
                return {
                  kind: "notSignedIn",
                  message: `keyFile ${path}: the file does not exist`,
                }
              case "notAFile":
                return {
                  kind: "invalidParams",
                  message: `keyFile ${path}: the file is a directory, FIFO, socket or device, not a regular file`,
                }
              case "tooLarge":
                return {
                  kind: "invalidParams",
                  message: `keyFile ${path}: the file is larger than ${64 * 1024} bytes`,
                }
              default: {
                const unhandled: never = problem
                return unhandled
              }
            }
          },
        },
      },
      oneOfWords: (_group, filled) =>
        filled.length === 0
          ? "service_account needs key (the key's JSON) or keyFile (the key file's path)."
          : "Give key or keyFile, not both.",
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
      refusal: clientRefusal,
      unavailableWithoutEnvironment: true,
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
      // The field names one, or "" for none; left out, gcloud's active one.
      chooses: (fields, environment) => {
        const named = fields["configuration"]
        return named === undefined
          ? activeConfiguration(machine, environment)
          : named === ""
            ? {}
            : chosenConfiguration(machine, named)
      },
      staleSetting: {
        variable: "CLOUDSDK_ACTIVE_CONFIG_NAME",
        field: "configuration",
        exists: machine.configurations.map(({ name }) => name),
        signsInAs: "fake-google-adc-0001",
        warning: staleConfigurationWarning,
      },
    },
  ],
  levels: [{ name: "project", label: "Project", chosen: "afterSignIn" }],
  targets: {
    project: [
      { id: "fake-project-dev", name: "Fake Development" },
      { id: "fake-project-prod", name: "Fake Production" },
      // Not in the list, as a project the account can't see is not: a pin or a login's own project reaches them.
      { id: "locked-9999", name: "locked-9999", unlisted: true, read: "refused" },
      { id: "flaky-9999", name: "flaky-9999", unlisted: true, read: "unavailable" },
    ],
  },
  refusedRead: {
    warning: ({ principal, id }) =>
      `${principal} can't read project "${id}": commands that use it may be refused.`,
    pinned: ({ principal, id }) =>
      `The block uses project ${id}, which ${principal} can't read. Sign in as an identity with access to it.`,
  },
  named: { adc: "fake-google-adc-0001", gcloud: "fake-google-gcloud-0001" },
  // The gcloud source reads the active configuration, and holds no login when none holds it.
  namedChooses: {
    gcloud: (environment) => {
      const active = activeConfiguration(machine, environment)
      return active["configuration"] === undefined ? undefined : active
    },
  },
  requirements: ["scopes"],
  splitsScopes: true,
  logins: [
    {
      token: "fake-google-key-0001",
      principal: "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
      kind: "serviceAccount",
      authType: "service_account",
      scopes: EVERY_SCOPE,
      targets: { project: "fake-project-prod" },
    },
    {
      token: "fake-google-user-0001",
      principal: "fake-user@example.com",
      kind: "user",
      authType: "authorized_user",
      scopes: EVERY_SCOPE,
    },
    {
      token: "fake-google-gcloud-0001",
      principal: "fake-gcloud@example.com",
      kind: "user",
      authType: "authorized_user",
      scopes: EVERY_SCOPE,
      targets: { project: "fake-project-dev" },
    },
    {
      token: "fake-google-locked-0001",
      principal: "fake-locked@example.com",
      kind: "user",
      authType: "authorized_user",
      scopes: EVERY_SCOPE,
      targets: { project: "locked-9999" },
    },
    {
      token: "fake-google-flaky-0001",
      principal: "fake-flaky@example.com",
      kind: "user",
      authType: "authorized_user",
      scopes: EVERY_SCOPE,
      targets: { project: "flaky-9999" },
    },
    {
      token: "fake-google-adc-0001",
      principal: "fake-adc@example.com",
      kind: "user",
      authType: "authorized_user",
      scopes: DEFAULT_SCOPES,
    },
    {
      token: "fake-google-access-0001",
      principal: "fake-token@example.com",
      kind: "user",
      authType: "access_token",
      scopes: DEFAULT_SCOPES,
      bearer: true,
    },
  ],
  file: true,
})

export const GOOGLE_FAKE = googleFake(DEFAULT_MACHINE)
