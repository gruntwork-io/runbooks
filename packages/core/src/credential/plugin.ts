import path from "node:path"
import {
  Effect,
  Exit,
  Latch,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import {
  CredentialError,
  MAX_REACH_ID,
  reachIdIssue,
  Requirement,
} from "@runbooks/blocks-core/contract"
import { MIN_SECRET_LENGTH, redactSecrets } from "../domain/vcs/redact.ts"
import * as Wire from "../plugin/generated/credential.ts"
import {
  type Method as WireMethod,
  PluginProcess,
  type PluginProtocol,
  type PluginRemoteError,
  type PluginSession,
  type PluginTransportError,
  type StreamItem,
  type StreamMethod,
} from "../plugin/transport.ts"
import { errorMessage } from "../errors/message.ts"
import { ISSUES_URL } from "../links.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { bugInRunbooks } from "../errors/bug.ts"
import { characterCount, quoteLines } from "../services/ProcessSpawner.ts"
import {
  type Constraints,
  CHOICE_PARENT_TOO_LONG,
  type CredentialEnv,
  type CredentialProvider,
  CredentialProviders,
  type CredentialValue,
  Identity,
  MAX_CHOICE_PARENT,
  type ProviderConfig,
  ProviderInfo,
  type Reached,
  type ResolvedSource,
  type SignInEvent,
  type SignInPrompt,
  type Target,
} from "./provider.ts"
import { holdsInvisibleCharacter } from "../document/invisible.ts"
import { shownTargetName } from "./lifecycle.ts"
import { isOwnerOnly, modeText } from "./stateDir.ts"

export const CREDENTIAL_LIMITS = {
  configure: 30_000,
  detect: 120_000,
  targets: 120_000,
  select: 120_000,
  reach: 45_000,
  choices: 30_000,
  env: 120_000,
  signOut: 60_000,
  signIn: 15 * 60_000,
  signInTo: 15 * 60_000,
} as const

/** How long before its method's limit a plugin answers `timedOut`. */
export const ANSWER_BEFORE_LIMIT_MILLIS = 1_000

export const CREDENTIAL_CALL_BOUNDS = {
  call:
    CREDENTIAL_LIMITS.configure +
    Math.max(
      CREDENTIAL_LIMITS.detect,
      CREDENTIAL_LIMITS.targets,
      CREDENTIAL_LIMITS.select,
      CREDENTIAL_LIMITS.reach,
      CREDENTIAL_LIMITS.choices,
      CREDENTIAL_LIMITS.env,
      CREDENTIAL_LIMITS.signOut,
    ),
  signIn:
    CREDENTIAL_LIMITS.configure + Math.max(CREDENTIAL_LIMITS.signIn, CREDENTIAL_LIMITS.signInTo),
} as const

const method = <P, R>(
  name: keyof typeof CREDENTIAL_LIMITS,
  params: Schema.Codec<P, unknown>,
  result: Schema.Codec<R, unknown>,
): WireMethod<P, R> => ({ name, params, result, timeoutMillis: CREDENTIAL_LIMITS[name] })

const Configure = method("configure", Wire.ConfigureParams, Wire.ConfigureResult)
const Detect = method("detect", Wire.DetectParams, Wire.DetectResult)
const SignIn: StreamMethod<Wire.SignInParams, Wire.SignInPrompt, Wire.SignInResult> = {
  ...method("signIn", Wire.SignInParams, Wire.SignInResult),
  notification: { method: "signIn.prompt", params: Wire.SignInPrompt },
}
const Targets = method("targets", Wire.TargetsParams, Wire.TargetsResult)
const Select = method("select", Wire.SelectParams, Wire.SelectResult)
const Reach = method("reach", Wire.ReachParams, Wire.ReachResult)
const SignInTo: StreamMethod<Wire.SignInToParams, Wire.SignInPrompt, Wire.SignInToResult> = {
  ...method("signInTo", Wire.SignInToParams, Wire.SignInToResult),
  notification: { method: "signIn.prompt", params: Wire.SignInPrompt },
}
const Choices = method("choices", Wire.ChoicesParams, Wire.ChoicesResult)
const Env = method("env", Schema.Struct({}), Wire.EnvResult)
const SignOut = method("signOut", Schema.Struct({}), Wire.SignOutResult)

export const CREDENTIAL_PROTOCOL: PluginProtocol<
  Wire.ErrorKind,
  Wire.ConfigureParams,
  Wire.ConfigureResult
> = {
  kind: "credential",
  errorKinds: Wire.ErrorKind.literals,
  configure: Configure,
  methods: [Detect, SignIn, Targets, Select, Reach, SignInTo, Choices, Env, SignOut],
}

const fixedPartOf = (info: ProviderInfo) =>
  JSON.stringify({ levels: info.levels, names: info.names, requirements: info.requirements })

export const stringsIn = (value: unknown): ReadonlyArray<string> => {
  const found: Array<string> = []
  const seen = new Set<object>()
  const pending: Array<unknown> = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    if (typeof next === "string") found.push(next)
    else if (Predicate.isObjectOrArray(next) && !seen.has(next)) {
      seen.add(next)
      for (const [key, inner] of Object.entries(next)) {
        if (!Array.isArray(next)) found.push(key)
        pending.push(inner)
      }
    }
  }
  return found
}

