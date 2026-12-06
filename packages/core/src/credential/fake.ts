/**
 * The fake credential plugin: the credential protocol
 * (`plugin/credential.schema.json`) answered from a script, by a
 * `PluginHandler`. It runs in memory (`memoryPluginProcess`) for the
 * engine's tests and a dev mode with no binaries, and as a process
 * (`packages/platform-node/src/fixtures/credentialFake.ts`) for the
 * credential client's tests through the transport owner. The contract
 * suite holds it to what the real plugins do.
 *
 * It answers as the real plugins do: nothing but `notConfigured` before
 * `configure`; `invalidParams` for a setting's value its script doesn't
 * list (a setting it doesn't name is ignored, unless `settingChecks` says
 * what a plugin refuses of them), and for a bad method, field, pin, source
 * prefix or requirement before it does anything else; `notSignedIn` for `env`, `targets` and
 * `select` before a sign-in; a credential that expires by `Clock`, so a
 * test moves it with `TestClock`, and that `env` refreshes within 5 minutes
 * of its expiry when it can be; a sign-in that waits for the person
 * answers `timedOut` a second before its method's limit; and `signOut`
 * deletes the file it wrote. A script can make any method answer any
 * error kind, one the app does not know included, and `faults` break the
 * secret rules on purpose, for the client's tests.
 */
import path from "node:path"
import { Clock, Effect, Layer, Option, Schema } from "effect"
import * as Wire from "../plugin/generated/credential.ts"
import {
  memoryPluginProcess,
  type PluginFactory,
  type PluginHandler,
  type PluginRefusal,
} from "../plugin/memory.ts"
import { PROTOCOL_VERSION } from "../plugin/transport.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { EXPIRY_WARNING_MILLIS } from "./lifecycle.ts"
import { pluginCredentialProviders } from "./plugin.ts"
import type { CredentialProviders } from "./provider.ts"
import { trimLikeRust } from "./trimLikeRust.ts"

/** A login the fake knows, by the token that signs in as it. */
export interface FakeLogin {
  /**
   * Typed into a method's token field, or found by a detection source
   * under the token's name: an `env` source in the variable, or else in
   * the file the variable with `_FILE` after its name names.
   */
  readonly token: string
  readonly principal: string
  readonly kind: Wire.Identity["kind"]
  /** The target ids it may select at each level, by level name. At a level not listed, any. */
  readonly access?: { readonly [level: string]: ReadonlyArray<string> }
  readonly scopes?: ReadonlyArray<string>
  readonly roles?: ReadonlyArray<string>
  /** How long its credential lasts after a sign-in or a refresh. It never expires without one. */
  readonly lifetimeMillis?: number
  /**
   * Whether `env` gets a new credential once the last expires within
   * `EXPIRY_WARNING_MILLIS`, as the contract asks. Otherwise `env` gives the
   * last one until it has expired, then answers `expired`.
   */
  readonly refreshable?: boolean
  /** Its credential has expired already: signing in or detecting it answers `expired`. */
  readonly expired?: boolean
  /**
   * The target it comes with at each level, by level name, as an access key
   * comes with its account and role: selected when it signs in or is
   * detected. A pin that names another answers `pinMismatch`. Null: it has
   * no target at that level, as an IAM user has no role, and a pin at that
   * level answers `pinMismatch` too.
   */
  readonly targets?: { readonly [level: string]: string | null }
  /**
   * Every target it comes with is fixed, as an access key's account and
   * role are: `targets` and `select` answer `invalidParams` for it, as the
   * AWS plugin does for keys. A login that chooses its targets after it
   * signs in, as an SSO login does, is not fixed.
   */
  readonly fixedTargets?: true
  /** The type of credential it is, which `names.authType` gives a run as an output: `service_account`. */
  readonly authType?: string
  /**
   * What a run gets of each part `FakeScript.parts` lists when it signed in
   * by a method: the access key id and session token of keys. A login found
   * in a source gets the source's own.
   */
  readonly values?: { readonly [part: string]: string }
  /**
   * Its credential is a bearer token, not a credentials document: a run gets
   * the token under `names.accessToken`, and no credentials file.
   */
  readonly bearer?: true
}

/** What a run gets under a field's names when no sign-in typed a value in the field (`FakeScript.fieldDefaults`). */
export interface FakeFieldDefault {
  /** What it gets when the setting names none, as AWS gives us-east-1. Absent: nothing. */
  readonly otherwise?: string
  /**
   * A sign-in that gave the field empty asks for none from the block, as
   * the Google plugin reads an empty Default Region: it gets nothing, not the
   * setting's. Absent, an empty field is as one left out.
   */
  readonly emptyAsksForNone?: true
}

/** A value beside the token that a run gets, and a detection source may hold (`FakeScript.parts`). */
export interface FakePart {
  /** A source that lacks it, or holds it empty, holds no login: detection finds nothing there. */
  readonly required?: true
  /** `env` marks it sensitive. */
  readonly sensitive?: true
  /** Where `env` sends it. Absent: the run's environment and the block's outputs. */
  readonly to?: ReadonlyArray<"env" | "output">
}

/** The region a detection source holds in variables (`FakeScript.sourceRegion`). */
export interface FakeSourceRegion {
  /** The sign-in field it stands for: a run gets it under that field's names. */
  readonly field: string
  /** The variables an `env` source holds it in, under its prefix: the first one set is read. */
  readonly env: ReadonlyArray<string>
  /** The variables a `values` source holds it in: the first one set is read. */
  readonly values: ReadonlyArray<string>
  /**
   * What the plugin refuses of a value, in the words of its refusal, which
   * names `variable`, prefix included. None for one it takes. A source that
   * holds a login with a region it refuses is skipped, and answers this if
   * no other source finds one.
   */
  readonly refusal: (variable: string, value: string) => string | undefined
}

