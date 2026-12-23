import { Schema } from "effect"
import { BlockId, CredentialError, LeftOut, Requirement } from "@runbooks/blocks-core/contract"
import { IconName, PathKind } from "@runbooks/blocks-core/form"
import { cutText } from "../cut-text.ts"
import { markedOneLine, startMarkedWithin } from "../document/invisible.ts"
import { TreeNode } from "../document/tree.ts"
import {
  FieldChoices,
  Identity,
  type IdentityKind,
  Level,
  Method,
  ReachStatus,
  Target,
} from "./provider.ts"

export const EXPIRY_WARNING_MILLIS = 5 * 60_000

export const MAX_PROVIDER_WORDS = 2_000

const COUNT = new Intl.NumberFormat("en-US")

const ASTRAL = /[\u{10000}-\u{10FFFF}]/gu

const cutNote = (text: string): string =>
  `… cut here: the provider's text is ${COUNT.format(text.length - (text.match(ASTRAL)?.length ?? 0))} characters long.`

export function providerWords(text: string): string {
  if (text.length <= MAX_PROVIDER_WORDS) return text
  const note = cutNote(text)
  return cutText(text, MAX_PROVIDER_WORDS - note.length) + note
}

export const MAX_UNMET_NAME = 200

export function unmetName(name: string): string {
  return name.length <= MAX_UNMET_NAME ? name : `${cutText(name, MAX_UNMET_NAME - 1)}…`
}

export function targetText(text: string): string {
  return text.length <= MAX_ROW_NAME ? text : `${cutText(text, MAX_ROW_NAME - 1)}…`
}

export function shownTargetName(text: string): string {
  if (text.length <= MAX_ROW_NAME) {
    const marked = markedOneLine(text)
    if (marked.length <= MAX_ROW_NAME) return marked
  }
  const start = cutText(text, MAX_ROW_NAME)
  return `${markedOneLine(startMarkedWithin(start, MAX_ROW_NAME - 1, markedOneLine))}…`
}

export const MethodLookView = Schema.Struct({
  icon: Schema.optionalKey(IconName),
  description: Schema.optionalKey(TreeNode),
  submit: Schema.optionalKey(Schema.String),
  help: Schema.Array(Schema.Struct({ question: Schema.String, answer: TreeNode })),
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

export const MethodView = Schema.Struct({
  ...Method.fields,
  defaults: Schema.Record(Schema.String, Schema.String),
  look: Schema.optionalKey(MethodLookView),
})
export type MethodView = typeof MethodView.Type

export const canSignInWith = (method: Pick<MethodView, "fields" | "unavailable">): boolean =>
  method.unavailable === undefined ||
  (method.unavailable.kind === "notConfigured" && method.fields.length > 0)

export const RowStatus = Schema.Literals([
  ...ReachStatus.literals,
  "pending",
  "notNeeded",
  "unchecked",
  "invalid",
])
export type RowStatus = typeof RowStatus.Type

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

export const holdsRun = (status: RowStatus): boolean => ROW_STATUS[status].holdsRun

export const signInFixes = (status: RowStatus): boolean => ROW_STATUS[status].signInFixes

export function whyUnreached(status: RowStatus): string | undefined {
  return ROW_STATUS[status].why
}

/** What a login that can't sign in to another target is called, and undefined for a person's, which can. */
export function machineLogin(kind: IdentityKind): string | undefined {
  switch (kind) {
    case "user":
    case "guest":
      return undefined
    case "servicePrincipal":
      return "A service principal"
    case "serviceAccount":
      return "A service account"
    case "role":
      return "A role"
  }
}

export const MAX_ROW_NAME = 200

export const ReachRow = Schema.Struct({
  role: Schema.String,
  label: Schema.optionalKey(Schema.String),
  when: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  status: RowStatus,
  message: Schema.optionalKey(Schema.String),
  pendingOn: Schema.optionalKey(Schema.Array(BlockId)),
})
export type ReachRow = typeof ReachRow.Type

export const SignInToPurpose = Schema.Union([
  Schema.TaggedStruct("Role", { role: Schema.String }),
  Schema.TaggedStruct("Choice", { level: Schema.String, target: Target }),
])
export type SignInToPurpose = typeof SignInToPurpose.Type

export const MAX_FORM_TARGETS = 100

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
  optionsMore: Schema.optionalKey(LeftOut),
})
export type LevelChoice = typeof LevelChoice.Type

