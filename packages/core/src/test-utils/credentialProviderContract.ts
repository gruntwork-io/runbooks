/**
 * The contract every credential provider keeps, checked through the
 * engine's own `CredentialProviders`: for a plugin, that is the credential
 * client and the transport owner, so the suite sees what the engine sees.
 * It runs against the fake in memory (`../credential/fake.test.ts`), the
 * fake as a process, and a released binary named by environment variables
 * (`packages/platform-node/src/integration/credential/contract.test.ts`,
 * whose header says how to run it).
 *
 * The offline cases need no account and no network: each sign-in they
 * make is refused before it would reach one, or waits until it is given
 * up. The cases that need a real account are in a group of their own,
 * tagged `[account]` in its name; a subject without account scenarios
 * does not register it, so a job without credentials runs the rest. The
 * refresh case there also needs the `refreshable` scenario, the
 * requirement case the `requirementNotMet` one, and the pin case the
 * `pinMismatch` one. Each entry of
 * `detections` registers `[account] detects <name>`, and each of
 * `signIns` the sign-in cases `signIn` has.
 *
 * A scenario holds secrets: the suite checks the scenarios before it
 * registers a case, naming each problem at its path and quoting no value
 * (a test's name may hold none of them), and it hides every value the
 * scenarios give from what any case reports or throws (`hiddenIn`).
 */
import { describe, expect, it } from "bun:test"
import path from "node:path"
import {
  Cause,
  Clock,
  DateTime,
  Effect,
  Exit,
  type Layer,
  Option,
  Redacted,
  Result,
  Schema,
  SchemaIssue,
  type Scope,
  Stream,
} from "effect"
import { type CredentialError, Requirement } from "@runbooks/blocks-core/contract"
import { EXPIRY_WARNING_MILLIS } from "../credential/lifecycle.ts"
import {
  type Constraints,
  type CredentialEnv,
  type CredentialProvider,
  CredentialProviders,
  MAX_TYPED_TARGET,
  type ProviderConfig,
  type ProviderInfo,
  type ResolvedSource,
} from "../credential/provider.ts"
import { stringsIn } from "../credential/plugin.ts"
import { isOwnerOnly, prepareStateDir } from "../credential/stateDir.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"

/** A name a shell can set. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The shortest value the suite hides from what it reports, as the credential client looks for a secret. */
const MIN_HIDDEN = 8
/** A run of the characters tokens, keys and paths are made of. */
const TOKEN_RUN = new RegExp(`[A-Za-z0-9+/=_.~-]{${MIN_HIDDEN},}`, "g")
/** What stands for a hidden value in a report. */
const HIDDEN = "[hidden]"
/** What `${HOME}` in a scenario stands for: the case's HOME. */
const HOME_VARIABLE = "${HOME}"

/** A case's name, printed as part of a test's: one line, no space at either end. */
const CaseName = Schema.String.check(
  Schema.makeFilter((name) =>
    name !== "" && name.trim() === name && !/[\r\n]/.test(name)
      ? undefined
      : "a name on one line, with no space at either end",
  ),
)

/** A record of strings whose every key `check` takes, each refused at its key. */
const KeyedStrings = (check: (key: string) => string | undefined) =>
  Schema.Record(Schema.String, Schema.String).check(
    Schema.makeFilter((record: { readonly [key: string]: string }) =>
      Object.keys(record).flatMap((key) => {
        const issue = check(key)
        return issue === undefined ? [] : [{ path: [key], issue }]
      }),
    ),
  )

/** A variable a case sets. HOME is the case's own: a value names a path under it as `${HOME}/…`. */
const envNameIssue = (name: string) =>
  !ENV_NAME.test(name)
    ? "a name a shell can set"
    : name === "HOME"
      ? "a name other than HOME, which is the case's own: name a path under it as ${HOME}/..."
      : undefined

/** A file under the case's HOME: relative, its parts split by `/`, none of them empty, `.` or `..`. */
const homePathIssue = (file: string) =>
  !file.startsWith("/") &&
  !/^[A-Za-z]:/.test(file) &&
  !file.includes("\\") &&
  file.split("/").every((part) => part !== "" && part !== "." && part !== "..")
    ? undefined
    : "a path relative to the case's HOME, its parts split by /, none of them empty, . or .."

/** What a case sets up before its provider starts. */
const setupFields = {
  /**
   * Merged over the case's environment, the one the provider runs with.
   * `${HOME}` in a value is the case's HOME.
   */
  environment: Schema.optionalKey(KeyedStrings(envNameIssue)),
  /**
   * Written under the case's HOME, by path, owner-only, before the
   * provider is configured, `${HOME}` in the text being the case's HOME.
   * signOut must leave each byte for byte.
   */
  files: Schema.optionalKey(KeyedStrings(homePathIssue)),
}

/** One sign-in: a method, what is typed into its fields, and the block's pins and requirements. */
export const ContractSignIn = Schema.Struct({
  method: Schema.String,
  /** `${HOME}` in a field is the case's HOME, as in `environment`. */
  fields: Schema.Record(Schema.String, Schema.String),
  pins: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  requirements: Schema.optionalKey(Schema.Array(Requirement)),
})
export type ContractSignIn = typeof ContractSignIn.Type

/**
 * A detection source as the engine resolves it (`ResolvedSource`), in
 * JSON: an `env` source's prefix is absent for none, and a `values`
 * entry is its value and whether it is a secret. `${HOME}` in a value is
 * the case's HOME.
 */
const ContractSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("env"), prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("values"),
    values: Schema.Record(
      Schema.String,
      Schema.Struct({ value: Schema.String, secret: Schema.Boolean }),
    ),
    from: Schema.NonEmptyString,
  }),
  Schema.Struct({ kind: Schema.Literal("named"), name: Schema.NonEmptyString }),
])
type ContractSource = typeof ContractSource.Type