export const MAX_REACH_IDS = 100

const MAX_KNOWN_SECRETS = 256

type Session = PluginSession<Wire.ErrorKind, Wire.ConfigureResult>

interface Running {
  readonly session: Session
  readonly scope: Scope.Closeable
}

const lastWritten = (stderr: string, cut: boolean): string => {
  const written = (cut ? stderr.slice(stderr.indexOf("\n") + 1 || stderr.length) : stderr).trimEnd()
  if (written === "") return ""
  const lines = quoteLines(redactSecrets(written).split(/\r?\n/u))
  return ` It last wrote to standard error:\n${lines.join("\n")}`
}

const QUOTED_VERSION = /^\d{1,4}$/u

const KIB = 1024
const MIB = 1024 * KIB

const sizeText = (bytes: number): string => {
  const [unit, size] = bytes >= MIB ? ["MiB", MIB] : bytes >= KIB ? ["KiB", KIB] : ["bytes", 1]
  return `${Number((bytes / size).toFixed(1))} ${unit}`
}

const PAST_A_LIMIT = `so Runbooks stopped it. Try again, and if it happens again, report it at ${ISSUES_URL}.`

const transportMessage = (plugin: string, error: PluginTransportError): string => {
  const name = `The ${plugin} credential plugin`
  switch (error._tag) {
    case "PluginNotInstalled":
      return `${name} is not installed for ${error.platform} at "${error.binary}". ${error.whenMissing}`
    case "PluginHashMismatch":
      return `${name}'s binary "${error.binary}" is not the one this app pins, so it did not start. ${error.whenMissing}`
    case "PluginSpawnFailed":
      return `${name} could not start: ${error.message}`
    case "PluginUnsupportedProtocolVersion":
      return error.offered !== undefined && QUOTED_VERSION.test(error.offered)
        ? `${name} speaks protocol ${error.offered}; this app speaks ${error.supported}.`
        : `${name} speaks another protocol version; this app speaks ${error.supported}.`
    case "PluginProtocolViolation":
      return `${name} broke the protocol: ${error.message}`
    case "PluginExited":
      return `${name} stopped${error.code === undefined ? "" : ` with exit code ${error.code}`}${error.signal === undefined ? "" : ` on ${error.signal}`}.${lastWritten(error.stderr, error.stderrCut === true)}`
    case "PluginTimedOut":
      return `${name} did not answer ${error.method} within ${Math.round(error.afterMillis / 1000)} seconds.`
    case "PluginTooLarge":
      switch (error.limit) {
        case "line":
          return `${name} sent a line of more than ${sizeText(error.max)}, ${PAST_A_LIMIT}`
        case "streamItems":
          return `${name} sent more than ${error.max.toLocaleString("en-US")} sign-in prompts, ${PAST_A_LIMIT}`
        case "streamBytes":
          return `${name} sent more than ${sizeText(error.max)} of sign-in prompts before Runbooks took them, ${PAST_A_LIMIT}`
      }
  }
}

const RequirementsData = Schema.Array(Requirement)
const ToolData = Schema.Struct({ tool: Schema.String, installUrl: Schema.String })
const decodeIdentity = Schema.decodeUnknownEffect(Schema.toCodecJson(Identity))
const decodeInfo = Schema.decodeUnknownEffect(Schema.toCodecJson(ProviderInfo))
const decodeExpiry = Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.DateTimeUtc))

