import { Order } from "effect"
import {
  type DetectFailure,
  expandHome,
  type FakeMachine,
  type FakeScript,
  type FakeTarget,
  shownName,
} from "@runbooks/core/credential/fake"
import type { PluginRefusal } from "@runbooks/core/plugin/memory"
import { listed as listedUpTo, quotedWithin, shownPath } from "@runbooks/core/credential/rustDebug"
import { EnvPrefix, trimLikeRust } from "@runbooks/blocks-core/given"
import { Schema } from "effect"
import { DEFAULT_SCOPES } from "./block.ts"

export const ADMIN_SCOPE = "https://www.googleapis.com/auth/admin.directory.user.readonly"

const EVERY_SCOPE = [...DEFAULT_SCOPES, ADMIN_SCOPE]

const MAX_LISTED_ITEMS = 8
const MAX_QUOTED_CHARS = 256

const quoted = (value: string): string => quotedWithin(value, MAX_QUOTED_CHARS)

const field = (name: string, label: string, secret = false) => ({
  name,
  label,
  required: false,
  secret,
})

const NAME_RULE =
  "up to 63 lower case letters, digits and hyphens, starting with a letter and ending with a letter or digit"

const isName = (value: string): boolean =>
  value.length <= 63 && /^[a-z][a-z0-9-]*$/.test(value) && !value.endsWith("-")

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
          `settings has no ${listedUpTo(unknown, ", ", MAX_LISTED_ITEMS)}; this plugin's settings are defaultRegion and defaultZone`,
        ]),
    ...bad("defaultRegion", "region, such as us-central1"),
    ...bad("defaultZone", "zone, such as us-central1-a"),
  ]
  return problems.length === 0 ? undefined : problems.join("; ")
}

const isProjectId = (id: string): boolean => /^[!-~]{1,256}$/.test(id) && id !== "." && id !== ".."