/** The values a scenario entry gives that may be secret: what the suite hides of it. */
interface Given {
  readonly fields?: { readonly [name: string]: string }
  readonly environment?: { readonly [name: string]: string }
  readonly files?: { readonly [file: string]: string }
  readonly sources?: ReadonlyArray<ContractSource>
}

/** Every value `entry` gives that may be secret, whole: fields, variables, files, secret values. */
const givenBy = (entry: Given): ReadonlyArray<string> => [
  ...Object.values(entry.fields ?? {}),
  ...Object.values(entry.environment ?? {}),
  ...Object.values(entry.files ?? {}),
  ...(entry.sources ?? []).flatMap((source) =>
    source.kind === "values"
      ? Object.values(source.values).flatMap(({ value, secret }) => (secret ? [value] : []))
      : [],
  ),
]

/** Every value `entry` gives, in which `${HOME}` is the case's HOME: `givenBy`'s, and a values source's values that are not secret. */
const expandedBy = (entry: Given): ReadonlyArray<string> => [
  ...givenBy(entry),
  ...(entry.sources ?? []).flatMap((source) =>
    source.kind === "values" ? Object.values(source.values).map(({ value }) => value) : [],
  ),
]

/**
 * What the suite hides in what it reports of a case: each of `given` and
 * each run of token characters in it, of 8 characters or more, longest
 * first. A provider may quote a part of a file, a key from an ini or a
 * token from a JSON document, so the runs go too.
 */
const hiddenIn = (given: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(given.flatMap((text) => [text, ...(text.match(TOKEN_RUN) ?? [])]))]
    .filter((text) => text.length >= MIN_HIDDEN)
    .sort((a, b) => b.length - a.length)

const hide = (text: string, hidden: ReadonlyArray<string>) =>
  hidden.reduce((shown, value) => shown.replaceAll(value, HIDDEN), text)

/** The scenarios as the name check reads them. */
interface GivenScenarios {
  readonly invalidSignIns: ReadonlyArray<Given>
  readonly waitingSignIn: Given
  readonly account?: {
    readonly signIn: Given
    readonly pinMismatch?: Given
    readonly requirementNotMet?: Given
    readonly expired: Given
    readonly refreshable?: Given
    readonly detections?: ReadonlyArray<Given & { readonly name: string }>
    readonly signIns?: ReadonlyArray<Given & { readonly name: string }>
  }
}

/** Every value any entry of the scenarios gives that may be secret. */
const givenByScenarios = (scenarios: GivenScenarios): ReadonlyArray<string> => {
  const { account } = scenarios
  return [
    ...scenarios.invalidSignIns,
    scenarios.waitingSignIn,
    account?.signIn,
    account?.pinMismatch,
    account?.requirementNotMet,
    account?.expired,
    account?.refreshable,
    ...(account?.signIns ?? []),
    ...(account?.detections ?? []),
  ].flatMap((entry) => (entry === undefined ? [] : givenBy(entry)))
}

/**
 * A name is printed with its test: it may hold none of the values any
 * entry of the scenarios gives, nor a run of token characters in one.
 */
const namesHoldNoValue = Schema.makeFilter((scenarios: GivenScenarios) => {
  const { account } = scenarios
  if (account === undefined) return undefined
  const hidden = hiddenIn(givenByScenarios(scenarios))
  return (["detections", "signIns"] as const).flatMap((list) =>
    (account[list] ?? []).flatMap(({ name }, index) =>
      hidden.some((value) => name.includes(value))
        ? [
            {
              path: ["account", list, index, "name"],
              issue:
                "a name holding none of the scenarios' values, nor a run of 8 or more token characters in one, since the test's name is printed",
            },
          ]
        : [],
    ),
  )
})

/** Each entry's name once, since each names a test. */
const namesOnce = Schema.makeFilter((entries: ReadonlyArray<{ readonly name: string }>) =>
  entries.flatMap(({ name }, index) =>
    entries.findIndex((other) => other.name === name) < index
      ? [{ path: [index, "name"], issue: "a name no entry before it has" }]
      : [],
  ),
)

/** A login's source when found in `source`, as `Detected.source` says: env, a named source's name, or a values source's `from`. */
const foundIn = (source: ContractSource) =>
  source.kind === "env" ? "env" : source.kind === "named" ? source.name : source.from

/** `expect.source` is one its sources gives, so a provider that answers another fails its case. */
const expectsAGivenSource = Schema.makeFilter(
  (detection: {
    readonly sources: ReadonlyArray<ContractSource>
    readonly expect: { readonly source: string }
  }) =>
    detection.sources.some((source) => foundIn(source) === detection.expect.source)
      ? []
      : [
          {
            path: ["expect", "source"],
            issue:
              "a source it gives: env for an env source, whatever its prefix, a named source's name, or a values source's from",
          },
        ],
)

/** A detection path: the sources detect is given, what is set up for it, and what it must find. */
export const ContractDetection = Schema.Struct({
  /** Its case is `[account] detects <name>`. */
  name: CaseName,
  /** In order, as the engine passes them. */
  sources: Schema.Array(ContractSource).check(Schema.isMinLength(1)),
  pins: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  requirements: Schema.optionalKey(Schema.Array(Requirement)),
  ...setupFields,
  /** The source the login must be found in, and its identity's method when given. */
  expect: Schema.Struct({
    source: Schema.NonEmptyString,
    method: Schema.optionalKey(Schema.NonEmptyString),
  }),
}).check(expectsAGivenSource)
export type ContractDetection = typeof ContractDetection.Type

/** A sign-in beside `signIn`, with what is set up for it: its cases are `signIn`'s, named for it. */
export const ContractNamedSignIn = Schema.Struct({
  name: CaseName,
  ...ContractSignIn.fields,
  ...setupFields,
})
export type ContractNamedSignIn = typeof ContractNamedSignIn.Type

