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
 * `select` before a sign-in; `pinMismatch` for a login, or a `select`, that
 * leaves a pin of the sign-in, which the engine takes a provider's word on;
 * a credential that expires by `Clock`, so a
 * test moves it with `TestClock`, and that `env` refreshes within 5 minutes
 * of its expiry when it can be; a sign-in that waits for the person
 * answers `timedOut` a second before its method's limit; and `signOut`
 * deletes the file it wrote. A script can make any method answer any
 * error kind, one the app does not know included, and `faults` break the
 * secret rules on purpose, for the client's tests. A script may also read
 * what its machine holds from the environment (`machine`): the choices a
 * field lists, and what a sign-in's fields are refused for.
 *
 * Each fake still differs from its plugin, in the plugin's favour. The
 * differences all three share:
 * - An unknown sign-in method: the plugin lists its methods, the fake says
 *   it has no method.
 * - Params that fail the schema are refused in the words the plugin gives
 *   params it can't read. The plugin reads them with serde, which checks a
 *   reach id's length (256) and `targets.typed`'s (1024), and no other
 *   length or count the schema sets, so it answers some such calls in other
 *   words, or takes them.
 * - A requirement the login does not meet: the plugin names the scopes or
 *   roles it lacks, the fake says it lacks what the block requires.
 * - A value a refusal quotes is escaped as Rust's `{:?}` does, by the
 *   JavaScript runtime's Unicode tables, so a character Unicode added after
 *   the version they hold is escaped where Rust prints it (`rustDebug.ts`).
 * Each fake's own file lists the rest.
 */
import path from "node:path"
import { Clock, Effect, Layer, Option, Result, Schema } from "effect"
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
import { CredentialProviders, type ReachStatus } from "./provider.ts"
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
  /**
   * The sign-in field whose typed value a run gets as the part, as keys typed
   * in are what a run gets: for a method that has the field, the value typed
   * in it, or none when it was left out or empty; any other method's login has
   * its own (`FakeLogin.values`).
   */
  readonly typedIn?: string
  /** A setting of the part's own name, when the block gives one, is the part's value in place of what a source holds. */
  readonly settingWins?: true
  /** A run whose credential has none of it gets it empty, to these only: an output the variable lacks. */
  readonly emptyTo?: ReadonlyArray<"env" | "output">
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
  /**
   * The block's own region (the setting of the field's name) is used in place
   * of the one a source holds, as the Google plugin does. Absent: the source's
   * region is used, as the AWS plugin does.
   */
  readonly settingWins?: true
}

/** Why a path a sign-in names can't be read: no `~` to expand, not absolute, absent, no file, over its limit. */
export type FileProblem = "noHome" | "relative" | "missing" | "notAFile" | "tooLarge"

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
   * A field that names a file holding what the field `into` would: a key
   * file in place of a key. The plugin reads it, expanding a leading `~` to
   * the home directory (HOME, else USERPROFILE, when not blank), and the
   * sign-in goes on with the file's text, trimmed, as `into`'s value. Its
   * refusals are `refusal`'s words and kind, for each `FileProblem`, with the
   * path it shows.
   */
  readonly fileFields?: {
    readonly [field: string]: {
      readonly into: string
      readonly maxBytes: number
      readonly refusal: (found: { readonly path: string; readonly problem: FileProblem }) => {
        readonly kind: Wire.ErrorKind
        readonly message: string
      }
    }
  }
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
  /** Its display name: what `reach` and `interactionRequired` call it, and a list, with `domain`, as `optionName` says. */
  readonly name: string
  readonly parent?: string
  /**
   * What else names it, as a tenant's domain: `reach` and `signInTo` take it as they take
   * the id, and a list and an identity name it "<name> · <domain>".
   */
  readonly domain?: string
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

/**
 * What a plugin finds on the machine it runs on, which a script reads from
 * the plugin's environment: as the Google plugin lists gcloud's
 * configurations as the gcloud method's field's choices, and refuses a
 * configuration the machine lacks.
 */
export interface FakeMachine {
  /** By method, then field: the choices `configure` lists in place of the field's own. */
  readonly choices?: {
    readonly [method: string]: {
      readonly [field: string]: NonNullable<Wire.Field["choices"]>
    }
  }
  /**
   * What a sign-in's fields are refused for, before the field's own
   * checks: the machine's words, or none when it takes them.
   */
  readonly refuses?: (
    method: string,
    fields: { readonly [name: string]: string },
  ) => PluginRefusal | undefined
}

/** A source's login the plugin refused: its refusal, and the variable the credential was read from. */
export interface DetectFailure {
  readonly refusal: PluginRefusal
  readonly variable: string | undefined
}

const notSignedInWords = (script: FakeScript): string => script.notSignedInWords ?? "Sign in first."

