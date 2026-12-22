import { Schema } from "effect"
import { CredentialError, MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { MASK } from "../domain/exec/outputValues.ts"
import { redactor } from "../domain/vcs/redact.ts"
import { type CredentialState, type LevelChoice, type ReachRow } from "./lifecycle.ts"
import { type Identity, MAX_FOUND_IN_CHARS, type MethodField, type Target } from "./provider.ts"

declare const SHOWN: unique symbol

export type ShownState = CredentialState & { readonly [SHOWN]: true }

type Hide = (text: string) => string

const encodeError = Schema.encodeSync(CredentialError)
const decodeError = Schema.decodeSync(CredentialError)

/** Each masked id's number, kept for good, so that a number never comes to stand for another id. */
export type Places = Map<string, number>

const numbered = (text: string, id: string, places: Places): string => {
  const place = places.get(id) ?? places.size + 1
  places.set(id, place)
  return `${text} (${place})`
}

/** Different ids that mask alike are numbered, so that a pick names one. */
export const shownIds = (
  hide: Hide,
  places: Places,
  ids: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const shown = ids.map(hide)
  const first = new Map<string, string>()
  const alike = new Set<string>()
  for (const [at, text] of shown.entries()) {
    const id = ids[at] ?? ""
    const other = first.get(text)
    if (other === undefined) first.set(text, id)
    else if (other !== id) alike.add(text)
  }
  return shown.map((text, at) => {
    const id = ids[at] ?? ""
    return text !== id && alike.has(text) ? numbered(text, id, places) : text
  })
}

/** A current or default: shown as its id in the list, and if unlisted never as one of the others. */
export const shownBeside = (
  hide: Hide,
  places: Places,
  ids: ReadonlyArray<string>,
  id: string,
): string => {
  const shown = shownIds(hide, places, ids)
  const at = ids.indexOf(id)
  if (at >= 0) return shown[at] ?? MASK
  const text = hide(id)
  return text !== id && shown.includes(text) ? numbered(text, id, places) : text
}

const targetOf = (hide: Hide, target: Target, id = hide(target.id)): Target => ({
  ...target,
  id,
  name: target.name === target.id ? id : hide(target.name),
  ...(target.foundIn === undefined
    ? {}
    : { foundIn: target.foundIn.map((where) => cutText(hide(where), MAX_FOUND_IN_CHARS)) }),
})

const optionsOf = (
  hide: Hide,
  places: Places,
  options: ReadonlyArray<Target>,
): ReadonlyArray<Target> => {
  const ids = shownIds(
    hide,
    places,
    options.map(({ id }) => id),
  )
  return options.map((option, at) => targetOf(hide, option, ids[at]))
}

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

const choiceValuesOf = (field: MethodField | undefined): ReadonlyArray<string> =>
  field === undefined || field.secret ? [] : (field.choices ?? []).map(({ value }) => value)

const fieldOf = (hide: Hide, places: Places, field: MethodField): MethodField => {
  if (field.secret || field.choices === undefined) return field
  const values = shownIds(hide, places, choiceValuesOf(field))
  return {
    ...field,
    choices: field.choices.map(({ label }, at) => ({
      value: values[at] ?? MASK,
      label: hide(label),
    })),
  }
}

const methodsOf = <
  M extends {
    readonly unavailable?: CredentialError
    readonly defaults: Readonly<Record<string, string>>
    readonly fields: ReadonlyArray<MethodField>
  },
>(
  hide: Hide,
  places: Places,
  methods: ReadonlyArray<M>,
): ReadonlyArray<M> =>
  methods.map((method) => ({
    ...method,
    fields: method.fields.map((field) => fieldOf(hide, places, field)),
    defaults: Object.fromEntries(
      Object.entries(method.defaults).map(([name, value]) => {
        const field = method.fields.find((each) => each.name === name)
        return [name, shownBeside(hide, places, choiceValuesOf(field), value)]
      }),
    ),
    ...(method.unavailable === undefined ? {} : { unavailable: errorOf(hide, method.unavailable) }),
  }))

const choicesOf = (
  hide: Hide,
  places: Places,
  choices: ReadonlyArray<LevelChoice>,
): ReadonlyArray<LevelChoice> =>
  choices.map((choice) => ({ ...choice, options: optionsOf(hide, places, choice.options) }))

const rowsOf = (hide: Hide, rows: ReadonlyArray<ReachRow>): ReadonlyArray<ReachRow> =>
  rows.map((row) => ({
    ...row,
    ...(row.id === undefined ? {} : { id: hide(row.id) }),
    ...(row.name === undefined ? {} : { name: hide(row.name) }),
    ...(row.message === undefined ? {} : { message: hide(row.message) }),
  }))

const hiding = (hide: Hide, places: Places, state: CredentialState): CredentialState => {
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
        methods: methodsOf(hide, places, state.methods),
        ...(state.choices === undefined ? {} : { choices: choicesOf(hide, places, state.choices) }),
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
        options: optionsOf(hide, places, state.options),
        ...(state.current === undefined || state.current === null
          ? {}
          : {
              current: shownBeside(
                hide,
                places,
                state.options.map(({ id }) => id),
                state.current,
              ),
            }),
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
        methods: methodsOf(hide, places, state.methods),
        choices: choicesOf(hide, places, state.choices),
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

/** Masked ids a client sends back are mapped to the real ones by `unmaskedAction` in the engine. */
export const shownState = (
  state: CredentialState,
  values: ReadonlyArray<string>,
  places: Places = new Map(),
): ShownState => hiding(redactor(values, { mark: MASK }), places, state) as ShownState