export interface FakeMethod {
  readonly name: string
  readonly label: string
  /** The field `tokenField` names holds the token it signs in with. */
  readonly fields: ReadonlyArray<Wire.Field>
  /**
   * The field that holds the token, `token` unless it says otherwise; or
   * the fields of a `oneOf` group, of which the one filled holds it, as a
   * service principal signs in with a secret or a federated token.
   */
  readonly tokenField?: string | ReadonlyArray<string>
  readonly oneOf?: ReadonlyArray<ReadonlyArray<string>>
  /**
   * The words of the plugin's refusal of a sign-in that fills none or more
   * than one field of a `oneOf` group, with the names of those it fills. Absent:
   * "Give exactly one of <the group>."
   */
  readonly oneOfWords?: (group: ReadonlyArray<string>, filled: ReadonlyArray<string>) => string
  /** Why it cannot be used: signing in with it answers this. */
  readonly unavailable?: { readonly kind: Wire.ErrorKind; readonly message: string }
  /**
   * What the real plugin refuses of a sign-in with it, from its fields and
   * its environment together, as the words of its `invalidParams`: no OAuth
   * client, or half of one. None for a sign-in it takes. Checked after the
   * fields one by one.
   */
  readonly refusal?: (
    fields: { readonly [name: string]: string },
    environment: { readonly [name: string]: string },
  ) => string | undefined
  /**
   * `configure` marks it unavailable, `notConfigured` with the words of
   * `refusal` of no fields, while the environment alone makes the plugin
   * refuse it, so its tab says why before the person clicks it. A sign-in
   * with it still answers `refusal`'s.
   */
  readonly unavailableWithoutEnvironment?: true
  /**
   * The choices of some of its fields, by field name, which the machine the
   * plugin runs on gives, as the gcloud configurations it has: `configure`
   * lists them with the field. Other fields list the choices they hold.
   */
  readonly choices?: (environment: { readonly [name: string]: string }) => {
    readonly [field: string]: ReadonlyArray<{ readonly value: string; readonly label: string }>
  }
  /**
   * A setting the machine's environment holds that names what the machine
   * lacks, as gcloud's active configuration can: when the environment's
   * `variable`, trimmed as a plugin trims it (`trimLikeRust`), names a value
   * `exists` does not list, and the sign-in names none itself in `field`, the
   * sign-in goes on without it, as `signsInAs`, and the identity warns with
   * `warning`, naming the value.
   */
  readonly staleSetting?: {
    readonly variable: string
    readonly field: string
    readonly exists: ReadonlyArray<string>
    readonly signsInAs: string
    readonly warning: (stale: string) => string
  }
  /**
   * What a sign-in with it chooses beyond what its fields say, by part
   * (`FakeScript.parts`): from its fields, trimmed as `trimmedFields` says, and
   * the machine's environment, as the gcloud method chooses the
   * configuration a run's gcloud uses. A run gets each as the part's value.
   */
  readonly chooses?: (
    fields: { readonly [name: string]: string },
    environment: { readonly [name: string]: string },
  ) => { readonly [part: string]: string }
  /** What it shows the person, in order, before it signs in. */
  readonly prompts?: ReadonlyArray<"openUrl" | "showCode" | "waiting">
  /** How long it then waits for the person: none, a time, or until it runs out of time. */
  readonly waitMillis?: number | "untilLimit"
  /** The token it signs in with when it has no `token` field: a browser sign-in. */
  readonly signsInAs?: string
}

/** A target, under its parent at the level before when it has one. */
export interface FakeTarget {
  readonly id: string
  readonly name: string
  readonly parent?: string
  /**
   * A listing leaves it out, though a pin or a choice by its id reaches it: a
   * project the account can't see in Google's list but can be told to use.
   */
  readonly unlisted?: true
  /**
   * What the plugin's read of it answers: `refused`, a 403, or
   * `unavailable`, a 503. Unpinned, it selects the target either way: a
   * refused one adds the script's `refusedRead.warning` to the identity's
   * warnings while it is selected, an unavailable one nothing. A pin that
   * names a refused one answers `pinMismatch` with `refusedRead.pinned`.
   */
  readonly read?: "refused" | "unavailable"
}

/** A target whose read was refused, and who it was refused. */
interface RefusedRead {
  readonly principal: string
  readonly level: string
  readonly id: string
}

/** A way to break the secret rules or the declared names, for the credential client's tests. */
export type FakeFault =
  /** `env` returns a name `configure` did not list. */
  | "undeclaredName"
  /** `env` returns the token as not sensitive. */
  | "secretNotSensitive"
  /** A sign-in prompt's code is the token typed in. */
  | "secretInPrompt"
  /** Signing in with an unknown token answers an error that quotes it. */
  | "secretInError"
  /** The identity's principal is the token typed in. */
  | "secretInIdentity"
  /** The credentials file is written next to the state directory, not in it. */
  | "fileOutsideStateDir"
  /** The credentials file is written readable by everyone. */
  | "fileReadableByOthers"

