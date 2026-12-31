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
import { Effect, Equal, Exit, Function, Predicate } from "effect"
import {
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  FolderOpen,
  Info,
  RotateCcw,
  X,
} from "lucide-react"
import {
  Fragment,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useId,
  useState,
} from "react"
import { flushSync } from "react-dom"
import {
  type BlockView,
  emptyValueOf,
  type FieldView,
  fieldLabel,
  markedInvisible,
  markedOneLine,
  readText,
  type SetValuesResult,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { Popover, PopoverTrigger } from "@runbooks/ui/popover"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { ignoreStillPointer } from "@runbooks/ui/still-pointer"
import { ChoicesContent } from "./choicesPopover.tsx"
import { EarlierRunHint } from "./earlierRun.tsx"
import { OptionsWaiting } from "./optionsWaiting.tsx"
import { holdsEnteredPart, holdsLinkedDefault, TemplateValue } from "./templateValue.tsx"
import { ignoreHeldKey } from "./heldKey.ts"
import { ICONS } from "./icons.ts"
import { Markdown } from "./markdown.tsx"
import type { PathBrowse, Picked } from "./pickPath.ts"
import type { Previewed } from "./previewMarkdown.ts"
import { ScriptText } from "./scriptText.tsx"
import { operableAt } from "./stepFocus.ts"
import type { SuggestAsk, Suggested } from "./suggest.ts"
import { useStepNames } from "./following.ts"
import { SuggestInput, type Suggesting } from "./suggestInput.tsx"
import { useSlow } from "./useSlow.ts"
import { ValueNote } from "./valueNote.tsx"
import { WriteAndPreview } from "./writeAndPreview.tsx"

export type FieldValue = NonNullable<FieldView["default"]>
type Entries = { readonly [key: string]: FieldValue }

const isList = (value: FieldValue | undefined): value is ReadonlyArray<FieldValue> =>
  Array.isArray(value)
const isEntries = (value: FieldValue | undefined): value is Entries => Predicate.isObject(value)
function textOf(value: FieldValue | undefined): string {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

const isReadOnly = (field: FieldView): boolean => field.readOnly !== undefined

const shownBy = (field: FieldView): FieldValue | undefined =>
  field.value?._tag === "Shown" ? field.value.value : undefined

const SELECT_KEYS: ReadonlySet<string> = new Set([
  "Enter",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
])

const lockedSelect = (locked: boolean) =>
  locked
    ? {
        "aria-disabled": true,
        onMouseDown: (event: MouseEvent<HTMLSelectElement>) => {
          event.preventDefault()
          event.currentTarget.focus()
        },
        onKeyDown: (event: KeyboardEvent<HTMLSelectElement>) => {
          if (event.metaKey || event.ctrlKey) return
          if (event.key.length === 1 || SELECT_KEYS.has(event.key)) event.preventDefault()
        },
      }
    : {}

const writesMarkdown = (field: FieldView): boolean =>
  field.type === "string" && field.multiline === true && field.markdown === true && !field.sensitive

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

interface Draft {
  readonly value: FieldValue
  readonly waiting: number
  readonly answered: Sequence | undefined
}

const later = (one: Sequence | undefined, other: Sequence | undefined): Sequence | undefined =>
  one === undefined ? other : other === undefined ? one : Math.max(one, other)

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
      Equal.equals(shownBy(field) ?? emptyValueOf(field.type), draft.value)
    )
      next.delete(name)
  }
  return next.size === drafts.size ? drafts : next
}

const BLOCK_ACTIONS = ".block-actions"

type Suggest = (ask: SuggestAsk) => Effect.Effect<Suggested>

const suggestOf = (field: FieldView) =>
  field.type === "string" || field.type === "list" ? field.suggest : undefined

type Section = NonNullable<Extract<BlockView, { readonly class: "form" }>["sections"]>[number]

export type ShownErrors =
  | { readonly _tag: "All" }
  | { readonly _tag: "Left"; readonly fields: ReadonlySet<string> }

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

