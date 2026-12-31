import path from "node:path"
import { Clock, Deferred, Effect, Layer, Option, Predicate, Result, Schema } from "effect"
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
import { ANSWER_BEFORE_LIMIT_MILLIS, pluginCredentialProviders } from "./plugin.ts"
import { type Choice, CredentialProviders, type ReachStatus } from "./provider.ts"
import { listed as listedUpTo, quotedWithin } from "./rustDebug.ts"
import { OWNER_ONLY_FILE_MODE } from "./stateDir.ts"
import { trimLikeRust } from "@runbooks/blocks-core/given"

export interface FakeLogin {
  readonly token: string
  readonly principal: string
  readonly kind: Wire.Identity["kind"]
  readonly access?: { readonly [level: string]: ReadonlyArray<string> }
  readonly scopes?: ReadonlyArray<string>
  readonly roles?: ReadonlyArray<string>
  readonly lifetimeMillis?: number
  readonly refreshable?: boolean
  readonly expired?: boolean
  readonly targets?: { readonly [level: string]: string | null }
  readonly fixedTargets?: true
  readonly values?: { readonly [part: string]: string }
  readonly foundTargets?: { readonly [level: string]: string | null }
  readonly signOutMillis?: number
  readonly listMillis?: number
  readonly renewsAs?: string
}

export interface FakeMethod {
  readonly name: string
  readonly label: string
  readonly fields: ReadonlyArray<Wire.Field>
  readonly tokenField?: string | ReadonlyArray<string>
  readonly oneOf?: ReadonlyArray<ReadonlyArray<string>>
  readonly unavailable?: { readonly kind: Wire.ErrorKind; readonly message: string }
  readonly prompts?: ReadonlyArray<"openUrl" | "showCode" | "waiting">
  readonly waitMillis?: number | "untilLimit"
  readonly signsInAs?: string
}

export interface FakeTarget {
  readonly id: string
  readonly name: string
  readonly parent?: string
  readonly domain?: string
  readonly unlisted?: true
  readonly read?: "refused" | "unavailable"
}

export interface FakeChoice extends Choice {
  readonly parent?: string
}

interface RefusedRead {
  readonly principal: string
  readonly level: string
  readonly id: string
}

export interface DetectFailure {
  readonly refusal: PluginRefusal
  readonly variable: string | undefined
}

const notSignedInWords = (script: FakeScript): string => script.notSignedInWords ?? "Sign in first."

const MAX_REACH_IDS = 100

export interface FakeIdentityInput {
  readonly via: { readonly kind: "signIn"; readonly method: string } | { readonly kind: "detected" }
  readonly login: FakeLogin
  readonly targets: { readonly [level: string]: Wire.Target | null }
  readonly pinned: ReadonlyArray<string>
  readonly fields: ReadonlyMap<string, string>
  readonly kept: ReadonlyMap<string, string>
  readonly chosen: { readonly [part: string]: string }
  readonly settings: { readonly [setting: string]: string }
  readonly expiresAt: string | undefined
}

export interface FakeValue {
  readonly name: string
  readonly value: string
  readonly to: ReadonlyArray<"env" | "output">
  readonly sensitive: boolean
}

export interface FakeDescription {
  readonly principal: string
  readonly kind: Wire.Identity["kind"]
  readonly targets: Wire.Identity["targets"]
  readonly values: ReadonlyArray<FakeValue>
  readonly file: boolean
}

export type FakeSource = Wire.Source

export interface FakeConfigured {
  readonly methods: ReadonlyArray<FakeMethod>
  readonly environment: { readonly [name: string]: string }
}

export interface FakeRead {
  readonly kept: ReadonlyMap<string, string>
  readonly targets: { readonly [level: string]: string }
  readonly expiry: { readonly millis: number; readonly text: string } | "lifetime" | "none"
  readonly chosen: { readonly [part: string]: string }
}

export interface FakeSignInRequest {
  readonly method: FakeMethod
  readonly fields: { readonly [name: string]: string }
  readonly pins: Wire.Pins
  readonly environment: { readonly [name: string]: string }
}

export interface FakeSigningIn {
  readonly fields: { readonly [name: string]: string }
  readonly token: string | undefined
  readonly chosen: { readonly [part: string]: string }
  readonly notes: ReadonlyArray<string>
}

export type FakeFault =
  | "undeclaredName"
  | "secretNotSensitive"
  | "secretInPrompt"
  | "secretInError"
  | "secretInIdentity"
  | "fileOutsideStateDir"
  | "fileReadableByOthers"

export interface FakeScript {
  readonly prefix: string
  readonly names?: { readonly [part: string]: string | ReadonlyArray<string> }
  readonly fieldNames?: { readonly [field: string]: string | ReadonlyArray<string> }
  readonly configure?: (
    settings: { readonly [setting: string]: string },
    environment: { readonly [name: string]: string },
    methods: ReadonlyArray<FakeMethod>,
    detectionOff?: boolean,
  ) => string | FakeConfigured
  readonly takesFields?: (asked: {
    readonly method: string
    readonly fields: { readonly [name: string]: string }
    readonly missing: ReadonlyArray<string>
    readonly listed: ReadonlyArray<Wire.Field>
  }) => string | { readonly [name: string]: string }
  readonly takesRequirements?: (
    call: "detect" | "signIn",
    pins: Wire.Pins,
    requirements: ReadonlyArray<Wire.Requirement>,
  ) => string | ReadonlyArray<Wire.Requirement>
  readonly takesSources?: (
    sources: ReadonlyArray<Wire.Source>,
  ) => string | ReadonlyArray<Wire.Source>
  readonly signingIn?: (
    asked: FakeSignInRequest,
  ) => Effect.Effect<FakeSigningIn, PluginRefusal, FileSystem>
  readonly reads?: (
    source: Wire.Source,
    environment: { readonly [name: string]: string },
  ) => FakeRead | { readonly refused: PluginRefusal } | string | undefined
  readonly describes?: (input: FakeIdentityInput) => FakeDescription
  readonly detectFailure?: (failures: ReadonlyArray<DetectFailure>) => PluginRefusal
  readonly notSignedInWords?: string
  readonly methods: ReadonlyArray<FakeMethod>
  readonly levels: ReadonlyArray<Wire.Level>
  readonly targets: { readonly [level: string]: ReadonlyArray<FakeTarget> }
  readonly pinnedByName?: ReadonlyArray<string>
  readonly named?: { readonly [source: string]: string }
  readonly refusedRead?: {
    readonly warning: (refused: RefusedRead) => string
    readonly pinned: (refused: RefusedRead) => string
  }
  readonly typedRefusal?: (input: { readonly level: string; readonly principal: string }) => string
  readonly requirements: ReadonlyArray<Wire.RequirementKind>
  readonly logins: ReadonlyArray<FakeLogin>
  readonly file?: boolean
  readonly reach?: {
    readonly level: string
    readonly refused: { readonly [id: string]: Exclude<ReachStatus, "reachable"> }
    readonly waits?: true
    readonly ownNeedsMfaWords?: string
    readonly putBackFails?: PluginRefusal
    readonly signsInAs?: string
    readonly tellsPeopleApart?: true
    readonly silent?: ReadonlyArray<string>
    readonly idPattern?: string
    readonly badId?: string
  }
  readonly choices?: { readonly [list: string]: ReadonlyArray<FakeChoice> }
  readonly refuse?: { readonly [method: string]: PluginRefusal }
  readonly faults?: ReadonlyArray<FakeFault>
}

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
      token: "fake-refresh-token-0001",
      principal: "fake-refresh@example.com",
      kind: "user",
      lifetimeMillis: EXPIRY_WARNING_MILLIS + 1_000,
      refreshable: true,
    },
  ],
  file: true,
}

