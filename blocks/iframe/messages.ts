import { type FieldView, markedOneLineWithin } from "@runbooks/core/protocol"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { FieldValue } from "@runbooks/blocks-core/form"

const GET_INPUTS = "runbooks:get-inputs"
const SET_OUTPUTS = "runbooks:set-outputs"
const INPUTS = "runbooks:inputs"

export const MAX_OUTPUT_LENGTH = 64 * 1024

export type PageMessage =
  | { readonly kind: "get-inputs" }
  | { readonly kind: "set-outputs"; readonly outputs: Readonly<Record<string, string>> }
  | { readonly kind: "invalid"; readonly error: string }

const shortened = (name: string): string => markedOneLineWithin(name, 60)

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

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
      return {
        kind: "invalid",
        error: `The page sent an unknown message type, "${shortened(data.type)}".`,
      }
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
        error: `The page set output "${shortened(name)}", which the block's outputs prop doesn't list.`,
      }
    if (typeof value !== "string")
      return {
        kind: "invalid",
        error: `The page set output "${shortened(name)}" to a ${typeof value}. Outputs must be strings.`,
      }
    if (value.length > MAX_OUTPUT_LENGTH)
      return {
        kind: "invalid",
        error: `The page set output "${shortened(name)}" to more than ${MAX_OUTPUT_LENGTH} characters.`,
      }
    taken.push([name, value])
  }
  return { kind: "set-outputs", outputs: Object.fromEntries(taken) }
}

export const inputsMessage = (values: Readonly<Record<string, FieldValue>>) => ({
  type: INPUTS,
  inputs: values,
})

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
    return value?._tag === "Shown" && value.value === step.set[name]
  })
  return holds && step.status?._tag === "Idle" ? "submit" : "wait"
}

export function showsPage(shown: string | undefined, page: string): boolean {
  const at = URL.parse(page)
  if (shown === undefined || at === null) return false
  return shown.startsWith(`${at.protocol}//${at.host}/`)
}