export interface FakeScript {
  /** What every name it sets starts with: `FAKE` gives FAKE_TOKEN and FAKE_ACCOUNT. */
  readonly prefix: string
  /**
   * The name or names of each value `env` gives, by part: `token`, a
   * level's name, a setting's name, `credentialsFile`, `principal` (the
   * login's), `authType` (its type, as an output only). Given, it is every
   * name: a part it leaves out gives no value. Absent, each part is named
   * from `prefix`.
   */
  readonly names?: { readonly [part: string]: string | ReadonlyArray<string> }
  /**
   * The variable an `env` source reads the token from, and a `values`
   * source holds it under, where `env` gives it under none or another name:
   * the Google plugin reads GOOGLE_CREDENTIALS and never sets it. A
   * `values` source that lacks it holds the credentials file `env` wrote,
   * which holds the token. Absent, the name `names.token` gives.
   */
  readonly tokenVariable?: string
  /**
   * Other variables a source may hold the token in, read after
   * `tokenVariable` when it is unset or empty, as the Google plugin reads
   * a bearer token in GOOGLE_OAUTH_ACCESS_TOKEN or CLOUDSDK_AUTH_ACCESS_TOKEN.
   */
  readonly moreTokenVariables?: ReadonlyArray<string>
  /**
   * By part, the values beside the token that `env` gives a run, under the
   * names `names` gives the part: a login found in a source gets what the
   * source holds in the variable of that name (under the source's prefix),
   * and one that signed in by a method gets its `FakeLogin.values`. Needs
   * `names`.
   */
  readonly parts?: { readonly [part: string]: FakePart }
  /**
   * A source holds when the credential expires in the variable `names.expiresAt`
   * names, as an RFC 3339 date and time, which the plugin reads and ignores
   * when it is none; a login found there expires then, and not by its
   * lifetime.
   */
  readonly readsExpiry?: true
  /**
   * The region a source holds beside a login, which the login found there
   * gets as its sign-in field of `field`: its run gets it where a sign-in's
   * Default Region would give it.
   */
  readonly sourceRegion?: FakeSourceRegion
  /**
   * The settings `configure` takes, each with the values it may have, as
   * the Azure plugin's `cloud` is `public` or `usgovernment`. Another value
   * answers `invalidParams`, as a plugin's does. `env` gives the value
   * under the setting's name (`names`). A setting it doesn't list is
   * ignored.
   */
  readonly settings?: { readonly [setting: string]: ReadonlyArray<string> }
  /**
   * The plugin trims each sign-in field as Rust's `str::trim` does
   * (`trimLikeRust`), as the Google plugin does: a field that trims to
   * nothing is empty, and any other is used without the white space at its
   * ends, as a required field, a one-of group, a refusal, a token and the
   * value a run gets read it, and so does each variable a detection source
   * holds. Absent, a field is read as written, as the AWS plugin reads it.
   */
  readonly trimmedFields?: true
  /**
   * By the name of a sign-in field that is not secret: the name or names
   * `env` gives what the sign-in held in it, as the AWS plugin gives a run
   * its Default Region as AWS_REGION and the Google plugin gives its as
   * three. A sign-in that left the field out, or gave it empty, gives
   * nothing under them, unless `fieldDefaults` says what the plugin gives
   * instead.
   */
  readonly fieldNames?: { readonly [field: string]: string | ReadonlyArray<string> }
  /**
   * By the name of a field `fieldNames` lists: what `env` gives under its
   * names when no sign-in typed a value in it, as the plugins give a run the
   * block's Default Region (the setting `configure` got under the field's
   * own name) when the sign-in names none, and to a login that was found,
   * which signed in with no field.
   */
  readonly fieldDefaults?: { readonly [field: string]: FakeFieldDefault }
  /**
   * By the name of a sign-in field: what the real plugin checks of its
   * value, as the words of the refusal for a value it refuses, none for a
   * value it takes. A sign-in that gives the field such a value answers
   * `invalidParams` with them. A field left out or empty is not checked, as
   * the plugin takes it as unset.
   */
  readonly fieldChecks?: {
    readonly [field: string]: (value: string) => string | undefined
  }
  /**
   * The words of the plugin's refusal of a sign-in's fields that aren't about
   * one field's value: names its method lacks, fields it needs and doesn't
   * get, a choice among fields (`FakeMethod.oneOf`) it answers in its own
   * words. Checked before the value of any field, with the fields as the
   * plugin reads them (`trimmedFields`), the names its method lacks as the
   * plugin shows them and sorted, and the method's field names in order.
   * None for a sign-in it takes. Absent: a name the method lacks is refused
   * by itself, and the first field it needs by its label.
   */
  readonly fieldProblems?: (found: {
    readonly method: string
    readonly fields: { readonly [name: string]: string }
    readonly unknown: ReadonlyArray<string>
    readonly known: ReadonlyArray<string>
    readonly missing: ReadonlyArray<string>
  }) => string | undefined
  /**
   * The words of the plugin's refusal of a value in a field that lists
   * choices and takes no other, which the person typed: `choices` are the
   * values it lists. Checked after the value of every other field. Absent:
   * "<label> is not one of its choices."
   */
  readonly notAChoice?: (found: {
    readonly method: string
    readonly field: string
    readonly value: string
    readonly choices: ReadonlyArray<string>
  }) => string
  /**
   * What the real plugin checks of every setting `configure` gets, as the
   * words of its refusal: a setting it doesn't have, or a value that is no
   * name. None for settings it takes. Answers `invalidParams` with them,
   * before `settings`' lists are checked.
   */
  readonly settingChecks?: (settings: { readonly [setting: string]: string }) => string | undefined
  /**
   * What the real plugin checks of a call's pins and requirements, as the
   * words of its refusal: a pin on a level it lacks or with a value it
   * refuses, a requirement of a kind it doesn't check. A `detect` or `signIn`
   * that gives such answers `invalidParams` with them, before anything else
   * it checks. Pins come in level order, as a plugin that reads a map has no
   * order to give. Absent: a pin on a level the script lacks and a requirement
   * of a kind it doesn't list are refused in the fake's own words.
   */
  readonly constraintsCheck?: (
    call: "detect" | "signIn",
    pins: Wire.Pins,
    requirements: ReadonlyArray<Wire.Requirement>,
  ) => string | undefined
  /**
   * What the real plugin checks of the sources a `detect` names, before it
   * reads any, as the words of its refusal: an `env` prefix it won't read, a
   * named source it lacks. A `detect` with a source it refuses answers
   * `invalidParams` with them. Absent: a named source the script lacks is
   * refused in the fake's own words, and every prefix is read.
   */
  readonly sourcesCheck?: (sources: ReadonlyArray<Wire.Source>) => string | undefined
  readonly methods: ReadonlyArray<FakeMethod>
  readonly levels: ReadonlyArray<Wire.Level>
  /** The targets at each level, by level name. */
  readonly targets: { readonly [level: string]: ReadonlyArray<FakeTarget> }
  /** The detection sources it names itself, each with the token of the login it finds there. */
  readonly named?: { readonly [source: string]: string }
  /**
   * By named source: what a login found there is given beside its token, by
   * part, from the machine's environment (`FakeMethod.chooses`); none when the
   * machine holds no login there, as the gcloud source holds none for an
   * active configuration that is gone.
   */
  readonly namedChooses?: {
    readonly [source: string]: (environment: { readonly [name: string]: string }) =>
      | {
          readonly [part: string]: string
        }
      | undefined
  }
  /**
   * What the machine refuses of what a sign-in or a named source chose
   * (`FakeMethod.chooses`, `namedChooses`), as the plugin refuses a gcloud
   * configuration set up for another account than the credentials': a refusal
   * of its own kind, before the pins and requirements are checked. A `detect`
   * goes on to its next source, and answers the refusal, led by "Credentials
   * were found but can't be used: ", only if none finds a login.
   */
  readonly choiceRefusal?: (
    chosen: { readonly [part: string]: string },
    environment: { readonly [name: string]: string },
  ) => { readonly kind: Wire.ErrorKind; readonly message: string } | undefined
  /**
   * What the plugin says of a target whose `read` was refused: the words of
   * the identity's `warning` while it is selected, and of the `pinned`
   * refusal a pin that names it gets. Absent: a read is never refused.
   */
  readonly refusedRead?: {
    readonly warning: (refused: RefusedRead) => string
    readonly pinned: (refused: RefusedRead) => string
  }
  readonly requirements: ReadonlyArray<Wire.RequirementKind>
  /**
   * Each scope a block requires is split on white space (Unicode's, as Rust's
   * `split_whitespace`), as the Google plugin does: an entry can name several
   * scopes, and one of only white space names none.
   */
  readonly splitsScopes?: true
  readonly logins: ReadonlyArray<FakeLogin>
  /** Whether `env` names a credentials file it writes in the state directory, owner-only. */
  readonly file?: boolean
  /** Errors to answer instead of a result, by method name: any kind, one the app does not know included. */
  readonly refuse?: { readonly [method: string]: PluginRefusal }
  readonly faults?: ReadonlyArray<FakeFault>
}

/** A script with every part a provider has: three methods, two levels, a named source, expiry. */
export const FAKE_SCRIPT: FakeScript = {
  prefix: "FAKE",
  methods: [
    {
      name: "token",
      label: "Token",
      fields: [{ name: "token", label: "Token", required: true, secret: true }],
    },
    {
      name: "browser",
      label: "Browser",
      fields: [],
      prompts: ["openUrl", "waiting"],
      signsInAs: "fake-browser-token-0001",
    },
    {
      name: "device",
      label: "Device code",
      fields: [
        {
          name: "region",
          label: "Region",
          required: false,
          secret: false,
          choices: [
            { value: "north", label: "North" },
            { value: "south", label: "South" },
          ],
        },
      ],
      prompts: ["showCode"],
      waitMillis: "untilLimit",
      signsInAs: "fake-browser-token-0001",
    },
  ],
  levels: [
    { name: "account", label: "Account", chosen: "afterSignIn" },
    { name: "role", label: "Role", chosen: "afterSignIn", optional: true },
  ],
  targets: {
    account: [
      { id: "111111111111", name: "Production" },
      { id: "222222222222", name: "Staging" },
    ],
    role: [
      { id: "Admin", name: "Admin", parent: "111111111111" },
      { id: "ReadOnly", name: "Read only", parent: "111111111111" },
      { id: "Admin", name: "Admin", parent: "222222222222" },
    ],
  },
  named: { cli: "fake-cli-token-0001" },
  requirements: ["scopes"],
  logins: [
    {
      token: "fake-token-0001-secret",
      principal: "fake-user@example.com",
      kind: "user",
      scopes: ["read"],
      lifetimeMillis: 60 * 60_000,
      refreshable: true,
    },
    {
      token: "fake-browser-token-0001",
      principal: "fake-browser@example.com",
      kind: "user",
      access: { account: ["111111111111"] },
      scopes: ["read", "write"],
    },
    {
      token: "fake-cli-token-0001",
      principal: "fake-cli@example.com",
      kind: "user",
      access: { account: ["222222222222"] },
    },
    {
      token: "fake-expired-token-0001",
      principal: "fake-expired@example.com",
      kind: "user",
      expired: true,
    },
    {
      // A second past the refresh window, so the contract suite's refresh case waits a second.
      token: "fake-refresh-token-0001",
      principal: "fake-refresh@example.com",
      kind: "user",
      lifetimeMillis: EXPIRY_WARNING_MILLIS + 1_000,
      refreshable: true,
    },
  ],
  file: true,
}