const constraintsCheck = (
  _call: "detect" | "signIn",
  pins: { readonly [level: string]: string },
  requirements: ReadonlyArray<{ readonly kind: string }>,
): string | undefined => {
  const project = trimLikeRust(pins["project"] ?? "")
  const problems = [
    ...(project === "" || isProjectId(project)
      ? []
      : ["pins.project must be a Google Cloud project ID, such as my-project-123456"]),
    ...requirements
      .filter(({ kind }) => kind === "roles")
      .map(() => `requirements has kind "roles"; this plugin checks only "scopes"`),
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
  const problems = sources.flatMap((source) => {
    if (source.kind === "named")
      return source.name === "adc" || source.name === "gcloud"
        ? []
        : [
            `this plugin has no detection source named ${shownName(source.name ?? "")}; its named sources are adc and gcloud`,
          ]
    const prefix = source.kind === "env" ? (source.prefix ?? "") : ""
    return prefix === "" || isEnvPrefix(prefix)
      ? []
      : [`env prefix ${shownName(prefix)} must match ^[A-Z][A-Z0-9_]*_$`]
  })
  return problems.length === 0 ? undefined : listedUpTo(problems, "; ", MAX_LISTED_ITEMS)
}

const regionCheck = (value: string): string | undefined => {
  const trimmed = trimLikeRust(value)
  return trimmed === "" || isName(trimmed)
    ? undefined
    : `The defaultRegion field must be empty or a Google Cloud region, such as us-central1: ${NAME_RULE}`
}

/** The plugin reads a service account's region, then its project, ahead of its key. */
const serviceAccountProblems = ({
  method,
  fields,
}: {
  readonly method: string
  readonly fields: { readonly [name: string]: string }
}): string | undefined => {
  if (method !== "service_account") return undefined
  const project = fields["project"] ?? ""
  return (
    regionCheck(fields["defaultRegion"] ?? "") ??
    (project === "" || isProjectId(project)
      ? undefined
      : "The project field must be a Google Cloud project ID, such as my-project-123456.")
  )
}

const NO_CLIENT =
  "Google sign-in is not set up: it needs a Desktop app OAuth client. The block can give one, or set GOOGLE_OAUTH_CLIENT_CREDENTIALS to the client's JSON file, or GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET."

const MISSING_SECRET =
  "Google issues a client secret with every Desktop app client, and a credential signed in without it can't be refreshed."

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

const CLIENT_FILE_VARIABLE = "GOOGLE_OAUTH_CLIENT_CREDENTIALS"

const clientPathRefusal = (
  fields: { readonly [name: string]: string },
  environment: { readonly [name: string]: string },
): string | undefined => {
  if ((fields["clientId"] ?? "") !== "") return undefined
  const given = fields["clientFile"] ?? ""
  const [what, named] =
    given === ""
      ? [CLIENT_FILE_VARIABLE, trimLikeRust(environment[CLIENT_FILE_VARIABLE] ?? "")]
      : ["clientFile", given]
  if (named === "") return undefined
  const expanded = expandHome(named, environment)
  if (expanded === undefined)
    return `${what} starts with ~, but no home directory is set to expand it`
  return expanded.startsWith("/") ? undefined : `${what} must be an absolute path`
}

export type GcloudAdc =
  | { readonly kind: "user"; readonly account: string }
  | { readonly kind: "tokeninfoFails" }
  | { readonly kind: "serviceAccount" }

export interface GcloudMachine {
  readonly configurations: ReadonlyArray<{
    readonly name: string
    readonly account?: string
    readonly project?: string
    readonly region?: string
    readonly zone?: string
  }>
  readonly adc: GcloudAdc
}

const DEFAULT_MACHINE: GcloudMachine = {
  configurations: [
    { name: "default", account: "fake-gcloud@example.com" },
    { name: "dev", account: "fake-gcloud@example.com" },
    {
      name: "production",
      account: "ops@example.com",
      project: "fake-production",
      region: "europe-west1",
    },
  ],
  adc: { kind: "user", account: "fake-gcloud@example.com" },
}

const byName = Order.mapInput(Order.String, (entry: { readonly name: string }) => entry.name)

/** The plugin's limits on a choice's two texts, copied: its detail in bytes, its account in characters. */
const MAX_DETAIL_BYTES = 96
const MAX_UNAVAILABLE_ACCOUNT_CHARS = 64

const bytesOf = (text: string): number => new TextEncoder().encode(text).length

/** A setting as the plugin shows it, with no control character. Empty is one it doesn't show. */
const shownSetting = (setting: string | undefined): string =>
  (setting ?? "").replace(/\p{Cc}/gu, "")

const detailOf = ({
  project,
  region,
  zone,
}: GcloudMachine["configurations"][number]): string | undefined => {
  const id = shownSetting(project)
  const parts = [id === "" ? "" : `Project ${id}`, shownSetting(region), shownSetting(zone)]
  const detail = parts.filter((part) => part !== "").join(" · ")
  if (bytesOf(detail) <= MAX_DETAIL_BYTES) return detail === "" ? undefined : detail
  let kept = ""
  for (const char of detail) {
    if (bytesOf(`${kept}${char}…`) > MAX_DETAIL_BYTES) break
    kept += char
  }
  return `${kept}…`
}

const configurationChoices = (
  machine: GcloudMachine,
  environment: { readonly [name: string]: string },
) => {
  const named = trimLikeRust(environment["CLOUDSDK_ACTIVE_CONFIG_NAME"] ?? "")
  const active = named === "" ? "default" : named
  const held = machine.configurations.some(({ name }) => name === active) ? active : undefined
  const user = machine.adc.kind === "user" ? machine.adc.account.toLowerCase() : undefined
  const listed = [...machine.configurations].sort(byName).map((configuration) => {
    const { name, account } = configuration
    const detail = detailOf(configuration)
    const other = user !== undefined && account !== undefined && account.toLowerCase() !== user
    return {
      value: name,
      label: name === held ? `${name} (active)` : name,
      ...(detail === undefined ? {} : { detail }),
      ...(other
        ? {
            unavailable: `Set up for another account: ${quotedWithin(account, MAX_UNAVAILABLE_ACCOUNT_CHARS)}`,
          }
        : {}),
    }
  })
  return [
    ...listed.filter(({ value }) => value === held),
    { value: "", label: "No configuration" },
    ...listed.filter(({ value }) => value !== held),
  ]
}

const activeConfigFile = (environment: { readonly [name: string]: string }): string => {
  const set = trimLikeRust(environment["CLOUDSDK_CONFIG"] ?? "")
  const home = trimLikeRust(environment["HOME"] ?? "")
  const folder = set === "" ? `${home}/.config/gcloud` : set
  return `${folder.replace(/\/$/, "")}/active_config`
}

const NO_CONFIGURATION_USED =
  "so this sign-in uses the Application Default Credentials with no configuration"

const staleConfigurationWarning = (
  name: string,
  environment: { readonly [name: string]: string },
): string =>
  isConfigurationName(name)
    ? `gcloud's active configuration ${quoted(name)} doesn't exist, ${NO_CONFIGURATION_USED}.`
    : `gcloud's active configuration, from CLOUDSDK_ACTIVE_CONFIG_NAME or ${shownPath(activeConfigFile(environment))}, isn't ${CONFIGURATION_NAME_RULE}, ${NO_CONFIGURATION_USED}.`

/** These names, and CLOUDSDK_ACTIVE_CONFIG_NAME below, are the ones the plugin reads, copied. */
const ACCESS_TOKEN_NAMES = ["GOOGLE_OAUTH_ACCESS_TOKEN", "CLOUDSDK_AUTH_ACCESS_TOKEN"]

const CONFIGURATION_VARIABLE = "CLOUDSDK_ACTIVE_CONFIG_NAME"

const activeConfiguration = (
  machine: GcloudMachine,
  environment: { readonly [name: string]: string },
): { readonly [part: string]: string } => {
  const named = trimLikeRust(environment[CONFIGURATION_VARIABLE] ?? "")
  return chosenConfiguration(machine, named === "" ? "default" : named)
}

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
        message: `gcloud configuration ${name} is set up for ${quoted(account)}, but the Application Default Credentials sign in as ${quoted(user)}. Choose a configuration set up for ${quoted(user)}, or sign in without one.`,
      }
}

