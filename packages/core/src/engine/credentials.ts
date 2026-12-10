/**
 * A session's credential blocks: each one's lifecycle and provider. The
 * engine moves a block between the states of `../credential/lifecycle.ts`;
 * its provider only answers calls.
 *
 * - A block's lifecycle starts, at Detecting, once the session is trusted
 *   and the blocks it waits for are done: not the blocks its detection
 *   sources name, which detection walks. Its provider is opened at the
 *   first call it needs, and only through the trusted session's `Runner`,
 *   so nothing runs before trust.
 * - Detection tries the block's sources in order, each in a provider call
 *   of its own, and takes the first login found (`walk`). A source that
 *   reads a block's outputs is read once that block is done and passed
 *   over once it has failed; until then the block waits for it, Blocked by
 *   it, and takes only CheckAgain, which starts the walk over. A source
 *   whose login the provider refuses is passed over too, and the first
 *   refusal is why the block is signed out if no later source has a login.
 *   A login that lacks what the block requires is passed over as well, for a
 *   later source's that meets it. If none does, the first such login is why
 *   the block is RequirementNotMet, over any refusal. Once the walk ends, a
 *   later run of a source's block changes nothing.
 * - A login detected for a block that pins nothing waits in Found for the
 *   person, as any login would match; one detected for a block that pins
 *   its targets is used with no click if they match. Confirmed, it is
 *   Confirming while the provider checks it. Cancel there starts detection
 *   over, at Detecting, as CheckAgain does: stopping the check can stop a
 *   plugin that held the found login. Ready always means every pinned
 *   level has a target. Whether it is the pin's is the provider's to say,
 *   as it matches a pin its own way (Azure takes a tenant by its domain
 *   and a subscription by its name), so the engine takes the target it
 *   answers and refuses only an answer with none.
 * - A provider's null in an identity's `targets` settles that level, at any
 *   level: the identity has no target there, as an IAM user has no role.
 *   The engine neither lists nor selects it, and a pin on it is a
 *   `pinMismatch` that says the credentials have no such level. For a
 *   level that is not optional it moves the level from `targets` to
 *   `noTarget` in the identity it holds, so no client draws a row for it;
 *   at an optional level a null is the person's choice of none, and stays.
 * - Every move goes through `move`, which refuses one `TRANSITIONS` does
 *   not list and keeps the credential store to its rule: it holds a
 *   block's values exactly while the block is Ready. It redacts the
 *   secrets of the provider's environment, and those the entry point
 *   gives (`CredentialHost.secrets`), from the provider's words in the
 *   state, then cuts them (`providerWordsIn`), so every client gets the
 *   same bounded text with no secret in it.
 * - A person or agent moves the block with an action (`act`). `TAKEN_IN`
 *   says which states take which action; anything else is NotAllowed, and
 *   a method, level or target the state does not offer is NotOffered, which
 *   echoes at most MAX_TYPED_TARGET characters of what the action named.
 * - At a level that takes a typed target (`Level.typed`), an id the level
 *   does not list goes to the provider's `targets` as `typed`, within the
 *   action and bounded as any call: the one target it answers is chosen,
 *   and its error, or any other answer, is a NotOffered with its words,
 *   redacted, cut and marked (`refusedWords`), which leaves the block as
 *   it was. Only the person types: an agent's
 *   id the level does not list is NotOffered, whatever the block's state,
 *   before any call about it. Text over MAX_TYPED_TARGET, or with
 *   a lone surrogate, is refused before any call. A NotOffered for a typed
 *   id never echoes it: it may be a token pasted by mistake. A ChooseTarget
 *   on a Ready block lists the level first, as the picker does, to tell an
 *   id it lists from one typed, and the block stops only once the provider
 *   has answered with a target: then it is ChoosingTarget while the
 *   provider selects, so no run starts with the login it is leaving. A
 *   block that started over while the provider answered takes nothing it
 *   answered: the action is NotAllowed in the state the block is in then.
 * - ChangeTarget{level} takes a Ready block to ChoosingTarget at a level
 *   after sign-in that the block does not pin: the provider lists the
 *   level's targets, the one the block has is `current`, and nothing is
 *   selected until one is chosen. The block is not Ready while it chooses,
 *   so a block that needs its login waits. Cancel, there or at a later
 *   level the choice goes on to, goes back to the Ready it was, with its
 *   values and no call to the provider; Cancel of a first choice signs out.
 *   A level the provider cannot list, for a ChangeTarget or a ChooseTarget
 *   on a Ready block, leaves the block as it was: the action is
 *   ListingFailed, with the provider's words, redacted, cut and marked
 *   (`refusedWords`). A choice the provider refuses, or a next level it cannot list, leaves
 *   the block at the level it was choosing, `lastError` saying why, with
 *   the Ready it was still there for Cancel: unless the provider's `select`
 *   had been called and did not refuse, when the target it holds is not
 *   known and the block is signed out as for any other failed sign-in.
 *   Cancel while the provider selects a choice waits for it, outside the
 *   session's lock, so the block shows the target runs get: it is too
 *   late (NotAllowed, in the state the block is in then) if the choice was
 *   taken.
 * - Switch{level} takes a Ready block to Switching at a level its sign-in
 *   form asks (`Ready.switch`), as GitAuth's host: a login is made at one
 *   target of such a level, so another is a new sign-in, which the person
 *   makes with the form's methods (SignIn). The block keeps the login it
 *   has until the new sign-in is accepted, and so does its provider: the
 *   sign-in runs on a provider of its own (`switchSignIn`), which the block
 *   takes only with the Ready it ends in, so a sign-in that fails, is not
 *   taken (as one that expires within `EXPIRY_WARNING_MILLIS`) or is given
 *   up leaves the block's provider holding the login the block's identity
 *   is for. The block asks again, with why, and goes back to the login it
 *   had, read again, when the person cancels, as ChangeTarget does. It
 *   signs nothing out and drops no saved login while it switches. Once the
 *   new sign-in is accepted the block has it in place of the old one, which
 *   it no longer holds: a login found in the environment, gh or glab is
 *   still there for a detection to find. A SignIn in the form names every
 *   level it asks, or is refused, so no level is left to ask after the
 *   sign-in starts. The block is not Ready meanwhile, so a block that needs
 *   its login waits, and a run that uses it keeps the switch from starting
 *   (`InUse`).
 * - A Ready credential is Expired from `EXPIRY_WARNING_MILLIS` before its
 *   expiry, which withdraws its values. Before then the engine refreshes it
 *   through `env`, and a later expiry keeps it Ready. A run that reads it in
 *   the window fails, and one that sees a later expiry moves it.
 * - A resumed session's block takes back its saved login once, at its
 *   first detection, and only if the block still takes a login from where
 *   it came (`stillTakes`: a method it offers, or a detection source it
 *   still has) and its provider still finds a login in the values its
 *   `env` gave before (`resumed`). It is Ready with no click: the person
 *   signed in or confirmed it before. A check the provider could not make,
 *   for the network or a tool that cannot serve the block
 *   (`leavesLoginUnchecked`), keeps the login as it was saved, with its
 *   identity and values, unless it has expired; a provider that refuses it
 *   drops it, and the block detects anew. A reloaded block's login is
 *   tried the same way.
 * - A provider opens with the CA bundle main hands on
 *   (`SystemTrust.caBundleFile`, none without it), the proxy the settings
 *   hold then, and the environment the entry point has then
 *   (`CredentialHost.environmentNow`: its PATH, for one), and keeps them,
 *   and what it described itself as, while it is open: a change to any
 *   reopens nothing. CheckAgain opens it again in any state but Ready, as
 *   it does from Unavailable.
 * - CheckAgain on a Ready block reads its login's values as a run does and
 *   keeps the block as it is: a login the provider lost is found again in
 *   the values it last had. The block stays Ready with them when that check
 *   cannot be made (`leavesLoginUnchecked`). It is signed out only when the
 *   provider refuses the login, or Expired for one that ended by expiring.
 *   It looks in no source.
 * - CheckAgain reads the system's trust store again first, where the entry
 *   point reads it (`CredentialHost.rereadTrust`), in the call it starts,
 *   then closes the provider: the detection after it opens a new one, with
 *   the CA bundle (`SystemTrust.caBundleFile`) and proxy of that moment, so
 *   a CA certificate installed since the app started is trusted, and which
 *   describes itself anew, so a profile or gcloud configuration added since
 *   the block opened shows in its sign-in form.
 *
 * A provider call that moves the block runs in a fiber of the session's
 * scope, so closing the session stops it, one at a time for each block. It
 * moves the block only if no action has come since it started; an action
 * stops the block's running call first. A call an action waits for, such as
 * a listing, a typed target's check, a sign-out or CheckAgain's read of a
 * Ready block's login, runs in the action's own fiber with the session's
 * lock given up (`CredentialHost.unlocked`), so no other command waits for
 * it. The action takes its answer only if the block is as it was, and a
 * change of target also only if no run started with its login meanwhile.
 */
