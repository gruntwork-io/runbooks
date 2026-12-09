/**
 * One lifecycle for every credential block, owned by the engine. A provider
 * answers calls; the engine moves the block between these states and the
 * engine protocol carries each one to every client. Confirming a detected
 * credential, asking to sign in again before expiry, unsetting stale
 * variables and saving the session are written once, against these states.
 *
 * The lifecycle starts once the block is trusted and its `outputs` sources
 * are done. Before that the block is `Blocked`, like any other.
 */
import { Schema } from "effect"
import {
  BlockId,
  CredentialError,
  type CredentialRequest,
  LeftOut,
  Requirement,
} from "@runbooks/blocks-core/contract"
import { IconName, PathKind } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { cutText } from "../cut-text.ts"
import { markedInvisible, markedOneLine, startMarkedWithin } from "../document/invisible.ts"
import { TreeNode } from "../document/tree.ts"
import { FieldChoices, Identity, Level, Method, ReachStatus, Target } from "./provider.ts"

/**
 * How long before expiry the block asks to sign in again: 5 minutes, as
 * today. It is also how close to expiry a plugin's `env` refreshes a
 * credential: `envResult`'s description in plugin/credential.schema.json
 * states the same 5 minutes, and plugins built from that schema keep them,
 * so a change here is a protocol change.
 */
export const EXPIRY_WARNING_MILLIS = 5 * 60_000

/**
 * The most of a provider's words, such as an error's message, that a
 * client is given or draws, in UTF-16 code units, the cut's note
 * included: a page, well below the plugin's 1,048,576-byte line.
 */
export const MAX_PROVIDER_WORDS = 2_000

const COUNT = new Intl.NumberFormat("en-US")

/** Each character past U+FFFF, which takes two UTF-16 code units. */
const ASTRAL = /[\u{10000}-\u{10FFFF}]/gu

/** What cut words end with: how long they were, in characters (code points). */
const cutNote = (text: string): string =>
  `… cut here: the provider's text is ${COUNT.format(text.length - (text.match(ASTRAL)?.length ?? 0))} characters long.`

/**
 * A provider's words as every client gets them: `text` whole when it
 * fits MAX_PROVIDER_WORDS, else its start and a note of how long it was,
 * in MAX_PROVIDER_WORDS in all, never ending in half a character
 * (`cutText`). Words it gave back come back unchanged, so the engine and
 * a window that both cut agree.
 */
export function providerWords(text: string): string {
  if (text.length <= MAX_PROVIDER_WORDS) return text
  const note = cutNote(text)
  return cutText(text, MAX_PROVIDER_WORDS - note.length) + note
}

/**
 * The longest name of what a login lacks (a scope or role in `unmet`)
 * that a block's state keeps, in UTF-16 code units: a longer one is cut to
 * fit with an ellipsis.
 */
export const MAX_UNMET_NAME = 200

/**
 * A name of what a login lacks as every client gets it: `name` whole when
 * it fits MAX_UNMET_NAME, else its start and "…" in MAX_UNMET_NAME in all,
 * never ending in half a character (`cutText`). A name it gave back comes
 * back unchanged, so the engine and a window that both cut agree.
 */
export function unmetName(name: string): string {
  return name.length <= MAX_UNMET_NAME ? name : `${cutText(name, MAX_UNMET_NAME - 1)}…`
}

/**
 * A target's text, an id, a name, a level or a role, as an approval carries
 * it: `text` whole when it fits MAX_ROW_NAME, else its start and "…" in
 * MAX_ROW_NAME in all, never ending in half a character (`cutText`).
 */
export function targetText(text: string): string {
  return text.length <= MAX_ROW_NAME ? text : `${cutText(text, MAX_ROW_NAME - 1)}…`
}