/** What the suite signs in with, for one provider. */
export const ContractScenarios = Schema.Struct({
  /** Sign-ins the provider refuses with invalidParams, before it reaches any network. */
  invalidSignIns: Schema.Array(ContractSignIn),
  /** A sign-in that waits, for the person or a network that does not answer, until it is given up. */
  waitingSignIn: ContractSignIn,
  /** How long the waiting sign-in runs before it is given up: 1 s when absent. */
  giveUpAfterMillis: Schema.optionalKey(Schema.Int),
  /**
   * A level that checks targets beyond the chosen one and signs in to them
   * (`reach: true`), and ids to ask it about. Without it, the cases for
   * that level are not registered; every plugin's other levels are held to
   * refusing `reach` and `signInTo`.
   */
  reach: Schema.optionalKey(
    Schema.Struct({
      level: Schema.NonEmptyString,
      /** An id of the level the plugin accepts, that need not be a target the sign-in can use. */
      id: Schema.NonEmptyString,
      /** Text that is no id of the level: `reach` answers it `unknown`, and `signInTo` refuses it. */
      notAnId: Schema.NonEmptyString,
    }),
  ),
  /** The cases that need a real account. */
  account: Schema.optionalKey(
    Schema.Struct({
      /** A sign-in that succeeds. */
      signIn: ContractSignIn,
      /**
       * One whose pins the login cannot reach. A provider whose logins are
       * made at their pins gives none, and that case is not registered:
       * GitAuth signs in at the provider and host it is pinned to.
       */
      pinMismatch: Schema.optionalKey(ContractSignIn),
      /**
       * One whose requirements the login does not meet. A provider whose
       * logins no requirement can fail gives none, and that case is not
       * registered: AWS evaluates no requirement kind (it refuses one as
       * invalidParams), and Google skips them for a service account.
       */
      requirementNotMet: Schema.optionalKey(ContractSignIn),
      /** One whose login has expired: the sign-in or env answers expired. */
      expired: ContractSignIn,
      /**
       * One whose credential the plugin refreshes without the person, and
       * that lasts a little more than 5 minutes: the refresh case waits
       * until 5 minutes before the expiry env first gives. Without it, that
       * case is not registered.
       */
      refreshable: Schema.optionalKey(ContractSignIn),
      /** The names env returns that hold secrets: each must be marked sensitive. */
      secretNames: Schema.Array(Schema.String),
      /** Each detection path the provider reads: each registers `[account] detects <name>`. */
      detections: Schema.optionalKey(Schema.Array(ContractDetection).check(namesOnce)),
      /** More sign-ins, each checked as `signIn` is. */
      signIns: Schema.optionalKey(Schema.Array(ContractNamedSignIn).check(namesOnce)),
    }),
  ),
}).check(namesHoldNoValue)
export type ContractScenarios = typeof ContractScenarios.Type

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

/** `account.detections[0].expect`, for a path the formatter gives. */
const pathText = (at: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>) =>
  at
    .map((segment) => (typeof segment === "object" ? segment.key : segment))
    .map((key, index) =>
      typeof key === "number" ? `[${key}]` : `${index === 0 ? "" : "."}${String(key)}`,
    )
    .join("")

/**
 * `input` decoded by `schema`, keys closed, or an error that names each
 * problem at its path, `where` first. It quotes no value: a scenario
 * holds secrets.
 */
export function decodeScenarios<S>(
  schema: Schema.Codec<S, unknown>,
  input: unknown,
  where: string,
): S {
  const decoded = Schema.decodeUnknownResult(schema)(input, {
    errors: "all",
    onExcessProperty: "error",
  })
  if (Result.isSuccess(decoded)) return decoded.success
  const problems = formatIssue(decoded.failure.issue).issues.map(
    ({ path: at = [], message }) => `${at.length === 0 ? "(the file)" : pathText(at)}: ${message}`,
  )
  throw new Error(`${where} holds scenarios the contract suite refuses:\n${problems.join("\n")}`)
}

/** One provider for one case, and how to release what it used. */
export interface OpenedSubject {
  /** Opens providers, and holds the filesystem the state folder is on. */
  readonly layer: Layer.Layer<CredentialProviders | FileSystem>
  /** The provider's registry name. */
  readonly provider: string
  /** Its state folder need not exist: the suite makes it, as the engine does. */
  readonly config: ProviderConfig
  readonly release: () => Promise<void>
}

/**
 * What a case may reach: `offline` cases must not reach the network, and
 * a subject may give them a proxy that never answers; `account` cases sign
 * in to a real account.
 */
export type Reach = "offline" | "account"

export interface CredentialSubject {
  /** A fresh provider, with a state folder of its own, for each case. */
  readonly open: (reach: Reach) => Promise<OpenedSubject>
  readonly scenarios: ContractScenarios
}

const constraintsOf = (signIn: {
  readonly pins?: ContractSignIn["pins"]
  readonly requirements?: ContractSignIn["requirements"]
}): Constraints => ({
  pins: signIn.pins ?? {},
  requirements: signIn.requirements ?? [],
})

const signInWith = (provider: CredentialProvider, signIn: ContractSignIn) =>
  provider.signIn(
    signIn.method,
    Object.fromEntries(
      Object.entries(signIn.fields).map(([name, value]) => [name, Redacted.make(value)]),
    ),
    constraintsOf(signIn),
  )

/** The kind of the error `effect` fails with, or "succeeded". */
const kindOf = <A>(effect: Effect.Effect<A, CredentialError>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isSuccess(result) ? "succeeded" : result.failure.kind,
  )

const duplicatesOf = (names: ReadonlyArray<string>) =>
  names.filter((name, index) => names.indexOf(name) !== index)

/** What a case set up, for the case to use and check. */
interface CaseContext {
  readonly provider: CredentialProvider
  readonly files: FileSystemShape
  readonly stateDir: string
  /** `text` with `${HOME}` as the case's HOME. */
  readonly expand: (text: string) => string
  /** A problem for each file the case wrote under HOME that is not there byte for byte as written. */
  readonly homeChanged: Effect.Effect<ReadonlyArray<string>>
  /** `text` with every value the scenarios give hidden (`hiddenIn`). */
  readonly hide: (text: string) => string
}