/** The names `env` gives a part's value under: `FAKE_TOKEN`, `FAKE_ACCOUNT`; none for a part `names` leaves out. */
export const fakeName = (
  script: Pick<FakeScript, "prefix" | "names">,
  part: string,
): ReadonlyArray<string> => {
  if (script.names === undefined) return [`${script.prefix}_${part.toUpperCase()}`]
  const named = Object.hasOwn(script.names, part) ? script.names[part] : undefined
  return named === undefined ? [] : typeof named === "string" ? [named] : named
}

/** Every name the fake may set: its `configure`'s `names`. */
export const fakeNames = (
  script: Pick<
    FakeScript,
    "prefix" | "names" | "levels" | "settings" | "file" | "fieldNames" | "tokenVariable"
  >,
) => [
  ...(script.names === undefined
    ? [
        "token",
        ...script.levels.map((level) => level.name),
        ...Object.keys(script.settings ?? {}),
        ...(script.file === true ? ["credentialsFile"] : []),
      ].flatMap((part) => fakeName(script, part))
    : Object.values(script.names).flat()),
  ...Object.values(script.fieldNames ?? {}).flat(),
  ...(script.tokenVariable === undefined ? [] : [script.tokenVariable]),
]

/** The file `env` names, in the state directory. */
const CREDENTIALS_FILE = "credentials.json"
/** Owner only: what the real plugins write a credential file with. */
const FILE_MODE = 0o600
/** A plugin answers `timedOut` this long before its method's limit, as the contract asks. */
const ANSWER_BEFORE_LIMIT_MILLIS = 1_000

interface SignedIn {
  readonly login: FakeLogin
  readonly method: string
  readonly selected: Map<string, Wire.Target | null>
  /** What the sign-in held in each field `fieldNames` names, by field, empty ones too: none for a detected login. */
  readonly fields: ReadonlyMap<string, string>
  /** The warnings the sign-in itself gave, as a setting that is gone (`FakeMethod.staleSetting`). */
  readonly notes: ReadonlyArray<string>
  /**
   * What the source a login was found in held: each of the script's `parts`,
   * and when its credential expires, if the script `readsExpiry`. None for a
   * sign-in.
   */
  readonly read?: {
    readonly parts: ReadonlyMap<string, string>
    readonly expiresAt?: number
  }
  /** What the sign-in method, or the named source the login was found in, chose: by part. */
  readonly chosen?: { readonly [part: string]: string }
  issuedAt: number
}

interface Configured {
  readonly script: FakeScript
  readonly stateDir: string
  readonly limits: { readonly [method: string]: number }
  /** Each setting the script lists that `configure` gave, with its value. */
  readonly settings: ReadonlyArray<readonly [setting: string, value: string]>
  /** Every setting `configure` gave, by name, as it gave it. */
  readonly given: { readonly [setting: string]: string }
}

/** `method`'s fields, with the choices its machine gives some of them in `environment`. */
const choicesOf = (method: FakeMethod, environment: { readonly [name: string]: string }) => {
  const given = method.choices?.(environment) ?? {}
  return method.fields.map((field) => {
    const choices = Object.hasOwn(given, field.name) ? given[field.name] : undefined
    return choices === undefined ? field : { ...field, choices }
  })
}

/** What `configure` says of why `method` cannot be used: its own reason, or the environment's. */
const unavailabilityOf = (method: FakeMethod, environment: { readonly [name: string]: string }) => {
  if (method.unavailable !== undefined) return { unavailable: method.unavailable }
  const why =
    method.unavailableWithoutEnvironment === true ? method.refusal?.({}, environment) : undefined
  return why === undefined
    ? {}
    : { unavailable: { kind: "notConfigured", message: why } satisfies FakeMethod["unavailable"] }
}

const refusal = (kind: Wire.ErrorKind, message: string, data?: PluginRefusal["data"]) =>
  Effect.fail<PluginRefusal>(data === undefined ? { kind, message } : { kind, message, data })

const invalid = (message: string) => refusal("invalidParams", message)

/** Decodes `params`, or answers `invalidParams` naming no value: one could be a secret. */
const decodeParams = <T>(schema: Schema.Codec<T, unknown>, params: unknown, method: string) =>
  Effect.mapError(Schema.decodeUnknownEffect(schema)(params), () => ({
    kind: "invalidParams",
    message: `The params of ${method} do not match its schema.`,
  }))

/**
 * The fake plugin. `scriptOf` reads the script from `configure`'s
 * settings, or ignores them; it returns a message when they name none.
 * `environment` is its process's, where an `env` source finds a token.
 */