/**
 * A provider's name for a target, as every client gets it: one line, each
 * invisible character, tab and line break written as a mark that names its
 * code point (`markedOneLine`), cut to MAX_ROW_NAME with "…", never inside
 * a mark or half a character. A window, a log and an agent alike read it
 * without a character that reorders or hides the text around it.
 */
export function shownTargetName(text: string): string {
  if (text.length <= MAX_ROW_NAME) {
    const marked = markedOneLine(text)
    if (marked.length <= MAX_ROW_NAME) return marked
  }
  // A start past MAX_ROW_NAME marks to more than that, so the rest of a long text is never read.
  const start = cutText(text, MAX_ROW_NAME)
  return `${markedOneLine(startMarkedWithin(start, MAX_ROW_NAME - 1, markedOneLine))}…`
}

/**
 * The block's look of a sign-in method (`MethodLook`), its markdown parsed
 * as the window walks it (`markdownTree`), or, where it is longer than
 * `MAX_BLOCK_MARKDOWN_CHARS`, its text alone in a root.
 */
export const MethodLookView = Schema.Struct({
  icon: Schema.optionalKey(IconName),
  /** What the method does, under the tabs. */
  description: Schema.optionalKey(TreeNode),
  /** The sign-in button's words. Absent: the window's own. */
  submit: Schema.optionalKey(Schema.String),
  /** Disclosures under the button, each a question and its answer. */
  help: Schema.Array(Schema.Struct({ question: Schema.String, answer: TreeNode })),
  /**
   * By field name: an example of what to type, shown in the empty box, a
   * line under the field, the list to pick its value from (the contract's
   * `FieldPicker`), and the path it takes, which the window offers to pick
   * in the OS's dialog, never a secret field's.
   */
  fields: Schema.Record(
    Schema.String,
    Schema.Struct({
      placeholder: Schema.optionalKey(Schema.String),
      help: Schema.optionalKey(TreeNode),
      picker: Schema.optionalKey(
        Schema.Struct({
          choices: FieldChoices,
          search: Schema.String,
          noMatch: Schema.String,
          none: Schema.optionalKey(Schema.String),
        }),
      ),
      browse: Schema.optionalKey(Schema.Struct({ kind: PathKind })),
    }),
  ),
})
export type MethodLookView = typeof MethodLookView.Type

/** A sign-in method as the view draws it: the provider's method with the block's defaults and look filled in. */
export const MethodView = Schema.Struct({
  ...Method.fields,
  /** From the block's `methodDefaults`. Never holds a secret field. */
  defaults: Schema.Record(Schema.String, Schema.String),
  /** From the block's `methodLooks`. Absent: the block gives none for the method. */
  look: Schema.optionalKey(MethodLookView),
})
export type MethodView = typeof MethodView.Type

/**
 * Whether a sign-in may use `method`: any its provider does not mark
 * unavailable, and one it marks `notConfigured` that has a field to give,
 * since the provider judges that by the environment alone, and the block's
 * fields or the person's typing may set it up. Its `unavailable` is then a
 * note on the method, and the provider refuses a sign-in still not set up.
 * Any other kind, and a method with no field to give, cannot be used.
 */
export const canSignInWith = (method: Pick<MethodView, "fields" | "unavailable">): boolean =>
  method.unavailable === undefined ||
  (method.unavailable.kind === "notConfigured" && method.fields.length > 0)

/**
 * Where a role's target stands: what a check last answered (`ReachStatus`),
 * `pending` while the id it reads has no value yet, `notNeeded` for an
 * optional role whose id is empty, `unchecked` before the first answer for
 * the id it has now, `invalid` for an id that is no target of the level
 * (the row's message says why, and it has no id): the provider is never
 * asked about it.
 */
export const RowStatus = Schema.Literals([
  ...ReachStatus.literals,
  "pending",
  "notNeeded",
  "unchecked",
  "invalid",
])
export type RowStatus = typeof RowStatus.Type

