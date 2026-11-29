/**
 * What an Iframe's view and its local page say to each other, through the
 * relay main gives the page's guest (packages/core/src/document/embedMessages.ts),
 * as today's app's protocol has it. The page posts to `parent`, and listens
 * for messages from it, as it would in an iframe:
 *
 * - page to view: `{ type: "runbooks:set-outputs", outputs: { region: "us-east-1" } }`
 *   and `{ type: "runbooks:get-inputs" }`;
 * - view to page: `{ type: "runbooks:inputs", inputs: { ... } }`, the values
 *   of the forms the block's `inputsId` names, a sensitive one `<redacted>`.
 *
 * Pure, so the view's tests check every rule here, and e2e/iframe.spec.ts
 * the wiring.
 */
import type { FieldView } from "@runbooks/core/protocol"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { FieldValue } from "@runbooks/blocks-core/form"

const GET_INPUTS = "runbooks:get-inputs"
const SET_OUTPUTS = "runbooks:set-outputs"
const INPUTS = "runbooks:inputs"

/** The longest value a page may set an output to, in UTF-16 code units: today's. */
export const MAX_OUTPUT_LENGTH = 64 * 1024

export type PageMessage =
  | { readonly kind: "get-inputs" }
  | { readonly kind: "set-outputs"; readonly outputs: Readonly<Record<string, string>> }
  | { readonly kind: "invalid"; readonly error: string }

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * What the page's message `data` asks, for a block whose page may set
 * `declared`, or undefined for data no Runbooks message is: one whose
 * `type` does not start with `runbooks:`, which the page posts for itself.
 * A message the view can't take is `invalid`, with why, whole: nothing of
 * it is set.
 */
export function pageMessageOf(
  data: unknown,
  declared: ReadonlyArray<string>,
): PageMessage | undefined {
  if (!isRecord(data) || typeof data.type !== "string" || !data.type.startsWith("runbooks:"))
    return undefined
  switch (data.type) {
    case GET_INPUTS:
      return { kind: "get-inputs" }
    case SET_OUTPUTS:
      return outputsOf(data.outputs, declared)
    default:
      return { kind: "invalid", error: `The page sent an unknown message type, "${data.type}".` }
  }
}

function outputsOf(outputs: unknown, declared: ReadonlyArray<string>): PageMessage {
  if (declared.length === 0)
    return {
      kind: "invalid",
      error: "The page set outputs, but the block's outputs prop lists none.",
    }
  if (!isRecord(outputs))
    return { kind: "invalid", error: "The page sent `outputs` that isn't an object of strings." }
  const taken: Array<readonly [string, string]> = []
  for (const [name, value] of Object.entries(outputs)) {
    if (!declared.includes(name))
      return {
        kind: "invalid",
        error: `The page set output "${name}", which the block's outputs prop doesn't list.`,
      }
    if (typeof value !== "string")
      return {
        kind: "invalid",
        error: `The page set output "${name}" to a ${typeof value}. Outputs must be strings.`,
      }
    if (value.length > MAX_OUTPUT_LENGTH)
      return {
        kind: "invalid",
        error: `The page set output "${name}" to more than ${MAX_OUTPUT_LENGTH} characters.`,
      }
    taken.push([name, value])
  }
  // fromEntries makes each name an own property, so even a declared
  // `__proto__` can't change the result's prototype.
  return { kind: "set-outputs", outputs: Object.fromEntries(taken) }
}

/** The message that hands the page `values`. */
export const inputsMessage = (values: Readonly<Record<string, FieldValue>>) => ({
  type: INPUTS,
  inputs: values,
})

/**
 * What the view does once the page set `set` since it loaded, with the
 * form's fields and status as the engine last sent them:
 *
 * - `submit`: send RunBlock. The form is ready, and holds what the page
 *   set for each of its outputs, so the submit is of the page's values.
 * - `settled`: nothing. The form is done, so its outputs follow its values.
 * - `wait`: nothing yet. The page has not set every output, the engine has
 *   not yet taken what it set, a value is not one the form takes, or the
 *   form was done before the view reset it (`resetting`), and the engine
 *   has not yet said it is reset.
 */
export function submitStep(step: {
  readonly declared: ReadonlyArray<string>
  readonly set: Readonly<Record<string, string>>
  readonly fields: ReadonlyArray<FieldView> | undefined
  readonly status: BlockStatus | undefined
  readonly resetting: boolean
}): "submit" | "settled" | "wait" {
  if (step.status?._tag === "Done") return step.resetting ? "wait" : "settled"
  const holds = step.declared.every((name) => {
    const value = step.fields?.find((field) => field.name === name)?.value
    // Only a string the page set equals a field's string: an inherited name's value is no string.
    return value?._tag === "Shown" && value.value === step.set[name]
  })
  return holds && step.status?._tag === "Idle" ? "submit" : "wait"
}

/**
 * Whether the guest, at `shown` (undefined before it has a page), shows a
 * page under `page`'s origin: the view takes messages from, and sends
 * values to, only a page of the runbook's assets.
 */
export function showsPage(shown: string | undefined, page: string): boolean {
  const at = URL.parse(page)
  if (shown === undefined || at === null) return false
  return shown.startsWith(`${at.protocol}//${at.host}/`)
}