export const fakeCredentialPlugin =
  (
    scriptOf: (settings: { readonly [name: string]: string }) => FakeScript | string,
  ): PluginFactory<FileSystem> =>
  (environment) =>
    Effect.sync((): PluginHandler<FileSystem> => {
      let configured: Configured | undefined
      let signedIn: SignedIn | undefined

      const faulty = (fault: FakeFault) => configured?.script.faults?.includes(fault) === true

      const configure = (params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.ConfigureParams, params, "configure")
          if (wire.protocolVersion !== PROTOCOL_VERSION)
            return yield* refusal(
              "unsupportedProtocolVersion",
              `The fake speaks protocol ${PROTOCOL_VERSION} only.`,
            )
          if (!path.isAbsolute(wire.stateDir))
            return yield* invalid("stateDir is not an absolute path.")
          const script = scriptOf(wire.settings ?? {})
          if (typeof script === "string") return yield* invalid(script)
          const unaccepted = script.settingChecks?.(wire.settings ?? {})
          if (unaccepted !== undefined) return yield* invalid(unaccepted)
          const takes = script.settings ?? {}
          const settings = Object.entries(wire.settings ?? {}).filter(
            ([setting]) =>
              Object.hasOwn(takes, setting) ||
              (script.names !== undefined && Object.hasOwn(script.names, setting)),
          )
          const refused = settings.find(
            ([setting, value]) => Object.hasOwn(takes, setting) && !takes[setting]?.includes(value),
          )
          if (refused !== undefined)
            return yield* invalid(
              `settings.${refused[0]} is none of ${takes[refused[0]]?.join(", ")}.`,
            )
          configured = {
            script,
            stateDir: wire.stateDir,
            limits: wire.callTimeoutsMillis,
            settings,
            given: wire.settings ?? {},
          }
          return {
            methods: script.methods.map((method) => ({
              name: method.name,
              label: method.label,
              fields: choicesOf(method, environment),
              ...(method.oneOf === undefined ? {} : { oneOf: method.oneOf }),
              ...unavailabilityOf(method, environment),
            })),
            levels: script.levels,
            sources: Object.keys(script.named ?? {}),
            requirements: script.requirements,
            names: fakeNames(script),
            protocolVersion: PROTOCOL_VERSION,
            driverVersion: "0.0.0-fake",
          } satisfies Wire.ConfigureResult
        })

      /** What the plugin refuses of the pins and requirements: `invalidParams` with its words. */
      const checkConstraints = (
        script: FakeScript,
        call: "detect" | "signIn",
        pins: Wire.Pins,
        requirements: ReadonlyArray<Wire.Requirement>,
      ) =>
        Effect.gen(function* () {
          if (script.constraintsCheck !== undefined) {
            const refused = script.constraintsCheck(call, pins, requirements)
            if (refused !== undefined) return yield* invalid(refused)
            return
          }
          for (const level of Object.keys(pins))
            if (!script.levels.some((declared) => declared.name === level))
              return yield* invalid(`The fake has no level ${level}.`)
          for (const requirement of requirements)
            if (!script.requirements.includes(requirement.kind))
              return yield* invalid(`The fake checks no ${requirement.kind}.`)
        })

      /** The login's access against the pins and requirements: `pinMismatch`, `requirementNotMet`. */
      const accept = (
        script: FakeScript,
        login: FakeLogin,
        pins: Wire.Pins,
        requirements: ReadonlyArray<Wire.Requirement>,
      ) =>
        Effect.gen(function* () {
          if (login.expired === true)
            return yield* refusal("expired", "The login has expired: sign in again.")
          for (const [level, id] of Object.entries(pins))
            if (!mayReach(script, login, level, id))
              return yield* refusal("pinMismatch", `The login cannot reach ${level} ${id}.`)
          for (const [level, id] of Object.entries(pins)) {
            const comes = login.targets?.[level]
            if (comes === null) return yield* refusal("pinMismatch", `The login has no ${level}.`)
            if (comes !== undefined && comes !== id)
              return yield* refusal("pinMismatch", `The login comes with ${level} ${comes}.`)
          }
          const unmet = requirements.flatMap((requirement): Array<Wire.Requirement> => {
            if (requirement.kind === "scopes") {
              const wanted =
                script.splitsScopes === true
                  ? requirement.scopes.flatMap((entry) =>
                      entry.split(WHITE_SPACE_RUN).filter(Boolean),
                    )
                  : requirement.scopes
              const missing = wanted.filter((scope) => !login.scopes?.includes(scope))
              return missing.length === 0 ? [] : [{ kind: "scopes", scopes: missing }]
            }
            const missing = requirement.roles.filter((role) => !login.roles?.includes(role.role))
            return missing.length === 0 ? [] : [{ kind: "roles", roles: missing }]
          })
          if (unmet.length > 0)
            return yield* refusal("requirementNotMet", "The login lacks what the block requires.", {
              unmet,
            })
          for (const [level, id] of Object.entries(pins))
            if (script.refusedRead !== undefined && isRefused(script, level, id))
              return yield* refusal(
                "pinMismatch",
                script.refusedRead.pinned({ principal: login.principal, level, id }),
              )
          const selected = new Map<string, Wire.Target | null>()
          for (const [level, id] of Object.entries({ ...login.targets, ...pins })) {
            if (id === null) {
              selected.set(level, null)
              continue
            }
            const target = targetOf(script, level, id)
            if (target !== undefined) selected.set(level, target)
          }
          return selected
        })

      const signInWith = (
        login: FakeLogin,
        method: string,
        selected: Map<string, Wire.Target | null>,
        fields: ReadonlyMap<string, string> = new Map(),
        notes: ReadonlyArray<string> = [],
        read?: SignedIn["read"],
        chosen?: SignedIn["chosen"],
      ) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          signedIn = {
            login,
            method,
            selected,
            fields,
            notes,
            issuedAt: now,
            ...(read === undefined ? {} : { read }),
            ...(chosen === undefined ? {} : { chosen }),
          }
          return signedIn
        })

      /** The warning for each selected target the plugin's read of was refused. */
      const warningsOf = (state: SignedIn) => {
        const script = configured?.script
        const refused = script?.refusedRead
        const own = state.notes.map((message) => ({ message }))
        if (script === undefined || refused === undefined) return own
        return [
          ...own,
          ...[...state.selected].flatMap(([level, target]) =>
            target !== null && isRefused(script, level, target.id)
              ? [
                  {
                    message: refused.warning({
                      principal: state.login.principal,
                      level,
                      id: target.id,
                    }),
                  },
                ]
              : [],
          ),
        ]
      }

      const identityOf = (state: SignedIn) => {
        const warnings = warningsOf(state)
        return {
          principal: faulty("secretInIdentity") ? state.login.token : state.login.principal,
          kind: state.login.kind,
          method: state.method,
          targets: Object.fromEntries(state.selected),
          ...Option.match(expiryOf(state), {
            onNone: () => ({}),
            onSome: (expiresAt) => ({ expiresAt: new Date(expiresAt).toISOString() }),
          }),
          ...(warnings.length === 0 ? {} : { warnings }),
        }
      }

      const loginOf = (script: FakeScript, token: string) =>
        script.logins.find((login) => login.token === token)

      /**
       * The token an `env` source finds: in the variable named for it, or
       * in the file `<that name>_FILE` names, as a web identity token file
       * is, its last newline dropped. A variable naming no file it can read
       * is refused.
       */
      const fromEnv = (name: string, trim: boolean) =>
        Effect.gen(function* () {
          const held = environment[name]
          const token = held === undefined || !trim ? held : trimLikeRust(held)
          if (token !== undefined && token !== "") return { token, method: "env" }
          const file = environment[`${name}_FILE`]
          if (file === undefined) return { token: undefined, method: "env" }
          const files = yield* FileSystem
          const text = yield* files.readFile(file).pipe(
            Effect.mapError(() => ({
              kind: "accessDenied",
              message: `The token file ${name}_FILE names cannot be read.`,
            })),
          )
          return { token: text.replace(/\r?\n$/, ""), method: "tokenFile" }
        })

      /**
       * The token a `values` source holds: under the token's name, or else in
       * the credentials file `env` wrote, whose path it holds, as the plugin
       * finds its own login again. A file it can't read holds none.
       */
      const tokenInValues = (
        script: FakeScript,
        tokenName: string | undefined,
        values: { readonly [name: string]: string },
      ) =>
        Effect.gen(function* () {
          const raw = tokenName === undefined ? undefined : values[tokenName]
          const token = raw === undefined || script.trimmedFields !== true ? raw : trimLikeRust(raw)
          if (token !== undefined && token !== "") return token
          const file = fakeName(script, "credentialsFile")
            .map((name) => (Object.hasOwn(values, name) ? values[name] : undefined))
            .find((value) => value !== undefined)
          if (file === undefined) return undefined
          const files = yield* FileSystem
          const text = yield* Effect.orElseSucceed(files.readFile(file), () => "")
          try {
            const held: unknown = JSON.parse(text)
            return typeof held === "object" &&
              held !== null &&
              "token" in held &&
              typeof held.token === "string"
              ? held.token
              : undefined
          } catch {
            return undefined
          }
        })

      const detect = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.DetectParams, params, "detect")
          yield* checkConstraints(script, "detect", wire.pins, wire.requirements)
          const unreadable = script.sourcesCheck?.(wire.sources)
          if (unreadable !== undefined) return yield* invalid(unreadable)
          // A script that names no token value has none to find.
          const tokenNames = [
            script.tokenVariable ?? fakeName(script, "token")[0],
            ...(script.moreTokenVariables ?? []),
          ].filter((name): name is string => name !== undefined)
          const trim = script.trimmedFields === true
          let unreadableRegion: string | undefined
          const failures: Array<{ readonly kind: Wire.ErrorKind; readonly message: string }> = []
          for (const source of wire.sources) {
            const named = script.named ?? {}
            if (source.kind === "named" && !Object.hasOwn(named, source.name))
              return yield* invalid(`The fake names no source ${source.name}.`)
            // The first variable that holds a login the fake knows, else the first set.
            const held =
              source.kind === "env"
                ? yield* Effect.forEach(tokenNames, (name) =>
                    Effect.map(fromEnv(`${source.prefix ?? ""}${name}`, trim), (found) => ({
                      ...found,
                      source: "env",
                    })),
                  )
                : source.kind === "values"
                  ? yield* Effect.forEach(tokenNames, (name) =>
                      Effect.map(tokenInValues(script, name, source.values), (token) => ({
                        token,
                        source: source.from,
                        method: source.from,
                      })),
                    )
                  : [{ token: named[source.name], source: source.name, method: source.name }]
            const set = held.filter((candidate) => candidate.token !== undefined)
            const found = set.find(
              (candidate) => loginOf(script, candidate.token ?? "") !== undefined,
            ) ??
              set[0] ?? { token: undefined, source: "env", method: "env" }
            if (found.token === undefined) continue
            const read = readSource(script, source, environment)
            if (read === undefined) continue
            if (read.unreadable !== undefined) {
              unreadableRegion ??= read.unreadable
              continue
            }
            const login = loginOf(script, found.token)
            if (login === undefined)
              return yield* refusal(
                "accessDenied",
                `The token in ${found.source} is not one the fake knows.`,
              )
            const chosen =
              source.kind === "named" && Object.hasOwn(script.namedChooses ?? {}, source.name)
                ? script.namedChooses?.[source.name]?.(environment)
                : {}
            if (chosen === undefined) continue
            const unusable = script.choiceRefusal?.(chosen, environment)
            if (unusable !== undefined) {
              failures.push(unusable)
              continue
            }
            const selected = yield* accept(script, login, wire.pins, wire.requirements)
            const state = yield* signInWith(
              login,
              found.method,
              selected,
              read.fields,
              [],
              {
                parts: read.parts,
                ...(read.expiresAt === undefined ? {} : { expiresAt: read.expiresAt }),
              },
              chosen,
            )
            return { found: true, identity: identityOf(state), source: found.source }
          }
          const [first] = failures
          if (first !== undefined)
            return yield* refusal(
              first.kind,
              `Credentials were found but can't be used: ${failures.map(({ message }) => message).join("; ")}`,
            )
          if (unreadableRegion !== undefined) return yield* invalid(unreadableRegion)
          return { found: false }
        })

      const signIn = (
        script: FakeScript,
        limits: Configured["limits"],
        params: unknown,
        notify: Parameters<PluginHandler["answer"]>[2],
      ) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.SignInParams, params, "signIn")
          const method = script.methods.find((offered) => offered.name === wire.method)
          if (method === undefined) return yield* invalid(`The fake has no method ${wire.method}.`)
          yield* checkConstraints(script, "signIn", wire.pins, wire.requirements)
          if (method.unavailable !== undefined)
            return yield* refusal(method.unavailable.kind, method.unavailable.message)
          const known = method.fields.map((field) => field.name)
          const fields = script.trimmedFields === true ? trimmedFieldsOf(wire.fields) : wire.fields
          const unknown = Object.keys(wire.fields)
            .filter((name) => !known.includes(name))
            .map(shownName)
            .sort()
          const missing = method.fields
            .filter((field) => field.required && (fields[field.name] ?? "") === "")
            .map((field) => field.name)
          const problems = script.fieldProblems?.({
            method: method.name,
            fields,
            unknown,
            known,
            missing,
          })
          if (problems !== undefined) return yield* invalid(problems)
          const lacked = Object.keys(wire.fields).find((name) => !known.includes(name))
          if (lacked !== undefined) return yield* invalid(`${method.name} has no field ${lacked}.`)
          for (const field of method.fields) {
            const value = fields[field.name]
            if (field.required && (value === undefined || value === ""))
              return yield* invalid(`${field.label} is required.`)
            const check = Object.hasOwn(script.fieldChecks ?? {}, field.name)
              ? script.fieldChecks?.[field.name]
              : undefined
            const refused = value === undefined || value === "" ? undefined : check?.(value)
            if (refused !== undefined) return yield* invalid(refused)
          }
          for (const field of method.fields) {
            const value = fields[field.name]
            if (value !== undefined && field.choices !== undefined)
              if (!field.choices.some((choice) => choice.value === value))
                return yield* invalid(
                  script.notAChoice?.({
                    method: method.name,
                    field: field.name,
                    value,
                    choices: field.choices.map((choice) => choice.value),
                  }) ?? `${field.label} is not one of its choices.`,
                )
          }
          for (const group of method.oneOf ?? []) {
            const filled = group.filter((name) => (fields[name] ?? "") !== "")
            if (filled.length !== 1)
              return yield* invalid(
                method.oneOfWords?.(group, filled) ?? `Give exactly one of ${group.join(", ")}.`,
              )
          }
          const unaccepted = method.refusal?.(
            Object.fromEntries(Object.entries(fields).filter(([, text]) => text !== "")),
            environment,
          )
          if (unaccepted !== undefined) return yield* invalid(unaccepted)

          const chosen = method.chooses?.(fields, environment)
          const unusable = script.choiceRefusal?.(chosen ?? {}, environment)
          if (unusable !== undefined) return yield* refusal(unusable.kind, unusable.message)
          const gone = staleOf(method, fields, environment)
          const token = gone === undefined ? tokenOf(method, fields) : gone.signsInAs
          for (const kind of method.prompts ?? []) {
            const code = faulty("secretInPrompt") ? token : "FAKE-CODE"
            yield* notify(
              "signIn.prompt",
              kind === "openUrl"
                ? { kind, url: "https://fake.invalid/device", code }
                : kind === "showCode"
                  ? { kind, code }
                  : { kind },
            )
          }
          const budget = (limits["signIn"] ?? Number.POSITIVE_INFINITY) - ANSWER_BEFORE_LIMIT_MILLIS
          const wait = method.waitMillis === "untilLimit" ? budget : (method.waitMillis ?? 0)
          if (wait > 0) yield* Effect.sleep(Math.min(wait, budget))
          if (wait >= budget)
            return yield* refusal("timedOut", "Nobody finished the sign-in in time.")

          const login = loginOf(script, token)
          if (login === undefined)
            return yield* refusal(
              "accessDenied",
              faulty("secretInError")
                ? `The token ${token} is not one the fake knows.`
                : "The token is not one the fake knows.",
            )
          const selected = yield* accept(script, login, wire.pins, wire.requirements)
          const held = new Map(
            method.fields.flatMap(({ name, secret }) =>
              secret ||
              !Object.hasOwn(fields, name) ||
              !Object.hasOwn(script.fieldNames ?? {}, name)
                ? []
                : [[name, fields[name] ?? ""] as const],
            ),
          )
          return identityOf(
            yield* signInWith(
              login,
              method.name,
              selected,
              held,
              gone === undefined ? [] : [gone.warning],
              undefined,
              chosen,
            ),
          )
        })

      const targets = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.TargetsParams, params, "targets")
          const level = script.levels.find((declared) => declared.name === wire.level)
          if (level === undefined) return yield* invalid(`The fake has no level ${wire.level}.`)
          if (level.chosen === "afterSignIn" && signedIn === undefined)
            return yield* refusal("notSignedIn", "Sign in first.")
          const login = signedIn?.login
          if (login?.fixedTargets === true)
            return yield* invalid(
              `There is no ${level.label} to choose for these credentials: their targets are fixed.`,
            )
          return {
            targets: (script.targets[level.name] ?? [])
              .filter((target) => target.unlisted !== true)
              .filter((target) => wire.parent === undefined || target.parent === wire.parent)
              .filter(
                (target) => login === undefined || mayReach(script, login, level.name, target.id),
              )
              .map(({ id, name }) => ({ id, name })),
          }
        })

      const select = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.SelectParams, params, "select")
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", "Sign in first.")
          if (state.login.fixedTargets === true)
            return yield* invalid(
              "There is nothing to select for these credentials: their targets are fixed.",
            )
          for (const [name, id] of Object.entries(wire.targets)) {
            const level = script.levels.find((declared) => declared.name === name)
            if (level === undefined) return yield* invalid(`The fake has no level ${name}.`)
            if (id === null) {
              if (level.optional !== true) return yield* invalid(`Choose a ${level.label}.`)
              state.selected.set(name, null)
              continue
            }
            const target = targetOf(script, name, id)
            if (target === undefined || !mayReach(script, state.login, name, id))
              return yield* invalid(`${id} is not a ${level.label} the login can choose.`)
            state.selected.set(name, target)
          }
          return identityOf(state)
        })

      const env = (config: Configured) =>
        Effect.gen(function* () {
          const { script, stateDir } = config
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", "Sign in first.")
          const now = yield* Clock.currentTimeMillis
          const expiry = expiryOf(state)
          // The contract refreshes a credential that expires within the engine's warning window.
          if (Option.isSome(expiry) && expiry.value - now <= EXPIRY_WARNING_MILLIS) {
            if (state.login.refreshable === true) state.issuedAt = now
            else if (now >= expiry.value)
              return yield* refusal("expired", "The credential has expired: sign in again.")
          }
          const values: Array<Wire.EnvValue> = []
          for (const name of fakeName(script, "token"))
            values.push({
              name,
              value: state.login.token,
              sensitive: !faulty("secretNotSensitive"),
              to: ["env"],
              file: false,
            })
          if (state.login.bearer === true)
            for (const name of fakeName(script, "accessToken"))
              values.push({
                name,
                value: state.login.token,
                sensitive: !faulty("secretNotSensitive"),
                to: ["env"],
                file: false,
              })
          for (const [level, target] of state.selected)
            if (target !== null)
              for (const name of fakeName(script, level))
                values.push({
                  name,
                  value: target.id,
                  sensitive: false,
                  to: ["env", "output"],
                  file: false,
                })
          for (const [setting, value] of config.settings)
            for (const name of fakeName(script, setting))
              values.push({ name, value, sensitive: false, to: ["env", "output"], file: false })
          // As the plugin gives the account, and the type of credential, only when the script names them.
          if (script.names !== undefined) {
            for (const name of fakeName(script, "principal"))
              values.push({
                name,
                value: state.login.principal,
                sensitive: false,
                to: ["env", "output"],
                file: false,
              })
            if (state.login.authType !== undefined)
              for (const name of fakeName(script, "authType"))
                values.push({
                  name,
                  value: state.login.authType,
                  sensitive: false,
                  to: ["output"],
                  file: false,
                })
          }
          for (const [field, named] of Object.entries(script.fieldNames ?? {})) {
            const value = fieldValueOf(config, state, field)
            if (value !== undefined)
              for (const name of typeof named === "string" ? [named] : named)
                values.push({ name, value, sensitive: false, to: ["env", "output"], file: false })
          }
          if (script.names !== undefined) {
            for (const [part, spec] of Object.entries(script.parts ?? {})) {
              const value =
                state.read?.parts.get(part) ??
                state.chosen?.[part] ??
                (state.read === undefined ? state.login.values?.[part] : undefined)
              if (value !== undefined)
                for (const name of fakeName(script, part))
                  values.push({
                    name,
                    value,
                    sensitive: spec.sensitive === true,
                    to: [...(spec.to ?? ["env", "output"])],
                    file: false,
                  })
            }
            const expiresAt = expiryOf(state)
            if (Option.isSome(expiresAt))
              for (const name of fakeName(script, "expiresAt"))
                values.push({
                  name,
                  value: rfc3339(expiresAt.value),
                  sensitive: false,
                  to: ["env", "output"],
                  file: false,
                })
          }
          const fileNames = fakeName(script, "credentialsFile")
          if (script.file === true && fileNames.length > 0 && state.login.bearer !== true) {
            const file = faulty("fileOutsideStateDir")
              ? path.join(path.dirname(stateDir), CREDENTIALS_FILE)
              : path.join(stateDir, CREDENTIALS_FILE)
            const files = yield* FileSystem
            yield* files.rm(file, { force: true }).pipe(
              Effect.andThen(
                files.writeFile(file, JSON.stringify({ token: state.login.token }), {
                  mode: faulty("fileReadableByOthers") ? 0o644 : FILE_MODE,
                }),
              ),
              Effect.mapError(() => ({
                kind: "internal",
                message: "The credentials file could not be written.",
              })),
            )
            for (const name of fileNames)
              values.push({ name, value: file, sensitive: false, to: ["env"], file: true })
          }
          if (faulty("undeclaredName"))
            values.push({
              name: `${script.prefix}_UNDECLARED`,
              value: "x",
              sensitive: false,
              to: ["env"],
              file: false,
            })
          return {
            values,
            ...Option.match(expiryOf(state), {
              onNone: () => ({}),
              onSome: (expiresAt) => ({ expiresAt: new Date(expiresAt).toISOString() }),
            }),
          } satisfies Wire.EnvResult
        })

      const signOut = (config: Configured) =>
        Effect.gen(function* () {
          signedIn = undefined
          const files = yield* FileSystem
          yield* files.rm(path.join(config.stateDir, CREDENTIALS_FILE), { force: true }).pipe(
            Effect.mapError(() => ({
              kind: "internal",
              message: "The credentials file could not be deleted.",
            })),
          )
          return {}
        })

      return {
        answer: (method, params, notify) =>
          Effect.gen(function* () {
            const refused = configured?.script.refuse?.[method]
            if (refused !== undefined) return yield* Effect.fail(refused)
            if (method === "configure") return yield* configure(params)
            const config = configured
            if (config === undefined)
              return yield* refusal("notConfigured", "Call configure first.")
            switch (method) {
              case "detect":
                return yield* detect(config.script, params)
              case "signIn":
                return yield* signIn(config.script, config.limits, params, notify)
              case "targets":
                return yield* targets(config.script, params)
              case "select":
                return yield* select(config.script, params)
              case "env":
                return yield* env(config)
              case "signOut":
                return yield* signOut(config)
              default:
                return yield* invalid(`The fake has no method ${method}.`)
            }
          }),
      }
    })

