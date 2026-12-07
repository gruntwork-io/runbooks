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
 * list (a setting its script doesn't name is ignored, where each real
 * plugin refuses one), and for a bad method, field, pin or requirement before it does
 * anything else; `notSignedIn` for `env`, `targets` and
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
 */
import path from "node:path"
import { Clock, Effect, Layer, Option, Schema } from "effect"
import { MAX_REACH_ID } from "@runbooks/blocks-core/contract"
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
   * detected. A pin that names another answers `pinMismatch`.
   */
  readonly targets?: { readonly [level: string]: string }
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
  /** Why it cannot be used: signing in with it answers this. */
  readonly unavailable?: { readonly kind: Wire.ErrorKind; readonly message: string }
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
   * The name of each value `env` gives, by part: `token`, a level's name,
   * a setting's name, `credentialsFile`. Given, it is every name: a part it
   * leaves out gives no value. Absent, each part is named from `prefix`.
   */
  readonly names?: { readonly [part: string]: string }
  /**
   * The settings `configure` takes, each with the values it may have, as
   * the Azure plugin's `cloud` is `public` or `usgovernment`. Another value
   * answers `invalidParams`, as a plugin's does. `env` gives the value
   * under the setting's name (`names`). A setting it doesn't list is
   * ignored.
   */
  readonly settings?: { readonly [setting: string]: ReadonlyArray<string> }
  /**
   * By the name of a sign-in field that is not secret: the name or names
   * `env` gives what the sign-in held in it, as the AWS plugin gives a run
   * its Default Region as AWS_REGION and the Google plugin gives its as
   * three. A sign-in that left the field out, or gave it empty, gives
   * nothing under them.
   */
  readonly fieldNames?: { readonly [field: string]: string | ReadonlyArray<string> }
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
  readonly requirements: ReadonlyArray<Wire.RequirementKind>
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
   * `noAccess`, for it has no person to sign in again. An id of more than
   * `MAX_REACH_ID` characters, which the plugin's schema refuses, refuses
   * the whole check with `invalidParams`.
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

/** The name `env` gives a part's value: `FAKE_TOKEN`, `FAKE_ACCOUNT`; none for a part `names` leaves out. */
export const fakeName = (
  script: Pick<FakeScript, "prefix" | "names">,
  part: string,
): string | undefined => {
  if (script.names === undefined) return `${script.prefix}_${part.toUpperCase()}`
  return Object.hasOwn(script.names, part) ? script.names[part] : undefined
}

