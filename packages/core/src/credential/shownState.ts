import { Schema } from "effect"
import { CredentialError, MAX_TARGET_CHARS } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { MASK } from "../domain/exec/outputValues.ts"
import { redactor } from "../domain/vcs/redact.ts"
import { type CredentialState, type LevelChoice, type ReachRow } from "./lifecycle.ts"
import {
  type Identity,
  mapChoiceTexts,
  MAX_FOUND_IN_CHARS,
  type MethodField,
  type Target,
} from "./provider.ts"

declare const SHOWN: unique symbol

export type ShownState = CredentialState & { readonly [SHOWN]: true }

type Hide = (text: string) => string

const encodeError = Schema.encodeSync(CredentialError)
const decodeError = Schema.decodeSync(CredentialError)

/** Each id's number, and the one id each masked text of a list stands for, both kept for good. */
export type Places = {
  readonly numbers: Map<string, number>
  readonly owners: Map<string, string>
}

export const newPlaces = (): Places => ({ numbers: new Map(), owners: new Map() })

const ownerOf = (text: string, id: string, list: string, { owners }: Places): string => {
  const key = JSON.stringify([list, text])
  const owner = owners.get(key) ?? id
  owners.set(key, owner)
  return owner
}

const numbered = (text: string, id: string, list: string, places: Places): string => {
  const { numbers } = places
  let place = numbers.get(id) ?? numbers.size + 1
  while (ownerOf(`${text} (${place})`, id, list, places) !== id)
    place = Math.max(place, ...numbers.values()) + 1
  numbers.set(id, place)
  return `${text} (${place})`
}

/** A masked text stays with the first id its list shows as it, so a late pick names no other. */
export const plainOrNumbered = (text: string, id: string, list: string, places: Places): string =>
  ownerOf(text, id, list, places) === id ? text : numbered(text, id, list, places)

/** Different ids that mask alike are numbered, so that a pick names one. */
export const shownIds = (
  hide: Hide,
  places: Places,
  list: string,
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
    if (text === id) return text
    return alike.has(text)
      ? numbered(text, id, list, places)
      : plainOrNumbered(text, id, list, places)
  })
}

/** A current or default: shown as its id in the list, and if unlisted never as one of the others. */
export const shownBeside = (
  hide: Hide,
  places: Places,
  list: string,
  ids: ReadonlyArray<string>,
  id: string,
): string => {
  const shown = shownIds(hide, places, list, ids)
  const at = ids.indexOf(id)
  if (at >= 0) return shown[at] ?? MASK
  const text = hide(id)
  if (text === id) return text
  return shown.includes(text)
    ? numbered(text, id, list, places)
    : plainOrNumbered(text, id, list, places)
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
  list: string,
  options: ReadonlyArray<Target>,
): ReadonlyArray<Target> => {
  const ids = shownIds(
    hide,
    places,
    list,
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

/** The list a sign-in form's field is, apart from a level's, which its name alone is. */
export const fieldList = (method: string, field: string): string => `${method}/${field}`

/** A numbered choice's label carries the number too, so that two rows never read alike. */
const labelOf = (label: string, hidden: string, shown: string): string => {
  if (shown === hidden) return label
  if (label.includes(hidden)) return label.replaceAll(hidden, () => shown)
  return label + shown.slice(hidden.length)
}

const fieldOf = (hide: Hide, places: Places, list: string, field: MethodField): MethodField => {
  if (field.secret || field.choices === undefined) return field
  const values = shownIds(hide, places, list, choiceValuesOf(field))
  return {
    ...field,
    choices: field.choices.map((choice, at) => {
      const shown = values[at] ?? MASK
      const hidden = mapChoiceTexts(choice, hide)
      return { ...hidden, value: shown, label: labelOf(hidden.label, hide(choice.value), shown) }
    }),
  }
}

const methodsOf = <
  M extends {
    readonly name: string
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
    fields: method.fields.map((field) =>
      fieldOf(hide, places, fieldList(method.name, field.name), field),
    ),
    defaults: Object.fromEntries(
      Object.entries(method.defaults).map(([name, value]) => {
        const field = method.fields.find((each) => each.name === name)
        const list = fieldList(method.name, name)
        return [name, shownBeside(hide, places, list, choiceValuesOf(field), value)]
      }),
    ),
    ...(method.unavailable === undefined ? {} : { unavailable: errorOf(hide, method.unavailable) }),
  }))

const choicesOf = (
  hide: Hide,
  places: Places,
  choices: ReadonlyArray<LevelChoice>,
): ReadonlyArray<LevelChoice> =>
  choices.map((choice) => ({
    ...choice,
    options: optionsOf(hide, places, choice.level.name, choice.options),
  }))

const rowsOf = (hide: Hide, rows: ReadonlyArray<ReachRow>): ReadonlyArray<ReachRow> =>
  rows.map((row) => ({
    ...row,
    ...(row.label === undefined ? {} : { label: hide(row.label) }),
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
        options: optionsOf(hide, places, state.level.name, state.options),
        ...(state.current === undefined || state.current === null
          ? {}
          : {
              current: shownBeside(
                hide,
                places,
                state.level.name,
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
                ...targetOf(
                  hide,
                  state.needsSignIn,
                  shownIds(hide, places, state.level.name, [state.needsSignIn.id])[0],
                ),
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
  places: Places = newPlaces(),
): ShownState => hiding(redactor(values, { mark: MASK }), places, state) as ShownState
