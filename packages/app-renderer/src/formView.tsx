/**
 * `FormView`: a form's fields as the engine sends them (`BlockView.fields`),
 * each with a control for its type, its label, whether it is required, its
 * description and its error. It draws the fields it is given, in their order,
 * and decides nothing the engine decides: which fields show, which are
 * read-only, which value is valid.
 *
 * What the person enters goes to the engine as they enter it (`enter`). The
 * field shows what they entered until every value entered in it has been
 * answered and the engine's view of the field either shows it or was read at
 * or after the last answer (`BlockView.sequence`). So an answer or a view
 * that arrives while they type never takes a keystroke back or moves the
 * cursor, and a value entered since by another writer, such as an agent,
 * shows. A sensitive field's value never comes back (`Hidden`), so its box
 * holds only what the person typed in it.
 *
 * Fields are drawn in runs of one section each, as the engine orders them
 * (`BlockView.sections`): a section that starts folded (`collapsed`), or
 * folds though it starts open (`foldable`), has a heading that opens and
 * closes it, today's small muted toggle with its chevron
 * (CollapsibleToggle.tsx, as GitClone's Additional Settings); any other is
 * a heading over a rule. After each section, outside its fold, it draws a
 * mount a block's view may draw into (`SectionMount`). A field the person
 * can change back to its default has a Reset that sends the default. One
 * that holds a template (`FieldView.parts`), its linked default or, once
 * the person leaves its box, a value typed with `{{ }}` that renders,
 * draws it as today's chips (`templateValue.tsx`): a chip types over its
 * part alone, as `SetValues` takes it (`parts`), and shows what was typed
 * until the engine has caught up, as a field does; the field's Reset,
 * which a value typed over a part also shows, links the whole of it again;
 * its Clear puts the focus in the control that takes its place. A value
 * typed over a part that reads a secret shows as one (`Hidden`), as the
 * engine's view of it does. A map whose linked default is one template
 * for the whole map draws the entries it comes to, once it comes to some,
 * as a map's rows (`linkedEntries`).
 *
 * A field's error, a rule's as well as "is required", shows once the person
 * leaves the field, or presses the block's run (`ShownErrors`), as today's.
 *
 * A text field that takes a path (`FieldView.browse`) has today's Browse…
 * beside its box, which asks for the OS's dialog (`pick`, `pickPath.ts`)
 * and enters what the person picks as if they had typed it, then shows the
 * field's error, as leaving it does. Why no path came shows under it.
 *
 * A text field of several lines that holds markdown (`FieldView.markdown`),
 * such as a pull request's description, has today's Write and Preview over
 * its box (`writeAndPreview.tsx`): Preview shows what the engine makes of the
 * text the run will send (`FieldView.resolvedValue`, else the value), which
 * the window asks it for (`preview`).
 *
 * It looks as today's form does (BoilerplateInputsForm.tsx, FormControls.tsx),
 * with today's Buttons (`@runbooks/ui/button`).
 *
 * Field types are a closed set: the switch over them names every one.
 */
