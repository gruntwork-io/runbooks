/**
 * What an agent's tools give of the text a sign-in block's provider sends:
 * the principal, the names of targets and of what a field lists, and an
 * identity's warnings. It comes from the account and the machine the
 * provider reads, so it may hold anything, and a window draws it as text it
 * did not write (app-renderer's `ScriptText`). An agent is given it as
 * the window shows it:
 *
 * - A name, the principal's too, is one line of at most `MAX_ROW_NAME`
 *   characters, each invisible character, tab and line break written as
 *   its code point, a lone surrogate too, the cut never inside a mark
 *   (`shownTargetName`). A long one is cut, as `needsSignIn.name` is by the
 *   engine, so a name as long as a line the provider may send does not
 *   make the whole result too large.
 * - A warning is a message cut to a page of the provider's words
 *   (`providerWords`), as the engine cuts every other message, then marked
 *   as one line, as the window draws it.
 *
 * A target's id, which an action sends back, is left as it is: every tool
 * writes its invisible characters as marks (`markedJson`), and an argument
 * that holds a mark is refused, saying to send the character itself
 * (`markedInput.ts`). A message the engine already cut (`providerWords`) and
 * the plugin's own labels and field names are left to that pass too.
 *
 * Marking twice changes nothing, and cutting a name again does not cut it
 * further, so the engine's own `shownTargetName` of a name is given as it is.
 */
import {
  type CredentialState,
  providerWords,
  shownTargetName,
} from "@runbooks/core/credential/lifecycle"
import type { Identity, Target } from "@runbooks/core/credential/provider"
import { markedOneLine } from "@runbooks/core/document/invisible"
import { bugInRunbooksError } from "@runbooks/core/errors/bug"

/** `target`, its name a line (`shownTargetName`). */
const targetForAgent = (target: Target): Target => ({
  ...target,
  name: shownTargetName(target.name),
})

/** `target`, as a level chose it: a target, or none. */
const chosenForAgent = (target: Target | null): Target | null =>
  target === null ? null : targetForAgent(target)

/** `chosen`, a target or none at each level by name, each target's name a line. */
const chosenAtLevels = (
  chosen: Readonly<Record<string, Target | null>>,
): Record<string, Target | null> =>
  Object.fromEntries(Object.entries(chosen).map(([level, at]) => [level, chosenForAgent(at)]))

/** `identity` with its principal and each target's name a line, and each warning cut to a page and marked as a line. */
const identityForAgent = (identity: Identity): Identity => ({
  ...identity,
  principal: shownTargetName(identity.principal),
  targets: chosenAtLevels(identity.targets),
  ...(identity.warnings === undefined
    ? {}
    : {
        warnings: identity.warnings.map(({ message }) => ({
          message: markedOneLine(providerWords(message)),
        })),
      }),
})

type Ready = Extract<CredentialState, { readonly _tag: "Ready" }>
type SignedOut = Extract<CredentialState, { readonly _tag: "SignedOut" }>
type Reach = NonNullable<Ready["reach"]>

/** `rows`, each row's name a line. */
const reachForAgent = (rows: Reach): Reach =>
  rows.map((row) => (row.name === undefined ? row : { ...row, name: shownTargetName(row.name) }))

/** `method`, each label of a field's choices a line. A choice's value, which a sign-in sends, stays. */
const methodForAgent = (method: SignedOut["methods"][number]): SignedOut["methods"][number] => ({
  ...method,
  fields: method.fields.map((field) =>
    field.secret || field.choices === undefined
      ? field
      : {
          ...field,
          choices: field.choices.map(({ value, label }) => ({
            value,
            label: shownTargetName(label),
          })),
        },
  ),
})

/**
 * `state` with the provider's text in it given as this module's comment
 * says: every principal, name, label and warning. A state that holds none
 * is returned as it is.
 */
export function stateForAgent(state: CredentialState): CredentialState {
  switch (state._tag) {
    case "Detecting":
    case "SigningIn":
    case "Unavailable":
      return state
    case "Found":
    case "Confirming":
    case "Expired":
      return { ...state, identity: identityForAgent(state.identity) }
    case "SignedOut":
      return {
        ...state,
        methods: state.methods.map(methodForAgent),
        ...(state.choices === undefined
          ? {}
          : {
              choices: state.choices.map((choice) => ({
                ...choice,
                options: choice.options.map(targetForAgent),
              })),
            }),
      }
    case "ChoosingTarget":
      return {
        ...state,
        options: state.options.map(targetForAgent),
        chosen: chosenAtLevels(state.chosen),
        ...(state.identity === undefined ? {} : { identity: identityForAgent(state.identity) }),
        ...(state.needsSignIn === undefined
          ? {}
          : {
              needsSignIn: { ...state.needsSignIn, name: shownTargetName(state.needsSignIn.name) },
            }),
      }
    case "RequirementNotMet":
      return state.identity === undefined
        ? state
        : { ...state, identity: identityForAgent(state.identity) }
    case "Ready":
      return {
        ...state,
        identity: identityForAgent(state.identity),
        ...(state.reach === undefined ? {} : { reach: reachForAgent(state.reach) }),
      }
    case "SigningInTo":
      return {
        ...state,
        identity: identityForAgent(state.identity),
        purpose:
          state.purpose._tag === "Role"
            ? state.purpose
            : { ...state.purpose, target: targetForAgent(state.purpose.target) },
        ...(state.reach === undefined ? {} : { reach: reachForAgent(state.reach) }),
      }
    default: {
      const unhandled: never = state
      throw bugInRunbooksError(`stateForAgent has no case for ${JSON.stringify(unhandled)}`)
    }
  }
}