/**
 * Runs `use` on a fresh provider of `subject`: the case's environment
 * with `setup`'s over it, `setup`'s files written under the case's HOME
 * owner-only, and the state folder made owner-only, before the provider
 * is configured. A failure fails the promise with what it said, and
 * every value the scenarios give hidden, as given and with `${HOME}` as
 * the case's HOME (`hiddenIn`).
 */
export const withCase = async <A>(
  subject: CredentialSubject,
  reach: Reach,
  use: (context: CaseContext) => Effect.Effect<A, unknown, Scope.Scope>,
  setup: Given = {},
): Promise<A> => {
  const opened = await subject.open(reach)
  const home = Option.map(
    Option.fromUndefinedOr(opened.config.environment.get("HOME")),
    Redacted.value,
  )
  const expand = (text: string) =>
    Option.match(home, { onNone: () => text, onSome: (dir) => text.replaceAll(HOME_VARIABLE, dir) })
  const environment = Object.entries(setup.environment ?? {})
  const written = Object.entries(setup.files ?? {})
  const given = givenByScenarios(subject.scenarios)
  const hidden = hiddenIn([...given, ...given.map(expand)])
  const hideAll = (text: string) => hide(text, hidden)
  try {
    if (
      Option.isNone(home) &&
      (written.length > 0 || expandedBy(setup).some((text) => text.includes(HOME_VARIABLE)))
    )
      throw new Error("The subject gives the case no HOME, which its files and ${HOME} need.")
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const files = yield* FileSystem
          const homeDir = Option.getOrElse(home, () => "")
          for (const [file, content] of written) {
            const at = path.join(homeDir, file)
            yield* files.mkdir(path.dirname(at), { recursive: true, mode: 0o700 })
            yield* files.writeFile(at, expand(content), { mode: 0o600 })
          }
          const homeChanged = Effect.map(
            Effect.forEach(written, ([file, content]) =>
              Effect.match(files.readFileBuffer(path.join(homeDir, file)), {
                onFailure: () => [`${file} under HOME is gone`],
                onSuccess: (bytes) =>
                  bytes.equals(Buffer.from(expand(content), "utf8"))
                    ? []
                    : [`${file} under HOME is not as the case wrote it`],
              }),
            ),
            (problems) => problems.flat(),
          )
          const { stateDir } = opened.config
          yield* prepareStateDir(stateDir)
          const providers = yield* CredentialProviders
          const provider = yield* providers.open(opened.provider, {
            ...opened.config,
            environment: new Map([
              ...opened.config.environment,
              ...environment.map(([name, value]) => [name, Redacted.make(expand(value))] as const),
            ]),
          })
          return yield* use({ provider, files, stateDir, expand, homeChanged, hide: hideAll })
        }),
      ).pipe(Effect.provide(opened.layer)),
    )
    if (Exit.isSuccess(exit)) return exit.value
    throw new Error(hideAll(Cause.pretty(exit.cause)))
  } finally {
    await opened.release()
  }
}

/** The problems an account case found, each with every value the scenarios give hidden. */
const problemsOf = (
  subject: CredentialSubject,
  setup: Given,
  use: (context: CaseContext) => Effect.Effect<ReadonlyArray<string>, unknown, Scope.Scope>,
): Promise<ReadonlyArray<string>> =>
  withCase(
    subject,
    "account",
    (context) => Effect.map(use(context), (problems) => problems.map(context.hide)),
    setup,
  )

/** The problem a call's typed failure is, or what it succeeded with. */
const answerOf = <A>(what: string, effect: Effect.Effect<A, CredentialError>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isSuccess(result)
      ? Result.succeed(result.success)
      : Result.fail(`${what} answered ${result.failure.kind}: ${result.failure.message}`),
  )

/** The secrets a sign-in types: what it puts in its method's secret fields. */
const typedSecrets = (provider: CredentialProvider, signIn: ContractSignIn) =>
  Effect.map(provider.describe, (info) => {
    const method = info.methods.find((offered) => offered.name === signIn.method)
    return (method?.fields ?? []).flatMap((field) => {
      const value = signIn.fields[field.name]
      return field.secret && value !== undefined && value !== "" ? [value] : []
    })
  })

/**
 * What is wrong with what env gave: a name the provider did not declare,
 * a secret not marked sensitive (a name in `secretNames`, or one of
 * `secrets`), a value given to nothing, a file outside the state folder or
 * that others can read.
 */
const envProblems = (
  info: ProviderInfo,
  env: CredentialEnv,
  secretNames: ReadonlyArray<string>,
  secrets: ReadonlyArray<string>,
  files: FileSystemShape,
  stateDir: string,
) =>
  Effect.map(
    Effect.forEach(env.values, (value) =>
      Effect.gen(function* () {
        const problems: Array<string> = []
        if (!info.names.includes(value.name))
          problems.push(`env gave ${value.name}, which describe does not declare`)
        const secret =
          secretNames.includes(value.name) || secrets.includes(Redacted.value(value.value))
        if (secret && !value.sensitive)
          problems.push(`env gave ${value.name}, a secret, not marked sensitive`)
        if (value.to.length === 0)
          problems.push(`env gave ${value.name} to neither env nor outputs`)
        if (value.file) {
          const file = Redacted.value(value.value)
          if (!(yield* files.isContainedInReal(file, stateDir)))
            problems.push(`env named ${value.name} a file outside the state folder`)
          const owned = yield* Effect.match(files.stat(file), {
            onFailure: () => false,
            onSuccess: (stat) => isOwnerOnly(stat.mode),
          })
          if (!owned) problems.push(`env named ${value.name} a file that is not owner-only`)
        }
        return problems
      }),
    ),
    (problems) => problems.flat(),
  )