import type { Duration } from "effect"
import {
  Array as Arr,
  Cause,
  Clock,
  DateTime,
  Effect,
  Exit,
  Fiber,
  Latch,
  Option,
  Record as Rec,
  Redacted,
  Result,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import {
  type BlockId,
  type CredentialBlock,
  CredentialError,
  type CredentialErrorKind,
  type CredentialRequest,
  type DetectSource,
  type LevelLook,
  type MethodLook,
  type OutputDecls,
  reachIdIssue,
  roleEnvName,
  roleKey,
} from "@runbooks/blocks-core/contract"
import {
  confirmsDetected,
  canSignInWith,
  type CredentialAction,
  EXPIRY_WARNING_MILLIS,
  type CredentialState,
  type CredentialStateTag,
  MAX_ROW_NAME,
  type LevelChoice,
  MAX_FORM_TARGETS,
  type MethodLookView,
  type MethodView,
  providerWords,
  type ReachRow,
  shownTargetName,
  signInFixes,
  TRANSITIONS,
  unmetName,
  withWords,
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
} from "../credential/provider.ts"
import { MAX_CHOICES, MAX_SIGN_IN_FIELD, MAX_TYPED_TARGET } from "../credential/provider.ts"
import { CREDENTIAL_CALL_BOUNDS } from "../credential/plugin.ts"
import { stateDirOf } from "../credential/stateDir.ts"
import { cutText } from "../cut-text.ts"
import type { CredentialStore } from "./credentialStore.ts"
import { quoted, type RoleRead } from "./roleIds.ts"
import type { SavedCredential } from "./sessionStore.ts"
import type { CredentialHandle } from "./env.ts"
import { said } from "../domain/boilerplate/said.ts"
import { namedWord } from "../domain/exec/blockEnv.ts"
import { redactSecrets, secretValues } from "../domain/vcs/redact.ts"
import { LONE_SURROGATE, markedInvisible } from "../document/invisible.ts"
import { blockMarkdownTree, textTree } from "../document/markdown.ts"
import type { TreeNode } from "../document/tree.ts"
import { bugInRunbooks, bugInRunbooksError } from "../errors/bug.ts"
import { characterCount } from "../services/ProcessSpawner.ts"
import { type Held, hold, redacted } from "./held.ts"
import type { ActResult, EngineEvent, Origin } from "./protocol.ts"

/** Starting a plugin's binary and checking its hash, on top of what the credential client may take. */
const START_MARGIN_MILLIS = 10_000
/**
 * How long the engine waits on one provider call that is not a sign-in:
 * longer than a plugin may take through the credential client, starting
 * again included, so the plugin's own `timedOut` reaches the person first.
 */
export const PROVIDER_CALL_TIMEOUT_MILLIS = CREDENTIAL_CALL_BOUNDS.call + START_MARGIN_MILLIS
/** How long a sign-in may wait on the person, on the same terms. */
export const SIGN_IN_TIMEOUT_MILLIS = CREDENTIAL_CALL_BOUNDS.signIn + START_MARGIN_MILLIS
/**
 * The longest an expiry watch sleeps before it reads the clock again.
 * Timers stop while the machine sleeps, so a watch that slept until the
 * warning window in one go would show Ready past expiry after a wake-up.
 */
const EXPIRY_CHECK_MILLIS = 60_000

/**
 * A credential block with no configuration errors. The request its props
 * make, filled, is the session's to give when its lifecycle starts
 * (`Credentials.enter`): it changes as the values they read do.
 */
export interface CredentialSlot {
  readonly index: number
  readonly id: BlockId
  /** `any` as in `AnyBlock`: its own props, and the props it shows, which no other type admits. */
  readonly block: CredentialBlock<any>
  /** The outputs the block declares, from its props as written. */
  readonly outputs: OutputDecls<string>
}

/** The settings a provider opens with that are the machine's, not the block's. */
export type ProviderNetwork = Pick<ProviderConfig, "caBundleFile" | "proxy">

/** Opens a block's provider by its registry name: the trusted session's runner does it. */
export type OpenProvider = (
  provider: string,
  config: ProviderConfig,
) => Effect.Effect<CredentialProvider, CredentialError, Scope.Scope>

/**
 * Where the block an `outputs` detection source names stands: done, with
 * its outputs; failed; or neither yet, as one that has not run, is running
 * or never runs.
 */
export type SourceRun =
  | { readonly _tag: "Done"; readonly outputs: ReadonlyMap<string, Held<string>> }
  | { readonly _tag: "Failed" }
  | { readonly _tag: "Pending" }

/** What the credential blocks need from their session. */
export interface CredentialHost {
  /** The session's one mutation path: applies `change` and logs what it emits, in one step. */
  readonly update: <A>(change: (emit: (event: EngineEvent) => void) => A) => Effect.Effect<A>
  /** Where the block an `outputs` detection source names stands now. */
  readonly sourceRun: (block: BlockId) => SourceRun
  /** Where that block stands once it is done or has failed. */
  readonly sourceEnded: (
    block: BlockId,
  ) => Effect.Effect<Exclude<SourceRun, { readonly _tag: "Pending" }>>
  /** Holds each block's provider and calls; closing it, when the session closes, ends them. */
  readonly scope: Scope.Scope
  /** The session's folder of provider state: each block's provider keeps its files in `<it>/<block>`. */
  readonly stateFolder: string
  /**
   * What a provider runs with, for a block that declares `envNames`
   * (`providerEnvironment`), as the engine started. The secrets in it are
   * what the provider's words are redacted against: the entry point's live
   * variables (PATH, the CA bundle's) are no secrets, so they change none.
   */
  readonly environment: (envNames: ReadonlyArray<string>) => ProviderConfig["environment"]
  /** `environment` with the entry point's live variables over it, read as a provider opens. */
  readonly environmentNow: (
    envNames: ReadonlyArray<string>,
  ) => Effect.Effect<ProviderConfig["environment"]>
  /** Values taken out of every provider's words, beside the secrets of the environment it runs with (`EngineOptions.secrets`). */
  readonly secrets: ReadonlyArray<Redacted.Redacted<string>>
  readonly store: CredentialStore
  /** The CA bundle and proxy a provider opens with now: main's file of what it trusts, and the settings' proxy. */
  readonly network: Effect.Effect<ProviderNetwork>
  /**
   * Reads the system's trust store again, on CheckAgain (`SystemTrust`):
   * nothing where the entry point gives none. It never fails: a read that
   * failed left trust as it was.
   */
  readonly rereadTrust: Effect.Effect<void>
  /** A resumed session's saved logins, by block. */
  readonly resuming: ReadonlyMap<BlockId, SavedCredential>
  /**
   * What each role the block lists (`Reach`) names now, in its order: none
   * for a block that lists none.
   */
  readonly roles: (block: BlockId) => ReadonlyArray<RoleRead>
  /**
   * Runs `work` with the session's lock given up, and takes it back before
   * it returns: a call that waits on the provider does not hold the other
   * commands. What the caller read of the block before is read again after
   * (`movedSince`).
   */
  readonly unlocked: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>
  /** Each running task that takes the login of the credential block `block` (its env or git credential), in the runbook's order. */
  readonly usersOf: (block: BlockId) => ReadonlyArray<BlockId>
  /** Whether the session is closing or closed: nothing a call answered then is taken. */
  readonly closing: () => boolean
}

/** A sign-in method's fields as a client sends them: every one redacted. */
type Fields = { readonly [name: string]: Redacted.Redacted<string> }

/** What a check last said of one role's target. */
interface Answer {
  readonly id: string
  readonly status: ReachStatus
  readonly name?: string
  readonly message?: string
}

/** The targets of one block's roles a check is to ask the provider about. */
export interface Asked {
  readonly index: number
  readonly targets: ReadonlyArray<{ readonly role: string; readonly id: string }>
}

type Ready = Extract<CredentialState, { readonly _tag: "Ready" }>
type SigningInTo = Extract<CredentialState, { readonly _tag: "SigningInTo" }>
type SigningIn = Extract<CredentialState, { readonly _tag: "SigningIn" }>
type ChoosingTarget = Extract<CredentialState, { readonly _tag: "ChoosingTarget" }>
type Found = Extract<CredentialState, { readonly _tag: "Found" }>

/**
 * The provider a login was made or found on, which the block has from the
 * move on, in place of the one it had: a switch's sign-in (`switchSignIn`),
 * or a login found at the targets the person picked (`lookAt`).
 */
interface Adopts {
  readonly adopt?: Opened
}

/**
 * A move to a state. One to Ready carries the values the block's provider
 * gave for it, which the store takes; one to ChoosingTarget, what choosing
 * goes on to, which no view shows.
 */
type Move =
  | (ToReady & Adopts)
  | (Found & Adopts)
  | (ChoosingTarget & { readonly toward: Choosing })
  | Exclude<CredentialState, Ready | ChoosingTarget | Found>

type ToReady = Ready & { readonly env: CredentialEnv }

/**
 * What looking for a block's login again, in the values its provider gave,
 * came to: the login, found; a provider that refuses it, or finds none; or
 * a check that was not made (`leavesLoginUnchecked`).
 */
type Checked =
  | { readonly _tag: "Found"; readonly ready: ToReady }
  | { readonly _tag: "Refused" }
  | { readonly _tag: "Unchecked" }

interface Opened {
  readonly provider: CredentialProvider
  readonly info: ProviderInfo
  readonly methods: ReadonlyArray<MethodView>
  /** Holds the provider; closing it closes the provider and signs nothing out. */
  readonly scope: Scope.Closeable
}

/** What a ChoosingTarget is on its way to: a sign-in held until the levels before it are chosen, or Ready. */
type Choosing =
  | { readonly _tag: "SignIn"; readonly method: string; readonly fields: Fields }
  | {
      readonly _tag: "Accept"
      readonly source: string
      /** The Ready block a change of its target started from. Absent for a first choice. */
      readonly from?: ToReady
    }

interface Credential {
  /**
   * Its block as it was made. A reload keeps it only for a block whose
   * props are as they were but its cosmetic ones, which change no output,
   * so its outputs still hold; its index may be its old one, which
   * nothing here reads.
   */
  readonly slot: CredentialSlot
  /** The request its lifecycle started with: none until it starts. */
  readonly request: CredentialRequest | undefined
  /** None until its lifecycle starts. */
  state: CredentialState | undefined
  opened: Option.Option<Opened>
  /** The provider call running for it, if any. */
  call: Fiber.Fiber<void> | undefined
  /** Bumped by each action. A call records its result only if no action came after it started. */
  turn: number
  /** What the ChoosingTarget the block is in goes on to. */
  choosing: Option.Option<Choosing>
  /**
   * While it signs in to one more target, or switches (Switching, and the
   * SigningIn it goes on to): the Ready block that started from, which
   * giving it up goes back to. None for a block whose first sign-in it is.
   * Any other move of the block drops it.
   */
  returnTo: ToReady | undefined
  /**
   * The target a choice waits on that the provider asked for again after a
   * sign-in to it finished, and how many times in a row. Any other action
   * drops it.
   */
  again: { readonly level: string; readonly id: string; readonly times: number } | undefined
  /**
   * The provider's `select` has answered for the call running, so the
   * target it holds may no longer be the one the block's state shows.
   * Reset when a call starts to take an identity (`accept`).
   */
  switched: boolean
  /**
   * Closed from the moment `start` runs a call that moves the block until
   * its end is recorded (or the call is interrupted): open while none is.
   */
  settled: Latch.Latch
  /** Opened by the block's next move, so a watch waiting on its expiry looks again. */
  moved: Latch.Latch
  /** The block a detection source names that detection waits for, while it waits. */
  waiting: BlockId | undefined
  /**
   * What a check last said of each role's target, by `roleKey`: it holds
   * for the id it was asked about only. Kept while the block is Ready,
   * choosing a target or signing in to one; any other move of the block
   * drops them, and `epoch` moves on so a check in flight records nothing.
   */
  readonly answers: Map<string, Answer>
  epoch: number
  /** The targets a check is asking about now, by `roleKey` and id: no other check asks for them. */
  readonly asking: Set<string>
  /**
   * Every target is to be asked about again, once the block is Ready: a
   * login to one tenant can change what the others answer. Each row keeps
   * its last answer until the new one comes.
   */
  askAll: boolean
  /** One check at a time. */
  readonly checks: Semaphore.Semaphore
  /** The levels its sign-in form asks, as its last detection listed them (`choicesOf`). */
  choices: ReadonlyArray<LevelChoice>
  /**
   * The levels the form of a switch asks, as the switch listed them, and
   * the target the login has at each marked: what Switching shows, and
   * what its sign-in chooses from. Read only while `returnTo` is set by a switch.
   */
  switchChoices: ReadonlyArray<LevelChoice>
  /**
   * Providers opened for the block that it holds none of, to close once the
   * call that opened them ends: the one a switch's sign-in runs on until the
   * block takes it, and the one it had before, once it does.
   */
  spare: Array<Opened>
  /**
   * A lookup at the targets a person picked (`lookAt`) is running, on a
   * provider of its own. An error from it, even one that means a provider
   * cannot serve, leaves the block signed out on the provider it has.
   */
  looking: boolean
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/**
 * The provider's methods the block offers: those its request names, in its
 * order, each once, or every one, in the provider's order, when it names
 * none. A name the provider does not describe offers nothing here: opening
 * the provider refused it (`methodsDescribed`).
 */
const offeredOf = (info: ProviderInfo, request: CredentialRequest): ReadonlyArray<Method> =>
  Option.match(request.methods, {
    onNone: () => info.methods,
    onSome: (names) =>
      Arr.dedupe(names).flatMap((name) => info.methods.filter((method) => method.name === name)),
  })

/**
 * A block's markdown as the window walks it: the block's own words, as a
 * tree, or as their text where they are longer than `MAX_BLOCK_MARKDOWN_CHARS`
 * or nest deeper than a runbook may.
 */
const treeOf = (markdown: string): TreeNode => blockMarkdownTree(markdown) ?? textTree(markdown)

/**
 * A method's look as the view draws it, its markdown parsed, for the fields
 * the method has: a picker or a Browse… for a field the provider gives its
 * own `choices` or keeps secret is left out, and a Browse… for one that has
 * a picker.
 */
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

/**
 * A level's look as the view draws it, its markdown parsed: its typed
 * field only at a level that takes a typed target.
 */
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

/** What a SignIn chooses at the levels its form asks: the targets picked from the listing, and the text typed, by level. */
type FormPicks = Pick<Extract<CredentialAction, { readonly _tag: "SignIn" }>, "targets" | "typed">

/**
 * The first MAX_FORM_TARGETS of a level's targets, the one the provider
 * marks as the default in the place of the last if it is past them, and
 * how many were left out, when any were: what a form lists
 * (`LevelChoice`).
 */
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

/**
 * `choice` with the target `identity` has at its level added, first, when
 * the listing lacks it, as a host the person typed that the CLIs don't
 * list: the form of a block that switches offers it, and takes it. The
 * listing keeps to `MAX_FORM_TARGETS`, counting what it leaves out.
 */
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

/**
 * `choice` with the target `identity` has at its level marked as the one a
 * form starts on, and no other: where a block that switches starts.
 */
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

/**
 * The levels the sign-in form asks (`CredentialRequest.levelLooks`): each
 * chosen before sign-in that the block gives a look for and doesn't pin,
 * and whose every earlier level it pins, so its targets can be listed now.
 * A Ready block that switches also has an earlier level fixed by the login
 * it has, as GitAuth's provider (`fixed`): the form asks the levels after it.
 */
const formLevels = (levels: ReadonlyArray<Level>, request: CredentialRequest, fixed: Chosen = {}) =>
  levels.flatMap((level, index) => {
    const look =
      request.levelLooks !== undefined && Object.hasOwn(request.levelLooks, level.name)
        ? request.levelLooks[level.name]
        : undefined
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

/**
 * The target a Ready block's login has at each level chosen before sign-in
 * that its request doesn't pin: where the login was made, and what a
 * switch keeps while the person signs in at another target of a later level.
 */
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

/**
 * The level a Ready block switches, and the levels its login fixes before
 * it: the first level its sign-in form asks, under the levels `identity`
 * has chosen before sign-in that the request doesn't pin (`loginAt`), when
 * every other level chosen before sign-in is pinned or one the login fixes
 * before it, so a sign-in from the form needs no other choice. None when
 * the block asks no level, as one that pins its host, or a level depends on
 * the one the person would change.
 */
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
  // A level chosen after sign-in that the block doesn't pin would be asked once the new login is
  // made, with no login of the old one's to go back to: such a block has none to switch.
  const covered = levels.every((level, index) =>
    level.chosen === "afterSignIn"
      ? Object.hasOwn(request.pins, level.name)
      : Object.hasOwn(request.pins, level.name) ||
        (index < at ? fixed[level.name] !== undefined : index === at),
  )
  return covered ? { asked: [first], fixed } : none
}

/**
 * Whether the block gives `method` a field of its own: a value for one of
 * its fields that not every method of the provider has. A field every
 * method takes, such as a Default Region, sets the sign-in up for none.
 */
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

/**
 * The sign-in methods the block offers, as the view draws them: the block's
 * defaults filled in, never a secret field's, and its look. A method its
 * provider marks `notConfigured` carries no note of it when the block gives
 * it a field of its own: the provider judges it by the environment alone,
 * and the block sets it up. Any other reason stands.
 */
const methodViews = (info: ProviderInfo, request: CredentialRequest): ReadonlyArray<MethodView> =>
  offeredOf(info, request).map((method) => {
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
    return {
      ...usable,
      ...(stands ? { unavailable } : {}),
      defaults: Object.fromEntries(Object.entries(given ?? {}).filter(([name]) => shown.has(name))),
      ...(look === undefined ? {} : { look: lookView(look, method) }),
    }
  })

/**
 * `methods` with the field the block names for the level of the target the
 * provider says the person must sign in to (`CredentialRequest.levelFields`)
 * filled in with its id, in each method that has it, in place of the block's
 * own default. A secret field is left alone: a view shows none. So is the
 * field of a level the block pins: the pin may name the target another way
 * than its id, such as a tenant by its domain, and a field that names it by
 * its id is a different pin to the provider.
 */
const withTargetFilled = (
  methods: ReadonlyArray<MethodView>,
  request: CredentialRequest,
  error: CredentialError | undefined,
): ReadonlyArray<MethodView> => {
  const interaction = error?.kind === "interactionRequired" ? error.interaction : undefined
  const field =
    interaction === undefined ||
    request.levelFields === undefined ||
    !Object.hasOwn(request.levelFields, interaction.level) ||
    Object.hasOwn(request.pins, interaction.level)
      ? undefined
      : request.levelFields[interaction.level]
  if (interaction === undefined || field === undefined) return methods
  return methods.map((method) =>
    method.fields.some((each) => each.name === field && !each.secret)
      ? { ...method, defaults: { ...method.defaults, [field]: interaction.id } }
      : method,
  )
}

/** The most fields `fieldsTooLong` names; it counts the rest. */
const MAX_NAMED_FIELDS = 5

/**
 * Why a sign-in's fields go to no provider: each of `fields` that holds more
 * than MAX_SIGN_IN_FIELD characters, by the label the form shows, cut as a
 * name is (`said`), with its length, and the limit. At most
 * MAX_NAMED_FIELDS are named, in the order they came, then how many more.
 * A provider's label may be any text, and a message is cut at
 * MAX_PROVIDER_WORDS: the limit comes after the labels, so each label is cut
 * as a name is (`said`: at most SAID_CHARS characters once each invisible
 * one is written as its code point), and five of them with their lengths
 * stay far inside the message with the limit after them. Never the text of a
 * field: it may be a secret.
 */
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

/**
 * A sign-in's fields: the block's defaults for the method's fields, those of
 * a secret field too, which no view shows and only a sign-in carries, then
 * what the client sent.
 */
const signInFields = (method: MethodView, request: CredentialRequest, given: Fields): Fields => {
  const defaults = Object.hasOwn(request.methodDefaults, method.name)
    ? request.methodDefaults[method.name]
    : undefined
  return {
    ...Object.fromEntries(
      Object.entries(defaults ?? {})
        .filter(([name]) => method.fields.some((field) => field.name === name))
        .map(([name, value]) => [name, Redacted.make(value)]),
    ),
    ...given,
  }
}

/** The methods a sign-in may use (`canSignInWith`). */
const available = (methods: ReadonlyArray<MethodView>): ReadonlyArray<MethodView> =>
  methods.filter(canSignInWith)

/** A sign-in that has shown nothing yet. */
const signingIn = (method: string): SigningIn => ({ _tag: "SigningIn", method, waiting: false })

/** Whether an error means the provider cannot serve the block at all, so trying again needs it reopened. */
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

/**
 * Whether an error from the check of a login the block held says nothing of
 * the login: the network or a time limit stopped it, or the provider cannot
 * serve the block now. The block keeps the login it had then (`Checked`). Any
 * other kind refuses the login, or fails in a way that does not say it is
 * still there, and the login is dropped.
 */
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

/**
 * `identity` as the engine holds it and every client gets it: a provider's
 * null at a level that is not optional settles it, with no target, and moves
 * from `targets` to `noTarget`, so a card draws no row for the level. A
 * null at an optional level is the person's choice of none, and stays.
 */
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

/** The target `identity` has at `level`: null if it has none there, settled; undefined if not chosen yet. */
const targetAt = (identity: Identity, level: string): Target | null | undefined =>
  identity.noTarget?.includes(level) === true ? null : identity.targets[level]

/**
 * The pinned levels `identity` has no target at. A target at a pinned level
 * meets its pin whatever its id: the provider is given the pins and refuses
 * a login that does not meet them, matching each its own way, as Azure takes
 * a tenant by its domain or its id in either case and a subscription by its
 * name. The engine cannot resolve a domain or a name to an id, so it takes
 * what the provider answered and refuses only an answer with no target.
 */
const unmetPins = (pins: CredentialRequest["pins"], identity: Identity) =>
  Object.entries(pins).filter(([level]) => (targetAt(identity, level) ?? null) === null)

/** A pin at a level the login has no target at says so: these credentials have no such level. */
const pinMismatch = (unmet: ReadonlyArray<readonly [string, string]>, identity: Identity) =>
  new CredentialError({
    kind: "pinMismatch",
    message: unmet
      .map(([level, pin]) =>
        identity.noTarget?.includes(level) === true
          ? `The block pins ${level} ${pin}; these credentials have no ${level} level (${identity.principal}).`
          : `The block pins ${level} ${pin}; ${identity.principal} is at no ${level}.`,
      )
      .join(" "),
  })

/**
 * Whether `now` is `state`, or a Ready of the same login: a row of a Ready
 * block's roles changes its state's object, not its login.
 */
const sameState = (now: CredentialState | undefined, state: CredentialState): boolean =>
  now === state ||
  (now?._tag === "Ready" &&
    state._tag === "Ready" &&
    now.identity === state.identity &&
    now.source === state.source)

/** The states a block keeps what a check said of its roles' targets in: the login is the same. */
const KEEPS_ANSWERS: ReadonlyArray<CredentialStateTag> = ["Ready", "ChoosingTarget", "SigningInTo"]

/** A row a sign-in may fix (`signInFixes`): it has an id, and a status a check answered. */
type Fixable = ReachRow & { readonly id: string; readonly status: ReachStatus }

const isFixable = (row: ReachRow): row is Fixable => row.id !== undefined && signInFixes(row.status)

/** What a role's check is asking about: its key and the id. */
const askKey = (role: string, id: string): string => `${roleKey(role)} ${id}`

/** Text with something in it, trimmed, or undefined. */
const present = (text: string | undefined): string | undefined => {
  const trimmed = text?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

/**
 * Fails when the block lists roles and the provider does not check targets
 * at their level: the block was written for another version of the
 * provider.
 */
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

/** The target chosen at each level, by level name: null where the level has none. */
type Chosen = Readonly<Record<string, Target | null>>

/** A level's target id: null for none, undefined for a level not chosen. */
const idOf = (target: Target | null | undefined): string | null | undefined =>
  target === null ? null : target?.id

const idsOf = (chosen: Chosen): Record<string, string | null> =>
  Object.fromEntries(
    Object.entries(chosen).map(([level, target]) => [level, target === null ? null : target.id]),
  )

/** The targets a CheckAgain picks, by level: none when it names none, as an empty `targets` does. */
const pickedIn = (
  action: Extract<CredentialAction, { readonly _tag: "CheckAgain" }>,
): Readonly<Record<string, string>> | undefined =>
  action.targets === undefined || Object.keys(action.targets).length === 0
    ? undefined
    : action.targets

/** The levels chosen before sign-in, as the sign-in's pins. A level with no target pins nothing. */
const pinsOf = (chosen: Chosen): Record<string, string> =>
  Object.fromEntries(
    Object.entries(chosen).flatMap(([level, target]) =>
      target === null ? [] : [[level, target.id] as const],
    ),
  )

/**
 * The id chosen or pinned at the level before `level`, whose targets
 * `level`'s are listed under. A level after one with no target has no parent.
 */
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

/** The first level chosen at `when` that is neither chosen yet nor pinned. */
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

/**
 * The id `identity` has at `level`, null if it has none there at an optional
 * level, when the levels before it in `chosen` are as `identity` has them;
 * undefined if one is another target, or `identity` has none at `level`.
 */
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

/** The targets `identity` has at the levels before `level`, which changing the target at `level` keeps. */
const targetsBefore = (levels: ReadonlyArray<Level>, level: Level, identity: Identity): Chosen =>
  Object.fromEntries(
    levels.slice(0, levels.indexOf(level)).flatMap((earlier) => {
      const target = identity.targets[earlier.name]
      return target === undefined ? [] : [[earlier.name, target] as const]
    }),
  )

/** Why `text` typed at `level` goes to no provider: over the wire's limit, or not text. */
function typedTextIssue(level: Level, text: string): string | undefined {
  if (characterCount(text) > MAX_TYPED_TARGET)
    return `What is typed for ${level.label} is at most ${MAX_TYPED_TARGET} characters.`
  if (LONE_SURROGATE.test(text))
    return `What is typed for ${level.label} holds a broken character: type it again.`
  return undefined
}

/**
 * The states that take each action. An action's fields are checked after,
 * against what the state offers. CheckAgain also needs detection sources,
 * except from Unavailable, and from Ready, which looks in no source. It
 * opens the provider again from any other state that takes it, which
 * describes it anew.
 */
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
  request: CredentialRequest,
) {
  if (!TAKEN_IN[action].includes(state._tag)) return false
  return (
    action !== "CheckAgain" ||
    state._tag === "Unavailable" ||
    state._tag === "Ready" ||
    request.detect.length > 0
  )
}

/**
 * Fails when the provider may set a name its block declares neither in
 * `envNames` nor as an output. The base environment strips only
 * `envNames`, so the machine's own value of such a name would reach runs
 * that do not name the block; and a run the provider gave it would not
 * start. The block was written for another version of the provider.
 */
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

/**
 * Fails when the block's look lists more than MAX_CHOICES choices in a
 * field's picker, naming each such field: the view could not carry the
 * list, so the block would never show its sign-in methods.
 */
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

/**
 * Fails when the block offers a sign-in method its provider does not
 * describe: the block was written for another version of the provider.
 */
const methodsDescribed = (info: ProviderInfo, request: CredentialRequest, slot: CredentialSlot) => {
  const unknown = Option.match(request.methods, {
    onNone: () => [],
    onSome: (names) =>
      Arr.dedupe(names).filter((name) => !info.methods.some((method) => method.name === name)),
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

/**
 * Whether the block still takes a login from `source`, where a login it
 * held came from: a sign-in method it offers, or one of its detection
 * sources (`env` for an env source of any prefix, a source the provider
 * names by its name, a block's outputs by the block's id).
 */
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

/**
 * A provider's words as every client gets them. `secrets`, and each token
 * `redactSecrets` knows, are redacted: a provider may quote a value of
 * the environment it runs with, which the credential client does not know
 * is a secret, and a run's CI log or an agent's transcript may be public.
 * Then they are cut to MAX_PROVIDER_WORDS (`providerWords`), after the
 * redaction so no part of a secret is left at the cut: a plugin's line
 * may be a megabyte.
 */
const shownWords = (text: string, secrets: ReadonlyArray<string>): string =>
  providerWords(redactSecrets(text, secrets))

/**
 * A provider's error as a NotOffered's message: its words as every client
 * gets them (`shownWords`), each invisible character marked, since an
 * agent gets the action's answer as it is.
 */
const refusedWords = (text: string, secrets: ReadonlyArray<string>): string =>
  markedInvisible(shownWords(text, secrets))

/** The most names of what a login lacks that a block's state keeps; the rest are counted. */
export const MAX_UNMET_NAMES = 20

type Unmet = NonNullable<CredentialError["unmet"]>

/** What a login lacks as a client gets it: the scopes and roles named, and how many more (`unmetMore`). */
type Lacks = Pick<CredentialError, "unmetMore"> & { readonly unmet: Unmet }

/**
 * What a login lacks as every client gets it: at most MAX_UNMET_NAMES
 * scopes and roles, the rest counted in `unmetMore`, each name redacted of
 * `secrets` and cut (`unmetName`). The names come from the provider, and
 * from the author's `scopes` or `requiredRoles`: one name a megabyte long,
 * or many, would make a block's state, and an agent's `get_block`, too
 * large. Only the names a client shows are kept.
 */
const shownUnmet = (all: Unmet, secrets: ReadonlyArray<string>): Lacks => {
  const name = (text: string) => unmetName(redactSecrets(text, secrets))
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

/** `error` with the provider's words in it as every client gets them (`shownWords`, `shownUnmet`). */
const shownError = (error: CredentialError, secrets: ReadonlyArray<string>): CredentialError =>
  withWords(error, {
    message: shownWords(error.message, secrets),
    ...(error.unmet === undefined ? {} : shownUnmet(error.unmet, secrets)),
    ...(error.interaction?.name === undefined
      ? {}
      : {
          interaction: {
            ...error.interaction,
            name: shownTargetName(redactSecrets(error.interaction.name, secrets)),
          },
        }),
  })

/**
 * `next` with the provider's words in it as every client gets them
 * (`shownWords`): each error's message and a RequirementNotMet's, and each
 * method's reason it can't be used. A block's state and its status each
 * carry them.
 */
function providerWordsIn(next: Move, secrets: ReadonlyArray<string>): Move {
  const words = (text: string) => shownWords(text, secrets)
  const errorShown = (error: CredentialError) => shownError(error, secrets)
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
        ...shownUnmet(next.unmet, secrets),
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

/** The error a call that stopped with `cause` ended with: a defect is the provider's failure. */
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

/** When a credential expires: its values' expiry, or its identity's when they give none. */
const expiryOf = (identity: Identity, env: CredentialEnv): Option.Option<DateTime.Utc> =>
  Option.orElse(env.expiresAt, () => Option.fromUndefinedOr(identity.expiresAt))

/** Whether a credential that expires at `expiry` is within the warning window at `now`, or past it. */
const isExpiring = (expiry: Option.Option<DateTime.Utc>, now: number): boolean =>
  Option.isSome(expiry) && DateTime.toEpochMillis(expiry.value) - now <= EXPIRY_WARNING_MILLIS

/** The identity, showing when the credential expires. */
const withExpiry = (identity: Identity, expiry: Option.Option<DateTime.Utc>): Identity =>
  Option.match(expiry, {
    onNone: () => identity,
    onSome: (expiresAt) => ({ ...identity, expiresAt }),
  })

const sameExpiry = (a: Identity, b: Identity): boolean =>
  a.expiresAt === undefined || b.expiresAt === undefined
    ? a.expiresAt === b.expiresAt
    : DateTime.toEpochMillis(a.expiresAt) === DateTime.toEpochMillis(b.expiresAt)

/**
 * A Ready block's login as it is saved: the provider it named, where the
 * login came from, its targets and what `env` gave. A resumed session's
 * provider finds the login again in it (`resumed`).
 */
export const savedLoginOf = (
  slot: CredentialSlot,
  state: Ready,
  env: CredentialEnv,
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
})

/** The block's login as it was saved, which its provider could not check: what it is Ready with, as it was. */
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

/** Why a block asks for its choice again after a sign-in to one more target left the provider with none. */
const CHOICE_GONE = "What you had chosen is gone from the sign-in: choose again."

/** What a choice adds to the provider's words when it asks for the target again after the sign-in to it finished twice. */
const SIGNED_IN_ALREADY = "The sign-in to it finished, and the plugin asks for it again."

/** What a block's `env` gave, as a detection source for the provider to find its login in again. */
const valuesOf = (env: CredentialEnv): { readonly [name: string]: SourceValue } =>
  Object.fromEntries(
    env.values.map(({ name, value, sensitive }) => [name, { value, secret: sensitive }]),
  )

const expiringError = (block: BlockId) =>
  new CredentialError({
    kind: "expired",
    message: `${block}'s credential expires within ${EXPIRY_WARNING_MILLIS / 60_000} minutes, so it was not used.`,
  })

// ---------------------------------------------------------------------------
// The blocks
// ---------------------------------------------------------------------------

export interface Credentials {
  /** The block's state, or none until its lifecycle starts. */
  readonly stateOf: (index: number) => CredentialState | undefined
  /** The block a detection source names that the block's detection waits for, while it waits. */
  readonly waitingFor: (index: number) => BlockId | undefined
  /**
   * Starts, at Detecting, the lifecycle of each block that has none yet and
   * that `startWith` gives a request, with that request, in the caller's
   * step. `begin` then opens their providers.
   */
  readonly enter: (
    startWith: (index: number) => CredentialRequest | undefined,
    emit: (event: EngineEvent) => void,
  ) => ReadonlyArray<number>
  /** The request the block's lifecycle started with, or none before it starts. */
  readonly requestOf: (index: number) => CredentialRequest | undefined
  /**
   * Starts the block over, in the caller's step, as `reload` starts over a
   * block it does not keep: nothing it was doing moves it again, its
   * outputs go, its Ready login is tried again at its first detection, and
   * it has no state until `enter` starts it. Returns what closes its
   * provider, which signs nothing out, for the caller to run before it
   * starts again: its state folder is the same.
   */
  readonly restart: (index: number) => Effect.Effect<void>
  readonly begin: (started: ReadonlyArray<number>, open: OpenProvider) => Effect.Effect<void>
  /**
   * What `act` would refuse `action` from a caller of `origin` with now,
   * before it moves the block: undefined if it takes it.
   */
  readonly refusal: (
    index: number,
    action: CredentialAction,
    origin: Origin,
  ) => ActResult | undefined
  /**
   * Takes an action from a client, a caller of `origin`. Holds the session
   * lock, but for a call it waits for that `CredentialHost.unlocked` lets
   * go of: a listing, a typed target's check, a sign-out.
   */
  readonly act: (
    index: number,
    action: CredentialAction,
    open: OpenProvider,
    origin: Origin,
  ) => Effect.Effect<ActResult>
  /**
   * The actions the block's state takes now, in `TAKEN_IN`'s order: an
   * action left out, `refusalOf` refuses as NotAllowed. One listed can
   * still be refused after, as NotOffered where the block offers no such
   * level, method or target. Waiting for a source's block, CheckAgain alone.
   */
  readonly taken: (index: number) => ReadonlyArray<CredentialAction["_tag"]>
  /** What a run that names the block in `envFrom` gets its variables through. */
  readonly handle: (index: number) => CredentialHandle
  /** The block's outputs, from the values its provider gave, while it is Ready. */
  readonly outputs: (index: number) => ReadonlyMap<string, Held<string>> | undefined
  /**
   * Takes `next`, the credential blocks of the document the session
   * reloaded, in the caller's step. Each block in `kept` stays as it was,
   * at its new place, its provider open and its login held. Every other
   * block of the old document stops, and nothing it was doing moves it
   * again. One the document still has starts over, with no state, and its
   * login is tried again at its first detection, as a resumed session's is
   * (`resumed`); a login kept so for a block the document no longer has
   * goes. Returns what closes the stopped blocks' providers, which
   * signs nothing out, for the caller to run before any block starts again.
   */
  readonly reload: (
    next: ReadonlyArray<CredentialSlot>,
    kept: ReadonlySet<BlockId>,
  ) => Effect.Effect<void>
  /** How many entries each store of per-block state holds, by its name (`SessionWork.reloaded`). */
  readonly storeSizes: () => Readonly<Record<string, number>>
  /**
   * Brings the rows of each Ready block that lists roles up to date, in the
   * caller's step (`ReachRow`), and returns the targets to ask the provider
   * about, which `check` then does. With `ask` false it returns none and
   * marks none as asked, so the step that next calls it with `ask` true
   * returns them.
   */
  readonly syncRows: (emit: (event: EngineEvent) => void, ask: boolean) => ReadonlyArray<Asked>
  /** Asks the provider about each target of `asked`, one check at a time, in fibers of the session's scope. */
  readonly check: (asked: ReadonlyArray<Asked>) => Effect.Effect<void>
  /**
   * The variable of each role the block lists (`Reach`) and the id of its
   * target, empty for a role not needed or not known yet.
   */
  readonly roleEnv: (index: number) => ReadonlyMap<string, string>
  /**
   * Asks the provider now about the targets of the roles `roles` names (the
   * names a task writes) of a Ready block, whatever it last said, and
   * keeps the answers for the rows. Nothing for a block that is not Ready,
   * or a role whose id is not known.
   */
  readonly recheck: (index: number, roles: ReadonlyArray<string>) => Effect.Effect<void>
}

export function makeCredentials(
  first: ReadonlyArray<CredentialSlot>,
  host: CredentialHost,
): Credentials {
  /** The session's credential blocks: its document's, until it reloads. */
  let slots = first
  const fresh = (slot: CredentialSlot, request?: CredentialRequest): Credential => ({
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
    epoch: 0,
    asking: new Set(),
    askAll: false,
    checks: Semaphore.makeUnsafe(1),
    choices: [],
    switchChoices: [],
    spare: [],
    looking: false,
  })
  const credentials = new Map<number, Credential>(slots.map((slot) => [slot.index, fresh(slot)]))
  const at = (index: number): Credential => {
    const credential = credentials.get(index)
    // The session asks only of the blocks it made a slot for.
    if (credential === undefined)
      throw bugInRunbooksError(`the block at place ${index} is not a credential block`)
    return credential
  }
  /** The request the block's lifecycle started with: every call is made in a state, so after it started. */
  const requestOf = (credential: Credential): CredentialRequest => {
    if (credential.request === undefined)
      throw bugInRunbooksError(
        `${credential.slot.id} has no request: its lifecycle has not started`,
      )
    return credential.request
  }

  /**
   * The values taken out of the block's provider's words: those of secrets'
   * names (`secretValues`) in the environment the provider runs with, and
   * the entry point's (`CredentialHost.secrets`).
   */
  const secretsOf = (credential: Credential): ReadonlyArray<string> => [
    ...secretValues(
      Object.fromEntries(
        Array.from(host.environment(credential.slot.block.envNames), ([name, value]) => [
          name,
          Redacted.value(value),
        ]),
      ),
    ),
    ...host.secrets.map((secret) => Redacted.value(secret)),
  ]

  /**
   * Whether the request fixes the target `identity`'s login has at `level`
   * (`changeFixedFor`): the view offers no change of it, and the engine
   * takes none.
   */
  const changeFixed = (request: CredentialRequest, level: string, identity: Identity): boolean => {
    const fixed = request.changeFixedFor
    return (
      fixed !== undefined &&
      Object.hasOwn(fixed, level) &&
      fixed[level]?.includes(identity.kind) === true
    )
  }

  /**
   * The level a Ready block's view offers a button to change, for a block
   * whose request asks for one: the first level after sign-in it does not
   * pin, unless the identity's login fixes it (`changeFixed`).
   */
  const changeOffered = (credential: Credential, identity: Identity): Pick<Ready, "change"> => {
    const { request, opened } = credential
    if (request?.offersChange !== true || Option.isNone(opened)) return {}
    const level = opened.value.info.levels.find(
      (candidate) =>
        candidate.chosen === "afterSignIn" && !Object.hasOwn(request.pins, candidate.name),
    )
    if (level === undefined || changeFixed(request, level.name, identity)) return {}
    return { change: { level: level.name, label: level.label } }
  }

  /**
   * The level a Ready block's view offers a button to switch (`switchOf`),
   * when it offers a choice: one that takes a typed target, or that the last
   * listing gave two or more targets at. None otherwise (`Ready.switch`).
   */
  const switchOffered = (credential: Credential, identity: Identity): Pick<Ready, "switch"> => {
    const { request, opened } = credential
    if (request === undefined || Option.isNone(opened)) return {}
    const [asked] = switchOf(opened.value.info.levels, request, identity).asked
    if (asked === undefined) return {}
    const listed =
      credential.choices.find((choice) => choice.level.name === asked.level.name)?.options.length ??
      0
    return asked.level.typed === undefined && listed < 2
      ? {}
      : { switch: { level: asked.level.name, label: asked.level.label } }
  }

  /** The one place a block's state changes, and where the provider's words in it are made fit to show. */
  const move = (credential: Credential, moved: Move, emit: (event: EngineEvent) => void) => {
    const next = providerWordsIn(moved, secretsOf(credential))
    const from = credential.state
    const allowed =
      from === undefined ? next._tag === "Detecting" : TRANSITIONS[from._tag].includes(next._tag)
    if (!allowed)
      throw bugInRunbooksError(
        `${credential.slot.id} cannot move from ${from?._tag ?? "no state"} to ${next._tag}`,
      )
    let state: CredentialState
    credential.choosing = Option.none()
    // Only these moves go on with what a Ready block's excursion held: a SigningIn that is a switch's.
    const goesOn =
      next._tag === "SigningInTo" ||
      next._tag === "Switching" ||
      (next._tag === "SigningIn" && (from?._tag === "Switching" || from?._tag === "SigningIn"))
    if (!goesOn) credential.returnTo = undefined
    credential.looking = false
    host.store.delete(credential.slot.id)
    if (!KEEPS_ANSWERS.includes(next._tag)) dropAnswers(credential)
    const adopt = next._tag === "Ready" || next._tag === "Found" ? next.adopt : undefined
    if (adopt !== undefined) {
      // The provider the block had holds no login it moves to: it goes once the call ends.
      credential.spare = credential.spare.filter((spare) => spare !== adopt)
      if (Option.isSome(credential.opened)) credential.spare.push(credential.opened.value)
      credential.opened = Option.some(adopt)
    }
    if (next._tag === "Ready") {
      host.store.set(credential.slot.id, next.env)
      state = {
        _tag: "Ready",
        identity: next.identity,
        source: next.source,
        ...changeOffered(credential, next.identity),
        ...switchOffered(credential, next.identity),
      }
    } else if (next._tag === "ChoosingTarget") {
      const { toward, ...choosing } = next
      credential.choosing = Option.some(toward)
      state = choosing
    } else if (next._tag === "Found") {
      const { adopt: _, ...found } = next
      state = found
    } else state = next
    credential.state = state
    credential.moved.openUnsafe()
    emit({ _tag: "CredentialChanged", block: credential.slot.id, state })
  }

  /** Forgets what a check said of the block's roles: its login is not the one it asked about. */
  const dropAnswers = (credential: Credential) => {
    credential.answers.clear()
    credential.asking.clear()
    credential.epoch += 1
  }

  /**
   * The rows of the block's roles for the login `identity`, in the order it
   * lists them: what each names now (`host.roles`), with what a check last
   * said of that target, or `unchecked` before the first answer for the id
   * it has now. None for a block that lists none.
   */
  const rowsOf = (
    credential: Credential,
    identity: Identity,
  ): ReadonlyArray<ReachRow> | undefined => {
    const { reach } = credential.slot.block
    if (reach === undefined) return undefined
    return host.roles(credential.slot.id).map(({ role, id }): ReachRow => {
      const label = present(role.label)
      const when = present(role.when)
      const shown = {
        role: role.role,
        ...(label === undefined ? {} : { label }),
        ...(when === undefined ? {} : { when }),
      }
      const invalid = (words: string): ReachRow => ({
        ...shown,
        status: "invalid",
        message: shownWords(words, secretsOf(credential)),
      })
      if (id._tag === "NotNeeded") return { ...shown, status: "notNeeded" }
      if (id._tag === "Invalid")
        return invalid(
          `The ID of the role "${role.role}"${id.quoted === undefined ? "" : `, ${id.quoted},`} ${id.problem}.`,
        )
      if (id._tag === "Pending")
        return {
          ...shown,
          status: "pending",
          ...(id.blocks.length === 0 ? {} : { pendingOn: id.blocks }),
        }
      const own = id._tag === "Own" ? identity.targets[reach.level] : undefined
      // The provider names its own target, but the id goes back to it in a check as a role's id does.
      if (own !== undefined && own !== null) {
        const issue = reachIdIssue(own.id)
        if (issue !== undefined)
          return invalid(
            `The ID of the role "${role.role}", ${quoted(own.id)}, from the sign-in, ${issue}.`,
          )
      }
      const target = id._tag === "Known" ? { id: id.id, name: undefined } : own
      if (target === undefined || target === null) return { ...shown, status: "pending" }
      const last = credential.answers.get(roleKey(role.role))
      const answer = last?.id === target.id ? last : undefined
      const name = answer?.name ?? target.name
      return {
        ...shown,
        id: target.id,
        ...(name === undefined ? {} : { name }),
        status: answer?.status ?? "unchecked",
        ...(answer?.message === undefined ? {} : { message: answer.message }),
      }
    })
  }

  /**
   * Brings the rows of each block that is Ready, or signing in to a target,
   * up to date, in the caller's step: a row is what the roles name now with
   * what a check last said of it, so an id that became known or changed
   * has no answer yet. Returns the targets nothing is asking about yet
   * that a Ready block has no answer for, for `check` to ask the provider.
   */
  const syncRows = (emit: (event: EngineEvent) => void, ask: boolean): ReadonlyArray<Asked> =>
    Array.from(credentials.values()).flatMap((credential): ReadonlyArray<Asked> => {
      const { state } = credential
      if (state?._tag !== "Ready" && state?._tag !== "SigningInTo") return []
      const rows = rowsOf(credential, state.identity)
      if (rows === undefined) return []
      if (JSON.stringify(rows) !== JSON.stringify(state.reach)) {
        const next = { ...state, reach: rows }
        credential.state = next
        emit({ _tag: "CredentialChanged", block: credential.slot.id, state: next })
      }
      if (state._tag !== "Ready" || !ask) return []
      const again = credential.askAll
      credential.askAll = false
      const targets = rows.flatMap(({ role, id, status }) =>
        (again || status === "unchecked") &&
        id !== undefined &&
        !credential.asking.has(askKey(role, id))
          ? [{ role, id }]
          : [],
      )
      for (const { role, id } of targets) credential.asking.add(askKey(role, id))
      return targets.length === 0 ? [] : [{ index: credential.slot.index, targets }]
    })

  /** What the provider said of `id`, as a row keeps it: its words redacted and cut, as any of its words are. */
  const answerFor = (credential: Credential, id: string, reached: Reached | undefined): Answer => {
    const secrets = secretsOf(credential)
    if (reached === undefined)
      return { id, status: "unknown", message: "The provider gave no answer for it." }
    const name = present(reached.name)
    const message = present(reached.message)
    return {
      id,
      status: reached.status,
      ...(name === undefined ? {} : { name: cutText(redactSecrets(name, secrets), MAX_ROW_NAME) }),
      ...(message === undefined ? {} : { message: shownWords(message, secrets) }),
    }
  }

  /**
   * Asks the provider, one check at a time, whether the sign-in reaches
   * each of the targets, and keeps what it says for the rows. An answer
   * for a login the block no longer has is dropped; a check that fails
   * leaves each target `unknown`, with the provider's words.
   */
  const check = (credential: Credential, targets: Asked["targets"]) =>
    credential.checks.withPermit(
      Effect.gen(function* () {
        const { epoch, opened } = credential
        const reach = Option.isSome(opened) ? opened.value.provider.reach : undefined
        const level = credential.slot.block.reach?.level
        const ids = Array.from(new Set(targets.map(({ id }) => id)))
        const answered =
          reach === undefined || level === undefined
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
                      message: shownWords(answered.failure.message, secretsOf(credential)),
                    }
            credential.answers.set(roleKey(role), answer)
          }
        })
      }),
    )

  /** Moves the block if no action came since `turn`. */
  const record = (credential: Credential, turn: number, next: Move) =>
    host.update((emit) => {
      if (credential.turn === turn) move(credential, next, emit)
    })

  /**
   * The sign-in methods, the block's default if it is one available, the
   * levels its form asks and its words for finding nothing, and why the
   * last attempt failed.
   */
  const signedOut = (credential: Credential, opened: Opened, lastError?: CredentialError): Move => {
    const request = requestOf(credential)
    return {
      _tag: "SignedOut",
      ...signInMethods(credential, opened, lastError),
      ...(request.nothingFoundHint === undefined
        ? {}
        : { nothingFoundHint: request.nothingFoundHint }),
      ...(credential.choices.length === 0 ? {} : { choices: credential.choices }),
      ...(lastError === undefined ? {} : { lastError }),
    }
  }

  /** The sign-in methods a form shows, with the block's default among them if it is one available. */
  const signInMethods = (credential: Credential, opened: Opened, lastError?: CredentialError) => {
    const request = requestOf(credential)
    const preferred = Option.filter(request.defaultMethod, (name) =>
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

  /**
   * The sign-in form of a Ready block that switches (`from`): each level it
   * asks, starting on the target the block has there, and the methods. Why
   * the last sign-in failed, when it did.
   */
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

  /**
   * The targets at each level the block's sign-in form asks (`formLevels`).
   * A level whose listing fails is left out: the sign-in asks it once it
   * starts, as ChoosingTarget, which lists it again and shows that call's
   * error if it fails too.
   */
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

  /**
   * One listing of the targets at each level the block's sign-in form asks,
   * each failing with the provider's error, under the levels `fixed` before
   * them, which a Ready block that switches has from its login.
   */
  const formChoicesOf = (
    credential: Credential,
    opened: Opened,
    asked: ReturnType<typeof formLevels> = formLevels(opened.info.levels, requestOf(credential)),
    fixed: Chosen = {},
  ) => {
    const { pins } = requestOf(credential)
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

  /** Where an error from a call made in the block's state leaves it. */
  const afterError = (credential: Credential, error: CredentialError): Move => {
    const { state, opened, choosing } = credential
    const allowed = TRANSITIONS[state?._tag ?? "Detecting"]
    // A sign-in that fails while the person switches a Ready block's login leaves the login it has,
    // whatever the failure: a provider that cannot serve, or cannot be opened, is the one the sign-in
    // ran on, and the block's own is as it was. The form asks again.
    if (state?._tag === "SigningIn" && credential.returnTo !== undefined && Option.isSome(opened))
      return switching(
        credential,
        opened.value,
        credential.returnTo,
        credential.switchChoices,
        error,
      )
    // A lookup at a host the person picked that its own provider cannot serve leaves the block's as it
    // was, as a switch's sign-in does: the form asks again, with why.
    if (credential.looking && Option.isSome(opened) && isUnavailable(error.kind))
      return signedOut(credential, opened.value, error)
    if (Option.isNone(opened) || (isUnavailable(error.kind) && allowed.includes("Unavailable")))
      return { _tag: "Unavailable", error }
    // A choice that fails while the person changes a Ready block's target leaves the login it has,
    // at the level it was choosing, unless the provider had already switched.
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
        // Blank words say nothing: the window and the status say the engine's own sentence alone.
        ...(error.message.trim() === "" ? {} : { message: error.message }),
        ...(identity === undefined ? {} : { identity }),
      }
    }
    return signedOut(credential, opened.value, error)
  }

  /**
   * Lists the form's targets again after a detection that failed and
   * leaves the block signed out, as one that finds nothing does: they need
   * no login. A provider that cannot be opened or listed leaves them as
   * they were.
   */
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

  /**
   * Runs `call` for the block in a fiber of the session's scope, and moves
   * the block to the state it ends in, or the one its error leaves it in,
   * if no action came since it started. A stopped call moves nothing. A
   * call that ends Ready goes on to `watch` its expiry.
   */
  const start = (
    credential: Credential,
    call: (turn: number) => Effect.Effect<Move, CredentialError>,
  ) =>
    Effect.gen(function* () {
      const turn = credential.turn
      const settled = Latch.makeUnsafe(false)
      credential.settled = settled
      const ended = call(turn).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() => afterError(credential, errorOf(cause))),
        ),
        Effect.flatMap((next) => record(credential, turn, next)),
        Effect.ensuring(closeSpare(credential)),
        Effect.ensuring(Effect.sync(() => settled.openUnsafe())),
        Effect.andThen(watch(credential, turn)),
      )
      credential.call = yield* Effect.forkIn(ended, host.scope, { startImmediately: true })
    })

  /** Closes the providers the block holds none of (`Credential.spare`): closing signs nothing out. */
  const closeSpare = (credential: Credential) =>
    Effect.suspend(() => {
      const { spare } = credential
      credential.spare = []
      return Effect.forEach(spare, (opened) => Scope.close(opened.scope, Exit.void), {
        discard: true,
      })
    })

  /** Stops the block's running call, and waits for it to end. */
  const stop = (credential: Credential) =>
    Effect.suspend(() => {
      credential.turn += 1
      const call = credential.call
      credential.call = undefined
      return call === undefined ? Effect.void : Fiber.interrupt(call)
    })

  /**
   * A provider for the block, opened and described, and held by none: the
   * block's own (`openFor`) or one a switch's sign-in runs on.
   */
  const makeOpened = (credential: Credential, open: OpenProvider) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(host.scope)
      const { block, id } = credential.slot
      const request = requestOf(credential)
      yield* looksFit(request, credential.slot)
      const network = yield* host.network
      const config: ProviderConfig = {
        stateDir: stateDirOf(host.stateFolder, id),
        environment: yield* host.environmentNow(block.envNames),
        ...network,
        settings: request.settings,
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
        methods: methodViews(info, request),
        scope,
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

  /**
   * Where the block `from` names stands once it is done or has failed.
   * Until then the block waits for it, if no action came since `turn`.
   */
  const ended = (credential: Credential, turn: number, from: BlockId) =>
    Effect.gen(function* () {
      const now = host.sourceRun(from)
      if (now._tag !== "Pending") return now
      yield* host.update(() => {
        if (credential.turn === turn) credential.waiting = from
      })
      const run = yield* host.sourceEnded(from)
      yield* host.update(() => {
        if (credential.turn === turn) credential.waiting = undefined
      })
      return run
    })

  /** `source` as the provider reads it: an `outputs` one from its block once done, none once it failed. */
  const resolve = (
    credential: Credential,
    turn: number,
    source: DetectSource,
  ): Effect.Effect<Option.Option<ResolvedSource>> => {
    if (source.kind !== "outputs") return Effect.succeed(Option.some(source))
    return Effect.map(ended(credential, turn, source.from), (run) =>
      run._tag === "Failed"
        ? Option.none()
        : Option.some({
            kind: "values",
            from: source.from,
            values: Object.fromEntries(
              Array.from(run.outputs, ([key, held]) => [
                key,
                { value: redacted(held), secret: held.sensitive },
              ]),
            ),
          }),
    )
  }

  /**
   * The first login the request's detection sources hold, asking of each
   * in order in a call of its own: no source after a block's outputs is
   * asked before that block is done or has failed. A source whose login
   * the provider refuses, or whose login lacks what the block requires, is
   * passed over. If no later one has a login, the walk fails with the first
   * login that lacks a requirement, or else the first refusal. An error
   * that means the provider cannot serve the block (`isUnavailable`) fails
   * it at once.
   */
  const walk = (
    credential: Credential,
    opening: Effect.Effect<Opened, CredentialError>,
    turn: number,
    constraints: Constraints = constraintsOf(requestOf(credential)),
  ): Effect.Effect<Option.Option<Detected>, CredentialError> =>
    Effect.gen(function* () {
      const request = requestOf(credential)
      let unmet: CredentialError | undefined
      let refused: CredentialError | undefined
      for (const source of request.detect) {
        const resolved = yield* resolve(credential, turn, source)
        if (Option.isNone(resolved)) continue
        const { provider } = yield* opening
        const found = yield* bounded(provider.detect([resolved.value], constraints)).pipe(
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

  /**
   * The choice asked again at the level the provider named, with the target
   * it said wants the person to sign in first, when a commit answered
   * `interactionRequired` for a target at a level the provider signs in to
   * targets at. None for any other error.
   */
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
          parentOf(levels, level, before, requestOf(credential).pins),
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
        toward: { _tag: "Accept", source, ...(from === undefined ? {} : { from }) },
      } satisfies Move
    })

  /**
   * Takes an identity the block may use, with the targets chosen so far:
   * selects each pinned level after sign-in they do not name, and stops to
   * choose one that is neither chosen nor pinned; refuses an identity with no
   * target at a pinned level; then gets the values a run will have, and is
   * Ready. A null the provider gave at any level settles it: the identity has
   * no target there, and the level is neither listed nor selected.
   */
  const accept = (
    credential: Credential,
    opened: Opened,
    given: Identity,
    source: string,
    chosen: Chosen = given.targets,
    from?: ToReady,
  ): Effect.Effect<Move, CredentialError> =>
    Effect.gen(function* () {
      const { pins } = requestOf(credential)
      const { levels } = opened.info
      const identity = settledIdentity(levels, given)
      const optional = new Set(
        levels.flatMap((level) => (level.optional === true ? [level.name] : [])),
      )
      credential.switched = false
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
      /** The choice asked again for `error`, when it names a target to sign in to; else `error`. */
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
          toward: { _tag: "Accept", source, ...(from === undefined ? {} : { from }) },
        }
      }
      const changed = Object.entries(picked).some(
        ([name, target]) => idOf(targetAt(identity, name)) !== idOf(target),
      )
      // From the call on, the provider may hold the new target: until it says it refused, or never answers.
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
      const selected = settledIdentity(levels, committed.success)
      const unmet = unmetPins(pins, selected)
      if (unmet.length > 0) return signedOut(credential, opened, pinMismatch(unmet, selected))
      const env = yield* bounded(opened.provider.env)
      const expiry = expiryOf(selected, env)
      if (isExpiring(expiry, yield* Clock.currentTimeMillis))
        return signedOut(credential, opened, expiringError(credential.slot.id))
      return { _tag: "Ready", identity: withExpiry(selected, expiry), source, env }
    })

  /**
   * While the block is Ready with an expiry and no action has come since
   * `turn`: waits for the warning window, reading the clock at least every
   * `EXPIRY_CHECK_MILLIS`, then refreshes through `env`. A later expiry is
   * Ready again, and the watch goes on; otherwise, or if the provider cannot
   * refresh, the block is Expired. A move wakes it at once, so a run's
   * refresh that moves the expiry moves the wake-up with it.
   */
  const watch = (credential: Credential, turn: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (credential.turn === turn) {
        // Made in the same step as the state is read, so no move falls between.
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
        const refreshed = yield* Effect.option(bounded(opened.value.provider.env))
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
        // A run may have moved the block meanwhile; then the watch looks again.
        yield* host.update((emit) => {
          if (credential.turn === turn && credential.state === state) move(credential, moved, emit)
        })
      }
    })

  /**
   * The saved logins not yet tried: each is tried once, at its block's
   * first detection, or goes when a reload drops the block.
   */
  const resuming = new Map(host.resuming)

  /**
   * The block's login found again: Ready, if its provider still finds a
   * login in `values`, the ones the block's `env` gave, under the names it
   * gave them, and the source and targets it had then, the block's pins and
   * the expiry still hold. A provider that finds none, answers otherwise or
   * refuses it refuses it; one that fails for a reason that says nothing of
   * it (`leavesLoginUnchecked`) leaves it unchecked.
   */
  const foundAgain = (
    credential: Credential,
    opened: Opened,
    values: { readonly [name: string]: SourceValue },
    source: string,
    targets: Chosen,
  ): Effect.Effect<Checked> => {
    const { id } = credential.slot
    const request = requestOf(credential)
    return bounded(
      opened.provider.detect([{ kind: "values", values, from: id }], constraintsOf(request)),
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed<Checked>({ _tag: "Refused" }),
          onSome: ({ identity }) =>
            Effect.map(accept(credential, opened, identity, source, targets), (next): Checked =>
              next._tag === "Ready" ? { _tag: "Found", ready: next } : { _tag: "Refused" },
            ),
        }),
      ),
      Effect.catch((error) =>
        Effect.succeed<Checked>({
          _tag: leavesLoginUnchecked(error.kind) ? "Unchecked" : "Refused",
        }),
      ),
    )
  }

  /** The login `checked` found, or none: what a block that cannot keep a login it could not check goes on with. */
  const foundIn = (checked: Checked): Option.Option<ToReady> =>
    checked._tag === "Found" ? Option.some(checked.ready) : Option.none()

  /**
   * The block's saved login, found again. A block that names another
   * provider now does not try it, nor one that no longer takes a login
   * from where it came (`stillTakes`), and one not found leaves the block
   * to detect as it would. A check the provider could not make
   * (`leavesLoginUnchecked`) keeps the login as it was saved, Ready, unless
   * it has expired: the block is not signed out for a network that is down.
   * Its provider is opened only to try one.
   */
  const resumed = (
    credential: Credential,
    opening: Effect.Effect<Opened, CredentialError>,
  ): Effect.Effect<Option.Option<Move>, CredentialError> => {
    const { id, block } = credential.slot
    const saved = resuming.get(id)
    resuming.delete(id)
    if (saved === undefined || saved.provider !== block.provider)
      return Effect.succeed(Option.none())
    const values = Object.fromEntries(
      Object.entries(saved.values).map(([name, { value, secret }]) => [
        name,
        { value: Redacted.make(value), secret },
      ]),
    )
    return Effect.flatMap(opening, (opened) =>
      Effect.gen(function* () {
        if (!stillTakes(opened, requestOf(credential), saved.source)) return Option.none()
        const checked = yield* foundAgain(
          credential,
          opened,
          values,
          saved.source,
          saved.identity.targets,
        )
        if (checked._tag === "Found") return Option.some(checked.ready)
        if (checked._tag === "Refused") return Option.none()
        const kept = savedReady(saved)
        // One that expired while the app was closed is not kept: it cannot be refreshed offline.
        return isExpiring(kept.env.expiresAt, yield* Clock.currentTimeMillis)
          ? Option.none()
          : Option.some(kept)
      }),
    )
  }

  /**
   * After the provider lost a Ready block's login, as a plugin that started
   * again has, or as one whose login ended does: the login found again in
   * the values the block's `env` last gave, which the block is Ready with
   * now. A provider that lost it for being signed out, and cannot make the
   * check (`leavesLoginUnchecked`), leaves the block Ready with the values
   * it last had, as a resumed login is kept: the run goes on with them.
   * Otherwise the block moves to Expired, for an `expired` error, or to
   * SignedOut, which withdraws its outputs and makes the blocks that need
   * it wait, and the run fails with `lost`.
   */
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
          : yield* foundAgain(
              credential,
              opened,
              valuesOf(last),
              ready.source,
              ready.identity.targets,
            )
      const outcome = yield* host.update((emit): Option.Option<CredentialEnv> | "gone" => {
        const current = credential.state
        if (credential.turn !== turn || current?._tag !== "Ready") return "gone"
        // Another run found the login again, or refreshed it, meanwhile.
        if (current !== ready) return Option.fromUndefinedOr(host.store.get(credential.slot.id))
        if (checked?._tag === "Found") {
          move(credential, checked.ready, emit)
          return Option.some(checked.ready.env)
        }
        // One the provider calls expired is not kept: only the check it could not make is open.
        if (checked?._tag === "Unchecked" && lost.kind !== "expired")
          return Option.fromUndefinedOr(last)
        move(
          credential,
          lost.kind === "expired"
            ? { _tag: "Expired", identity: current.identity }
            : signedOut(credential, opened, lost),
          emit,
        )
        return Option.none()
      })
      if (outcome === "gone") return yield* noLongerReady(credential)
      if (Option.isSome(outcome)) return outcome.value
      return yield* lost
    })

  /** Detects in a call of its own, after `before`: CheckAgain's trust read, and its reopen. */
  const detect = (
    credential: Credential,
    open: OpenProvider,
    before: Effect.Effect<void> = Effect.void,
  ) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        yield* before
        // Opened at the first call that needs it: a block waiting at its first source holds none.
        const opening = Effect.suspend(() => openFor(credential, open))
        const login = yield* resumed(credential, opening)
        // Listed at each detection, for every SignedOut after it, one after a sign-out too. No
        // action is taken while Detecting, and CheckAgain, taken while the walk waits for a
        // source's block, stops this call before its own starts: no other call sets them.
        if (Option.isSome(login)) {
          credential.choices = yield* listChoices(credential, yield* opening)
          return login.value
        }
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
        if (confirmsDetected(requestOf(credential)))
          return { _tag: "Found", identity: settledIdentity(opened.info.levels, identity), source }
        return yield* accept(credential, opened, identity, source)
      }),
    )

  /**
   * Signs in: first chooses each level chosen before sign-in that is not
   * pinned, holding the method and fields; then runs the provider's sign-in,
   * showing each prompt, and takes the identity it ends with. A level that
   * offers one target is chosen without asking, as there is nothing to
   * choose, unless none is a choice too (`optional`) or one typed is
   * (`typed`).
   */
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
        const { pins } = requestOf(credential)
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

  /**
   * Runs the provider's sign-in of `method` at the levels `picked`, showing
   * each prompt, until it ends: the identity it gives.
   */
  const runSignIn = (
    credential: Credential,
    turn: number,
    opened: Opened,
    method: string,
    fields: Fields,
    picked: Chosen,
  ) =>
    Effect.gen(function* () {
      const { pins, requirements } = requestOf(credential)
      let identity: Identity | undefined
      let shown = signingIn(method)
      /** Shows a prompt on top of what the earlier ones showed. */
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
      return identity
    })

  /**
   * The sign-in of a switch (`Switching`): `method`, with `fields`, at the
   * levels the form chose and the login fixes (`chosen`), run on a provider
   * of its own. The block's provider keeps the login the block has, so a
   * sign-in the provider takes and the block refuses, as one that expires
   * within `EXPIRY_WARNING_MILLIS`, one that fails, and one given up, leave
   * the block as it was, its login and its provider paired: the form asks
   * again, with why. Only a sign-in the block accepts is Ready, and takes
   * the new provider with it (`Move.adopt`) in the same move, so there is
   * no state in which the block holds the old login's identity and the new
   * login's token. The form asks every level a sign-in needs, so none is
   * left to ask, which would take the block out of the switch.
   */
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
        const { pins } = requestOf(credential)
        if (nextLevel(trial.info.levels, "beforeSignIn", chosen, pins) !== undefined)
          return yield* bugInRunbooks(
            `${credential.slot.id} switches with a level its sign-in has still to ask`,
          )
        const identity = yield* runSignIn(credential, turn, trial, method, fields, chosen)
        const accepted = yield* accept(credential, trial, identity, method)
        if (accepted._tag === "Ready") return { ...accepted, adopt: trial } satisfies Move
        // The provider took the login and the block did not: it asks again, with why, and keeps its own.
        return switching(
          credential,
          trial,
          from,
          credential.switchChoices,
          accepted._tag === "SignedOut" ? accepted.lastError : undefined,
        )
      }),
    )

  /**
   * Looks for a login at the targets the person picked in the signed-out
   * form (`picked`), in the request's detection sources, pinned there too,
   * on a provider of its own, as a switch's sign-in runs on one: the
   * block's provider, and the targets its form lists, stay as they were. A
   * login found there waits to be confirmed (Found), whatever the block
   * pins, since the person asked about one target and says whether to use
   * what is there; it takes the new provider with it (`Move.adopt`), which
   * holds it. Nothing found leaves the block signed out with the provider
   * it had, and the new one closes, as it does on an error or a stop.
   */
  const lookAt = (credential: Credential, open: OpenProvider, picked: Chosen) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        credential.looking = true
        const { opened } = credential
        if (Option.isNone(opened))
          return yield* bugInRunbooks(`${credential.slot.id} looks at a target with no provider`)
        const trial = yield* makeOpened(credential, open)
        credential.spare.push(trial)
        const { pins, requirements } = requestOf(credential)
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

  /**
   * The row of the role `role` a Ready block has, if it is one a sign-in
   * may fix (`signInFixes`), with its id; or the roles it is, for a
   * refusal to offer.
   */
  const fixableRow = (
    state: Ready,
    role: string,
  ): { readonly row: Fixable } | { readonly offered: ReadonlyArray<string> } => {
    // A service principal has no user to sign in again.
    const fixable =
      state.identity.kind === "servicePrincipal" ? [] : (state.reach ?? []).filter(isFixable)
    const row = fixable.find((candidate) => roleKey(candidate.role) === roleKey(role))
    return row === undefined ? { offered: fixable.map((candidate) => candidate.role) } : { row }
  }

  /**
   * The Ready block `from`, after a sign-in to one more target ended or was
   * given up. The provider keeps the login and the target the block chose,
   * so its values are read again. A plugin whose process ended with the
   * sign-in (closing standard input is the protocol's only cancel) has
   * lost the login: it is found again in the values `env` gave, as a
   * resumed session's is. A provider that kept the login but has no target
   * chosen, as one that could not put the default back, or a login that
   * cannot be found again, has the choice asked for again.
   */
  const backTo = (credential: Credential, opened: Opened, from: ToReady) =>
    accept(credential, opened, from.identity, from.source).pipe(
      Effect.catchIf(
        (error) => error.kind === "notSignedIn",
        () =>
          Effect.gen(function* () {
            const found = foundIn(
              yield* foundAgain(
                credential,
                opened,
                valuesOf(from.env),
                from.source,
                from.identity.targets,
              ),
            )
            if (Option.isSome(found)) return found.value
            const asked = yield* accept(
              credential,
              opened,
              { ...from.identity, targets: {} },
              from.source,
              {},
            )
            return asked._tag === "ChoosingTarget" ? { ...asked, note: CHOICE_GONE } : asked
          }),
      ),
    )

  /**
   * Runs the provider's sign-in to one more target at `level`, showing each
   * prompt on `shown`, the SigningInTo the block is in, until it ends.
   */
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
          message: `The ${credential.slot.block.provider} credential provider cannot sign in to a tenant. The app and the provider do not match: update the app.`,
        })
      let showing = shown
      /** Shows a prompt on top of what the earlier ones showed. */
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

  /**
   * Signs in to the target of one role of a Ready block, with the sign-in's
   * own method, showing each prompt, then reads the login again and is
   * Ready. The block is not Ready meanwhile, so what needs it waits. A
   * sign-in that ends well has every target asked about again (`askAll`), as
   * a login to another tenant can change what the others answer; one that fails or
   * is given up leaves the row as it was, with why. The provider keeps the
   * target the block chose, which `backTo` reads again.
   */
  const signInTo = (credential: Credential, opened: Opened, from: ToReady, row: Fixable) =>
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
          row.id,
        )
        yield* host.update(() => {
          if (credential.turn !== turn) return
          if (Result.isSuccess(finished)) credential.askAll = true
          else
            credential.answers.set(roleKey(row.role), {
              id: row.id,
              ...(row.name === undefined ? {} : { name: row.name }),
              status: row.status,
              message: `Signing in to it did not finish: ${shownWords(finished.failure.message, secretsOf(credential))}`,
            })
        })
        return yield* backTo(credential, opened, from)
      }),
    )

  /**
   * Signs in to the target a choice named (`needsSignIn`), showing each
   * prompt, then goes on with the choice as if the person had just chosen
   * it: the next level, or the commit. A sign-in that fails asks again, with
   * why.
   */
  const signInToChoice = (
    credential: Credential,
    opened: Opened,
    state: ChoosingTarget & { readonly identity: Identity },
    toward: Extract<Choosing, { readonly _tag: "Accept" }>,
    needs: Target,
  ) =>
    start(credential, (turn) =>
      Effect.gen(function* () {
        const { identity } = state
        const finished = yield* runSignInTo(
          credential,
          turn,
          opened,
          {
            _tag: "SigningInTo",
            identity,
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
              message: `Signing in to it did not finish: ${shownWords(finished.failure.message, secretsOf(credential))}`,
            },
            toward,
          } satisfies Move
        const next = yield* accept(
          credential,
          opened,
          identity,
          toward.source,
          { ...state.chosen, [state.level.name]: needs },
          toward.from,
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

  /**
   * Drops what the provider holds for the block, then moves it to
   * SignedOut. The session's lock is given up while the provider answers,
   * so one that never does holds no other command. A block that moved
   * meanwhile (a second sign-out, a reload, the session closing) is as
   * that left it, and the answer is the state it is in. `state` is the
   * block's, as the action took it.
   */
  const signOut = (
    credential: Credential,
    opened: Opened,
    state: CredentialState,
    why: CredentialError | undefined,
  ) =>
    Effect.gen(function* () {
      yield* stop(credential)
      const failed = yield* host.unlocked(
        bounded(opened.provider.signOut).pipe(
          Effect.match({ onSuccess: () => undefined, onFailure: (error) => error }),
        ),
      )
      const moved = movedSince(credential, state)
      if (moved !== undefined) return moved
      yield* host.update((emit) =>
        move(credential, signedOut(credential, opened, failed ?? why), emit),
      )
      return accepted
    })

  /**
   * A method, level or id the action named that the block does not offer.
   * What it named comes from a window or an agent, of any length, and the
   * refusal is the reply: `value` is its first MAX_TYPED_TARGET characters,
   * with each invisible one marked (`namedWord`), and "…" if there is more.
   */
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

  /**
   * An id typed at a level that takes one, not offered, and why. Its text
   * is not echoed (`value` is null): it may be a token pasted by mistake,
   * or longer than the wire takes.
   */
  const typedRefused = (
    offered: ReadonlyArray<string>,
    message: string,
  ): { readonly refused: ActResult } => ({
    refused: { _tag: "NotOffered", field: "id", value: null, offered, message },
  })

  /**
   * An id `level` does not list: refused, unless the level takes a typed
   * target (`Level.typed`), the person typed it, and `typedTextIssue`
   * finds nothing wrong with it, which the provider then checks. An
   * agent's is refused: at GitAuth's host level, before sign-in, the
   * provider would send the person's token to the host it named.
   */
  const unlisted = (
    level: Level,
    id: string,
    offered: ReadonlyArray<string>,
    origin: Origin,
  ): { readonly refused: ActResult } | { readonly typed: string } => {
    if (level.typed === undefined) return { refused: notOffered("id", id, offered) }
    if (origin === "agent")
      return typedRefused(
        offered,
        `${level.label}: only the person types one the block does not list, in the window. Choose one it lists.`,
      )
    const issue = typedTextIssue(level, id)
    return issue === undefined ? { typed: id } : typedRefused(offered, issue)
  }

  /**
   * The one target the provider names for `typed` at `level`, or why it is
   * not offered: the provider's error (a CredentialError), in its words, or
   * an answer that is not one target. A defect is no answer about the id:
   * it stays a defect, and the person is not told the id was refused.
   */
  const typedTarget = (
    opened: Opened,
    level: Level,
    parent: Option.Option<string>,
    typed: string,
    offered: ReadonlyArray<string>,
    secrets: ReadonlyArray<string>,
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
        Effect.succeed(typedRefused(offered, refusedWords(error.message, secrets))),
      ),
    )

  /**
   * Where the block is now, if it is no longer in `state` with this
   * provider: it started over while its provider checked a typed target, as
   * a block whose output its props read moved meanwhile. Undefined while it
   * still is, so the action goes on.
   */
  const movedSince = (credential: Credential, state: CredentialState): ActResult | undefined => {
    const now = at(credential.slot.index)
    return now === credential && sameState(credential.state, state) && !host.closing()
      ? undefined
      : { _tag: "NotAllowed", state: now.state?._tag ?? "Blocked" }
  }

  /**
   * The runs that use the login of a Ready block whose target is about to
   * change, as an action's answer: one started while the provider answered,
   * after the check the session made before the action.
   */
  const inUseNow = (credential: Credential): ActResult | undefined => {
    const using = host.usersOf(credential.slot.id)
    return Arr.isReadonlyArrayNonEmpty(using) ? { _tag: "InUse", by: using } : undefined
  }

  /**
   * The target `id` names at the level being chosen, or none at an optional
   * level; an id typed at a level that takes one, for the provider to
   * check; or why it is not offered.
   */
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

  /**
   * The level `name` after sign-in, which the block does not pin and its
   * request does not fix for `identity`'s login (`changeFixed`), that a
   * Ready block may change; or the levels it may.
   */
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

  /**
   * What a SignIn chooses before the block moves, at each level its
   * sign-in form asks (SignedOut's `choices`): in `targets`, a target the
   * listing holds now, as ChooseTarget's choice is (`offeredChoice`); in
   * `typed`, text for the provider to check, at a level that takes one.
   * Or why one is not offered. An id the listing dropped is not offered
   * and is never read as typed: only what the person typed is.
   */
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
    // A switch's form lists its own levels, which are not the ones detection listed.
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
    // A switch's SignIn names every level its form asks. One left out would be asked once the sign-in
    // starts, which takes the block out of the switch, and the login it has with it.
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

  /**
   * The targets a SignIn chooses, by level, each typed one as the provider
   * names it (`typedTarget`); or why one is not offered, or where the block
   * is now if it moved while the provider checked one.
   */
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
      const { pins } = requestOf(credential)
      // A switch signs in at the levels its login fixes: GitAuth's provider, for a host.
      let chosen: Chosen =
        state._tag === "Switching"
          ? switchOf(opened.info.levels, requestOf(credential), state.identity).fixed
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
            secretsOf(credential),
          ),
        )
        const moved = movedSince(credential, state)
        if (moved !== undefined) return { refused: moved }
        if ("refused" in named) return named
        chosen = { ...chosen, [level.name]: named.option }
      }
      return { chosen }
    })

  /**
   * The level after sign-in, which the block does not pin, that a Ready
   * block may choose another target at, or none at if it is optional; or
   * why not. Which targets it offers there, only the provider says, but at
   * a level that takes a typed target, an id `typedTextIssue` refuses is
   * refused here, before an agent's action asks for approval.
   */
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

  /** The sign-in method the provider offers by `name`, or what it does offer. */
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

  /**
   * What `act` refuses `action` with before it moves the block: a state that
   * does not take it, or a method, level or target it does not offer.
   * Undefined when it takes it. A target at a Ready block's level is checked
   * only once the provider lists them, after, as is an id typed at a level
   * that takes one.
   */
  const refusalOf = (
    credential: Credential,
    action: CredentialAction,
    origin: Origin,
  ): ActResult | undefined => {
    const { state, opened } = credential
    // Waiting for a source's block, it shows no state, as a block that has not started: no form to pick in.
    if (credential.waiting !== undefined)
      return action._tag === "CheckAgain" && pickedIn(action) === undefined
        ? undefined
        : { _tag: "NotAllowed", state: "Blocked" }
    if (state === undefined || !takes(state, action._tag, requestOf(credential)))
      return { _tag: "NotAllowed", state: state?._tag ?? "Blocked" }
    if (Option.isNone(opened)) return undefined
    const refused = (checked: { readonly refused: ActResult } | object) =>
      "refused" in checked ? checked.refused : undefined
    switch (action._tag) {
      case "SignIn":
        return (
          refused(offeredMethod(opened.value, action.method)) ??
          refused(formChoices(credential, action, origin))
        )
      case "ChooseTarget":
        // `takes` lets ChooseTarget through in these two states alone.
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
        // `takes` lets Switch through in a Ready block alone, which offers one level to switch, or none.
        return state._tag === "Ready" && state.switch?.level !== action.level
          ? notOffered(
              "level",
              action.level,
              state.switch === undefined ? [] : [state.switch.level],
            )
          : undefined
      case "SignInTo": {
        // A role is a Ready block's row to sign in to; a level and id, the choice that named it.
        if ("role" in action) {
          if (state._tag !== "Ready") return { _tag: "NotAllowed", state: state._tag }
          const fixable = fixableRow(state, action.role)
          return "offered" in fixable ? notOffered("role", action.role, fixable.offered) : undefined
        }
        const needs = state._tag === "ChoosingTarget" ? state.needsSignIn : undefined
        if (state._tag !== "ChoosingTarget" || needs === undefined)
          return { _tag: "NotAllowed", state: state._tag }
        if (action.level !== state.level.name)
          return notOffered("level", action.level, [state.level.name])
        return action.id === needs.id ? undefined : notOffered("id", action.id, [needs.id])
      }
      case "CheckAgain": {
        // Targets are picked in the signed-out form alone: a switch's form looks at none.
        const picked = pickedIn(action)
        if (picked === undefined) return undefined
        if (state._tag !== "SignedOut") return { _tag: "NotAllowed", state: state._tag }
        return refused(lookedAt(credential, picked, origin))
      }
      case "Confirm":
      case "Decline":
      case "Cancel":
      case "SignOut":
        return undefined
    }
  }

  /**
   * The targets a CheckAgain names, each one the signed-out form lists at
   * its level, as a SignIn's; or why one is not offered.
   */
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

  /**
   * Chooses the target offered at the level being chosen, or none at an
   * optional level, then goes on to the next level, a sign-in or Ready.
   */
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
        const { pins } = requestOf(credential)
        const checked = yield* host.unlocked(
          typedTarget(
            opened,
            state.level,
            parentOf(opened.info.levels, state.level, state.chosen, pins),
            choice.typed,
            state.options.map((candidate) => candidate.id),
            secretsOf(credential),
          ),
        )
        const moved = movedSince(credential, state)
        if (moved !== undefined) return moved
        if ("refused" in checked) return checked.refused
        option = checked.option
      } else option = choice.option
      return yield* goOn(credential, opened, state, level, option)
    })

  /**
   * Takes `option` at the level `level` that `state`, the block's, is
   * choosing, and goes on to the next level, a sign-in or Ready. The block
   * stays ChoosingTarget while the provider answers.
   */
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
          if (identity === undefined)
            return yield* bugInRunbooks("a block chose a target after sign-in with no identity")
          yield* start(credential, () =>
            accept(credential, opened, identity, next.source, chosen, next.from),
          )
          return accepted
        }
      }
    })

  /**
   * What the provider lists now at a Ready block's level, and the target the
   * choice `id` names there, before the block moves: the listed one with
   * that id, none for a null id, one the person typed at a level that
   * takes them, which the provider checks as in typedTarget, or none for an
   * id the level does not list, which is left to the picker; or why it is
   * not offered, which the listing's error is too. A defect stays one.
   */
  const listedChoice = (
    opened: Opened,
    level: Level,
    parent: Option.Option<string>,
    id: string | null,
    origin: Origin,
    secrets: ReadonlyArray<string>,
  ): Effect.Effect<
    | { readonly refused: ActResult }
    | { readonly options: ReadonlyArray<Target>; readonly option: Target | null | undefined }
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
            message: refusedWords(listed.failure.message, secrets),
          },
        }
      const options = listed.success
      if (id === null) return { options, option: null }
      const option = options.find((candidate) => candidate.id === id)
      if (option !== undefined) return { options, option }
      if (level.typed === undefined) return { options, option: undefined }
      const offered = options.map((candidate) => candidate.id)
      const choice = unlisted(level, id, offered, origin)
      if ("refused" in choice) return choice
      const checked = yield* typedTarget(opened, level, parent, choice.typed, offered, secrets)
      return "refused" in checked ? checked : { options, option: checked.option }
    })

  /** `state` with the values the block holds while it is Ready: what Cancel goes back to. None if it holds none. */
  const readyOf = (credential: Credential, state: Ready): ToReady | undefined => {
    const env = host.store.get(credential.slot.id)
    return env === undefined ? undefined : { ...state, env }
  }

  /**
   * Chooses another target, or none, for a Ready block, at a level after
   * sign-in it does not pin, as the picker would after ChangeTarget: the
   * level is listed first, and an id it does not list opens the picker. The
   * block stops being Ready only once the provider has listed, and a
   * refusal, a defect or an interrupt before then leaves it Ready, its
   * expiry watched and its values given to runs. Then it is ChoosingTarget
   * while the provider selects, so no run starts with the login it is
   * leaving.
   */
  const changeTarget = (
    credential: Credential,
    opened: Opened,
    state: Ready,
    name: string,
    id: string | null,
    origin: Origin,
  ) =>
    Effect.gen(function* () {
      const { pins } = requestOf(credential)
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
        listedChoice(opened, level, parent, id, origin, secretsOf(credential)),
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
        move(credential, { ...picker, toward: { _tag: "Accept", source, from } }, emit),
      )
      // An id the level does not list is for the person to choose at the picker.
      if (listed.option === undefined) return accepted
      return yield* goOn(credential, opened, picker, level.name, listed.option)
    })

  /**
   * Lists the targets at the level `name` of a Ready block, and waits for
   * the person to choose: the block is ChoosingTarget with the targets
   * before the level kept and the one it has there marked. Nothing is
   * selected until one is chosen; the Ready it was is kept for Cancel. A
   * level the provider cannot list is ListingFailed, with its words, and the
   * block stays Ready.
   */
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
      // Listed before the block stops: a provider that cannot list the level leaves it Ready, its
      // values given to runs, as a typed target it cannot check does.
      const listed = yield* host.unlocked(
        Effect.result(accept(credential, opened, identity, source, before, from)),
      )
      const moved = movedSince(credential, state)
      if (moved !== undefined) return moved
      // A run may have started with the login while the provider listed.
      const using = inUseNow(credential)
      if (using !== undefined) return using
      if (Result.isFailure(listed))
        return {
          _tag: "ListingFailed",
          level: name,
          message: refusedWords(listed.failure.message, secretsOf(credential)),
        } satisfies ActResult
      yield* stop(credential)
      const next = listed.success
      yield* host.update((emit) => move(credential, next, emit))
      return accepted
    })

  /**
   * Takes a Ready block to Switching: lists the targets at the levels its
   * sign-in form asks, and waits for the person to sign in at one. The
   * Ready it was is kept for Cancel, and the provider keeps the login: the
   * form's sign-in replaces it only when it ends well. A level the provider
   * cannot list is ListingFailed, with its words, and the block stays Ready,
   * its values given to runs, as for ChangeTarget.
   */
  const switchLevel = (credential: Credential, opened: Opened, state: Ready) =>
    Effect.gen(function* () {
      const from = readyOf(credential, state)
      if (from === undefined)
        return yield* bugInRunbooks(`${credential.slot.id} is Ready and holds no values`)
      const { asked, fixed } = switchOf(opened.info.levels, requestOf(credential), from.identity)
      const listed = yield* host.unlocked(
        Effect.result(Effect.all(formChoicesOf(credential, opened, asked, fixed))),
      )
      const moved = movedSince(credential, state)
      if (moved !== undefined) return moved
      // A run may have started with the login while the provider listed.
      const using = inUseNow(credential)
      if (using !== undefined) return using
      if (Result.isFailure(listed))
        return {
          _tag: "ListingFailed",
          level: state.switch?.level ?? "",
          message: refusedWords(listed.failure.message, secretsOf(credential)),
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

  /** Closes `credential`'s provider, if it has one open. */
  const closeOpened = (credential: Credential) =>
    Effect.suspend(() => {
      const { opened } = credential
      credential.opened = Option.none()
      return Option.isSome(opened) ? Scope.close(opened.value.scope, Exit.void) : Effect.void
    })

  /**
   * After the trust store is read again, closes `credential`'s provider:
   * the detection after opens it again, with the CA bundle and proxy one
   * opens with now, and it describes itself anew, so a profile or gcloud
   * configuration added since the block opened shows.
   */
  const reopen = (credential: Credential) =>
    Effect.andThen(host.rereadTrust, closeOpened(credential))

  /** The Ready a change of the block's target started from, while it is choosing: what Cancel goes back to. */
  const readyBefore = (credential: Credential): ToReady | undefined => {
    const { state, choosing } = credential
    return state?._tag === "ChoosingTarget" &&
      Option.isSome(choosing) &&
      choosing.value._tag === "Accept"
      ? choosing.value.from
      : undefined
  }

  const checkAgain = (credential: Credential, open: OpenProvider) =>
    Effect.gen(function* () {
      yield* stop(credential)
      yield* host.update((emit) => {
        const waited = credential.waiting !== undefined
        credential.waiting = undefined
        // A block that waited for a source's block is Detecting still: its walk starts over.
        if (!waited) move(credential, { _tag: "Detecting" }, emit)
      })
      yield* detect(credential, open, reopen(credential))
      return accepted
    })

  /**
   * CheckAgain on a Ready block: reads its values as a run does, so a login
   * the provider lost is found again or the block moves on. It looks in no
   * detection source and keeps the targets chosen; any other failure of the
   * read leaves the block Ready. It has every target of its roles asked
   * about again (`askAll`), each row keeping its last answer until the new one
   * comes.
   */
  const checkReady = (credential: Credential) =>
    Effect.andThen(
      host.update(() => {
        credential.askAll = credential.slot.block.reach !== undefined
      }),
      Effect.as(Effect.ignore(host.unlocked(readEnv(credential))), accepted),
    )

  /**
   * Stops `credential`, which the block no longer is: no call it made
   * records a move from now on, a run's handle to it finds it signed out,
   * and its outputs go. Its Ready login is kept for the block's first
   * detection (`resumed`) when the block `goesOn`. Returns what interrupts
   * its call and closes its provider, which signs nothing out.
   */
  const retire = (credential: Credential, goesOn: boolean): Effect.Effect<void> => {
    const { slot, state, call, opened } = credential
    const env = host.store.get(slot.id)
    if (state?._tag === "Ready" && env !== undefined && goesOn)
      resuming.set(slot.id, savedLoginOf(slot, state, env))
    host.store.delete(slot.id)
    credential.turn += 1
    credential.call = undefined
    credential.opened = Option.none()
    return Effect.andThen(
      call === undefined ? Effect.void : Fiber.interrupt(call),
      Option.match(opened, {
        onNone: () => Effect.void,
        onSome: ({ scope }) => Scope.close(scope, Exit.void),
      }),
    )
  }

  const noLongerReady = (credential: Credential) =>
    new CredentialError({
      kind: "notSignedIn",
      message: `${credential.slot.id} is no longer signed in.`,
    })

  /**
   * Reads the values a run gets from a Ready block, as a run does: the provider's `env`,
   * where a login it lost is found again or the block moves on, and one near its expiry is Expired.
   */
  const readEnv = (credential: Credential) =>
    Effect.suspend(() => {
      const { state, opened, turn } = credential
      if (state?._tag !== "Ready" || Option.isNone(opened))
        return Effect.fail(noLongerReady(credential))
      // A run's failure quotes the provider's words (env.ts, `credentialFailed`): as the state does.
      return Effect.gen(function* () {
        const env = yield* bounded(opened.value.provider.env).pipe(
          Effect.catchIf(
            (error) => error.kind === "notSignedIn" || error.kind === "expired",
            (lost) => loginLost(credential, opened.value, state, turn, lost),
          ),
        )
        const now = yield* Clock.currentTimeMillis
        const given = yield* host.update((emit) => {
          const current = credential.state
          // Signed out, or moved on, while the provider answered.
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
      }).pipe(Effect.mapError((error) => shownError(error, secretsOf(credential))))
    })

  return {
    stateOf: (index) => at(index).state,

    refusal: (index, action, origin) => refusalOf(at(index), action, origin),

    waitingFor: (index) => at(index).waiting,

    enter: (startWith, emit) =>
      slots.flatMap((slot) => {
        if (at(slot.index).state !== undefined) return []
        const request = startWith(slot.index)
        if (request === undefined) return []
        // With no state it holds nothing, so it is made again, with the request it starts with.
        const credential = fresh(slot, request)
        credentials.set(slot.index, credential)
        move(credential, { _tag: "Detecting" }, emit)
        return [slot.index]
      }),

    requestOf: (index) => at(index).request,

    restart: (index) => {
      const credential = at(index)
      credentials.set(index, fresh(credential.slot))
      return retire(credential, true)
    },

    begin: (started, open) =>
      Effect.forEach(started, (index) => detect(at(index), open), { discard: true }),

    taken: (index) => {
      const credential = at(index)
      const { state, waiting } = credential
      // Waiting for a source's block, it takes CheckAgain.
      if (waiting !== undefined) return ["CheckAgain"]
      if (state === undefined) return []
      return ACTIONS.filter((action) => takes(state, action, requestOf(credential)))
    },

    act: (index, action, open, origin) =>
      Effect.gen(function* () {
        const credential = at(index)
        const refused = refusalOf(credential, action, origin)
        if (refused !== undefined) return refused
        // Only a sign-in to the target a choice waits on goes on counting how often it was asked again.
        if (action._tag !== "SignInTo" || "role" in action) credential.again = undefined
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
        // `refusalOf` takes no other action in a block with no state. Every state but
        // Unavailable was reached with the provider open, and Unavailable takes CheckAgain alone.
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
            yield* host.update((emit) => move(credential, signedOut(credential, provider), emit))
            return accepted
          case "SignIn": {
            const offered = offeredMethod(provider, action.method)
            if ("refused" in offered) return offered.refused
            const { method } = offered
            const picked = yield* formTargets(credential, provider, state, action, origin)
            if ("refused" in picked) return picked.refused
            const { returnTo } = credential
            yield* stop(credential)
            yield* host.update((emit) => move(credential, signingIn(method.name), emit))
            if (state._tag === "Switching") {
              if (returnTo === undefined)
                return yield* bugInRunbooks(
                  `${credential.slot.id} is switching with no login to go back to`,
                )
              yield* switchSignIn(
                credential,
                open,
                returnTo,
                method.name,
                signInFields(method, requestOf(credential), action.fields),
                picked.chosen,
              )
              return accepted
            }
            yield* signIn(
              credential,
              provider,
              method.name,
              signInFields(method, requestOf(credential), action.fields),
              picked.chosen,
            )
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
              return yield* changeTarget(
                credential,
                provider,
                state,
                action.level,
                action.id,
                origin,
              )
            break
          case "ChangeTarget":
            if (state._tag === "Ready")
              return yield* changeLevel(credential, provider, state, action.level)
            break
          case "Switch":
            if (state._tag === "Ready") return yield* switchLevel(credential, provider, state)
            break
          case "Cancel": {
            // Stopping the check can stop a plugin that held the found login in memory
            // (credential/plugin.ts retires a session whose call is given up), so the block
            // looks for the login again, as CheckAgain does, rather than offering it as found.
            if (state._tag === "Confirming") return yield* checkAgain(credential, open)
            // A switch's sign-in given up is back to its form, and the form's Cancel to the Ready block it
            // started from, its login read again: nothing was signed out.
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
            // Back to the Ready block the sign-in started from, its login read again; a first sign-in is signed out.
            if (state._tag === "SigningInTo") {
              const { returnTo } = credential
              yield* stop(credential)
              if (returnTo === undefined)
                return yield* signOut(
                  credential,
                  provider,
                  state,
                  new CredentialError({ kind: "cancelled", message: "The sign-in was cancelled." }),
                )
              yield* start(credential, () => backTo(credential, provider, returnTo))
              return accepted
            }
            // A change of a Ready block's target selected nothing yet: Cancel goes back to the Ready it was.
            let back = readyBefore(credential)
            if (back !== undefined && credential.switched) {
              // The provider may hold the choice it is selecting already, so the block's end of it says what
              // runs get. Cancel waits for it, and comes too late if the choice was taken.
              yield* host.unlocked(credential.settled.await)
              const now = at(credential.slot.index)
              back = now === credential && !host.closing() ? readyBefore(credential) : undefined
              if (back === undefined)
                return { _tag: "NotAllowed", state: now.state?._tag ?? "Blocked" } as const
            }
            if (back !== undefined) {
              yield* stop(credential)
              yield* start(credential, () => Effect.succeed(back))
              return accepted
            }
            return yield* signOut(
              credential,
              provider,
              state,
              new CredentialError({ kind: "cancelled", message: "The sign-in was cancelled." }),
            )
          }
          case "SignInTo": {
            // `refusalOf` took a role in a Ready block, and a level and id in a ChoosingTarget, alone.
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
            const fixable = fixableRow(state, action.role)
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
            return yield* signOut(credential, provider, state, undefined)
        }
        return yield* bugInRunbooks(
          `${state._tag} took ${action._tag}, which TAKEN_IN does not list`,
        )
      }),

    handle: (index) => ({ env: readEnv(at(index)) }),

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
      // A login kept for a block's first detection goes with the block.
      for (const block of resuming.keys()) if (!still.has(block)) resuming.delete(block)
      // Each block left in `before` stops.
      const stopped = Array.from(before.values(), (credential) =>
        retire(credential, still.has(credential.slot.id)),
      )
      return Effect.all(stopped, { discard: true })
    },

    storeSizes: () => ({ credentials: credentials.size, resuming: resuming.size }),

    syncRows,

    roleEnv: (index) => {
      const { slot, state } = at(index)
      const { reach } = slot.block
      const rows = state?._tag === "Ready" ? state.reach : undefined
      return new Map(
        reach === undefined
          ? []
          : (rows ?? []).map((row) => [roleEnvName(reach.env, row.role), row.id ?? ""] as const),
      )
    },

    recheck: (index, roles) => {
      const credential = at(index)
      const { state } = credential
      if (state?._tag !== "Ready") return Effect.void
      const wanted = new Set(roles.map(roleKey))
      const targets = (state.reach ?? []).flatMap(({ role, id }) =>
        id !== undefined && wanted.has(roleKey(role)) ? [{ role, id }] : [],
      )
      return targets.length === 0 ? Effect.void : check(credential, targets)
    },

    check: (asked) =>
      Effect.forEach(
        asked,
        ({ index, targets }) => {
          const credential = credentials.get(index)
          return credential === undefined
            ? Effect.void
            : Effect.asVoid(Effect.forkIn(check(credential, targets), host.scope))
        },
        { discard: true },
      ),

    outputs: (index) => {
      const { slot } = at(index)
      const env = host.store.get(slot.id)
      if (env === undefined) return undefined
      return new Map(
        env.values.flatMap((value) => {
          const decl = Object.hasOwn(slot.outputs, value.name)
            ? slot.outputs[value.name]
            : undefined
          if (decl === undefined || !value.to.includes("output")) return []
          return [
            [
              value.name,
              hold(decl.sensitive || value.sensitive, Redacted.value(value.value)),
            ] as const,
          ]
        }),
      )
    },
  }
}
