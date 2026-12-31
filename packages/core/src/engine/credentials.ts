import type { Duration } from "effect"
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Equal,
  Exit,
  Fiber,
  Latch,
  Option,
  Order,
  Record as Rec,
  Redacted,
  Result,
  Scope,
  Semaphore,
  Stream,
  Struct,
} from "effect"
import {
  type BlockId,
  type CredentialBlock,
  CredentialError,
  type CredentialErrorKind,
  type CredentialRequest,
  type DetectSource,
  type LevelLook,
  type LevelRequest,
  type MethodLook,
  type OutputDecls,
  reachIdIssue,
  roleEnvName,
  roleKey,
} from "@runbooks/blocks-core/contract"
import {
  canSignInWith,
  type CredentialAction,
  EXPIRY_WARNING_MILLIS,
  type CredentialState,
  type CredentialStateTag,
  MAX_ROW_NAME,
  type LevelChoice,
  machineLogin,
  MAX_FORM_TARGETS,
  type MethodLookView,
  type MethodView,
  providerWords,
  type ReachRow,
  shownTargetName,
  signInFixes,
  unmetName,
} from "../credential/lifecycle.ts"
import type {
  Constraints,
  CredentialEnv,
  CredentialProvider,
  Detected,
  Identity,
  Level,
  Method,
  ProviderConfig,
  ProviderInfo,
  Reached,
  ReachStatus,
  ResolvedSource,
  SourceValue,
  Target,
  TargetList,
} from "../credential/provider.ts"
import { isSensitiveOutput, MASK, maskOutput, revealOutput } from "../domain/exec/outputValues.ts"
import {
  type HeldRequest,
  maskRequest,
  revealRequest,
  sensitiveValuesOf,
} from "../credential/heldRequest.ts"
import { MAX_CHOICES, MAX_SIGN_IN_FIELD, MAX_TYPED_TARGET } from "../credential/provider.ts"
import { CREDENTIAL_CALL_BOUNDS } from "../credential/plugin.ts"
import {
  type Places,
  fieldList,
  newPlaces,
  plainOrNumbered,
  shownBeside,
  shownIds,
  type ShownState,
  shownState,
} from "../credential/shownState.ts"
import { stateDirOf } from "../credential/stateDir.ts"
import { cutText } from "../cut-text.ts"
import { confirmsDetected, TRANSITIONS, withWords } from "./credentialMachine.ts"
import type { CredentialStore } from "./credentialStore.ts"
import { quoted, type RoleRead } from "./roleIds.ts"
import type { SavedCredential } from "./sessionStore.ts"
import type { CredentialHandle } from "./env.ts"
import { said } from "../domain/boilerplate/said.ts"
import { namedWord } from "../domain/exec/blockEnv.ts"
import { redactor } from "../domain/vcs/redact.ts"
import { LONE_SURROGATE, markedInvisible } from "../document/invisible.ts"
import { blockMarkdownTree, textTree } from "../document/markdown.ts"
import type { TreeNode } from "../document/tree.ts"
import { bugInRunbooks, bugInRunbooksError } from "../errors/bug.ts"
import { characterCount } from "../services/ProcessSpawner.ts"
import { type Held, hold, redacted, reveal } from "./held.ts"
import type { ActResult, EngineEvent, Origin } from "./protocol.ts"
import { keepTargets, type Login, type LoginLists } from "./suggestions.ts"

const START_MARGIN_MILLIS = 10_000
export const PROVIDER_CALL_TIMEOUT_MILLIS = CREDENTIAL_CALL_BOUNDS.call + START_MARGIN_MILLIS
export const SIGN_IN_TIMEOUT_MILLIS = CREDENTIAL_CALL_BOUNDS.signIn + START_MARGIN_MILLIS
/** Timers stop while the machine sleeps, so a watch reads the clock again at least this often. */
const EXPIRY_CHECK_MILLIS = 60_000

interface CredentialSlot {
  readonly id: BlockId
  readonly block: CredentialBlock<any>
  readonly outputs: OutputDecls<string>
}

export interface PlacedSlot extends CredentialSlot {
  readonly index: number
}

export type ProviderNetwork = Pick<ProviderConfig, "caBundleFile" | "proxy">

export type OpenProvider = (
  provider: string,
  config: ProviderConfig,
) => Effect.Effect<CredentialProvider, CredentialError, Scope.Scope>

export type SourceRun =
  | { readonly _tag: "Done"; readonly outputs: ReadonlyMap<string, Held<string>> }
  | { readonly _tag: "Failed" }
  | { readonly _tag: "Pending" }

export interface CredentialHost {
  readonly update: <A>(change: (emit: (event: EngineEvent) => void) => A) => Effect.Effect<A>
  readonly sourceRun: (block: BlockId) => SourceRun
  readonly sourceEnded: (
    block: BlockId,
  ) => Effect.Effect<Exclude<SourceRun, { readonly _tag: "Pending" }>>
  readonly scope: Scope.Scope
  readonly stateFolder: string
  readonly environmentNow: () => Effect.Effect<ProviderConfig["environment"]>
  readonly secrets: ReadonlyArray<Redacted.Redacted<string>>
  readonly secretsRead: (block: BlockId) => ReadonlyArray<string>
  readonly store: CredentialStore
  readonly network: Effect.Effect<ProviderNetwork>
  readonly rereadTrust: Effect.Effect<void>
  readonly resuming: ReadonlyMap<BlockId, SavedCredential>
  readonly roles: (block: BlockId) => ReadonlyArray<RoleRead>
  readonly unlocked: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>
  readonly usersOf: (block: BlockId) => ReadonlyArray<BlockId>
  readonly closing: () => boolean
}

type Fields = { readonly [name: string]: Redacted.Redacted<string> }

interface Answer {
  readonly id: string
  readonly status: ReachStatus
  readonly name?: string
  readonly message?: string
}

export interface Asked {
  readonly credential: Credential
  readonly targets: ReadonlyArray<{ readonly role: string; readonly id: string }>
}

type Ready = Extract<CredentialState, { readonly _tag: "Ready" }>
type SigningInTo = Extract<CredentialState, { readonly _tag: "SigningInTo" }>
type SigningIn = Extract<CredentialState, { readonly _tag: "SigningIn" }>
type ChoosingTarget = Extract<CredentialState, { readonly _tag: "ChoosingTarget" }>
type Found = Extract<CredentialState, { readonly _tag: "Found" }>

interface Adopts {
  readonly adopt?: Opened
}

type Move =
  | (ToReady & Adopts)
  | (Found & Adopts)
  | (ChoosingTarget & { readonly toward: Choosing })
  | Exclude<CredentialState, Ready | ChoosingTarget | Found>

type ToReady = Ready & { readonly env: CredentialEnv }

type Checked =
  | { readonly _tag: "Found"; readonly ready: ToReady }
  | { readonly _tag: "Another"; readonly error: CredentialError }
  | { readonly _tag: "Refused"; readonly error?: CredentialError }
  | { readonly _tag: "Unchecked"; readonly error: CredentialError }

interface Opened {
  readonly provider: CredentialProvider
  readonly info: ProviderInfo
  readonly methods: ReadonlyArray<MethodView>
  readonly scope: Scope.Closeable
  /** The secrets this provider was given, which its words may repeat for as long as it is open. */
  readonly given: Set<string>
  /** It may hold the login of another account or person than the one asked for. */
  astray: boolean
}

type Choosing =
  | { readonly _tag: "SignIn"; readonly method: string; readonly fields: Fields }
  | {
      readonly _tag: "Accept"
      readonly source: string
      readonly cut: boolean
      readonly from?: ToReady
    }

interface RowRead {
  readonly row: ReachRow
  readonly realId?: string
}

interface Credential {
  readonly slot: CredentialSlot
  request: HeldRequest | undefined
  state: CredentialState | undefined
  opened: Option.Option<Opened>
  call: Fiber.Fiber<void> | undefined
  turn: number
  choosing: Option.Option<Choosing>
  returnTo: ToReady | undefined
  again: { readonly level: string; readonly id: string; readonly times: number } | undefined
  switched: boolean
  settled: Latch.Latch
  moved: Latch.Latch
  readonly waiting: BlockId | undefined
  readonly answers: Map<string, Answer>
  reachIds: ReadonlyMap<string, string>
  epoch: number
  readonly asking: Set<string>
  askAll: boolean
  readonly checks: Semaphore.Semaphore
  readonly reads: Semaphore.Semaphore
  choices: ReadonlyArray<LevelChoice>
  switchChoices: ReadonlyArray<LevelChoice>
  spare: Array<Opened>
  looking: boolean
  checkingSaved: SavedCredential | undefined
  loginRefused?: boolean
  sourceSecrets: ReadonlySet<string>
  acting: boolean
  actedAt: number | undefined
  lists: LoginLists
  readonly reading: Login["reading"]
  readonly finding: number
  /** Closed by an ask that waits, and opened by whatever may change what it was told. */
  readonly found: Latch.Latch
}

const offeredOf = (info: ProviderInfo, request: CredentialRequest): ReadonlyArray<Method> =>
  Option.match(request.methods, {
    onNone: () => info.methods,
    onSome: (names) =>
      Arr.dedupe(names).flatMap((name) => info.methods.filter((method) => method.name === name)),
  })

const treeOf = (markdown: string): TreeNode => blockMarkdownTree(markdown) ?? textTree(markdown)

const lookView = (look: MethodLook, method: Method): MethodLookView => ({
  ...(look.icon === undefined ? {} : { icon: look.icon }),
  ...(look.description === undefined ? {} : { description: treeOf(look.description) }),
  ...(look.submit === undefined ? {} : { submit: look.submit }),
  help: (look.help ?? []).map(({ question, answer }) => ({ question, answer: treeOf(answer) })),
  fields: Object.fromEntries(
    method.fields.flatMap((field) => {
      const given = Object.hasOwn(look.fields ?? {}, field.name)
        ? look.fields?.[field.name]
        : undefined
      return given === undefined
        ? []
        : [
            [
              field.name,
              {
                ...(given.placeholder === undefined ? {} : { placeholder: given.placeholder }),
                ...(given.help === undefined ? {} : { help: treeOf(given.help) }),
                ...(given.picker === undefined || field.secret || field.choices !== undefined
                  ? {}
                  : { picker: given.picker }),
                ...(given.browse === undefined ||
                field.secret ||
                field.choices !== undefined ||
                given.picker !== undefined
                  ? {}
                  : { browse: given.browse }),
              },
            ] as const,
          ]
    }),
  ),
})

const levelLookView = (look: LevelLook, level: Level): LevelChoice["look"] => ({
  label: look.label,
  ...(look.typed === undefined || level.typed === undefined
    ? {}
    : {
        typed: {
          label: look.typed.label,
          ...(look.typed.placeholder === undefined ? {} : { placeholder: look.typed.placeholder }),
          ...(look.typed.help === undefined ? {} : { help: treeOf(look.typed.help) }),
        },
      }),
})

type FormPicks = Pick<Extract<CredentialAction, { readonly _tag: "SignIn" }>, "targets" | "typed">

const cutTargets = (
  targets: ReadonlyArray<Target>,
): Pick<LevelChoice, "options" | "optionsMore"> => {
  if (targets.length <= MAX_FORM_TARGETS) return { options: targets }
  const first = targets.slice(0, MAX_FORM_TARGETS)
  const marked = targets.find((target) => target.default === true)
  return {
    options:
      marked === undefined || first.includes(marked)
        ? first
        : [...first.slice(0, MAX_FORM_TARGETS - 1), marked],
    optionsMore: targets.length - MAX_FORM_TARGETS,
  }
}

const listingWith = (choice: LevelChoice, identity: Identity): LevelChoice => {
  const current = identity.targets[choice.level.name]
  if (current === undefined || current === null) return choice
  if (choice.options.some((target) => target.id === current.id)) return choice
  const full = choice.options.length >= MAX_FORM_TARGETS
  return {
    ...choice,
    options: [current, ...(full ? choice.options.slice(0, -1) : choice.options)],
    ...(full ? { optionsMore: (choice.optionsMore ?? 0) + 1 } : {}),
  }
}

const startingOn = (choice: LevelChoice, identity: Identity): LevelChoice => {
  const current = identity.targets[choice.level.name]
  if (current === undefined || current === null) return choice
  return {
    ...choice,
    options: choice.options.map((target): Target => ({
      id: target.id,
      name: target.name,
      ...(target.foundIn === undefined ? {} : { foundIn: target.foundIn }),
      ...(target.id === current.id ? { default: true as const } : {}),
    })),
  }
}

const levelIn = (request: CredentialRequest, name: string): LevelRequest | undefined =>
  request.levels !== undefined && Object.hasOwn(request.levels, name)
    ? request.levels[name]
    : undefined

const formLevels = (levels: ReadonlyArray<Level>, request: CredentialRequest, fixed: Chosen = {}) =>
  levels.flatMap((level, index) => {
    const look = levelIn(request, level.name)?.look
    return look !== undefined &&
      level.chosen === "beforeSignIn" &&
      !Object.hasOwn(request.pins, level.name) &&
      levels
        .slice(0, index)
        .every(
          (earlier) =>
            Object.hasOwn(request.pins, earlier.name) ||
            (earlier.chosen === "beforeSignIn" && fixed[earlier.name] != null),
        )
      ? [{ level, look }]
      : []
  })

const loginAt = (levels: ReadonlyArray<Level>, request: CredentialRequest, identity: Identity) =>
  Object.fromEntries(
    levels.flatMap((level) => {
      const target = identity.targets[level.name]
      return level.chosen === "beforeSignIn" &&
        !Object.hasOwn(request.pins, level.name) &&
        target !== undefined &&
        target !== null
        ? [[level.name, target] as const]
        : []
    }),
  )

const switchOf = (
  levels: ReadonlyArray<Level>,
  request: CredentialRequest,
  identity: Identity,
): { readonly asked: ReturnType<typeof formLevels>; readonly fixed: Chosen } => {
  const none = { asked: [], fixed: {} }
  const login = loginAt(levels, request, identity)
  const first = formLevels(levels, request, login)[0]
  if (first === undefined) return none
  const at = levels.indexOf(first.level)
  const fixed: Chosen = Object.fromEntries(
    levels.slice(0, at).flatMap((level) => {
      const target = login[level.name]
      return level.chosen === "beforeSignIn" && target !== undefined
        ? [[level.name, target] as const]
        : []
    }),
  )
  const covered = levels.every((level, index) =>
    level.chosen === "afterSignIn"
      ? Object.hasOwn(request.pins, level.name)
      : Object.hasOwn(request.pins, level.name) ||
        (index < at ? fixed[level.name] !== undefined : index === at),
  )
  return covered ? { asked: [first], fixed } : none
}

const givesOwnField = (
  info: ProviderInfo,
  method: Method,
  given: { readonly [field: string]: string } | undefined,
): boolean =>
  Object.entries(given ?? {}).some(
    ([name, value]) =>
      value !== "" &&
      method.fields.some((field) => field.name === name) &&
      info.methods.some((other) => !other.fields.some((field) => field.name === name)),
  )

const methodViews = (
  info: ProviderInfo,
  held: HeldRequest,
  places: Places,
): ReadonlyArray<MethodView> => {
  const request = maskRequest(held)
  const revealed = revealRequest(held)
  return offeredOf(info, revealed).map((method) => {
    const { unavailable, ...usable } = method
    const shown = new Set(method.fields.filter((field) => !field.secret).map((field) => field.name))
    const given = Object.hasOwn(request.methodDefaults, method.name)
      ? request.methodDefaults[method.name]
      : undefined
    const look =
      request.methodLooks !== undefined && Object.hasOwn(request.methodLooks, method.name)
        ? request.methodLooks[method.name]
        : undefined
    const stands =
      unavailable !== undefined &&
      !(unavailable.kind === "notConfigured" && givesOwnField(info, method, given))
    const reals = Object.hasOwn(revealed.methodDefaults, method.name)
      ? revealed.methodDefaults[method.name]
      : undefined
    return {
      ...usable,
      ...(stands ? { unavailable } : {}),
      defaults: Object.fromEntries(
        Object.entries(given ?? {})
          .filter(([name]) => shown.has(name))
          .map(([name, masked]) => {
            const listed = method.fields.some(
              (field) => field.name === name && field.choices !== undefined,
            )
            const real = reals?.[name]
            if (real === undefined || real === masked) return [name, masked]
            // `shownState` hides a choice field's real default, as the text its choice is shown as.
            if (listed) return [name, real]
            // A typed field's default is sent back as shown, so its text stands for one value too.
            return [name, plainOrNumbered(masked, real, fieldList(method.name, name), places)]
          }),
      ),
      ...(look === undefined ? {} : { look: lookView(look, method) }),
    }
  })
}

const withTargetFilled = (
  methods: ReadonlyArray<MethodView>,
  held: HeldRequest,
  error: CredentialError | undefined,
): ReadonlyArray<MethodView> => {
  const request = maskRequest(held)
  const interaction = error?.kind === "interactionRequired" ? error.interaction : undefined
  const field =
    interaction === undefined || Object.hasOwn(request.pins, interaction.level)
      ? undefined
      : levelIn(request, interaction.level)?.field
  if (interaction === undefined || field === undefined) return methods
  return methods.map((method) =>
    method.fields.some((each) => each.name === field && !each.secret)
      ? { ...method, defaults: { ...method.defaults, [field]: interaction.id } }
      : method,
  )
}

const MAX_NAMED_FIELDS = 5

const fieldsTooLong = (
  method: MethodView | undefined,
  fields: Fields,
): CredentialError | undefined => {
  const over = Object.entries(fields).filter(
    ([, value]) => characterCount(Redacted.value(value)) > MAX_SIGN_IN_FIELD,
  )
  if (over.length === 0) return undefined
  const named = over.slice(0, MAX_NAMED_FIELDS).map(([name, value]) => {
    const label = said(method?.fields.find((field) => field.name === name)?.label ?? name)
    return `${label} (${characterCount(Redacted.value(value)).toLocaleString("en-US")})`
  })
  const more = over.length - named.length
  const listed = [...named, ...(more > 0 ? [`${more.toLocaleString("en-US")} more`] : [])]
  const last = listed.pop()
  const subject = listed.length === 0 ? last : `${listed.join(", ")} and ${last}`
  const single = over.length === 1
  return new CredentialError({
    kind: "invalidParams",
    message: `${subject} ${single ? "is" : "are"} longer than ${MAX_SIGN_IN_FIELD.toLocaleString("en-US")} characters, the most a sign-in takes. Shorten ${single ? "it" : "them"} and sign in again.`,
  })
}