export const CredentialState = Schema.Union([
  Schema.TaggedStruct("Detecting", {}),
  Schema.TaggedStruct("Found", { identity: Identity, source: Schema.String }),
  Schema.TaggedStruct("Confirming", { identity: Identity, source: Schema.String }),
  Schema.TaggedStruct("SignedOut", {
    methods: Schema.Array(MethodView),
    defaultMethod: Schema.optionalKey(Schema.String),
    nothingFound: Schema.optionalKey(Schema.Literal(true)),
    nothingFoundHint: Schema.optionalKey(Schema.String),
    choices: Schema.optionalKey(Schema.Array(LevelChoice)),
    lastError: Schema.optionalKey(CredentialError),
  }),
  Schema.TaggedStruct("SigningIn", {
    method: Schema.String,
    url: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String),
    waiting: Schema.Boolean,
  }),
  Schema.TaggedStruct("ChoosingTarget", {
    level: Level,
    options: Schema.Array(Target),
    chosen: Schema.Record(Schema.String, Schema.NullOr(Target)),
    identity: Schema.optionalKey(Identity),
    current: Schema.optionalKey(Schema.NullOr(Schema.String)),
    note: Schema.optionalKey(Schema.String),
    hint: Schema.optionalKey(Schema.String),
    needsSignIn: Schema.optionalKey(
      Schema.Struct({ ...Target.fields, message: Schema.optionalKey(Schema.String) }),
    ),
    lastError: Schema.optionalKey(CredentialError),
  }),
  Schema.TaggedStruct("RequirementNotMet", {
    identity: Schema.optionalKey(Identity),
    unmet: Schema.Array(Requirement),
    unmetMore: Schema.optionalKey(LeftOut),
    message: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("Ready", {
    identity: Identity,
    source: Schema.String,
    reach: Schema.optionalKey(Schema.Array(ReachRow)),

    change: Schema.optionalKey(Schema.Struct({ level: Schema.String, label: Schema.String })),
    switch: Schema.optionalKey(Schema.Struct({ level: Schema.String, label: Schema.String })),
  }),
  Schema.TaggedStruct("Switching", {
    identity: Identity,
    source: Schema.String,
    methods: Schema.Array(MethodView),
    defaultMethod: Schema.optionalKey(Schema.String),
    choices: Schema.Array(LevelChoice),
    lastError: Schema.optionalKey(CredentialError),
  }),
  Schema.TaggedStruct("SigningInTo", {
    identity: Identity,
    source: Schema.String,
    purpose: SignInToPurpose,
    url: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String),
    waiting: Schema.Boolean,
    reach: Schema.optionalKey(Schema.Array(ReachRow)),
  }),
  Schema.TaggedStruct("Expired", { identity: Identity }),
  Schema.TaggedStruct("Unavailable", { error: CredentialError }),
])
export type CredentialState = typeof CredentialState.Type
export type CredentialStateTag = CredentialState["_tag"]

export const CredentialAction = Schema.Union([
  Schema.TaggedStruct("Confirm", {}),
  Schema.TaggedStruct("Decline", {}),
  Schema.TaggedStruct("SignIn", {
    method: Schema.String,
    fields: Schema.Record(Schema.String, Schema.Redacted(Schema.String)),
    targets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    typed: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.TaggedStruct("Cancel", {}),
  Schema.TaggedStruct("ChooseTarget", { level: Schema.String, id: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("ChangeTarget", { level: Schema.String }),
  Schema.TaggedStruct("Switch", { level: Schema.String }),
  Schema.TaggedStruct("CheckAgain", {
    targets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.TaggedStruct("SignInTo", { role: Schema.String }),
  Schema.TaggedStruct("SignInTo", { level: Schema.String, id: Schema.String }),
  Schema.TaggedStruct("SignOut", {}),
])
export type CredentialAction = typeof CredentialAction.Type