/** The most ids a `reach` takes, as the plugin counts them. */
const MAX_REACH_IDS = 100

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
  /** Where `env` sends the token. Absent: the run's environment only. */
  readonly tokenTo?: ReadonlyArray<"env" | "output">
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
   * By level: the variables an `env` source holds a target's id in beside a
   * login, under its prefix, and a `values` source under the same names: the
   * first one set is read. The login found there comes with that target in
   * place of its own, behind a pin; one the script doesn't list is used under
   * its id as its name, as the Google plugin uses a project it can't read.
   */
  readonly sourceTargets?: { readonly [level: string]: ReadonlyArray<string> }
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
  /**
   * The words of the plugin's refusal of a `detect` whose every source that
   * held a login was refused, from the refusals in the order the sources gave
   * them: a plugin that names them all, as the Google plugin does. Absent: the
   * first, as it was given, as the AWS plugin answers.
   */
  readonly detectFailure?: (failures: ReadonlyArray<DetectFailure>) => PluginRefusal
  /** The words of the plugin's `notSignedIn`, for a call that needs a sign-in. Absent: "Sign in first." */
  readonly notSignedInWords?: string
  readonly sourcesCheck?: (sources: ReadonlyArray<Wire.Source>) => string | undefined
  /**
   * What the plugin finds on its machine, from its process's environment
   * (`FakeMachine`). A script that has none lists its fields' own choices
   * and refuses nothing for a value the machine lacks.
   */
  readonly machine?: (environment: { readonly [name: string]: string }) => FakeMachine
  readonly methods: ReadonlyArray<FakeMethod>
  readonly levels: ReadonlyArray<Wire.Level>
  /** The targets at each level, by level name. */
  readonly targets: { readonly [level: string]: ReadonlyArray<FakeTarget> }
  /**
   * The levels whose pin may be a target's name as well as its id, without
   * regard to case, as an Azure subscription's is. At any other level a name
   * is no target, as a tenant's pin is its id or its domain.
   */
  readonly pinnedByName?: ReadonlyArray<string>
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
  /**
   * A level whose targets the plugin checks one by one (`reach`) and signs
   * in to (`signInTo`), as the Azure plugin does its tenants. `refused`
   * holds the targets a check answers with a status other than reachable,
   * until `signInTo` signs in to them in this process, and which `select`,
   * a pin and a login's own target answer `interactionRequired` for while
   * they are refused as `needsMfa` or `needsSignIn`. A login whose `access`
   * at the level names one target has no other to refuse. A check reads
   * `refused` as it is then, so a test may refuse a target later, as a
   * login elsewhere can. Ids are compared without regard to case, and
   * answered as they were asked. A target may be asked by its `domain`; it
   * has its name in the answer only when it was reachable, as the plugin
   * has the tenant's only once az gave a token for it.
   *
   * What it answers for what is not listed or refused, as the plugin does:
   * an id or a domain the level does not list is `noAccess` (az says it has
   * never heard of the tenant), and a service principal's refusal is
   * `noAccess`, for it has no person to sign in again. Params the schema
   * refuses, such as an id of more than 256 characters, refuse the whole
   * check with `invalidParams`.
   *
   * Unlike the plugin, it answers at once: no concurrency limit, no
   * overall deadline, and no `az` to ask, so it sorts no text az gives.
   */
  readonly reach?: {
    readonly level: string
    readonly refused: { readonly [id: string]: Exclude<ReachStatus, "reachable"> }
    /** `signInTo` shows its prompts, then waits for the person until it is stopped, as a browser sign-in nobody finishes does. */
    readonly waits?: true
    /**
     * `signInTo` signs in, then az's default can't be put back, and `env`
     * answers `notSignedIn` until a `select`: `fails` answers the error the
     * restore gave, `succeeds` is a sign-in that had no default to restore,
     * which answers as it does when it has. Absent: the chosen target is
     * the default after, and the block stays Ready.
     */
    readonly dropsDefault?: "succeeds" | "fails"
    /**
     * Targets a check hears nothing of before its deadline, as the plugin's
     * 30 seconds run out: each is answered `unknown`, with the target's
     * name when it has one, and "no answer within 30s", whoever signed in,
     * a service principal included.
     */
    readonly silent?: ReadonlyArray<string>
    /**
     * A regular expression, as source, that an id of the level matches: a
     * tenant's GUID, or its domain. `reach` answers `unknown` for an id that
     * does not, "neither an id nor a domain", and `signInTo` refuses it with
     * `invalidParams`. Absent: any text is an id.
     */
    readonly idPattern?: string
    /** What a `signInTo` says of an id that doesn't match `idPattern`, after "id is <the id>, ": the plugin's words. */
    readonly badId?: string
    /**
     * The sign-in field that names a target at the level, as the plugin's
     * Tenant ID names a tenant. A sign-in whose field names another target
     * than the level's pin answers `pinMismatch`, "The block pins tenant
     * <pin>, but the Tenant ID field says <field>.": the two are compared as
     * written, without regard to case, so a domain is not its tenant's id.
     * A blank field names none. Absent: no field is compared with the pin.
     */
    readonly field?: string
  }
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
    /** The expiry as the plugin writes it: the source's own offset and fraction. */
    readonly expiresText?: string
    /** The fields it held that the block's own setting is used in place of (`FakeSourceRegion.settingWins`). */
    readonly yielding: ReadonlyMap<string, string>
  }
  /** What the sign-in method, or the named source the login was found in, chose: by part. */
  readonly chosen?: { readonly [part: string]: string }
  /** The pins the sign-in or detection was given, which a later `select` is held to. */
  readonly pins: Wire.Pins
  issuedAt: number
  /** A `signInTo` left no target chosen as the default: `env` waits for a `select`. */
  lost: boolean
}

