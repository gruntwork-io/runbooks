/**
 * What a credential provider answers. A Rust binary behind the plugin
 * protocol (`plugin/credential.schema.json`) and in-process TypeScript
 * (GitAuth) both implement `CredentialProvider`, so the engine runs one
 * lifecycle for every auth block. A provider answers calls; it never
 * decides a block's state (see `./lifecycle.ts`).
 *
 * These are the engine's types, not the wire's: times are `DateTime`, absent
 * values are absent rather than empty strings, and every value a provider
 * hands back for a run is `Redacted`. The credential client maps the
 * generated wire schemas (`../plugin/generated/credential.ts`) to these.
 * A set of names the wire defines (an identity's kinds, a level's timings,
 * the requirement kinds) is the generated schema itself, not a copy.
 */
import type { DateTime, Option, Redacted, Scope, Stream } from "effect"
import { Context, Effect, Layer, Schema } from "effect"
import {
  CredentialError,
  type CredentialRequest,
  Requirement,
} from "@runbooks/blocks-core/contract"
import * as Wire from "../plugin/generated/credential.ts"

/** The most places one target says it was found in (`Target.foundIn`), and the longest name of one. */
const MAX_FOUND_IN = 10
const MAX_FOUND_IN_CHARS = 32

export const Target = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /**
   * Where the provider found it, by the source's short name, as today's
   * GitAuth's host picker badges a host: a CLI's login (`gh`, `glab`) or
   * the environment (`env`). An in-process provider's alone: the plugin
   * protocol has none. Absent: the provider says nothing of where.
   */
  foundIn: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_FOUND_IN_CHARS))).check(
      Schema.isMaxLength(MAX_FOUND_IN),
    ),
  ),
  /**
   * The target the provider starts a form on when the person has picked
   * none, as today's host picker starts on the host the environment
   * names, else the CLI's default, else the public one. At most one
   * target of a listing has it. An in-process provider's alone: the
   * plugin protocol has none. Absent: the provider has no choice.
   */
  default: Schema.optionalKey(Schema.Literal(true)),
})
export type Target = typeof Target.Type

export const IdentityKind = Wire.Identity.schema.fields.kind
export type IdentityKind = typeof IdentityKind.Type

/** The most warnings one identity carries, as the wire's `identity.warnings` allows. */
const MAX_WARNINGS = 10

/** Who is signed in and what is selected. Never a secret: the auth view draws its card from this. */
export const Identity = Schema.Struct({
  /** An ARN, an email, an object id, a login. */
  principal: Schema.String,
  kind: IdentityKind,
  /** The sign-in method that produced it, or the detection source's method. */
  method: Schema.String,
  /**
   * What is selected at each level, by level name: null at an optional
   * level where the person chose none. A level the credentials have no
   * target at is in `noTarget`, not here.
   */
  targets: Schema.Record(Schema.String, Schema.NullOr(Target)),
  /**
   * The levels these credentials have no target at, settled: an IAM user has
   * no role. A provider answers it as a null in `targets` at any level; the
   * engine moves it from there to here for a level that is not optional,
   * so no client draws a row for it, and never asks the provider to list
   * the level. Absent from what a provider answers.
   */
  noTarget: Schema.optionalKey(Schema.Array(Schema.String)),
  expiresAt: Schema.optionalKey(Schema.DateTimeUtc),
  /** Shown with the identity, and never fatal: a region that is not enabled. */
  warnings: Schema.optionalKey(
    Schema.Array(Schema.Struct({ message: Schema.String })).check(Schema.isMaxLength(MAX_WARNINGS)),
  ),
})
export type Identity = typeof Identity.Type

/** The most choices one field lists, as the wire's `field.choices` allows, and a block's picker for one. */
export const MAX_CHOICES = 1_000

/** Values to pick a field's value from, each with the name shown beside it, at most MAX_CHOICES. */
export const FieldChoices = Schema.Array(
  Schema.Struct({ value: Schema.String, label: Schema.String }),
).check(Schema.isMaxLength(MAX_CHOICES))

const fieldParts = {
  name: Schema.String,
  label: Schema.String,
  required: Schema.Boolean,
}

/**
 * One input of a sign-in method. A `secret` field is typed into a masked
 * input and travels one way, so it lists no choices.
 */
