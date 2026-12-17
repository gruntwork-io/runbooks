import { Effect, Option, Redacted, Result, Schema } from "effect"
import type { BlockId, ViewData, ViewInput } from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import { maskOutput } from "../domain/exec/outputValues.ts"
import { type Held, reveal } from "./held.ts"
import { LIMITS, type ViewDataView } from "./protocol.ts"

export const shownValue = <A extends FieldValue>(held: Held<A>): A | string =>
  held.sensitive ? maskOutput(Redacted.make(templateText(reveal(held)))) : held.value

export const viewInputOf = (
  values: ReadonlyMap<string, Held<FieldValue>>,
  outputs: ReadonlyMap<BlockId, ReadonlyMap<string, Held<string>>>,
  rest: Pick<ViewInput, "roots" | "repository">,
): ViewInput => ({
  values: new Map(Array.from(values, ([name, held]) => [name, shownValue(held)])),
  outputs: new Map(
    Array.from(outputs, ([block, keys]) => [
      block,
      new Map(Array.from(keys, ([key, held]) => [key, String(shownValue(held))])),
    ]),
  ),
  ...rest,
})

export const viewReadKey = (props: string, input: ViewInput): string =>
  JSON.stringify([
    props,
    Array.from(input.values),
    Array.from(input.outputs, ([block, keys]) => [block, Array.from(keys)]),
    input.roots,
    Option.getOrNull(input.repository),
  ])

export function keptViewData(
  schema: ViewData<any, unknown, any>["schema"],
  data: unknown,
): ViewDataView {
  const encoded = Result.flatMap(Schema.encodeUnknownResult(schema)(data), (json) =>
    Schema.decodeUnknownResult(Schema.Json)(json),
  )
  if (Result.isFailure(encoded)) return { _tag: "Unencodable" }
  return JSON.stringify(encoded.success).length > LIMITS.maxViewDataChars
    ? { _tag: "TooLarge" }
    : { _tag: "Read", data: encoded.success }
}

export interface BoundedRead {
  readonly view: ViewDataView
  readonly failure?: string
}

const messageOf = (defect: unknown): string =>
  defect instanceof Error
    ? defect.message
    : typeof defect === "string"
      ? defect
      : `a ${typeof defect}, not an Error`

export const boundedRead = (
  read: Effect.Effect<unknown>,
  schema: ViewData<any, unknown, any>["schema"],
): Effect.Effect<BoundedRead> =>
  read.pipe(
    Effect.timeoutOption(LIMITS.viewDataTimeLimitMillis),
    Effect.map(
      Option.match({
        onNone: (): BoundedRead => ({ view: { _tag: "TookTooLong" } }),
        onSome: (data): BoundedRead => ({ view: keptViewData(schema, data) }),
      }),
    ),
    Effect.catchDefect((defect) =>
      Effect.succeed<BoundedRead>({ view: { _tag: "ReadFailed" }, failure: messageOf(defect) }),
    ),
  )