export const fakeName = (
  script: Pick<FakeScript, "prefix" | "names">,
  part: string,
): ReadonlyArray<string> => {
  if (script.names === undefined) return [`${script.prefix}_${part.toUpperCase()}`]
  const named = Object.hasOwn(script.names, part) ? script.names[part] : undefined
  return named === undefined ? [] : typeof named === "string" ? [named] : named
}

export const fakeNames = (
  script: Pick<FakeScript, "prefix" | "names" | "levels" | "file" | "fieldNames">,
) => [
  ...new Set([
    ...(script.names === undefined
      ? [
          "token",
          ...script.levels.map((level) => level.name),
          ...(script.file === true ? ["credentialsFile"] : []),
        ].flatMap((part) => fakeName(script, part))
      : Object.values(script.names).flat()),
    ...Object.values(script.fieldNames ?? {}).flat(),
  ]),
]

export const fakeValues = (
  script: Pick<FakeScript, "prefix" | "names">,
  part: string,
  value: string | undefined,
  to: FakeValue["to"] = ["env", "output"],
  sensitive = false,
): ReadonlyArray<FakeValue> =>
  value === undefined ? [] : fakeName(script, part).map((name) => ({ name, value, to, sensitive }))

export const levelValues = (
  script: Pick<FakeScript, "prefix" | "names">,
  targets: FakeIdentityInput["targets"],
): ReadonlyArray<FakeValue> =>
  Object.entries(targets).flatMap(([level, target]) => fakeValues(script, level, target?.id))

export const holdsIn =
  (source: Wire.Source, environment: { readonly [name: string]: string }) =>
  (name: string): string | undefined => {
    const held =
      source.kind === "env"
        ? environment[`${source.prefix ?? ""}${name}`]
        : source.kind === "values"
          ? source.values[name]
          : undefined
    return held === "" ? undefined : held
  }

const PLAIN_READ: FakeRead = { kept: new Map(), targets: {}, expiry: "lifetime", chosen: {} }

const plainDescription = (script: FakeScript, input: FakeIdentityInput): FakeDescription => {
  const method = input.via.kind === "signIn" ? input.via.method : undefined
  const open = script.methods.find((offered) => offered.name === method)?.fields ?? []
  return {
    principal: input.login.principal,
    kind: input.login.kind,
    targets: input.targets,
    file: script.file === true,
    values: [
      ...fakeValues(script, "token", input.login.token, ["env"], true),
      ...levelValues(script, input.targets),
      ...(script.names === undefined
        ? []
        : [
            ...fakeValues(script, "principal", input.login.principal),
            ...fakeValues(script, "expiresAt", input.expiresAt),
          ]),
      ...Object.entries(script.fieldNames ?? {}).flatMap(([field, named]) => {
        const value = open.some(({ name, secret }) => name === field && !secret)
          ? input.fields.get(field)
          : undefined
        return value === undefined || value === ""
          ? []
          : [named]
              .flat()
              .map((name): FakeValue => ({ name, value, to: ["env", "output"], sensitive: false }))
      }),
    ],
  }
}

const CREDENTIALS_FILE = "credentials.json"
const SIGNED_IN_TO_FILE = "signed-in-to.json"

interface SignedIn {
  login: FakeLogin
  folder: FakeLogin
  readonly method: string
  readonly selected: Map<string, Wire.Target | null>
  readonly fields: ReadonlyMap<string, string>
  readonly notes: ReadonlyArray<string>
  readonly read?: FakeRead
  readonly chosen: { readonly [part: string]: string }
  readonly pins: Wire.Pins
  issuedAt: number
  lost: PluginRefusal | undefined
}

interface Configured extends FakeConfigured {
  readonly script: FakeScript
  readonly stateDir: string
  readonly limits: { readonly [method: string]: number }
  readonly given: { readonly [setting: string]: string }
}

const refusal = (kind: Wire.ErrorKind, message: string, data?: PluginRefusal["data"]) =>
  Effect.fail<PluginRefusal>(data === undefined ? { kind, message } : { kind, message, data })

const invalid = (message: string) => refusal("invalidParams", message)

const PROTOCOL_METHODS = [
  "configure",
  "detect",
  "signIn",
  "targets",
  "select",
  "reach",
  "signInTo",
  "choices",
  "env",
  "signOut",
]

const MAX_SHOWN_FIELDS = 8

const declaredLevel = (script: FakeScript, method: string, name: string) => {
  const level = script.levels.find((declared) => declared.name === name)
  return level === undefined
    ? invalid(`${method}: this plugin has no level ${shownName(name)}`)
    : Effect.succeed(level)
}

const declaredLevels = (script: FakeScript, method: string, names: ReadonlyArray<string>) =>
  Effect.forEach([...names].sort(), (name) => declaredLevel(script, method, name), {
    discard: true,
  })