export const MethodField = Schema.Union([
  Schema.Struct({
    ...fieldParts,
    secret: Schema.Literal(false),
    /** The values the view offers to pick from: AWS profiles. The provider refuses any other. */
    choices: Schema.optionalKey(FieldChoices),
  }),
  Schema.Struct({
    ...fieldParts,
    secret: Schema.Literal(true),
    choices: Schema.optionalKey(
      Schema.Never.annotate({ message: "A secret field lists no choices." }),
    ),
  }),
])
export type MethodField = typeof MethodField.Type

/** The most groups in a method's `oneOf`, and the most names in one group, as the wire allows. */
const MAX_ONE_OF = 10

/** A sign-in method: one tab in the auth view. */
export const Method = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  fields: Schema.Array(MethodField),
  /**
   * Groups of the method's field names. A sign-in gives exactly one field of
   * each group: a client secret or a certificate. The provider checks it.
   */
  oneOf: Schema.optionalKey(
    Schema.Array(
      Schema.Array(Schema.String).check(Schema.isMinLength(2), Schema.isMaxLength(MAX_ONE_OF)),
    ).check(Schema.isMaxLength(MAX_ONE_OF)),
  ),
  /**
   * Why the method cannot be used now: no `az` installed. The view still
   * lists it, with this reason, and the engine refuses a sign-in with it,
   * except for `notConfigured` on a method with a field to give, which the
   * environment alone leaves unset (`canSignInWith`): the sign-in goes on,
   * the reason is a note, and the provider refuses one still not set up.
   */
  unavailable: Schema.optionalKey(CredentialError),
}).check(
  Schema.makeFilter(
    (method: {
      readonly name: string
      readonly fields: ReadonlyArray<{ readonly name: string }>
      readonly oneOf?: ReadonlyArray<ReadonlyArray<string>>
    }) =>
      (method.oneOf ?? []).flatMap((group, at) =>
        group.flatMap((name, index) =>
          method.fields.some((field) => field.name === name)
            ? []
            : [{ path: ["oneOf", at, index], issue: `${method.name} has no field ${name}.` }],
        ),
      ),
  ),
)
export type Method = typeof Method.Type

/**
 * A level of target: account, role, project, tenant, subscription, host.
 * GitAuth chooses its levels before signing in; the clouds choose theirs
 * after.
 */
export const Level = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  chosen: Wire.Level.schema.fields.chosen,
  /**
   * The person may choose no target here: an Azure tenant-level sign-in has
   * no subscription. False when absent. A pin always names a target.
   */
  optional: Schema.optionalKey(Schema.Boolean),
  /**
   * The person may also type a target here that `targets` does not list: a
   * self-hosted instance's host. `label` names that choice ("Other
   * instance…"), and `placeholder` is an example of what to type. Absent
   * when only a listed target can be chosen.
   */
  typed: Schema.optionalKey(
    Schema.Struct({ label: Schema.String, placeholder: Schema.optionalKey(Schema.String) }),
  ),
  /**
   * The provider can check, and sign in to, targets here beyond the one
   * chosen (`CredentialProvider.reach` and `signInTo`): an Azure tenant a
   * runbook acts in beside its own. False when absent.
   */
  reach: Schema.optionalKey(Schema.Boolean),
})
export type Level = typeof Level.Type

/**
 * Where a target stands for the sign-in, as `reach` answers it: a token for
 * it is `reachable`; it `needsMfa` or `needsSignIn` first, which `signInTo`
 * does; the account has `noAccess` to it; or the provider could not tell
 * (`unknown`), as a network failure. The wire's own set.
 */
export const ReachStatus = Wire.ReachStatus
export type ReachStatus = typeof ReachStatus.Type

/** One target `reach` checked. */
export const Reached = Schema.Struct({
  id: Schema.String,
  status: ReachStatus,
  /** What the target is called, when the provider knows it. */
  name: Schema.optionalKey(Schema.String),
  /** Why it is not reachable, in the provider's words. */
  message: Schema.optionalKey(Schema.String),
})
export type Reached = typeof Reached.Type

/**
 * The most code points a typed target may have: the most the wire's
 * `targetsParams.typed` takes (plugin/credential.schema.json). The engine
 * refuses a longer one before it calls the provider.
 */
