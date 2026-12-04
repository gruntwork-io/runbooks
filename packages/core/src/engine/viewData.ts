/**
 * One read of a block's view data (`ViewData` in the block contract): what
 * it gets, and what the engine keeps of what it gives. When it reads, and
 * which read's result wins, is the session's (session.ts).
 */
import { Effect, Option, Redacted, Result, Schema } from "effect"
import type { BlockId, ViewData, ViewInput } from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import { maskOutput } from "../domain/exec/outputValues.ts"
import { type Held, reveal } from "./held.ts"
import { LIMITS, type ViewDataView } from "./protocol.ts"

/**
 * A held value as a read gets it (`ViewInput`): a sensitive one
 * `<redacted>`, or empty when it is, as a fill shows it. Every client is
 * sent what the read gives.
 */
export const shownValue = <A extends FieldValue>(held: Held<A>): A | string =>
  held.sensitive ? maskOutput(Redacted.make(templateText(reveal(held)))) : held.value

/**
 * What a read gets, as `ViewInput` has it: each value and output as
 * `shownValue` shows it.
 */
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

/**
 * What a read reads, as one text: the block's props (`props`, already a
 * text) and what it gets. Two reads of the same key read the same.
 */
export const viewReadKey = (props: string, input: ViewInput): string =>
  JSON.stringify([
    props,
    Array.from(input.values),
    Array.from(input.outputs, ([block, keys]) => [block, Array.from(keys)]),
    input.roots,
    Option.getOrNull(input.repository),
  ])

/**
 * What the engine keeps of what a read gave (`data`): `Read`, encoded with
 * the block's schema, at most `LIMITS.maxViewDataChars` characters as JSON.
 * The schema's type says it encodes JSON, but a number that isn't finite,
 * or a schema cast to that type, can give a value that isn't, so it is
 * checked here too, as a run's findings are. What fails either is not
 * kept: `Unencodable`, or `TooLarge`.
 */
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

/**
 * What one bounded read gave (`boundedRead`): its view data, and, when it
 * failed (`ReadFailed`), the defect's message as the block wrote it, for
 * the session's log only: no view or event holds it.
 */
export interface BoundedRead {
  readonly view: ViewDataView
  readonly failure?: string
}

/** A defect's message: an Error's own, a string as it is, or what it is otherwise. */
const messageOf = (defect: unknown): string =>
  defect instanceof Error
    ? defect.message
    : typeof defect === "string"
      ? defect
      : `a ${typeof defect}, not an Error`

/**
 * `read`, within the engine's bounds: stopped once it takes over
 * `LIMITS.viewDataTimeLimitMillis` (`TookTooLong`), and what it gave kept
 * as `keptViewData` keeps it. A read that dies, or throws, which the
 * engine's runner makes a defect (`readViewData`), keeps nothing either,
 * and says so (`ReadFailed`), with the defect's message beside it. A read
 * that can't be interrupted runs to its end, past the time limit: a block
 * bounds its own work.
 */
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