const WHITE_SPACE_RUN = /\p{White_Space}+/u

/**
 * What a source holds beside a login's token, as the plugin reads it: none when it lacks a
 * required part (it holds no login); else the parts it holds, the region it
 * holds as the sign-in field it stands for, and why the plugin refuses that
 * region, if it does. A `named` source holds nothing beside its login.
 */
const readSource = (
  script: FakeScript,
  source: Wire.Source,
  environment: { readonly [name: string]: string },
):
  | {
      readonly parts: ReadonlyMap<string, string>
      readonly fields: ReadonlyMap<string, string>
      readonly expiresAt?: number
      readonly unreadable?: string
    }
  | undefined => {
  if (source.kind === "named") return { parts: new Map(), fields: new Map() }
  const prefix = source.kind === "env" ? (source.prefix ?? "") : ""
  const holds = (name: string): string | undefined => {
    const held = source.kind === "env" ? environment[`${prefix}${name}`] : source.values[name]
    const value = held === undefined || script.trimmedFields !== true ? held : trimLikeRust(held)
    return value === undefined || value === "" ? undefined : value
  }
  const parts = new Map<string, string>()
  for (const [part, spec] of Object.entries(script.parts ?? {})) {
    const name = fakeName(script, part)[0]
    const value = name === undefined ? undefined : holds(name)
    if (value !== undefined) parts.set(part, value)
    else if (spec.required === true) return undefined
  }
  const dated =
    script.readsExpiry === true ? holds(fakeName(script, "expiresAt")[0] ?? "") : undefined
  const expiresAt = dated !== undefined && RFC_3339.test(dated) ? Date.parse(dated) : Number.NaN
  const read = { parts, ...(Number.isNaN(expiresAt) ? {} : { expiresAt }) }
  const region = script.sourceRegion
  if (region === undefined) return { ...read, fields: new Map() }
  const variable = (source.kind === "env" ? region.env : region.values).find(
    (name) => holds(name) !== undefined,
  )
  const value = variable === undefined ? undefined : holds(variable)
  if (variable === undefined || value === undefined) return { ...read, fields: new Map() }
  const unreadable = region.refusal(`${prefix}${variable}`, value)
  return {
    ...read,
    fields: new Map([[region.field, value]]),
    ...(unreadable === undefined ? {} : { unreadable }),
  }
}