const REGION_NAMES = ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"]

const CONFIGURATION_NAME_RULE =
  "a gcloud configuration name: up to 248 lower case letters, digits and hyphens, starting with a letter"

const isConfigurationName = (name: string) => name.length <= 248 && /^[a-z][a-z0-9-]*$/.test(name)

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

const PROJECT_NAME = "GOOGLE_CLOUD_PROJECT_NAME"

const PROJECTS: ReadonlyArray<FakeTarget> = [
  { id: "fake-project-dev", name: "Fake Development" },
  { id: "fake-project-prod", name: "Fake Production" },
  { id: "locked-9999", name: "locked-9999", unlisted: true, read: "refused" },
  { id: "flaky-9999", name: "flaky-9999", unlisted: true, read: "unavailable" },
]

export const googleFake = (machine: GcloudMachine): FakeScript => ({
  prefix: "GOOGLE",
  tokenVariable: "GOOGLE_CREDENTIALS",
  names: {
    project: ["GOOGLE_CLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "GOOGLE_PROJECT"],
    credentialsFile: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"],
    principal: "CLOUDSDK_CORE_ACCOUNT",
    authType: "GOOGLE_AUTH_TYPE",
    defaultZone: ["CLOUDSDK_COMPUTE_ZONE", "GOOGLE_ZONE"],
    accessToken: ACCESS_TOKEN_NAMES,
    configuration: CONFIGURATION_VARIABLE,
    projectName: PROJECT_NAME,
  },
  moreTokenVariables: ACCESS_TOKEN_NAMES,
  parts: { configuration: { to: ["env"] }, defaultZone: { settingWins: true } },
  choices: {
    region: [
      { value: "europe-west1", label: "europe-west1" },
      { value: "us-central1", label: "us-central1" },
      { value: "us-hostile1", label: "us-\u202Eelitsoh1", detail: "two\nlines" },
    ],
    zone: [
      { value: "europe-west1-b", label: "europe-west1-b", parent: "europe-west1" },
      { value: "us-central1-a", label: "us-central1-a", parent: "us-central1" },
      { value: "us-central1-f", label: "us-central1-f", parent: "us-central1" },
    ],
  },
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
  fieldProblems: serviceAccountProblems,
  settingChecks,
  constraintsCheck,
  sourcesCheck,
  choiceRefusal: (chosen) => anotherAccount(machine, chosen),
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
                  message: "keyFile must be an absolute path",
                }
              case "missing":
                return {
                  kind: "notSignedIn",
                  message: `keyFile ${shownPath(path)}: the file does not exist`,
                }
              case "notAFile":
                return {
                  kind: "invalidParams",
                  message: `keyFile ${shownPath(path)}: the file is a directory, FIFO, socket or device, not a regular file`,
                }
              case "tooLarge":
                return {
                  kind: "invalidParams",
                  message: `keyFile ${shownPath(path)}: the file is larger than ${64 * 1024} bytes`,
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
      refusal: (fields, environment) =>
        clientRefusal(fields, environment) ?? clientPathRefusal(fields, environment),
      unavailableWithoutEnvironment: (environment) => clientRefusal({}, environment),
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
  levels: [
    {
      name: "project",
      label: "Project",
      chosen: "afterSignIn",
      optional: true,
      typed: { label: "Other project…", placeholder: "my-project-123456" },
    },
  ],
  targets: { project: PROJECTS },
  typedRefusal: ({ principal }) =>
    `Type the ID of a project ${quoted(principal)} can read, such as my-project-123456.`,
  identity: ({ targets }) => [
    {
      name: PROJECT_NAME,
      value:
        PROJECTS.find(({ id, unlisted }) => unlisted !== true && id === targets["project"]?.id)
          ?.name ?? "",
      to: ["output"],
    },
  ],
  refusedRead: {
    warning: ({ principal, id }) =>
      `${quoted(principal)} can't read project ${quoted(id)}: commands that use it may be refused.`,
    pinned: ({ principal, id }) =>
      `The block uses project ${quoted(id)}, which ${quoted(principal)} can't read. Sign in as an identity with access to it.`,
  },
  named: { adc: "fake-google-adc-0001", gcloud: "fake-google-gcloud-0001" },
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
