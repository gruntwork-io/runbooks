import path from "node:path"
import { Clock, Effect, Layer, Option, Result, Schema } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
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
import {
  type Choice,
  type CredentialProvider,
  CredentialProviders,
  type ReachStatus,
} from "./provider.ts"
import { listed as listedUpTo } from "./rustDebug.ts"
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
  readonly authType?: string
  readonly values?: { readonly [part: string]: string }
  readonly foundTargets?: { readonly [level: string]: string | null }
  readonly bearer?: true
}

export interface FakeFieldDefault {
  readonly otherwise?: string
  readonly emptyAsksForNone?: true
}

export interface FakePart {
  readonly required?: true
  readonly sensitive?: true
  readonly to?: ReadonlyArray<"env" | "output">
  readonly typedIn?: string
  readonly settingWins?: true
  readonly emptyTo?: ReadonlyArray<"env" | "output">
}

export interface FakeSourceRegion {
  readonly field: string
  readonly env: ReadonlyArray<string>
  readonly values: ReadonlyArray<string>
  readonly refusal: (variable: string, value: string) => string | undefined
  readonly settingWins?: true
}

export type FileProblem = "noHome" | "relative" | "missing" | "notAFile" | "tooLarge"

export interface FakeMethod {
  readonly name: string
  readonly label: string
  readonly fields: ReadonlyArray<Wire.Field>
  readonly tokenField?: string | ReadonlyArray<string>
  readonly oneOf?: ReadonlyArray<ReadonlyArray<string>>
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
  readonly oneOfWords?: (group: ReadonlyArray<string>, filled: ReadonlyArray<string>) => string
  readonly unavailable?: { readonly kind: Wire.ErrorKind; readonly message: string }
  readonly refusal?: (
    fields: { readonly [name: string]: string },
    environment: { readonly [name: string]: string },
  ) => string | undefined
  readonly unavailableWithoutEnvironment?: (environment: {
    readonly [name: string]: string
  }) => string | undefined
  readonly staleSetting?: {
    readonly variable: string
    readonly field: string
    readonly exists: ReadonlyArray<string>
    readonly signsInAs: string
    readonly warning: (stale: string, environment: { readonly [name: string]: string }) => string
  }
  readonly chooses?: (
    fields: { readonly [name: string]: string },
    environment: { readonly [name: string]: string },
  ) => { readonly [part: string]: string }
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

export interface FakeMachine {
  readonly choices?: {
    readonly [method: string]: {
      readonly [field: string]: NonNullable<Wire.Field["choices"]>
    }
  }
  readonly refuses?: (
    method: string,
    fields: { readonly [name: string]: string },
  ) => PluginRefusal | undefined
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
}

export interface FakeIdentityValue {
  readonly name: string
  readonly value: string
  readonly to: ReadonlyArray<"env" | "output">
}

export type FakeFault =
  | "undeclaredName"
  | "secretNotSensitive"
  | "secretInPrompt"
  | "secretInError"
  | "secretInIdentity"
  | "fileOutsideStateDir"
  | "fileReadableByOthers"

const PUT_BACK_FAILURES = {
  internal: 'az account set failed: "The subscription could not be set".',
  timedOut: "az account set did not finish within 60 seconds",
} as const

export interface FakeScript {
  readonly prefix: string
  readonly names?: { readonly [part: string]: string | ReadonlyArray<string> }
  readonly tokenVariable?: string
  readonly tokenTo?: ReadonlyArray<"env" | "output">
  readonly moreTokenVariables?: ReadonlyArray<string>
  readonly parts?: { readonly [part: string]: FakePart }
  readonly readsExpiry?: true
  readonly sourceTargets?: { readonly [level: string]: ReadonlyArray<string> }
  readonly sourceRegion?: FakeSourceRegion
  readonly settings?: { readonly [setting: string]: ReadonlyArray<string> }
  readonly settingDefaults?: { readonly [setting: string]: string }
  readonly trimmedFields?: true
  readonly fieldNames?: { readonly [field: string]: string | ReadonlyArray<string> }
  readonly fieldDefaults?: { readonly [field: string]: FakeFieldDefault }
  readonly fieldChecks?: {
    readonly [field: string]: (value: string) => string | undefined
  }
  readonly fieldProblems?: (found: {
    readonly method: string
    readonly fields: { readonly [name: string]: string }
    readonly missing: ReadonlyArray<string>
  }) => string | undefined
  readonly notAChoice?: (found: {
    readonly method: string
    readonly field: string
    readonly value: string
    readonly choices: ReadonlyArray<string>
  }) => string
  readonly settingChecks?: (settings: { readonly [setting: string]: string }) => string | undefined
  readonly constraintsCheck?: (
    call: "detect" | "signIn",
    pins: Wire.Pins,
    requirements: ReadonlyArray<Wire.Requirement>,
  ) => string | undefined
  readonly identity?: (input: FakeIdentityInput) => ReadonlyArray<FakeIdentityValue>
  readonly card?: (input: FakeIdentityInput) => Pick<Wire.Identity, "kind" | "targets">
  readonly principalOf?: (input: Pick<FakeIdentityInput, "login" | "targets">) => string
  readonly detectFailure?: (failures: ReadonlyArray<DetectFailure>) => PluginRefusal
  readonly notSignedInWords?: string
  readonly sourcesCheck?: (sources: ReadonlyArray<Wire.Source>) => string | undefined
  readonly machine?: (environment: { readonly [name: string]: string }) => FakeMachine
  readonly methods: ReadonlyArray<FakeMethod>
  readonly levels: ReadonlyArray<Wire.Level>
  readonly targets: { readonly [level: string]: ReadonlyArray<FakeTarget> }
  readonly pinnedByName?: ReadonlyArray<string>
  readonly named?: { readonly [source: string]: string }
  readonly namedChooses?: {
    readonly [source: string]: (environment: { readonly [name: string]: string }) =>
      | {
          readonly [part: string]: string
        }
      | undefined
  }
  readonly choiceRefusal?: (
    chosen: { readonly [part: string]: string },
    environment: { readonly [name: string]: string },
  ) => { readonly kind: Wire.ErrorKind; readonly message: string } | undefined
  readonly refusedRead?: {
    readonly warning: (refused: RefusedRead) => string
    readonly pinned: (refused: RefusedRead) => string
  }
  readonly typedRefusal?: (input: { readonly level: string; readonly principal: string }) => string
  readonly requirements: ReadonlyArray<Wire.RequirementKind>
  readonly splitsScopes?: true
  readonly logins: ReadonlyArray<FakeLogin>
  readonly file?: boolean
  readonly reach?: {
    readonly level: string
    readonly refused: { readonly [id: string]: Exclude<ReachStatus, "reachable"> }
    readonly waits?: true
    readonly putBackFails?: keyof typeof PUT_BACK_FAILURES
    readonly silent?: ReadonlyArray<string>
    readonly idPattern?: string
    readonly badId?: string
    readonly field?: string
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

const CREDENTIALS_FILE = "credentials.json"

interface SignedIn {
  readonly login: FakeLogin
  readonly method: string
  readonly selected: Map<string, Wire.Target | null>
  readonly fields: ReadonlyMap<string, string>
  readonly notes: ReadonlyArray<string>
  readonly read?: {
    readonly parts: ReadonlyMap<string, string>
    readonly expiresAt?: number
    readonly expiresText?: string
    readonly yielding: ReadonlyMap<string, string>
  }
  readonly chosen?: { readonly [part: string]: string }
  readonly pins: Wire.Pins
  issuedAt: number
  lost: keyof typeof PUT_BACK_FAILURES | undefined
}

interface Configured {
  readonly script: FakeScript
  readonly stateDir: string
  readonly limits: { readonly [method: string]: number }
  readonly settings: ReadonlyArray<readonly [setting: string, value: string]>
  readonly given: { readonly [setting: string]: string }
  readonly machine: FakeMachine | undefined
}

const unavailabilityOf = (method: FakeMethod, environment: { readonly [name: string]: string }) => {
  if (method.unavailable !== undefined) return { unavailable: method.unavailable }
  const why = method.unavailableWithoutEnvironment?.(environment)
  return why === undefined
    ? {}
    : { unavailable: { kind: "notConfigured", message: why } satisfies FakeMethod["unavailable"] }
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

export const fakeCredentialPlugin =
  (
    scriptOf: (settings: { readonly [name: string]: string }) => FakeScript | string,
  ): PluginFactory<FileSystem> =>
  (environment) =>
    Effect.sync((): PluginHandler<FileSystem> => {
      let configured: Configured | undefined
      let signedIn: SignedIn | undefined
      const signedInTo = new Set<string>()

      const faulty = (fault: FakeFault) => configured?.script.faults?.includes(fault) === true

      const configure = (params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.ConfigureParams, params, "configure")
          if (wire.protocolVersion !== PROTOCOL_VERSION)
            return yield* refusal(
              "unsupportedProtocolVersion",
              `this plugin speaks only protocol version ${JSON.stringify(PROTOCOL_VERSION)}`,
            )
          if (!path.isAbsolute(wire.stateDir))
            return yield* invalid("stateDir is not an absolute path.")
          const script = scriptOf(wire.settings ?? {})
          if (typeof script === "string") return yield* invalid(script)
          const unaccepted = script.settingChecks?.(wire.settings ?? {})
          if (unaccepted !== undefined) return yield* invalid(unaccepted)
          const takes = script.settings ?? {}
          const settings = Object.entries({ ...script.settingDefaults, ...wire.settings }).filter(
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
          for (const requirement of requirements)
            if (!script.requirements.includes(requirement.kind))
              return yield* invalid(`The fake checks no ${requirement.kind}.`)
        })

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
              yield* needsInteraction(script, login, level, own, undefined, OWN_TENANT_WANTS_MFA)
          }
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
            lost: undefined,
            ...(read === undefined ? {} : { read }),
            ...(chosen === undefined ? {} : { chosen }),
          }
          return signedIn
        })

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
        const card = configured?.script.card?.(identityInputOf(state))
        return {
          principal: faulty("secretInIdentity")
            ? state.login.token
            : principalOf(configured?.script, state),
          kind: card?.kind ?? state.login.kind,
          method: state.method,
          targets: card?.targets ?? Object.fromEntries(state.selected),
          ...Option.match(expiryOf(configured?.script, state), {
            onNone: () => ({}),
            onSome: (expiresAt) => ({ expiresAt: expiryTextOf(state, expiresAt) }),
          }),
          ...(warnings.length === 0 ? {} : { warnings }),
        }
      }

      const loginOf = (script: FakeScript, token: string) =>
        script.logins.find((login) => login.token === token)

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
          yield* declaredLevels(script, "detect", Object.keys(wire.pins))
          yield* checkConstraints(script, "detect", wire.pins, wire.requirements)
          const unreadable = script.sourcesCheck?.(wire.sources)
          if (unreadable !== undefined) return yield* invalid(unreadable)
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
              accept(
                script,
                { ...login, targets: { ...login.foundTargets, ...login.targets } },
                wire.pins,
                wire.requirements,
                { ...read.targets, ...targetsOf(script, chosen) },
              ),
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
          const method = yield* declaredSignIn(script, wire.method, wire.fields)
          yield* declaredLevels(script, "signIn", Object.keys(wire.pins))
          yield* checkConstraints(script, "signIn", wire.pins, wire.requirements)
          if (method.unavailable !== undefined)
            return yield* refusal(method.unavailable.kind, method.unavailable.message)
          const fields = script.trimmedFields === true ? trimmedFieldsOf(wire.fields) : wire.fields
          const missing = method.fields
            .filter((field) => field.required && (fields[field.name] ?? "") === "")
            .map((field) => field.name)
          const problems = script.fieldProblems?.({
            method: method.name,
            fields,
            missing,
          })
          if (problems !== undefined) return yield* invalid(problems)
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
          const level = yield* declaredLevel(script, "targets", wire.level)
          if (wire.typed !== undefined && level.typed === undefined)
            return yield* invalid(`targets: level ${level.name} takes no typed target`)
          if (level.chosen === "afterSignIn" && signedIn === undefined)
            return yield* refusal("notSignedIn", notSignedInWords(script))
          const login = signedIn?.login
          if (signedIn !== undefined && hasFixedTargets(signedIn))
            return yield* invalid(
              `There is no ${level.label} to choose for these credentials: their targets are fixed.`,
            )
          const above = script.levels[script.levels.indexOf(level) - 1]
          const parent =
            above === undefined || wire.parent === undefined
              ? undefined
              : script.targets[above.name]?.find((listed) => listed.id === wire.parent)
          if (login !== undefined && above !== undefined && parent !== undefined)
            yield* needsInteraction(script, login, above.name, { id: parent.id, name: parent.name })
          if (wire.typed !== undefined)
            return yield* typedTargets(script, signedIn, level, wire.parent, wire.typed)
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
          const state = signedIn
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
          state.lost = undefined
          return identityOf(state)
        })

      const reachLevel = (script: FakeScript, method: string, level: string) =>
        Effect.flatMap(declaredLevel(script, method, level), () =>
          script.reach !== undefined && script.reach.level === level
            ? Effect.succeed(script.reach)
            : invalid(`${method}: level ${level} does not offer reach`),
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
              if (target === undefined)
                return { id, status: "noAccess", message: REFUSED_WORDS.noAccess }
              const named = (reachable: boolean) =>
                reachable || lowerCase(id) === lowerCase(target.id) ? { name: target.name } : {}
              if (
                checks.silent?.some((silent) => lowerCase(silent) === lowerCase(target.id)) === true
              )
                return { id, status: "unknown", ...named(false), message: "no answer within 30s" }
              if (!mayReach(script, state.login, wire.level, target.id))
                return { id, status: "noAccess", message: REFUSED_WORDS.noAccess }
              const status = refusalOf(script, state.login, wire.level, target.id)
              if (status === undefined) return { id, status: "reachable", ...named(true) }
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
          state.lost = checks.putBackFails
          return {}
        })

      const env = (config: Configured) =>
        Effect.gen(function* () {
          const { script, stateDir } = config
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", notSignedInWords(script))
          if (state.lost !== undefined)
            return yield* refusal(state.lost, PUT_BACK_FAILURES[state.lost])
          const now = yield* Clock.currentTimeMillis
          const expiry = expiryOf(script, state)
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
          if (script.names !== undefined) {
            for (const name of fakeName(script, "principal"))
              values.push({
                name,
                value: principalOf(script, state),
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
                spec.settingWins === true && setting !== undefined && trimLikeRust(setting) !== ""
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
            const expiresAt = expiryOf(script, state)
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
                  mode: faulty("fileReadableByOthers") ? 0o644 : OWNER_ONLY_FILE_MODE,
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
          for (const { name, value, to } of script.identity?.(identityInputOf(state)) ?? [])
            values.push({ name, value, sensitive: false, to, file: false })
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
            ...Option.match(expiryOf(script, state), {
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
            if (!PROTOCOL_METHODS.includes(method))
              return yield* invalid(`a credential plugin has no method ${shownName(method)}`)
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

export const expandHome = (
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
      readonly targets: { readonly [level: string]: string }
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

const fieldValueOf = (config: Configured, state: SignedIn, field: string): string | undefined => {
  const typed = state.fields.get(field)
  if (typed !== undefined && typed !== "") return typed
  const defaults = config.script.fieldDefaults
  const fallback =
    defaults !== undefined && Object.hasOwn(defaults, field) ? defaults[field] : undefined
  const came = state.read?.yielding.get(field) ?? state.chosen?.[field]
  if (fallback === undefined) return undefined
  if (typed === "" && fallback.emptyAsksForNone === true) return came
  const given = Object.hasOwn(config.given, field) ? config.given[field] : undefined
  const setting =
    given === undefined || config.script.trimmedFields !== true ? given : trimLikeRust(given)
  return setting === undefined || setting === "" ? (came ?? fallback.otherwise) : setting
}

export const shownName = (name: string): string =>
  /^\w{0,64}$/.test(name) ? name : "(a name that is not an identifier)"

const trimmedFieldsOf = (fields: { readonly [name: string]: string }) =>
  Object.fromEntries(Object.entries(fields).map(([name, text]) => [name, trimLikeRust(text)]))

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
    : { signsInAs: stale.signsInAs, warning: stale.warning(named, environment) }
}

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

const tokenOf = (method: FakeMethod, fields: { readonly [name: string]: string }): string => {
  const names =
    typeof method.tokenField === "string" ? [method.tokenField] : (method.tokenField ?? ["token"])
  return (
    names.map((name) => fields[name] ?? "").find((value) => value !== "") ?? method.signsInAs ?? ""
  )
}

const fieldUnlikePin = (
  script: FakeScript,
  method: FakeMethod,
  wire: Pick<Wire.SignInParams, "fields" | "pins">,
): PluginRefusal | undefined => {
  const { field, level } = script.reach ?? {}
  const pin = level === undefined ? undefined : wire.pins[level]
  const typed = field === undefined ? "" : trimLikeRust(wire.fields[field] ?? "")
  return pin === undefined || typed === "" || lowerCase(typed) === lowerCase(pin)
    ? undefined
    : {
        kind: "pinMismatch",
        message: `The block pins ${level} ${lowerCase(pin)}, but the ${method.fields.find((each) => each.name === field)?.label ?? field} field says ${lowerCase(typed)}.`,
      }
}

const expiryOf = (script: FakeScript | undefined, state: SignedIn): Option.Option<number> =>
  state.read?.expiresAt !== undefined
    ? Option.some(state.read.expiresAt)
    : state.read !== undefined && script?.readsExpiry === true
      ? Option.none()
      : lifetimeExpiryOf(state)

const expiryTextOf = (state: SignedIn, millis: number): string =>
  state.read?.expiresText ?? new Date(millis).toISOString()

const lifetimeExpiryOf = (state: SignedIn): Option.Option<number> =>
  state.login.lifetimeMillis === undefined
    ? Option.none()
    : Option.some(state.issuedAt + state.login.lifetimeMillis)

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
    (state !== undefined && !mayReach(script, state.login, level.name, id))
  )
    return invalid(
      script.typedRefusal?.({
        level: level.name,
        principal: state === undefined ? "" : principalOf(script, state),
      }) ?? `The login can read no such ${level.label}.`,
    )
  return Effect.succeed({
    targets: [{ id, name: found.read === "unavailable" ? id : optionName(found) }],
  })
}

const hasFixedTargets = (state: SignedIn): boolean =>
  state.login.fixedTargets === true ||
  (state.read !== undefined && state.login.foundTargets !== undefined)

const identityInputOf = (state: SignedIn): FakeIdentityInput => ({
  via: state.read === undefined ? { kind: "signIn", method: state.method } : { kind: "detected" },
  login: state.login,
  targets: Object.fromEntries(state.selected),
  pinned: Object.keys(state.pins),
})

const principalOf = (script: FakeScript | undefined, state: SignedIn): string =>
  script?.principalOf?.({ login: state.login, targets: Object.fromEntries(state.selected) }) ??
  state.login.principal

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

const OWN_TENANT_WANTS_MFA =
  'az account get-access-token failed: "AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication".'

const REFUSED_WORDS: { readonly [status in Exclude<ReachStatus, "reachable">]: string } = {
  needsMfa: "The tenant wants multi-factor authentication: sign in to it.",
  needsSignIn: "The sign-in has no token for the tenant: sign in to it.",
  noAccess: "The sign-in has no access to it.",
  unknown: "The fake could not tell.",
}

/** The plugin client has no call for a list beside the levels, so a fake's are added here, after it. */
const withChoices = (
  provider: CredentialProvider,
  choices: NonNullable<FakeScript["choices"]>,
): CredentialProvider => ({
  ...provider,
  describe: Effect.map(provider.describe, (info) => ({
    ...info,
    choiceLists: Object.keys(choices),
  })),
  choices: (list, parent) =>
    Effect.flatMap(provider.env, () => {
      const listed = Object.hasOwn(choices, list) ? choices[list] : undefined
      return listed === undefined
        ? new CredentialError({ kind: "invalidParams", message: `The fake has no list ${list}.` })
        : Effect.succeed(
            listed
              .filter((choice) => Option.isNone(parent) || choice.parent === parent.value)
              .map(({ value, label, detail }) => ({
                value,
                label,
                ...(detail === undefined ? {} : { detail }),
              })),
          )
    }),
})

export const fakeCredentialProviders = (scripts: {
  readonly [provider: string]: FakeScript
}): Layer.Layer<CredentialProviders, never, FileSystem> =>
  Layer.effect(
    CredentialProviders,
    Effect.map(CredentialProviders, ({ open }) =>
      CredentialProviders.of({
        open: (provider, config) =>
          Effect.map(open(provider, config), (opened) => {
            const choices = scripts[provider]?.choices
            return choices === undefined ? opened : withChoices(opened, choices)
          }),
      }),
    ),
  ).pipe(Layer.provide(pluginProviders(scripts)))

const pluginProviders = (scripts: {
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