/**
 * What each status of a role's row means, one entry each, so a status
 * added to `RowStatus` fails the build until it says: whether a step that
 * needs the role waits (`holdsRun`), whether a sign-in to the target may
 * fix it (`signInFixes`: it wants the person, or the check could not
 * tell), and why the target cannot be reached, as a phrase for after a
 * comma (`why`), absent for a status that says it can be, or says nothing
 * about it.
 */
const ROW_STATUS: {
  readonly [S in RowStatus]: {
    readonly holdsRun: boolean
    readonly signInFixes: boolean
    readonly why?: string
  }
} = {
  reachable: { holdsRun: false, signInFixes: false },
  needsMfa: { holdsRun: true, signInFixes: true, why: "which needs MFA" },
  needsSignIn: { holdsRun: true, signInFixes: true, why: "which needs a sign-in" },
  noAccess: { holdsRun: true, signInFixes: false, why: "which the sign-in has no access to" },
  unknown: { holdsRun: true, signInFixes: true, why: "which couldn't be checked" },
  pending: { holdsRun: false, signInFixes: false },
  notNeeded: { holdsRun: false, signInFixes: false },
  unchecked: { holdsRun: false, signInFixes: false },
  invalid: { holdsRun: true, signInFixes: false, why: "whose ID can't be used" },
}

/** Whether a step that needs a role waits while its row has `status`: the sign-in cannot reach the target. */
export const holdsRun = (status: RowStatus): boolean => ROW_STATUS[status].holdsRun

/** Whether a sign-in to the target of a row with `status` may fix it. */
export const signInFixes = (status: RowStatus): boolean => ROW_STATUS[status].signInFixes

/**
 * Why a row's tenant cannot be reached, as a phrase for after a comma:
 * "which needs MFA". None for a status that says it can be, or that says
 * nothing about it (`pending`, `notNeeded`, `unchecked`). Every client that
 * says why a run waits for a role uses it.
 */
export function whyUnreached(status: RowStatus): string | undefined {
  return ROW_STATUS[status].why
}

/** The most of a target's name, in UTF-16 code units, that a row keeps: a page of text, cut as a provider's words are. */
export const MAX_ROW_NAME = 200

/**
 * One role of a credential block that lists them (`Reach`), as the view
 * shows it and a run waits on it: what the role is for, the target it
 * names, and whether the sign-in can reach it.
 */
export const ReachRow = Schema.Struct({
  role: Schema.String,
  label: Schema.optionalKey(Schema.String),
  when: Schema.optionalKey(Schema.String),
  /** The target's id: absent while pending, and for a role not needed. */
  id: Schema.optionalKey(Schema.String),
  /** What the provider calls the target, when it said. */
  name: Schema.optionalKey(Schema.String),
  status: RowStatus,
  /** Why it is not reachable, in the provider's words. */
  message: Schema.optionalKey(Schema.String),
  /** The blocks whose outputs a pending id reads that have not given them yet. */
  pendingOn: Schema.optionalKey(Schema.Array(BlockId)),
})
export type ReachRow = typeof ReachRow.Type

/**
 * What a sign-in to one more target is for: the target of a role a Ready
 * block lists, or the target the person was choosing, which wants them to
 * sign in first (`ChoosingTarget.needsSignIn`).
 */
export const SignInToPurpose = Schema.Union([
  Schema.TaggedStruct("Role", { role: Schema.String }),
  Schema.TaggedStruct("Choice", { level: Schema.String, target: Target }),
])
export type SignInToPurpose = typeof SignInToPurpose.Type

/**
 * The most targets a sign-in form lists at one level. A provider that
 * lists more has the rest counted in `LevelChoice.optionsMore`, and the
 * person types one of them where the level takes a typed target.
 */
export const MAX_FORM_TARGETS = 100

/**
 * A level the sign-in form asks (`CredentialRequest.levelLooks`): the
 * provider's level, the block's words for it, its markdown parsed, and
 * the targets the provider listed there at the block's last detection.
 */