const declaredSignIn = (
  script: FakeScript,
  name: string,
  fields: { readonly [name: string]: string },
) => {
  const method = script.methods.find((offered) => offered.name === name)
  if (method === undefined)
    return invalid(`signIn: this plugin has no sign-in method ${shownName(name)}`)
  const unknown = [
    ...new Set(
      Object.keys(fields)
        .filter((given) => !method.fields.some((field) => field.name === given))
        .map(shownName),
    ),
  ].sort()
  return unknown.length === 0
    ? Effect.succeed(method)
    : invalid(
        `signIn: method ${method.name} has no field ${listedUpTo(unknown, ", ", MAX_SHOWN_FIELDS)}`,
      )
}

const decodeParams = <T>(schema: Schema.Codec<T, unknown>, params: unknown, method: string) =>
  Effect.mapError(Schema.decodeUnknownEffect(schema)(params), () => ({
    kind: "invalidParams",
    message: `the params of ${method} do not match credential.schema.json#/$defs/${method}Params`,
  }))

interface Plugin {
  readonly environment: { readonly [name: string]: string }
  configured: Configured | undefined
  signedIn: SignedIn | undefined
  readonly signedInTo: Set<string>
  readonly lists: Set<RunningList>
}

interface RunningList {
  readonly stop: Deferred.Deferred<void>
  readonly done: Deferred.Deferred<void>
}

const stopsLists = (script: FakeScript) => script.reach !== undefined

const listing = (plugin: Plugin, millis: number) =>
  Effect.gen(function* () {
    const list = { stop: yield* Deferred.make<void>(), done: yield* Deferred.make<void>() }
    plugin.lists.add(list)
    const stopped = Effect.andThen(
      Deferred.await(list.stop),
      refusal("cancelled", "The list of locations was stopped because the sign-in changed."),
    )
    const ended = Effect.suspend(() => {
      plugin.lists.delete(list)
      return Deferred.succeed(list.done, undefined)
    })
    yield* Effect.raceFirst(Effect.sleep(millis), stopped).pipe(Effect.ensuring(ended))
  })

const stopLists = (plugin: Plugin) =>
  Effect.forEach(plugin.lists, (list) => Deferred.succeed(list.stop, undefined), { discard: true })

const listsEnded = (plugin: Plugin) =>
  Effect.forEach([...plugin.lists], (list) => Deferred.await(list.done), { discard: true })

const faulty = (plugin: Plugin, fault: FakeFault) =>
  plugin.configured?.script.faults?.includes(fault) === true

const configure = (
  plugin: Plugin,
  scriptOf: (settings: { readonly [name: string]: string }) => FakeScript | string,
  params: unknown,
) =>
  Effect.gen(function* () {
    const wire = yield* decodeParams(Wire.ConfigureParams, params, "configure")
    if (wire.protocolVersion !== PROTOCOL_VERSION)
      return yield* refusal(
        "unsupportedProtocolVersion",
        `this plugin speaks only protocol version ${JSON.stringify(PROTOCOL_VERSION)}`,
      )
    if (!path.isAbsolute(wire.stateDir)) return yield* invalid("stateDir is not an absolute path.")
    const script = scriptOf(wire.settings ?? {})
    if (typeof script === "string") return yield* invalid(script)
    const computed = script.configure?.(
      wire.settings ?? {},
      plugin.environment,
      script.methods,
      wire.detectionOff === true,
    ) ?? {
      methods: script.methods,
      environment: plugin.environment,
    }
    if (typeof computed === "string") return yield* invalid(computed)
    plugin.configured = {
      ...computed,
      script,
      stateDir: wire.stateDir,
      limits: wire.callTimeoutsMillis,
      given: wire.settings ?? {},
    }
    return {
      methods: computed.methods.map((method) => ({
        name: method.name,
        label: method.label,
        fields: method.fields,
        ...(method.oneOf === undefined ? {} : { oneOf: method.oneOf }),
        ...(method.unavailable === undefined ? {} : { unavailable: method.unavailable }),
      })),
      levels: script.levels.map((level) =>
        level.name === script.reach?.level ? { ...level, reach: true } : level,
      ),
      sources: Object.keys(script.named ?? {}),
      requirements: script.requirements,
      names: fakeNames(script),
      ...(script.choices === undefined ? {} : { choiceLists: Object.keys(script.choices) }),
      protocolVersion: PROTOCOL_VERSION,
      driverVersion: "0.0.0-fake",
    } satisfies Wire.ConfigureResult
  })

const takenRequirements = (
  script: FakeScript,
  call: "detect" | "signIn",
  pins: Wire.Pins,
  requirements: ReadonlyArray<Wire.Requirement>,
) =>
  Effect.gen(function* () {
    if (script.takesRequirements !== undefined) {
      const taken = script.takesRequirements(call, pins, requirements)
      return typeof taken === "string" ? yield* invalid(taken) : taken
    }
    for (const requirement of requirements)
      if (!script.requirements.includes(requirement.kind))
        return yield* invalid(`The fake checks no ${requirement.kind}.`)
    return requirements
  })

const refusalOf = (
  plugin: Plugin,
  script: FakeScript,
  login: FakeLogin,
  level: string,
  id: string,
) => {
  const checks = script.reach
  if (checks === undefined || level !== checks.level || plugin.signedInTo.has(lowerCase(id)))
    return undefined
  if (holdsOnly(login, level)) return undefined
  const key = Object.keys(checks.refused).find((refused) => lowerCase(refused) === lowerCase(id))
  return key === undefined ? undefined : checks.refused[key]
}