/** What is wrong once the provider signs out: files left in its state folder, a login still held, HOME's files changed. */
const signedOutProblems = (context: CaseContext) =>
  Effect.gen(function* () {
    const { provider, files, stateDir } = context
    const out = yield* answerOf("signOut", provider.signOut)
    if (Result.isFailure(out)) return [out.failure]
    const problems: Array<string> = []
    const left = yield* files.readdir(stateDir)
    if (left.length > 0) problems.push(`signOut left ${left.join(", ")} in the state folder`)
    const after = yield* kindOf(provider.env)
    if (after !== "notSignedIn")
      problems.push(`env answered ${after} after signOut, not notSignedIn`)
    return [...problems, ...(yield* context.homeChanged)]
  })

/** `signIn` with `${HOME}` in its fields as the case's HOME. */
const expandedSignIn = (signIn: ContractSignIn, expand: (text: string) => string) => ({
  ...signIn,
  fields: Object.fromEntries(
    Object.entries(signIn.fields).map(([name, value]) => [name, expand(value)]),
  ),
})

/** A sign-in's cases: it signs in and env keeps the rules; no typed secret is shown; it signs out cleanly. */
const signInCases = (
  subject: CredentialSubject,
  account: NonNullable<ContractScenarios["account"]>,
  signIn: ContractSignIn | ContractNamedSignIn,
) => {
  const named = "name" in signIn ? signIn.name : undefined
  const setup: Given = signIn
  return [
    {
      name:
        named === undefined
          ? "signs in, and env gives declared names only, its secrets sensitive and its files owner-only in the state folder"
          : `signs in with ${named}, and env gives declared names only, its secrets sensitive and its files owner-only in the state folder`,
      problems: () =>
        problemsOf(subject, setup, (context) =>
          Effect.gen(function* () {
            const { provider } = context
            const typing = expandedSignIn(signIn, context.expand)
            const info = yield* provider.describe
            const secrets = yield* typedSecrets(provider, typing)
            const events = yield* answerOf(
              "signIn",
              Stream.runCollect(signInWith(provider, typing)),
            )
            if (Result.isFailure(events)) return [events.failure]
            const last = events.success.at(-1)?._tag
            if (last !== "SignedIn")
              return [`the sign-in ended with ${last ?? "nothing"}, not SignedIn`]
            const env = yield* answerOf("env", provider.env)
            if (Result.isFailure(env)) return [env.failure]
            return yield* envProblems(
              info,
              env.success,
              account.secretNames,
              secrets,
              context.files,
              context.stateDir,
            )
          }),
        ),
    },
    {
      name:
        named === undefined
          ? "shows no secret typed into a sign-in in its prompts or its identity"
          : `shows no secret typed into the sign-in with ${named} in its prompts or its identity`,
      problems: () =>
        problemsOf(subject, setup, (context) =>
          Effect.gen(function* () {
            const typing = expandedSignIn(signIn, context.expand)
            const secrets = yield* typedSecrets(context.provider, typing)
            const events = yield* Stream.runCollect(signInWith(context.provider, typing))
            const strings = stringsIn(events)
            return secrets.flatMap((secret, index) =>
              strings.some((text) => text.includes(secret))
                ? [`the sign-in showed the secret typed into its field ${index + 1}`]
                : [],
            )
          }),
        ),
    },
    {
      name:
        named === undefined
          ? "signs out, deleting every file it wrote, and env answers notSignedIn"
          : `signs out after signing in with ${named}, deleting every file it wrote and leaving HOME's as written, and env answers notSignedIn`,
      problems: () =>
        problemsOf(subject, setup, (context) =>
          Effect.gen(function* () {
            const typing = expandedSignIn(signIn, context.expand)
            yield* Stream.runDrain(signInWith(context.provider, typing))
            yield* context.provider.env
            return yield* signedOutProblems(context)
          }),
        ),
    },
  ]
}

/** A detection source as the engine passes it. */
const resolvedSource = (
  source: ContractSource,
  expand: (text: string) => string,
): ResolvedSource => {
  switch (source.kind) {
    case "env":
      return { kind: "env", prefix: Option.fromUndefinedOr(source.prefix) }
    case "values":
      return {
        kind: "values",
        from: source.from,
        values: Object.fromEntries(
          Object.entries(source.values).map(([name, { value, secret }]) => [
            name,
            { value: Redacted.make(expand(value)), secret },
          ]),
        ),
      }
    case "named":
      return { kind: "named", name: source.name }
  }
}

/** The pin case: a sign-in whose pins the login cannot reach answers pinMismatch. */
const pinMismatchCase = (subject: CredentialSubject, signIn: ContractSignIn) => ({
  name: "answers pinMismatch for a pin the login cannot reach",
  problems: () =>
    problemsOf(subject, signIn, (context) =>
      Effect.map(
        kindOf(
          Stream.runDrain(signInWith(context.provider, expandedSignIn(signIn, context.expand))),
        ),
        (kind) =>
          kind === "pinMismatch"
            ? []
            : kind === "succeeded"
              ? ["the sign-in succeeded at pins its login cannot reach"]
              : [`the sign-in answered ${kind}, not pinMismatch`],
      ),
    ),
})

/** The requirement case: a sign-in whose requirements the login does not meet answers requirementNotMet, naming what is unmet. */
const requirementNotMetCase = (subject: CredentialSubject, signIn: ContractSignIn) => ({
  name: "answers requirementNotMet, saying what is unmet",
  problems: () =>
    problemsOf(subject, signIn, (context) =>
      Effect.map(
        Effect.result(
          Stream.runDrain(signInWith(context.provider, expandedSignIn(signIn, context.expand))),
        ),
        (result) =>
          Result.isSuccess(result)
            ? ["the sign-in succeeded with requirements its login does not meet"]
            : result.failure.kind !== "requirementNotMet"
              ? [`the sign-in answered ${result.failure.kind}, not requirementNotMet`]
              : (result.failure.unmet?.length ?? 0) === 0
                ? ["requirementNotMet named nothing unmet"]
                : [],
      ),
    ),
})

