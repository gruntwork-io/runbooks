import { Schema } from "effect"
import { CredentialError, MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { MASK } from "../domain/exec/outputValues.ts"
import { redactor } from "../domain/vcs/redact.ts"
import { type CredentialState, type LevelChoice, type ReachRow } from "./lifecycle.ts"
import { type Identity, MAX_FOUND_IN_CHARS, type MethodField, type Target } from "./provider.ts"

declare const SHOWN: unique symbol

/** A state with each held sensitive value masked: `shownState` is the only function that makes one. */
export type ShownState = CredentialState & { readonly [SHOWN]: true }

type Hide = (text: string) => string

const encodeError = Schema.encodeSync(CredentialError)
const decodeError = Schema.decodeSync(CredentialError)

const targetOf = (hide: Hide, target: Target): Target => ({
  ...target,
  id: hide(target.id),
  name: hide(target.name),
  ...(target.foundIn === undefined
    ? {}
    : { foundIn: target.foundIn.map((where) => cutText(hide(where), MAX_FOUND_IN_CHARS)) }),
})

const optionalTargetOf = (hide: Hide, target: Target | null) =>
  target === null ? null : targetOf(hide, target)

const identityOf = (hide: Hide, identity: Identity): Identity => ({
  ...identity,
  principal: hide(identity.principal),
  method: hide(identity.method),
  targets: Object.fromEntries(
    Object.entries(identity.targets).map(([level, target]) => [
      level,
      optionalTargetOf(hide, target),
    ]),
  ),
  ...(identity.warnings === undefined
    ? {}
    : { warnings: identity.warnings.map(({ message }) => ({ message: hide(message) })) }),
})

type Unmet = NonNullable<CredentialError["unmet"]>

const unmetOf = (hide: Hide, unmet: Unmet): Unmet =>
  unmet.map((requirement) =>
    requirement.kind === "scopes"
      ? { kind: "scopes" as const, scopes: requirement.scopes.map(hide) }
      : {
          kind: "roles" as const,
          roles: requirement.roles.map(({ role, scope }) =>
            scope === undefined ? { role: hide(role) } : { role: hide(role), scope: hide(scope) },
          ),
        },
  )

const errorOf = (hide: Hide, error: CredentialError): CredentialError => {
  const { checked, interaction, unmet } = error
  return decodeError({
    ...encodeError(error),
    message: hide(error.message),
    ...(unmet === undefined ? {} : { unmet: unmetOf(hide, unmet) }),
    ...(interaction === undefined
      ? {}
      : {
          interaction: {
            ...interaction,
            id: hide(interaction.id),
            ...(interaction.name === undefined ? {} : { name: hide(interaction.name) }),
          },
        }),
    ...(checked === undefined
      ? {}
      : {
          checked: {
            ...checked,
            refused: checked.refused.map((id) => cutText(hide(id), MAX_TARGET_CHARS)),
            unchecked: checked.unchecked.map(({ target, limit }) => ({
              target: cutText(hide(target), MAX_TARGET_CHARS),
              limit,
            })),
          },
        }),
  })
}

const fieldOf = (hide: Hide, field: MethodField): MethodField =>
  field.secret || field.choices === undefined
    ? field
    : {
        ...field,
        choices: field.choices.map(({ value, label }) => ({
          value: hide(value),
          label: hide(label),
        })),
      }

const methodsOf = <
  M extends {
    readonly unavailable?: CredentialError
    readonly defaults: Readonly<Record<string, string>>
    readonly fields: ReadonlyArray<MethodField>
  },
>(
  hide: Hide,
  methods: ReadonlyArray<M>,
): ReadonlyArray<M> =>
  methods.map((method) => ({
    ...method,
    fields: method.fields.map((field) => fieldOf(hide, field)),
    defaults: Object.fromEntries(
      Object.entries(method.defaults).map(([name, value]) => [name, hide(value)]),
    ),
    ...(method.unavailable === undefined ? {} : { unavailable: errorOf(hide, method.unavailable) }),
  }))

const choicesOf = (hide: Hide, choices: ReadonlyArray<LevelChoice>): ReadonlyArray<LevelChoice> =>
  choices.map((choice) => ({
    ...choice,
    options: choice.options.map((option) => targetOf(hide, option)),
  }))

const rowsOf = (hide: Hide, rows: ReadonlyArray<ReachRow>): ReadonlyArray<ReachRow> =>
  rows.map((row) => ({
    ...row,
    ...(row.id === undefined ? {} : { id: hide(row.id) }),
    ...(row.name === undefined ? {} : { name: hide(row.name) }),
    ...(row.message === undefined ? {} : { message: hide(row.message) }),
  }))

const hiding = (hide: Hide, state: CredentialState): CredentialState => {
  switch (state._tag) {
    case "Detecting":
    case "SigningIn":
      return state
    case "Found":
    case "Confirming":
      return { ...state, identity: identityOf(hide, state.identity), source: hide(state.source) }
    case "SignedOut":
      return {
        ...state,
        methods: methodsOf(hide, state.methods),
        ...(state.choices === undefined ? {} : { choices: choicesOf(hide, state.choices) }),
        ...(state.lastError === undefined ? {} : { lastError: errorOf(hide, state.lastError) }),
      }
    case "ChoosingTarget":
      return {
        ...state,
        chosen: Object.fromEntries(
          Object.entries(state.chosen).map(([level, target]) => [
            level,
            optionalTargetOf(hide, target),
          ]),
        ),
        options: state.options.map((option) => targetOf(hide, option)),
        ...(state.current === undefined || state.current === null
          ? {}
          : { current: hide(state.current) }),
        ...(state.identity === undefined ? {} : { identity: identityOf(hide, state.identity) }),
        ...(state.note === undefined ? {} : { note: hide(state.note) }),
        ...(state.needsSignIn === undefined
          ? {}
          : {
              needsSignIn: {
                ...state.needsSignIn,
                id: hide(state.needsSignIn.id),
                name: hide(state.needsSignIn.name),
                ...(state.needsSignIn.message === undefined
                  ? {}
                  : { message: hide(state.needsSignIn.message) }),
              },
            }),
        ...(state.lastError === undefined ? {} : { lastError: errorOf(hide, state.lastError) }),
      }
    case "RequirementNotMet":
      return {
        ...state,
        unmet: unmetOf(hide, state.unmet),
        ...(state.identity === undefined ? {} : { identity: identityOf(hide, state.identity) }),
        ...(state.message === undefined ? {} : { message: hide(state.message) }),
      }
    case "Ready":
      return {
        ...state,
        identity: identityOf(hide, state.identity),
        source: hide(state.source),
        ...(state.reach === undefined ? {} : { reach: rowsOf(hide, state.reach) }),
      }
    case "Switching":
      return {
        ...state,
        identity: identityOf(hide, state.identity),
        source: hide(state.source),
        methods: methodsOf(hide, state.methods),
        choices: choicesOf(hide, state.choices),
        ...(state.lastError === undefined ? {} : { lastError: errorOf(hide, state.lastError) }),
      }
    case "SigningInTo":
      return {
        ...state,
        identity: identityOf(hide, state.identity),
        source: hide(state.source),
        purpose:
          state.purpose._tag === "Role"
            ? state.purpose
            : { ...state.purpose, target: targetOf(hide, state.purpose.target) },
        ...(state.reach === undefined ? {} : { reach: rowsOf(hide, state.reach) }),
      }
    case "Expired":
      return { ...state, identity: identityOf(hide, state.identity) }
    case "Unavailable":
      return { ...state, error: errorOf(hide, state.error) }
    default: {
      const unhandled: never = state
      return unhandled
    }
  }
}

/** What a client reads of `state`: each held value in it is masked, ids a client sends back too, which `unmaskedAction` in the engine maps to the real one. */
export const shownState = (state: CredentialState, values: ReadonlyArray<string>): ShownState =>
  hiding(redactor(values, { mark: MASK }), state) as ShownState
