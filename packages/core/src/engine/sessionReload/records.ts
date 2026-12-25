import { type Form, isUntouched, keptValues, reloadedValues, samePrefills } from "../form.ts"
import { type Keeps, NOTHING_KEPT, withoutPerson } from "../nextFiles.ts"
import type { BlockForm, BlockRecord, FieldRenders, Submit } from "../session.ts"

const NEVER_SUBMITTED: Submit = { state: "never" }

export const giveTimeAgain = (fieldRenders: Map<string, FieldRenders>): void => {
  for (const [field, queue] of fieldRenders)
    if (queue.held === 0) fieldRenders.delete(field)
    else queue.spentMillis = 0
}

export type Before =
  | { readonly _tag: "New" }
  | {
      readonly _tag: "Kept" | "StartsOver"
      readonly record: BlockRecord
      readonly stays: boolean
    }

const keptForm = ({ now, start, submit }: BlockForm, fresh: Form): BlockForm => {
  if (samePrefills(start, fresh)) return { now, start: fresh, submit }
  return {
    now: keptValues(fresh, now),
    start: fresh,
    submit: submit.state === "never" ? submit : { ...submit, last: keptValues(fresh, submit.last) },
  }
}

export const reloadedRecord = (
  before: Before,
  fresh: Form | undefined,
  hasSubmit = false,
): BlockRecord => {
  const kept = before._tag === "Kept" ? before.record : undefined
  const had = before._tag === "New" ? undefined : before.record
  const values = had?.form?.now
  const untouched = hasSubmit && had?.form?.submit.state === "never" && isUntouched(had.form.now)
  const fieldRenders = kept?.fieldRenders ?? new Map<string, FieldRenders>()
  giveTimeAgain(fieldRenders)
  return {
    run: kept?.run,
    wrote: kept?.wrote,
    form:
      fresh === undefined
        ? undefined
        : kept?.form !== undefined
          ? keptForm(kept.form, fresh)
          : {
              now: values === undefined || untouched ? fresh : reloadedValues(fresh, values),
              start: fresh,
              submit: NEVER_SUBMITTED,
            },
    notices: kept?.notices,
    fieldRenders,
    published: had?.published,
    statusLogged: had?.statusLogged,
    actionsLogged: had?.actionsLogged,
    fieldsLogged: had?.fieldsLogged,
    onDisk: had?.onDisk,
    viewData:
      had?.viewData === undefined
        ? undefined
        : {
            shown: had.viewData.shown,
            asked:
              before._tag !== "New" && (before.stays || had.viewData.asked?.ended === true)
                ? had.viewData.asked
                : undefined,
          },
    viewDataStarted: had?.viewDataStarted,
    viewDataFailuresLogged: had?.viewDataFailuresLogged,
    nextFiles: undefined,
    nextFilesStarted: had?.nextFilesStarted,
    readsChanged: withoutPerson(kept?.readsChanged),
    held: NOTHING_KEPT,
    wroteNothing: kept?.wroteNothing ?? false,
    keptElsewhere: kept?.keptElsewhere ?? new Map<string, Keeps>(),
    shownLogged: undefined,
    markdownFilled: new Map(),
    nextRun: undefined,
    nextRunScripts: undefined,
    readPlaces: undefined,
    request: undefined,
    entered: had?.entered,
    markedDone: had?.markedDone ?? false,
  }
}

export const NEW: Before = { _tag: "New" }
