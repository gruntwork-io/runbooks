import { Effect, Option, Result, Schema } from "effect"
import type { BlockId, ReadViewData, ViewData, ViewInput } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { type Held, shownValue } from "./held.ts"
import { LIMITS, viewDataFits, type ViewDataView } from "./protocol.ts"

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
  kind: { readonly passed?: true } = {},
): ViewDataView {
  const encoded = Result.flatMap(Schema.encodeUnknownResult(schema)(data), (json) =>
    Schema.decodeUnknownResult(Schema.Json)(json),
  )
  if (Result.isFailure(encoded)) return { _tag: "Unencodable" }
  const kept = { _tag: "Read", data: encoded.success, ...kind } as const
  return viewDataFits(kept) ? kept : { _tag: "TooLarge" }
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
  schema: ReadViewData<any, unknown, any>["schema"],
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
