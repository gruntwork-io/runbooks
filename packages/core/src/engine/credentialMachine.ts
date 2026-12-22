import { Schema } from "effect"
import { CredentialError, type CredentialRequest } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { CredentialState, CredentialStateTag } from "../credential/lifecycle.ts"
import { markedInvisible } from "../document/invisible.ts"

export const TRANSITIONS: {
  readonly [S in CredentialStateTag]: ReadonlyArray<CredentialStateTag>
} = {
  Detecting: ["Found", "Ready", "ChoosingTarget", "SignedOut", "RequirementNotMet", "Unavailable"],
  Found: ["Confirming", "SignedOut"],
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
  Switching: ["SigningIn", "Ready", "ChoosingTarget", "SignedOut", "Unavailable"],
  SigningInTo: ["SigningInTo", "Ready", "ChoosingTarget", "SignedOut"],
  Expired: ["SigningIn", "Detecting", "SignedOut"],
  Unavailable: ["Detecting", "SignedOut"],
}

const encodeError = Schema.encodeSync(CredentialError)
const decodeError = Schema.decodeSync(CredentialError)

export const withWords = (
  error: CredentialError,
  words: Pick<CredentialError, "message"> &
    Partial<Pick<CredentialError, "unmet" | "unmetMore" | "interaction">>,
): CredentialError => decodeError({ ...encodeError(error), ...words })

const LACKS = "The signed-in identity does not hold what the block requires."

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

export function confirmsDetected(request: Pick<CredentialRequest, "pins">): boolean {
  return Object.keys(request.pins).length === 0
}