/**
 * A detection path's case: detect finds a login in the source and by the
 * method it expects, env then keeps the rules, and signOut deletes the
 * provider's files, drops the login and leaves the case's files as written.
 */
const detectionCase = (
  subject: CredentialSubject,
  account: NonNullable<ContractScenarios["account"]>,
  detection: ContractDetection,
) => ({
  name: `detects ${detection.name}`,
  problems: () =>
    problemsOf(subject, detection, (context) =>
      Effect.gen(function* () {
        const { provider } = context
        const info = yield* provider.describe
        const found = yield* answerOf(
          "detect",
          provider.detect(
            detection.sources.map((source) => resolvedSource(source, context.expand)),
            constraintsOf(detection),
          ),
        )
        if (Result.isFailure(found)) return [found.failure]
        if (Option.isNone(found.success)) return ["detect found no login in its sources"]
        const { source, identity } = found.success.value
        const problems: Array<string> = []
        const expected = detection.expect
        if (source !== expected.source)
          problems.push(`detect found the login in ${source}, not ${expected.source}`)
        if (expected.method !== undefined && identity.method !== expected.method)
          problems.push(`detect found the login by ${identity.method}, not ${expected.method}`)
        const env = yield* answerOf("env", provider.env)
        if (Result.isFailure(env)) return [...problems, env.failure]
        const secrets = detection.sources.flatMap((each) =>
          each.kind === "values"
            ? Object.values(each.values).flatMap(({ value, secret }) => (secret ? [value] : []))
            : [],
        )
        return [
          ...problems,
          ...(yield* envProblems(
            info,
            env.success,
            account.secretNames,
            secrets,
            context.files,
            context.stateDir,
          )),
          ...(yield* signedOutProblems(context)),
        ]
      }),
    ),
})

/**
 * The account cases that report problems, by name under the `[account]`
 * group: each sign-in's, then each detection path's, then the pin case and
 * the requirement case when the scenarios give them. Each answers the
 * problems it found, with every value the scenarios give hidden; none is a
 * pass.
 */
export const accountCases = (
  subject: CredentialSubject,
): ReadonlyArray<{
  readonly name: string
  readonly problems: () => Promise<ReadonlyArray<string>>
}> => {
  const account = subject.scenarios.account
  if (account === undefined) return []
  return [
    ...[account.signIn, ...(account.signIns ?? [])].flatMap((signIn) =>
      signInCases(subject, account, signIn),
    ),
    ...(account.detections ?? []).map((detection) => detectionCase(subject, account, detection)),
    ...(account.pinMismatch === undefined ? [] : [pinMismatchCase(subject, account.pinMismatch)]),
    ...(account.requirementNotMet === undefined
      ? []
      : [requirementNotMetCase(subject, account.requirementNotMet)]),
  ]
}