const needsInteraction = (
  plugin: Plugin,
  script: FakeScript,
  login: FakeLogin,
  level: string,
  target: Wire.Target,
  written?: string,
  mfaWords?: string,
) => {
  const status = refusalOf(plugin, script, login, level, target.id)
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

const accept = (
  plugin: Plugin,
  script: FakeScript,
  login: FakeLogin,
  pins: Wire.Pins,
  requirements: ReadonlyArray<Wire.Requirement>,
  held: { readonly [level: string]: string | null } = {},
) =>
  Effect.gen(function* () {
    if (login.expired === true)
      return yield* refusal("expired", "The login has expired: sign in again.")
    for (const [level, id] of Object.entries(login.targets ?? {})) {
      const own = id === null ? undefined : targetOf(script, level, id)
      if (own !== undefined)
        yield* needsInteraction(
          plugin,
          script,
          login,
          level,
          own,
          undefined,
          script.reach?.ownNeedsMfaWords,
        )
    }
    const ids = Object.fromEntries(
      Object.entries(pins).map(([level, id]) => [level, namedTarget(script, level, id)?.id ?? id]),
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
          script.refusedRead?.pinned({ principal: login.principal, level, id }) ??
            `The login comes with ${level} ${comes}.`,
        )
    }
    const unmet = requirements.flatMap((requirement): Array<Wire.Requirement> => {
      if (requirement.kind === "scopes") {
        const missing = requirement.scopes.filter((scope) => !login.scopes?.includes(scope))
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
      if (target !== null)
        yield* needsInteraction(plugin, script, login, level, target, pins[level])
    return selected
  })

const signInWith = (plugin: Plugin, state: Omit<SignedIn, "folder" | "issuedAt" | "lost">) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    plugin.signedIn = { ...state, folder: state.login, issuedAt: now, lost: undefined }
    return plugin.signedIn
  })

const warningsOf = (plugin: Plugin, state: SignedIn) => {
  const script = plugin.configured?.script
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

const described = (plugin: Plugin, script: FakeScript, state: SignedIn): FakeDescription => {
  const millis = expiryOf(state)
  const input: FakeIdentityInput = {
    via: state.read === undefined ? { kind: "signIn", method: state.method } : { kind: "detected" },
    login: state.login,
    targets: Object.fromEntries(state.selected),
    pinned: Object.keys(state.pins),
    fields: state.fields,
    kept: state.read?.kept ?? new Map(),
    chosen: state.chosen,
    settings: plugin.configured?.given ?? {},
    expiresAt: Option.isNone(millis)
      ? undefined
      : (readExpiry(state)?.text ?? rfc3339(millis.value)),
  }
  return script.describes?.(input) ?? plainDescription(script, input)
}

const identityOf = (plugin: Plugin, script: FakeScript, state: SignedIn) => {
  const warnings = warningsOf(plugin, state)
  const { principal, kind, targets } = described(plugin, script, state)
  return {
    principal: faulty(plugin, "secretInIdentity") ? state.login.token : principal,
    kind,
    method: state.method,
    targets,
    ...Option.match(expiryOf(state), {
      onNone: () => ({}),
      onSome: (expiresAt) => ({ expiresAt: expiryTextOf(state, expiresAt) }),
    }),
    ...(warnings.length === 0 ? {} : { warnings }),
  }
}

const loginOf = (script: FakeScript, token: string) =>
  script.logins.find((login) => login.token === token)

const fromEnv = (environment: { readonly [name: string]: string }, name: string) =>
  Effect.gen(function* () {
    const token = environment[name]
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

const tokenInValues = (
  script: FakeScript,
  tokenName: string,
  values: { readonly [name: string]: string },
) =>
  Effect.gen(function* () {
    const token = values[tokenName]
    if (token !== undefined && token !== "") return token
    const file = fakeName(script, "credentialsFile")
      .map((name) => (Object.hasOwn(values, name) ? values[name] : undefined))
      .find((value) => value !== undefined)
    if (file === undefined) return undefined
    const files = yield* FileSystem
    const text = yield* Effect.orElseSucceed(files.readFile(file), () => "")
    try {
      const held: unknown = JSON.parse(text)
      return Predicate.isObjectOrArray(held) && "token" in held && typeof held.token === "string"
        ? held.token
        : undefined
    } catch {
      return undefined
    }
  })

const FolderChange = Schema.fromJsonString(Schema.Struct({ was: Schema.String, is: Schema.String }))

const tokenInFolder = (stateDir: string, token: string) =>
  Effect.gen(function* () {
    const files = yield* FileSystem
    const change = yield* files
      .readFile(path.join(stateDir, SIGNED_IN_TO_FILE))
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(FolderChange)), Effect.option)
    return Option.isSome(change) && change.value.was === token ? change.value.is : token
  })

const writeStateFile = (file: string, text: string, mode: number, failure: string) =>
  Effect.gen(function* () {
    const files = yield* FileSystem
    yield* files.rm(file, { force: true }).pipe(
      Effect.andThen(files.writeFile(file, text, { mode })),
      Effect.mapError(() => ({ kind: "internal", message: failure })),
    )
  })

const removeStateFile = (file: string, failure: string) =>
  Effect.gen(function* () {
    const files = yield* FileSystem
    yield* files
      .rm(file, { force: true })
      .pipe(Effect.mapError(() => ({ kind: "internal", message: failure })))
  })

const forgetFolderChange = (stateDir: string) =>
  removeStateFile(
    path.join(stateDir, SIGNED_IN_TO_FILE),
    "The record of who signed in could not be deleted.",
  )

const signFolderIn = (stateDir: string, state: SignedIn, other: FakeLogin) => {
  state.folder = other
  return other === state.login
    ? forgetFolderChange(stateDir)
    : writeStateFile(
        path.join(stateDir, SIGNED_IN_TO_FILE),
        JSON.stringify({ was: state.login.token, is: other.token }),
        OWNER_ONLY_FILE_MODE,
        "The record of who signed in could not be written.",
      )
}

const detect = (plugin: Plugin, config: Configured, params: unknown) =>
  Effect.gen(function* () {
    const { script, stateDir } = config
    const wire = yield* decodeParams(Wire.DetectParams, params, "detect")
    yield* declaredLevels(script, "detect", Object.keys(wire.pins))
    const requirements = yield* takenRequirements(script, "detect", wire.pins, wire.requirements)
    const sources = script.takesSources?.(wire.sources) ?? wire.sources
    if (typeof sources === "string") return yield* invalid(sources)
    const environment = plugin.configured?.environment ?? plugin.environment
    const tokenNames = fakeName(script, "token")
    let unreadableRegion: string | undefined
    const failures: Array<DetectFailure> = []
    for (const source of sources) {
      const named = script.named ?? {}
      if (source.kind === "named" && !Object.hasOwn(named, source.name))
        return yield* invalid(`The fake names no source ${source.name}.`)
      const held =
        source.kind === "env"
          ? yield* Effect.forEach(tokenNames, (name) =>
              Effect.map(fromEnv(environment, `${source.prefix ?? ""}${name}`), (found) => ({
                ...found,
                source: "env",
                variable: `${source.prefix ?? ""}${name}`,
              })),
            )
          : source.kind === "values"
            ? yield* Effect.forEach(tokenNames, (name) =>
                Effect.map(tokenInValues(script, name, source.values), (token) => {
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
      const found = set.find((candidate) => loginOf(script, candidate.token ?? "") !== undefined) ??
        set[0] ?? { token: undefined, source: "env", method: "env" }
      if (found.token === undefined) continue
      const read = script.reads === undefined ? PLAIN_READ : script.reads(source, environment)
      if (read === undefined) continue
      if (typeof read === "string") {
        unreadableRegion ??= read
        continue
      }
      const given = loginOf(script, found.token)
      if (given === undefined) {
        failures.push({
          refusal: {
            kind: "accessDenied",
            message: `The token in ${found.source} is not one the fake knows.`,
          },
          variable: found.variable,
        })
        continue
      }
      if ("refused" in read) {
        failures.push({ refusal: read.refused, variable: found.variable })
        continue
      }
      if (source.kind === "values") yield* listsEnded(plugin)
      const login =
        source.kind === "values"
          ? (loginOf(script, yield* tokenInFolder(stateDir, given.token)) ?? given)
          : given
      if (login !== given && script.reach?.tellsPeopleApart === true) {
        failures.push({
          refusal: {
            kind: "pinMismatch",
            message: "Another person has signed in since these values were made.",
          },
          variable: found.variable,
        })
        continue
      }
      const accepted = yield* Effect.result(
        accept(
          plugin,
          script,
          { ...login, targets: { ...login.foundTargets, ...login.targets } },
          wire.pins,
          requirements,
          { ...read.targets, ...targetsOf(script, read.chosen) },
        ),
      )
      if (Result.isFailure(accepted)) {
        failures.push({ refusal: accepted.failure, variable: found.variable })
        continue
      }
      const selected = accepted.success
      const state = yield* signInWith(plugin, {
        login,
        method: found.method,
        selected,
        pins: wire.pins,
        fields: new Map(),
        notes: [],
        read,
        chosen: read.chosen,
      })
      return { found: true, identity: identityOf(plugin, script, state), source: found.source }
    }
    const [first] = failures
    if (first !== undefined) {
      return yield* Effect.fail(script.detectFailure?.(failures) ?? first.refusal)
    }
    if (unreadableRegion !== undefined) return yield* invalid(unreadableRegion)
    return { found: false }
  })

const signIn = (
  plugin: Plugin,
  config: Configured,
  params: unknown,
  notify: Parameters<PluginHandler["answer"]>[2],
) =>
  Effect.gen(function* () {
    const { script, limits, stateDir } = config
    const wire = yield* decodeParams(Wire.SignInParams, params, "signIn")
    const method = yield* declaredSignIn(script, wire.method, wire.fields)
    yield* declaredLevels(script, "signIn", Object.keys(wire.pins))
    const requirements = yield* takenRequirements(script, "signIn", wire.pins, wire.requirements)
    if (method.unavailable !== undefined)
      return yield* refusal(method.unavailable.kind, method.unavailable.message)
    const environment = plugin.configured?.environment ?? plugin.environment
    const listed =
      plugin.configured?.methods.find((offered) => offered.name === method.name)?.fields ??
      method.fields
    const missing = method.fields
      .filter((field) => field.required && (wire.fields[field.name] ?? "") === "")
      .map((field) => field.name)
    const fields =
      script.takesFields?.({ method: method.name, fields: wire.fields, missing, listed }) ??
      wire.fields
    if (typeof fields === "string") return yield* invalid(fields)
    yield* checkListed(listed, method, fields)
    const signed =
      script.signingIn === undefined
        ? { fields, token: undefined, chosen: {}, notes: [] }
        : yield* script.signingIn({ method, fields, pins: wire.pins, environment })
    const token = signed.token ?? tokenOf(method, signed.fields)
    for (const kind of method.prompts ?? [])
      yield* prompt(notify, kind, faulty(plugin, "secretInPrompt") ? token : "FAKE-CODE")
    const budget = (limits["signIn"] ?? Number.POSITIVE_INFINITY) - ANSWER_BEFORE_LIMIT_MILLIS
    const wait = method.waitMillis === "untilLimit" ? budget : (method.waitMillis ?? 0)
    if (wait > 0) yield* Effect.sleep(Math.min(wait, budget))
    if (wait >= budget) return yield* refusal("timedOut", "Nobody finished the sign-in in time.")

    const login = loginOf(script, token)
    if (login === undefined)
      return yield* refusal(
        "accessDenied",
        faulty(plugin, "secretInError")
          ? `The token ${token} is not one the fake knows.`
          : "The token is not one the fake knows.",
      )
    const pinned = script.reach === undefined ? undefined : wire.pins[script.reach.level]
    if (script.reach !== undefined && method.prompts !== undefined && pinned !== undefined)
      plugin.signedInTo.add(
        lowerCase(namedTarget(script, script.reach.level, pinned)?.id ?? pinned),
      )
    const selected = yield* accept(
      plugin,
      script,
      login,
      wire.pins,
      requirements,
      targetsOf(script, signed.chosen),
    )
    const held = new Map(
      method.fields.flatMap(({ name }) =>
        Object.hasOwn(fields, name) ? [[name, fields[name] ?? ""] as const] : [],
      ),
    )
    yield* forgetFolderChange(stateDir)
    yield* stopLists(plugin)
    const state = yield* signInWith(plugin, {
      login,
      method: method.name,
      selected,
      pins: wire.pins,
      fields: held,
      notes: signed.notes,
      chosen: signed.chosen,
    })
    return identityOf(plugin, script, state)
  })

const checkListed = (
  listed: ReadonlyArray<Wire.Field>,
  method: FakeMethod,
  fields: { readonly [name: string]: string },
) =>
  Effect.gen(function* () {
    for (const field of listed)
      if (field.required && (fields[field.name] ?? "") === "")
        return yield* invalid(`${field.label} is required.`)
    for (const field of listed) {
      const value = fields[field.name]
      if (value !== undefined && field.choices !== undefined)
        if (!field.choices.some((choice) => choice.value === value))
          return yield* invalid(`${field.label} is not one of its choices.`)
    }
    for (const group of method.oneOf ?? [])
      if (group.filter((name) => (fields[name] ?? "") !== "").length !== 1)
        return yield* invalid(`Give exactly one of ${group.join(", ")}.`)
  })

const listTargets = (plugin: Plugin, script: FakeScript, params: unknown) =>
  Effect.gen(function* () {
    const wire = yield* decodeParams(Wire.TargetsParams, params, "targets")
    const level = yield* declaredLevel(script, "targets", wire.level)
    if (wire.typed !== undefined && level.typed === undefined)
      return yield* invalid(`targets: level ${level.name} takes no typed target`)
    if (level.chosen === "afterSignIn" && plugin.signedIn === undefined)
      return yield* refusal("notSignedIn", notSignedInWords(script))
    const login = plugin.signedIn?.folder
    if (plugin.signedIn !== undefined && hasFixedTargets(plugin.signedIn))
      return yield* invalid(
        `There is no ${level.label} to choose for these credentials: their targets are fixed.`,
      )
    const above = script.levels[script.levels.indexOf(level) - 1]
    const parent =
      above === undefined || wire.parent === undefined
        ? undefined
        : script.targets[above.name]?.find((listed) => listed.id === wire.parent)
    if (login !== undefined && above !== undefined && parent !== undefined)
      yield* needsInteraction(plugin, script, login, above.name, {
        id: parent.id,
        name: parent.name,
      })
    if (wire.typed !== undefined)
      return yield* typedTargets(plugin, script, plugin.signedIn, level, wire.parent, wire.typed)
    return {
      targets: (script.targets[level.name] ?? [])
        .filter((target) => target.unlisted !== true)
        .filter((target) => wire.parent === undefined || target.parent === wire.parent)
        .filter((target) => login === undefined || mayReach(script, login, level.name, target.id))
        .map((target) => ({ id: target.id, name: optionName(target) })),
    }
  })

const select = (plugin: Plugin, script: FakeScript, params: unknown) =>
  Effect.gen(function* () {
    const wire = yield* decodeParams(Wire.SelectParams, params, "select")
    const named = Object.keys(wire.targets)
    if (named.length === 0) return yield* invalid("select: targets names no level")
    yield* declaredLevels(script, "select", named)
    const required = script.levels.find(
      (level) => level.optional !== true && wire.targets[level.name] === null,
    )
    if (required !== undefined)
      return yield* invalid(
        `select: targets.${required.name} is null, but level ${required.name} is not optional`,
      )
    yield* listsEnded(plugin)
    const state = plugin.signedIn
    if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
    if (hasFixedTargets(state))
      return yield* invalid(
        "There is nothing to select for these credentials: their targets are fixed.",
      )
    for (const [name, id] of Object.entries(wire.targets)) {
      const level = yield* declaredLevel(script, "select", name)
      const pin = state.pins[name]
      if (id === null) {
        if (pin !== undefined)
          return yield* refusal("pinMismatch", `The block pins ${name} ${pin}: choose it.`)
        state.selected.set(name, null)
        continue
      }
      const target = targetOf(script, name, id)
      if (target === undefined || !mayReach(script, state.folder, name, id))
        return yield* invalid(`${id} is not a ${level.label} the login can choose.`)
      if (
        pin !== undefined &&
        lowerCase(namedTarget(script, name, pin)?.id ?? pin) !== lowerCase(id)
      )
        return yield* refusal("pinMismatch", `The block pins ${name} ${pin}, not ${id}.`)
      yield* needsInteraction(plugin, script, state.folder, name, target)
      state.selected.set(name, target)
    }
    state.lost = undefined
    state.login = state.folder
    return identityOf(plugin, script, state)
  })

const reachLevel = (script: FakeScript, method: string, level: string) =>
  Effect.flatMap(declaredLevel(script, method, level), () =>
    script.reach !== undefined && script.reach.level === level
      ? Effect.succeed(script.reach)
      : invalid(`${method}: level ${level} does not offer reach`),
  )

const reach = (plugin: Plugin, script: FakeScript, params: unknown) =>
  Effect.gen(function* () {
    const held = Predicate.isObjectOrArray(params) && "ids" in params ? params.ids : undefined
    const asked = Array.isArray(held) ? held.length : 0
    const checks = yield* reachLevel(
      script,
      "reach",
      Predicate.isObjectOrArray(params) && "level" in params ? String(params.level) : "",
    )
    if (asked > MAX_REACH_IDS)
      return yield* invalid(`reach: ids holds ${asked} ids, more than ${MAX_REACH_IDS}`)
    const wire = yield* decodeParams(Wire.ReachParams, params, "reach")
    const pattern = checks.idPattern === undefined ? undefined : new RegExp(checks.idPattern)
    const words = refusedWords(wire.level)
    const state = plugin.signedIn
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
        if (target === undefined) return { id, status: "noAccess", message: words.noAccess }
        const named = (reachable: boolean) =>
          reachable || lowerCase(id) === lowerCase(target.id) ? { name: target.name } : {}
        if (checks.silent?.some((silent) => lowerCase(silent) === lowerCase(target.id)) === true)
          return { id, status: "unknown", ...named(false), message: "no answer within 30s" }
        if (!mayReach(script, state.folder, wire.level, target.id))
          return { id, status: "noAccess", message: words.noAccess }
        const status = refusalOf(plugin, script, state.folder, wire.level, target.id)
        if (status === undefined) return { id, status: "reachable", ...named(true) }
        const shown = state.folder.kind === "servicePrincipal" ? "noAccess" : status
        return { id, status: shown, ...named(false), message: words[shown] }
      }),
    }
  })

const signInTo = (
  plugin: Plugin,
  config: Configured,
  params: unknown,
  notify: Parameters<PluginHandler["answer"]>[2],
) =>
  Effect.gen(function* () {
    const { script, stateDir } = config
    const wire = yield* decodeParams(Wire.SignInToParams, params, "signInTo")
    const checks = yield* reachLevel(script, "signInTo", wire.level)
    if (checks.idPattern !== undefined && !new RegExp(checks.idPattern).test(wire.id))
      return yield* invalid(
        `signInTo: id is ${shownName(wire.id)}, ${checks.badId ?? `not a ${wire.level} id`}`,
      )
    yield* listsEnded(plugin)
    const state = plugin.signedIn
    if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
    const target = namedTarget(script, wire.level, wire.id)
    if (target === undefined)
      return yield* invalid(`The fake has no ${wire.level} ${wire.id} to sign in to.`)
    if (state.login.kind === "servicePrincipal")
      return yield* invalid(
        `signInTo: a service principal signs in to its own ${wire.level}, with no person to sign in again`,
      )
    const method = script.methods.find((offered) => offered.name === state.method)
    for (const kind of method?.prompts ?? []) yield* prompt(notify, kind, "FAKE-CODE")
    if (checks.waits === true) return yield* Effect.never
    plugin.signedInTo.add(lowerCase(target.id))
    state.lost = checks.putBackFails
    const other = loginOf(script, checks.signsInAs ?? "")
    if (other !== undefined) yield* signFolderIn(stateDir, state, other)
    return {}
  })

const listChoices = (plugin: Plugin, script: FakeScript, params: unknown) =>
  Effect.gen(function* () {
    const { list, parent } = yield* decodeParams(Wire.ChoicesParams, params, "choices")
    const lists = script.choices ?? {}
    const listed = Object.hasOwn(lists, list) ? lists[list] : undefined
    if (listed === undefined)
      return yield* invalid(`choices: this plugin has no list ${shownName(list)}`)
    if (plugin.signedIn === undefined)
      return yield* refusal("notSignedIn", notSignedInWords(script))
    const millis = plugin.signedIn.login.listMillis
    if (millis !== undefined)
      yield* stopsLists(script) ? listing(plugin, millis) : Effect.sleep(millis)
    return {
      choices: listed
        .filter((choice) => parent === undefined || choice.parent === parent)
        .map(({ value, label, detail }) => ({
          value,
          label,
          ...(detail === undefined ? {} : { detail }),
        })),
    } satisfies Wire.ChoicesResult
  })

const MAX_QUOTED_CHARS = 256

const shownTarget = (level: string, id: string) =>
  `${level} ${level === "account" ? id : quotedWithin(id, MAX_QUOTED_CHARS)}`

const shownAs = (login: FakeLogin, level: string) => {
  const id = login.targets?.[level] ?? undefined
  return id === undefined ? quotedWithin(login.principal, MAX_QUOTED_CHARS) : shownTarget(level, id)
}

const describedLogin = (login: FakeLogin) =>
  `${shownAs(login, "role")} in account ${login.targets?.["account"] ?? "unknown"}`

const renew = (script: FakeScript, state: SignedIn, expiresAt: number, now: number) =>
  Effect.gen(function* () {
    const profile =
      state.read === undefined && state.method === "profile"
        ? (state.fields.get("profile") ?? state.chosen["profile"])
        : undefined
    const next = loginOf(script, state.login.renewsAs ?? "")
    if (profile === undefined || next === undefined) {
      state.issuedAt = now
      return
    }
    if (script.levels.every(({ name }) => next.targets?.[name] === state.login.targets?.[name])) {
      state.login = next
      state.folder = next
      state.issuedAt = now
      return
    }
    if (now < expiresAt) return
    for (const { name } of script.levels) {
      const pin = state.pins[name]
      if (pin !== undefined && next.targets?.[name] !== (namedTarget(script, name, pin)?.id ?? pin))
        return yield* refusal(
          "pinMismatch",
          `these credentials are for ${shownAs(next, name)}, but this block needs ${shownTarget(name, pin)}`,
        )
    }
    return yield* refusal(
      "expired",
      `profile ${quotedWithin(profile, MAX_QUOTED_CHARS)} now signs in as ${describedLogin(next)}, not as ${describedLogin(state.login)}: sign in again`,
    )
  })

const env = (plugin: Plugin, config: Configured) =>
  Effect.gen(function* () {
    const { script, stateDir } = config
    const state = plugin.signedIn
    if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
    if (state.lost !== undefined) return yield* Effect.fail(state.lost)
    if (script.reach?.tellsPeopleApart === true && state.folder !== state.login)
      return yield* refusal("expired", "Another person has signed in since. Sign in again.")
    const now = yield* Clock.currentTimeMillis
    const expiry = expiryOf(state)
    if (Option.isSome(expiry) && expiry.value - now <= EXPIRY_WARNING_MILLIS) {
      if (state.login.refreshable === true) yield* renew(script, state, expiry.value, now)
      else if (now >= expiry.value)
        return yield* refusal("expired", "The credential has expired: sign in again.")
    }
    const { token } = state.folder
    const found = described(plugin, script, { ...state, login: { ...state.login, token } })
    const hidden = !faulty(plugin, "secretNotSensitive")
    const values: Array<Wire.EnvValue> = found.values.map(({ to, sensitive, ...value }) => ({
      ...value,
      sensitive: sensitive && (hidden || value.value !== token),
      to: [...to],
      file: false,
    }))
    const fileNames = fakeName(script, "credentialsFile")
    if (found.file && fileNames.length > 0) {
      yield* writeCredentials(plugin, stateDir, token, fileNames, values)
    }
    if (faulty(plugin, "undeclaredName"))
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

const writeCredentials = (
  plugin: Plugin,
  stateDir: string,
  token: string,
  names: ReadonlyArray<string>,
  values: Array<Wire.EnvValue>,
) =>
  Effect.gen(function* () {
    const file = faulty(plugin, "fileOutsideStateDir")
      ? path.join(path.dirname(stateDir), CREDENTIALS_FILE)
      : path.join(stateDir, CREDENTIALS_FILE)
    yield* writeStateFile(
      file,
      JSON.stringify({ token }),
      faulty(plugin, "fileReadableByOthers") ? 0o644 : OWNER_ONLY_FILE_MODE,
      "The credentials file could not be written.",
    )
    for (const name of names)
      values.push({ name, value: file, sensitive: false, to: ["env"], file: true })
  })

const signOut = (plugin: Plugin, config: Configured) =>
  Effect.gen(function* () {
    yield* stopLists(plugin)
    const wait = plugin.signedIn?.login.signOutMillis
    if (wait !== undefined) yield* Effect.sleep(wait)
    plugin.signedIn = undefined
    const deleted = yield* Effect.forEach(
      [
        forgetFolderChange(config.stateDir),
        removeStateFile(
          path.join(config.stateDir, CREDENTIALS_FILE),
          "The credentials file could not be deleted.",
        ),
      ],
      Effect.result,
    )
    yield* Effect.forEach(deleted, Effect.fromResult, { discard: true })
    return {}
  })

export const fakeCredentialPlugin =
  (
    scriptOf: (settings: { readonly [name: string]: string }) => FakeScript | string,
  ): PluginFactory<FileSystem> =>
  (environment) =>
    Effect.sync((): PluginHandler<FileSystem> => {
      const plugin: Plugin = {
        environment,
        configured: undefined,
        signedIn: undefined,
        signedInTo: new Set(),
        lists: new Set(),
      }
      return {
        answer: (method, params, notify) =>
          Effect.gen(function* () {
            const refused = plugin.configured?.script.refuse?.[method]
            if (refused !== undefined) return yield* Effect.fail(refused)
            if (!PROTOCOL_METHODS.includes(method))
              return yield* invalid(`a credential plugin has no method ${shownName(method)}`)
            if (method === "configure") return yield* configure(plugin, scriptOf, params)
            const config = plugin.configured
            if (config === undefined)
              return yield* refusal("notConfigured", "Call configure first.")
            switch (method) {
              case "detect":
                return yield* detect(plugin, config, params)
              case "signIn":
                return yield* signIn(plugin, config, params, notify)
              case "targets":
                return yield* listTargets(plugin, config.script, params)
              case "select":
                return yield* select(plugin, config.script, params)
              case "reach":
                return yield* reach(plugin, config.script, params)
              case "signInTo":
                return yield* signInTo(plugin, config, params, notify)
              case "choices":
                return yield* listChoices(plugin, config.script, params)
              case "env":
                return yield* env(plugin, config)
              case "signOut":
                return yield* signOut(plugin, config)
              default:
                return yield* invalid(`The fake has no method ${method}.`)
            }
          }),
      }
    })

const targetsOf = (
  script: FakeScript,
  chosen: { readonly [part: string]: string } | undefined,
): { readonly [level: string]: string } =>
  Object.fromEntries(
    Object.entries(chosen ?? {}).filter(([part]) =>
      script.levels.some(({ name }) => name === part),
    ),
  )

const rfc3339 = (millis: number): string =>
  new Date(millis)
    .toISOString()
    .replace(/\.000Z$/, "Z")
    .replace(/(\.\d*[1-9])0+Z$/, "$1Z")

const RFC_3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/

export const parseRfc3339 = (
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

export const shownName = (name: string): string =>
  /^\w{0,64}$/.test(name) ? name : "(a name that is not an identifier)"

const tokenOf = (method: FakeMethod, fields: { readonly [name: string]: string }): string => {
  const names =
    typeof method.tokenField === "string" ? [method.tokenField] : (method.tokenField ?? ["token"])
  return (
    names.map((name) => fields[name] ?? "").find((value) => value !== "") ?? method.signsInAs ?? ""
  )
}

const readExpiry = (state: SignedIn) =>
  Predicate.isObject(state.read?.expiry) ? state.read.expiry : undefined

const expiryOf = (state: SignedIn): Option.Option<number> => {
  const read = readExpiry(state)
  if (read !== undefined) return Option.some(read.millis)
  return state.read?.expiry === "none" || state.login.lifetimeMillis === undefined
    ? Option.none()
    : Option.some(state.issuedAt + state.login.lifetimeMillis)
}

const expiryTextOf = (state: SignedIn, millis: number): string =>
  readExpiry(state)?.text ?? new Date(millis).toISOString()

const optionName = (target: FakeTarget): string =>
  target.domain === undefined ? target.name : `${target.name} · ${target.domain}`

const targetOf = (script: FakeScript, level: string, id: string): Wire.Target | undefined => {
  const found = script.targets[level]?.find((target) => target.id === id)
  return found === undefined ? undefined : { id: found.id, name: optionName(found) }
}

const isRefused = (script: FakeScript, level: string, id: string): boolean =>
  script.targets[level]?.some((target) => target.id === id && target.read === "refused") === true

const mayReach = (script: FakeScript, login: FakeLogin, level: string, id: string) =>
  targetOf(script, level, id) !== undefined && (login.access?.[level]?.includes(id) ?? true)

const typedTargets = (
  plugin: Plugin,
  script: FakeScript,
  state: SignedIn | undefined,
  level: Wire.Level,
  parent: string | undefined,
  typed: string,
) => {
  const id = trimLikeRust(typed)
  const found = script.targets[level.name]?.find(
    (target) => target.id === id && (parent === undefined || target.parent === parent),
  )
  if (
    found === undefined ||
    found.read === "refused" ||
    (state !== undefined && !mayReach(script, state.folder, level.name, id))
  )
    return invalid(
      script.typedRefusal?.({
        level: level.name,
        principal: state === undefined ? "" : described(plugin, script, state).principal,
      }) ?? `The login can read no such ${level.label}.`,
    )
  return Effect.succeed({
    targets: [{ id, name: found.read === "unavailable" ? id : optionName(found) }],
  })
}

const hasFixedTargets = (state: SignedIn): boolean =>
  state.login.fixedTargets === true ||
  (state.read !== undefined && state.login.foundTargets !== undefined)

const lowerCase = (id: string): string => id.toLowerCase()

const namedTarget = (script: FakeScript, level: string, text: string): FakeTarget | undefined =>
  script.targets[level]?.find(
    (listed) =>
      lowerCase(listed.id) === lowerCase(text) ||
      (listed.domain !== undefined && lowerCase(listed.domain) === lowerCase(text)) ||
      (script.pinnedByName?.includes(level) === true && lowerCase(listed.name) === lowerCase(text)),
  )

const holdsOnly = (login: FakeLogin, level: string): boolean =>
  (login.access?.[level]?.length ?? Number.POSITIVE_INFINITY) <= 1

const refusedWords = (
  level: string,
): { readonly [status in Exclude<ReachStatus, "reachable">]: string } => ({
  needsMfa: `The ${level} wants multi-factor authentication: sign in to it.`,
  needsSignIn: `The sign-in has no token for the ${level}: sign in to it.`,
  noAccess: "The sign-in has no access to it.",
  unknown: "The fake could not tell.",
})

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
