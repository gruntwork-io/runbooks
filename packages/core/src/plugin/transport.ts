import type { Effect, Redacted, Scope, Stream } from "effect"
import { Context, Schema } from "effect"
import type { ConfigureParams } from "./generated/base.ts"

/** Must equal the protocol version the plugins speak. */
export const PROTOCOL_VERSION = "1"

export const PluginKind = Schema.Literals(["credential", "driver"])
export type PluginKind = typeof PluginKind.Type

export const Platform = Schema.Literals([
  "darwin-arm64",
  "darwin-amd64",
  "linux-arm64",
  "linux-amd64",
  "windows-amd64",
])
export type Platform = typeof Platform.Type

export const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(
  Schema.brand("Sha256"),
)
export type Sha256 = typeof Sha256.Type

export const PluginEntry = Schema.Struct({
  name: Schema.NonEmptyString,
  kind: PluginKind,
  version: Schema.NonEmptyString,
  sha256: Schema.Record(Schema.String, Sha256).check(Schema.isPropertyNames(Platform)),
})
export type PluginEntry = typeof PluginEntry.Type

const MAX_LINE_BYTES = 1024 * 1024

export const LIMITS = {
  callTimeoutMillis: 30_000,
  maxLineBytes: MAX_LINE_BYTES,
  maxStderrBytes: 64 * 1024,
  maxStreamItems: 10_000,
  maxStreamBytes: 4 * MAX_LINE_BYTES,
  /** At most the plugin's process group is killed after this: the plugin ends the rest itself. */
  exitGraceMillis: 5_000,
} as const

export class PluginNotInstalled extends Schema.TaggedError<PluginNotInstalled>()(
  "PluginNotInstalled",
  {
    plugin: Schema.String,
    platform: Schema.String,
    binary: Schema.String,
    whenMissing: Schema.String,
  },
) {}

export class PluginHashMismatch extends Schema.TaggedError<PluginHashMismatch>()(
  "PluginHashMismatch",
  {
    plugin: Schema.String,
    expected: Schema.String,
    actual: Schema.String,
    binary: Schema.String,
    whenMissing: Schema.String,
  },
) {}

export class PluginSpawnFailed extends Schema.TaggedError<PluginSpawnFailed>()(
  "PluginSpawnFailed",
  { plugin: Schema.String, message: Schema.String },
) {}

export class PluginUnsupportedProtocolVersion extends Schema.TaggedError<PluginUnsupportedProtocolVersion>()(
  "PluginUnsupportedProtocolVersion",
  { plugin: Schema.String, offered: Schema.optionalKey(Schema.String), supported: Schema.String },
) {}

export class PluginProtocolViolation extends Schema.TaggedError<PluginProtocolViolation>()(
  "PluginProtocolViolation",
  { plugin: Schema.String, message: Schema.String },
) {}

export class PluginExited extends Schema.TaggedError<PluginExited>()("PluginExited", {
  plugin: Schema.String,
  code: Schema.optionalKey(Schema.Int),
  signal: Schema.optionalKey(Schema.String),
  stderr: Schema.String,
  stderrCut: Schema.optionalKey(Schema.Boolean),
}) {}

export class PluginTimedOut extends Schema.TaggedError<PluginTimedOut>()("PluginTimedOut", {
  plugin: Schema.String,
  method: Schema.String,
  afterMillis: Schema.Int,
}) {}

export class PluginTooLarge extends Schema.TaggedError<PluginTooLarge>()("PluginTooLarge", {
  plugin: Schema.String,
  limit: Schema.Literals(["line", "streamItems", "streamBytes"]),
  max: Schema.Int,
}) {}

export const PluginTransportError = Schema.Union([
  PluginNotInstalled,
  PluginHashMismatch,
  PluginSpawnFailed,
  PluginUnsupportedProtocolVersion,
  PluginProtocolViolation,
  PluginExited,
  PluginTimedOut,
  PluginTooLarge,
])
export type PluginTransportError = typeof PluginTransportError.Type

export interface PluginRemoteError<K extends string> {
  readonly _tag: "PluginRemoteError"
  readonly plugin: string
  readonly method: string
  readonly kind: K | "unknown"
  readonly rawKind: string
  readonly message: string
  readonly data: { readonly [field: string]: unknown }
}

export interface Method<P, R> {
  readonly name: string
  readonly params: Schema.Codec<P, unknown>
  readonly result: Schema.Codec<R, unknown>
  readonly timeoutMillis?: number
}

export interface StreamMethod<P, N, R> extends Method<P, R> {
  readonly notification: { readonly method: string; readonly params: Schema.Codec<N, unknown> }
}

export type StreamItem<N, R> =
  | { readonly _tag: "Notification"; readonly params: N }
  | { readonly _tag: "Result"; readonly result: R }

export type PluginCaller = `runbooks/${string}`

export type ConfigureFields = Pick<
  ConfigureParams,
  "protocolVersion" | "caller" | "callTimeoutsMillis"
>

export type MethodLimit = Pick<Method<unknown, unknown>, "name" | "timeoutMillis">

export interface PluginProtocol<K extends string, P extends ConfigureFields, C> {
  readonly kind: PluginKind
  readonly errorKinds: ReadonlyArray<K>
  readonly configure: Method<P, C>
  readonly methods: ReadonlyArray<MethodLimit>
}

export const callTimeoutsOf = <K extends string, P extends ConfigureFields, C>(
  protocol: PluginProtocol<K, P, C>,
): { readonly [method: string]: number } =>
  Object.fromEntries(
    [protocol.configure, ...protocol.methods].map((method) => [
      method.name,
      method.timeoutMillis ?? LIMITS.callTimeoutMillis,
    ]),
  )

/** The protocol's only cancel is closing standard input, so a call given up ends the session. */
export interface PluginSession<K extends string, C> {
  readonly configured: C
  readonly isOpen: Effect.Effect<boolean>
  readonly call: <P, R>(
    method: Method<P, R>,
    params: P,
  ) => Effect.Effect<R, PluginTransportError | PluginRemoteError<K>>
  readonly stream: <P, N, R>(
    method: StreamMethod<P, N, R>,
    params: P,
  ) => Stream.Stream<StreamItem<N, R>, PluginTransportError | PluginRemoteError<K>>
}

export class PluginProcess extends Context.Service<
  PluginProcess,
  {
    readonly open: <K extends string, P extends ConfigureFields, C>(
      protocol: PluginProtocol<K, P, C>,
      plugin: string,
      env: { readonly [name: string]: Redacted.Redacted<string> },
      configure: (fields: ConfigureFields) => P,
    ) => Effect.Effect<
      PluginSession<K, C>,
      PluginTransportError | PluginRemoteError<K>,
      Scope.Scope
    >
  }
>()("@runbooks/core/plugin/PluginProcess") {}