const resettable = (
  field: FieldView,
  value: FieldValue | undefined,
): field is FieldView & { readonly default: FieldValue } =>
  field.default !== undefined &&
  !isReadOnly(field) &&
  !field.sensitive &&
  (!Equal.equals(value ?? emptyValueOf(field.type), field.default) || holdsEnteredPart(field))

type PartValues = Readonly<
  Record<string, ReadonlyArray<{ readonly key: string; readonly value: string | null }>>
>

interface PartDraft {
  readonly name: string
  readonly key: string
  readonly value: string
  readonly waiting: number
  readonly answered: Sequence | undefined
}

const partDraftKey = (name: string, key: string): string => JSON.stringify([name, key])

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
  locked = false,
  enter,
  pick,
  preview,
  suggest,
  runbook,
  session,
  onPage,
}: {
  readonly shownErrors: ShownErrors
  readonly onLeave: (name: string) => void
  readonly fields: ReadonlyArray<FieldView>
  readonly sections: ReadonlyArray<Section>
  readonly sequence: Sequence | undefined
  readonly locked?: boolean
  readonly enter: (
    values: Readonly<Record<string, FieldValue>>,
    parts?: PartValues,
  ) => Effect.Effect<SetValuesResult["sequence"]>
  readonly pick: (browse: PathBrowse) => Effect.Effect<Picked>
  readonly preview: (text: string) => Effect.Effect<Previewed>
  readonly suggest?: Suggest | undefined
  readonly runbook: string
  readonly session: string
  readonly onPage: ReadonlySet<string>
}) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map())
  const current = settled(drafts, fields, sequence)
  if (current !== drafts) setDrafts(current)
  const [partDrafts, setPartDrafts] = useState<ReadonlyMap<string, PartDraft>>(new Map())
  const currentParts = settledParts(partDrafts, fields, sequence)
  if (currentParts !== partDrafts) setPartDrafts(currentParts)
  const slow = useSlow(locked)
  const change = (name: string, value: FieldValue) => {
    if (locked) return
    setDrafts((before) => {
      const was = before.get(name)
      return new Map(before).set(name, {
        value,
        waiting: (was?.waiting ?? 0) + 1,
        answered: was?.answered,
      })
    })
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
  const changePart = (name: string, key: string, value: string | null) => {
    if (locked) return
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
        locked={locked}
        onChange={(next) => change(field.name, next)}
        onPart={(key, next) => changePart(field.name, key, next)}
        onPage={onPage}
        onReset={resettable(field, value) ? () => change(field.name, field.default) : undefined}
        onLeave={() => onLeave(field.name)}
        pick={pick}
        preview={preview}
        suggest={suggest}
        runbook={runbook}
        session={session}
      />
    )
  }
  const shown = fields.map((field) =>
    showsError(shownErrors, field.name) ? field : withoutError(field),
  )
  return (
    <div className="form" data-testid="form" data-gray={locked && slow ? true : undefined}>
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

function FormSection({
  name,
  shape,
  erred,
  children,
}: {
  readonly name: string
  readonly shape: { readonly collapsed: boolean; readonly foldable?: true } | undefined
  readonly erred: boolean
  readonly children: ReactNode
}) {
  const folds = shape?.collapsed === true || shape?.foldable === true
  const [open, setOpen] = useState(shape?.collapsed !== true)
  return (
    <div className="form-section" data-testid="form-section">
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

type ViewOf<T extends FieldView["type"]> = Extract<FieldView, { readonly type: T }>

type ElementTypes = NonNullable<ViewOf<"map">["schema"]>
type ElementType = Exclude<ElementTypes[string], "unknown">

const isNumberElement = (type: ElementType): boolean =>
  type === "int" || type === "float" || type === "number"

interface Shown {
  readonly options?: ReadonlyArray<string>
  readonly optionLabels?: Readonly<Record<string, string>>
}

interface ControlProps<Field extends FieldView = FieldView> {
  readonly id: string
  readonly labelId: string
  readonly field: Field
  readonly value: FieldValue | undefined
  readonly locked: boolean
  readonly onChange: (value: FieldValue) => void
  readonly onPart: (key: string, value: string | null) => void
  readonly onPage: ReadonlySet<string>
  readonly options?: ReadonlyArray<string>
  readonly placeholder?: string
  readonly suggesting?: Suggesting | undefined
}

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

/** Not one that can't be used: nothing comes of that press, so the field's error has to show. */
const isPressedToAct = (button: Element): boolean =>
  button.matches(":active") &&
  button.closest(BLOCK_ACTIONS) !== null &&
  button.getAttribute("aria-disabled") !== "true"

function FormField({
  field: written,
  value,
  locked,
  onChange,
  onPart,
  onPage,
  onReset,
  onLeave,
  pick,
  preview,
  suggest,
  runbook,
  session,
}: Omit<ControlProps, "id" | "labelId" | "options" | "placeholder" | "suggesting"> & {
  readonly onReset: (() => void) | undefined
  readonly onLeave: () => void
  readonly pick: (browse: PathBrowse) => Effect.Effect<Picked>
  readonly preview: (text: string) => Effect.Effect<Previewed>
  readonly suggest: Suggest | undefined
  readonly runbook: string
  readonly session: string
}) {
  const id = useId()
  const labelId = `${id}-label`
  const placeholder = usePlaceholder(
    written.name,
    written.type === "string" ? written.placeholder : undefined,
  )
  const field =
    written.type === "string" && placeholder !== undefined ? { ...written, placeholder } : written
  const options = useOptions(written.name)
  const nameOf = useStepNames()
  const named = markedOneLine(fieldLabel(field.name))
  const [picking, setPicking] = useState(false)
  const [notPicked, setNotPicked] = useState<string | undefined>(undefined)
  if (field.type === "list" && options?.length === 0 && (!isList(value) || value.length === 0))
    return <SlotMount field={field.name} bare />
  const leave = (event: FocusEvent<HTMLDivElement>) => {
    const to = event.relatedTarget
    if (to instanceof Node && event.currentTarget.contains(to)) return
    if (to instanceof Element && isPressedToAct(to)) return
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
  const waiting =
    field.optionsWaitFor === undefined ? null : (
      <OptionsWaiting
        name={markedOneLine(field.name)}
        blocks={field.optionsWaitFor}
        onPage={onPage}
      />
    )
  const suggested = suggestOf(field)
  const suggesting =
    suggest === undefined || isReadOnly(field) || suggested === undefined
      ? undefined
      : {
          name: named,
          field: field.name,
          signIn: suggested.block,
          ask: (query: string, refresh: boolean) => suggest({ field: field.name, query, refresh }),
          onPage,
          nameOf,
        }
  const box = waiting ?? (
    <Control
      id={id}
      labelId={labelId}
      field={field}
      value={value}
      locked={locked}
      onChange={onChange}
      onPart={onPart}
      onPage={onPage}
      suggesting={suggesting}
      {...(field.type === "list" && options !== undefined ? { options } : {})}
      {...(field.type === "list" && placeholder !== undefined ? { placeholder } : {})}
    />
  )
  const browse = field.type === "string" && !field.sensitive ? field.browse : undefined
  const browseFor = (asked: PathBrowse) => {
    ignoreHeldKey()
    setNotPicked(undefined)
    setPicking(true)
    Effect.runFork(
      pick(asked).pipe(
        Effect.flatMap((picked) =>
          Effect.sync(() => {
            switch (picked._tag) {
              case "Picked":
                onChange(picked.text)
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
          aria-disabled={locked || picking || undefined}
          className={picking ? `${OFF_OUTLINE} text-muted-foreground` : OFF_OUTLINE}
          disabled={isReadOnly(field)}
          onClick={() => (locked || picking ? undefined : browseFor(browse))}
        >
          <FolderOpen aria-hidden="true" className="mr-1 size-4" />
          Browse…
        </Button>
      </div>
    )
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
        aria-disabled={locked || undefined}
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
  if (field.type === "enum" && field.tabs !== undefined && !field.sensitive)
    return (
      <div className="form-field" data-testid={`field-${markedOneLine(field.name)}`} onBlur={leave}>
        {waiting ?? (
          <TabsControl
            id={id}
            field={field}
            tabs={field.tabs}
            value={value}
            locked={locked}
            onChange={onChange}
          />
        )}
        <ValueNote value={value} />
        {field.error === undefined ? null : (
          <p className="form-error" data-testid="form-error">
            {field.error}
          </p>
        )}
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
      {field.sensitive ? null : <ValueNote value={value} />}
      {field.fromEarlierRun === undefined ? null : (
        <EarlierRunHint blocks={field.fromEarlierRun} onPage={onPage} />
      )}
      {description === null || tip !== null ? null : (
        <div className="form-description" data-testid="form-description">
          {description}
        </div>
      )}
      {notPicked === undefined ? null : (
        <p role="alert" className="form-error" data-testid="form-error">
          {notPicked}
        </p>
      )}
      {field.error === undefined ? null : (
        <p className="form-error" data-testid="form-error">
          {field.error}
        </p>
      )}
      <SlotMount field={field.name} />
    </div>
  )
}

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

function withoutError<F extends FieldView>(field: F): F {
  const { error: _held, ...rest } = field
  return rest as F
}

const drawsChips = (field: FieldView, value: FieldValue | undefined, typing: boolean): boolean =>
  !typing &&
  (holdsLinkedDefault(field, value) ||
    (field.type === "string" &&
      field.parts !== undefined &&
      value !== undefined &&
      Equal.equals(value, shownBy(field))))

function linkedEntries(field: FieldView, value: FieldValue | undefined): Entries | undefined {
  if (field.type !== "map" || isReadOnly(field) || typeof field.default !== "string")
    return undefined
  if (!holdsLinkedDefault(field, value) || field.resolvedValue?._tag !== "Shown") return undefined
  const resolved = field.resolvedValue.value
  return isEntries(resolved) ? resolved : undefined
}

function Control(props: ControlProps) {
  const { id, field, locked, onChange, onPart, onPage } = props
  const [typing, setTyping] = useState(false)
  if (field.sensitive) return <SecretControl {...props} />
  const disabled = isReadOnly(field)
  const invalid = field.error !== undefined
  const entries = linkedEntries(field, props.value)
  const value = entries ?? props.value
  if (entries === undefined && drawsChips(field, value, typing))
    return (
      <TemplateValue
        id={id}
        labelId={props.labelId}
        field={field}
        lines={
          value !== undefined && Equal.equals(value, shownBy(field)) ? (field.parts ?? []) : []
        }
        onPage={onPage}
        onClear={
          disabled
            ? undefined
            : () => {
                flushSync(() => onChange(emptyValueOf(field.type)))
                operableAt(id)?.focus()
              }
        }
        onPart={onPart}
        locked={locked}
      />
    )
  const typed = (text: string) => {
    if (locked) return
    setTyping(true)
    onChange(text)
  }
  switch (field.type) {
    case "string": {
      if (field.multiline === true)
        return (
          <textarea
            id={id}
            value={textOf(value)}
            placeholder={
              field.placeholder === undefined ? undefined : markedInvisible(field.placeholder)
            }
            rows={6}
            disabled={disabled}
            readOnly={locked}
            aria-invalid={invalid}
            onChange={(event) => typed(event.target.value)}
            onBlur={() => setTyping(false)}
          />
        )
      const box = {
        id,
        value: textOf(value),
        placeholder: field.placeholder === undefined ? undefined : markedOneLine(field.placeholder),
        "aria-invalid": invalid,
        readOnly: locked,
        onBlur: () => setTyping(false),
      }
      return props.suggesting === undefined ? (
        <input
          {...box}
          type="text"
          disabled={disabled}
          onChange={(event) => typed(event.target.value)}
        />
      ) : (
        <SuggestInput
          {...box}
          suggesting={props.suggesting}
          chosen={[value]}
          onText={typed}
          onPick={typed}
        />
      )
    }
    case "int":
    case "float":
      return (
        <NumberBox
          id={id}
          value={typeof value === "number" ? value : ""}
          parse={parseFloat}
          step={field.type === "float" ? "any" : undefined}
          disabled={disabled}
          locked={locked}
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
          aria-disabled={locked || undefined}
          aria-invalid={invalid}
          onChange={(event) => onChange(event.target.checked)}
        />
      )
    case "enum":
      return <EnumControl {...props} field={field} />
    case "list": {
      if (props.options !== undefined)
        return <ChoicesControl {...props} field={field} shown={{ options: props.options }} />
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

/** HTML's valid floating-point number: the only text a number box reports as its value. */
const NUMBER_TEXT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/

const numberIn = (text: string, parse: (text: string) => number): number | "" => {
  const number = NUMBER_TEXT.test(text) ? parse(text) : Number.NaN
  return Number.isFinite(number) ? number : ""
}

function NumberBox({
  id,
  value,
  parse,
  step,
  disabled,
  locked,
  invalid,
  onChange,
}: {
  readonly id: string
  readonly value: number | ""
  readonly parse: (text: string) => number
  readonly step?: "any" | undefined
  readonly disabled: boolean
  readonly locked: boolean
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
      readOnly={locked}
      aria-invalid={invalid}
      onChange={(event) => {
        setTyped(event.target.value)
        onChange(numberIn(event.target.value, parse))
      }}
    />
  )
}

function ElementTextBox({
  id,
  type,
  value,
  disabled,
  locked,
  invalid,
  onChange,
}: {
  readonly id: string
  readonly type: ElementType
  readonly value: FieldValue | undefined
  readonly disabled: boolean
  readonly locked: boolean
  readonly invalid: boolean
  readonly onChange: (value: FieldValue) => void
}) {
  const [typed, setTyped] = useState<string>()
  const shown =
    typed !== undefined && Equal.equals(readText(type, typed), value) ? typed : textOf(value)
  return (
    <input
      type="text"
      id={id}
      value={shown}
      disabled={disabled}
      readOnly={locked}
      aria-invalid={invalid}
      onChange={(event) => {
        setTyped(event.target.value)
        onChange(readText(type, event.target.value))
      }}
    />
  )
}

function SecretControl({ id, field, locked, onChange }: ControlProps) {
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
          readOnly={locked}
          aria-invalid={field.error !== undefined}
          onChange={(event) => {
            if (locked) return
            const text = event.target.value
            setTyped(text)
            const numeric = field.type === "int" || field.type === "float"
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

function EnumControl({ id, field, value, locked, onChange }: ControlProps<ViewOf<"enum">>) {
  const options = field.options ?? []
  const current = textOf(value)
  const picked = (shown: string) =>
    options.find((option) => markedOneLine(option) === shown) ?? shown
  return (
    <select
      id={id}
      value={markedOneLine(current)}
      disabled={isReadOnly(field)}
      {...lockedSelect(locked)}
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

function TabsControl({
  id,
  field,
  tabs,
  value,
  locked,
  onChange,
}: Pick<ControlProps<ViewOf<"enum">>, "id" | "field" | "value" | "locked" | "onChange"> & {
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
            aria-disabled={locked || undefined}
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

function ChoicesControl({
  id,
  labelId,
  field,
  shown,
  value,
  placeholder,
  locked,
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
  if (locked && open) {
    setOpen(false)
    setSearch("")
  }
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
            if (opened && locked) return
            setOpen(opened)
            if (!opened) setSearch("")
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              id={id}
              role="combobox"
              aria-disabled={locked || undefined}
              className="form-choices-picker"
            >
              {chosen.length > 0
                ? `${chosen.length} selected`
                : placeholder === undefined
                  ? "Select options..."
                  : markedOneLine(placeholder)}
              <ChevronsUpDown aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <ChoicesContent aria-label={name}>
            <CommandRoot label={`Search ${name}`}>
              <CommandInput
                placeholder="Search options..."
                value={search}
                onValueChange={setSearch}
              />
              <CommandList label={name} onPointerMoveCapture={ignoreStillPointer()}>
                <CommandEmpty>No match found.</CommandEmpty>
                {options.map((option) => (
                  <CommandItem
                    key={option}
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
          </ChoicesContent>
        </Popover>
      )}
      <EntryList
        entries={chosen.map((each) =>
          listed(each)
            ? { name: labelOf(each), shown: labelOf(each) }
            : { name: textOf(each), shown: `${textOf(each)} (not an option)` },
        )}
        readOnly={isReadOnly(field)}
        locked={locked}
        chips
        onRemove={(index) => onChange(chosen.filter((_, at) => at !== index))}
      />
    </div>
  )
}

const OFF =
  "in-data-gray:cursor-not-allowed in-data-gray:opacity-50 in-data-gray:active:translate-y-0 in-data-gray:active:shadow-none"

const OFF_OUTLINE = `${OFF} in-data-gray:hover:bg-background in-data-gray:hover:text-foreground dark:in-data-gray:hover:bg-input/30`

const OFF_PRIMARY = `${OFF} in-data-gray:hover:bg-primary in-data-gray:active:shadow-sm`

const ADD = `text-secondary-foreground ${OFF} in-data-gray:hover:bg-secondary`

const REMOVE = `ml-2 size-8 text-muted-foreground hover:text-destructive hover:bg-destructive-muted shadow-none hover:shadow-none active:shadow-none active:translate-y-0 ${OFF} in-data-gray:hover:bg-transparent in-data-gray:hover:text-muted-foreground`

function EntryList({
  entries,
  readOnly,
  locked,
  none,
  chips = false,
  onRemove,
}: {
  readonly entries: ReadonlyArray<{ readonly name: string; readonly shown: string }>
  readonly readOnly: boolean
  readonly locked: boolean
  readonly none?: string
  readonly chips?: boolean
  readonly onRemove: (index: number) => void
}) {
  if (entries.length === 0)
    return readOnly || none === undefined ? null : <p className="form-entries-none">{none}</p>
  const remove = (index: number) => {
    ignoreHeldKey()
    ignoreRepeatedClicks()
    onRemove(index)
  }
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
                aria-disabled={locked || undefined}
                onClick={() => remove(index)}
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
                aria-disabled={locked || undefined}
                onClick={() => remove(index)}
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

function ListControl({
  id,
  field,
  value,
  placeholder,
  suggesting,
  locked,
  onChange,
}: ControlProps) {
  const items = isList(value) ? value : []
  const [text, setText] = useState("")
  const add = () => {
    if (locked) return
    const item = text.trim()
    if (item === "") return
    onChange([...items, item])
    setText("")
  }
  const box = {
    id,
    placeholder:
      placeholder === undefined ? "Type an entry and press Enter..." : markedOneLine(placeholder),
    value: text,
    readOnly: locked,
  }
  return (
    <div className="form-entries">
      {isReadOnly(field) ? null : (
        <div className="form-entry-add">
          {suggesting === undefined ? (
            <input
              {...box}
              type="text"
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return
                event.preventDefault()
                add()
              }}
            />
          ) : (
            <SuggestInput
              {...box}
              suggesting={suggesting}
              chosen={items}
              stays
              onText={setText}
              onPick={(item) => {
                onChange(
                  items.includes(item) ? items.filter((each) => each !== item) : [...items, item],
                )
                setText("")
              }}
              onEnter={add}
            />
          )}
          <Button
            type="button"
            variant="secondary"
            className={ADD}
            aria-disabled={locked || undefined}
            onClick={add}
          >
            Add
          </Button>
        </div>
      )}
      <EntryList
        entries={items.map((item) => ({ name: textOf(item), shown: textOf(item) }))}
        readOnly={isReadOnly(field)}
        locked={locked}
        onRemove={(index) => onChange(items.filter((_, at) => at !== index))}
      />
    </div>
  )
}

function MapControl({ id, field, value, locked, onChange }: ControlProps) {
  const map = isEntries(value) ? value : {}
  const [key, setKey] = useState("")
  const [text, setText] = useState("")
  const add = () => {
    if (locked || key.trim() === "" || text.trim() === "") return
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
            readOnly={locked}
            onChange={(event) => setKey(event.target.value)}
          />
          <input
            type="text"
            placeholder="Value"
            value={text}
            readOnly={locked}
            onChange={(event) => setText(event.target.value)}
          />
          <Button
            type="button"
            variant="secondary"
            className={ADD}
            aria-disabled={locked || undefined}
            onClick={add}
          >
            Add
          </Button>
        </div>
      )}
      <EntryList
        entries={entries.map(([name, entry]) => ({ name, shown: `${name}: ${textOf(entry)}` }))}
        readOnly={isReadOnly(field)}
        locked={locked}
        none="No entries added yet. Add key-value pairs above to get started."
        onRemove={(index) => onChange(Object.fromEntries(entries.filter((_, at) => at !== index)))}
      />
    </div>
  )
}

const schemaOf = (
  schema: ElementTypes | undefined,
): ReadonlyArray<readonly [string, ElementType]> =>
  Object.entries(schema ?? {}).map(([name, type]) => [name, type === "unknown" ? "string" : type])

const typedIn = (values: Readonly<Record<string, string>>, name: string) =>
  Object.hasOwn(values, name) ? values[name] : undefined

function EntriesControl({
  id,
  labelId,
  field,
  value,
  locked,
  onChange,
}: ControlProps<ViewOf<"map">>) {
  const map = isEntries(value) ? value : {}
  const schema = schemaOf(field.schema)
  const [adding, setAdding] = useState<{
    readonly key: string
    readonly values: Readonly<Record<string, string>>
  }>()
  const entries = Object.entries(map)
  const save = (key: string, values: Readonly<Record<string, string>>) => {
    if (locked) return
    const entry = schema.flatMap(([name, type]) => {
      const text = typedIn(values, name) ?? (type === "bool" ? "false" : undefined)
      const unset = text === undefined || (text === "" && type !== "string")
      return unset ? [] : [[name, readText(type, text)] as const]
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
          aria-disabled={locked || undefined}
          onClick={() => (locked ? undefined : setAdding({ key: "", values: {} }))}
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
            readOnly={locked}
            onChange={(event) => setAdding({ ...adding, key: event.target.value })}
          />
          {schema.map(([name, type], position) => {
            const shown = typedIn(adding.values, name) ?? ""
            const fieldId = `${id}-${position}`
            const set = (text: string) => {
              if (locked) return
              setAdding({ ...adding, values: { ...adding.values, [name]: text } })
            }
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
                    {...lockedSelect(locked)}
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
                    readOnly={locked}
                    onChange={(event) => set(event.target.value)}
                  />
                )}
              </div>
            )
          })}
          <div className="form-entry-actions">
            <Button
              type="button"
              className={OFF_PRIMARY}
              aria-disabled={locked || undefined}
              disabled={adding.key.trim() === ""}
              onClick={() => save(adding.key, adding.values)}
            >
              Save Entry
            </Button>
            <Button
              type="button"
              variant="outline"
              className={OFF_OUTLINE}
              aria-disabled={locked || undefined}
              onClick={() => (locked ? undefined : setAdding(undefined))}
            >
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
        locked={locked}
        none='No entries added yet. Click "Add" above to get started.'
        onRemove={(index) => onChange(Object.fromEntries(entries.filter((_, at) => at !== index)))}
      />
    </div>
  )
}

/** One box per element in position order: an object's integer keys ("0", "1") list ascending. */
function TupleControl({
  id,
  labelId,
  field,
  schema,
  value,
  locked,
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
                locked={locked}
                invalid={field.error !== undefined}
                onChange={(number) => set(index, number)}
              />
            ) : type === "bool" ? (
              <select
                id={elementId}
                value={String(item === true)}
                disabled={isReadOnly(field)}
                {...lockedSelect(locked)}
                aria-invalid={field.error !== undefined}
                onChange={(event) => set(index, event.target.value === "true")}
              >
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : (
              <ElementTextBox
                id={elementId}
                type={type}
                value={item}
                disabled={isReadOnly(field)}
                locked={locked}
                invalid={field.error !== undefined}
                onChange={(next) => set(index, next)}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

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