/** `millis` as the plugins write a date and time: UTC, and only the fraction of a second it needs. */
const rfc3339 = (millis: number): string =>
  new Date(millis)
    .toISOString()
    .replace(/\.000Z$/, "Z")
    .replace(/(\.\d*[1-9])0+Z$/, "$1Z")

/** A date and time as RFC 3339 writes it: `T`, seconds, optional fraction, and `Z` or an offset. */
const RFC_3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/

/**
 * What a run gets under the names of sign-in field `field`: what the sign-in
 * typed in it, or else what `FakeScript.fieldDefaults` gives: the setting of
 * the field's own name, read as `trimmedFields` says, else the default's
 * `otherwise`.
 */
const fieldValueOf = (config: Configured, state: SignedIn, field: string): string | undefined => {
  const typed = state.fields.get(field)
  if (typed !== undefined && typed !== "") return typed
  const defaults = config.script.fieldDefaults
  const fallback =
    defaults !== undefined && Object.hasOwn(defaults, field) ? defaults[field] : undefined
  if (fallback === undefined || (typed === "" && fallback.emptyAsksForNone === true))
    return undefined
  const given = Object.hasOwn(config.given, field) ? config.given[field] : undefined
  const setting =
    given === undefined || config.script.trimmedFields !== true ? given : trimLikeRust(given)
  return setting === undefined || setting === "" ? fallback.otherwise : setting
}

