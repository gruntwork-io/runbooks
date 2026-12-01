/**
 * A field that holds its linked default as written (`FieldView.linkedDefault`)
 * draws what the default comes to now (`resolvedValue`), or each block it
 * waits for (`unresolved`), in place of its `{{ }}`, after today's link
 * icon. The default as written shows below it, as muted text, as a field's
 * description does, and describes the value to a screen reader. A value
 * that uses a sensitive value shows as hidden. Clear empties the field, so
 * the person types a value of their own; the field's Reset (formView.tsx)
 * links it again.
 *
 * It is one value, where today's form draws a chip for each value the
 * default uses, which the person can type over alone: the engine keeps no
 * value entered in place of a part of a default.
 *
 * Its look is Tailwind's classes here, not app.css's, as the blocks' views
 * draw theirs.
 */
import { Equal } from "effect"
import { Link2, X } from "lucide-react"
import type { FieldView } from "@runbooks/core/protocol"

type FieldValue = NonNullable<FieldView["default"]>
type Entries = { readonly [key: string]: FieldValue }

const isList = (value: FieldValue): value is ReadonlyArray<FieldValue> => Array.isArray(value)
const isEntries = (value: FieldValue): value is Entries =>
  typeof value === "object" && !Array.isArray(value)

/** Whether `field` holds its linked default as written, `value` being what it holds now. */
export const holdsLinkedDefault = (field: FieldView, value: FieldValue | undefined): boolean =>
  field.linkedDefault &&
  field.default !== undefined &&
  value !== undefined &&
  Equal.equals(value, field.default)

/** A value as one line of text: a list or a map as JSON. */
const lineOf = (value: FieldValue): string =>
  typeof value === "object" ? JSON.stringify(value) : String(value)

/** A value as the lines the field shows: a list's items, a map's entries as `key: value`. */
function linesOf(value: FieldValue): ReadonlyArray<string> {
  if (isList(value)) return value.map(lineOf)
  if (isEntries(value))
    return Object.entries(value).map(([key, inner]) => `${key}: ${lineOf(inner)}`)
  return [lineOf(value)]
}

/** What the field shows of its linked default now. */
function ComesTo({ field }: { readonly field: FieldView }) {
  const resolved = field.resolvedValue
  if (resolved?._tag === "Hidden")
    return (
      <span className="block text-muted-foreground italic">Hidden: it uses a sensitive value.</span>
    )
  if (resolved?._tag === "Shown")
    return linesOf(resolved.value).map((line, index) => (
      <span key={index} className="block">
        {line}
      </span>
    ))
  return field.unresolved.map((message) => (
    <span key={message} className="block text-warning-foreground">
      {message}
    </span>
  ))
}

export function LinkedValue({
  labelId,
  field,
  onClear,
}: {
  /** The id of the field's label, which names the value. */
  readonly labelId: string
  readonly field: FieldView
  /** Empties the field for a value of the person's own; absent for one nobody may change. */
  readonly onClear: (() => void) | undefined
}) {
  const writtenId = `${labelId}-default`
  return (
    <>
      <div
        role="group"
        aria-labelledby={labelId}
        aria-describedby={field.default === undefined ? undefined : writtenId}
        className="flex items-start gap-2 rounded-md border border-input bg-card px-3 py-2 text-foreground"
      >
        <Link2 aria-hidden="true" className="mt-1 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 break-words">
          <ComesTo field={field} />
        </div>
        {onClear === undefined ? null : (
          <button
            type="button"
            aria-label="Clear linked value"
            title="Clear linked value"
            className="mt-0.5 shrink-0 cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onClear}
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        )}
      </div>
      {field.default === undefined ? null : (
        <p id={writtenId} className="m-0 text-sm break-words text-muted-foreground">
          Default: <span className="font-mono">{lineOf(field.default)}</span>
        </p>
      )}
    </>
  )
}