/** Every name the fake may set: its `configure`'s `names`. */
export const fakeNames = (
  script: Pick<FakeScript, "prefix" | "names" | "levels" | "settings" | "file" | "fieldNames">,
) => [
  ...[
    "token",
    ...script.levels.map((level) => level.name),
    ...Object.keys(script.settings ?? {}),
    ...(script.file === true ? ["credentialsFile"] : []),
  ].flatMap((part) => fakeName(script, part) ?? []),
  ...Object.values(script.fieldNames ?? {}).flat(),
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
  /** What the sign-in held in each field `fieldNames` names, by field: none for a detected login. */
  readonly fields: ReadonlyMap<string, string>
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
  /** What the script found on its machine, as `configure` read it. */
  readonly machine: FakeMachine | undefined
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
          const takes = script.settings ?? {}
          const settings = Object.entries(wire.settings ?? {}).filter(([setting]) =>
            Object.hasOwn(takes, setting),
          )
          const refused = settings.find(([setting, value]) => !takes[setting]?.includes(value))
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
            machine,
          }
          return {
            methods: script.methods.map((method) => ({
              name: method.name,
              label: method.label,
              fields: listedFields(method, machine),
              ...(method.oneOf === undefined ? {} : { oneOf: method.oneOf }),
              ...(method.unavailable === undefined ? {} : { unavailable: method.unavailable }),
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

      /** Pins at levels it declares, and requirements of kinds it checks; `invalidParams` otherwise. */
      const checkConstraints = (
        script: FakeScript,
        pins: Wire.Pins,
        requirements: ReadonlyArray<Wire.Requirement>,
      ) =>
        Effect.gen(function* () {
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
      ) =>
        Effect.gen(function* () {
          if (login.expired === true)
            return yield* refusal("expired", "The login has expired: sign in again.")
          // The plugin takes the sign-in's token in its own tenant before it reads a pin, so a login
          // whose own tenant wants the person is answered for that tenant, whatever the pin names.
          for (const [level, id] of Object.entries(login.targets ?? {})) {
            const own = targetOf(script, level, id)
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
          for (const [level, id] of Object.entries(ids))
            if (login.targets?.[level] !== undefined && login.targets[level] !== id)
              return yield* refusal(
                "pinMismatch",
                `The login comes with ${level} ${login.targets[level]}.`,
              )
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
          const selected = new Map<string, Wire.Target | null>()
          for (const [level, id] of Object.entries({ ...login.targets, ...ids })) {
            const target = targetOf(script, level, id)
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
      ) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          signedIn = { login, method, selected, fields, pins, issuedAt: now, lost: false }
          return signedIn
        })

      const identityOf = (state: SignedIn) => ({
        principal: faulty("secretInIdentity") ? state.login.token : state.login.principal,
        kind: state.login.kind,
        method: state.method,
        targets: Object.fromEntries(state.selected),
        ...Option.match(expiryOf(state), {
          onNone: () => ({}),
          onSome: (expiresAt) => ({ expiresAt: new Date(expiresAt).toISOString() }),
        }),
      })

      const loginOf = (script: FakeScript, token: string) =>
        script.logins.find((login) => login.token === token)

      /**
       * The token an `env` source finds: in the variable named for it, or
       * in the file `<that name>_FILE` names, as a web identity token file
       * is, its last newline dropped. A variable naming no file it can read
       * is refused.
       */
      const fromEnv = (name: string) =>
        Effect.gen(function* () {
          const token = environment[name]
          if (token !== undefined) return { token, method: "env" }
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

      const detect = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.DetectParams, params, "detect")
          yield* checkConstraints(script, wire.pins, wire.requirements)
          // A script that names no token value has none to find.
          const tokenName = fakeName(script, "token")
          for (const source of wire.sources) {
            const named = script.named ?? {}
            if (source.kind === "named" && !Object.hasOwn(named, source.name))
              return yield* invalid(`The fake names no source ${source.name}.`)
            const found =
              source.kind === "env"
                ? tokenName === undefined
                  ? { token: undefined, source: "env", method: "env" }
                  : { ...(yield* fromEnv(`${source.prefix ?? ""}${tokenName}`)), source: "env" }
                : source.kind === "values"
                  ? (() => {
                      const token = tokenName === undefined ? undefined : source.values[tokenName]
                      // A login the person signed in to a browser as is found as that method's again, as the plugin keeps the method in its values.
                      const signedInWith = script.methods.find(
                        (method) => method.signsInAs !== undefined && method.signsInAs === token,
                      )
                      return {
                        token,
                        source: source.from,
                        method: signedInWith?.name ?? source.from,
                      }
                    })()
                  : { token: named[source.name], source: source.name, method: source.name }
            if (found.token === undefined) continue
            const login = loginOf(script, found.token)
            if (login === undefined)
              return yield* refusal(
                "accessDenied",
                `The token in ${found.source} is not one the fake knows.`,
              )
            const selected = yield* accept(script, login, wire.pins, wire.requirements)
            const state = yield* signInWith(login, found.method, selected, wire.pins)
            return { found: true, identity: identityOf(state), source: found.source }
          }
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
          if (method.unavailable !== undefined)
            return yield* refusal(method.unavailable.kind, method.unavailable.message)
          for (const name of Object.keys(wire.fields))
            if (!method.fields.some((field) => field.name === name))
              return yield* invalid(`${method.name} has no field ${name}.`)
          const machineRefusal = machine?.refuses?.(method.name, wire.fields)
          if (machineRefusal !== undefined) return yield* Effect.fail(machineRefusal)
          for (const field of listedFields(method, machine)) {
            const value = wire.fields[field.name]
            if (field.required && (value === undefined || value === ""))
              return yield* invalid(`${field.label} is required.`)
            if (value !== undefined && field.choices !== undefined)
              if (!field.choices.some((choice) => choice.value === value))
                return yield* invalid(`${field.label} is not one of its choices.`)
            const check = Object.hasOwn(script.fieldChecks ?? {}, field.name)
              ? script.fieldChecks?.[field.name]
              : undefined
            const refused = value === undefined || value === "" ? undefined : check?.(value)
            if (refused !== undefined) return yield* invalid(refused)
          }
          for (const group of method.oneOf ?? [])
            if (group.filter((name) => (wire.fields[name] ?? "") !== "").length !== 1)
              return yield* invalid(`Give exactly one of ${group.join(", ")}.`)
          yield* checkConstraints(script, wire.pins, wire.requirements)
          const unlike = fieldUnlikePin(script, method, wire)
          if (unlike !== undefined) return yield* Effect.fail(unlike)

          const token = tokenOf(method, wire.fields)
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
          const selected = yield* accept(script, login, wire.pins, wire.requirements)
          const held = new Map(
            method.fields.flatMap(({ name, secret }) => {
              const value = wire.fields[name] ?? ""
              return secret || value === "" || !Object.hasOwn(script.fieldNames ?? {}, name)
                ? []
                : [[name, value] as const]
            }),
          )
          return identityOf(yield* signInWith(login, method.name, selected, wire.pins, held))
        })

      const targets = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.TargetsParams, params, "targets")
          const level = script.levels.find((declared) => declared.name === wire.level)
          if (level === undefined) return yield* invalid(`The fake has no level ${wire.level}.`)
          if (level.chosen === "afterSignIn" && signedIn === undefined)
            return yield* refusal("notSignedIn", "Sign in first.")
          const login = signedIn?.login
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
          if (state === undefined) return yield* refusal("notSignedIn", "Sign in first.")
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
                : `${method}: level ${level} does not offer reach: only ${script.reach.level} does.`,
            )

      const reach = (script: FakeScript, params: unknown) =>
        Effect.gen(function* () {
          const wire = yield* decodeParams(Wire.ReachParams, params, "reach")
          // The plugin's schema caps an id, and refuses the whole call for one past it.
          const tooLong = wire.ids.findIndex((id) => id.length > MAX_REACH_ID)
          if (tooLong >= 0)
            return yield* invalid(
              `The params of reach do not match its schema: ids[${tooLong}] is longer than ${MAX_REACH_ID} characters.`,
            )
          const checks = yield* reachLevel(script, "reach", wire.level)
          const pattern = checks.idPattern === undefined ? undefined : new RegExp(checks.idPattern)
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", "Sign in first.")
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
            return yield* invalid(`signInTo: id is neither a ${wire.level} id nor a domain.`)
          const state = signedIn
          if (state === undefined) return yield* refusal("notSignedIn", "Sign in first.")
          const target = namedTarget(script, wire.level, wire.id)
          if (target === undefined)
            return yield* invalid(`The fake has no ${wire.level} ${wire.id} to sign in to.`)
          if (state.login.kind === "servicePrincipal")
            return yield* invalid(
              "signInTo: a service principal signs in to its own tenant, with no person to sign in again.",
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
          if (state === undefined) return yield* refusal("notSignedIn", "Sign in first.")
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
          const tokenName = fakeName(script, "token")
          if (tokenName !== undefined)
            values.push({
              name: tokenName,
              value: state.login.token,
              sensitive: !faulty("secretNotSensitive"),
              to: ["env"],
              file: false,
            })
          for (const [level, target] of state.selected) {
            const name = fakeName(script, level)
            if (target !== null && name !== undefined)
              values.push({
                name,
                value: target.id,
                sensitive: false,
                to: ["env", "output"],
                file: false,
              })
          }
          for (const [setting, value] of config.settings) {
            const name = fakeName(script, setting)
            if (name !== undefined)
              values.push({ name, value, sensitive: false, to: ["env", "output"], file: false })
          }
          for (const [field, value] of state.fields) {
            const named = script.fieldNames?.[field] ?? []
            for (const name of typeof named === "string" ? [named] : named)
              values.push({ name, value, sensitive: false, to: ["env", "output"], file: false })
          }
          const fileName = fakeName(script, "credentialsFile")
          if (script.file === true && fileName !== undefined) {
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
            values.push({
              name: fileName,
              value: file,
              sensitive: false,
              to: ["env"],
              file: true,
            })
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

/** When the credential expires, in epoch milliseconds: never without a lifetime. */
const expiryOf = (state: SignedIn): Option.Option<number> =>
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
