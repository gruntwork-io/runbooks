import { LIMITS } from "@runbooks/core/protocol"

export const CAP_SAID = LIMITS.maxValuesChars.toLocaleString("en-US")

export const overAsJson = (character: '"' | "\\"): string =>
  character.repeat(Math.round(LIMITS.maxValuesChars * 0.6))