export const MAX_TYPED_TARGET = 1024

/**
 * The most code points one sign-in field may hold. A provider is sent all
 * of a sign-in's fields in one line, which holds at most 1 MiB
 * (`LIMITS.maxLineBytes`). What a field holds is far less: a Google
 * service account's JSON key is about 2.4 KB, an AWS secret access key 40
 * characters and a token about 100. This is more than ten times the key
 * file, and leaves the line room for every field a method has. The engine
 * fails a sign-in with a longer one before it calls the provider.
 */
export const MAX_SIGN_IN_FIELD = 32 * 1024

/** What `describe` returns: everything the auth view draws before anything is signed in. */
export const ProviderInfo = Schema.Struct({
  methods: Schema.Array(Method),
  /** In the order they are chosen. */
  levels: Schema.Array(Level),
  /** The detection sources it names itself: cli, adc, gcloud. */
  sources: Schema.Array(Schema.String),
  requirements: Schema.Array(Wire.RequirementKind),
  /**
   * Every env and output name it may set. The base environment strips the
   * credential blocks' `envNames` instead: those are known before any
   * provider starts.
   */
  names: Schema.Array(Schema.String),
})
export type ProviderInfo = typeof ProviderInfo.Type

/** A value a `values` source holds. */
export interface SourceValue {
  readonly value: Redacted.Redacted<string>
  /**
   * A sensitive output, or a value `env` marked sensitive. A plugin-backed
   * provider holds it as a secret it knows, which no identity, target,
   * prompt or error may carry.
   */
  readonly secret: boolean
}

/**
 * A detection source after the engine resolved it: an `outputs` source
 * becomes the values it read. A block also detects from a `values` source
 * of its own last values, under the names `env` gave them, `from` its own
 * id, when its session resumes and when its provider has lost its login: a
 * provider finds its login in them and checks it as it checks any login it
 * detects.
 */
export type ResolvedSource =
  | { readonly kind: "env"; readonly prefix: Option.Option<string> }
  | {
      readonly kind: "values"
      readonly values: { readonly [name: string]: SourceValue }
      /** The id of the block the values were read from: the block itself, for its own saved values. A login found in them has it as its source. */
      readonly from: string
    }
  | { readonly kind: "named"; readonly name: string }

/**
 * What `detect` and `signIn` check an identity against. The provider
 * matches each pin its own way and refuses (`pinMismatch`) a login that
 * does not meet one, so the engine, which cannot resolve a domain or a
 * name to an id, takes the target the provider answers at a pinned level.
 */
export interface Constraints {
  readonly pins: CredentialRequest["pins"]
  readonly requirements: ReadonlyArray<Requirement>
}

export interface Detected {
  readonly identity: Identity
  /** The source it was found in: env, cli, adc, or a values source's `from`. */
  readonly source: string
}

/** What a sign-in shows the person while it runs. */
export type SignInPrompt =
  | { readonly _tag: "OpenUrl"; readonly url: string; readonly code: Option.Option<string> }
  | { readonly _tag: "ShowCode"; readonly code: string }
  | { readonly _tag: "Waiting" }

/** What a sign-in shows the person while it runs, then its identity. */
export type SignInEvent = SignInPrompt | { readonly _tag: "SignedIn"; readonly identity: Identity }

/** One value a run gets. A declared name that is not returned is unset. */
export interface CredentialValue {
  readonly name: string
  readonly value: Redacted.Redacted<string>
  /** False for a value the view may show: a region, an account id. */
  readonly sensitive: boolean
  readonly to: ReadonlyArray<"env" | "output">
  /**
   * The value is the absolute path of a file, or a folder, the provider
   * wrote inside its state directory for this credential, which only the
   * directory's owner may read.
   */
  readonly file: boolean
}

export interface CredentialEnv {
  readonly values: ReadonlyArray<CredentialValue>
  readonly expiresAt: Option.Option<DateTime.Utc>
}

