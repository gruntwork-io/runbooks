/**
 * The rules for an Admonition with an id and confirmationText, whose
 * confirmation is an output later blocks can wait on. The app and
 * `runbooks test` both apply them, so a runbook the app refuses fails its
 * tests too.
 */

/** The output a confirmed Admonition with an id sets. */
export const CONFIRMED_OUTPUT = "CONFIRMED"

/** Why a gated Admonition's confirmation matters, for its error messages. */
export const GATE_PURPOSE =
  "An Admonition with an id and confirmationText sets its CONFIRMED output when its confirmation button is clicked, so later blocks can wait on it."

export const ADMONITION_TYPES = ["note", "info", "warning", "danger"] as const

export interface GateProps {
  readonly id?: unknown
  readonly type?: unknown
  readonly confirmationText?: unknown
  readonly closable?: unknown
  readonly allowPermanentHide?: unknown
}

/**
 * Whether an Admonition's confirmation is an output: it has an id and
 * confirmationText. An id alone, which Admonition used to ignore, keeps it a
 * plain callout, so runbooks that set one still render as they did.
 */
export const isGated = (props: GateProps): boolean =>
  props.id !== undefined && props.confirmationText !== undefined

/** Whether a boolean prop is on, however MDX or the CLI's parser spelled it. */
const isOn = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== false && value !== "false"

/**
 * What's wrong with a gated Admonition's props, as the end of a sentence that
 * starts with the block, or null when nothing is.
 */
export function gateProblem({
  id,
  type,
  confirmationText,
  closable,
  allowPermanentHide,
}: GateProps): string | null {
  if (typeof id !== "string" || !id) return "needs a non-empty id."
  if (!(ADMONITION_TYPES as readonly unknown[]).includes(type)) {
    return `has type "${String(type)}". Valid types are: ${ADMONITION_TYPES.map((t) => `"${t}"`).join(", ")}.`
  }
  if (typeof confirmationText !== "string" || !confirmationText.trim()) {
    return "needs confirmationText, the label of the button that confirms it."
  }
  if (isOn(closable)) return "can't be closable: closed, it could never be confirmed."
  if (isOn(allowPermanentHide)) {
    return "can't use allowPermanentHide: hidden, it could never be confirmed."
  }
  return null
}