export function credentialProviderContract(name: string, given: CredentialSubject): void {
  const subject: CredentialSubject = {
    ...given,
    scenarios: decodeScenarios(ContractScenarios, given.scenarios, `The scenarios for ${name}`),
  }
  const { scenarios } = subject
  const giveUpAfter = scenarios.giveUpAfterMillis ?? 1_000
  const checks = scenarios.reach

  /** Runs `use` on a fresh provider, its state folder made owner-only first. */
  const withProvider = <A>(
    reach: Reach,
    use: (
      provider: CredentialProvider,
      files: FileSystemShape,
      stateDir: string,
    ) => Effect.Effect<A, unknown, Scope.Scope>,
  ): Promise<A> =>
    withCase(subject, reach, ({ provider, files, stateDir }) => use(provider, files, stateDir))

  describe(`credential provider contract: ${name}`, () => {
    it("describes itself consistently: unique names, a shell's env names, sources and levels once each", async () => {
      const info = await withProvider("offline", (provider) => provider.describe)
      expect(info.methods.length).toBeGreaterThan(0)
      expect(duplicatesOf(info.methods.map((method) => method.name))).toEqual([])
      for (const method of info.methods)
        expect([method.name, duplicatesOf(method.fields.map((field) => field.name))]).toEqual([
          method.name,
          [],
        ])
      expect(duplicatesOf(info.levels.map((level) => level.name))).toEqual([])
      expect(duplicatesOf(info.sources)).toEqual([])
      expect(info.names.length).toBeGreaterThan(0)
      expect(duplicatesOf(info.names)).toEqual([])
      expect(info.names.filter((envName) => !ENV_NAME.test(envName))).toEqual([])
    })

    it("answers notSignedIn to env, and to targets and select at a level chosen after sign-in, before any sign-in", async () => {
      const kinds = await withProvider("offline", (provider) =>
        Effect.gen(function* () {
          const info = yield* provider.describe
          const after = info.levels.filter((level) => level.chosen === "afterSignIn")
          return {
            env: yield* kindOf(provider.env),
            levels: yield* Effect.forEach(after, (level) =>
              Effect.all([
                kindOf(provider.targets(level.name, Option.none(), Option.none())),
                kindOf(provider.select({ [level.name]: "none-chosen" })),
              ]),
            ),
            count: after.length,
          }
        }),
      )
      expect(kinds.env).toBe("notSignedIn")
      expect(kinds.levels).toEqual(Array(kinds.count).fill(["notSignedIn", "notSignedIn"]))
    })

    it("answers what is typed at a level before sign-in that takes it with the one target it names, or invalidParams, under each parent, and its placeholder with one", async () => {
      const answers = await withProvider("offline", (provider) =>
        Effect.gen(function* () {
          const info = yield* provider.describe
          /** The parents of the level at `index`: the targets the level before it lists, under each of its own. */
          const parentsAt = (
            index: number,
          ): Effect.Effect<ReadonlyArray<Option.Option<string>>> => {
            const above = info.levels[index - 1]
            if (above === undefined) return Effect.succeed([Option.none()])
            return Effect.flatMap(parentsAt(index - 1), (parents) =>
              Effect.map(
                Effect.forEach(parents, (parent) =>
                  Effect.orElseSucceed(
                    provider.targets(above.name, parent, Option.none()),
                    () => [],
                  ),
                ),
                (listed) => listed.flat().map((target) => Option.some(target.id)),
              ),
            )
          }
          const answered = (level: string, parent: Option.Option<string>, typed: string) =>
            Effect.map(
              Effect.result(provider.targets(level, parent, Option.some(typed))),
              (result) =>
                Result.isSuccess(result)
                  ? `${result.success.length} targets`
                  : result.failure.kind === "invalidParams"
                    ? "invalidParams"
                    : `failed ${result.failure.kind}`,
            )
          const typedLevels = info.levels.flatMap((level, index) =>
            level.chosen === "beforeSignIn" && level.typed !== undefined
              ? [{ level, index, typed: level.typed }]
              : [],
          )
          return yield* Effect.forEach(typedLevels, ({ level, index, typed }) =>
            Effect.gen(function* () {
              const parents = yield* parentsAt(index)
              const texts = ["", "not a target, typed", "x".repeat(MAX_TYPED_TARGET)]
              const each = yield* Effect.forEach(parents, (parent) =>
                Effect.forEach(texts, (text) => answered(level.name, parent, text)),
              )
              const placeholder =
                typed.placeholder === undefined
                  ? []
                  : yield* Effect.forEach(parents, (parent) =>
                      answered(level.name, parent, typed.placeholder ?? ""),
                    )
              return { level: level.name, parents: parents.length, each: each.flat(), placeholder }
            }),
          )
        }),
      )
      for (const { level, parents, each, placeholder } of answers) {
        expect([level, parents > 0]).toEqual([level, true])
        expect([
          level,
          each.filter((answer) => answer !== "1 targets" && answer !== "invalidParams"),
        ]).toEqual([level, []])
        expect([level, placeholder.filter((answer) => answer !== "1 targets")]).toEqual([level, []])
      }
    })

    it("refuses a method, field, pin level or requirement kind it does not have with invalidParams", async () => {
      const waiting = scenarios.waitingSignIn
      const kinds = await withProvider("offline", (provider) =>
        Effect.gen(function* () {
          const info = yield* provider.describe
          const unchecked = (["scopes", "roles"] as const).filter(
            (kind) => !info.requirements.includes(kind),
          )
          const tries: Array<ContractSignIn> = [
            { method: "no-such-method", fields: {} },
            { ...waiting, fields: { ...waiting.fields, noSuchField: "x" } },
            { ...waiting, pins: { noSuchLevel: "x" } },
            ...unchecked.map((kind): ContractSignIn => ({
              ...waiting,
              requirements: [
                kind === "scopes" ? { kind, scopes: ["x"] } : { kind, roles: [{ role: "x" }] },
              ],
            })),
          ]
          return yield* Effect.forEach(tries, (each) =>
            kindOf(Stream.runDrain(signInWith(provider, each))),
          )
        }),
      )
      expect(kinds.filter((kind) => kind !== "invalidParams")).toEqual([])
    })

    it("refuses each invalid sign-in with invalidParams", async () => {
      const kinds = await withProvider("offline", (provider) =>
        Effect.forEach(scenarios.invalidSignIns, (each) =>
          kindOf(Stream.runDrain(signInWith(provider, each))),
        ),
      )
      expect(kinds).toEqual(scenarios.invalidSignIns.map(() => "invalidParams"))
    })

    it("refuses reach and signInTo at a level that does not check targets with invalidParams", async () => {
      const kinds = await withProvider("offline", (provider) =>
        Effect.gen(function* () {
          const { reach, signInTo } = provider
          // A provider that runs in the app's own process has neither.
          if (reach === undefined || signInTo === undefined) return []
          const info = yield* provider.describe
          const levels = [
            ...info.levels.filter((level) => level.reach !== true).map((level) => level.name),
            "no-such-level",
          ]
          return yield* Effect.forEach(levels, (level) =>
            Effect.all([
              kindOf(reach(level, ["x"])),
              kindOf(Stream.runDrain(signInTo(level, "x"))),
            ]),
          )
        }),
      )
      expect(kinds.flat().filter((kind) => kind !== "invalidParams")).toEqual([])
    })

    if (checks !== undefined)
      it("describes the level it checks targets at, and answers reach and signInTo at it with notSignedIn before any sign-in, signInTo refusing text that is no id first", async () => {
        const seen = await withProvider("offline", (provider) =>
          Effect.gen(function* () {
            const info = yield* provider.describe
            return {
              reaches: info.levels.find((level) => level.name === checks.level)?.reach,
              reach: yield* kindOf(
                provider.reach?.(checks.level, [checks.id, checks.notAnId]) ??
                  Effect.die("no reach"),
              ),
              signInTo: yield* kindOf(
                Stream.runDrain(
                  provider.signInTo?.(checks.level, checks.id) ?? Stream.die("no signInTo"),
                ),
              ),
              notAnId: yield* kindOf(
                Stream.runDrain(
                  provider.signInTo?.(checks.level, checks.notAnId) ?? Stream.die("no signInTo"),
                ),
              ),
            }
          }),
        )
        expect(seen).toEqual({
          reaches: true,
          reach: "notSignedIn",
          signInTo: "notSignedIn",
          notAnId: "invalidParams",
        })
      })

    it("gives up a sign-in when asked, and answers the next call afresh", async () => {
      const result = await withProvider("offline", (provider) =>
        Effect.gen(function* () {
          yield* provider.describe
          const ended = yield* Stream.runDrain(signInWith(provider, scenarios.waitingSignIn)).pipe(
            Effect.result,
            Effect.timeoutOption(giveUpAfter),
          )
          return {
            stillWaiting: Option.isNone(ended),
            after: yield* kindOf(provider.env),
            described: yield* kindOf(provider.describe),
          }
        }),
      )
      expect(result).toEqual({ stillWaiting: true, after: "notSignedIn", described: "succeeded" })
    })
  })

  const account = scenarios.account
  if (account === undefined) return

  describe(`credential provider contract: ${name} [account]`, () => {
    for (const each of accountCases(subject))
      it(each.name, async () => {
        expect(await each.problems()).toEqual([])
      })

    if (checks !== undefined)
      it("answers reach for each id as it was asked, in order, text that is no id as unknown, and changes nothing", async () => {
        const seen = await withProvider("account", (provider) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(signInWith(provider, account.signIn))
            const before = yield* provider.env
            const asked = [checks.notAnId, checks.id.toUpperCase(), checks.id]
            const answers = yield* provider.reach?.(checks.level, asked) ?? Effect.die("no reach")
            const after = yield* provider.env
            return { asked, answers, same: before.values.length === after.values.length }
          }),
        )
        expect(seen.answers.map(({ id }) => id)).toEqual(seen.asked)
        expect(seen.answers[0]?.status).toBe("unknown")
        expect(seen.same).toBe(true)
      })

    it("answers expired for an expired login, at sign-in or at env", async () => {
      const kind = await withProvider("account", (provider) =>
        Effect.gen(function* () {
          const signedIn = yield* kindOf(Stream.runDrain(signInWith(provider, account.expired)))
          return signedIn === "succeeded" ? yield* kindOf(provider.env) : signedIn
        }),
      )
      expect(kind).toBe("expired")
    })

    const refreshable = account.refreshable
    if (refreshable !== undefined)
      it("env renews a refreshable credential within 5 minutes of its expiry", async () => {
        const seen = await withProvider("account", (provider) =>
          Effect.gen(function* () {
            yield* Stream.runDrain(signInWith(provider, refreshable))
            const first = Option.map((yield* provider.env).expiresAt, DateTime.toEpochMillis)
            const now = yield* Clock.currentTimeMillis
            const inWindow =
              Option.getOrElse(first, () => now) - EXPIRY_WARNING_MILLIS + INTO_WINDOW_MILLIS
            yield* Effect.sleep(Math.max(0, inWindow - now))
            const renewed = Option.map((yield* provider.env).expiresAt, DateTime.toEpochMillis)
            return { first, renewed, answered: yield* Clock.currentTimeMillis }
          }),
        )
        expect([Option.isSome(seen.first), Option.isSome(seen.renewed)]).toEqual([true, true])
        const first = Option.getOrThrow(seen.first)
        const renewed = Option.getOrThrow(seen.renewed)
        expect(renewed).toBeGreaterThan(first)
        // Outside the window, so the engine keeps the block Ready.
        expect(renewed - seen.answered).toBeGreaterThan(EXPIRY_WARNING_MILLIS)
      })
  })
}

