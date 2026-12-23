import {
  type CredentialState,
  providerWords,
  shownTargetName,
} from "@runbooks/core/credential/lifecycle"
import { type Identity, mapChoiceTexts, type Target } from "@runbooks/core/credential/provider"
import { markedOneLine } from "@runbooks/core/document/invisible"
import { bugInRunbooksError } from "@runbooks/core/errors/bug"
import {
  type Approval,
  type ApprovalTarget,
  type CredentialApproval,
  isTaskApproval,
} from "@runbooks/core/protocol"

const targetForAgent = (target: Target): Target => ({
  ...target,
  name: shownTargetName(target.name),
})

const chosenForAgent = (target: Target | null): Target | null =>
  target === null ? null : targetForAgent(target)

const chosenAtLevels = (
  chosen: Readonly<Record<string, Target | null>>,
): Record<string, Target | null> =>
  Object.fromEntries(Object.entries(chosen).map(([level, at]) => [level, chosenForAgent(at)]))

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

const promptsForAgent = <State extends { readonly url?: string; readonly code?: string }>(
  state: State,
): State => ({
  ...state,
  ...(state.url === undefined ? {} : { url: markedOneLine(providerWords(state.url)) }),
  ...(state.code === undefined ? {} : { code: shownTargetName(state.code) }),
})

const reachForAgent = (rows: Reach): Reach =>
  rows.map((row) => (row.name === undefined ? row : { ...row, name: shownTargetName(row.name) }))

const methodForAgent = (method: SignedOut["methods"][number]): SignedOut["methods"][number] => ({
  ...method,
  fields: method.fields.map((field) =>
    field.secret || field.choices === undefined
      ? field
      : {
          ...field,
          choices: field.choices.map((choice) => mapChoiceTexts(choice, shownTargetName)),
        },
  ),
})

export function stateForAgent(state: CredentialState): CredentialState {
  switch (state._tag) {
    case "Detecting":
    case "Unavailable":
      return state
    case "SigningIn":
      return promptsForAgent(state)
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
    case "Switching":
      return {
        ...state,
        identity: identityForAgent(state.identity),
        methods: state.methods.map(methodForAgent),
        choices: state.choices.map((choice) => ({
          ...choice,
          options: choice.options.map(targetForAgent),
        })),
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
        ...promptsForAgent(state),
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

const approvalTargetForAgent = (target: ApprovalTarget): ApprovalTarget => ({
  ...(target.level === undefined ? {} : { level: shownTargetName(target.level) }),
  ...(target.role === undefined ? {} : { role: shownTargetName(target.role) }),
  ...(target.id === undefined
    ? {}
    : { id: target.id === null ? null : shownTargetName(target.id) }),
  ...(target.name === undefined ? {} : { name: shownTargetName(target.name) }),
})

export const credentialApprovalForAgent = (
  approval: typeof CredentialApproval.Type,
): typeof CredentialApproval.Type =>
  approval.target === undefined
    ? approval
    : { ...approval, target: approvalTargetForAgent(approval.target) }

export const approvalForAgent = (approval: Approval): Approval =>
  isTaskApproval(approval) ? approval : credentialApprovalForAgent(approval)