/**
 * `name` as the plugins' `shown_name` lets an error show it: a name of at most
 * 64 bytes made of letters, digits and underscores, which the empty name is,
 * and any other as a placeholder, as it could be pasted material.
 */
export const shownName = (name: string): string =>
  /^\w{0,64}$/.test(name) ? name : "(a name that is not an identifier)"

/** A sign-in's fields as a plugin that trims them reads them (`FakeScript.trimmedFields`). */
const trimmedFieldsOf = (fields: { readonly [name: string]: string }) =>
  Object.fromEntries(Object.entries(fields).map(([name, text]) => [name, trimLikeRust(text)]))

/**
 * What a setting the machine holds that names what it lacks gives the
 * sign-in (`FakeMethod.staleSetting`): the login it signs in as instead, and
 * the warning, or none when the setting is absent, names what exists, or the
 * sign-in names its own in the field.
 */
const staleOf = (
  method: FakeMethod,
  fields: { readonly [name: string]: string },
  environment: { readonly [name: string]: string },
): { readonly signsInAs: string; readonly warning: string } | undefined => {
  const stale = method.staleSetting
  const named = stale === undefined ? undefined : trimLikeRust(environment[stale.variable] ?? "")
  return stale === undefined ||
    named === undefined ||
    named === "" ||
    (fields[stale.field] ?? "") !== "" ||
    stale.exists.includes(named)
    ? undefined
    : { signsInAs: stale.signsInAs, warning: stale.warning(named) }
}

/**
 * The token a sign-in with `method` gives: the one its token field holds,
 * or the one of its token fields that is filled, else the one it signs in
 * as. An empty field holds none.
 */
const tokenOf = (method: FakeMethod, fields: { readonly [name: string]: string }): string => {
  const names =
    typeof method.tokenField === "string" ? [method.tokenField] : (method.tokenField ?? ["token"])
  return (
    names.map((name) => fields[name] ?? "").find((value) => value !== "") ?? method.signsInAs ?? ""
  )
}

/**
 * When the credential expires, in epoch milliseconds: when its source says it
 * does, else by its login's lifetime, never without one.
 */
const expiryOf = (state: SignedIn): Option.Option<number> =>
  state.read?.expiresAt !== undefined ? Option.some(state.read.expiresAt) : lifetimeExpiryOf(state)

const lifetimeExpiryOf = (state: SignedIn): Option.Option<number> =>
  state.login.lifetimeMillis === undefined
    ? Option.none()
    : Option.some(state.issuedAt + state.login.lifetimeMillis)

const targetOf = (script: FakeScript, level: string, id: string): Wire.Target | undefined => {
  const found = script.targets[level]?.find((target) => target.id === id)
  return found === undefined ? undefined : { id: found.id, name: found.name }
}

/** Whether the plugin's read of target `id` at `level` is refused. */
const isRefused = (script: FakeScript, level: string, id: string): boolean =>
  script.targets[level]?.some((target) => target.id === id && target.read === "refused") === true

/** Whether `login` may select target `id` at `level`: one the level lists, and the login's access allows. */
const mayReach = (script: FakeScript, login: FakeLogin, level: string, id: string) =>
  targetOf(script, level, id) !== undefined && (login.access?.[level]?.includes(id) ?? true)

/**
 * `CredentialProviders` whose providers are the fake, run in memory behind
 * the credential client: each provider name in `scripts` answers from its
 * script, and any other name is not installed. The engine's tests use it,
 * and so can a dev mode with no binaries.
 */
export const fakeCredentialProviders = (scripts: {
  readonly [provider: string]: FakeScript
}): Layer.Layer<CredentialProviders, never, FileSystem> =>
  pluginCredentialProviders.pipe(
    Layer.provide(
      memoryPluginProcess(
        "runbooks/fake",
        Object.fromEntries(
          Object.entries(scripts).map(([name, script]) => [
            `credential/${name}`,
            fakeCredentialPlugin(() => script),
          ]),
        ),
      ),
    ),
  )