function interactionOf(data: {
  readonly [field: string]: unknown
}): NonNullable<CredentialError["interaction"]> | undefined {
  const named = Option.getOrUndefined(
    Schema.decodeUnknownOption(Wire.InteractionRequiredData)({
      ...data,
      kind: "interactionRequired",
    }),
  )
  if (named === undefined) return undefined
  const { level, id, name } = named
  if (
    level.length > MAX_REACH_ID ||
    id === "" ||
    reachIdIssue(id) !== undefined ||
    holdsInvisibleCharacter(id)
  )
    return undefined
  return { level, id, ...(name === undefined ? {} : { name: shownTargetName(name) }) }
}

const constraintsOf = (constraints: Constraints) => ({
  pins: { ...constraints.pins },
  requirements: constraints.requirements.map((requirement) => ({ ...requirement })),
})

const oneAtATime = () => {
  const gone = Latch.makeUnsafe(true)
  const held: { running: Running | undefined } = { running: undefined }
  const retire = (which: Running | undefined) =>
    Effect.uninterruptible(
      Effect.suspend(() => {
        if (which === undefined || held.running !== which) return Effect.void
        held.running = undefined
        gone.closeUnsafe()
        return Effect.ensuring(Scope.close(which.scope, Exit.void), gone.open)
      }),
    )
  return { held, retire, gone: gone.await }
}