const defaultsOf = (request: CredentialRequest, method: MethodView) =>
  Object.hasOwn(request.methodDefaults, method.name)
    ? request.methodDefaults[method.name]
    : undefined

type Filled = Readonly<Record<string, string>>

/** The id `text` is shown for. A caller takes a `text` that is itself one of `ids` first. */
const shownAs = (
  hide: (text: string) => string,
  places: Places,
  list: string,
  ids: ReadonlyArray<string>,
  text: string,
): string | undefined => ids[shownIds(hide, places, list, ids).indexOf(text)]

const withIds = (
  action: CredentialAction,
  idOf: (level: string, id: string) => string,
): CredentialAction => {
  const targets = (given: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(given).map(([level, id]) => [level, idOf(level, id)]))
  switch (action._tag) {
    case "ChooseTarget":
      return action.id === null ? action : { ...action, id: idOf(action.level, action.id) }
    case "SignInTo":
      return "role" in action ? action : { ...action, id: idOf(action.level, action.id) }
    case "SignIn":
      return action.targets === undefined ? action : { ...action, targets: targets(action.targets) }
    case "CheckAgain":
      return action.targets === undefined ? action : { ...action, targets: targets(action.targets) }
    case "Confirm":
    case "Decline":
    case "Cancel":
    case "ChangeTarget":
    case "Switch":
    case "SignOut":
      return action
  }
}

const GONE = {
  choice: "stands for none of its choices now. Choose one again.",
  default: "is not its default now. Send the one shown, or type a value.",
  value: "stands for no value now. Type a value.",
}

type SignInFields =
  | { readonly fields: Fields }
  | {
      readonly gone: {
        readonly label: string
        readonly sent: string
        readonly why: keyof typeof GONE
      }
    }

/** A field sent back as the text a default or choice is shown as stands for that value. */
const signInFields = (
  method: MethodView,
  held: HeldRequest,
  given: Fields,
  filled: Filled,
  hide: (text: string) => string,
  places: Places,
): SignInFields => {
  const defaults = defaultsOf(revealRequest(held), method)
  const shown = defaultsOf(maskRequest(held), method)
  const typed: Array<[string, Fields[string]]> = []
  for (const [name, value] of Object.entries(given)) {
    const sent = Redacted.value(value)
    const field = method.fields.find((each) => each.name === name)
    const choices =
      field === undefined || field.secret ? undefined : field.choices?.map((each) => each.value)
    const listed = choices ?? []
    const list = fieldList(method.name, name)
    const fill = Object.hasOwn(filled, name) ? filled[name] : undefined
    if (
      fill !== undefined &&
      !listed.includes(sent) &&
      shownBeside(hide, places, list, listed, fill) === sent
    ) {
      typed.push([name, Redacted.make(fill)])
      continue
    }
    if (
      choices === undefined &&
      defaults?.[name] !== undefined &&
      defaults[name] !== shown?.[name] &&
      sent === method.defaults[name]
    )
      continue
    const real = listed.includes(sent) ? sent : shownAs(hide, places, list, listed, sent)
    if (real !== undefined) typed.push([name, Redacted.make(real)])
    else if (
      sent.includes(MASK) &&
      (field?.secret === true
        ? defaults?.[name] !== shown?.[name] && sent === shown?.[name]
        : choices !== undefined || fill !== undefined || sent !== defaults?.[name])
    ) {
      const why =
        choices !== undefined ? "choice" : (fill ?? method.defaults[name]) ? "default" : "value"
      return { gone: { label: field?.label ?? name, sent, why } }
    } else typed.push([name, value])
  }
  return {
    fields: {
      ...Object.fromEntries(
        Object.entries(defaults ?? {})
          .filter(([name]) => method.fields.some((field) => field.name === name))
          .map(([name, value]) => [name, Redacted.make(value)]),
      ),
      ...Object.fromEntries(typed),
    },
  }
}

const available = (methods: ReadonlyArray<MethodView>): ReadonlyArray<MethodView> =>
  methods.filter(canSignInWith)

const signingIn = (method: string): SigningIn => ({ _tag: "SigningIn", method, waiting: false })

function isUnavailable(kind: CredentialErrorKind): boolean {
  switch (kind) {
    case "notConfigured":
    case "unsupportedProtocolVersion":
    case "toolMissing":
    case "providerFailed":
      return true
    case "invalidParams":
    case "notSignedIn":
    case "expired":
    case "interactionRequired":
    case "pinMismatch":
    case "requirementNotMet":
    case "accessDenied":
    case "cancelled":
    case "timedOut":
    case "network":
    case "tlsError":
    case "internal":
    case "unknown":
      return false
  }
}

function leavesLoginUnchecked(kind: CredentialErrorKind): boolean {
  switch (kind) {
    case "network":
    case "timedOut":
    case "tlsError":
    case "toolMissing":
    case "notConfigured":
    case "providerFailed":
    case "unsupportedProtocolVersion":
      return true
    case "invalidParams":
    case "notSignedIn":
    case "expired":
    case "interactionRequired":
    case "pinMismatch":
    case "requirementNotMet":
    case "accessDenied":
    case "cancelled":
    case "internal":
    case "unknown":
      return false
  }
}

const settledIdentity = (levels: ReadonlyArray<Level>, identity: Identity): Identity => {
  const optional = new Set(levels.flatMap((level) => (level.optional === true ? [level.name] : [])))
  const settled = Object.entries(identity.targets).flatMap(([level, target]) =>
    target === null && !optional.has(level) ? [level] : [],
  )
  if (settled.length === 0) return identity
  return {
    ...identity,
    targets: Object.fromEntries(
      Object.entries(identity.targets).filter(([level]) => !settled.includes(level)),
    ),
    noTarget: Arr.dedupe([...(identity.noTarget ?? []), ...settled]),
  }
}

const targetAt = (identity: Identity, level: string): Target | null | undefined =>
  identity.noTarget?.includes(level) === true ? null : identity.targets[level]

const unmetPins = (pins: CredentialRequest["pins"], identity: Identity) =>
  Object.entries(pins).filter(([level]) => (targetAt(identity, level) ?? null) === null)

const pinMismatch = (
  unmet: ReadonlyArray<readonly [string, string]>,
  identity: Identity,
  hide: (text: string) => string,
) =>
  new CredentialError({
    kind: "pinMismatch",
    message: unmet
      .map(([level, pin]) =>
        identity.noTarget?.includes(level) === true
          ? `The block pins ${level} ${pin}; these credentials have no ${level} level (${hide(identity.principal)}).`
          : `The block pins ${level} ${pin}; ${hide(identity.principal)} is at no ${level}.`,
      )
      .join(" "),
  })

const WORKS_ALONE: ReadonlyArray<CredentialStateTag> = ["Detecting", "Confirming"]

// A sign-in that waits for a block to be run waits for a person.
const atWork = ({ finding, state, waiting }: Credential): boolean =>
  finding > 0 || (waiting === undefined && state !== undefined && WORKS_ALONE.includes(state._tag))

// The only write of what `atWork` reads besides the state, so that no change goes unsaid.
const change = (
  credential: Credential,
  to: Partial<Pick<Credential, "finding" | "waiting">>,
): void => {
  Object.assign(credential, to)
  credential.found.openUnsafe()
}

const sameState = (now: CredentialState | undefined, state: CredentialState): boolean =>
  now === state ||
  (now?._tag === "Ready" &&
    state._tag === "Ready" &&
    now.identity === state.identity &&
    now.source === state.source)

const loginOf = ({ principal, kind, method, targets }: Identity): string =>
  JSON.stringify([
    principal,
    kind,
    method,
    Arr.sortWith(
      Object.entries(targets).flatMap(([level, target]) =>
        target === null ? [] : [[level, target.id] as const],
      ),
      ([level]) => level,
      Order.String,
    ),
  ])

const KEEPS_ANSWERS: ReadonlyArray<CredentialStateTag> = ["Ready", "ChoosingTarget", "SigningInTo"]

const HOLDS_UNCHECKED: ReadonlyArray<CredentialStateTag> = ["Detecting", "Unavailable"]

const KEEPS_SOURCE_SECRETS: { readonly [S in CredentialStateTag]: boolean } = {
  Detecting: false,
  Found: true,
  Confirming: true,
  SignedOut: false,
  SigningIn: true,
  ChoosingTarget: true,
  RequirementNotMet: true,
  Ready: true,
  Switching: true,
  SigningInTo: true,
  Expired: true,
  Unavailable: false,
}

type Fixable = ReachRow & { readonly id: string; readonly status: ReachStatus }

type FixableWithRealId = Fixable & { readonly realId: string }

const isFixable = (row: ReachRow): row is Fixable => row.id !== undefined && signInFixes(row.status)

const askKey = (role: string, id: string): string => `${roleKey(role)} ${id}`

