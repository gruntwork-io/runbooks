import type { EnvPrefix } from "@runbooks/blocks-core/given"
import type { DateTime, Option, Redacted, Scope, Stream } from "effect"
import { Context, Effect, Layer, Schema } from "effect"
import { CredentialError, Requirement } from "@runbooks/blocks-core/contract"
import * as Wire from "../plugin/generated/credential.ts"

const MAX_FOUND_IN = 10
export const MAX_FOUND_IN_CHARS = 32

export const Target = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  foundIn: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_FOUND_IN_CHARS))).check(
      Schema.isMaxLength(MAX_FOUND_IN),
    ),
  ),
  default: Schema.optionalKey(Schema.Literal(true)),
})
export type Target = typeof Target.Type

/** `more` is there when the provider left targets out. */
export type TargetList = ReadonlyArray<Target> & { readonly more?: true }

export const IdentityKind = Wire.Identity.schema.fields.kind
export type IdentityKind = typeof IdentityKind.Type

const MAX_WARNINGS = 10

export const Identity = Schema.Struct({
  principal: Schema.String,
  unnamed: Schema.optionalKey(Schema.Literal(true)),
  kind: IdentityKind,
  method: Schema.String,
  targets: Schema.Record(Schema.String, Schema.NullOr(Target)),
  noTarget: Schema.optionalKey(Schema.Array(Schema.String)),
  expiresAt: Schema.optionalKey(Schema.DateTimeUtc),
  warnings: Schema.optionalKey(
    Schema.Array(Schema.Struct({ message: Schema.String })).check(Schema.isMaxLength(MAX_WARNINGS)),
  ),
})
export type Identity = typeof Identity.Type

export const MAX_CHOICES = 1_000

const FieldChoice = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  unavailable: Schema.optionalKey(Schema.String),
})
type FieldChoice = typeof FieldChoice.Type

export const mapChoiceTexts = (choice: FieldChoice, to: (text: string) => string): FieldChoice => ({
  value: choice.value,
  label: to(choice.label),
  ...(choice.detail === undefined ? {} : { detail: to(choice.detail) }),
  ...(choice.unavailable === undefined ? {} : { unavailable: to(choice.unavailable) }),
})

export const FieldChoices = Schema.Array(FieldChoice).check(Schema.isMaxLength(MAX_CHOICES))

const fieldParts = {
  name: Schema.String,
  label: Schema.String,
  required: Schema.Boolean,
}

export const MethodField = Schema.Union([
  Schema.Struct({
    ...fieldParts,
    secret: Schema.Literal(false),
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

const MAX_ONE_OF = 10

export const Method = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  fields: Schema.Array(MethodField),
  oneOf: Schema.optionalKey(
    Schema.Array(
      Schema.Array(Schema.String).check(Schema.isMinLength(2), Schema.isMaxLength(MAX_ONE_OF)),
    ).check(Schema.isMaxLength(MAX_ONE_OF)),
  ),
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

export const Level = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  chosen: Wire.Level.schema.fields.chosen,
  optional: Schema.optionalKey(Schema.Boolean),
  typed: Schema.optionalKey(
    Schema.Struct({ label: Schema.String, placeholder: Schema.optionalKey(Schema.String) }),
  ),
  reach: Schema.optionalKey(Schema.Boolean),
})
export type Level = typeof Level.Type

export const ReachStatus = Wire.ReachStatus
export type ReachStatus = typeof ReachStatus.Type

export const Reached = Schema.Struct({
  id: Schema.String,
  status: ReachStatus,
  name: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
})
export type Reached = typeof Reached.Type

export const MAX_TYPED_TARGET = 1024

export const MAX_CHOICE_PARENT = 256

export const CHOICE_PARENT_TOO_LONG = `Nothing is listed under a value of more than ${MAX_CHOICE_PARENT} characters.`

export const MAX_SIGN_IN_FIELD = 32 * 1024

export const ProviderInfo = Schema.Struct({
  methods: Schema.Array(Method),
  levels: Schema.Array(Level),
  sources: Schema.Array(Schema.String),
  requirements: Schema.Array(Wire.RequirementKind),
  names: Schema.Array(Schema.String),
  choiceLists: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ProviderInfo = typeof ProviderInfo.Type

export interface SourceValue {
  readonly value: Redacted.Redacted<string>
  readonly secret: boolean
}

export type ResolvedSource =
  | { readonly kind: "env"; readonly prefix: Option.Option<EnvPrefix> }
  | {
      readonly kind: "values"
      readonly values: { readonly [name: string]: SourceValue }
      readonly from: string
    }
  | { readonly kind: "named"; readonly name: string }

export interface Constraints {
  readonly pins: { readonly [level: string]: string }
  readonly requirements: ReadonlyArray<Requirement>
}

export interface Detected {
  readonly identity: Identity
  readonly source: string
}

export type SignInPrompt =
  | { readonly _tag: "OpenUrl"; readonly url: string; readonly code: Option.Option<string> }
  | { readonly _tag: "ShowCode"; readonly code: string }
  | { readonly _tag: "Waiting" }

export type SignInEvent = SignInPrompt | { readonly _tag: "SignedIn"; readonly identity: Identity }

export interface CredentialValue {
  readonly name: string
  readonly value: Redacted.Redacted<string>
  readonly sensitive: boolean
  readonly to: ReadonlyArray<"env" | "output">
  readonly file: boolean
}

export interface CredentialEnv {
  readonly values: ReadonlyArray<CredentialValue>
  readonly expiresAt: Option.Option<DateTime.Utc>
}

export interface Choice {
  readonly value: string
  readonly label: string
  readonly detail?: string
}

export interface CredentialProvider {
  readonly describe: Effect.Effect<ProviderInfo, CredentialError>
  readonly detect: (
    sources: ReadonlyArray<ResolvedSource>,
    constraints: Constraints,
  ) => Effect.Effect<Option.Option<Detected>, CredentialError>
  readonly signIn: (
    method: string,
    fields: { readonly [name: string]: Redacted.Redacted<string> },
    constraints: Constraints,
  ) => Stream.Stream<SignInEvent, CredentialError>
  readonly targets: (
    level: string,
    parent: Option.Option<string>,
    typed: Option.Option<string>,
  ) => Effect.Effect<TargetList, CredentialError>
  readonly select: (targets: {
    readonly [level: string]: string | null
  }) => Effect.Effect<Identity, CredentialError>
  readonly env: Effect.Effect<CredentialEnv, CredentialError>
  readonly signOut: Effect.Effect<void, CredentialError>
  readonly reach?: (
    level: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<Reached>, CredentialError>
  readonly signInTo?: (level: string, id: string) => Stream.Stream<SignInPrompt, CredentialError>
  /** A list of the signed-in target that no sign-in chooses from, such as its regions. */
  readonly choices?: (
    list: string,
    parent: Option.Option<string>,
  ) => Effect.Effect<ReadonlyArray<Choice>, CredentialError>
}

export interface ProviderConfig {
  readonly stateDir: string
  readonly environment: ReadonlyMap<string, Redacted.Redacted<string>>
  readonly caBundleFile: Option.Option<string>
  readonly proxy: Option.Option<string>
  readonly settings: { readonly [name: string]: string }
  readonly detectionOff?: true
}

export class CredentialProviders extends Context.Service<
  CredentialProviders,
  {
    readonly open: (
      provider: string,
      config: ProviderConfig,
    ) => Effect.Effect<CredentialProvider, CredentialError, Scope.Scope>
  }
>()("@runbooks/core/credential/CredentialProviders") {}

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