interface Configured {
  readonly script: FakeScript
  readonly stateDir: string
  readonly limits: { readonly [method: string]: number }
  /** Each setting the script lists that `configure` gave, with its value. */
  readonly settings: ReadonlyArray<readonly [setting: string, value: string]>
  /** Every setting `configure` gave, by name, as it gave it. */
  readonly given: { readonly [setting: string]: string }
  /** What the script found on its machine, as `configure` read it. */
  readonly machine: FakeMachine | undefined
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
    message: `the params of ${method} do not match credential.schema.json#/$defs/${method}Params`,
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
      /**
       * The targets of `reach`'s level the person signed in to since this
       * process started, by lower-case id: a refusal of them no longer
       * holds. Lost with the process, as the plugin's az folder copy is.
       */
      const signedInTo = new Set<string>()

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
          const machine = script.machine?.(environment)
          configured = {
            script,
            stateDir: wire.stateDir,
            limits: wire.callTimeoutsMillis,
            settings,
            given: wire.settings ?? {},
            machine,
          }
          return {
            methods: script.methods.map((method) => ({
              name: method.name,
              label: method.label,
              fields: listedFields(method, machine),
              ...(method.oneOf === undefined ? {} : { oneOf: method.oneOf }),
              ...unavailabilityOf(method, environment),
            })),
            levels: script.levels.map((level) =>
              level.name === script.reach?.level ? { ...level, reach: true } : level,
            ),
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

      /** What `reach` says of `id` for `login` now: undefined when it is reachable. */
      const refusalOf = (script: FakeScript, login: FakeLogin, level: string, id: string) => {
        const checks = script.reach
        if (checks === undefined || level !== checks.level || signedInTo.has(lowerCase(id)))
          return undefined
        if (holdsOnly(login, level)) return undefined
        const key = Object.keys(checks.refused).find(
          (refused) => lowerCase(refused) === lowerCase(id),
        )
        return key === undefined ? undefined : checks.refused[key]
      }

      /**
       * `interactionRequired` for a target the person has to sign in to first,
       * naming it by its display name in the plugin's words. A pin that named
       * the target by its domain, `written`, is answered by that domain as
       * written, with no name, as the plugin does; one that named it by its id
       * in either case is answered by the id, as the plugin parses it, and the name.
       * `mfaWords`, when given, are said in place of that sentence for a target
       * that wants multi-factor authentication.
       */
      const needsInteraction = (
        script: FakeScript,
        login: FakeLogin,
        level: string,
        target: Wire.Target,
        written?: string,
        mfaWords?: string,
      ) => {
        const status = refusalOf(script, login, level, target.id)
        if (status !== "needsMfa" && status !== "needsSignIn") return Effect.void
        const asked = (shown: string) =>
          `Sign in to ${shown} to use it: this sign-in holds no account there.`
        if (written !== undefined && lowerCase(written) !== lowerCase(target.id))
          return refusal("interactionRequired", asked(`${level} ${written}`), {
            kind: "interactionRequired",
            level,
            id: written,
          })
        const name = namedTarget(script, level, target.id)?.name ?? target.name
        return refusal(
          "interactionRequired",
          status === "needsMfa" && mfaWords !== undefined ? mfaWords : asked(name),
          { kind: "interactionRequired", level, id: target.id, name },
        )
      }

      /** Shows the person a prompt, as a sign-in does. */
      const prompt = (
        notify: Parameters<PluginHandler["answer"]>[2],
        kind: "openUrl" | "showCode" | "waiting",
        code: string,
      ) =>
        notify(
          "signIn.prompt",
          kind === "openUrl"
            ? { kind, url: "https://fake.invalid/device", code }
            : kind === "showCode"
              ? { kind, code }
              : { kind },
        )

      /** The login's access against the pins and requirements: `pinMismatch`, `requirementNotMet`. */
      const accept = (
        script: FakeScript,
        login: FakeLogin,
        pins: Wire.Pins,
        requirements: ReadonlyArray<Wire.Requirement>,
        held: { readonly [level: string]: string } = {},
      ) =>
        Effect.gen(function* () {
          if (login.expired === true)
            return yield* refusal("expired", "The login has expired: sign in again.")
          // The plugin takes the sign-in's token in its own tenant before it reads a pin, so a login
          // whose own tenant wants the person is answered for that tenant, whatever the pin names.
          for (const [level, id] of Object.entries(login.targets ?? {})) {
            // A login with no target at a level has no own target there to answer for.
            const own = id === null ? undefined : targetOf(script, level, id)
            if (own !== undefined)
              yield* needsInteraction(script, login, level, own, undefined, OWN_TENANT_WANTS_MFA)
          }
          // A pin may name a target by its domain, as written: the checks take its id.
          const ids = Object.fromEntries(
            Object.entries(pins).map(([level, id]) => [
              level,
              namedTarget(script, level, id)?.id ?? id,
            ]),
          )
          for (const [level, id] of Object.entries(ids))
            if (!mayReach(script, login, level, id))
              return yield* refusal("pinMismatch", `The login cannot reach ${level} ${id}.`)
          for (const [level, id] of Object.entries(ids)) {
            const comes = login.targets?.[level]
            if (comes === null) return yield* refusal("pinMismatch", `The login has no ${level}.`)
            if (comes !== undefined && comes !== id)
              return yield* refusal(
                "pinMismatch",
                // The target a login comes with is the only one it reads: another is one the plugin can't read.
                script.refusedRead?.pinned({ principal: login.principal, level, id }) ??
                  `The login comes with ${level} ${comes}.`,
              )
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
          for (const [level, id] of Object.entries({ ...login.targets, ...held, ...ids })) {
            if (id === null) {
              selected.set(level, null)
              continue
            }
            const target =
              targetOf(script, level, id) ??
              (held[level] === id && !Object.hasOwn(ids, level) ? { id, name: id } : undefined)
            if (target !== undefined) selected.set(level, target)
          }
          for (const [level, target] of selected)
            if (target !== null) yield* needsInteraction(script, login, level, target, pins[level])
          return selected
        })

      const signInWith = (
        login: FakeLogin,
        method: string,
        selected: Map<string, Wire.Target | null>,
        pins: Wire.Pins,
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
            pins,
            notes,
            issuedAt: now,
            lost: false,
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
            onSome: (expiresAt) => ({ expiresAt: expiryTextOf(state, expiresAt) }),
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
          const failures: Array<DetectFailure> = []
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
                      variable: `${source.prefix ?? ""}${name}`,
                    })),
                  )
                : source.kind === "values"
                  ? yield* Effect.forEach(tokenNames, (name) =>
                      Effect.map(tokenInValues(script, name, source.values), (token) => {
                        // A login the person signed in to a browser as is found as that method's again, as the plugin keeps the method in its values.
                        const signedInWith = script.methods.find(
                          (method) => method.signsInAs !== undefined && method.signsInAs === token,
                        )
                        return {
                          token,
                          source: source.from,
                          method: signedInWith?.name ?? source.from,
                          variable: name,
                        }
                      }),
                    )
                  : [
                      {
                        token: named[source.name],
                        source: source.name,
                        method: source.name,
                        variable: undefined,
                      },
                    ]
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
            if (login === undefined) {
              failures.push({
                refusal: {
                  kind: "accessDenied",
                  message: `The token in ${found.source} is not one the fake knows.`,
                },
                variable: found.variable,
              })
              continue
            }
            const chosen =
              source.kind === "named" && Object.hasOwn(script.namedChooses ?? {}, source.name)
                ? script.namedChooses?.[source.name]?.(environment)
                : {}
            if (chosen === undefined) continue
            const unusable = script.choiceRefusal?.(chosen, environment)
            if (unusable !== undefined) {
              failures.push({ refusal: unusable, variable: found.variable })
              continue
            }
            const accepted = yield* Effect.result(
              accept(script, login, wire.pins, wire.requirements, {
                ...read.targets,
                ...targetsOf(script, chosen),
              }),
            )
            if (Result.isFailure(accepted)) {
              failures.push({ refusal: accepted.failure, variable: found.variable })
              continue
            }
            const selected = accepted.success
            const state = yield* signInWith(
              login,
              found.method,
              selected,
              wire.pins,
              read.fields,
              [],
              {
                parts: read.parts,
                yielding: read.yielding,
                ...(read.expiresAt === undefined || read.expiresText === undefined
                  ? {}
                  : { expiresAt: read.expiresAt, expiresText: read.expiresText }),
              },
              chosen,
            )
            return { found: true, identity: identityOf(state), source: found.source }
          }
          const [first] = failures
          if (first !== undefined) {
            return yield* Effect.fail(script.detectFailure?.(failures) ?? first.refusal)
          }
          if (unreadableRegion !== undefined) return yield* invalid(unreadableRegion)
          return { found: false }
        })

      const signIn = (
        script: FakeScript,
        limits: Configured["limits"],
        machine: FakeMachine | undefined,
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
          const machineRefusal = machine?.refuses?.(method.name, fields)
          if (machineRefusal !== undefined) return yield* Effect.fail(machineRefusal)
          for (const field of listedFields(method, machine)) {
            const value = fields[field.name]
            if (field.required && (value === undefined || value === ""))
              return yield* invalid(`${field.label} is required.`)
            const check = Object.hasOwn(script.fieldChecks ?? {}, field.name)
              ? script.fieldChecks?.[field.name]
              : undefined
            const refused = value === undefined || value === "" ? undefined : check?.(value)
            if (refused !== undefined) return yield* invalid(refused)
          }
          for (const field of listedFields(method, machine)) {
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
          const read: { [name: string]: string } = {}
          for (const [field, spec] of Object.entries(method.fileFields ?? {})) {
            const named = fields[field] ?? ""
            if (named === "") continue
            const failed = (shown: string, problem: FileProblem) => {
              const { kind, message } = spec.refusal({ path: shown, problem })
              return refusal(kind, message)
            }
            const expanded = expandHome(named, environment)
            if (expanded === undefined) return yield* failed(named, "noHome")
            if (!expanded.startsWith("/")) return yield* failed(expanded, "relative")
            const files = yield* FileSystem
            const stat = yield* Effect.option(files.stat(expanded))
            if (Option.isNone(stat)) return yield* failed(expanded, "missing")
            if (!stat.value.isFile) return yield* failed(expanded, "notAFile")
            if (stat.value.size > spec.maxBytes) return yield* failed(expanded, "tooLarge")
            const text = yield* Effect.option(files.readFile(expanded))
            if (Option.isNone(text)) return yield* failed(expanded, "missing")
            read[spec.into] = trimLikeRust(text.value)
          }
          const unaccepted = method.refusal?.(
            Object.fromEntries(Object.entries(fields).filter(([, text]) => text !== "")),
            environment,
          )
          if (unaccepted !== undefined) return yield* invalid(unaccepted)
          const unlike = fieldUnlikePin(script, method, wire)
          if (unlike !== undefined) return yield* Effect.fail(unlike)

          const chosen = method.chooses?.(fields, environment)
          const unusable = script.choiceRefusal?.(chosen ?? {}, environment)
          if (unusable !== undefined) return yield* refusal(unusable.kind, unusable.message)
          const gone = staleOf(method, fields, environment)
          const token =
            gone === undefined ? tokenOf(method, { ...fields, ...read }) : gone.signsInAs
          for (const kind of method.prompts ?? [])
            yield* prompt(notify, kind, faulty("secretInPrompt") ? token : "FAKE-CODE")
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
          // A browser sign-in pinned to a target signs in to it, as `az login --tenant` does,
          // and the target is then signed in to by its id, whether the pin names it by that or by its domain.
          const pinned = script.reach === undefined ? undefined : wire.pins[script.reach.level]
          if (script.reach !== undefined && method.prompts !== undefined && pinned !== undefined)
            signedInTo.add(lowerCase(namedTarget(script, script.reach.level, pinned)?.id ?? pinned))
          const selected = yield* accept(
            script,
            login,
            wire.pins,
            wire.requirements,
            targetsOf(script, chosen),
          )
          const typedIn = Object.values(script.parts ?? {}).flatMap((part) =>
            part.typedIn === undefined ? [] : [part.typedIn],
          )
          const held = new Map(
            method.fields.flatMap(({ name, secret }) =>
              !Object.hasOwn(fields, name) ||
              !(typedIn.includes(name) || (!secret && Object.hasOwn(script.fieldNames ?? {}, name)))
                ? []
                : [[name, fields[name] ?? ""] as const],
            ),
          )
          return identityOf(
            yield* signInWith(
              login,
              method.name,
              selected,
              wire.pins,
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
            return yield* refusal("notSignedIn", notSignedInWords(script))
          const login = signedIn?.login
          if (login?.fixedTargets === true)
            return yield* invalid(
              `There is no ${level.label} to choose for these credentials: their targets are fixed.`,
            )
          // The listing of a level under the one `reach` checks needs a sign-in to the parent the login holds no account in.
          const above = script.levels[script.levels.indexOf(level) - 1]
          const parent =
            above === undefined || wire.parent === undefined
              ? undefined
              : script.targets[above.name]?.find((listed) => listed.id === wire.parent)
          if (login !== undefined && above !== undefined && parent !== undefined)
            yield* needsInteraction(script, login, above.name, { id: parent.id, name: parent.name })
          return {
            targets: (script.targets[level.name] ?? [])
              .filter((target) => target.unlisted !== true)
              .filter((target) => wire.parent === undefined || target.parent === wire.parent)
              .filter(
                (target) => login === undefined || mayReach(script, login, level.name, target.id),
              )
              .map((target) => ({ id: target.id, name: optionName(target) })),
          }
        })

      const select = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.SelectParams, params, "select")
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
          if (state.login.fixedTargets === true)
            return yield* invalid(
              "There is nothing to select for these credentials: their targets are fixed.",
            )
          for (const [name, id] of Object.entries(wire.targets)) {
            const level = script.levels.find((declared) => declared.name === name)
            if (level === undefined) return yield* invalid(`The fake has no level ${name}.`)
            const pin = state.pins[name]
            if (id === null) {
              if (level.optional !== true) return yield* invalid(`Choose a ${level.label}.`)
              if (pin !== undefined)
                return yield* refusal("pinMismatch", `The block pins ${name} ${pin}: choose it.`)
              state.selected.set(name, null)
              continue
            }
            const target = targetOf(script, name, id)
            if (target === undefined || !mayReach(script, state.login, name, id))
              return yield* invalid(`${id} is not a ${level.label} the login can choose.`)
            if (
              pin !== undefined &&
              lowerCase(namedTarget(script, name, pin)?.id ?? pin) !== lowerCase(id)
            )
              return yield* refusal("pinMismatch", `The block pins ${name} ${pin}, not ${id}.`)
            yield* needsInteraction(script, state.login, name, target)
            state.selected.set(name, target)
          }
          state.lost = false
          return identityOf(state)
        })

      /** The level `reach` and `signInTo` take, or `invalidParams`. */
      const reachLevel = (script: FakeScript, method: string, level: string) =>
        script.reach !== undefined && script.reach.level === level
          ? Effect.succeed(script.reach)
          : invalid(
              script.reach === undefined
                ? `${method}: the fake checks no level.`
                : `${method}: level ${shownName(level)} does not offer reach: only ${script.reach.level} does`,
            )

      const reach = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const held =
            typeof params === "object" && params !== null && "ids" in params
              ? params.ids
              : undefined
          const asked = Array.isArray(held) ? held.length : 0
          const checks = yield* reachLevel(
            script,
            "reach",
            typeof params === "object" && params !== null && "level" in params
              ? String(params.level)
              : "",
          )
          if (asked > MAX_REACH_IDS)
            return yield* invalid(`reach: ids holds ${asked} ids, more than ${MAX_REACH_IDS}`)
          const wire = yield* decodeParams(Wire.ReachParams, params, "reach")
          const pattern = checks.idPattern === undefined ? undefined : new RegExp(checks.idPattern)
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
          return {
            targets: wire.ids.map((id, at): Wire.ReachTarget => {
              if (pattern !== undefined && !pattern.test(id))
                return {
                  id,
                  status: "unknown",
                  message: `ids[${at}] is neither a ${wire.level} id nor a domain`,
                }
              const target = namedTarget(script, wire.level, id)
              // An id or a domain az has never heard of, as AADSTS90002 says: the sign-in has no access to it.
              if (target === undefined)
                return { id, status: "noAccess", message: REFUSED_WORDS.noAccess }
              // An id asked by its domain maps to a tenant, and so to a name, only once az gave a token.
              const named = (reachable: boolean) =>
                reachable || lowerCase(id) === lowerCase(target.id) ? { name: target.name } : {}
              // A token that never comes says nothing of access, whoever asked.
              if (
                checks.silent?.some((silent) => lowerCase(silent) === lowerCase(target.id)) === true
              )
                return { id, status: "unknown", ...named(false), message: "no answer within 30s" }
              if (!mayReach(script, state.login, wire.level, target.id))
                return { id, status: "noAccess", message: REFUSED_WORDS.noAccess }
              const status = refusalOf(script, state.login, wire.level, target.id)
              if (status === undefined) return { id, status: "reachable", ...named(true) }
              // A service principal has no person to sign in again: what refuses it is no access.
              const shown = state.login.kind === "servicePrincipal" ? "noAccess" : status
              return { id, status: shown, ...named(false), message: REFUSED_WORDS[shown] }
            }),
          }
        })

      const signInTo = (
        script: FakeScript,
        params: unknown,
        notify: Parameters<PluginHandler["answer"]>[2],
      ) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.SignInToParams, params, "signInTo")
          const checks = yield* reachLevel(script, "signInTo", wire.level)
          if (checks.idPattern !== undefined && !new RegExp(checks.idPattern).test(wire.id))
            return yield* invalid(
              `signInTo: id is ${shownName(wire.id)}, ${checks.badId ?? `not a ${wire.level} id`}`,
            )
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
          const target = namedTarget(script, wire.level, wire.id)
          if (target === undefined)
            return yield* invalid(`The fake has no ${wire.level} ${wire.id} to sign in to.`)
          if (state.login.kind === "servicePrincipal")
            return yield* invalid(
              "signInTo: a service principal signs in to its own tenant, with no person to sign in again",
            )
          const method = script.methods.find((offered) => offered.name === state.method)
          for (const kind of method?.prompts ?? []) yield* prompt(notify, kind, "FAKE-CODE")
          if (checks.waits === true) return yield* Effect.never
          signedInTo.add(lowerCase(target.id))
          if (checks.dropsDefault !== undefined) {
            state.lost = true
            if (checks.dropsDefault === "fails")
              return yield* refusal(
                "internal",
                "The sign-in worked, and putting the chosen account back as the default did not.",
              )
          }
          return {}
        })

      const env = (config: Configured) =>
        Effect.gen(function* () {
          const { script, stateDir } = config
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
          if (state.lost)
            return yield* refusal("notSignedIn", "Choose a tenant and subscription first.")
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
              to: [...(script.tokenTo ?? ["env"])],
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
              const typedField =
                spec.typedIn !== undefined &&
                state.read === undefined &&
                script.methods.some(
                  (method) =>
                    method.name === state.method &&
                    method.fields.some((field) => field.name === spec.typedIn),
                )
                  ? spec.typedIn
                  : undefined
              const typed = typedField === undefined ? undefined : state.fields.get(typedField)
              const value =
                state.read?.parts.get(part) ??
                state.chosen?.[part] ??
                (typedField !== undefined
                  ? typed === ""
                    ? undefined
                    : typed
                  : state.read === undefined
                    ? state.login.values?.[part]
                    : undefined)
              const setting = Object.hasOwn(config.given, part) ? config.given[part] : undefined
              const given =
                spec.settingWins === true && setting !== undefined && setting.trim() !== ""
                  ? undefined
                  : (value ?? (spec.emptyTo === undefined ? undefined : ""))
              if (given !== undefined)
                for (const name of fakeName(script, part))
                  values.push({
                    name,
                    value: given,
                    sensitive: spec.sensitive === true,
                    to: [
                      ...(value === undefined
                        ? (spec.emptyTo ?? [])
                        : (spec.to ?? ["env", "output"])),
                    ],
                    file: false,
                  })
            }
            const expiresAt = expiryOf(state)
            if (Option.isSome(expiresAt))
              for (const name of fakeName(script, "expiresAt"))
                values.push({
                  name,
                  value: state.read?.expiresText ?? rfc3339(expiresAt.value),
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
              onSome: (expiresAt) => ({ expiresAt: expiryTextOf(state, expiresAt) }),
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
                return yield* signIn(config.script, config.limits, config.machine, params, notify)
              case "targets":
                return yield* targets(config.script, params)
              case "select":
                return yield* select(config.script, params)
              case "reach":
                return yield* reach(config.script, params)
              case "signInTo":
                return yield* signInTo(config.script, params, notify)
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
 * `path` with a leading `~` as the home directory the environment names:
 * HOME, else USERPROFILE, whichever is not blank. None when it has one and the
 * environment names no home. Only `~` alone or `~/` leads to one.
 */
const expandHome = (
  named: string,
  environment: { readonly [name: string]: string },
): string | undefined => {
  const rest = named === "~" ? "" : named.startsWith("~/") ? named.slice(2) : undefined
  if (rest === undefined) return named
  const home = ["HOME", "USERPROFILE"]
    .map((name) => (Object.hasOwn(environment, name) ? environment[name] : undefined))
    .find((held) => held !== undefined && trimLikeRust(held) !== "")
  return home === undefined ? undefined : home.endsWith("/") ? `${home}${rest}` : `${home}/${rest}`
}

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
      readonly expiresText?: string
      readonly unreadable?: string
      /** The targets it holds by level, as ids. */
      readonly targets: { readonly [level: string]: string }
      /** The fields it holds that the block's own setting is used in place of. */
      readonly yielding: ReadonlyMap<string, string>
    }
  | undefined => {
  if (source.kind === "named")
    return { parts: new Map(), fields: new Map(), targets: {}, yielding: new Map() }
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
  const expiry = dated === undefined ? undefined : parseRfc3339(dated)
  const targets = Object.fromEntries(
    Object.entries(script.sourceTargets ?? {}).flatMap(([level, names]) => {
      const held = names.map(holds).find((value) => value !== undefined)
      return held === undefined ? [] : [[level, held] as const]
    }),
  )
  const read = {
    parts,
    targets,
    ...(expiry === undefined ? {} : { expiresAt: expiry.millis, expiresText: expiry.text }),
  }
  const region = script.sourceRegion
  if (region === undefined) return { ...read, fields: new Map(), yielding: new Map() }
  const variable = (source.kind === "env" ? region.env : region.values).find(
    (name) => holds(name) !== undefined,
  )
  const value = variable === undefined ? undefined : holds(variable)
  if (variable === undefined || value === undefined)
    return { ...read, fields: new Map(), yielding: new Map() }
  const unreadable = region.refusal(`${prefix}${variable}`, value)
  const held = new Map([[region.field, value]])
  return {
    ...read,
    fields: region.settingWins === true ? new Map() : held,
    yielding: region.settingWins === true ? held : new Map(),
    ...(unreadable === undefined ? {} : { unreadable }),
  }
}

/** The targets a choice came with: its parts named for a level of the script, by level. */
const targetsOf = (
  script: FakeScript,
  chosen: { readonly [part: string]: string } | undefined,
): { readonly [level: string]: string } =>
  Object.fromEntries(
    Object.entries(chosen ?? {}).filter(([part]) =>
      script.levels.some(({ name }) => name === part),
    ),
  )

/** `millis` as the plugins write a date and time: UTC, and only the fraction of a second it needs. */
const rfc3339 = (millis: number): string =>
  new Date(millis)
    .toISOString()
    .replace(/\.000Z$/, "Z")
    .replace(/(\.\d*[1-9])0+Z$/, "$1Z")

/** A date and time as the `time` crate's RFC 3339 reads it: `T`, `t` or a space, seconds, a fraction, `Z` or an offset. */
const RFC_3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/

/**
 * `text` as the plugin reads and writes an RFC 3339 date and time: the
 * instant in epoch milliseconds, and the text with its offset kept (`Z` for
 * none), its fraction cut to nine digits and without trailing zeros. None for
 * what the plugin ignores: a date or time that doesn't exist, an offset of 24
 * hours or more, a second of 60.
 */
const parseRfc3339 = (
  text: string,
): { readonly millis: number; readonly text: string } | undefined => {
  const found = RFC_3339.exec(text)
  if (found === null) return undefined
  const [, year, month, day, hour, minute, second, fraction = "", sign, offsetHour, offsetMinute] =
    found
  const numbers = [year, month, day, hour, minute, second].map(Number)
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0] = numbers
  const offsetMinutes =
    sign === undefined
      ? 0
      : (sign === "-" ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute))
  const date = new Date(0)
  date.setUTCFullYear(y, mo - 1, d)
  date.setUTCHours(h, mi, s, 0)
  if (
    mo < 1 ||
    mo > 12 ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59 ||
    Number(offsetHour ?? 0) > 23 ||
    Number(offsetMinute ?? 0) > 59
  )
    return undefined
  const digits = fraction.slice(0, 9).replace(/0+$/, "")
  const millis =
    date.getTime() - offsetMinutes * 60_000 + Number(fraction.slice(0, 3).padEnd(3, "0"))
  const offset =
    offsetMinutes === 0
      ? "Z"
      : `${offsetMinutes < 0 ? "-" : "+"}${String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, "0")}:${String(Math.abs(offsetMinutes) % 60).padStart(2, "0")}`
  return {
    millis,
    text: `${year}-${month}-${day}T${hour}:${minute}:${second}${digits === "" ? "" : `.${digits}`}${offset}`,
  }
}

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
  // What the credential came with beside it, which the block's own setting beats: a source's, or a configuration's.
  const came = state.read?.yielding.get(field) ?? state.chosen?.[field]
  if (fallback === undefined) return undefined
  if (typed === "" && fallback.emptyAsksForNone === true) return came
  const given = Object.hasOwn(config.given, field) ? config.given[field] : undefined
  const setting =
    given === undefined || config.script.trimmedFields !== true ? given : trimLikeRust(given)
  return setting === undefined || setting === "" ? (came ?? fallback.otherwise) : setting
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