import { Popover, PopoverContent, PopoverPortal, PopoverTrigger } from "@radix-ui/react-popover"
import { SectionMount, SlotMount, useOptions, usePlaceholder } from "./fieldSlots.tsx"
import {
  Tooltip,
  TooltipArrow,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { CommandEmpty, CommandInput, CommandItem, CommandList, CommandRoot } from "cmdk"
import { Effect, Equal, Exit, Function } from "effect"
import {
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  FolderOpen,
  Info,
  RotateCcw,
  X,
} from "lucide-react"
import { Fragment, type FocusEvent, type ReactNode, useId, useState } from "react"
import { flushSync } from "react-dom"
import {
  type BlockView,
  type FieldView,
  fieldLabel,
  markedInvisible,
  markedOneLine,
  type SetValuesResult,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { EarlierRunHint } from "./earlierRun.tsx"
import { OptionsWaiting } from "./optionsWaiting.tsx"
import { holdsEnteredPart, holdsLinkedDefault, TemplateValue } from "./templateValue.tsx"
import { ICONS } from "./icons.ts"
import { Markdown } from "./markdown.tsx"
import type { PathBrowse, Picked } from "./pickPath.ts"
import type { Previewed } from "./previewMarkdown.ts"
import { ScriptText } from "./scriptText.tsx"
import { ValueNote } from "./valueNote.tsx"
import { WriteAndPreview } from "./writeAndPreview.tsx"

/** A form value: what a field holds, and what `SetValues` takes. */
export type FieldValue = NonNullable<FieldView["default"]>
type Entries = { readonly [key: string]: FieldValue }

const isList = (value: FieldValue | undefined): value is ReadonlyArray<FieldValue> =>
  Array.isArray(value)
const isEntries = (value: FieldValue | undefined): value is Entries =>
  typeof value === "object" && !Array.isArray(value)
/** A value as a box shows it: nothing for none, a list or map as JSON. */
function textOf(value: FieldValue | undefined): string {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

/** What a field's control holds while the engine holds nothing in it. */
function blankOf(type: FieldView["type"]): FieldValue {
  switch (type) {
    case "list":
      return []
    case "map":
      return {}
    case "bool":
      return false
    case "string":
    case "int":
    case "float":
    case "enum":
      return ""
    default: {
      const unhandled: never = type
      throw new Error(`The form has no blank value for the type ${String(unhandled)}.`)
    }
  }
}

/** Whether the form takes no typing in `field`: `FieldView.readOnly` says why. */
const isReadOnly = (field: FieldView): boolean => field.readOnly !== undefined

/** The engine's value of `field`, when it shows one. */
const shownBy = (field: FieldView): FieldValue | undefined =>
  field.value?._tag === "Shown" ? field.value.value : undefined

/**
 * Whether the form draws Write and Preview over `field`'s box: a text of
 * several lines that holds markdown (`FieldView.markdown`, drawn only with
 * `multiline`), and not a secret, which a preview would draw where anyone
 * can read it.
 */
const writesMarkdown = (field: FieldView): boolean =>
  field.type === "string" && field.multiline === true && field.markdown === true && !field.sensitive

/**
 * What the run will send of a markdown field, which Preview shows: what
 * its value comes to (`FieldView.resolvedValue`) while the engine's view is
 * of the value shown, else the value as typed, which the view has not caught
 * up with.
 */
function sentText(field: FieldView, value: FieldValue | undefined): string {
  const comes = field.resolvedValue
  if (
    comes?._tag === "Shown" &&
    typeof comes.value === "string" &&
    Equal.equals(value, shownBy(field))
  )
    return comes.value
  return textOf(value)
}

type Sequence = NonNullable<BlockView["sequence"]>

/** What the person entered in a field, shown in place of the engine's value until the engine has caught up. */
interface Draft {
  readonly value: FieldValue
  /** How many of the values entered in the field the engine has not answered. */
  readonly waiting: number
  /**
   * The latest sequence the engine answered the field's values with
   * (`SetValuesResult.sequence`). Absent while none came with one: there is
   * no view to wait for.
   */
  readonly answered: Sequence | undefined
}

/** The later of two sequences, either of which may be absent. */
const later = (one: Sequence | undefined, other: Sequence | undefined): Sequence | undefined =>
  one === undefined ? other : other === undefined ? one : Math.max(one, other)

/**
 * `drafts` without those the engine has caught up with. Once a field's
 * values are all answered, its draft goes when the form no longer shows the
 * field, or shows it sensitive or read-only, or when the view was read at or
 * after the last answer (`sequence`), whatever it shows, or shows the draft.
 * A read can start before an answer and end after it, so a view from before
 * that shows another value keeps the draft. The engine's views come in the
 * order it made them, so once nothing is waiting, a view that shows the
 * draft is not one from before it.
 */
function settled(
  drafts: ReadonlyMap<string, Draft>,
  fields: ReadonlyArray<FieldView>,
  sequence: Sequence | undefined,
): ReadonlyMap<string, Draft> {
  const next = new Map(drafts)
  for (const [name, draft] of drafts) {
    if (draft.waiting > 0) continue
    const field = fields.find((shown) => shown.name === name)
    if (
      field === undefined ||
      field.sensitive ||
      isReadOnly(field) ||
      draft.answered === undefined ||
      (sequence !== undefined && sequence >= draft.answered) ||
      Equal.equals(shownBy(field) ?? blankOf(field.type), draft.value)
    )
      next.delete(name)
  }
  return next.size === drafts.size ? drafts : next
}

/** The row of a block's buttons (`frame.tsx`): Submit, Run, Reset. */
const BLOCK_ACTIONS = ".block-actions"

/** A form's section, as a form block's view or a task's own form gives it. */
type Section = NonNullable<Extract<BlockView, { readonly class: "form" }>["sections"]>[number]

/**
 * Whose errors the form shows, as today's form shows them
 * (useFormValidation.ts): every field's once the person pressed the
 * block's run (Submit, Clone or Run), and until then those of the fields
 * they have left. The frame keeps it, as a reset of the block holds them
 * back again.
 */
export type ShownErrors =
  | { readonly _tag: "All" }
  | { readonly _tag: "Left"; readonly fields: ReadonlySet<string> }

/** Whether the form shows `name`'s error. */
function showsError(shown: ShownErrors, name: string): boolean {
  switch (shown._tag) {
    case "All":
      return true
    case "Left":
      return shown.fields.has(name)
    default: {
      const unhandled: never = shown
      throw new Error(`The form has no rule for showing errors ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * Today's line under the form's button after a press its fields' errors
 * held (BoilerplateInputsForm.tsx): how many there are, and to fix them.
 * Nothing once there are none.
 */
export function ErrorCount({ fields }: { readonly fields: ReadonlyArray<FieldView> }) {
  const count = fields.filter((field) => field.error !== undefined).length
  if (count === 0) return null
  return (
    <p className="mt-3 text-sm text-destructive" role="alert">
      {count === 1 ? (
        <>
          There is <strong>1 validation error</strong> above. Please fix it before generating.
        </>
      ) : (
        <>
          There are <strong>{count} validation errors</strong> above. Please fix them before
          generating.
        </>
      )}
    </p>
  )
}

/** `fields` in runs of one section each, in the order given: a field in no section is in none. */
function runsOf(
  fields: ReadonlyArray<FieldView>,
): ReadonlyArray<{ readonly section: string | undefined; readonly fields: FieldView[] }> {
  const runs: Array<{ readonly section: string | undefined; readonly fields: FieldView[] }> = []
  for (const field of fields) {
    const last = runs.at(-1)
    if (last !== undefined && last.section === field.section) last.fields.push(field)
    else runs.push({ section: field.section, fields: [field] })
  }
  return runs
}

/**
 * Whether `field` holds other than its default, or its default with a value
 * typed over a part, so a Reset can put the default back.
 */
const resettable = (
  field: FieldView,
  value: FieldValue | undefined,
): field is FieldView & { readonly default: FieldValue } =>
  field.default !== undefined &&
  !isReadOnly(field) &&
  !field.sensitive &&
  (!Equal.equals(value ?? blankOf(field.type), field.default) || holdsEnteredPart(field))

/** Values typed over parts of fields' templates, by field name, as `SetValues.parts` takes them. */
type PartValues = Readonly<
  Record<string, ReadonlyArray<{ readonly key: string; readonly value: string | null }>>
>

/** A value the person typed over a part, shown in its place until the engine has caught up, as a `Draft`. */
interface PartDraft {
  /** The field's name, and the part's key (`ValuePart.key`). */
  readonly name: string
  readonly key: string
  readonly value: string
  readonly waiting: number
  readonly answered: Sequence | undefined
}

/** A part draft's key: its field's name and its part's (`ValuePart.key`). */
const partDraftKey = (name: string, key: string): string => JSON.stringify([name, key])

/** The value the view shows typed over the part `key` of `field`, if any. */
function enteredIn(field: FieldView, key: string): string | undefined {
  for (const line of field.parts ?? [])
    for (const piece of [...(line.key ?? []), ...line.value])
      if (
        piece._tag === "Part" &&
        piece.key === key &&
        piece.state._tag === "Entered" &&
        piece.state.value._tag === "Shown"
      )
        return piece.state.value.value
  return undefined
}

/**
 * `drafts` without those the engine has caught up with, as `settled` has
 * it for a field's: once its values are all answered, a part's draft goes
 * when the form no longer shows its field, or the view was read at or after
 * the last answer, or shows the draft.
 */
function settledParts(
  drafts: ReadonlyMap<string, PartDraft>,
  fields: ReadonlyArray<FieldView>,
  sequence: Sequence | undefined,
): ReadonlyMap<string, PartDraft> {
  const next = new Map(drafts)
  for (const [id, draft] of drafts) {
    if (draft.waiting > 0) continue
    const field = fields.find((shown) => shown.name === draft.name)
    if (
      field === undefined ||
      draft.answered === undefined ||
      (sequence !== undefined && sequence >= draft.answered) ||
      enteredIn(field, draft.key) === draft.value
    )
      next.delete(id)
  }
  return next.size === drafts.size ? drafts : next
}

/** `field` with each part a draft is kept for showing the draft, typed in its place: hidden, for a part that reads a secret. */
function withPartDrafts(field: FieldView, drafts: ReadonlyMap<string, PartDraft>): FieldView {
  if (field.parts === undefined || drafts.size === 0) return field
  const typed = (piece: NonNullable<FieldView["parts"]>[number]["value"][number]) => {
    if (piece._tag !== "Part") return piece
    const draft = drafts.get(partDraftKey(field.name, piece.key))
    return draft === undefined
      ? piece
      : {
          ...piece,
          state: {
            _tag: "Entered" as const,
            value: piece.sensitive
              ? { _tag: "Hidden" as const }
              : { _tag: "Shown" as const, value: draft.value },
          },
        }
  }
  return {
    ...field,
    parts: field.parts.map((line) => ({
      ...(line.key === undefined ? {} : { key: line.key.map(typed) }),
      value: line.value.map(typed),
    })),
  }
}

export function FormView({
  shownErrors,
  onLeave,
  fields,
  sections,
  sequence,
  enter,
  pick,
  preview,
  runbook,
  session,
  onPage,
}: {
  /** Whose errors it shows (`ShownErrors`); any other field's it holds back. */
  readonly shownErrors: ShownErrors
  /** The person left the field `name`: the focus moved out of it. */
  readonly onLeave: (name: string) => void
  readonly fields: ReadonlyArray<FieldView>
  readonly sections: ReadonlyArray<Section>
  /** The last event the view of the fields reflects (`BlockView.sequence`). */
  readonly sequence: Sequence | undefined
  /**
   * Sends values the person entered, and those typed over parts, as
   * `SetValues` takes them. It ends once the engine answered, with the
   * answer's `sequence`: absent when it did not answer.
   */
  readonly enter: (
    values: Readonly<Record<string, FieldValue>>,
    parts?: PartValues,
  ) => Effect.Effect<SetValuesResult["sequence"]>
  /** Shows the OS's dialog for a field's Browse…, and gives what came of it (`pickPath.ts`). */
  readonly pick: (browse: PathBrowse) => Effect.Effect<Picked>
  /** Asks the engine for the preview of a markdown field's text (`previewMarkdown.ts`). */
  readonly preview: (text: string) => Effect.Effect<Previewed>
  /** The runbook file and the session that has it open, which a description is walked with. */
  readonly runbook: string
  readonly session: string
  /** The ids of the blocks the page draws a frame for, which a waiting chip links to. */
  readonly onPage: ReadonlySet<string>
}) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map())
  const current = settled(drafts, fields, sequence)
  if (current !== drafts) setDrafts(current)
  const [partDrafts, setPartDrafts] = useState<ReadonlyMap<string, PartDraft>>(new Map())
  const currentParts = settledParts(partDrafts, fields, sequence)
  if (currentParts !== partDrafts) setPartDrafts(currentParts)
  const change = (name: string, value: FieldValue) => {
    setDrafts((before) => {
      const was = before.get(name)
      return new Map(before).set(name, {
        value,
        waiting: (was?.waiting ?? 0) + 1,
        answered: was?.answered,
      })
    })
    // A draft stays while its values wait, so it is there for each answer.
    const answered = (at: Sequence | undefined) =>
      Effect.sync(() =>
        setDrafts((before) => {
          const was = before.get(name)
          if (was === undefined) return before
          return new Map(before).set(name, {
            ...was,
            waiting: was.waiting - 1,
            answered: later(was.answered, at),
          })
        }),
      )
    Effect.runFork(
      Effect.onExit(enter({ [name]: value }), (exit) =>
        answered(Exit.isSuccess(exit) ? exit.value : undefined),
      ),
    )
  }
  // A value typed over a part, or `null` to link the part again; the part shows it until the engine has.
  const changePart = (name: string, key: string, value: string | null) => {
    const id = partDraftKey(name, key)
    setPartDrafts((before) => {
      const was = before.get(id)
      if (value === null) {
        if (was === undefined) return before
        const next = new Map(before)
        next.delete(id)
        return next
      }
      return new Map(before).set(id, {
        name,
        key,
        value,
        waiting: (was?.waiting ?? 0) + 1,
        answered: was?.answered,
      })
    })
    const answered = (at: Sequence | undefined) =>
      Effect.sync(() =>
        setPartDrafts((before) => {
          const was = before.get(id)
          if (was === undefined) return before
          return new Map(before).set(id, {
            ...was,
            waiting: was.waiting - 1,
            answered: later(was.answered, at),
          })
        }),
      )
    Effect.runFork(
      Effect.onExit(enter({}, { [name]: [{ key, value }] }), (exit) =>
        value === null ? Effect.void : answered(Exit.isSuccess(exit) ? exit.value : undefined),
      ),
    )
  }
  const drawn = (sent: FieldView) => {
    const field = withPartDrafts(sent, currentParts)
    const draft = current.get(field.name)
    const value = draft === undefined ? shownBy(field) : draft.value
    return (
      <FormField
        key={field.name}
        field={field}
        value={value}
        onChange={(next) => change(field.name, next)}
        onPart={(key, next) => changePart(field.name, key, next)}
        onPage={onPage}
        onReset={resettable(field, value) ? () => change(field.name, field.default) : undefined}
        onLeave={() => onLeave(field.name)}
        pick={pick}
        preview={preview}
        runbook={runbook}
        session={session}
      />
    )
  }
  const shown = fields.map((field) =>
    showsError(shownErrors, field.name) ? field : withoutError(field),
  )
  return (
    <div className="form">
      {runsOf(shown).map(({ section, fields: inRun }, index) =>
        section === undefined ? (
          inRun.map(drawn)
        ) : (
          <Fragment key={`${index}-${section}`}>
            <FormSection
              name={section}
              shape={sections.find(({ name }) => name === section)}
              erred={inRun.some((field) => field.error !== undefined)}
            >
              {inRun.map(drawn)}
            </FormSection>
            <SectionMount section={section} />
          </Fragment>
        ),
      )}
    </div>
  )
}

/**
 * A section's heading, then its fields. One that starts folded opens and
 * closes from its heading, and says, while folded, when a field in it has
 * an error.
 */
function FormSection({
  name,
  shape,
  erred,
  children,
}: {
  readonly name: string
  /** The section as the view lists it: whether it starts folded, and whether it folds though open. */
  readonly shape: { readonly collapsed: boolean; readonly foldable?: true } | undefined
  readonly erred: boolean
  readonly children: ReactNode
}) {
  const folds = shape?.collapsed === true || shape?.foldable === true
  const [open, setOpen] = useState(shape?.collapsed !== true)
  return (
    <div className="form-section">
      <h3 className={folds ? "form-section-name form-section-folds" : "form-section-name"}>
        {folds ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
            <ScriptText text={name} oneLine />
          </button>
        ) : (
          <ScriptText text={name} oneLine />
        )}
        {folds && !open && erred ? (
          <span className="form-section-error"> A field in it has an error.</span>
        ) : null}
      </h3>
      {open ? children : null}
    </div>
  )
}

/** A field's view of one type. */
type ViewOf<T extends FieldView["type"]> = Extract<FieldView, { readonly type: T }>

/** A list's or map's `x-schema`: each element's or entry field's type, by name. */
type ElementTypes = NonNullable<ViewOf<"map">["schema"]>
type ElementType = ElementTypes[string]

/** Whether an element of `type` is a number box: an int, a float, or a `number`, which takes any number. */
const isNumberElement = (type: ElementType): boolean =>
  type === "int" || type === "float" || type === "number"

/** Options as a field's view shows them: an enum's, or the ones a list's items are chosen from. */
interface Shown {
  readonly options?: ReadonlyArray<string>
  readonly optionLabels?: Readonly<Record<string, string>>
}

interface ControlProps<Field extends FieldView = FieldView> {
  readonly id: string
  /** The id of the field's label, for a control that is a group. */
  readonly labelId: string
  readonly field: Field
  readonly value: FieldValue | undefined
  readonly onChange: (value: FieldValue) => void
  /** Types `value` over the parts with `key` of the template the field holds, or links them again (`null`). */
  readonly onPart: (key: string, value: string | null) => void
  /** The ids of the blocks the page draws a frame for, which a waiting chip links to. */
  readonly onPage: ReadonlySet<string>
  /** For a list: the names a view's slot gave it to be chosen from (`useOptions`). Absent: it is typed. */
  readonly options?: ReadonlyArray<string>
  /** For a list: what a view's slot says in its empty box, in place of its own words. */
  readonly placeholder?: string
}

/**
 * What a read-only field's label says of why it takes no typing: as today's
 * form says it, and for a field the block's own view sets, that the view,
 * which the frame draws above the fields, sets it.
 */
function readOnlyMark(readOnly: NonNullable<FieldView["readOnly"]>): string {
  switch (readOnly) {
    case "locked":
      return "(locked)"
    case "inherited":
      return "(inherited)"
    case "view":
      return "(set above)"
    default: {
      const unhandled: never = readOnly
      throw new Error(`The form has no words for a field read-only as ${String(unhandled)}.`)
    }
  }
}

/**
 * One field: its label and its Reset in one row, then its control, its
 * description and its error. A check box comes first in its row, before
 * the label and the Reset.
 */
function FormField({
  field: written,
  value,
  onChange,
  onPart,
  onPage,
  onReset,
  onLeave,
  pick,
  preview,
  runbook,
  session,
}: Omit<ControlProps, "id" | "labelId" | "options" | "placeholder"> & {
  /** Puts the field's default back, when it holds another value the person can change. */
  readonly onReset: (() => void) | undefined
  /** The focus left the field, from a control or a button in it. */
  readonly onLeave: () => void
  readonly pick: (browse: PathBrowse) => Effect.Effect<Picked>
  readonly preview: (text: string) => Effect.Effect<Previewed>
  readonly runbook: string
  readonly session: string
}) {
  const id = useId()
  const labelId = `${id}-label`
  // The block's own view may say what to type in the empty box, as GitClone's does of its host.
  const placeholder = usePlaceholder(
    written.name,
    written.type === "string" ? written.placeholder : undefined,
  )
  const field =
    written.type === "string" && placeholder !== undefined ? { ...written, placeholder } : written
  // And of a list, the names to choose from, as the Labels of a pull request are the repository's.
  const options = useOptions(written.name)
  // As a name or a tooltip says the label: no mark can be drawn there.
  const named = markedOneLine(fieldLabel(field.name))
  // While the dialog shows, and why the last Browse… brought no path.
  const [picking, setPicking] = useState(false)
  const [notPicked, setNotPicked] = useState<string | undefined>(undefined)
  // A list with none to choose from and none chosen has nothing to show: its slot's node still does.
  if (field.type === "list" && options?.length === 0 && (!isList(value) || value.length === 0))
    return <SlotMount field={field.name} bare />
  const leave = (event: FocusEvent<HTMLDivElement>) => {
    const to = event.relatedTarget
    // Focus moving within the field, as from its box to its Reset, doesn't leave it.
    if (to instanceof Node && event.currentTarget.contains(to)) return
    // Nor does a button of the block's row, pressed by the pointer: the press shows every field's
    // error itself, and showing this one's as the button goes down would move the button before
    // it comes up, and the click would be lost.
    if (to instanceof Element && to.matches(":active") && to.closest(BLOCK_ACTIONS) !== null) return
    onLeave()
  }
  const label = (
    <label htmlFor={id} id={labelId} className="form-label">
      <ScriptText text={fieldLabel(field.name)} oneLine />
      {field.required && !isReadOnly(field) ? <span className="form-required">*</span> : null}
      {field.readOnly === undefined ? null : (
        <>
          {" "}
          <span className="form-read-only">{readOnlyMark(field.readOnly)}</span>
        </>
      )}
    </label>
  )
  // Options that are an output not given yet leave nothing to pick: the line says what they wait for.
  const waiting =
    field.optionsWaitFor === undefined ? null : (
      <OptionsWaiting
        name={markedOneLine(field.name)}
        blocks={field.optionsWaitFor}
        onPage={onPage}
      />
    )
  const box = waiting ?? (
    <Control
      id={id}
      labelId={labelId}
      field={field}
      value={value}
      onChange={onChange}
      onPart={onPart}
      onPage={onPage}
      {...(field.type === "list" && options !== undefined ? { options } : {})}
      {...(field.type === "list" && placeholder !== undefined ? { placeholder } : {})}
    />
  )
  const browse = field.type === "string" && !field.sensitive ? field.browse : undefined
  const browseFor = (asked: PathBrowse) => {
    setNotPicked(undefined)
    setPicking(true)
    Effect.runFork(
      pick(asked).pipe(
        Effect.flatMap((picked) =>
          Effect.sync(() => {
            switch (picked._tag) {
              case "Picked":
                onChange(picked.text)
                // A pick is a finished entry: its error shows now, as when the person leaves the field.
                onLeave()
                return
              case "Cancelled":
                return
              case "Failed":
                setNotPicked(picked.said)
                return
              default:
                Function.absurd<void>(picked)
            }
          }),
        ),
        Effect.ensuring(Effect.sync(() => setPicking(false))),
      ),
    )
  }
  // Today's Browse… (GitClone's LocalRepoForm.tsx): an outline button beside the box.
  const control =
    browse === undefined ? (
      box
    ) : (
      <div className="form-browse">
        {box}
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={`Browse for ${named}`}
          disabled={isReadOnly(field) || picking}
          onClick={() => browseFor(browse)}
        >
          <FolderOpen aria-hidden="true" className="mr-1 size-4" />
          Browse…
        </Button>
      </div>
    )
  // Today's Write and Preview over a markdown field's box.
  const entry = writesMarkdown(field) ? (
    <WriteAndPreview text={sentText(field, value)} preview={preview}>
      {control}
    </WriteAndPreview>
  ) : (
    control
  )
  const reset =
    onReset === undefined ? null : (
      <button
        type="button"
        className="form-reset"
        aria-label={`Reset ${named} to its default`}
        onClick={onReset}
      >
        <RotateCcw aria-hidden="true" />
        Reset
      </button>
    )
  const description =
    (field.description.children ?? []).length === 0 ? null : (
      <Markdown
        document={{ tree: field.description, blocks: [] }}
        runbook={runbook}
        session={session}
      />
    )
  const tip =
    description === null || field.descriptionAsTip !== true ? null : (
      <FieldTip label={named}>{description}</FieldTip>
    )
  // Today's tabs stand alone: no label, Reset or help over them; the tab list is named for the field.
  if (field.type === "enum" && field.tabs !== undefined && !field.sensitive)
    return (
      <div className="form-field" data-testid={`field-${markedOneLine(field.name)}`} onBlur={leave}>
        {waiting ?? (
          <TabsControl id={id} field={field} tabs={field.tabs} value={value} onChange={onChange} />
        )}
        <ValueNote value={value} />
        {field.error === undefined ? null : <p className="form-error">{field.error}</p>}
      </div>
    )
  const checkBox = field.type === "bool" && !field.sensitive
  return (
    <div className="form-field" data-testid={`field-${markedOneLine(field.name)}`} onBlur={leave}>
      {checkBox ? (
        <div className="form-check">
          {control}
          {label}
          {tip}
          {reset}
        </div>
      ) : (
        <>
          <div className="form-label-row">
            {label}
            {tip}
            {reset}
          </div>
          {entry}
        </>
      )}
      {/* A secret is not said again where anyone can read it. */}
      {field.sensitive ? null : <ValueNote value={value} />}
      {field.fromEarlierRun === undefined ? null : (
        <EarlierRunHint blocks={field.fromEarlierRun} onPage={onPage} />
      )}
      {description === null || tip !== null ? null : (
        <div className="form-description">{description}</div>
      )}
      {notPicked === undefined ? null : (
        <p role="alert" className="form-error">
          {notPicked}
        </p>
      )}
      {field.error === undefined ? null : <p className="form-error">{field.error}</p>}
      <SlotMount field={field.name} />
    </div>
  )
}

/**
 * A field's description behind today's (i) (InfoTooltip.tsx): a small
 * muted button beside the label, outside it so the control's name stays
 * the label, whose tooltip holds the description, on hover or focus.
 */
function FieldTip({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button type="button" className="form-tip" aria-label={`More information about ${label}`}>
            <Info aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent side="top" className="form-tip-content">
            {children}
            <TooltipArrow className="form-tip-arrow" />
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  )
}

/** `field` without its error, for one the form holds back. */
function withoutError<F extends FieldView>(field: F): F {
  const { error: _held, ...rest } = field
  return rest as F
}

/** What a person types in or presses in a control. */
const OPERABLE = "input, select, textarea, button"

/** Focuses the field's control: the element `id` names, or the first one a person operates in it. */
function focusControl(id: string): void {
  const control = globalThis.document.getElementById(id)
  const target = control?.matches(OPERABLE)
    ? control
    : control?.querySelector<HTMLElement>(OPERABLE)
  target?.focus()
}

/**
 * Whether `field`'s control draws the template it holds as chips: its
 * linked default, or, while the person is not typing in it, a string the
 * engine renders (`FieldView.parts`). A list's or a map's typed value keeps
 * its editor, which takes items one at a time.
 */
const drawsChips = (field: FieldView, value: FieldValue | undefined, typing: boolean): boolean =>
  !typing &&
  (holdsLinkedDefault(field, value) ||
    (field.type === "string" &&
      field.parts !== undefined &&
      value !== undefined &&
      Equal.equals(value, shownBy(field))))

/**
 * The entries a map field's linked default comes to now, when the default
 * is one template for the whole map, such as an output's JSON, and the
 * person may change it. The field draws them as a map's entries, one row
 * each, instead of one chip for the whole map: changing one sends the map
 * as a value of the person's own, which keeps it when the default moves,
 * and Reset links the default again.
 */
function linkedEntries(field: FieldView, value: FieldValue | undefined): Entries | undefined {
  if (field.type !== "map" || isReadOnly(field) || typeof field.default !== "string")
    return undefined
  if (!holdsLinkedDefault(field, value) || field.resolvedValue?._tag !== "Shown") return undefined
  const resolved = field.resolvedValue.value
  return isEntries(resolved) ? resolved : undefined
}

function Control(props: ControlProps) {
  const { id, field, onChange, onPart, onPage } = props
  // A box stays one while the person types in it, `{{ }}` and all; leaving it draws the chips, as today's does.
  const [typing, setTyping] = useState(false)
  if (field.sensitive) return <SecretControl {...props} />
  const disabled = isReadOnly(field)
  // Today's red border on a field in error (FormControls.tsx's getInputClassName), and its state for a screen reader.
  const invalid = field.error !== undefined
  const entries = linkedEntries(field, props.value)
  const value = entries ?? props.value
  if (entries === undefined && drawsChips(field, value, typing))
    return (
      <TemplateValue
        labelId={props.labelId}
        field={field}
        // The view's parts are of the value it holds: none to draw until it holds the one shown.
        lines={
          value !== undefined && Equal.equals(value, shownBy(field)) ? (field.parts ?? []) : []
        }
        onPage={onPage}
        onClear={
          disabled
            ? undefined
            : () => {
                // At once, so the control is there to take the focus the Clear button had.
                flushSync(() => onChange(blankOf(field.type)))
                focusControl(id)
              }
        }
        onPart={onPart}
      />
    )
  const typed = (text: string) => {
    setTyping(true)
    onChange(text)
  }
  switch (field.type) {
    case "string":
      // A box of several lines keeps the line breaks typed in it; one line's drops them.
      return field.multiline === true ? (
        <textarea
          id={id}
          value={textOf(value)}
          // A box of several lines keeps its placeholder's line breaks, as it keeps its value's.
          placeholder={
            field.placeholder === undefined ? undefined : markedInvisible(field.placeholder)
          }
          rows={6}
          disabled={disabled}
          aria-invalid={invalid}
          onChange={(event) => typed(event.target.value)}
          onBlur={() => setTyping(false)}
        />
      ) : (
        <input
          type="text"
          id={id}
          value={textOf(value)}
          placeholder={
            field.placeholder === undefined ? undefined : markedOneLine(field.placeholder)
          }
          disabled={disabled}
          aria-invalid={invalid}
          onChange={(event) => typed(event.target.value)}
          onBlur={() => setTyping(false)}
        />
      )
    case "int":
    case "float":
      return (
        <NumberBox
          id={id}
          value={typeof value === "number" ? value : ""}
          parse={parseFloat}
          step={field.type === "float" ? "any" : undefined}
          disabled={disabled}
          invalid={invalid}
          onChange={onChange}
        />
      )
    case "bool":
      return (
        <input
          type="checkbox"
          id={id}
          checked={value === true}
          disabled={disabled}
          aria-invalid={invalid}
          onChange={(event) => onChange(event.target.checked)}
        />
      )
    case "enum":
      return <EnumControl {...props} field={field} />
    case "list": {
      // The names a view's slot gave are a list's choices, whatever the field's own items say.
      if (props.options !== undefined)
        return <ChoicesControl {...props} field={field} shown={{ options: props.options }} />
      // A list with no options is typed; one whose options are still to come draws
      // no control (`OptionsWaiting`).
      const { items } = field
      if (items?._tag === "Choices" && (items.options ?? []).length > 0)
        return <ChoicesControl {...props} field={field} shown={items} />
      return items?._tag === "Tuple" && Object.keys(items.schema).length > 0 ? (
        <TupleControl {...props} field={field} schema={items.schema} />
      ) : (
        <ListControl {...props} />
      )
    }
    case "map":
      return Object.keys(field.schema ?? {}).length > 0 ? (
        <EntriesControl {...props} field={field} value={value} />
      ) : (
        <MapControl {...props} value={value} />
      )
    default:
      return Function.absurd<ReactNode>(field)
  }
}

/**
 * A number as HTML writes one, the only text a number box reports: an
 * optional "-", digits with an optional fraction or a fraction alone, and
 * an optional exponent.
 */
const NUMBER_TEXT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/

/**
 * The number typed text holds, read as a number box reads it: nothing for
 * empty text, an unfinished number ("-", "1.", "1e") or text that is not
 * one. The one reading of typed number text, for the number box and for a
 * sensitive number's password box, which reports what is typed as it is.
 */
const numberIn = (text: string, parse: (text: string) => number): number | "" => {
  const number = NUMBER_TEXT.test(text) ? parse(text) : Number.NaN
  return Number.isFinite(number) ? number : ""
}

/**
 * A number box. It shows the text the person typed while that text reads as
 * the value it holds, so "1.50" stays as typed, not "1.5", with the cursor
 * where it was, and "1.5" in a box that holds 1 shows as "1".
 */
function NumberBox({
  id,
  value,
  parse,
  step,
  disabled,
  invalid,
  onChange,
}: {
  readonly id: string
  readonly value: number | ""
  readonly parse: (text: string) => number
  readonly step?: "any" | undefined
  readonly disabled: boolean
  /** The field has an error (`aria-invalid`). */
  readonly invalid: boolean
  readonly onChange: (value: number | "") => void
}) {
  const [typed, setTyped] = useState<string>()
  const shown = typed !== undefined && numberIn(typed, Number) === value ? typed : String(value)
  return (
    <input
      type="number"
      id={id}
      value={shown}
      step={step}
      disabled={disabled}
      aria-invalid={invalid}
      onChange={(event) => {
        setTyped(event.target.value)
        onChange(numberIn(event.target.value, parse))
      }}
    />
  )
}

/**
 * A sensitive field: a password box holding what the person typed, never the
 * engine's value. It says when the engine holds one. A number is read as a
 * number box reads one (numberIn). A sensitive true/false, list or map has
 * no box.
 */
function SecretControl({ id, field, onChange }: ControlProps) {
  const [typed, setTyped] = useState("")
  const held = field.value?._tag === "Hidden"
  switch (field.type) {
    case "string":
    case "enum":
    case "int":
    case "float":
      return (
        <input
          type="password"
          id={id}
          value={typed}
          placeholder={held ? "Hidden: it is sensitive." : undefined}
          autoComplete="off"
          disabled={isReadOnly(field)}
          aria-invalid={field.error !== undefined}
          onChange={(event) => {
            const text = event.target.value
            setTyped(text)
            const numeric = field.type === "int" || field.type === "float"
            // As the field's number box would read it, were it not sensitive.
            onChange(numeric ? numberIn(text, parseFloat) : text)
          }}
        />
      )
    case "bool":
    case "list":
    case "map":
      return (
        <p className="form-hidden">
          {held ? "Hidden: it is sensitive." : "Empty."} The window can't enter a sensitive{" "}
          {field.type} yet.
        </p>
      )
    default:
      return Function.absurd<ReactNode>(field)
  }
}

/**
 * A choice of the field's options, each as its label. With no value, or one
 * not among them, it says so in a disabled first option, so the box never
 * shows a choice the field doesn't hold.
 */
function EnumControl({ id, field, value, onChange }: ControlProps<ViewOf<"enum">>) {
  const options = field.options ?? []
  const current = textOf(value)
  // An option's value is its text with each character a reader doesn't see as its mark, and the option the person picked is found by it.
  const picked = (shown: string) =>
    options.find((option) => markedOneLine(option) === shown) ?? shown
  return (
    <select
      id={id}
      value={markedOneLine(current)}
      disabled={isReadOnly(field)}
      aria-invalid={field.error !== undefined}
      onChange={(event) => onChange(picked(event.target.value))}
    >
      {current === "" && (value === undefined || !options.includes("")) ? (
        <option value="" disabled>
          Select…
        </option>
      ) : null}
      {current !== "" && !options.includes(current) ? (
        <option value={markedOneLine(current)} disabled>
          {markedOneLine(current)}
        </option>
      ) : null}
      {options.map((option) => (
        <option key={option} value={markedOneLine(option)}>
          {markedOneLine(field.optionLabels?.[option] ?? option)}
        </option>
      ))}
    </select>
  )
}

/**
 * An enum drawn as today's tabs (GitClone's SourceSelect.tsx): a row over a
 * rule, a tab per option with its icon and label, the chosen one
 * underlined. A click sends its option; a read-only field's tabs are off.
 */
function TabsControl({
  id,
  field,
  tabs,
  value,
  onChange,
}: Pick<ControlProps<ViewOf<"enum">>, "id" | "field" | "value" | "onChange"> & {
  readonly tabs: NonNullable<ViewOf<"enum">["tabs"]>
}) {
  const current = textOf(value)
  return (
    <div
      id={id}
      role="tablist"
      aria-label={markedOneLine(tabs.label ?? fieldLabel(field.name))}
      className="form-tabs"
    >
      {(field.options ?? []).map((option) => {
        const icon = Object.hasOwn(tabs.icons, option) ? tabs.icons[option] : undefined
        const Icon = icon === undefined ? undefined : ICONS[icon]
        return (
          <button
            key={option}
            type="button"
            role="tab"
            aria-selected={option === current}
            disabled={isReadOnly(field)}
            onClick={() => onChange(option)}
          >
            {Icon === undefined ? null : <Icon aria-hidden="true" />}
            <ScriptText text={field.optionLabels?.[option] ?? option} oneLine />
          </button>
        )
      })}
    </div>
  )
}

/**
 * A list with `x-options`, as today's form draws one: a picker that opens a
 * popover of the options, which a search narrows by label or value, each
 * chosen or not with a click or Enter; then each chosen value as a chip that
 * removes it. A chosen value the options don't list (from a default, an
 * agent, or a runbook since edited) is a chip too, so none is dropped
 * unseen. The choices keep the options' order, then the unlisted ones'. The
 * picker and the chips are a group the field's label names.
 *
 * The popover is not modal: a modal one locks the page's scroll with a
 * `<style>` element, which the CSP refuses. It is drawn at the end of the
 * page's body, outside the runbook's box, as the window's own.
 */
function ChoicesControl({
  id,
  labelId,
  field,
  shown,
  value,
  placeholder,
  onChange,
}: ControlProps<ViewOf<"list">> & { readonly shown: Shown }) {
  const options = shown.options ?? []
  const labelOf = (option: string) => shown.optionLabels?.[option] ?? option
  const listed = (each: FieldValue): each is string =>
    typeof each === "string" && options.includes(each)
  const chosen = isList(value) ? value : []
  const unlisted = chosen.filter((each) => !listed(each))
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const toggle = (option: string) =>
    onChange([
      ...options.filter((each) => (each === option) !== chosen.includes(each)),
      ...unlisted,
    ])
  const name = markedOneLine(fieldLabel(field.name))
  return (
    <div className="form-choices" role="group" aria-labelledby={labelId}>
      {isReadOnly(field) ? null : (
        <Popover
          open={open}
          onOpenChange={(opened) => {
            setOpen(opened)
            if (!opened) setSearch("")
          }}
        >
          <PopoverTrigger asChild>
            <button type="button" id={id} role="combobox" className="form-choices-picker">
              {chosen.length > 0
                ? `${chosen.length} selected`
                : placeholder === undefined
                  ? "Select options..."
                  : markedOneLine(placeholder)}
              <ChevronsUpDown aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverContent
              className="form-choices-popover"
              align="start"
              sideOffset={4}
              aria-label={name}
            >
              <CommandRoot label={`Search ${name}`}>
                <CommandInput
                  placeholder="Search options..."
                  value={search}
                  onValueChange={setSearch}
                />
                <CommandList label={name}>
                  <CommandEmpty>No match found.</CommandEmpty>
                  {options.map((option) => (
                    <CommandItem
                      key={option}
                      // The item's value is an attribute of the page: with each invisible character marked.
                      value={markedOneLine(option)}
                      keywords={[labelOf(option)]}
                      aria-checked={chosen.includes(option)}
                      onSelect={() => toggle(option)}
                    >
                      <span className="form-choices-mark" aria-hidden="true">
                        {chosen.includes(option) ? "✓" : ""}
                      </span>
                      <ScriptText text={labelOf(option)} oneLine />
                    </CommandItem>
                  ))}
                </CommandList>
              </CommandRoot>
            </PopoverContent>
          </PopoverPortal>
        </Popover>
      )}
      <EntryList
        entries={chosen.map((each) =>
          listed(each)
            ? { name: labelOf(each), shown: labelOf(each) }
            : { name: textOf(each), shown: `${textOf(each)} (not an option)` },
        )}
        readOnly={isReadOnly(field)}
        chips
        onRemove={(index) => onChange(chosen.filter((_, at) => at !== index))}
      />
    </div>
  )
}

/** Today's Add (FormControls.tsx): a secondary Button. */
const ADD = "text-secondary-foreground"

/** Today's remove button for a list's or map's entry (FormControls.tsx's RemoveEntryButton): a ghost X, red on hover. */
const REMOVE =
  "ml-2 size-8 text-muted-foreground hover:text-destructive hover:bg-destructive-muted shadow-none hover:shadow-none active:shadow-none active:translate-y-0"

/**
 * Entries under how many there are, each with a button that removes it,
 * unless the field is read-only. With none, `none` if the person can add one.
 * As `chips`, side by side, each removed with an X.
 */
function EntryList({
  entries,
  readOnly,
  none,
  chips = false,
  onRemove,
}: {
  readonly entries: ReadonlyArray<{ readonly name: string; readonly shown: string }>
  readonly readOnly: boolean
  /** What to say while there are none, as today's form says it for a map. */
  readonly none?: string
  readonly chips?: boolean
  readonly onRemove: (index: number) => void
}) {
  if (entries.length === 0)
    return readOnly || none === undefined ? null : <p className="form-entries-none">{none}</p>
  return (
    <div className="form-entry-box">
      <p className="form-entry-count">
        {entries.length === 1 ? "1 entry" : `${entries.length} entries`}
      </p>
      <ul className={chips ? "form-entry-list form-chips" : "form-entry-list"}>
        {entries.map(({ name, shown }, index) => (
          <li key={index}>
            <span>
              <ScriptText text={shown} oneLine />
            </span>
            {readOnly ? null : chips ? (
              <button
                type="button"
                aria-label={`Remove ${markedOneLine(name)}`}
                onClick={() => onRemove(index)}
              >
                <X aria-hidden="true" />
              </button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={REMOVE}
                aria-label={`Remove ${markedOneLine(name)}`}
                onClick={() => onRemove(index)}
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** A list: a box to type an entry, added with Enter or Add, then its entries. */
function ListControl({ id, field, value, placeholder, onChange }: ControlProps) {
  const items = isList(value) ? value : []
  const [text, setText] = useState("")
  const add = () => {
    const item = text.trim()
    if (item === "") return
    onChange([...items, item])
    setText("")
  }
  return (
    <div className="form-entries">
      {isReadOnly(field) ? null : (
        <div className="form-entry-add">
          <input
            type="text"
            id={id}
            placeholder={
              placeholder === undefined
                ? "Type an entry and press Enter..."
                : markedOneLine(placeholder)
            }
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return
              event.preventDefault()
              add()
            }}
          />
          <Button type="button" variant="secondary" className={ADD} onClick={add}>
            Add
          </Button>
        </div>
      )}
      <EntryList
        entries={items.map((item) => ({ name: textOf(item), shown: textOf(item) }))}
        readOnly={isReadOnly(field)}
        onRemove={(index) => onChange(items.filter((_, at) => at !== index))}
      />
    </div>
  )
}

/** A map of names to text: a key and a value, added with Add, then its entries. */
function MapControl({ id, field, value, onChange }: ControlProps) {
  const map = isEntries(value) ? value : {}
  const [key, setKey] = useState("")
  const [text, setText] = useState("")
  const add = () => {
    if (key.trim() === "" || text.trim() === "") return
    onChange({ ...map, [key.trim()]: text.trim() })
    setKey("")
    setText("")
  }
  const entries = Object.entries(map)
  return (
    <div className="form-entries">
      {isReadOnly(field) ? null : (
        <div className="form-entry-add">
          <input
            type="text"
            id={id}
            placeholder="Key"
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
          <input
            type="text"
            placeholder="Value"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <Button type="button" variant="secondary" className={ADD} onClick={add}>
            Add
          </Button>
        </div>
      )}
      <EntryList
        entries={entries.map(([name, entry]) => ({ name, shown: `${name}: ${textOf(entry)}` }))}
        readOnly={isReadOnly(field)}
        none="No entries added yet. Add key-value pairs above to get started."
        onRemove={(index) => onChange(Object.fromEntries(entries.filter((_, at) => at !== index)))}
      />
    </div>
  )
}

/** The element types of a list's or map's `x-schema`, in the key order given. */
const schemaOf = (
  schema: ElementTypes | undefined,
): ReadonlyArray<readonly [string, ElementType]> => Object.entries(schema ?? {})

/**
 * A map with an `x-schema`: Add opens a new entry, its name (labelled as the
 * field's `schemaInstanceLabel` says) and a box for each of the schema's
 * fields, which Save Entry adds. Each field's value is text, a true/false
 * one "false" until chosen, as today's form keeps them.
 */
function EntriesControl({ id, labelId, field, value, onChange }: ControlProps<ViewOf<"map">>) {
  const map = isEntries(value) ? value : {}
  const schema = schemaOf(field.schema)
  const [adding, setAdding] = useState<{
    readonly key: string
    readonly values: Readonly<Record<string, string>>
  }>()
  const entries = Object.entries(map)
  const save = (key: string, values: Readonly<Record<string, string>>) => {
    // In the schema's order; a field left empty is left out, a true/false one is "false".
    const entry = schema.flatMap(([name, type]) => {
      const set = values[name] ?? (type === "bool" ? "false" : undefined)
      return set === undefined ? [] : [[name, set] as const]
    })
    onChange({ ...map, [key.trim()]: Object.fromEntries(entry) })
    setAdding(undefined)
  }
  return (
    <div id={id} className="form-entries" role="group" aria-labelledby={labelId}>
      {isReadOnly(field) ? null : adding === undefined ? (
        <Button
          type="button"
          variant="secondary"
          className={ADD}
          onClick={() => setAdding({ key: "", values: {} })}
        >
          Add
        </Button>
      ) : (
        <fieldset className="form-entry-new">
          <legend>New Entry</legend>
          <label htmlFor={`${id}-key`}>
            <ScriptText text={field.schemaInstanceLabel ?? "Entry name"} oneLine />{" "}
            <span className="form-required">*</span>
          </label>
          <input
            type="text"
            id={`${id}-key`}
            value={adding.key}
            onChange={(event) => setAdding({ ...adding, key: event.target.value })}
          />
          {schema.map(([name, type], position) => {
            const shown = adding.values[name] ?? ""
            // The box's id is its place, as a tuple's is, not its name: a name is the runbook's
            // text, so one with an invisible character would be one in the id, and a field
            // named "key" would take the id of the entry's own name.
            const fieldId = `${id}-${position}`
            const set = (text: string) =>
              setAdding({ ...adding, values: { ...adding.values, [name]: text } })
            return (
              <div key={name} className="form-entry-field">
                <label htmlFor={fieldId}>
                  <ScriptText text={name} oneLine />
                  {` (${type})`}
                </label>
                {type === "bool" ? (
                  <select
                    id={fieldId}
                    value={shown === "" ? "false" : shown}
                    onChange={(event) => set(event.target.value)}
                  >
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : (
                  <input
                    type={isNumberElement(type) ? "number" : "text"}
                    id={fieldId}
                    value={shown}
                    onChange={(event) => set(event.target.value)}
                  />
                )}
              </div>
            )
          })}
          <div className="form-entry-actions">
            <Button
              type="button"
              disabled={adding.key.trim() === ""}
              onClick={() => save(adding.key, adding.values)}
            >
              Save Entry
            </Button>
            <Button type="button" variant="outline" onClick={() => setAdding(undefined)}>
              Cancel
            </Button>
          </div>
        </fieldset>
      )}
      <EntryList
        entries={entries.map(([name, entry]) => ({
          name,
          shown: isEntries(entry)
            ? `${name}: ${Object.entries(entry)
                .map(([key, inner]) => `${key}: ${textOf(inner)}`)
                .join(", ")}`
            : `${name}: ${textOf(entry)}`,
        }))}
        readOnly={isReadOnly(field)}
        none='No entries added yet. Click "Add" above to get started.'
        onRemove={(index) => onChange(Object.fromEntries(entries.filter((_, at) => at !== index)))}
      />
    </div>
  )
}

/**
 * A list with an `x-schema`: a tuple, one box per element in position order,
 * the order an object's whole-number keys ("0", "1") always come in.
 */
function TupleControl({
  id,
  labelId,
  field,
  schema,
  value,
  onChange,
}: ControlProps<ViewOf<"list">> & { readonly schema: ElementTypes }) {
  const elements = schemaOf(schema)
  const items = elements.map(
    ([, type], index) =>
      (isList(value) ? value[index] : undefined) ?? (type === "bool" ? false : ""),
  )
  const set = (index: number, item: FieldValue) =>
    onChange(items.map((before, at) => (at === index ? item : before)))
  return (
    <div id={id} className="form-tuple" role="group" aria-labelledby={labelId}>
      {elements.map(([position, type], index) => {
        const elementId = `${id}-${position}`
        const item = items[index]
        return (
          <div key={position} className="form-entry-field">
            <label htmlFor={elementId}>{elementLabel(type)}</label>
            {isNumberElement(type) ? (
              <NumberBox
                id={elementId}
                value={typeof item === "number" ? item : ""}
                parse={type === "int" ? (text) => parseInt(text, 10) : parseFloat}
                step={type === "int" ? undefined : "any"}
                disabled={isReadOnly(field)}
                invalid={field.error !== undefined}
                onChange={(number) => set(index, number)}
              />
            ) : type === "bool" ? (
              <select
                id={elementId}
                value={String(item === true)}
                disabled={isReadOnly(field)}
                aria-invalid={field.error !== undefined}
                onChange={(event) => set(index, event.target.value === "true")}
              >
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : (
              <input
                type="text"
                id={elementId}
                value={textOf(item)}
                disabled={isReadOnly(field)}
                aria-invalid={field.error !== undefined}
                onChange={(event) => set(index, event.target.value)}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

/** What a tuple element's box asks for, as today's form says it. */
function elementLabel(type: ElementType): string {
  switch (type) {
    case "int":
      return "Enter an integer"
    case "float":
      return "Enter a float"
    case "number":
      return "Enter a number"
    case "bool":
      return "Enter a boolean"
    case "string":
    case "list":
    case "map":
    case "enum":
      return `Enter a ${type}`
    default: {
      const unhandled: never = type
      throw new Error(`The form has no label for a tuple element of ${String(unhandled)}.`)
    }
  }
}