/** One provider instance serves one block. Closing the scope it was opened in signs nothing out. */
export interface CredentialProvider {
  readonly describe: Effect.Effect<ProviderInfo, CredentialError>
  readonly detect: (
    sources: ReadonlyArray<ResolvedSource>,
    constraints: Constraints,
  ) => Effect.Effect<Option.Option<Detected>, CredentialError>
  /** Ends with exactly one `SignedIn`. Interrupting the stream cancels the sign-in. */
  readonly signIn: (
    method: string,
    fields: { readonly [name: string]: Redacted.Redacted<string> },
    constraints: Constraints,
  ) => Stream.Stream<SignInEvent, CredentialError>
  /**
   * The targets at `level` under `parent`. With `typed`, what the person
   * typed at a level that takes it (`Level.typed`), which the engine sends
   * only for an id the level does not list: the provider checks it as it
   * checks a pin, and answers with the one target it names, or fails with
   * `invalidParams` saying what it expected.
   */
  readonly targets: (
    level: string,
    parent: Option.Option<string>,
    typed: Option.Option<string>,
  ) => Effect.Effect<ReadonlyArray<Target>, CredentialError>
  /**
   * The chosen target id at each level, by level name: null where an
   * optional level has none. The engine sends no null for a level that is
   * not optional: a provider's null there settled it already.
   */
  readonly select: (targets: {
    readonly [level: string]: string | null
  }) => Effect.Effect<Identity, CredentialError>
  /**
   * The only call that returns secret values. The provider first refreshes a
   * credential that has expired or expires within `EXPIRY_WARNING_MILLIS`,
   * if it can, and `expiresAt` is the new expiry.
   */
  readonly env: Effect.Effect<CredentialEnv, CredentialError>
  /** Drops what the provider holds and deletes the files it wrote. */
  readonly signOut: Effect.Effect<void, CredentialError>
  /**
   * Where each target `ids` names at `level` stands for the sign-in
   * (`ReachStatus`), one answer for each. It asks for a token for each and
   * changes nothing. A plugin-backed provider has it, and refuses a level it
   * did not describe with `reach: true`; an in-process one has none. A call
   * that fails fails the whole.
   */
  readonly reach?: (
    level: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<Reached>, CredentialError>
  /**
   * Signs in to one more target at `level`, with the sign-in's own method:
   * the prompts of a sign-in, and the stream ends once the person has
   * signed in. The identity is the block's, as it was; the block's chosen
   * target is still the one the sign-in uses afterwards, also when it fails
   * or is cancelled, unless the provider says otherwise (`notSignedIn`
   * until a choice is made again). A sign-in with no person in it (a
   * service principal) is refused. Present where `reach` is.
   */
  readonly signInTo?: (level: string, id: string) => Stream.Stream<SignInPrompt, CredentialError>
}

export interface ProviderConfig {
  /**
   * A private directory for this block, under the session's state. A
   * resumed session opens the block with the same one after the app
   * restarts, so a file `env` named before is still there.
   */
  readonly stateDir: string
  /**
   * The environment the provider runs with: its process's, or what an
   * in-process provider reads for an `env` detection source. The engine
   * builds it (`providerEnvironment` in `../engine/env.ts`).
   */
  readonly environment: ReadonlyMap<string, Redacted.Redacted<string>>
  readonly caBundleFile: Option.Option<string>
  readonly proxy: Option.Option<string>
  /** The block's own, from its request: a default region, a default zone. */
  readonly settings: CredentialRequest["settings"]
}

/**
 * Opens a block's provider by the name its block declares. Plugin-backed
 * providers start their binary through `PluginProcess`; in-process ones are
 * constructed. A name with no provider fails with `providerFailed`.
 */
export class CredentialProviders extends Context.Service<
  CredentialProviders,
  {
    readonly open: (
      provider: string,
      config: ProviderConfig,
    ) => Effect.Effect<CredentialProvider, CredentialError, Scope.Scope>
  }
>()("@runbooks/core/credential/CredentialProviders") {}

/**
 * Providers none of which opens: each fails with `providerFailed`, saying
 * that `runner`, as "runbooks test", does not run them yet. The CLI's
 * tests run with these where a test gives no providers of its own
 * (`NoCredentialProviders`).
 */
export const noCredentialProviders = (runner: string): Layer.Layer<CredentialProviders> =>
  Layer.succeed(CredentialProviders, {
    open: (provider) =>
      Effect.fail(
        new CredentialError({
          kind: "providerFailed",
          message: `${runner} does not run credential providers yet, so ${provider} cannot sign in.`,
        }),
      ),
  })