/** A method's fields, with the choices its machine lists in place of the script's. */
const listedFields = (
  method: FakeMethod,
  machine: FakeMachine | undefined,
): ReadonlyArray<Wire.Field> => {
  const listed =
    machine?.choices !== undefined && Object.hasOwn(machine.choices, method.name)
      ? machine.choices[method.name]
      : undefined
  return method.fields.map((field) => {
    const choices =
      listed !== undefined && Object.hasOwn(listed, field.name) ? listed[field.name] : undefined
    return choices === undefined ? field : { ...field, choices }
  })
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
 * `pinMismatch` for a sign-in whose `reach.field` names another target than
 * the pin of the level, as the plugin refuses a Tenant ID that is not the
 * pinned tenant; none for a field left blank.
 */
const fieldUnlikePin = (
  script: FakeScript,
  method: FakeMethod,
  wire: Pick<Wire.SignInParams, "fields" | "pins">,
): PluginRefusal | undefined => {
  const { field, level } = script.reach ?? {}
  const pin = level === undefined ? undefined : wire.pins[level]
  const typed = field === undefined ? undefined : wire.fields[field]?.trim()
  return pin === undefined ||
    typed === undefined ||
    typed === "" ||
    lowerCase(typed) === lowerCase(pin)
    ? undefined
    : {
        kind: "pinMismatch",
        message: `The block pins ${level} ${lowerCase(pin)}, but the ${method.fields.find((each) => each.name === field)?.label ?? field} field says ${lowerCase(typed)}.`,
      }
}

/**
 * When the credential expires, in epoch milliseconds: when its source says it
 * does, else by its login's lifetime, never without one.
 */
const expiryOf = (state: SignedIn): Option.Option<number> =>
  state.read?.expiresAt !== undefined ? Option.some(state.read.expiresAt) : lifetimeExpiryOf(state)

/** The expiry as the plugin writes it: a source's own text, else the instant in UTC to the millisecond. */
const expiryTextOf = (state: SignedIn, millis: number): string =>
  state.read?.expiresText ?? new Date(millis).toISOString()

const lifetimeExpiryOf = (state: SignedIn): Option.Option<number> =>
  state.login.lifetimeMillis === undefined
    ? Option.none()
    : Option.some(state.issuedAt + state.login.lifetimeMillis)

/**
 * A target's name in a list and in the identity that chose it: its display
 * name and domain, "Contoso · contoso.com", when it has both, as the Azure
 * plugin names a tenant. The fake's targets all have a display name.
 */
const optionName = (target: FakeTarget): string =>
  target.domain === undefined ? target.name : `${target.name} · ${target.domain}`

const targetOf = (script: FakeScript, level: string, id: string): Wire.Target | undefined => {
  const found = script.targets[level]?.find((target) => target.id === id)
  return found === undefined ? undefined : { id: found.id, name: optionName(found) }
}

/** Whether the plugin's read of target `id` at `level` is refused. */
const isRefused = (script: FakeScript, level: string, id: string): boolean =>
  script.targets[level]?.some((target) => target.id === id && target.read === "refused") === true

/** Whether `login` may select target `id` at `level`: one the level lists, and the login's access allows. */
const mayReach = (script: FakeScript, login: FakeLogin, level: string, id: string) =>
  targetOf(script, level, id) !== undefined && (login.access?.[level]?.includes(id) ?? true)

const lowerCase = (id: string): string => id.toLowerCase()

/**
 * The target `text` names at `level`, by its id, its domain, or at a level
 * `pinnedByName` lists its name, without regard to case.
 */
const namedTarget = (script: FakeScript, level: string, text: string): FakeTarget | undefined =>
  script.targets[level]?.find(
    (listed) =>
      lowerCase(listed.id) === lowerCase(text) ||
      (listed.domain !== undefined && lowerCase(listed.domain) === lowerCase(text)) ||
      (script.pinnedByName?.includes(level) === true && lowerCase(listed.name) === lowerCase(text)),
  )

/**
 * Whether `level` holds only the target `login` came with, as a guest's or a
 * service principal's tenant: a sign-in that reaches one target has no other
 * to be refused.
 */
const holdsOnly = (login: FakeLogin, level: string): boolean =>
  (login.access?.[level]?.length ?? Number.POSITIVE_INFINITY) <= 1

/**
 * What the plugin says when the token of the sign-in's own tenant is refused
 * for multi-factor authentication: what `az account get-access-token` said, as
 * it passes it on.
 */
const OWN_TENANT_WANTS_MFA =
  "az account get-access-token failed: AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication."

/** What a check says of a target that is not reachable, by status, in the words a provider gives. */
const REFUSED_WORDS: { readonly [status in Exclude<ReachStatus, "reachable">]: string } = {
  needsMfa: "The tenant wants multi-factor authentication: sign in to it.",
  needsSignIn: "The sign-in has no token for the tenant: sign in to it.",
  noAccess: "The sign-in has no access to it.",
  unknown: "The fake could not tell.",
}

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