const present = (text: string | undefined): string | undefined => {
  const trimmed = text?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

const rolesCheckable = (info: ProviderInfo, slot: CredentialSlot, roles: number) => {
  const { reach } = slot.block
  if (reach === undefined || roles === 0) return Effect.void
  return info.levels.some((level) => level.name === reach.level && level.reach === true)
    ? Effect.void
    : Effect.fail(
        new CredentialError({
          kind: "providerFailed",
          message: `The ${slot.block.provider} credential provider does not check targets at its ${reach.level} level, which ${slot.block.name} needs for the roles in ${reach.prop}. The app and the provider do not match: update the app.`,
        }),
      )
}

type Chosen = Readonly<Record<string, Target | null>>

const idOf = (target: Target | null | undefined): string | null | undefined =>
  target === null ? null : target?.id

const idsOf = (chosen: Chosen): Record<string, string | null> =>
  Object.fromEntries(
    Object.entries(chosen).map(([level, target]) => [level, target === null ? null : target.id]),
  )

const isElsewhere = (identity: Identity, chosen: Chosen): boolean =>
  Object.entries(chosen).some(
    ([name, target]) => (idOf(targetAt(identity, name)) ?? null) !== (idOf(target) ?? null),
  )

const namesNobody = ({ principal, unnamed }: Identity) => unnamed === true || principal === ""

// A renewal can change a part of the principal, and the values name it as it is now.
const isAnothers = (
  before: Identity,
  values: { readonly [name: string]: SourceValue },
  found: Identity,
): boolean => {
  // A session saved before `unnamed` was there has words in place of a name.
  if (found.unnamed === true && before.unnamed === undefined && /\s/.test(before.principal))
    return false
  return namesNobody(before) || namesNobody(found)
    ? namesNobody(before) !== namesNobody(found)
    : found.principal !== before.principal &&
        !Object.values(values).some(({ value }) => Redacted.value(value) === found.principal)
}

const pickedIn = (
  action: Extract<CredentialAction, { readonly _tag: "CheckAgain" }>,
): Readonly<Record<string, string>> | undefined =>
  action.targets === undefined || Object.keys(action.targets).length === 0
    ? undefined
    : action.targets

const pinsOf = (chosen: Chosen): Record<string, string> =>
  Object.fromEntries(
    Object.entries(chosen).flatMap(([level, target]) =>
      target === null ? [] : [[level, target.id] as const],
    ),
  )

function parentOf(
  levels: ReadonlyArray<Level>,
  level: Level,
  chosen: Chosen,
  pins: CredentialRequest["pins"],
): Option.Option<string> {
  const before = levels[levels.indexOf(level) - 1]
  if (before === undefined) return Option.none()
  const target = chosen[before.name]
  if (target === null) return Option.none()
  return Option.fromUndefinedOr(target?.id ?? pins[before.name])
}

const nextLevel = (
  levels: ReadonlyArray<Level>,
  when: Level["chosen"],
  chosen: Chosen,
  pins: CredentialRequest["pins"],
): Level | undefined =>
  levels.find(
    (level) =>
      level.chosen === when &&
      !Object.hasOwn(chosen, level.name) &&
      !Object.hasOwn(pins, level.name),
  )

function currentOf(
  identity: Identity,
  levels: ReadonlyArray<Level>,
  chosen: Chosen,
  level: Level,
): string | null | undefined {
  const changed = levels
    .slice(0, levels.indexOf(level))
    .some(
      (earlier) =>
        Object.hasOwn(chosen, earlier.name) &&
        idOf(chosen[earlier.name]) !== idOf(identity.targets[earlier.name]),
    )
  if (changed) return undefined
  return idOf(identity.targets[level.name]) ?? (level.optional === true ? null : undefined)
}

const targetsBefore = (levels: ReadonlyArray<Level>, level: Level, identity: Identity): Chosen =>
  Object.fromEntries(
    levels.slice(0, levels.indexOf(level)).flatMap((earlier) => {
      const target = identity.targets[earlier.name]
      return target === undefined ? [] : [[earlier.name, target] as const]
    }),
  )

function typedTextIssue(level: Level, text: string): string | undefined {
  if (characterCount(text) > MAX_TYPED_TARGET)
    return `What is typed for ${level.label} is at most ${MAX_TYPED_TARGET} characters.`
  if (LONE_SURROGATE.test(text))
    return `What is typed for ${level.label} holds a broken character: type it again.`
  return undefined
}

const TAKEN_IN: {
  readonly [A in CredentialAction["_tag"]]: ReadonlyArray<CredentialStateTag>
} = {
  Confirm: ["Found"],
  Decline: ["Found"],
  SignIn: ["SignedOut", "RequirementNotMet", "Expired", "Switching"],
  Cancel: ["Confirming", "SigningIn", "SigningInTo", "ChoosingTarget", "Switching"],
  ChooseTarget: ["ChoosingTarget", "Ready"],
  ChangeTarget: ["Ready"],
  Switch: ["Ready"],
  CheckAgain: ["SignedOut", "RequirementNotMet", "Expired", "Unavailable", "Ready"],
  SignInTo: ["Ready", "ChoosingTarget"],
  SignOut: ["RequirementNotMet", "Ready", "Expired"],
}

const ACTIONS = Rec.keys(TAKEN_IN)

function takes(
  state: CredentialState,
  action: CredentialAction["_tag"],
  request: Pick<HeldRequest, "detect">,
) {
  if (!TAKEN_IN[action].includes(state._tag)) return false
  return (
    action !== "CheckAgain" ||
    state._tag === "Unavailable" ||
    state._tag === "Ready" ||
    request.detect.length > 0
  )
}

const namesDeclared = (info: ProviderInfo, slot: CredentialSlot) => {
  const undeclared = info.names.filter(
    (name) => !slot.block.envNames.includes(name) && !Object.hasOwn(slot.outputs, name),
  )
  return undeclared.length === 0
    ? Effect.void
    : Effect.fail(
        new CredentialError({
          kind: "providerFailed",
          message: `The ${slot.block.provider} credential provider may set ${undeclared.join(", ")}, which ${slot.block.name} declares neither in envNames nor as an output. The app and the provider do not match: update the app.`,
        }),
      )
}

const looksFit = (request: CredentialRequest, slot: CredentialSlot) => {
  const over = Object.entries(request.methodLooks ?? {}).flatMap(([method, look]) =>
    Object.entries(look.fields ?? {}).flatMap(([field, { picker }]) =>
      picker !== undefined && picker.choices.length > MAX_CHOICES
        ? [`${picker.choices.length} for the ${field} field of its ${method} method`]
        : [],
    ),
  )
  return over.length === 0
    ? Effect.void
    : Effect.fail(
        new CredentialError({
          kind: "providerFailed",
          message: `The ${slot.block.name} block ${slot.id} lists too many choices in its look: ${over.join(", ")}. A picker lists at most ${MAX_CHOICES}.`,
        }),
      )
}

const methodsDescribed = (info: ProviderInfo, request: HeldRequest, slot: CredentialSlot) => {
  const unknown = Option.match(request.methods, {
    onNone: () => [],
    onSome: (names) =>
      Arr.dedupeWith(names, (a, b) => revealOutput(a) === revealOutput(b))
        .filter((name) => !info.methods.some((method) => method.name === revealOutput(name)))
        .map(maskOutput),
  })
  return unknown.length === 0
    ? Effect.void
    : Effect.fail(
        new CredentialError({
          kind: "providerFailed",
          message: `The ${slot.block.provider} credential provider has no sign-in method ${unknown.join(", ")}, which ${slot.block.name} offers: its methods are ${info.methods.map((method) => method.name).join(", ")}. The app and the provider do not match: update the app.`,
        }),
      )
}

const stillTakes = (opened: Opened, request: CredentialRequest, source: string): boolean =>
  opened.methods.some((method) => method.name === source) ||
  request.detect.some((detect) => {
    switch (detect.kind) {
      case "env":
        return source === "env"
      case "named":
        return source === detect.name
      case "outputs":
        return source === detect.from
    }
  })

type Scrub = (text: string) => string

const shownWords = (text: string, scrub: Scrub): string => providerWords(scrub(text))

const refusedWords = (text: string, scrub: Scrub): string =>
  markedInvisible(shownWords(text, scrub))

export const MAX_UNMET_NAMES = 20

type Unmet = NonNullable<CredentialError["unmet"]>

type Lacks = Pick<CredentialError, "unmetMore"> & { readonly unmet: Unmet }

const shownUnmet = (all: Unmet, scrub: Scrub): Lacks => {
  const name = (text: string) => unmetName(scrub(text))
  let room = MAX_UNMET_NAMES
  let more = 0
  const unmet = all.flatMap((requirement): Array<Unmet[number]> => {
    const names = requirement.kind === "scopes" ? requirement.scopes : requirement.roles
    const taken = Math.min(room, names.length)
    room -= taken
    more += names.length - taken
    if (taken === 0) return []
    return requirement.kind === "scopes"
      ? [{ kind: "scopes" as const, scopes: requirement.scopes.slice(0, taken).map(name) }]
      : [
          {
            kind: "roles" as const,
            roles: requirement.roles
              .slice(0, taken)
              .map(({ role, scope }) =>
                scope === undefined
                  ? { role: name(role) }
                  : { role: name(role), scope: name(scope) },
              ),
          },
        ]
  })
  return more === 0 ? { unmet } : { unmet, unmetMore: more }
}

const shownError = (error: CredentialError, scrub: Scrub): CredentialError =>
  withWords(error, {
    message: shownWords(error.message, scrub),
    ...(error.unmet === undefined ? {} : shownUnmet(error.unmet, scrub)),
    ...(error.interaction === undefined
      ? {}
      : {
          interaction: {
            ...error.interaction,
            id: scrub(error.interaction.id),
            ...(error.interaction.name === undefined
              ? {}
              : { name: shownTargetName(scrub(error.interaction.name)) }),
          },
        }),
  })

function providerWordsIn(next: Move, scrub: Scrub): Move {
  const words = (text: string) => shownWords(text, scrub)
  const errorShown = (error: CredentialError) => shownError(error, scrub)
  switch (next._tag) {
    case "SignedOut":
      return {
        ...next,
        methods: next.methods.map((method) =>
          method.unavailable === undefined
            ? method
            : { ...method, unavailable: errorShown(method.unavailable) },
        ),
        ...(next.lastError === undefined ? {} : { lastError: errorShown(next.lastError) }),
      }
    case "Switching":
      return {
        ...next,
        methods: next.methods.map((method) =>
          method.unavailable === undefined
            ? method
            : { ...method, unavailable: errorShown(method.unavailable) },
        ),
        ...(next.lastError === undefined ? {} : { lastError: errorShown(next.lastError) }),
      }
    case "Unavailable":
      return { ...next, error: errorShown(next.error) }
    case "RequirementNotMet":
      return {
        ...next,
        ...shownUnmet(next.unmet, scrub),
        ...(next.message === undefined ? {} : { message: words(next.message) }),
      }
    case "ChoosingTarget":
      return next.lastError === undefined && next.needsSignIn?.message === undefined
        ? next
        : {
            ...next,
            ...(next.lastError === undefined ? {} : { lastError: errorShown(next.lastError) }),
            ...(next.needsSignIn?.message === undefined
              ? {}
              : { needsSignIn: { ...next.needsSignIn, message: words(next.needsSignIn.message) } }),
          }
    case "Detecting":
    case "Found":
    case "Confirming":
    case "SigningIn":
    case "SigningInTo":
    case "Ready":
    case "Expired":
      return next
  }
}

function errorOf(cause: Cause.Cause<CredentialError>): CredentialError {
  const error = Cause.findErrorOption(cause)
  if (Option.isSome(error)) return error.value
  const defect = Cause.squash(cause)
  return new CredentialError({
    kind: "providerFailed",
    message: `The credential provider stopped with an unexpected error: ${defect instanceof Error ? defect.message : String(defect)}`,
  })
}

const bounded = <A, R>(
  call: Effect.Effect<A, CredentialError, R>,
  within: Duration.Input = PROVIDER_CALL_TIMEOUT_MILLIS,
) =>
  call.pipe(
    Effect.timeoutOrElse({
      duration: within,
      orElse: () =>
        Effect.fail(
          new CredentialError({
            kind: "timedOut",
            message: "The credential provider did not answer.",
          }),
        ),
    }),
  )

const TURN_TIMEOUT_MILLIS = 60_000

const inTurn = <A, R>(turns: Semaphore.Semaphore, call: Effect.Effect<A, CredentialError, R>) =>
  Effect.scoped(Effect.andThen(bounded(turns.takeScoped(1), TURN_TIMEOUT_MILLIS), call))

const noLongerReady = (credential: Credential) =>
  new CredentialError({
    kind: "notSignedIn",
    message: `${credential.slot.id} is no longer signed in.`,
  })

/** Signs out of the provider where its folder may hold somebody else's login. */
const leaves = (opened: Opened) =>
  opened.astray
    ? Effect.exit(bounded(opened.provider.signOut)).pipe(
        Effect.map((left) => {
          opened.astray = Exit.isFailure(left)
        }),
      )
    : Effect.void

const leavesSignedOut = (credential: Credential, turn: number, next: Move) =>
  next._tag === "SignedOut" && credential.turn === turn && Option.isSome(credential.opened)
    ? leaves(credential.opened.value)
    : Effect.void

/** Gives the mark as the look left it, which signing out takes down. */
const leavesLost = (
  credential: Credential,
  opened: Opened,
  turn: number,
  checked: Checked | undefined,
  lost: CredentialError,
) =>
  Effect.suspend(() => {
    const { astray } = opened
    const signsOut =
      checked?._tag === "Another" || (checked?._tag !== "Found" && lost.kind !== "expired")
    return Effect.as(signsOut && credential.turn === turn ? leaves(opened) : Effect.void, astray)
  })

/** A sign-out ends a read it finds in `reading`, and whoever asked for it isn't interrupted. */
const untilSignOut = <A>(credential: Credential, read: Effect.Effect<A, CredentialError>) =>
  Effect.acquireUseRelease(
    Effect.tap(Effect.forkChild(read, { startImmediately: true }), (fiber) =>
      Effect.sync(() => credential.reading.add(fiber)),
    ),
    Fiber.await,
    (fiber) =>
      Effect.ensuring(
        Fiber.interrupt(fiber),
        Effect.sync(() => credential.reading.delete(fiber)),
      ),
  ).pipe(
    Effect.flatMap((exit) =>
      Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        ? Effect.fail(noLongerReady(credential))
        : exit,
    ),
  )

const checkLogin = (
  credential: Credential,
  opened: Opened,
  env: Effect.Effect<CredentialEnv, CredentialError>,
  again: () => Effect.Effect<Checked>,
) =>
  Effect.gen(function* () {
    // Cancel waits for it: a look can move the provider, and stopping a read ends its login.
    credential.switched = true
    credential.switched = yield* inTurn(
      credential.reads,
      env.pipe(
        Effect.as(false),
        Effect.catchIf(
          ({ kind }) => kind === "notSignedIn" || kind === "expired",
          () => Effect.map(again(), (found) => found._tag === "Refused" || opened.astray),
        ),
      ),
    ).pipe(Effect.orElseSucceed(() => false))
  })

const checkedAgain = <R>(
  read: Effect.Effect<unknown, CredentialError, R>,
): Effect.Effect<ActResult, never, R> =>
  Effect.match(read, {
    onFailure: ({ kind, message }) =>
      kind === "timedOut"
        ? { _tag: "NotOffered", field: "id", value: null, offered: [], message }
        : { _tag: "Accepted" },
    onSuccess: () => ({ _tag: "Accepted" }),
  })

const expiryOf = (identity: Identity, env: CredentialEnv): Option.Option<DateTime.Utc> =>
  Option.orElse(env.expiresAt, () => Option.fromUndefinedOr(identity.expiresAt))

const isExpiring = (expiry: Option.Option<DateTime.Utc>, now: number): boolean =>
  Option.isSome(expiry) && DateTime.toEpochMillis(expiry.value) - now <= EXPIRY_WARNING_MILLIS

const withExpiry = (identity: Identity, expiry: Option.Option<DateTime.Utc>): Identity =>
  Option.match(expiry, {
    onNone: () => identity,
    onSome: (expiresAt) => ({ ...identity, expiresAt }),
  })

const sameExpiry = (a: Identity, b: Identity): boolean =>
  a.expiresAt === undefined || b.expiresAt === undefined
    ? a.expiresAt === b.expiresAt
    : DateTime.toEpochMillis(a.expiresAt) === DateTime.toEpochMillis(b.expiresAt)

interface LoginMadeWith {
  readonly secrets: ReadonlySet<string>
  readonly request: HeldRequest | undefined
}

const savedPins = (request: HeldRequest | undefined): Pick<SavedCredential, "pins"> =>
  request === undefined || Object.values(request.pins).some(isSensitiveOutput)
    ? {}
    : { pins: revealRequest(request).pins }

const savedLoginOf = (
  slot: CredentialSlot,
  state: Ready,
  env: CredentialEnv,
  { secrets, request }: LoginMadeWith,
): SavedCredential => ({
  provider: slot.block.provider,
  source: state.source,
  identity: state.identity,
  values: Object.fromEntries(
    env.values.map(({ name, value, sensitive, to, file }) => [
      name,
      { value: Redacted.value(value), secret: sensitive, to, file },
    ]),
  ),
  ...(secrets.size === 0 ? {} : { sourceSecrets: Array.from(secrets) }),
  ...savedPins(request),
})

const withSecrets = (saved: SavedCredential, secrets: ReadonlyArray<string>): SavedCredential => ({
  ...saved,
  sourceSecrets: Array.from(new Set([...(saved.sourceSecrets ?? []), ...secrets])),
})

const readyBefore = (credential: Credential): ToReady | undefined => {
  const { state, choosing } = credential
  return state?._tag === "ChoosingTarget" &&
    Option.isSome(choosing) &&
    choosing.value._tag === "Accept"
    ? choosing.value.from
    : undefined
}

const savedReady = (saved: SavedCredential): ToReady => ({
  _tag: "Ready",
  identity: saved.identity,
  source: saved.source,
  env: {
    values: Object.entries(saved.values).map(([name, held]) => ({
      name,
      value: Redacted.make(held.value),
      sensitive: held.secret,
      to: held.to,
      file: held.file,
    })),
    expiresAt: Option.fromUndefinedOr(saved.identity.expiresAt),
  },
})

const uncheckedLogin = (
  saved: SavedCredential,
  request: HeldRequest,
  now: number,
): Option.Option<ToReady | CredentialError> => {
  const kept = savedReady(saved)
  if (isExpiring(kept.env.expiresAt, now)) return Option.none()
  if (Equal.equals(saved.pins ?? {}, revealRequest(request).pins)) return Option.some(kept)
  return Option.some(
    new CredentialError({
      kind: "pinMismatch",
      message:
        "The saved sign-in could not be checked, and it was not saved under what the block pins now. Sign in again.",
    }),
  )
}

const sensitiveOutputValues = (outputs: ReadonlyMap<string, Held<string>>): ReadonlyArray<string> =>
  Array.from(outputs.values()).flatMap((held) =>
    held.sensitive && reveal(held) !== "" ? [reveal(held)] : [],
  )

const sensitiveSourceValues = (values: {
  readonly [name: string]: SourceValue
}): ReadonlyArray<string> =>
  Object.values(values).flatMap(({ value, secret }) =>
    secret && Redacted.value(value) !== "" ? [Redacted.value(value)] : [],
  )

const outputsIn = (
  slot: CredentialSlot,
  env: CredentialEnv,
  held: ReadonlyArray<string>,
): ReadonlyMap<string, Held<string>> => {
  const masked = redactor(
    [
      ...held,
      ...env.values.flatMap(({ value, sensitive }) => (sensitive ? [Redacted.value(value)] : [])),
    ],
    { mark: MASK },
  )
  return new Map(
    env.values.flatMap((value) => {
      const decl = Object.hasOwn(slot.outputs, value.name) ? slot.outputs[value.name] : undefined
      if (decl === undefined || !value.to.includes("output")) return []
      const real = Redacted.value(value.value)
      return [
        [
          value.name,
          hold(decl.sensitive || value.sensitive || masked(real) !== real, real),
        ] as const,
      ]
    }),
  )
}

const showsAny = (
  env: CredentialEnv | undefined,
  states: ReadonlyArray<CredentialState | undefined>,
  values: ReadonlyArray<string>,
): boolean => {
  const masked = redactor(values, { mark: MASK, valuesOnly: true })
  return (
    env?.values.some(
      ({ value, to }) =>
        to.includes("output") && masked(Redacted.value(value)) !== Redacted.value(value),
    ) === true ||
    states.some(
      (each) =>
        each !== undefined &&
        JSON.stringify(shownState(each, values)) !== JSON.stringify(shownState(each, [])),
    )
  )
}

const CHOICE_GONE = "What you had chosen is gone from the sign-in: choose again."

const SOMEONE_ELSES = "Someone else has signed in here. Sign in again."

const SIGNED_IN_ALREADY = "The sign-in to it finished, and the plugin asks for it again."

const valuesOf = (env: CredentialEnv): { readonly [name: string]: SourceValue } =>
  Object.fromEntries(
    env.values.map(({ name, value, sensitive }) => [name, { value, secret: sensitive }]),
  )

const expiringError = (block: BlockId) =>
  new CredentialError({
    kind: "expired",
    message: `${block}'s credential expires within ${EXPIRY_WARNING_MILLIS / 60_000} minutes, so it was not used.`,
  })

export interface Credentials {
  readonly stateOf: (index: number) => CredentialState | undefined
  readonly shown: (index: number, state: CredentialState | undefined) => ShownState | undefined
  /** The action with each id as the block shows it, for a card: `act` takes either. */
  readonly shownAction: (index: number, action: CredentialAction) => CredentialAction
  readonly waitingFor: (index: number) => BlockId | undefined
  readonly signingOut: (index: number) => boolean
  /** Whether it holds a saved login, which it signs in with again once trusted. */
  readonly comesBack: (index: number) => boolean
  /** Whether the login it `comesBack` with is checked now. It isn't signed in yet. */
  readonly checkingSavedLogin: (index: number) => boolean
  /** Whether its provider refused the login it held, and it has not been `Ready` since. */
  readonly loginRefused: (index: number) => boolean
  readonly enter: (
    startWith: (index: number) => HeldRequest | undefined,
    emit: (event: EngineEvent) => void,
  ) => ReadonlyArray<Credential>
  readonly requestOf: (index: number) => HeldRequest | undefined
  /** For a request that reveals the same as the one started with, whichever of its values are sensitive. */
  readonly retake: (index: number, request: HeldRequest, emit: (event: EngineEvent) => void) => void
  readonly restart: (index: number) => Effect.Effect<void>
  readonly begin: (started: ReadonlyArray<Credential>, open: OpenProvider) => Effect.Effect<void>
  readonly refusal: (
    index: number,
    action: CredentialAction,
    origin: Origin,
  ) => ActResult | undefined
  readonly act: (
    index: number,
    action: CredentialAction,
    open: OpenProvider,
    origin: Origin,
  ) => Effect.Effect<ActResult>
  readonly taken: (index: number) => ReadonlyArray<CredentialAction["_tag"]>
  readonly handle: (index: number) => CredentialHandle
  readonly loginToSave: (index: number) => SavedCredential | undefined
  readonly actedAt: (index: number) => number | undefined
  readonly outputs: (index: number) => ReadonlyMap<string, Held<string>> | undefined
  readonly login: (index: number) => Login | { readonly settles: Effect.Effect<void> } | undefined
  /** The outputs of the saved login it `comesBack` with, under the request it would start with. */
  readonly savedOutputs: (
    index: number,
    request: HeldRequest | undefined,
  ) => ReadonlyMap<string, Held<string>> | undefined
  readonly reload: (
    next: ReadonlyArray<PlacedSlot>,
    kept: ReadonlySet<BlockId>,
  ) => Effect.Effect<void>
  readonly storeSizes: () => Readonly<Record<string, number>>
  readonly syncRows: (emit: (event: EngineEvent) => void, ask: boolean) => ReadonlyArray<Asked>
  readonly check: (asked: ReadonlyArray<Asked>) => Effect.Effect<void>
  readonly roleEnv: (index: number) => ReadonlyMap<string, string>
  readonly recheck: (index: number, roles: ReadonlyArray<string>) => Effect.Effect<void> | undefined
}

const ACTS: Record<CredentialAction["_tag"], boolean> = {
  Confirm: true,
  SignIn: true,
  ChooseTarget: true,
  ChangeTarget: true,
  Switch: true,
  SignInTo: true,
  CheckAgain: false,
  Cancel: false,
  Decline: false,
  SignOut: false,
}

const ENDS_UNACCEPTED: ReadonlyArray<CredentialStateTag> = [
  "SignedOut",
  "Expired",
  "Unavailable",
  "RequirementNotMet",
  "Found",
  "Switching",
]

type Restore = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

export const AsCaller = Context.Reference<Restore>("runbooks/engine/AsCaller", {
  defaultValue: () => (work) => work,
})

/** The ids a client was shown at a level, which it sends one back from. */
const offeredIds = (
  credential: Credential,
  action: CredentialAction["_tag"],
  level: string,
): ReadonlyArray<string> => {
  const { state } = credential
  if (state?._tag === "ChoosingTarget") {
    if (level !== state.level.name) return []
    if (action !== "SignInTo") return state.options.map(({ id }) => id)
    return state.needsSignIn === undefined ? [] : [state.needsSignIn.id]
  }
  const choices = state?._tag === "Switching" ? state.choices : credential.choices
  return choices.find((choice) => choice.level.name === level)?.options.map(({ id }) => id) ?? []
}

const fixableRow = (
  credential: Credential,
  state: Ready,
  role: string,
): { readonly row: FixableWithRealId } | { readonly offered: ReadonlyArray<string> } => {
  const fixable =
    machineLogin(state.identity.kind) !== undefined
      ? []
      : (state.reach ?? []).filter(isFixable).flatMap((row) => {
          const real = credential.reachIds.get(roleKey(row.role))
          return real === undefined ? [] : [{ ...row, realId: real }]
        })
  const row = fixable.find((candidate) => roleKey(candidate.role) === roleKey(role))
  return row === undefined ? { offered: fixable.map((candidate) => candidate.role) } : { row }
}

export function makeCredentials(
  first: ReadonlyArray<PlacedSlot>,
  host: CredentialHost,
): Credentials {
  let slots = first
  const signingOut = new Map<BlockId, Deferred.Deferred<ActResult>>()
  const heldOff = ({ slot }: Credential, action: CredentialAction["_tag"]) =>
    signingOut.has(slot.id) && action !== "SignOut" && action !== "Cancel"
  const notAllowed = (
    { slot }: Credential,
    state: Extract<ActResult, { _tag: "NotAllowed" }>["state"],
  ): ActResult => ({
    _tag: "NotAllowed",
    state,
    ...(signingOut.has(slot.id) ? { signingOut: true as const } : {}),
  })
  const endOf = (signOut: Deferred.Deferred<ActResult>) =>
    Effect.asVoid(Effect.exit(Deferred.await(signOut)))
  // Kept for the session: a block that starts over must not give a shown text to another value.
  const tables = new Map<string, Places>()
  const placesOf = ({ slot }: Credential): Places => {
    const places = tables.get(slot.id) ?? newPlaces()
    tables.set(slot.id, places)
    return places
  }
  const fresh = (slot: CredentialSlot, request?: HeldRequest): Credential => ({
    slot,
    request,
    state: undefined,
    opened: Option.none(),
    call: undefined,
    turn: 0,
    choosing: Option.none(),
    returnTo: undefined,
    again: undefined,
    switched: false,
    settled: Latch.makeUnsafe(true),
    moved: Latch.makeUnsafe(false),
    waiting: undefined,
    answers: new Map(),
    reachIds: new Map(),
    epoch: 0,
    asking: new Set(),
    askAll: false,
    checks: Semaphore.makeUnsafe(1),
    reads: Semaphore.makeUnsafe(1),
    choices: [],
    switchChoices: [],
    spare: [],
    looking: false,
    checkingSaved: undefined,
    sourceSecrets: new Set(),
    acting: false,
    actedAt: undefined,
    lists: new Map(),
    reading: new Set(),
    finding: 0,
    found: Latch.makeUnsafe(false),
  })
  let actions = 0
  const acted = (credential: Credential) => {
    credential.acting = false
    credential.actedAt = ++actions
  }
  const credentials = new Map<number, Credential>(slots.map((slot) => [slot.index, fresh(slot)]))
  const at = (index: number): Credential => {
    const credential = credentials.get(index)
    if (credential === undefined)
      throw bugInRunbooksError(`the block at place ${index} is not a credential block`)
    return credential
  }
  const currentRecordOf = ({ slot }: Credential): Credential | undefined =>
    Array.from(credentials.values()).find((each) => each.slot.id === slot.id)
  const requestOf = (credential: Credential): HeldRequest => {
    if (credential.request === undefined)
      throw bugInRunbooksError(
        `${credential.slot.id} has no request: its lifecycle has not started`,
      )
    return credential.request
  }

  const readValuesOf = (credential: Credential): ReadonlyArray<string> => [
    ...host.secretsRead(credential.slot.id),
    ...(credential.request === undefined ? [] : sensitiveValuesOf(credential.request)),
  ]

  const secretsOf = (credential: Credential): ReadonlyArray<string> => [
    ...host.secrets.map((secret) => Redacted.value(secret)),
    ...readValuesOf(credential),
  ]

  const liveSourceSecretsOf = (credential: Credential): ReadonlyArray<string> =>
    credential.request === undefined
      ? []
      : revealRequest(credential.request).detect.flatMap((source) => {
          const run = source.kind === "outputs" ? host.sourceRun(source.from) : undefined
          return run?._tag === "Done" ? sensitiveOutputValues(run.outputs) : []
        })

  const sourceSecretsOf = (credential: Credential): ReadonlyArray<string> => [
    ...credential.sourceSecrets,
    ...liveSourceSecretsOf(credential),
  ]

  const shownWith = ({
    state,
    choices,
  }: Credential): ReadonlyArray<CredentialState | undefined> => [
    state,
    { _tag: "SignedOut", methods: [], choices },
  ]

  const dropSourceSecrets = (credential: Credential) => {
    const env = host.store.get(credential.slot.id)
    const states = shownWith(credential)
    credential.sourceSecrets = new Set(
      Array.from(credential.sourceSecrets).filter((value) => showsAny(env, states, [value])),
    )
  }

  const keepShownValues = (credential: Credential) => {
    const { sourceSecrets, checkingSaved } = credential
    const unkept = [...readValuesOf(credential), ...liveSourceSecretsOf(credential)].filter(
      (value) => !sourceSecrets.has(value),
    )
    if (unkept.length === 0) return
    const login = heldLogin(credential) ?? (checkingSaved && savedReady(checkingSaved))
    const states = [...shownWith(credential), login && Struct.omit(login, ["env"])]
    if (!showsAny(login?.env, states, unkept)) return
    const shown = unkept.filter((value) => showsAny(login?.env, states, [value]))
    credential.sourceSecrets = new Set([...sourceSecrets, ...shown])
  }

  const givenTo = (credential: Credential): ReadonlyArray<string> =>
    Option.isSome(credential.opened) ? Array.from(credential.opened.value.given) : []

  const give = (opened: Opened, values: ReadonlyArray<string>) => {
    for (const value of values) opened.given.add(value)
  }

  /** The way out for an open provider: the choices it listed can stay after its `given` is gone. */
  const replaceOpened = (credential: Credential, next: Option.Option<Opened>) => {
    const { opened } = credential
    const env = host.store.get(credential.slot.id)
    const choices = shownWith(credential).slice(1)
    credential.sourceSecrets = new Set([
      ...credential.sourceSecrets,
      ...givenTo(credential).filter((value) => showsAny(env, choices, [value])),
    ])
    credential.opened = next
    return opened
  }

  // A value a provider is given is masked only if it is here: read from the request or a source
  // block (`readValuesOf`, `sourceSecrets`), or else recorded with `give` before the call.
  // Replace an open provider only through `replaceOpened`, which keeps what still shows.
  const heldValuesOf = (credential: Credential): ReadonlyArray<string> => [
    ...readValuesOf(credential),
    ...sourceSecretsOf(credential),
    ...givenTo(credential),
  ]

  const loginToSave = (credential: Credential): SavedCredential | undefined => {
    const { slot, request, sourceSecrets, checkingSaved } = credential
    if (signingOut.has(slot.id) || credential.loginRefused) return undefined
    const login = heldLogin(credential)
    if (login === undefined)
      return checkingSaved && withSecrets(checkingSaved, heldValuesOf(credential))
    const { env, ...state } = login
    const given = givenTo(credential).filter((value) => showsAny(env, [state], [value]))
    return savedLoginOf(slot, state, env, {
      secrets: new Set([...sourceSecrets, ...given]),
      request,
    })
  }

  const maskerOf = (credential: Credential) => redactor(heldValuesOf(credential), { mark: MASK })

  const scrubberOf = (credential: Credential): Scrub => {
    const held = redactor(heldValuesOf(credential), { mark: MASK, valuesOnly: true })
    const rest = redactor(secretsOf(credential))
    return (text) => rest(held(text))
  }

  const unmaskedId = (
    credential: Credential,
    level: string,
    ids: ReadonlyArray<string>,
    hide: (text: string) => string,
    id: string,
  ): string => (ids.includes(id) ? id : (shownAs(hide, placesOf(credential), level, ids, id) ?? id))

  const unmaskedAction = (credential: Credential, action: CredentialAction): CredentialAction => {
    const hide = maskerOf(credential)
    return withIds(action, (level, id) =>
      unmaskedId(credential, level, offeredIds(credential, action._tag, level), hide, id),
    )
  }

  const shownAction = (credential: Credential, action: CredentialAction): CredentialAction =>
    withIds(action, (level, id) => {
      const ids = offeredIds(credential, action._tag, level)
      return shownBeside(maskerOf(credential), placesOf(credential), level, ids, id)
    })

  const filledDefaults = (
    credential: Credential,
    state: CredentialState,
    method: MethodView,
  ): Filled => {
    const hide = maskerOf(credential)
    const listed =
      state._tag === "SignedOut" || state._tag === "Switching" ? state.methods : [method]
    const filled = listed.find((each) => each.name === method.name)?.defaults ?? {}
    return Object.fromEntries(Object.entries(filled).filter(([, real]) => hide(real) !== real))
  }

  const signInFieldsOf = (
    credential: Credential,
    state: CredentialState,
    method: MethodView,
    given: Fields,
  ): SignInFields =>
    signInFields(
      method,
      requestOf(credential),
      given,
      filledDefaults(credential, state, method),
      maskerOf(credential),
      placesOf(credential),
    )

  /** The level whose list a refusal offers: the action's, or the form's level that holds its ids. */
  const offeredLevel = (
    credential: Credential,
    action: CredentialAction,
    offered: ReadonlyArray<string>,
  ): string => {
    if ("level" in action) return action.level
    const { state } = credential
    const choices = state?._tag === "Switching" ? state.choices : credential.choices
    const listing = choices.find(({ options }) => options.some(({ id }) => id === offered[0]))
    return listing?.level.name ?? ""
  }

  const shownResult = (
    credential: Credential,
    action: CredentialAction,
    result: ActResult,
  ): ActResult => {
    const hide = maskerOf(credential)
    switch (result._tag) {
      case "NotOffered":
        return {
          ...result,
          value: result.value === null ? null : hide(result.value),
          offered:
            result.field === "id"
              ? shownIds(
                  hide,
                  placesOf(credential),
                  offeredLevel(credential, action, result.offered),
                  result.offered,
                )
              : result.offered.map(hide),
          ...(result.message === undefined ? {} : { message: hide(result.message) }),
        }
      case "ListingFailed":
        return { ...result, message: hide(result.message) }
      case "Accepted":
      case "AwaitingApproval":
      case "NotAllowed":
      case "InUse":
      case "Refused":
        return result
    }
  }

  const shownOf = (
    credential: Credential,
    state: CredentialState | undefined,
  ): ShownState | undefined =>
    state === undefined
      ? undefined
      : shownState(state, heldValuesOf(credential), placesOf(credential))

  const shownFor = (index: number, state: CredentialState | undefined): ShownState | undefined =>
    state === undefined ? undefined : shownOf(at(index), state)

  const announce = (credential: Credential, emit: (event: EngineEvent) => void) => {
    const state = shownOf(credential, credential.state)
    if (state !== undefined) emit({ _tag: "CredentialChanged", block: credential.slot.id, state })
  }

  const changeFixed = (held: HeldRequest, level: string, identity: Identity): boolean =>
    levelIn(revealRequest(held), level)?.fixedFor?.includes(identity.kind) === true

  const changeOffered = (credential: Credential, identity: Identity): Pick<Ready, "change"> => {
    const { request, opened } = credential
    if (request === undefined || Option.isNone(opened)) return {}
    const level = opened.value.info.levels.find(
      (candidate) =>
        candidate.chosen === "afterSignIn" && !Object.hasOwn(request.pins, candidate.name),
    )
    if (level === undefined || changeFixed(request, level.name, identity)) return {}
    if (levelIn(maskRequest(request), level.name)?.offersChange !== true) return {}
    return { change: { level: level.name, label: level.label } }
  }

  const switchOffered = (credential: Credential, identity: Identity): Pick<Ready, "switch"> => {
    const { request, opened } = credential
    if (request === undefined || Option.isNone(opened)) return {}
    const [asked] = switchOf(opened.value.info.levels, maskRequest(request), identity).asked
    if (asked === undefined) return {}
    const listed =
      credential.choices.find((choice) => choice.level.name === asked.level.name)?.options.length ??
      0
    return asked.level.typed === undefined && listed < 2
      ? {}
      : { switch: { level: asked.level.name, label: asked.level.label } }
  }

  const move = (credential: Credential, moved: Move, emit: (event: EngineEvent) => void) => {
    const next = providerWordsIn(moved, scrubberOf(credential))
    const from = credential.state
    const allowed =
      from === undefined ? next._tag === "Detecting" : TRANSITIONS[from._tag].includes(next._tag)
    if (!allowed)
      throw bugInRunbooksError(
        `${credential.slot.id} cannot move from ${from?._tag ?? "no state"} to ${next._tag}`,
      )
    let state: CredentialState
    credential.choosing = Option.none()
    const goesOn =
      next._tag === "SigningInTo" ||
      next._tag === "Switching" ||
      (next._tag === "SigningIn" && (from?._tag === "Switching" || from?._tag === "SigningIn"))
    if (!goesOn) credential.returnTo = undefined
    credential.looking = false
    const unchecked = HOLDS_UNCHECKED.includes(next._tag) ? credential.checkingSaved : undefined
    credential.checkingSaved = unchecked && withSecrets(unchecked, heldValuesOf(credential))
    host.store.delete(credential.slot.id)
    if (!KEEPS_ANSWERS.includes(next._tag)) dropAnswers(credential)
    const adopt = next._tag === "Ready" || next._tag === "Found" ? next.adopt : undefined
    if (adopt !== undefined) {
      credential.spare = credential.spare.filter((spare) => spare !== adopt)
      const left = replaceOpened(credential, Option.some(adopt))
      if (Option.isSome(left)) credential.spare.push(left.value)
    }
    if (next._tag === "Ready") {
      credential.loginRefused = false
      host.store.set(credential.slot.id, next.env)
      state = {
        _tag: "Ready",
        // `sameState` knows a login by its identity object, and a provider may answer with one twice.
        identity: { ...next.identity },
        source: next.source,
        ...changeOffered(credential, next.identity),
        ...switchOffered(credential, next.identity),
      }
    } else if (next._tag === "ChoosingTarget") {
      const { toward, ...choosing } = next
      const hint =
        credential.request === undefined
          ? undefined
          : levelIn(maskRequest(credential.request), choosing.level.name)?.hint
      credential.choosing = Option.some(toward)
      state = hint === undefined ? choosing : { ...choosing, hint }
    } else if (next._tag === "Found") {
      const { adopt: _, ...found } = next
      state = found
    } else state = next
    credential.state = state
    if (state._tag === "Ready" && credential.acting) acted(credential)
    if (ENDS_UNACCEPTED.includes(state._tag)) credential.acting = false
    keepLists(credential, from)
    const signedInAnew =
      from?._tag === "SigningIn" &&
      (next._tag === "Ready" || (next._tag === "ChoosingTarget" && next.identity !== undefined))
    if (signedInAnew) dropSourceSecrets(credential)
    if (from?._tag !== "Ready")
      credential.sourceSecrets = new Set([...credential.sourceSecrets, ...readValuesOf(credential)])
    if (!KEEPS_SOURCE_SECRETS[next._tag]) dropSourceSecrets(credential)
    credential.moved.openUnsafe()
    announce(credential, emit)
    // Last: an ask that waits goes on at once, and reads the lists.
    credential.found.openUnsafe()
  }

  const keepLists = (credential: Credential, from: CredentialState | undefined) => {
    const { state, opened } = credential
    // A login found again after it was lost can have another name, which a renewal gave it.
    const goesOn =
      (state?._tag === "Ready" &&
        (from?._tag === "ChoosingTarget" ||
          (from?._tag === "Ready" && loginOf(from.identity) === loginOf(state.identity)))) ||
      (state?._tag === "ChoosingTarget" && from?._tag === "ChoosingTarget")
    if (!goesOn) credential.lists = new Map()
    if (state?._tag !== "ChoosingTarget" || state.identity === undefined || Option.isNone(opened))
      return
    const { level, chosen, options } = state
    const { pins } = revealRequest(requestOf(credential))
    const parent = parentOf(opened.value.info.levels, level, chosen, pins)
    const cut = Option.exists(
      credential.choosing,
      (toward) => toward._tag === "Accept" && toward.cut,
    )
    keepTargets(credential.lists, level.name, parent, options, cut)
  }

  const dropAnswers = (credential: Credential) => {
    credential.answers.clear()
    credential.asking.clear()
    credential.epoch += 1
  }

  const rowsOf = (
    credential: Credential,
    identity: Identity,
  ): ReadonlyArray<RowRead> | undefined => {
    const { reach } = credential.slot.block
    if (reach === undefined) return undefined
    return host.roles(credential.slot.id).map(({ role, id }): RowRead => {
      const label = present(role.label)
      const when = present(role.when)
      const shown = {
        role: role.role,
        ...(label === undefined ? {} : { label }),
        ...(when === undefined ? {} : { when }),
      }
      const invalid = (words: string): RowRead => ({
        row: {
          ...shown,
          status: "invalid",
          message: shownWords(words, scrubberOf(credential)),
        },
      })
      if (id._tag === "NotNeeded") return { row: { ...shown, status: "notNeeded" } }
      if (id._tag === "Invalid")
        return invalid(
          `The ID of the role "${role.role}"${id.quoted === undefined ? "" : `, ${id.quoted},`} ${id.problem}.`,
        )
      if (id._tag === "Pending")
        return {
          row: {
            ...shown,
            status: "pending",
            ...(id.blocks.length === 0 ? {} : { pendingOn: id.blocks }),
          },
        }
      const own = id._tag === "Own" ? identity.targets[reach.level] : undefined
      if (own !== undefined && own !== null) {
        const issue = reachIdIssue(own.id)
        if (issue !== undefined)
          return invalid(
            `The ID of the role "${role.role}", ${quoted(own.id)}, from the sign-in, ${issue}.`,
          )
      }
      const target =
        id._tag === "Known"
          ? { id: revealOutput(id.id), shown: maskOutput(id.id), name: undefined }
          : own === undefined || own === null
            ? undefined
            : { id: own.id, shown: own.id, name: own.name }
      if (target === undefined) return { row: { ...shown, status: "pending" } }
      const last = credential.answers.get(roleKey(role.role))
      const answer = last?.id === target.id ? last : undefined
      const name = answer?.name ?? target.name
      return {
        row: {
          ...shown,
          id: target.shown,
          ...(name === undefined ? {} : { name }),
          status: answer?.status ?? "unchecked",
          ...(answer?.message === undefined ? {} : { message: answer.message }),
        },
        realId: target.id,
      }
    })
  }

  const syncRows = (emit: (event: EngineEvent) => void, ask: boolean): ReadonlyArray<Asked> =>
    Array.from(credentials.values()).flatMap((credential): ReadonlyArray<Asked> => {
      if (credential.state === undefined) return []
      keepShownValues(credential)
      const { state } = credential
      if (state._tag !== "Ready" && state._tag !== "SigningInTo") return []
      const read = rowsOf(credential, state.identity)
      if (read === undefined) return []
      const rows = read.map(({ row }) => row)
      credential.reachIds = new Map(
        read.flatMap(({ row, realId }) =>
          realId === undefined ? [] : [[roleKey(row.role), realId] as const],
        ),
      )
      if (JSON.stringify(rows) !== JSON.stringify(state.reach)) {
        const next = { ...state, reach: rows }
        credential.state = next
        announce(credential, emit)
      }
      if (state._tag !== "Ready" || !ask) return []
      const again = credential.askAll
      credential.askAll = false
      const targets = read.flatMap(({ row: { role, status }, realId }) =>
        (again || status === "unchecked") &&
        realId !== undefined &&
        !credential.asking.has(askKey(role, realId))
          ? [{ role, id: realId }]
          : [],
      )
      if (targets.length > 0 && Option.isSome(credential.opened))
        give(credential.opened.value, host.secretsRead(credential.slot.id))
      for (const { role, id } of targets) credential.asking.add(askKey(role, id))
      return targets.length === 0 ? [] : [{ credential, targets }]
    })

  const answerFor = (credential: Credential, id: string, reached: Reached | undefined): Answer => {
    const scrub = scrubberOf(credential)
    if (reached === undefined)
      return { id, status: "unknown", message: "The provider gave no answer for it." }
    const name = present(reached.name)
    const message = present(reached.message)
    return {
      id,
      status: reached.status,
      ...(name === undefined ? {} : { name: cutText(scrub(name), MAX_ROW_NAME) }),
      ...(message === undefined ? {} : { message: shownWords(message, scrub) }),
    }
  }

  const check = (credential: Credential, targets: Asked["targets"]) =>
    credential.checks.withPermit(
      Effect.gen(function* () {
        const { epoch, opened } = credential
        const reach = Option.isSome(opened) ? opened.value.provider.reach : undefined
        const level = credential.slot.block.reach?.level
        const ids = Array.from(new Set(targets.map(({ id }) => id)))
        const answered =
          reach === undefined || level === undefined || signingOut.has(credential.slot.id)
            ? undefined
            : yield* Effect.result(bounded(reach(level, ids)))
        yield* host.update(() => {
          for (const { role, id } of targets) credential.asking.delete(askKey(role, id))
          if (credential.epoch !== epoch) return
          for (const { role, id } of targets) {
            const answer =
              answered === undefined
                ? answerFor(credential, id, undefined)
                : Result.isSuccess(answered)
                  ? answerFor(
                      credential,
                      id,
                      answered.success.find((reached) => reached.id === id),
                    )
                  : {
                      id,
                      status: "unknown" as const,
                      message: shownWords(answered.failure.message, scrubberOf(credential)),
                    }
            credential.answers.set(roleKey(role), answer)
          }
        })
      }),
    )

  const record = (credential: Credential, turn: number, next: Move) =>
    host.update((emit) => {
      if (credential.turn === turn) move(credential, next, emit)
    })

  const signedOut = (credential: Credential, opened: Opened, lastError?: CredentialError): Move => {
    const { nothingFoundHint } = maskRequest(requestOf(credential))
    return {
      _tag: "SignedOut",
      ...signInMethods(credential, opened, lastError),
      ...(nothingFoundHint === undefined ? {} : { nothingFoundHint }),
      ...(credential.choices.length === 0 ? {} : { choices: credential.choices }),
      ...(lastError === undefined ? {} : { lastError }),
    }
  }

  const signInMethods = (credential: Credential, opened: Opened, lastError?: CredentialError) => {
    const request = requestOf(credential)
    const preferred = Option.filter(revealRequest(request).defaultMethod, (name) =>
      available(opened.methods).some((method) => method.name === name),
    )
    return {
      methods: withTargetFilled(opened.methods, request, lastError),
      ...Option.match(preferred, {
        onNone: () => ({}),
        onSome: (defaultMethod) => ({ defaultMethod }),
      }),
    }
  }

  const switching = (
    credential: Credential,
    opened: Opened,
    from: ToReady,
    choices: ReadonlyArray<LevelChoice>,
    lastError?: CredentialError,
  ): Move => ({
    _tag: "Switching",
    identity: from.identity,
    source: from.source,
    ...signInMethods(credential, opened, lastError),
    choices,
    ...(lastError === undefined ? {} : { lastError }),
  })

  const listChoices = (credential: Credential, opened: Opened) =>
    Effect.gen(function* () {
      const choices = yield* Effect.forEach(formChoicesOf(credential, opened), (listing) =>
        listing.pipe(
          Effect.map((choice): ReadonlyArray<LevelChoice> => [choice]),
          Effect.orElseSucceed((): ReadonlyArray<LevelChoice> => []),
        ),
      )
      return choices.flat()
    })

  const formChoicesOf = (
    credential: Credential,
    opened: Opened,
    asked: ReturnType<typeof formLevels> = formLevels(
      opened.info.levels,
      maskRequest(requestOf(credential)),
    ),
    fixed: Chosen = {},
  ) => {
    const { pins } = revealRequest(requestOf(credential))
    const { levels } = opened.info
    return asked.map(({ level, look }) =>
      bounded(
        opened.provider.targets(level.name, parentOf(levels, level, fixed, pins), Option.none()),
      ).pipe(
        Effect.map((options): LevelChoice => ({
          level,
          look: levelLookView(look, level),
          ...cutTargets(options),
        })),
      ),
    )
  }

  const afterError = (credential: Credential, error: CredentialError): Move => {
    const { state, opened, choosing } = credential
    const allowed = TRANSITIONS[state?._tag ?? "Detecting"]
    if (state?._tag === "SigningIn" && credential.returnTo !== undefined && Option.isSome(opened))
      return switching(
        credential,
        opened.value,
        credential.returnTo,
        credential.switchChoices,
        error,
      )
    if (credential.looking && Option.isSome(opened) && isUnavailable(error.kind))
      return signedOut(credential, opened.value, error)
    if (Option.isNone(opened) || (isUnavailable(error.kind) && allowed.includes("Unavailable")))
      return { _tag: "Unavailable", error }
    if (
      state?._tag === "ChoosingTarget" &&
      Option.isSome(choosing) &&
      choosing.value._tag === "Accept" &&
      choosing.value.from !== undefined &&
      !credential.switched
    )
      return { ...state, lastError: error, toward: choosing.value }
    if (error.kind === "requirementNotMet" && allowed.includes("RequirementNotMet")) {
      const identity = state?._tag === "ChoosingTarget" ? state.identity : undefined
      return {
        _tag: "RequirementNotMet",
        unmet: error.unmet ?? [],
        ...(error.message.trim() === "" ? {} : { message: error.message }),
        ...(identity === undefined ? {} : { identity }),
      }
    }
    return signedOut(credential, opened.value, error)
  }

  const relistAfter = (
    credential: Credential,
    opening: Effect.Effect<Opened, CredentialError>,
    error: CredentialError,
  ) =>
    afterError(credential, error)._tag === "SignedOut"
      ? Effect.ignore(
          Effect.gen(function* () {
            credential.choices = yield* listChoices(credential, yield* opening)
          }),
        )
      : Effect.void

  /** A look answered late can sign the provider in to the account the block has left. */
  const looksOver = (credential: Credential): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (credential.finding === 0) return Effect.void
      credential.found.closeUnsafe()
      return Effect.andThen(credential.found.await, looksOver(credential))
    })

  const start = (
    credential: Credential,
    call: (turn: number) => Effect.Effect<Move, CredentialError>,
    before: Effect.Effect<void> = looksOver(credential),
  ) =>
    Effect.gen(function* () {
      const turn = credential.turn
      const settled = Latch.makeUnsafe(false)
      credential.settled = settled
      credential.switched = false
      const ended = Effect.andThen(before, call(turn)).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() => afterError(credential, errorOf(cause))),
        ),
        Effect.tap((next) => leavesSignedOut(credential, turn, next)),
        Effect.flatMap((next) => record(credential, turn, next)),
        Effect.ensuring(closeSpare(credential)),
        Effect.ensuring(Effect.sync(() => settled.openUnsafe())),
        Effect.andThen(watch(credential, turn)),
      )
      credential.call = yield* Effect.forkIn(ended, host.scope, { startImmediately: true })
    })

  const closeSpare = (credential: Credential) =>
    Effect.suspend(() => {
      const { spare } = credential
      credential.spare = []
      return Effect.forEach(spare, (opened) => Scope.close(opened.scope, Exit.void), {
        discard: true,
      })
    })

  const stop = (credential: Credential) =>
    Effect.suspend(() => {
      credential.turn += 1
      const call = credential.call
      credential.call = undefined
      return call === undefined ? Effect.void : Fiber.interrupt(call)
    })

  const makeOpened = (credential: Credential, open: OpenProvider) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(host.scope)
      const { block, id } = credential.slot
      const request = requestOf(credential)
      yield* looksFit(maskRequest(request), credential.slot)
      const network = yield* host.network
      const config: ProviderConfig = {
        stateDir: stateDirOf(host.stateFolder, id),
        environment: yield* host.environmentNow(),
        ...network,
        settings: revealRequest(request).settings,
        ...(request.detect.length === 0 && { detectionOff: true }),
      }
      const provider = yield* Scope.provide(bounded(open(block.provider, config)), scope).pipe(
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
      const info = yield* bounded(provider.describe).pipe(
        Effect.tap((described) => namesDeclared(described, credential.slot)),
        Effect.tap((described) => methodsDescribed(described, request, credential.slot)),
        Effect.tap((described) =>
          rolesCheckable(described, credential.slot, host.roles(credential.slot.id).length),
        ),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
      const opened: Opened = {
        provider,
        info,
        methods: methodViews(info, request, placesOf(credential)),
        scope,
        given: new Set(),
        astray: false,
      }
      return opened
    })

  const openFor = (credential: Credential, open: OpenProvider) =>
    Option.match(credential.opened, {
      onSome: (opened) => Effect.succeed(opened),
      onNone: () =>
        Effect.tap(makeOpened(credential, open), (opened) =>
          Effect.sync(() => {
            credential.opened = Option.some(opened)
          }),
        ),
    })

  const ended = (credential: Credential, turn: number, from: BlockId) =>
    Effect.gen(function* () {
      const now = host.sourceRun(from)
      if (now._tag !== "Pending") return now
      yield* host.update(() => {
        if (credential.turn === turn) change(credential, { waiting: from })
      })
      const run = yield* host.sourceEnded(from)
      yield* host.update(() => {
        if (credential.turn === turn) change(credential, { waiting: undefined })
      })
      return run
    })

  const resolve = (
    credential: Credential,
    turn: number,
    source: DetectSource,
  ): Effect.Effect<Option.Option<ResolvedSource>> => {
    if (source.kind !== "outputs") return Effect.succeed(Option.some(source))
    return Effect.map(ended(credential, turn, source.from), (run) => {
      if (run._tag === "Failed") return Option.none()
      credential.sourceSecrets = new Set([
        ...credential.sourceSecrets,
        ...sensitiveOutputValues(run.outputs),
      ])
      return Option.some({
        kind: "values",
        from: source.from,
        values: Object.fromEntries(
          Array.from(run.outputs, ([key, held]) => [
            key,
            { value: redacted(held), secret: held.sensitive },
          ]),
        ),
      })
    })
  }

  const walk = (
    credential: Credential,
    opening: Effect.Effect<Opened, CredentialError>,
    turn: number,
    constraints: Constraints = constraintsOf(revealRequest(requestOf(credential))),
  ): Effect.Effect<Option.Option<Detected>, CredentialError> =>
    Effect.gen(function* () {
      const request = revealRequest(requestOf(credential))
      let unmet: CredentialError | undefined
      let refused: CredentialError | undefined
      for (const source of request.detect) {
        const resolved = yield* resolve(credential, turn, source)
        if (Option.isNone(resolved)) continue
        const opened = yield* opening
        opened.astray = false
        if (resolved.value.kind === "values")
          give(opened, sensitiveSourceValues(resolved.value.values))
        const found = yield* bounded(opened.provider.detect([resolved.value], constraints)).pipe(
          Effect.catchIf(
            (error) => !isUnavailable(error.kind),
            (error) => {
              if (error.kind === "requirementNotMet") unmet ??= error
              else refused ??= error
              return Effect.succeed(Option.none<Detected>())
            },
          ),
        )
        if (Option.isSome(found)) return found
      }
      if (unmet !== undefined) return yield* unmet
      if (refused !== undefined) return yield* refused
      return Option.none<Detected>()
    })

  const constraintsOf = (request: CredentialRequest): Constraints => ({
    pins: request.pins,
    requirements: request.requirements,
  })

  const needsSignIn = (
    credential: Credential,
    opened: Opened,
    error: CredentialError,
    chosen: {
      readonly identity: Identity
      readonly source: string
      readonly picked: Chosen
      readonly from: ToReady | undefined
    },
  ): Effect.Effect<Move | undefined, CredentialError> =>
    Effect.gen(function* () {
      const { interaction } = error
      if (error.kind !== "interactionRequired" || interaction === undefined) return undefined
      const { levels } = opened.info
      const level = levels.find(
        (candidate) =>
          candidate.name === interaction.level &&
          candidate.chosen === "afterSignIn" &&
          candidate.reach === true,
      )
      if (level === undefined) return undefined
      const { identity, source, picked, from } = chosen
      const before: Chosen = Object.fromEntries(
        levels
          .slice(0, levels.indexOf(level))
          .flatMap((earlier) =>
            Object.hasOwn(picked, earlier.name)
              ? [[earlier.name, picked[earlier.name] ?? null] as const]
              : [],
          ),
      )
      const options = yield* bounded(
        opened.provider.targets(
          level.name,
          parentOf(levels, level, before, revealRequest(requestOf(credential)).pins),
          Option.none(),
        ),
      )
      const named = options.find((candidate) => candidate.id === interaction.id)
      const current =
        from === undefined ? undefined : currentOf(from.identity, levels, before, level)
      return {
        _tag: "ChoosingTarget",
        level,
        options,
        chosen: before,
        identity,
        ...(current === undefined ? {} : { current }),
        needsSignIn: {
          id: interaction.id,
          name: shownTargetName(named?.name ?? interaction.name ?? interaction.id),
          message: error.message,
        },
        toward: {
          _tag: "Accept",
          source,
          cut: options.more === true,
          ...(from === undefined ? {} : { from }),
        },
      } satisfies Move
    })

  const accept = (
    credential: Credential,
    opened: Opened,
    given: Identity,
    source: string,
    chosen: Chosen = given.targets,
    from?: ToReady,
  ): Effect.Effect<Move, CredentialError> =>
    Effect.gen(function* () {
      const { pins } = revealRequest(requestOf(credential))
      const { levels } = opened.info
      const identity = settledIdentity(levels, given)
      const optional = new Set(
        levels.flatMap((level) => (level.optional === true ? [level.name] : [])),
      )
      const picked: Record<string, Target | null> = {
        ...Object.fromEntries((identity.noTarget ?? []).map((name) => [name, null])),
        ...chosen,
      }
      for (const level of levels) {
        const pin = pins[level.name]
        if (
          level.chosen === "afterSignIn" &&
          !Object.hasOwn(picked, level.name) &&
          pin !== undefined
        )
          picked[level.name] = { id: pin, name: pin }
      }
      const askAgain = (error: CredentialError) =>
        Effect.flatMap(
          needsSignIn(credential, opened, error, { identity, source, picked, from }),
          (asking) => (asking === undefined ? Effect.fail(error) : Effect.succeed(asking)),
        )
      const level = nextLevel(levels, "afterSignIn", picked, pins)
      if (level !== undefined) {
        const listed = yield* Effect.result(
          bounded(
            opened.provider.targets(
              level.name,
              parentOf(levels, level, picked, pins),
              Option.none(),
            ),
          ),
        )
        if (Result.isFailure(listed)) return yield* askAgain(listed.failure)
        const options = listed.success
        const current =
          from === undefined ? undefined : currentOf(from.identity, levels, picked, level)
        return {
          _tag: "ChoosingTarget",
          level,
          options,
          chosen: picked,
          identity,
          ...(current === undefined ? {} : { current }),
          toward: {
            _tag: "Accept",
            source,
            cut: options.more === true,
            ...(from === undefined ? {} : { from }),
          },
        }
      }
      const changed = Object.entries(picked).some(
        ([name, target]) => opened.astray || idOf(targetAt(identity, name)) !== idOf(target),
      )
      if (changed) credential.switched = true
      const committed = changed
        ? yield* Effect.result(
            bounded(
              opened.provider.select(
                Object.fromEntries(
                  Object.entries(idsOf(picked)).filter(
                    ([name, id]) => id !== null || optional.has(name),
                  ),
                ),
              ),
            ).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (error.kind !== "timedOut") credential.switched = false
                }),
              ),
            ),
          )
        : Result.succeed(identity)
      if (Result.isFailure(committed)) return yield* askAgain(committed.failure)
      if (changed) opened.astray = false
      const selected = settledIdentity(levels, committed.success)
      const unmet = unmetPins(maskRequest(requestOf(credential)).pins, selected)
      if (unmet.length > 0)
        return signedOut(credential, opened, pinMismatch(unmet, selected, maskerOf(credential)))
      const env = yield* bounded(opened.provider.env)
      const expiry = expiryOf(selected, env)
      if (isExpiring(expiry, yield* Clock.currentTimeMillis))
        return signedOut(credential, opened, expiringError(credential.slot.id))
      return { _tag: "Ready", identity: withExpiry(selected, expiry), source, env }
    })

  const watch = (credential: Credential, turn: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (credential.turn === turn) {
        // Made in the same step as the state is read, so no move falls between them.
        const nextMove = Latch.makeUnsafe(false)
        credential.moved = nextMove
        const { state, opened } = credential
        if (state?._tag !== "Ready" || Option.isNone(opened)) return
        const expiry = Option.fromUndefinedOr(state.identity.expiresAt)
        if (Option.isNone(expiry)) return
        const wake = DateTime.toEpochMillis(expiry.value) - EXPIRY_WARNING_MILLIS
        const now = yield* Clock.currentTimeMillis
        if (now < wake) {
          yield* Effect.race(
            Effect.sleep(Math.min(wake - now, EXPIRY_CHECK_MILLIS)),
            nextMove.await,
          )
          continue
        }
        yield* credential.reads.withPermit(
          Effect.gen(function* () {
            if (credential.turn !== turn || !sameState(credential.state, state)) return
            const refreshed = yield* Effect.option(envFrom(credential, opened.value))
            const answered = yield* Clock.currentTimeMillis
            const next = Option.filter(
              refreshed,
              (env) => !isExpiring(expiryOf(state.identity, env), answered),
            )
            const moved: Move = Option.match(next, {
              onNone: () => ({ _tag: "Expired", identity: state.identity }),
              onSome: (env) => ({
                _tag: "Ready",
                identity: withExpiry(state.identity, expiryOf(state.identity, env)),
                source: state.source,
                env,
              }),
            })
            yield* host.update((emit) => {
              if (credential.turn === turn) move(credential, moved, emit)
            })
          }),
        )
      }
    })

  const resuming = new Map(host.resuming)

  const foundAgain = (
    credential: Credential,
    opened: Opened,
    values: { readonly [name: string]: SourceValue },
    { identity: before, source }: Pick<Ready, "identity" | "source">,
  ): Effect.Effect<Checked> => {
    const { id } = credential.slot
    const request = revealRequest(requestOf(credential))
    const another = (error: CredentialError) =>
      Effect.sync((): Checked => {
        opened.astray = true
        return { _tag: "Another", error }
      })
    return bounded(
      opened.provider.detect([{ kind: "values", values, from: id }], constraintsOf(request)),
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed<Checked>({ _tag: "Refused" }),
          onSome: ({ identity }): Effect.Effect<Checked, CredentialError> => {
            if (isAnothers(before, values, identity))
              return another(new CredentialError({ kind: "notSignedIn", message: SOMEONE_ELSES }))
            opened.astray = isElsewhere(identity, before.targets)
            return accept(credential, opened, identity, source, before.targets).pipe(
              Effect.map((next): Checked =>
                next._tag === "Ready" ? { _tag: "Found", ready: next } : { _tag: "Refused" },
              ),
              Effect.catchIf(
                () => opened.astray,
                (error) => Effect.succeed<Checked>({ _tag: "Refused", error }),
              ),
            )
          },
        }),
      ),
      Effect.catch((error) =>
        error.kind === "pinMismatch"
          ? another(error)
          : Effect.succeed<Checked>({
              _tag: leavesLoginUnchecked(error.kind) ? "Unchecked" : "Refused",
              error,
            }),
      ),
    )
  }

  const foundFrom = (credential: Credential, opened: Opened, from: ToReady) =>
    foundAgain(credential, opened, valuesOf(from.env), from)

  const resumed = (
    credential: Credential,
    opening: Effect.Effect<Opened, CredentialError>,
  ): Effect.Effect<Option.Option<ToReady | CredentialError>, CredentialError> => {
    const { id, block } = credential.slot
    const saved = resuming.get(id) ?? credential.checkingSaved
    resuming.delete(id)
    if (saved === undefined || saved.provider !== block.provider)
      return Effect.succeed(Option.none())
    credential.checkingSaved = saved
    const values = Object.fromEntries(
      Object.entries(saved.values).map(([name, { value, secret }]) => [
        name,
        { value: Redacted.make(value), secret },
      ]),
    )
    credential.sourceSecrets = new Set([
      ...(saved.sourceSecrets ?? []),
      ...liveSourceSecretsOf(credential),
    ])
    const taken = Effect.flatMap(opening, (opened) =>
      Effect.gen(function* () {
        if (!stillTakes(opened, revealRequest(requestOf(credential)), saved.source))
          return Option.none()
        give(opened, saved.sourceSecrets ?? [])
        const checked = yield* foundAgain(credential, opened, values, saved)
        if (checked._tag === "Found") return Option.some(checked.ready)
        if (checked._tag === "Another") yield* leaves(opened)
        credential.loginRefused = checked._tag !== "Unchecked"
        if (credential.loginRefused) return Option.none()
        return uncheckedLogin(saved, requestOf(credential), yield* Clock.currentTimeMillis)
      }),
    )
    return Effect.tap(taken, (login) =>
      Effect.sync(() => {
        if (Option.getOrUndefined(login)?._tag !== "Ready") dropSourceSecrets(credential)
      }),
    )
  }

  const loginLost = (
    credential: Credential,
    opened: Opened,
    ready: Ready,
    turn: number,
    lost: CredentialError,
  ): Effect.Effect<CredentialEnv, CredentialError> =>
    Effect.gen(function* () {
      const last = host.store.get(credential.slot.id)
      const checked =
        last === undefined
          ? undefined
          : yield* foundAgain(credential, opened, valuesOf(last), ready)
      const astray = yield* leavesLost(credential, opened, turn, checked, lost)
      const another = checked?._tag === "Another" ? checked.error : undefined
      const outcome = yield* host.update((emit): Option.Option<CredentialEnv> | "gone" => {
        const current = credential.state
        if (credential.turn !== turn || current?._tag !== "Ready") return "gone"
        if (checked?._tag === "Found") {
          move(credential, checked.ready, emit)
          // For the same login `move` keeps them, and they hold what was said while it was lost.
          credential.lists = new Map()
          return Option.some(checked.ready.env)
        }
        if (checked?._tag === "Unchecked" && lost.kind !== "expired" && !astray)
          return Option.fromUndefinedOr(last)
        move(
          credential,
          another === undefined && lost.kind === "expired"
            ? { _tag: "Expired", identity: current.identity }
            : signedOut(credential, opened, another ?? lost),
          emit,
        )
        return Option.none()
      })
      if (outcome === "gone") return yield* noLongerReady(credential)
      if (Option.isSome(outcome)) return outcome.value
      return yield* lost
    }).pipe((looked) =>
      Effect.acquireUseRelease(
        Effect.sync(() => change(credential, { finding: credential.finding + 1 })),
        () => looked,
        () => Effect.sync(() => change(credential, { finding: credential.finding - 1 })),
      ),
    )

  const detect = (credential: Credential, open: OpenProvider, before?: Effect.Effect<void>) => {
    const look = (turn: number): Effect.Effect<Move, CredentialError> =>
      Effect.gen(function* () {
        const opening = Effect.suspend(() => openFor(credential, open))
        const login = yield* resumed(credential, opening)
        if (Option.isSome(login)) {
          credential.choices = yield* listChoices(credential, yield* opening)
          const { value } = login
          return value._tag === "Ready" ? value : signedOut(credential, yield* opening, value)
        }
        if (credential.checkingSaved !== undefined)
          yield* host.update((emit) => {
            if (credential.turn !== turn) return
            credential.checkingSaved = undefined
            emit({ _tag: "SavedLoginRefused", block: credential.slot.id })
          })
        const found = yield* walk(credential, opening, turn).pipe(
          Effect.tapError((error) => relistAfter(credential, opening, error)),
        )
        const opened = yield* opening
        credential.choices = yield* listChoices(credential, opened)
        if (Option.isNone(found))
          return requestOf(credential).detect.length === 0
            ? signedOut(credential, opened)
            : { ...signedOut(credential, opened), nothingFound: true }
        const { identity, source } = found.value
        if (confirmsDetected(maskRequest(requestOf(credential))))
          return { _tag: "Found", identity: settledIdentity(opened.info.levels, identity), source }
        return yield* accept(credential, opened, identity, source)
      })
    return start(credential, look, before)
  }

  const signIn = (
    credential: Credential,
    opened: Opened,
    method: string,
    fields: Fields,
    chosen: Chosen,
  ) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        const tooLong = fieldsTooLong(
          opened.methods.find((candidate) => candidate.name === method),
          fields,
        )
        if (tooLong !== undefined) return yield* tooLong
        const { pins } = revealRequest(requestOf(credential))
        const { levels } = opened.info
        let picked = chosen
        let level = nextLevel(levels, "beforeSignIn", picked, pins)
        while (level !== undefined) {
          const options = yield* bounded(
            opened.provider.targets(
              level.name,
              parentOf(levels, level, picked, pins),
              Option.none(),
            ),
          )
          const [only, ...more] = options
          if (
            only === undefined ||
            more.length > 0 ||
            level.optional === true ||
            level.typed !== undefined
          )
            return {
              _tag: "ChoosingTarget",
              level,
              options,
              chosen: picked,
              toward: { _tag: "SignIn", method, fields },
            } satisfies Move
          picked = { ...picked, [level.name]: only }
          level = nextLevel(levels, "beforeSignIn", picked, pins)
        }
        const identity = yield* runSignIn(credential, turn, opened, method, fields, picked)
        return yield* accept(credential, opened, identity, method)
      }),
    )

  const runSignIn = (
    credential: Credential,
    turn: number,
    opened: Opened,
    method: string,
    fields: Fields,
    picked: Chosen,
  ) =>
    Effect.gen(function* () {
      const { pins, requirements } = revealRequest(requestOf(credential))
      let identity: Identity | undefined
      let shown = signingIn(method)
      const show = (prompt: Partial<Omit<SigningIn, "_tag" | "method">>) => {
        shown = { ...shown, ...prompt }
        return record(credential, turn, shown)
      }
      yield* bounded(
        Stream.runForEach(
          opened.provider.signIn(method, fields, {
            pins: { ...pins, ...pinsOf(picked) },
            requirements,
          }),
          (event) => {
            switch (event._tag) {
              case "SignedIn":
                identity = event.identity
                return Effect.void
              case "OpenUrl":
                return show({
                  url: event.url,
                  ...Option.match(event.code, {
                    onNone: () => ({}),
                    onSome: (code) => ({ code }),
                  }),
                })
              case "ShowCode":
                return show({ code: event.code })
              case "Waiting":
                return show({ waiting: true })
            }
          },
        ),
        SIGN_IN_TIMEOUT_MILLIS,
      )
      if (identity === undefined)
        return yield* new CredentialError({
          kind: "providerFailed",
          message: "The provider ended the sign-in without signing in.",
        })
      opened.astray = false
      return identity
    })

  const switchSignIn = (
    credential: Credential,
    open: OpenProvider,
    from: ToReady,
    method: string,
    fields: Fields,
    chosen: Chosen,
  ) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        const trial = yield* makeOpened(credential, open)
        credential.spare.push(trial)
        const tooLong = fieldsTooLong(
          trial.methods.find((candidate) => candidate.name === method),
          fields,
        )
        if (tooLong !== undefined) return yield* tooLong
        const { pins } = revealRequest(requestOf(credential))
        if (nextLevel(trial.info.levels, "beforeSignIn", chosen, pins) !== undefined)
          return yield* bugInRunbooks(
            `${credential.slot.id} switches with a level its sign-in has still to ask`,
          )
        const identity = yield* runSignIn(credential, turn, trial, method, fields, chosen)
        const accepted = yield* accept(credential, trial, identity, method)
        if (accepted._tag === "Ready") return { ...accepted, adopt: trial } satisfies Move
        return switching(
          credential,
          trial,
          from,
          credential.switchChoices,
          accepted._tag === "SignedOut" ? accepted.lastError : undefined,
        )
      }),
    )

  const lookAt = (credential: Credential, open: OpenProvider, picked: Chosen) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        credential.looking = true
        const { opened } = credential
        if (Option.isNone(opened))
          return yield* bugInRunbooks(`${credential.slot.id} looks at a target with no provider`)
        const trial = yield* makeOpened(credential, open)
        credential.spare.push(trial)
        const { pins, requirements } = revealRequest(requestOf(credential))
        const found = yield* walk(credential, Effect.succeed(trial), turn, {
          pins: { ...pins, ...pinsOf(picked) },
          requirements,
        })
        if (Option.isNone(found))
          return { ...signedOut(credential, opened.value), nothingFound: true }
        const { identity, source } = found.value
        return {
          _tag: "Found",
          identity: settledIdentity(trial.info.levels, identity),
          source,
          adopt: trial,
        } satisfies Move
      }),
    )

  const backTo = (
    credential: Credential,
    opened: Opened,
    from: ToReady,
  ): Effect.Effect<Move, CredentialError> =>
    Effect.gen(function* () {
      const { astray } = opened
      const { identity, source } = from
      const kept = yield* Effect.result(
        astray
          ? Effect.as(bounded(opened.provider.env), undefined)
          : accept(credential, opened, identity, source),
      )
      if (Result.isFailure(kept)) {
        const { kind } = kept.failure
        if (kind !== "notSignedIn" && kind !== "internal" && kind !== "timedOut")
          return leavesLoginUnchecked(kind)
            ? yield* kept.failure
            : signedOut(credential, opened, kept.failure)
      } else if (kept.success !== undefined) return kept.success
      const found = yield* foundFrom(credential, opened, from)
      if (found._tag === "Found") return found.ready
      if (found._tag === "Another") return signedOut(credential, opened, found.error)
      if (found._tag === "Refused") yield* host.update(() => (credential.loginRefused = true))
      const none = Object.fromEntries((identity.noTarget ?? []).map((name) => [name, null]))
      const { pins } = revealRequest(requestOf(credential))
      // With no level left to ask, `accept` selects the pins for whoever is signed in.
      if (astray && nextLevel(opened.info.levels, "afterSignIn", none, pins) === undefined)
        return signedOut(credential, opened, found.error ?? noLongerReady(credential))
      const asked = yield* accept(
        credential,
        opened,
        { ...identity, targets: {} },
        source,
        {},
        astray && found._tag === "Unchecked" ? from : undefined,
      )
      return asked._tag === "ChoosingTarget" ? { ...asked, note: CHOICE_GONE } : asked
    })

  const acceptChoice = (
    credential: Credential,
    opened: Opened,
    identity: Identity,
    source: string,
    chosen: Chosen,
    from: ToReady | undefined,
  ) =>
    accept(credential, opened, identity, source, chosen, from).pipe(
      Effect.tapError(({ kind }) =>
        from === undefined || credential.switched || kind !== "notSignedIn"
          ? Effect.void
          : checkLogin(credential, opened, bounded(opened.provider.env), () =>
              foundFrom(credential, opened, from),
            ),
      ),
    )

  const runSignInTo = (
    credential: Credential,
    turn: number,
    opened: Opened,
    shown: SigningInTo,
    level: string,
    id: string,
  ) =>
    Effect.gen(function* () {
      const run = opened.provider.signInTo
      if (run === undefined)
        return yield* new CredentialError({
          kind: "providerFailed",
          message: `The ${credential.slot.block.provider} credential provider cannot sign in to a ${credential.slot.block.reach?.noun.one ?? level}. The app and the provider do not match: update the app.`,
        })
      // Somebody else can sign in there, and `env` may still name the one before.
      opened.astray = true
      let showing = shown
      const show = (prompt: Partial<Pick<SigningInTo, "url" | "code" | "waiting">>) => {
        showing = { ...showing, ...prompt }
        return record(credential, turn, showing)
      }
      return yield* Effect.result(
        bounded(
          Stream.runForEach(run(level, id), (event) => {
            switch (event._tag) {
              case "OpenUrl":
                return show({
                  url: event.url,
                  ...Option.match(event.code, {
                    onNone: () => ({}),
                    onSome: (code) => ({ code }),
                  }),
                })
              case "ShowCode":
                return show({ code: event.code })
              case "Waiting":
                return show({ waiting: true })
            }
          }),
          SIGN_IN_TIMEOUT_MILLIS,
        ),
      )
    })

  const signInTo = (
    credential: Credential,
    opened: Opened,
    from: ToReady,
    row: FixableWithRealId,
  ) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        const finished = yield* runSignInTo(
          credential,
          turn,
          opened,
          {
            _tag: "SigningInTo",
            identity: from.identity,
            source: from.source,
            purpose: { _tag: "Role", role: row.role },
            waiting: false,
          },
          credential.slot.block.reach?.level ?? "",
          row.realId,
        )
        yield* host.update(() => {
          if (credential.turn !== turn) return
          if (Result.isSuccess(finished)) credential.askAll = true
          else {
            credential.acting = false
            credential.answers.set(roleKey(row.role), {
              id: row.realId,
              ...(row.name === undefined ? {} : { name: row.name }),
              status: row.status,
              message: `Signing in to it did not finish: ${shownWords(finished.failure.message, scrubberOf(credential))}`,
            })
          }
        })
        return yield* backTo(credential, opened, from)
      }),
    )

  const signInToChoice = (
    credential: Credential,
    opened: Opened,
    state: ChoosingTarget & { readonly identity: Identity },
    toward: Extract<Choosing, { readonly _tag: "Accept" }>,
    needs: Target,
  ) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        const { needsSignIn: _, ...choice } = state
        const finished = yield* runSignInTo(
          credential,
          turn,
          opened,
          {
            _tag: "SigningInTo",
            identity: state.identity,
            source: toward.source,
            purpose: { _tag: "Choice", level: state.level.name, target: needs },
            waiting: false,
          },
          state.level.name,
          needs.id,
        )
        if (Result.isFailure(finished))
          return {
            ...state,
            needsSignIn: {
              ...needs,
              message: `Signing in to it did not finish: ${shownWords(finished.failure.message, scrubberOf(credential))}`,
            },
            toward,
          } satisfies Move
        const next = yield* acceptChoice(
          credential,
          opened,
          state.identity,
          toward.source,
          { ...state.chosen, [state.level.name]: needs },
          toward.from,
        ).pipe(
          Effect.catchIf(
            () => toward.from !== undefined && !credential.switched,
            (lastError) => Effect.succeed<Move>({ ...choice, lastError, toward }),
          ),
        )
        if (
          next._tag !== "ChoosingTarget" ||
          next.level.name !== state.level.name ||
          next.needsSignIn?.id !== needs.id
        ) {
          credential.again = undefined
          return next
        }
        const { again } = credential
        const times =
          again?.level === state.level.name && again.id === needs.id ? again.times + 1 : 1
        credential.again = { level: state.level.name, id: needs.id, times }
        if (times < 2) return next
        const { message } = next.needsSignIn
        return {
          ...next,
          needsSignIn: {
            ...next.needsSignIn,
            message: message === undefined ? SIGNED_IN_ALREADY : `${message} ${SIGNED_IN_ALREADY}`,
          },
        }
      }),
    )

  const signOut = (credential: Credential, opened: Opened, why: CredentialError | undefined) =>
    Effect.suspend(() => {
      const { id } = credential.slot
      const done = Deferred.makeUnsafe<ActResult>()
      const unmark = () => {
        if (signingOut.get(id) === done) signingOut.delete(id)
      }
      const work = Effect.gen(function* () {
        yield* stop(credential)
        // Stopping a read ends the plugin's process and its login, so only a sign-out may.
        const reading = [...credential.reading]
        credential.lists = new Map()
        yield* Fiber.interruptAll(reading)
        const failed = yield* bounded(opened.provider.signOut).pipe(
          Effect.match({ onSuccess: () => undefined, onFailure: (error) => error }),
        )
        if (host.closing()) return notAllowedNow(credential)
        return yield* host.update((emit): ActResult => {
          unmark()
          if (currentRecordOf(credential) !== credential)
            return failed === undefined ? accepted : notAllowedNow(credential)
          move(credential, signedOut(credential, opened, failed ?? why), emit)
          return accepted
        })
      }).pipe(
        Effect.onExit((exit) => {
          const answer = Effect.suspend(() =>
            Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
              ? Deferred.succeed(done, notAllowedNow(credential))
              : Deferred.done(done, exit),
          )
          // A closing session still saves, and saves no login of a marked block.
          const unmarked =
            host.closing() || signingOut.get(id) !== done ? Effect.void : host.update(unmark)
          return Effect.ensuring(unmarked, answer)
        }),
      )
      return host
        .update(() => {
          signingOut.set(id, done)
          credential.turn += 1
          if (why === undefined) acted(credential)
        })
        .pipe(
          Effect.andThen(Effect.forkIn(work, host.scope, { startImmediately: true })),
          Effect.andThen(host.unlocked(Effect.interruptible(Deferred.await(done)))),
        )
    })

  const notOffered = (
    field: Extract<ActResult, { _tag: "NotOffered" }>["field"],
    value: string | null,
    offered: ReadonlyArray<string>,
  ): ActResult => ({
    _tag: "NotOffered",
    field,
    value: value === null ? null : namedWord(value, MAX_TYPED_TARGET),
    offered,
  })

  const accepted: ActResult = { _tag: "Accepted" }

  const typedRefused = (
    offered: ReadonlyArray<string>,
    message: string,
  ): { readonly refused: ActResult } => ({
    refused: { _tag: "NotOffered", field: "id", value: null, offered, message },
  })

  const goneRefused = ({
    label,
    sent,
    why,
  }: Extract<SignInFields, { readonly gone: unknown }>["gone"]): ActResult =>
    typedRefused([], `${said(label)}: ${said(sent)} ${GONE[why]}`).refused

  const unlisted = (
    level: Level,
    id: string,
    offered: ReadonlyArray<string>,
    origin: Origin,
  ): { readonly refused: ActResult } | { readonly typed: string } => {
    if (level.typed === undefined) return { refused: notOffered("id", id, offered) }
    if (id.includes(MASK))
      return typedRefused(
        offered,
        `${level.label}: ${MASK} stands for no one target. Choose again.`,
      )
    if (origin === "agent")
      return typedRefused(
        offered,
        `${level.label}: only the person types one the block does not list, in the window. Choose one it lists.`,
      )
    const issue = typedTextIssue(level, id)
    return issue === undefined ? { typed: id } : typedRefused(offered, issue)
  }

  const typedTarget = (
    opened: Opened,
    level: Level,
    parent: Option.Option<string>,
    typed: string,
    offered: ReadonlyArray<string>,
    scrub: Scrub,
  ): Effect.Effect<{ readonly refused: ActResult } | { readonly option: Target }> =>
    bounded(opened.provider.targets(level.name, parent, Option.some(typed))).pipe(
      Effect.map((answer) => {
        const [only, ...more] = answer
        return only === undefined || more.length > 0
          ? typedRefused(
              offered,
              `The provider answered with ${answer.length} targets for it, not one.`,
            )
          : { option: only }
      }),
      Effect.catch((error) =>
        Effect.succeed(typedRefused(offered, refusedWords(error.message, scrub))),
      ),
    )

  const notAllowedNow = (credential: Credential): ActResult =>
    notAllowed(credential, currentRecordOf(credential)?.state?._tag ?? "Blocked")

  const stillAt = (credential: Credential) =>
    currentRecordOf(credential) === credential &&
    !signingOut.has(credential.slot.id) &&
    !host.closing()

  const movedSince = (credential: Credential, state: CredentialState): ActResult | undefined =>
    stillAt(credential) && sameState(credential.state, state)
      ? undefined
      : notAllowedNow(credential)

  const inUseNow = (credential: Credential): ActResult | undefined => {
    const using = host.usersOf(credential.slot.id)
    return Arr.isReadonlyArrayNonEmpty(using) ? { _tag: "InUse", by: using } : undefined
  }

  const offeredChoice = (
    state: ChoosingTarget,
    level: string,
    id: string | null,
    origin: Origin,
  ):
    | { readonly refused: ActResult }
    | { readonly option: Target | null }
    | { readonly typed: string } => {
    if (level !== state.level.name)
      return { refused: notOffered("level", level, [state.level.name]) }
    const offered = state.options.map((candidate) => candidate.id)
    if (id === null)
      return state.level.optional === true
        ? { option: null }
        : { refused: notOffered("id", id, offered) }
    const option = state.options.find((candidate) => candidate.id === id)
    return option === undefined ? unlisted(state.level, id, offered, origin) : { option }
  }

  const levelChangeable = (
    credential: Credential,
    opened: Opened,
    identity: Identity,
    name: string,
  ): { readonly refused: ActResult } | { readonly level: Level } => {
    const request = requestOf(credential)
    const changeable = opened.info.levels.filter(
      (level) =>
        level.chosen === "afterSignIn" &&
        !Object.hasOwn(request.pins, level.name) &&
        !changeFixed(request, level.name, identity),
    )
    const level = changeable.find((candidate) => candidate.name === name)
    return level === undefined
      ? {
          refused: notOffered(
            "level",
            name,
            changeable.map((candidate) => candidate.name),
          ),
        }
      : { level }
  }

  const formChoices = (
    credential: Credential,
    action: FormPicks,
    origin: Origin,
  ):
    | { readonly refused: ActResult }
    | {
        readonly picks: ReadonlyArray<
          { readonly choice: LevelChoice } & (
            | { readonly option: Target }
            | { readonly typed: string }
          )
        >
      } => {
    const choices =
      credential.state?._tag === "Switching" ? credential.state.choices : credential.choices
    const asked = choices.map((choice) => choice.level.name)
    const picked = action.targets ?? {}
    const typed = action.typed ?? {}
    const picks = []
    for (const [level, id] of Object.entries(picked)) {
      const choice = choices.find((candidate) => candidate.level.name === level)
      if (choice === undefined) return { refused: notOffered("level", level, asked) }
      const offered = choice.options.map((candidate) => candidate.id)
      const option = choice.options.find((candidate) => candidate.id === id)
      if (option === undefined) return { refused: notOffered("id", id, offered) }
      picks.push({ choice, option })
    }
    for (const [level, text] of Object.entries(typed)) {
      const choice = choices.find((candidate) => candidate.level.name === level)
      if (choice === undefined || Object.hasOwn(picked, level))
        return {
          refused: notOffered(
            "level",
            level,
            asked.filter((name) => !Object.hasOwn(picked, name)),
          ),
        }
      const offered = choice.options.map((candidate) => candidate.id)
      if (choice.level.typed === undefined)
        return typedRefused(
          offered,
          `${choice.level.label} takes no typed target: choose one the form lists.`,
        )
      const checked = unlisted(choice.level, text, offered, origin)
      if ("refused" in checked) return checked
      picks.push({ choice, typed: checked.typed })
    }
    if (credential.state?._tag === "Switching") {
      const unnamed = choices.find(
        ({ level }) => !Object.hasOwn(picked, level.name) && !Object.hasOwn(typed, level.name),
      )
      if (unnamed !== undefined)
        return typedRefused(
          unnamed.options.map((candidate) => candidate.id),
          `${unnamed.level.label}: a switch signs in at the one you choose. Name one the form lists.`,
        )
    }
    return { picks }
  }

  const formTargets = (
    credential: Credential,
    opened: Opened,
    state: CredentialState,
    action: FormPicks,
    origin: Origin,
  ): Effect.Effect<{ readonly refused: ActResult } | { readonly chosen: Chosen }> =>
    Effect.gen(function* () {
      const checked = formChoices(credential, action, origin)
      if ("refused" in checked) return checked
      const { pins } = revealRequest(requestOf(credential))
      let chosen: Chosen =
        state._tag === "Switching"
          ? switchOf(opened.info.levels, maskRequest(requestOf(credential)), state.identity).fixed
          : {}
      for (const pick of checked.picks) {
        const { level, options } = pick.choice
        if ("option" in pick) {
          chosen = { ...chosen, [level.name]: pick.option }
          continue
        }
        const named = yield* host.unlocked(
          typedTarget(
            opened,
            level,
            parentOf(opened.info.levels, level, chosen, pins),
            pick.typed,
            options.map((candidate) => candidate.id),
            scrubberOf(credential),
          ),
        )
        const moved = movedSince(credential, state)
        if (moved !== undefined) return { refused: moved }
        if ("refused" in named) return named
        chosen = { ...chosen, [level.name]: named.option }
      }
      return { chosen }
    })

  const changeableLevel = (
    credential: Credential,
    opened: Opened,
    identity: Identity,
    name: string,
    id: string | null,
  ): { readonly refused: ActResult } | { readonly level: Level } => {
    const named = levelChangeable(credential, opened, identity, name)
    if ("refused" in named) return named
    const { level } = named
    if (id === null)
      return level.optional === true ? { level } : { refused: notOffered("id", id, []) }
    const issue = level.typed === undefined ? undefined : typedTextIssue(level, id)
    return issue === undefined ? { level } : typedRefused([], issue)
  }

  const offeredMethod = (
    opened: Opened,
    name: string,
  ): { readonly refused: ActResult } | { readonly method: MethodView } => {
    const offered = available(opened.methods)
    const method = offered.find((candidate) => candidate.name === name)
    return method === undefined
      ? {
          refused: notOffered(
            "method",
            name,
            offered.map((candidate) => candidate.name),
          ),
        }
      : { method }
  }

  const refusalOf = (
    credential: Credential,
    action: CredentialAction,
    origin: Origin,
  ): ActResult | undefined => {
    const { state, opened } = credential
    if (credential.waiting !== undefined)
      return action._tag === "CheckAgain" && pickedIn(action) === undefined
        ? undefined
        : notAllowed(credential, "Blocked")
    if (
      state === undefined ||
      !takes(state, action._tag, requestOf(credential)) ||
      heldOff(credential, action._tag)
    )
      return notAllowed(credential, state?._tag ?? "Blocked")
    if (Option.isNone(opened)) return undefined
    const refused = (checked: { readonly refused: ActResult } | object) =>
      "refused" in checked ? checked.refused : undefined
    switch (action._tag) {
      case "SignIn": {
        const offered = offeredMethod(opened.value, action.method)
        if ("refused" in offered) return offered.refused
        const checked = formChoices(credential, action, origin)
        if ("refused" in checked) return checked.refused
        const taken = signInFieldsOf(credential, state, offered.method, action.fields)
        return "gone" in taken ? goneRefused(taken.gone) : undefined
      }
      case "ChooseTarget":
        if (state._tag === "ChoosingTarget")
          return refused(offeredChoice(state, action.level, action.id, origin))
        if (state._tag === "Ready")
          return refused(
            changeableLevel(credential, opened.value, state.identity, action.level, action.id),
          )
        return undefined
      case "ChangeTarget":
        return state._tag === "Ready"
          ? refused(levelChangeable(credential, opened.value, state.identity, action.level))
          : undefined
      case "Switch":
        return state._tag === "Ready" && state.switch?.level !== action.level
          ? notOffered(
              "level",
              action.level,
              state.switch === undefined ? [] : [state.switch.level],
            )
          : undefined
      case "SignInTo": {
        if ("role" in action) {
          if (state._tag !== "Ready") return notAllowed(credential, state._tag)
          const fixable = fixableRow(credential, state, action.role)
          return "offered" in fixable ? notOffered("role", action.role, fixable.offered) : undefined
        }
        const needs = state._tag === "ChoosingTarget" ? state.needsSignIn : undefined
        if (state._tag !== "ChoosingTarget" || needs === undefined)
          return notAllowed(credential, state._tag)
        if (action.level !== state.level.name)
          return notOffered("level", action.level, [state.level.name])
        return action.id === needs.id ? undefined : notOffered("id", action.id, [needs.id])
      }
      case "CheckAgain": {
        const picked = pickedIn(action)
        if (picked === undefined) return undefined
        if (state._tag !== "SignedOut") return notAllowed(credential, state._tag)
        return refused(lookedAt(credential, picked, origin))
      }
      case "Confirm":
      case "Decline":
      case "Cancel":
      case "SignOut":
        return undefined
    }
  }

  const lookedAt = (
    credential: Credential,
    picked: Readonly<Record<string, string>>,
    origin: Origin,
  ): { readonly refused: ActResult } | { readonly chosen: Chosen } => {
    const checked = formChoices(credential, { targets: picked }, origin)
    if ("refused" in checked) return checked
    const chosen: Record<string, Target> = {}
    for (const pick of checked.picks)
      if ("option" in pick) chosen[pick.choice.level.name] = pick.option
    return { chosen }
  }

  const chooseOffered = (
    credential: Credential,
    opened: Opened,
    state: ChoosingTarget,
    level: string,
    id: string | null,
    origin: Origin,
  ) =>
    Effect.gen(function* () {
      const choice = offeredChoice(state, level, id, origin)
      if ("refused" in choice) return choice.refused
      let option: Target | null
      if ("typed" in choice) {
        const { pins } = revealRequest(requestOf(credential))
        const checked = yield* host.unlocked(
          typedTarget(
            opened,
            state.level,
            parentOf(opened.info.levels, state.level, state.chosen, pins),
            choice.typed,
            state.options.map((candidate) => candidate.id),
            scrubberOf(credential),
          ),
        )
        const moved = movedSince(credential, state)
        if (moved !== undefined) return moved
        if ("refused" in checked) return checked.refused
        option = checked.option
      } else option = choice.option
      return yield* goOn(credential, opened, state, level, option)
    })

  const goOn = (
    credential: Credential,
    opened: Opened,
    state: ChoosingTarget,
    level: string,
    option: Target | null,
  ) =>
    Effect.gen(function* () {
      const chosen = { ...state.chosen, [level]: option }
      const choosing = credential.choosing
      yield* stop(credential)
      if (Option.isNone(choosing))
        return yield* bugInRunbooks("a block was choosing a target for nothing")
      const next = choosing.value
      switch (next._tag) {
        case "SignIn":
          yield* host.update((emit) => move(credential, signingIn(next.method), emit))
          yield* signIn(credential, opened, next.method, next.fields, chosen)
          return accepted
        case "Accept": {
          const { identity } = state
          const { from } = next
          if (identity === undefined)
            return yield* bugInRunbooks("a block chose a target after sign-in with no identity")
          yield* start(credential, () =>
            acceptChoice(credential, opened, identity, next.source, chosen, from),
          )
          return accepted
        }
      }
    })

  const listedChoice = (
    opened: Opened,
    level: Level,
    parent: Option.Option<string>,
    id: string | null,
    origin: Origin,
    scrub: Scrub,
  ): Effect.Effect<
    | { readonly refused: ActResult }
    | { readonly options: TargetList; readonly option: Target | null | undefined }
  > =>
    Effect.gen(function* () {
      const listed = yield* Effect.result(
        bounded(opened.provider.targets(level.name, parent, Option.none())),
      )
      if (Result.isFailure(listed))
        return {
          refused: {
            _tag: "ListingFailed",
            level: level.name,
            message: refusedWords(listed.failure.message, scrub),
          },
        }
      const options = listed.success
      if (id === null) return { options, option: null }
      // A masked pick on a Ready block was read from another list: the person picks from this one.
      if (id.includes(MASK)) return { options, option: undefined }
      const option = options.find((candidate) => candidate.id === id)
      if (option !== undefined || level.typed === undefined) return { options, option }
      const offered = options.map((candidate) => candidate.id)
      const choice = unlisted(level, id, offered, origin)
      if ("refused" in choice) return choice
      const checked = yield* typedTarget(opened, level, parent, choice.typed, offered, scrub)
      return "refused" in checked ? checked : { options, option: checked.option }
    })

  const readyOf = (credential: Credential, state: Ready): ToReady | undefined => {
    const env = host.store.get(credential.slot.id)
    return env === undefined ? undefined : { ...state, env }
  }

  const changeTarget = (
    credential: Credential,
    opened: Opened,
    state: Ready,
    name: string,
    id: string | null,
    origin: Origin,
  ) =>
    Effect.gen(function* () {
      const { pins } = revealRequest(requestOf(credential))
      const { levels } = opened.info
      const changeable = changeableLevel(credential, opened, state.identity, name, id)
      if ("refused" in changeable) return changeable.refused
      const { level } = changeable
      const { identity, source } = state
      const before = targetsBefore(levels, level, identity)
      const parent = parentOf(levels, level, before, pins)
      const from = readyOf(credential, state)
      if (from === undefined)
        return yield* bugInRunbooks(`${credential.slot.id} is Ready and holds no values`)
      const listed = yield* host.unlocked(
        listedChoice(opened, level, parent, id, origin, scrubberOf(credential)),
      )
      const moved = movedSince(credential, state)
      if (moved !== undefined) return moved
      if ("refused" in listed) return listed.refused
      const using = inUseNow(credential)
      if (using !== undefined) return using
      const current = currentOf(identity, levels, before, level)
      const picker = {
        _tag: "ChoosingTarget",
        level,
        options: listed.options,
        chosen: before,
        identity,
        ...(current === undefined ? {} : { current }),
      } satisfies ChoosingTarget
      yield* stop(credential)
      yield* host.update((emit) =>
        move(
          credential,
          {
            ...picker,
            toward: { _tag: "Accept", source, cut: listed.options.more === true, from },
          },
          emit,
        ),
      )
      if (listed.option === undefined) return accepted
      return yield* goOn(credential, opened, picker, level.name, listed.option)
    })

  const changeLevel = (credential: Credential, opened: Opened, state: Ready, name: string) =>
    Effect.gen(function* () {
      const changeable = levelChangeable(credential, opened, state.identity, name)
      if ("refused" in changeable) return changeable.refused
      const { level } = changeable
      const from = readyOf(credential, state)
      if (from === undefined)
        return yield* bugInRunbooks(`${credential.slot.id} is Ready and holds no values`)
      const { identity, source } = state
      const before = targetsBefore(opened.info.levels, level, identity)
      const listed = yield* host.unlocked(
        Effect.result(accept(credential, opened, identity, source, before, from)),
      )
      const moved = movedSince(credential, state)
      if (moved !== undefined) return moved
      const using = inUseNow(credential)
      if (using !== undefined) return using
      if (Result.isFailure(listed))
        return {
          _tag: "ListingFailed",
          level: name,
          message: refusedWords(listed.failure.message, scrubberOf(credential)),
        } satisfies ActResult
      yield* stop(credential)
      const next = listed.success
      yield* host.update((emit) => move(credential, next, emit))
      return accepted
    })

  const switchLevel = (credential: Credential, opened: Opened, state: Ready) =>
    Effect.gen(function* () {
      const from = readyOf(credential, state)
      if (from === undefined)
        return yield* bugInRunbooks(`${credential.slot.id} is Ready and holds no values`)
      const { asked, fixed } = switchOf(
        opened.info.levels,
        maskRequest(requestOf(credential)),
        from.identity,
      )
      const listed = yield* host.unlocked(
        Effect.result(Effect.all(formChoicesOf(credential, opened, asked, fixed))),
      )
      const moved = movedSince(credential, state)
      if (moved !== undefined) return moved
      const using = inUseNow(credential)
      if (using !== undefined) return using
      if (Result.isFailure(listed))
        return {
          _tag: "ListingFailed",
          level: state.switch?.level ?? "",
          message: refusedWords(listed.failure.message, scrubberOf(credential)),
        } satisfies ActResult
      credential.switchChoices = listed.success.map((choice) =>
        startingOn(listingWith(choice, from.identity), from.identity),
      )
      yield* stop(credential)
      yield* host.update((emit) => {
        move(credential, switching(credential, opened, from, credential.switchChoices), emit)
        credential.returnTo = from
      })
      return accepted
    })

  const closeOpened = (credential: Credential) =>
    Effect.suspend(() => {
      const opened = replaceOpened(credential, Option.none())
      return Option.isSome(opened) ? Scope.close(opened.value.scope, Exit.void) : Effect.void
    })

  const reopen = (credential: Credential) =>
    Effect.andThen(host.rereadTrust, closeOpened(credential))

  const heldLogin = (credential: Credential): ToReady | undefined => {
    const { state, returnTo } = credential
    if (state?._tag === "Ready") return readyOf(credential, state)
    return returnTo ?? readyBefore(credential)
  }

  const checkAgain = (credential: Credential, open: OpenProvider) =>
    Effect.gen(function* () {
      yield* stop(credential)
      yield* host.update((emit) => {
        const waited = credential.waiting !== undefined
        change(credential, { waiting: undefined })
        if (waited) dropSourceSecrets(credential)
        else move(credential, { _tag: "Detecting" }, emit)
      })
      yield* detect(credential, open, reopen(credential))
      return accepted
    })

  const checkReady = (credential: Credential) =>
    Effect.andThen(
      host.update(() => {
        credential.askAll = credential.slot.block.reach !== undefined
      }),
      checkedAgain(host.unlocked(readEnv(credential))),
    )

  const retire = (credential: Credential, goesOn: boolean): Effect.Effect<void> => {
    const { slot, call } = credential
    const underWay = signingOut.get(slot.id)
    const login = goesOn ? loginToSave(credential) : undefined
    if (login !== undefined) resuming.set(slot.id, login)
    host.store.delete(slot.id)
    credential.turn += 1
    credential.call = undefined
    const opened = replaceOpened(credential, Option.none())
    return Effect.andThen(
      call === undefined ? Effect.void : Fiber.interrupt(call),
      Option.match(opened, {
        onNone: () => Effect.void,
        onSome: ({ scope }) => {
          const close = Scope.close(scope, Exit.void)
          if (underWay === undefined) return close
          // Closing ends the provider's process, and a Reload waits for no provider.
          return Effect.asVoid(Effect.forkIn(Effect.andThen(endOf(underWay), close), host.scope))
        },
      }),
      // Whoever waits on it asks again, of the sign-in that takes its place.
    ).pipe(Effect.ensuring(credential.found.open))
  }

  const envFrom = (credential: Credential, opened: Opened) =>
    opened.astray ? Effect.fail(noLongerReady(credential)) : bounded(opened.provider.env)

  const readEnv = (credential: Credential) =>
    Effect.suspend(() => {
      const read = readInTurn(credential, credential.turn)
      return credential.state?._tag === "Ready" && !signingOut.has(credential.slot.id)
        ? inTurn(credential.reads, untilSignOut(credential, read))
        : read
    })

  const readInTurn = (credential: Credential, turn: number) =>
    Effect.suspend(() => {
      const { state, opened } = credential
      if (credential.turn !== turn) return Effect.fail(noLongerReady(credential))
      if (state?._tag === "Expired") return Effect.fail(expiringError(credential.slot.id))
      if (state?._tag !== "Ready" || Option.isNone(opened) || signingOut.has(credential.slot.id))
        return Effect.fail(noLongerReady(credential))
      const scrub = scrubberOf(credential)
      return Effect.gen(function* () {
        const env = yield* envFrom(credential, opened.value).pipe(
          Effect.catchIf(
            (error) => error.kind === "notSignedIn" || error.kind === "expired",
            (lost) =>
              // Looking for the login again can sign in again what a sign-out has ended.
              credential.turn === turn
                ? loginLost(credential, opened.value, state, turn, lost)
                : Effect.fail(noLongerReady(credential)),
          ),
          // A read that fails while the block signs out failed of that.
          Effect.mapError((error) =>
            signingOut.has(credential.slot.id) ? noLongerReady(credential) : error,
          ),
        )
        const now = yield* Clock.currentTimeMillis
        const given = yield* host.update((emit) => {
          const current = credential.state
          if (credential.turn !== turn || current?._tag !== "Ready") return "gone" as const
          const expiry = expiryOf(current.identity, env)
          if (isExpiring(expiry, now)) {
            move(
              credential,
              { _tag: "Expired", identity: withExpiry(current.identity, expiry) },
              emit,
            )
            return "expiring" as const
          }
          const identity = withExpiry(current.identity, expiry)
          if (sameExpiry(identity, current.identity)) host.store.set(credential.slot.id, env)
          else move(credential, { _tag: "Ready", identity, source: current.source, env }, emit)
          return "given" as const
        })
        switch (given) {
          case "gone":
            return yield* noLongerReady(credential)
          case "expiring":
            return yield* expiringError(credential.slot.id)
          case "given":
            return env
        }
      }).pipe(Effect.mapError((error) => shownError(error, scrub)))
    })

  const actOn = (
    credential: Credential,
    asked: CredentialAction,
    open: OpenProvider,
    origin: Origin,
  ): Effect.Effect<ActResult> => {
    let marked = false
    return Effect.gen(function* () {
      const action = unmaskedAction(credential, asked)
      const refused = refusalOf(credential, action, origin)
      if (refused !== undefined) return refused
      const underWay = signingOut.get(credential.slot.id)
      if (underWay !== undefined)
        return yield* host.unlocked(Effect.interruptible(Deferred.await(underWay)))
      if (action._tag !== "SignInTo" || "role" in action) credential.again = undefined
      credential.acting = ACTS[action._tag]
      marked = true
      if (action._tag === "CheckAgain") {
        if (credential.state?._tag === "Ready") return yield* checkReady(credential)
        const picked = pickedIn(action)
        if (picked === undefined) return yield* checkAgain(credential, open)
        const looked = lookedAt(credential, picked, origin)
        if ("refused" in looked) return looked.refused
        yield* stop(credential)
        yield* host.update((emit) => move(credential, { _tag: "Detecting" }, emit))
        yield* lookAt(credential, open, looked.chosen)
        return accepted
      }
      const { state, opened } = credential
      if (state === undefined || Option.isNone(opened))
        return yield* bugInRunbooks(
          `${credential.slot.id} has no provider in ${state?._tag ?? "no state"}`,
        )
      const provider = opened.value
      switch (action._tag) {
        case "Confirm": {
          if (state._tag !== "Found") break
          const { identity, source } = state
          yield* stop(credential)
          yield* host.update((emit) =>
            move(credential, { _tag: "Confirming", identity, source }, emit),
          )
          yield* start(credential, () => accept(credential, provider, identity, source))
          return accepted
        }
        case "Decline":
          yield* stop(credential)
          yield* host.update((emit) => {
            acted(credential)
            move(credential, signedOut(credential, provider), emit)
          })
          return accepted
        case "SignIn": {
          const offered = offeredMethod(provider, action.method)
          if ("refused" in offered) return offered.refused
          const { method } = offered
          const picked = yield* formTargets(credential, provider, state, action, origin)
          if ("refused" in picked) return picked.refused
          const taken = signInFieldsOf(credential, state, method, action.fields)
          if ("gone" in taken) return goneRefused(taken.gone)
          const { fields } = taken
          const { returnTo } = credential
          yield* stop(credential)
          yield* host.update((emit) => move(credential, signingIn(method.name), emit))
          if (state._tag === "Switching") {
            if (returnTo === undefined)
              return yield* bugInRunbooks(
                `${credential.slot.id} is switching with no login to go back to`,
              )
            yield* switchSignIn(credential, open, returnTo, method.name, fields, picked.chosen)
            return accepted
          }
          yield* signIn(credential, provider, method.name, fields, picked.chosen)
          return accepted
        }
        case "ChooseTarget":
          if (state._tag === "ChoosingTarget")
            return yield* chooseOffered(
              credential,
              provider,
              state,
              action.level,
              action.id,
              origin,
            )
          if (state._tag === "Ready")
            return yield* changeTarget(credential, provider, state, action.level, action.id, origin)
          break
        case "ChangeTarget":
          if (state._tag === "Ready")
            return yield* changeLevel(credential, provider, state, action.level)
          break
        case "Switch":
          if (state._tag === "Ready") return yield* switchLevel(credential, provider, state)
          break
        case "Cancel": {
          if (state._tag === "Confirming") return yield* checkAgain(credential, open)
          if (state._tag === "SigningIn" && credential.returnTo !== undefined) {
            const { returnTo } = credential
            yield* stop(credential)
            yield* host.update((emit) => {
              move(
                credential,
                switching(credential, provider, returnTo, credential.switchChoices),
                emit,
              )
            })
            return accepted
          }
          if (state._tag === "Switching") {
            const { returnTo } = credential
            if (returnTo === undefined)
              return yield* bugInRunbooks(
                `${credential.slot.id} is switching with no login to go back to`,
              )
            yield* stop(credential)
            yield* start(credential, () => backTo(credential, provider, returnTo))
            return accepted
          }
          if (state._tag === "SigningInTo") {
            const { returnTo } = credential
            yield* stop(credential)
            if (returnTo === undefined)
              return yield* signOut(
                credential,
                provider,
                new CredentialError({ kind: "cancelled", message: "The sign-in was cancelled." }),
              )
            yield* start(credential, () => backTo(credential, provider, returnTo))
            return accepted
          }
          let back = readyBefore(credential)
          if (back !== undefined && credential.switched && !credential.settled.isOpen()) {
            const { turn } = credential
            yield* host.unlocked(credential.settled.await)
            back =
              stillAt(credential) && credential.turn === turn ? readyBefore(credential) : undefined
            if (back === undefined) return notAllowedNow(credential)
          }
          if (back !== undefined) {
            yield* stop(credential)
            if (provider.astray) yield* start(credential, () => backTo(credential, provider, back))
            else yield* start(credential, () => Effect.succeed(back), Effect.void)
            return accepted
          }
          return yield* signOut(
            credential,
            provider,
            new CredentialError({ kind: "cancelled", message: "The sign-in was cancelled." }),
          )
        }
        case "SignInTo": {
          if (!("role" in action)) {
            const { choosing } = credential
            if (state._tag !== "ChoosingTarget") break
            const { needsSignIn: needs, identity } = state
            if (
              needs === undefined ||
              identity === undefined ||
              Option.isNone(choosing) ||
              choosing.value._tag !== "Accept"
            )
              return yield* bugInRunbooks(
                "a choice that needs a sign-in has none to make: SignInTo with a level and id is taken only in one that names a target",
              )
            const toward = choosing.value
            const target = { id: needs.id, name: needs.name }
            yield* stop(credential)
            yield* host.update((emit) => {
              move(
                credential,
                {
                  _tag: "SigningInTo",
                  identity,
                  source: toward.source,
                  purpose: { _tag: "Choice", level: state.level.name, target },
                  waiting: false,
                },
                emit,
              )
              credential.returnTo = toward.from
            })
            yield* signInToChoice(credential, provider, { ...state, identity }, toward, target)
            return accepted
          }
          if (state._tag !== "Ready") break
          const fixable = fixableRow(credential, state, action.role)
          if ("offered" in fixable) return notOffered("role", action.role, fixable.offered)
          const { row } = fixable
          const from = readyOf(credential, state)
          if (from === undefined)
            return yield* bugInRunbooks(`${credential.slot.id} is Ready and holds no values`)
          yield* stop(credential)
          yield* host.update((emit) => {
            move(
              credential,
              {
                _tag: "SigningInTo",
                identity: state.identity,
                source: state.source,
                purpose: { _tag: "Role", role: row.role },
                waiting: false,
              },
              emit,
            )
            credential.returnTo = from
          })
          yield* signInTo(credential, provider, from, row)
          return accepted
        }
        case "SignOut":
          return yield* signOut(credential, provider, undefined)
      }
      return yield* bugInRunbooks(`${state._tag} took ${action._tag}, which TAKEN_IN does not list`)
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (marked && result._tag !== "Accepted") credential.acting = false
        }),
      ),
    )
  }

  const comesBack = (index: number) => {
    const { id, block } = at(index).slot
    return resuming.get(id)?.provider === block.provider
  }

  return {
    stateOf: (index) => at(index).state,
    shown: shownFor,
    shownAction: (index, action) => shownAction(at(index), action),
    signingOut: (index) => signingOut.has(at(index).slot.id),
    comesBack,
    checkingSavedLogin: (index) => {
      const { state, checkingSaved } = at(index)
      return state?._tag === "Detecting" && (checkingSaved !== undefined || comesBack(index))
    },
    loginRefused: (index) => at(index).loginRefused === true,

    refusal: (index, action, origin) => {
      const credential = at(index)
      const refused = refusalOf(credential, unmaskedAction(credential, action), origin)
      return refused === undefined ? undefined : shownResult(credential, action, refused)
    },

    waitingFor: (index) => at(index).waiting,

    enter: (startWith, emit) =>
      slots.flatMap((slot) => {
        if (at(slot.index).state !== undefined) return []
        const request = startWith(slot.index)
        if (request === undefined) return []
        const credential = fresh(slot, request)
        credentials.set(slot.index, credential)
        move(credential, { _tag: "Detecting" }, emit)
        return [credential]
      }),

    requestOf: (index) => at(index).request,

    retake: (index, request, emit) => {
      const credential = at(index)
      credential.request = request
      announce(credential, emit)
    },

    restart: (index) => {
      const credential = at(index)
      credentials.set(index, fresh(credential.slot))
      return retire(credential, true)
    },

    begin: (started, open) =>
      Effect.forEach(
        started,
        (credential) =>
          Effect.suspend(() => {
            if (currentRecordOf(credential) !== credential) return Effect.void
            // One process at a time in the block's folder, and no login that is about to go.
            const underWay = signingOut.get(credential.slot.id)
            return detect(credential, open, underWay && endOf(underWay))
          }),
        { discard: true },
      ),

    taken: (index) => {
      const credential = at(index)
      const { state, waiting } = credential
      if (waiting !== undefined) return ["CheckAgain"]
      if (state === undefined) return []
      return ACTIONS.filter(
        (action) => takes(state, action, requestOf(credential)) && !heldOff(credential, action),
      )
    },

    act: (index, asked, open, origin) =>
      // A state must not outlive the request that was to start what ends it.
      Effect.uninterruptibleMask((restore) => {
        const credential = at(index)
        return actOn(credential, asked, open, origin).pipe(
          Effect.provideService(AsCaller, restore),
          Effect.map((result) => shownResult(credential, asked, result)),
        )
      }),

    handle: (index) => ({ env: readEnv(at(index)) }),

    loginToSave: (index) => loginToSave(at(index)),
    actedAt: (index) => at(index).actedAt,

    reload: (next, kept) => {
      const before = new Map(Array.from(credentials.values(), (c) => [c.slot.id, c] as const))
      const still = new Set(next.map((slot) => slot.id))
      credentials.clear()
      for (const slot of next) {
        const credential = before.get(slot.id)
        if (credential === undefined || !kept.has(slot.id)) {
          credentials.set(slot.index, fresh(slot))
          continue
        }
        credentials.set(slot.index, credential)
        before.delete(slot.id)
      }
      slots = next
      for (const block of resuming.keys()) if (!still.has(block)) resuming.delete(block)
      const stopped = Array.from(before.values(), (credential) =>
        retire(credential, still.has(credential.slot.id)),
      )
      return Effect.all(stopped, { discard: true })
    },

    storeSizes: () => ({ credentials: credentials.size, resuming: resuming.size }),

    syncRows,

    roleEnv: (index) => {
      const credential = at(index)
      const { slot, state } = credential
      const { reach } = slot.block
      const rows = state?._tag === "Ready" ? state.reach : undefined
      return new Map(
        reach === undefined
          ? []
          : (rows ?? []).map(
              (row) =>
                [
                  roleEnvName(reach.env, row.role),
                  credential.reachIds.get(roleKey(row.role)) ?? "",
                ] as const,
            ),
      )
    },

    recheck: (index, roles) => {
      const credential = at(index)
      const { state } = credential
      if (state?._tag !== "Ready") return undefined
      const wanted = new Set(roles.map(roleKey))
      const targets = (state.reach ?? []).flatMap(({ role }) => {
        const id = credential.reachIds.get(roleKey(role))
        return id !== undefined && wanted.has(roleKey(role)) ? [{ role, id }] : []
      })
      return targets.length === 0 ? undefined : check(credential, targets)
    },

    check: (asked) =>
      Effect.forEach(
        asked,
        ({ credential, targets }) =>
          Effect.asVoid(Effect.forkIn(check(credential, targets), host.scope)),
        { discard: true },
      ),

    login: (index) => {
      const credential = credentials.get(index)
      if (credential === undefined || signingOut.has(credential.slot.id)) return undefined
      if (atWork(credential)) {
        // In the same step as the answer, so that no change can come between the two.
        credential.found.closeUnsafe()
        return { settles: credential.found.await }
      }
      if (credential.state?._tag !== "Ready" || Option.isNone(credential.opened)) return undefined
      const { lists, reading, state } = credential
      const { info, provider } = credential.opened.value
      const { choices } = provider
      const scrub = scrubberOf(credential)
      const called = <A>(call: Effect.Effect<A, CredentialError>) =>
        Effect.catchCause(bounded(call), (cause) => Effect.fail(errorOf(cause)))
      return {
        info,
        identity: state.identity,
        lists,
        reading,
        targets: (level, parent) => called(provider.targets(level, parent, Option.none())),
        ...(choices === undefined
          ? {}
          : { choices: (list, parent) => called(choices(list, parent)) }),
        hides: (text) => text.includes(MASK) || scrub(text) !== text,
        words: (text) => refusedWords(text, scrub),
      }
    },

    outputs: (index) => {
      const credential = at(index)
      const env = host.store.get(credential.slot.id)
      return env === undefined
        ? undefined
        : outputsIn(credential.slot, env, heldValuesOf(credential))
    },

    savedOutputs: (index, request) => {
      const credential = at(index)
      const saved = resuming.get(credential.slot.id)
      if (saved === undefined) return undefined
      return outputsIn(credential.slot, savedReady(saved).env, [
        ...heldValuesOf({ ...credential, request }),
        ...(saved.sourceSecrets ?? []),
      ])
    },
  }
}