/** How far into the 5-minute window the refresh case calls env, so the plugin's clock is in it too. */
const INTO_WINDOW_MILLIS = 50

/** What the suite signs in with against `FAKE_SCRIPT`, account cases included: the fake's logins are its accounts. */
export const FAKE_SCENARIOS: ContractScenarios = {
  invalidSignIns: [
    { method: "token", fields: {} },
    { method: "device", fields: { region: "west" } },
  ],
  waitingSignIn: { method: "device", fields: {} },
  account: {
    signIn: {
      method: "token",
      fields: { token: "fake-token-0001-secret" },
      pins: { account: "111111111111" },
    },
    pinMismatch: {
      method: "token",
      fields: { token: "fake-token-0001-secret" },
      pins: { account: "999999999999" },
    },
    requirementNotMet: {
      method: "token",
      fields: { token: "fake-token-0001-secret" },
      requirements: [{ kind: "scopes", scopes: ["admin"] }],
    },
    expired: { method: "token", fields: { token: "fake-expired-token-0001" } },
    refreshable: { method: "token", fields: { token: "fake-refresh-token-0001" } },
    secretNames: ["FAKE_TOKEN"],
    signIns: [
      { name: "the browser", method: "browser", fields: {} },
      {
        name: "a token, beside a token file in HOME",
        method: "token",
        fields: { token: "fake-cli-token-0001" },
        environment: { FAKE_TOKEN_FILE: "${HOME}/.fake/token" },
        files: { ".fake/token": "fake-token-0001-secret\n" },
      },
    ],
    detections: [
      {
        name: "the token in the environment",
        sources: [{ kind: "env" }],
        environment: { FAKE_TOKEN: "fake-token-0001-secret" },
        expect: { source: "env", method: "env" },
      },
      {
        name: "the token file the environment names",
        sources: [{ kind: "env" }],
        environment: { FAKE_TOKEN_FILE: "${HOME}/.fake/token" },
        files: { ".fake/token": "fake-token-0001-secret\n" },
        expect: { source: "env", method: "tokenFile" },
      },
      {
        name: "the token under a prefix",
        sources: [{ kind: "env", prefix: "CI_" }],
        environment: { CI_FAKE_TOKEN: "fake-browser-token-0001" },
        pins: { account: "111111111111" },
        expect: { source: "env" },
      },
      {
        name: "the CLI's login",
        sources: [{ kind: "named", name: "cli" }],
        expect: { source: "cli", method: "cli" },
      },
      {
        name: "a block's outputs, after a source with none",
        sources: [
          { kind: "env", prefix: "NONE_" },
          {
            kind: "values",
            from: "keys",
            values: { FAKE_TOKEN: { value: "fake-token-0001-secret", secret: true } },
          },
        ],
        expect: { source: "keys" },
      },
    ],
  },
}