export const openPluginProvider = (
  plugin: string,
  config: ProviderConfig,
): Effect.Effect<CredentialProvider, never, Scope.Scope | PluginProcess | FileSystem> =>
  Effect.gen(function* () {
    const owner = yield* PluginProcess
    const files = yield* FileSystem
    const scope = yield* Effect.scope
    const starting = yield* Semaphore.make(1)
    const { held, retire, gone } = oneAtATime()
    let described: ProviderInfo | undefined
    const secrets: Array<Redacted.Redacted<string>> = []

    const failed = (message: string) => new CredentialError({ kind: "providerFailed", message })
    const name = `The ${plugin} credential plugin`

    const remember = (value: string) => {
      if (value.length < MIN_SECRET_LENGTH) return
      if (secrets.some((known) => Redacted.value(known) === value)) return
      secrets.push(Redacted.make(value))
      if (secrets.length > MAX_KNOWN_SECRETS) secrets.shift()
    }
    const holdsSecret = (value: unknown) => {
      const strings = stringsIn(value)
      return secrets.some((known) => strings.some((text) => text.includes(Redacted.value(known))))
    }
    const noSecretIn = (what: string, value: unknown): Effect.Effect<void, CredentialError> =>
      holdsSecret(value)
        ? Effect.fail(failed(`${name} put a secret in ${what}, so the app refused it.`))
        : Effect.void

    const configureParams = (fields: Parameters<Parameters<typeof owner.open>[3]>[0]) => ({
      ...fields,
      stateDir: config.stateDir,
      ...Option.match(config.caBundleFile, {
        onNone: () => ({}),
        onSome: (caBundleFile) => ({ caBundleFile }),
      }),
      ...Option.match(config.proxy, { onNone: () => ({}), onSome: (proxy) => ({ proxy }) }),
      settings: config.settings,
      ...(config.detectionOff && { detectionOff: config.detectionOff }),
    })

    const ensure: Effect.Effect<Running, CredentialError> = starting.withPermit(
      Effect.gen(function* () {
        if (held.running !== undefined) {
          if (yield* held.running.session.isOpen) return held.running
          yield* retire(held.running)
        }
        yield* gone
        const own = yield* Scope.fork(scope)
        const session = yield* owner
          .open(
            CREDENTIAL_PROTOCOL,
            plugin,
            Object.fromEntries(config.environment),
            configureParams,
          )
          .pipe(
            Scope.provide(own),
            Effect.mapError(errorOf),
            Effect.onError(() => Scope.close(own, Exit.void)),
          )
        const info = yield* infoOf(session.configured).pipe(
          Effect.onError(() => Scope.close(own, Exit.void)),
        )
        if (described !== undefined && fixedPartOf(info) !== fixedPartOf(described)) {
          yield* Scope.close(own, Exit.void)
          return yield* failed(`${name} described itself differently when it started again.`)
        }
        described = info
        held.running = { session, scope: own }
        return held.running
      }),
    )

    const errorOf = (
      error: PluginTransportError | PluginRemoteError<Wire.ErrorKind>,
    ): CredentialError => {
      if (error._tag !== "PluginRemoteError") {
        const message = transportMessage(plugin, error)
        return holdsSecret([message, error._tag === "PluginExited" ? error.stderr : ""])
          ? failed(`${name} failed, and what it said held a secret, so the app does not show it.`)
          : failed(message)
      }
      if (holdsSecret([error.message, error.data, error.rawKind]))
        return failed(`${name} put a secret in an error, so the app does not show it.`)
      const message =
        error.kind === "unknown"
          ? `${error.message} (${name} answered with error kind ${error.rawKind}, which this app does not know.)`
          : error.message
      const unmet = Option.getOrUndefined(
        Schema.decodeUnknownOption(RequirementsData)(error.data["unmet"]),
      )
      const tool = Option.getOrUndefined(Schema.decodeUnknownOption(ToolData)(error.data))
      const interaction =
        error.kind === "interactionRequired" ? interactionOf(error.data) : undefined
      return new CredentialError({
        kind: error.kind,
        message,
        ...(error.kind === "requirementNotMet" && unmet !== undefined ? { unmet } : {}),
        ...(error.kind === "toolMissing" && tool !== undefined
          ? { tool: { name: tool.tool, installUrl: tool.installUrl } }
          : {}),
        ...(interaction === undefined ? {} : { interaction }),
      })
    }

    const withSession = <A>(
      use: (
        session: Session,
        current: Running,
      ) => Effect.Effect<
        A,
        PluginTransportError | PluginRemoteError<Wire.ErrorKind> | CredentialError
      >,
    ): Effect.Effect<A, CredentialError> =>
      Effect.flatMap(ensure, (current) =>
        use(current.session, current).pipe(
          Effect.catch((error) =>
            error._tag === "CredentialError"
              ? Effect.fail(error)
              : Effect.andThen(
                  error._tag === "PluginRemoteError" ? Effect.void : retire(current),
                  Effect.fail(errorOf(error)),
                ),
          ),
          Effect.onInterrupt(() => retire(current)),
        ),
      )

    const infoOf = (configured: Wire.ConfigureResult) =>
      decodeInfo({
        methods: configured.methods.map((offered) => ({
          name: offered.name,
          label: offered.label,
          fields: offered.fields.map(({ name: field, label, required, secret, choices }) => ({
            name: field,
            label,
            required,
            secret,
            ...(choices === undefined
              ? {}
              : {
                  choices: choices.map(({ value, label: text, detail, unavailable }) => ({
                    value,
                    label: text,
                    ...(detail === undefined ? {} : { detail }),
                    ...(unavailable === undefined ? {} : { unavailable }),
                  })),
                }),
          })),
          ...(offered.oneOf === undefined ? {} : { oneOf: offered.oneOf }),
          ...(offered.unavailable === undefined
            ? {}
            : {
                unavailable: {
                  _tag: "CredentialError",
                  kind: offered.unavailable.kind,
                  message: offered.unavailable.message,
                },
              }),
        })),
        levels: configured.levels,
        sources: configured.sources,
        requirements: configured.requirements,
        names: configured.names,
        ...(configured.choiceLists === undefined ? {} : { choiceLists: configured.choiceLists }),
      }).pipe(
        Effect.mapError(() => failed(`${name} described itself in a way this app cannot use.`)),
      )

    const identityOf = (current: Running, what: string, wire: Wire.Identity) =>
      Effect.andThen(
        noSecretIn(what, wire),
        Effect.mapError(decodeIdentity(wire), () =>
          failed(`${name} answered ${what} with an identity this app cannot read.`),
        ),
      ).pipe(Effect.tapError(() => retire(current)))

    const sourceOf = (source: ResolvedSource): Wire.Source => {
      switch (source.kind) {
        case "env":
          return Option.match(source.prefix, {
            onNone: () => ({ kind: "env" }),
            onSome: (prefix) => ({ kind: "env", prefix }),
          })
        case "values":
          return {
            kind: "values",
            from: source.from,
            values: Object.fromEntries(
              Object.entries(source.values).map(([key, { value }]) => [key, Redacted.value(value)]),
            ),
          }
        case "named":
          return { kind: "named", name: source.name }
      }
    }

    const checkFile = (value: Wire.EnvValue) =>
      Effect.gen(function* () {
        const where = `${name} named ${value.name} a credential file`
        if (!path.isAbsolute(value.value)) return yield* failed(`${where} by a relative path.`)
        if (!(yield* files.isContainedInReal(value.value, config.stateDir)))
          return yield* failed(`${where} outside its state folder ${config.stateDir}.`)
        const stat = yield* files
          .stat(value.value)
          .pipe(
            Effect.mapError((error) =>
              failed(
                error._tag === "FileNotFoundError"
                  ? `${where} that is not there.`
                  : `${where} that can't be read: ${errorMessage(error.cause)}.`,
              ),
            ),
          )
        if (!isOwnerOnly(stat.mode))
          return yield* failed(`${where} that others can read (mode ${modeText(stat.mode)}).`)
      })

    const envOf = (wire: Wire.EnvResult) =>
      Effect.gen(function* () {
        const info = described
        for (const value of wire.values) if (value.sensitive) remember(value.value)
        const seen = new Set<string>()
        for (const value of wire.values) {
          if (info !== undefined && !info.names.includes(value.name))
            return yield* failed(`${name} returned ${value.name}, a name it did not declare.`)
          if (seen.has(value.name)) return yield* failed(`${name} returned ${value.name} twice.`)
          seen.add(value.name)
          if (!value.sensitive && holdsSecret(value.value))
            return yield* failed(
              `${name} returned a secret in ${value.name} without marking it sensitive.`,
            )
          if (value.file) yield* checkFile(value)
        }
        const expiresAt =
          wire.expiresAt === undefined
            ? Option.none()
            : Option.some(
                yield* decodeExpiry(wire.expiresAt).pipe(
                  Effect.mapError(() => failed(`${name} returned an expiry this app cannot read.`)),
                ),
              )
        return {
          values: wire.values.map((value): CredentialValue => ({
            name: value.name,
            value: Redacted.make(value.value),
            sensitive: value.sensitive,
            to: value.to,
            file: value.file,
          })),
          expiresAt,
        } satisfies CredentialEnv
      })

    const promptOf = (prompt: Wire.SignInPrompt): Effect.Effect<SignInPrompt, CredentialError> =>
      Effect.gen(function* () {
        yield* noSecretIn("a sign-in prompt", prompt)
        switch (prompt.kind) {
          case "openUrl":
            if (prompt.url === undefined)
              return yield* failed(`${name} asked to open a page without naming it.`)
            return { _tag: "OpenUrl", url: prompt.url, code: Option.fromUndefinedOr(prompt.code) }
          case "showCode":
            if (prompt.code === undefined)
              return yield* failed(`${name} asked to show a code without giving it.`)
            return { _tag: "ShowCode", code: prompt.code }
          case "waiting":
            return { _tag: "Waiting" }
        }
      })

    const prompting = <R, E>(
      current: Running,
      stream: Stream.Stream<
        StreamItem<Wire.SignInPrompt, R>,
        PluginTransportError | PluginRemoteError<Wire.ErrorKind>
      >,
      ended: (result: R) => Effect.Effect<ReadonlyArray<E>, CredentialError>,
    ): Stream.Stream<SignInPrompt | E, CredentialError> => {
      let answered = false
      return stream.pipe(
        Stream.mapEffect(
          (item): Effect.Effect<ReadonlyArray<SignInPrompt | E>, CredentialError> => {
            if (item._tag === "Notification")
              return Effect.map(promptOf(item.params), (prompt) => [prompt])
            answered = true
            return ended(item.result)
          },
        ),
        Stream.flattenIterable,
        Stream.catch((error) => {
          if (error._tag === "PluginRemoteError") answered = true
          return Stream.fail(error._tag === "CredentialError" ? error : errorOf(error))
        }),
        Stream.ensuring(Effect.suspend(() => (answered ? Effect.void : retire(current)))),
      )
    }

    return {
      describe: Effect.flatMap(ensure, () =>
        described === undefined
          ? bugInRunbooks("a started session had not described itself")
          : Effect.succeed(described),
      ),

      detect: (sources, constraints) =>
        withSession((session, current) =>
          Effect.gen(function* () {
            for (const source of sources)
              if (source.kind === "values")
                for (const { value, secret } of Object.values(source.values))
                  if (secret) remember(Redacted.value(value))
            const result = yield* session.call(Detect, {
              sources: sources.map(sourceOf),
              ...constraintsOf(constraints),
            })
            if (!result.found) return Option.none()
            yield* noSecretIn("a detection source's name", result.source).pipe(
              Effect.tapError(() => retire(current)),
            )
            const identity = yield* identityOf(current, "detect", result.identity)
            return Option.some({ identity, source: result.source })
          }),
        ),

      signIn: (chosen, fields, constraints) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const current = yield* ensure
            const offered = described?.methods.find((each) => each.name === chosen)
            for (const field of offered?.fields ?? [])
              if (field.secret && Object.hasOwn(fields, field.name))
                remember(Redacted.value(fields[field.name] as Redacted.Redacted<string>))
            return prompting(
              current,
              current.session.stream(SignIn, {
                method: chosen,
                fields: Object.fromEntries(
                  Object.entries(fields).map(([field, value]) => [field, Redacted.value(value)]),
                ),
                ...constraintsOf(constraints),
              }),
              (identity) =>
                Effect.map(
                  identityOf(current, "signIn", identity),
                  (signedIn): ReadonlyArray<SignInEvent> => [
                    { _tag: "SignedIn", identity: signedIn },
                  ],
                ),
            )
          }),
        ),

      targets: (level, parent, typed) =>
        withSession((session) =>
          Effect.gen(function* () {
            const result = yield* session.call(Targets, {
              level,
              ...Option.match(parent, { onNone: () => ({}), onSome: (id) => ({ parent: id }) }),
              ...Option.match(typed, { onNone: () => ({}), onSome: (text) => ({ typed: text }) }),
            })
            yield* noSecretIn("a target", result.targets)
            const targets = result.targets.map(({ id, name: label }): Target => ({
              id,
              name: label,
            }))
            return result.more === true ? Object.assign(targets, { more: true as const }) : targets
          }),
        ),

      select: (targets) =>
        withSession((session, current) =>
          Effect.flatMap(session.call(Select, { targets: { ...targets } }), (identity) =>
            identityOf(current, "select", identity),
          ),
        ),

      reach: (level, ids) =>
        ids.length > MAX_REACH_IDS
          ? Effect.fail(
              new CredentialError({
                kind: "invalidParams",
                message: `reach takes at most ${MAX_REACH_IDS} targets, not ${ids.length}.`,
              }),
            )
          : withSession((session) =>
              Effect.gen(function* () {
                const result = yield* session.call(Reach, { level, ids })
                yield* noSecretIn("a reach answer", result.targets)
                return result.targets.map(({ id, status, name: label, message }): Reached => ({
                  id,
                  status,
                  ...(label === undefined ? {} : { name: label }),
                  ...(message === undefined ? {} : { message }),
                }))
              }),
            ),

      signInTo: (level, id) =>
        Stream.unwrap(
          Effect.map(ensure, (current) =>
            prompting(current, current.session.stream(SignInTo, { level, id }), () =>
              Effect.succeed([]),
            ),
          ),
        ),

      choices: (list, parent) =>
        Option.exists(parent, (id) => characterCount(id) > MAX_CHOICE_PARENT)
          ? Effect.fail(
              new CredentialError({
                kind: "invalidParams",
                message: CHOICE_PARENT_TOO_LONG,
              }),
            )
          : withSession((session) =>
              Effect.gen(function* () {
                const result = yield* session.call(Choices, {
                  list,
                  ...Option.match(parent, { onNone: () => ({}), onSome: (id) => ({ parent: id }) }),
                })
                yield* noSecretIn("a choice", result.choices)
                return result.choices.flatMap(({ value, label, detail, unavailable }) =>
                  unavailable === undefined
                    ? [{ value, label, ...(detail === undefined ? {} : { detail }) }]
                    : [],
                )
              }),
            ),

      env: withSession((session) => Effect.flatMap(session.call(Env, {}), envOf)),

      signOut: Effect.flatMap(ensure, (current) =>
        withSession((session) => session.call(SignOut, {})).pipe(
          Effect.ensuring(retire(current)),
          Effect.asVoid,
        ),
      ),
    } satisfies CredentialProvider
  })

export const pluginCredentialProviders: Layer.Layer<
  CredentialProviders,
  never,
  PluginProcess | FileSystem
> = Layer.effect(
  CredentialProviders,
  Effect.gen(function* () {
    const owner = yield* PluginProcess
    const files = yield* FileSystem
    return CredentialProviders.of({
      open: (plugin, config) =>
        openPluginProvider(plugin, config).pipe(
          Effect.provideService(PluginProcess, owner),
          Effect.provideService(FileSystem, files),
        ),
    })
  }),
)