export const LevelChoice = Schema.Struct({
  level: Level,
  look: Schema.Struct({
    label: Schema.String,
    typed: Schema.optionalKey(
      Schema.Struct({
        label: Schema.String,
        placeholder: Schema.optionalKey(Schema.String),
        help: Schema.optionalKey(TreeNode),
      }),
    ),
  }),
  options: Schema.Array(Target).check(Schema.isMaxLength(MAX_FORM_TARGETS)),
  /** How many targets the provider listed that `options` leaves out, present only when it left some. */
  optionsMore: Schema.optionalKey(LeftOut),
})
export type LevelChoice = typeof LevelChoice.Type

export const CredentialState = Schema.Union([
  Schema.TaggedStruct("Detecting", {}),
  /** A login was found in a source and the block pins nothing, so the person confirms it. */
  Schema.TaggedStruct("Found", { identity: Identity, source: Schema.String }),
  /** A found login the person confirmed, while the provider checks it and lists its targets. */
  Schema.TaggedStruct("Confirming", { identity: Identity, source: Schema.String }),
  Schema.TaggedStruct("SignedOut", {
    methods: Schema.Array(MethodView),
    defaultMethod: Schema.optionalKey(Schema.String),
    /**
     * Detection just looked in each of the block's sources and found no
     * login, which the view says. Absent once anything else signed the
     * block out: a found login declined or refused, a sign-in that failed,
     * a sign-out, or a block that looks nowhere.
     */
    nothingFound: Schema.optionalKey(Schema.Literal(true)),
    /**
     * The block's words for what to do when nothing is found
     * (`CredentialRequest.nothingFoundHint`), whenever the block gives
     * them: a view says them with `nothingFound`.
     */
    nothingFoundHint: Schema.optionalKey(Schema.String),
    /**
     * The levels the sign-in form asks, in order, each with the targets
     * listed there. A SignIn's `targets` and `typed` choose at these levels, and only
     * these; the engine asks every other level chosen before sign-in once
     * the sign-in starts. Absent: the form asks none.
     */
    choices: Schema.optionalKey(Schema.Array(LevelChoice)),
    /** Why the last attempt did not sign in: cancelled, access denied. */
    lastError: Schema.optionalKey(CredentialError),
  }),
  /**
   * The sign-in's prompts add up: a device flow shows its URL and code, then
   * says it is waiting, and the person still needs the code.
   */
  Schema.TaggedStruct("SigningIn", {
    method: Schema.String,
    /** The page to open, from an `OpenUrl` prompt. */
    url: Schema.optionalKey(Schema.String),
    /** The code to enter, from `OpenUrl` or `ShowCode`. */
    code: Schema.optionalKey(Schema.String),
    /** False until the provider says it is waiting on the person. */
    waiting: Schema.Boolean,
  }),
  /**
   * One level is being chosen. Before sign-in (GitAuth's provider and host)
   * there is no identity yet.
   */
  Schema.TaggedStruct("ChoosingTarget", {
    level: Level,
    options: Schema.Array(Target),
    /** Levels chosen so far, by level name: null where the level has none. */
    chosen: Schema.Record(Schema.String, Schema.NullOr(Target)),
    identity: Schema.optionalKey(Identity),
    /**
     * Set while the person changes a Ready block's target: the id of the
     * target the block has at this level now, null when it has none there,
     * which the view marks. Absent while choosing for the first time.
     */
    current: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /**
     * Why the choice is asked again, in the engine's words, when the person
     * did not just change it: a sign-in to one more target ended and the
     * provider has none made. Absent otherwise.
     */
    note: Schema.optionalKey(Schema.String),
    /**
     * The target at this level that the provider answered `interactionRequired`
     * for when the choice was committed: the person signs in to it
     * (`SignInTo`) first, and the choice goes on from there. `message` is the
     * provider's words, or why the last sign-in to it did not finish.
     */
    needsSignIn: Schema.optionalKey(
      Schema.Struct({ ...Target.fields, message: Schema.optionalKey(Schema.String) }),
    ),
    /**
     * Why the last choice of a Ready block's change did not go through: the
     * provider refused it or could not list the next level. The block keeps
     * the login it had, and the picker stays at the level that was being
     * chosen, for another choice or Cancel. Absent otherwise.
     */
    lastError: Schema.optionalKey(CredentialError),
  }),
  Schema.TaggedStruct("RequirementNotMet", {
    /**
     * Who lacks them, when the engine already holds the identity: a target
     * chosen after sign-in. A detection or sign-in the provider refused with
     * `requirementNotMet` names nobody.
     */
    identity: Schema.optionalKey(Identity),
    unmet: Schema.Array(Requirement),
    /** How many scopes and roles it lacks that `unmet` leaves out (the engine's `shownUnmet`). */
    unmetMore: Schema.optionalKey(LeftOut),
    /**
     * The provider's `requirementNotMet` message, in its words: what the
     * login lacks, such as the scopes it names. Text it was given may be in
     * it, so a window draws it as plain text, bounded.
     */
    message: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("Ready", {
    identity: Identity,
    source: Schema.String,
    /** Each role the block lists (`Reach`), in its order. Absent for a block that lists none, and before the first look at them. */
    reach: Schema.optionalKey(Schema.Array(ReachRow)),

    /**
     * The level the view offers a button to change: the first level after
     * sign-in that the block does not pin. Present only for a block whose
     * request asks for it (`CredentialRequest.offersChange`); the engine
     * takes ChangeTarget at any such level either way.
     */
    change: Schema.optionalKey(Schema.Struct({ level: Schema.String, label: Schema.String })),
    /**
     * The level the view offers a button to switch: a level chosen before
     * sign-in that the block's sign-in form asks (`SignedOut.choices`), as
     * GitAuth's host, when it offers a choice. The login is made at one
     * target there, so another is a new sign-in: Switch lists the targets
     * and the sign-in methods, and the block keeps the login it has until
     * the new one is made. Present only where the block pins every other
     * level chosen before sign-in, so the form asks them all.
     */
    switch: Schema.optionalKey(Schema.Struct({ level: Schema.String, label: Schema.String })),
  }),
  /**
   * A Ready block's person signs in at another target of a level the form
   * asks (`Ready.switch`), with the sign-in methods, as SignedOut shows
   * them. The block holds the login it had (`identity`), which it goes back
   * to when the person cancels, and which a sign-in that fails or is given
   * up leaves as it was; it is not Ready meanwhile, so what needs its login
   * waits. A sign-in that ends well replaces the login.
   */
  Schema.TaggedStruct("Switching", {
    identity: Identity,
    source: Schema.String,
    methods: Schema.Array(MethodView),
    defaultMethod: Schema.optionalKey(Schema.String),
    /** The levels the sign-in form asks, with the targets listed now: the one the block has is marked `default`. */
    choices: Schema.Array(LevelChoice),
    /** Why the last sign-in did not switch: it failed. Absent after a sign-in that was given up. */
    lastError: Schema.optionalKey(CredentialError),
  }),
  /**
   * The person signs in to one more target the block lists a role for (the
   * `SignInTo` action), with the sign-in's own method. The block is not
   * Ready meanwhile, so what needs its login waits: the provider's chosen
   * target is not the sign-in's until it ends. The prompts add up as a
   * `SigningIn`'s do.
   */
  Schema.TaggedStruct("SigningInTo", {
    identity: Identity,
    source: Schema.String,
    purpose: SignInToPurpose,
    url: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String),
    waiting: Schema.Boolean,
    reach: Schema.optionalKey(Schema.Array(ReachRow)),
  }),
  /** Within `EXPIRY_WARNING_MILLIS` of expiry, or past it. `identity.expiresAt` says which. */
  Schema.TaggedStruct("Expired", { identity: Identity }),
  /** The provider cannot serve the block: its tool is missing, its binary failed its hash. */
  Schema.TaggedStruct("Unavailable", { error: CredentialError }),
])
export type CredentialState = typeof CredentialState.Type
export type CredentialStateTag = CredentialState["_tag"]

/** What a person or agent may ask of a credential block. The engine refuses one its state does not allow. */
export const CredentialAction = Schema.Union([
  /** Use the login that was found. */
  Schema.TaggedStruct("Confirm", {}),
  /** Do not use it; show the sign-in methods. */
  Schema.TaggedStruct("Decline", {}),
  Schema.TaggedStruct("SignIn", {
    method: Schema.String,
    /** Secret fields travel from the client to the engine and never back. */
    fields: Schema.Record(Schema.String, Schema.Redacted(Schema.String)),
    /**
     * The target id chosen at each level SignedOut's `choices` asks, by
     * level name, from the targets listed there at the block's last
     * detection: an id the listing lacks is refused, as after a Check
     * again that dropped it. A level it leaves out is asked after, as
     * ChoosingTarget.
     */
    targets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    /**
     * The text typed at a level SignedOut's `choices` asks that takes a
     * typed target (`Level.typed`), by level name, which the provider
     * checks before the sign-in starts. A level is in `targets` or here,
     * never both.
     */
    typed: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.TaggedStruct("Cancel", {}),
  /** A null `id` chooses no target, at an optional level only. */
  Schema.TaggedStruct("ChooseTarget", { level: Schema.String, id: Schema.NullOr(Schema.String) }),
  /**
   * Choose another target at `level` for a Ready block: the block lists the
   * level's targets and waits for the choice, which Cancel gives up, back to
   * the Ready it was.
   */
  Schema.TaggedStruct("ChangeTarget", { level: Schema.String }),
  /**
   * Sign in to another target at `level` for a Ready block (`Ready.switch`):
   * the block lists the level's targets and the sign-in methods and waits
   * for a SignIn, keeping the login it has until that ends well. Cancel
   * gives the switch up, back to the Ready it was.
   */
  Schema.TaggedStruct("Switch", { level: Schema.String }),
  /** Look in the detection sources again. */
  Schema.TaggedStruct("CheckAgain", {
    /**
     * The target id picked at each level SignedOut's `choices` asks, by
     * level name, from the targets listed there: look in the detection
     * sources at those targets alone, on a provider of the block's own
     * that it keeps only if a login is found there, which waits to be
     * confirmed (Found). Nothing found leaves the block signed out, with
     * the provider and the listing it had. Taken from SignedOut alone. An
     * empty one is a CheckAgain without it.
     */
    targets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  /** Sign in to the target of one role of a Ready block (`ReachRow`) that the sign-in cannot reach yet. */
  Schema.TaggedStruct("SignInTo", { role: Schema.String }),
  /** Sign in to the target a choice in progress named (`ChoosingTarget.needsSignIn`), then go on with the choice. */
  Schema.TaggedStruct("SignInTo", { level: Schema.String, id: Schema.String }),
  Schema.TaggedStruct("SignOut", {}),
])
export type CredentialAction = typeof CredentialAction.Type

/**
 * Every move the engine may make. The engine's tests check each transition
 * it makes against this table. A state that lists itself may change its
 * fields in place: the next level to choose, a sign-in's prompts, a
 * refreshed credential's expiry.
 */
export const TRANSITIONS: {
  readonly [S in CredentialStateTag]: ReadonlyArray<CredentialStateTag>
} = {
  Detecting: ["Found", "Ready", "ChoosingTarget", "SignedOut", "RequirementNotMet", "Unavailable"],
  Found: ["Confirming", "SignedOut"],
  /** Cancel looks for the login again: a plugin that held it may have stopped with the check. */
  Confirming: ["Ready", "ChoosingTarget", "SignedOut", "Detecting"],
  SignedOut: ["SigningIn", "ChoosingTarget", "Detecting"],
  SigningIn: [
    "SigningIn",
    "Ready",
    "ChoosingTarget",
    "RequirementNotMet",
    "SignedOut",
    "Switching",
    "Unavailable",
  ],
  ChoosingTarget: [
    "ChoosingTarget",
    "SigningIn",
    "SigningInTo",
    "Ready",
    "RequirementNotMet",
    "SignedOut",
  ],
  RequirementNotMet: ["SigningIn", "Detecting", "SignedOut"],
  Ready: ["Ready", "Expired", "ChoosingTarget", "SigningInTo", "Switching", "SignedOut"],
  /** Cancel goes back to the Ready it was, or to what reading its login again says. */
  Switching: ["SigningIn", "Ready", "ChoosingTarget", "SignedOut", "Unavailable"],
  /**
   * Ends where it was: Ready, its login read again; the choice that named
   * the target, asked again; or the login is gone.
   */
  SigningInTo: ["SigningInTo", "Ready", "ChoosingTarget", "SignedOut"],
  Expired: ["SigningIn", "Detecting", "SignedOut"],
  Unavailable: ["Detecting", "SignedOut"],
}

const encodeError = Schema.encodeSync(CredentialError)
const decodeError = Schema.decodeSync(CredentialError)

/**
 * `error` with the provider's words in place of its own: `message`, and
 * `unmet`, `unmetMore` and `interaction` when given; every other field as it
 * was.
 */
export const withWords = (
  error: CredentialError,
  words: Pick<CredentialError, "message"> &
    Partial<Pick<CredentialError, "unmet" | "unmetMore" | "interaction">>,
): CredentialError => decodeError({ ...encodeError(error), ...words })

/** What a RequirementNotMet's status says in the engine's own words. */
const LACKS = "The signed-in identity does not hold what the block requires."

/**
 * The block's status for every client that does not draw the auth view:
 * dependents, the progress bar, the CLI and MCP. The block's env and
 * outputs exist only while it is `Done`, so `Expired` withdraws them.
 *
 * The provider's words in an error are for an agent or a terminal to
 * read, so each invisible character in them is marked
 * (`markedInvisible`). A RequirementNotMet's come after the engine's own
 * sentence, labelled as the provider's, so none reads as the engine's.
 * An Unavailable's error is the provider's or the engine's, which its
 * message does not say, so it is not labelled.
 */
export function statusOf(state: CredentialState): BlockStatus {
  switch (state._tag) {
    case "Detecting":
    case "Confirming":
    case "SigningIn":
    case "SigningInTo":
      return { _tag: "Running" }
    case "Found":
    case "SignedOut":
    case "ChoosingTarget":
    case "Switching":
      return { _tag: "Idle" }
    case "Ready":
      return { _tag: "Done", outcome: "success" }
    case "RequirementNotMet":
      return {
        _tag: "Failed",
        error: new CredentialError({
          kind: "requirementNotMet",
          message:
            state.message === undefined
              ? LACKS
              : `${LACKS} The provider said: ${markedInvisible(state.message)}`,
          unmet: state.unmet,
          ...(state.unmetMore === undefined ? {} : { unmetMore: state.unmetMore }),
        }),
      }
    case "Expired":
      return {
        _tag: "Failed",
        error: new CredentialError({ kind: "expired", message: "The credential has expired." }),
      }
    case "Unavailable":
      return {
        _tag: "Failed",
        error: withWords(state.error, { message: markedInvisible(state.error.message) }),
      }
  }
}

/**
 * A detected login is used with no click when the block pins what it should
 * match, as the provider checks it against the pins, and waits in `Found`
 * for confirmation when the block pins nothing, as then any login matches.
 */
export function confirmsDetected(request: Pick<CredentialRequest, "pins">): boolean {
  return Object.keys(request.pins).length === 0
}
