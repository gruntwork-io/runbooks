import type { FieldValue } from "@runbooks/blocks-core/form"
import { Effect } from "effect"
import {
  enter,
  fieldErrors,
  fieldsReading,
  type Form,
  namesSecret,
  type PartValues,
  unreviewedOf,
} from "../form.ts"
import type { EngineEvent, Origin, SetValuesResult } from "../protocol.ts"
import type { BlockForm, BlockRecord, Slot } from "../session.ts"
import type { SessionReads } from "../sessionReads.ts"
import type { Resume, SessionSaver } from "../sessionStore.ts"

interface EnterValuesHost extends Pick<SessionReads, "formSourcesOf" | "formNowAt"> {
  readonly heldForm: (slot: Slot) => string | undefined
  readonly updateLogged: <A>(
    change: (emit: (event: EngineEvent) => void) => A,
    by?: Origin,
  ) => Effect.Effect<{ readonly result: A; readonly sequence?: number }>
  readonly recordAt: (index: number) => Pick<BlockRecord, "form">
  readonly countSecret: () => void
  readonly movePlace: (at: number) => void
  readonly valuesSentTo: Set<number>
  readonly changeForm: (
    slot: Slot,
    held: BlockForm,
    form: Form,
    emit: (event: EngineEvent) => void,
  ) => void
  readonly saver: Pick<SessionSaver, "locked">
  readonly resume: Resume | undefined
}

const noForm = (slot: Slot): string =>
  slot.node._tag === "Misconfigured"
    ? `The block's configuration has errors, so it holds no values: ${slot.node.errors.map((e) => e.message).join(" ")}`
    : "The block has no form."

export type EnterValues = ReturnType<typeof makeEnterValues>

export const makeEnterValues = (host: EnterValuesHost) => {
  const { heldForm, updateLogged, recordAt, formSourcesOf, formNowAt } = host
  const { countSecret, movePlace, valuesSentTo, changeForm, saver, resume } = host

  return (
    slot: Slot,
    values: Readonly<Record<string, FieldValue>>,
    origin: Origin,
    parts: PartValues = {},
  ) =>
    Effect.gen(function* () {
      const { result, ...logged } = yield* updateLogged((emit): SetValuesResult => {
        const held = recordAt(slot.index).form
        const refusal = heldForm(slot)
        if (held === undefined || refusal !== undefined) {
          const reason = refusal ?? noForm(slot)
          const rejected = Object.fromEntries(
            [...Object.keys(values), ...Object.keys(parts)].map((key) => [key, reason]),
          )
          return { errors: {}, rejected, unreviewed: [] }
        }
        const sources = formSourcesOf(slot.index)
        const named = new Set([...Object.keys(values), ...Object.keys(parts)])
        if (namesSecret(held.now, sources, named)) countSecret()
        const entered = enter(held.now, values, origin, sources, parts)
        movePlace(slot.index)
        valuesSentTo.add(slot.index)
        changeForm(slot, held, entered.form, emit)
        // Against a form whose saved values are unread, any accepted value may differ.
        if (
          saver.locked() &&
          !resume?.values.has(slot.id) &&
          resume?.resumed.problems.some(
            (problem) => problem._tag === "Unreadable" && problem.blocks.includes(slot.id),
          ) === true &&
          [...named].some((name) => !Object.hasOwn(entered.rejected, name))
        )
          held.confirmations = (held.confirmations ?? 0) + 1
        return {
          errors: Object.fromEntries(fieldErrors(entered.form, sources)),
          rejected: entered.rejected,
          unreviewed: unreviewedOf(entered.form, sources),
        }
      }, origin)
      const form = formNowAt(slot.index)
      const set = [...Object.keys(values), ...Object.keys(parts)].filter(
        (name) => !Object.hasOwn(result.rejected, name),
      )
      const awaited = form === undefined ? new Set<string>() : fieldsReading(form, new Set(set))
      return { slot, awaited, result: { ...result, ...logged } }
    })
}
