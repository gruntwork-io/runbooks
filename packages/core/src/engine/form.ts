/**
 * A form as the session holds it: a form block's, or a task's own. It starts
 * from the runbook's defaults, and `enter` puts in what a person or agent
 * sends, as if typed. A value is checked when the form is read, not when it
 * is entered: an invalid one stays in the form, with its error, until someone
 * changes it, as it would in the window.
 *
 * A field that holds its linked default as written gives what it comes to
 * when the form is read, and a field's options from an output are read then
 * too (linked.ts), from what the form reads beyond its own fields
 * (`FormSources`).
 */
import { Redacted, Result, Schema } from "effect"
import type { BlockId, FormOutputDecls, TaskValues } from "@runbooks/blocks-core/contract"
import {
  type Field,
  FieldValue,
  type FormSpec,
  type Section,
  templateText,
} from "@runbooks/blocks-core/form"
import type { TreeNode } from "../document/tree.ts"
import { markdownTree } from "../document/markdown.ts"
import { MAX_NESTING } from "../document/mdx.ts"
import { nearest } from "../document/nearest.ts"
import { valueAt } from "../document/valueTemplate.ts"
import { showsOf } from "../domain/boilerplate/showWhen.ts"
import { validateVariableValue } from "../domain/boilerplate/validators.ts"
import { type Held, hold, reveal, visible } from "./held.ts"
import { fieldLabel } from "./label.ts"
import {
  isLinked,
  type Linked,
  type LinkLookup,
  linkedValue,
  linkedOptions,
  linkProblems,
  outputsReadBy,
  toBlockId,
  waitMessages,
} from "./linked.ts"
import type { FieldView, Origin } from "./protocol.ts"

/** What a form reads beyond its own fields, for its linked defaults and its options from outputs. */
export interface FormSources {
  /**
   * A field of the forms its block reads (`inputsId`), as a linked default
   * of another form reads it (`linkedFieldsOf`), the last form with it
   * winning; undefined when none has it.
   */
  readonly field: LinkLookup["field"]
  /** An output its block gave; `notRun` while the block is not done; undefined once it is done without it. */
  readonly output: LinkLookup["output"]
  /**
   * The form is a task's own that inherits (`TaskBlock.inheritsFields`):
   * each of its fields that a form its block reads has (`field`) is that
   * form's value, read-only (`FieldView.readOnly` `inherited`), and that
   * form shows its error. The human's ruling of 2026-12-02 (2d): "the other
   * block's value wins, read-only".
   */
  readonly inherits: boolean
}

interface Entry {
  readonly field: Field
  /** The field's description as the window walks it, parsed once, when the form is made. */
  readonly description: TreeNode
  /** The section it is in (`Field.section`), as the form's spec lists it. */
  readonly section: Section | undefined
  /** Absent while the field is empty. */
  readonly value: Held<FieldValue> | undefined
  /** An agent set or confirmed it, and no person has changed it since. */
  readonly reviewed: boolean
}

/** One entry per field, in the order the window draws them (`FormSpec.sections`). */
export type Form = ReadonlyArray<Entry>

/** A field nobody may change: a locked one, or a hidden one, which is locked too. */
const isLocked = (field: Field): boolean => field.locked || field.hidden

/** A field only the block's own view sets, in the window (`Field.setBy`). */
const isSetByView = (field: Field): boolean => field.setBy === "view"

/** A field with nothing for an agent to review: one nobody may change, or one an agent may not set. */
const needsNoReview = (field: Field): boolean => isLocked(field) || field.setBy !== undefined

/**
 * Why `origin` may not put a value in `field`, or undefined when it may: an
 * `inherited` one takes the value of a form its block reads.
 */
function refusalOf(field: Field, origin: Origin, inherited: boolean): string | undefined {
  if (inherited)
    return `"${field.name}" is read-only: its value comes from a form the block reads (\`inputsId\`).`
  if (isLocked(field)) return `"${field.name}" is read-only.`
  if (origin !== "agent") return undefined
  if (isSetByView(field))
    return `"${field.name}" is set by the block's view in the window, not by an agent.`
  if (field.setBy === "person")
    return `"${field.name}" is set by the person, in the window, not by an agent.`
  return undefined
}

/**
 * What a field holds: `value`, or nothing for a blank number or choice, as a
 * cleared control sends `""`. A text field keeps `""`, which is a value.
 */
function fill(field: Field, value: FieldValue | undefined): Held<FieldValue> | undefined {
  switch (field.type) {
    case "int":
    case "float":
    case "enum":
      if (value === "") return undefined
      break
    case "string":
    case "bool":
    case "list":
    case "map":
      break
  }
  return value === undefined ? undefined : hold(field.sensitive, value)
}

/** What a field starts with: its default, else what its control shows untouched (an unticked box). */
const startOf = (field: Field): FieldValue | undefined =>
  field.default ?? (field.type === "bool" ? false : undefined)

/** What a field starts with (`startOf`), held sensitive when the field is. */
const startHeld = (field: Field): Held<FieldValue> | undefined => {
  const start = startOf(field)
  return start === undefined ? undefined : hold(field.sensitive, start)
}

/**
 * What a task reads for an empty field: `""`, as the app's templates render
 * an optional field left empty, or an empty list or map.
 */
function emptyOf(field: Field): FieldValue {
  switch (field.type) {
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
  }
}

const sameValue = Schema.toEquivalence(Schema.UndefinedOr(FieldValue))

/**
 * `spec`'s sections in the order the window draws them: as `spec.sections`
 * lists them, each once, where it is first; then any a field names that it
 * does not list, in the order of their first field, unfolded.
 */
function sectionsIn(spec: FormSpec): ReadonlyArray<Section> {
  const listed = new Map<string, Section>()
  for (const section of spec.sections)
    if (!listed.has(section.name)) listed.set(section.name, section)
  for (const { section: name } of spec.fields)
    if (name !== undefined && !listed.has(name)) listed.set(name, { name, collapsed: false })
  return [...listed.values()]
}

/**
 * Why the form cannot hold `field` as written: a message for each reason.
 * None quotes its default, which may be a secret. A field's form is a
 * block's code, so these are the block's bugs, found when its form is made.
 */
function problemsOf(field: Field, description: TreeNode | undefined): ReadonlyArray<string> {
  const named = `the field "${field.name}"`
  return [
    ...(description === undefined
      ? [
          `The description of ${named} is nested more than ${MAX_NESTING} levels deep. A description may nest its quotes and lists, and the parts inside them, at most ${MAX_NESTING} levels deep.`,
        ]
      : []),
    ...(field.multiline === true && field.type !== "string"
      ? [`The field "${field.name}" is multiline, which only a string field can be.`]
      : []),
  ]
}

/**
 * A form for `spec`, from its defaults, none of them reviewed, its fields
 * in the order the window draws them, or why it cannot be made: for each
 * field in `spec`'s order, a description nested too deep for the window to
 * draw (`markdownTree`), or a multiline field that is not a string; then
 * each linked default that can't be filled in, or reads itself
 * (`linkProblems`).
 */
export function makeForm(spec: FormSpec): Result.Result<Form, ReadonlyArray<string>> {
  const parsed = spec.fields.map((field) => ({
    field,
    description: markdownTree(field.description),
  }))
  const problems = [
    ...parsed.flatMap(({ field, description }) => problemsOf(field, description)),
    ...linkProblems(spec.fields),
  ]
  if (problems.length > 0) return Result.fail(problems)
  const sections = sectionsIn(spec)
  const entries = parsed.flatMap(({ field, description }): ReadonlyArray<Entry> =>
    description === undefined
      ? []
      : [
          {
            field,
            description,
            section: sections.find(({ name }) => name === field.section),
            value: fill(field, startOf(field)),
            reviewed: false,
          },
        ],
  )
  // Fields in no section first; the sort keeps field order within each.
  const rank = ({ section }: Entry) => (section === undefined ? -1 : sections.indexOf(section))
  return Result.succeed([...entries].sort((a, b) => rank(a) - rank(b)))
}

/**
 * The sections the form's fields are in, in order, each once: what the
 * window folds them in. A section no field is in is left out.
 */
export function sectionsOf(form: Form): ReadonlyArray<Section> {
  const found = new Map<string, Section>()
  for (const { section } of form)
    if (section !== undefined && !found.has(section.name)) found.set(section.name, section)
  return [...found.values()]
}

/** A field's options: as written, or its output's once read (`Field.optionsFrom`). */
type Options = Pick<Field, "options" | "optionLabels">

/** Why a value is not one the field's type holds, with `options` its options. */
function typeError(field: Field, options: Options, value: FieldValue): string | undefined {
  switch (field.type) {
    case "string":
      return typeof value === "string" ? undefined : "Expected text."
    case "int":
      return Number.isInteger(value) ? undefined : "Expected a whole number."
    case "float":
      return typeof value === "number" ? undefined : "Expected a number."
    case "bool":
      return typeof value === "boolean" ? undefined : "Expected true or false."
    case "enum": {
      const listed = options.options ?? []
      if (typeof value === "string" && listed.length === 0) return undefined
      return typeof value === "string" && listed.includes(value)
        ? undefined
        : `Expected one of: ${listed.join(", ")}.`
    }
    case "list":
      return Array.isArray(value) ? undefined : "Expected a list."
    case "map":
      return typeof value === "object" && !Array.isArray(value)
        ? undefined
        : "Expected a map of names to values."
  }
}

/**
 * Why a value is not among options from an output (`Field.optionsFrom`): an
 * enum's value, or one of a list's items. Unlike options written in the
 * runbook, they bound a list's items, and an enum's value though there are
 * none.
 */
function outsideOptions(field: Field, options: Options, value: FieldValue): string | undefined {
  if (field.type !== "enum" && field.type !== "list") return undefined
  const listed = options.options ?? []
  const items = Array.isArray(value) ? value : [value]
  if (items.every((item) => typeof item === "string" && listed.includes(item))) return undefined
  return listed.length === 0
    ? "Expected one of the options, and there are none."
    : `Expected one of: ${listed.join(", ")}.`
}

/**
 * The field's error for `value`, with `options` its options, undefined
 * while they are still to come: an empty field is the required check's to
 * judge. No message holds the value, so a sensitive one stays out of it. The
 * required message names the field by its label, as the window draws it.
 */
const fieldError = (
  field: Field,
  options: Options | undefined,
  value: FieldValue | undefined,
): string | undefined =>
  (value === undefined ? undefined : typeError(field, options ?? {}, value)) ??
  (value === undefined || options === undefined || field.optionsFrom === undefined
    ? undefined
    : outsideOptions(field, options, value)) ??
  validateVariableValue(
    {
      name: field.name,
      type: field.type,
      required: field.required,
      validations: field.validations.map(({ kind, message, args }) => ({
        type: kind,
        ...(message === undefined ? {} : { message }),
        ...(args === undefined ? {} : { args }),
      })),
    },
    value,
    fieldLabel(field.name),
  )

interface Checked extends Entry {
  /** Its `showWhen` holds, or it has none. A field it hides is not asked for, nor checked. */
  readonly asked: boolean
  /** It is a task's own field that a form its block reads has (`FormSources.inherits`): it gives that form's value. */
  readonly inherited: boolean
  /**
   * What its readers get, when it holds a value they may read: what it
   * holds, or what its linked default comes to; for a field not asked for,
   * its default. Not `Ready` while that waits for a block, or can't be read.
   */
  readonly gives: Linked<Held<FieldValue> | undefined>
  /** It holds its linked default as written: `gives` is what that comes to. */
  readonly follows: boolean
  readonly options: Options
  /** Why it is not read yet: each block its default or options wait for (`FieldView.unresolved`). */
  readonly waits: ReadonlyArray<string>
  /** Each block its options wait for, while it is asked for. */
  readonly optionsWaitFor: ReadonlyArray<BlockId>
  readonly error: string | undefined
}

const revealed = (entry: Entry): FieldValue | undefined =>
  entry.value === undefined ? undefined : reveal(entry.value)

/** Whether the entry holds its field's linked default as written. */
const followsLink = ({ field, value }: Entry): boolean =>
  field.default !== undefined &&
  isLinked(field.default) &&
  value !== undefined &&
  sameValue(reveal(value), field.default)

/**
 * What the field's linked default comes to in `form`, with `sources`: a
 * field it reads by name is the form's own, as `readOwn` reads it, else one
 * of the forms its block reads. `linkProblems` refused a default that reads
 * itself, so a field met again on the way gives nothing.
 */
function linksOf(
  form: Form,
  sources: FormSources,
  readOwn: (entry: Entry) => Linked<Held<FieldValue>>,
): (field: Field) => Linked<Held<FieldValue>> | undefined {
  const done = new Map<string, Linked<Held<FieldValue>>>()
  const linking = new Set<string>()
  const of = (field: Field): Linked<Held<FieldValue>> | undefined => {
    if (field.default === undefined || !isLinked(field.default)) return undefined
    const known = done.get(field.name)
    if (known !== undefined) return known
    if (linking.has(field.name)) return { _tag: "Failed", error: "The default reads itself." }
    linking.add(field.name)
    const linked = linkedValue(field, field.default, {
      field: (name) => {
        const own = form.find((entry) => entry.field.name === name)
        if (own === undefined) return sources.field(name)
        return readOwn(own)
      },
      output: sources.output,
    })
    linking.delete(field.name)
    done.set(field.name, linked)
    return linked
  }
  return of
}

/**
 * Each field of `form`, checked: whether its `showWhen` asks for it, what
 * it gives, and its error. One function decides what a field gives
 * (`givenWhen`), for the `showWhen` of another field and for a linked
 * default that reads it (`readBy`) as for its readers. `linkProblems`
 * refused a loop through defaults and `showWhen`, so each field is
 * checked once, the first time it is read.
 */
function check(form: Form, sources: FormSources): ReadonlyArray<Checked> {
  const entries = new Map(form.map((entry) => [entry.field.name, entry]))
  const checked = new Map<string, Checked>()
  const linked = linksOf(form, sources, (entry) => readBy(checkedOf(entry)))
  /**
   * What the form its block reads gives of the field `entry` inherits, as a
   * linked default reads it, or undefined when it inherits none. That form
   * shows its error and what it waits for: here the field has neither, and
   * gives nothing while that form's does not, as a field with an error
   * does, and a form that reads this one gets that form's.
   */
  const inheritedBy = (entry: Entry): Linked<Held<FieldValue>> | undefined =>
    sources.inherits ? sources.field(entry.field.name) : undefined
  /**
   * What `entry` gives while it is asked for: what it holds, or what its
   * linked default comes to while it follows it; and while it is not: its
   * start, or what its linked default comes to. An inherited one gives what
   * the form it comes from gives, either way.
   */
  const givenWhen = (entry: Entry, asked: boolean): Linked<Held<FieldValue> | undefined> =>
    inheritedBy(entry) ??
    ((asked ? followsLink(entry) : isLinkedDefault(entry.field))
      ? (linked(entry.field) ?? { _tag: "Ready", value: undefined })
      : { _tag: "Ready", value: asked ? entry.value : startHeld(entry.field) })
  const shows = showsOf(
    form.map((entry) => entry.field),
    (field, shown) => {
      const gives = givenWhen(entries.get(field.name)!, shown)
      return gives._tag === "Ready" && gives.value !== undefined ? reveal(gives.value) : undefined
    },
  )
  const checkedOf = (entry: Entry): Checked => {
    const { field } = entry
    const known = checked.get(field.name)
    if (known !== undefined) return known
    const asked = shows(field)
    const inherited = inheritedBy(entry) !== undefined
    const gives = givenWhen(entry, asked)
    // An inherited field's options, and what it waits for, are the form's it comes from.
    const options: Linked<Options> =
      field.optionsFrom === undefined || inherited
        ? { _tag: "Ready", value: field }
        : linkedOptions(field.optionsFrom, sources.output)
    const optionsWaitFor = asked && options._tag === "Waiting" ? [...options.outputs.keys()] : []
    const waits = [
      ...(gives._tag === "Waiting" && !inherited ? waitMessages(gives.outputs, "default") : []),
      ...(asked && options._tag === "Waiting" ? waitMessages(options.outputs, "options") : []),
    ]
    const shownOptions = options._tag === "Ready" ? options.value : {}
    const error =
      !asked || inherited
        ? undefined
        : gives._tag === "Failed"
          ? gives.error
          : options._tag === "Failed"
            ? options.error
            : gives._tag === "Waiting"
              ? undefined
              : fieldError(
                  field,
                  // Options still to come check nothing yet.
                  options._tag === "Waiting" ? undefined : shownOptions,
                  gives.value === undefined ? undefined : reveal(gives.value),
                )
    const result = {
      ...entry,
      asked,
      inherited,
      gives,
      follows: !inherited && followsLink(entry),
      options: shownOptions,
      waits,
      optionsWaitFor,
      error,
    }
    checked.set(field.name, result)
    return result
  }
  return form.map(checkedOf)
}

/** Whether the field's default is linked: a `{{ }}` in it. */
const isLinkedDefault = (field: Field): boolean =>
  field.default !== undefined && isLinked(field.default)

/**
 * What a linked default that reads the field gets: what the field's
 * readers get (`givenOf`), or, while it waits or its own default can't be
 * filled in, that.
 */
const readBy = (checked: Checked): Linked<Held<FieldValue>> =>
  checked.gives._tag === "Ready" ? { _tag: "Ready", value: givenOf(checked) } : checked.gives

/**
 * A client is shown the field: it is asked for, and not `hidden`, or hidden
 * with an error, which it shows locked, so a block never waits on a field
 * nobody can see.
 */
const isShown = ({ asked, error, field }: Checked): boolean =>
  asked && (!field.hidden || error !== undefined)

/**
 * Puts `values` in the fields they name. A value an agent enters is reviewed;
 * one a person changes is not, since the agent has not seen it. A field
 * nobody may change, an inherited one among them, one only the block's view
 * sets that an agent sends, or one the form lacks, keeps its value, and is
 * rejected with the reason.
 * A value that is a field's linked default as written puts the link back,
 * as a Reset does; any other is the value, `{{ }}` and all.
 */
export function enter(
  form: Form,
  values: Readonly<Record<string, FieldValue>>,
  origin: Origin,
  sources: FormSources,
): { readonly form: Form; readonly rejected: Record<string, string> } {
  const sent = new Map(Object.entries(values))
  const checked = check(form, sources)
  const shown = new Set(checked.filter(isShown).map(({ field }) => field.name))
  const inherited = new Set(
    checked.filter((entry) => entry.inherited).map(({ field }) => field.name),
  )
  const refused = (field: Field) => refusalOf(field, origin, inherited.has(field.name))
  const settable = form
    .filter((entry) => !entry.field.hidden || shown.has(entry.field.name))
    .map((entry) => entry.field)
  const rejected = Array.from(sent.keys()).flatMap((name): Array<[string, string]> => {
    const field = settable.find((candidate) => candidate.name === name)
    if (field === undefined) {
      const near = nearest(
        name,
        settable.map((candidate) => candidate.name),
      )
      const hint = near === undefined ? "" : ` Did you mean "${near}"?`
      return [[name, `The form has no field "${name}".${hint}`]]
    }
    const refusal = refused(field)
    return refusal === undefined ? [] : [[name, refusal]]
  })
  return {
    form: form.map((entry) => {
      const sentValue = sent.get(entry.field.name)
      if (sentValue === undefined || refused(entry.field) !== undefined) return entry
      const value = fill(entry.field, sentValue)
      const changed = !sameValue(revealed(entry), value === undefined ? undefined : reveal(value))
      return { ...entry, value, reviewed: reviewedAfter(entry, origin, changed) }
    }),
    rejected: Object.fromEntries(rejected),
  }
}

/**
 * The values a person or agent may change, by field name, as a saved
 * session keeps them: null for a field left empty. A locked or hidden field
 * holds the runbook's own, so it is not kept.
 */
export const savedValuesOf = (form: Form): Record<string, FieldValue | null> =>
  Object.fromEntries(
    form
      .filter(({ field }) => !field.locked && !field.hidden)
      .map((entry) => [entry.field.name, revealed(entry) ?? null]),
  )

/**
 * The form with a resumed session's values put back in the fields a person
 * or agent may change, none of them reviewed: an agent of the session
 * before has not seen them in this one. A value for a field the form no
 * longer has is dropped; one the field no longer takes stays, with its
 * error, as one typed would.
 */
export const restoreValues = (
  form: Form,
  saved: Readonly<Record<string, FieldValue | null>>,
): Form =>
  form.map((entry) => {
    const { field } = entry
    const value = Object.hasOwn(saved, field.name) ? saved[field.name] : undefined
    if (value === undefined || field.locked || field.hidden) return entry
    return { ...entry, value: value === null ? undefined : fill(field, value), reviewed: false }
  })

function reviewedAfter(entry: Entry, origin: Origin, changed: boolean): boolean {
  switch (origin) {
    case "agent":
      return true
    case "person":
      return entry.reviewed && !changed
  }
}

/** An agent accepts every field a client is shown, as it stands. */
export const confirm = (form: Form, sources: FormSources): Form =>
  check(form, sources).map((checked) => ({
    field: checked.field,
    description: checked.description,
    section: checked.section,
    value: checked.value,
    reviewed: checked.reviewed || isShown(checked),
  }))

/** Each field's error, by name, in the form's order. */
export const fieldErrors = (
  form: Form,
  sources: FormSources,
): ReadonlyArray<readonly [string, string]> =>
  check(form, sources).flatMap(({ field, error }) =>
    error === undefined ? [] : [[field.name, error]],
  )

/**
 * Whether a block that reads the form may read it now: no field has an
 * error, and none waits for a block to run (`FieldView.unresolved`), so
 * each gives what it will.
 */
export const isReadable = (form: Form, sources: FormSources): boolean =>
  check(form, sources).every(({ error, waits }) => error === undefined && waits.length === 0)

/**
 * Each block whose output the options of a field asked for wait on: the
 * form can't be submitted until it runs, since no value can be checked
 * against them. A linked default that waits holds only the form's readers
 * (`isReadable`).
 */
export const optionsWaitFor = (form: Form, sources: FormSources): ReadonlySet<BlockId> =>
  new Set(check(form, sources).flatMap((checked) => checked.optionsWaitFor))

/**
 * Each output the form's fields read, by block: their linked defaults'
 * (`outputsReadBy`), and their options from an output, whether or not
 * the field is asked for.
 */
export function fieldOutputsOf(form: Form): ReadonlyMap<BlockId, ReadonlySet<string>> {
  const read = new Map<BlockId, Set<string>>()
  const add = (block: BlockId, key: string) =>
    read.set(block, (read.get(block) ?? new Set()).add(key))
  for (const { field } of form) {
    if (field.default !== undefined)
      for (const [block, keys] of outputsReadBy(field.default))
        for (const key of keys) add(block, key)
    if (field.optionsFrom !== undefined)
      add(toBlockId(field.optionsFrom.block), field.optionsFrom.output)
  }
  return read
}

/**
 * What a block that reads `{{ .inputs.<input> }}` finds in the form, by the
 * field the input names (the part before its first `.`): `absent` for a
 * form without that field; `empty` while the field is asked for, has no
 * error, and gives a task nothing at `input`, so the block waits for a
 * value (#489); otherwise `ready`. Nothing is `""`, or no entry at a map's
 * key. A default, `""` included, lets the field itself stay `""`, as
 * today's app has it, but not a key in it. A field with an error, or one
 * that waits, holds the block already, as the form's own check
 * (`isReadable`), and a field its `showWhen` hides is not asked for: it
 * gives its default.
 */
export function inputIn(
  form: Form,
  input: string,
  sources: FormSources,
): "absent" | "empty" | "ready" {
  const [name, ...keys] = input.split(".")
  const checked = check(form, sources).find(({ field }) => field.name === name)
  if (checked === undefined) return "absent"
  const { asked, error, field, gives } = checked
  if (!asked || error !== undefined || gives._tag !== "Ready") return "ready"
  const value = valueAt(gives.value === undefined ? emptyOf(field) : reveal(gives.value), keys)
  return isEmptyInput(field, keys, value) ? "empty" : "ready"
}

/**
 * Whether `value`, what a field asked for with no error gives at `keys`,
 * leaves a block that reads it waiting (`inputIn`): nothing, or `""`
 * where the field has no default, or at a map's key.
 */
const isEmptyInput = (
  field: Field,
  keys: ReadonlyArray<string>,
  value: FieldValue | undefined,
): boolean =>
  value === undefined || (value === "" && !(keys.length === 0 && field.default !== undefined))

/**
 * What a run started now gets at `{{ .inputs.<name>.<keys> }}` from a form
 * that has the field `name`, as its values (`valuesOf`) give it, held
 * sensitive as `givenOf` holds it:
 *
 * - `Waiting` while the run cannot start for it: its linked default waits
 *   for a block, or the field is asked for and has an error, or gives
 *   nothing a block may read (`inputIn`'s `empty`).
 * - `Missing` where the value has no `keys` a run reads: a hidden field's
 *   default without them. The run fails, naming the reference.
 * - `Value` otherwise.
 */
export type InputRead =
  | { readonly _tag: "Value"; readonly value: FieldValue; readonly sensitive: boolean }
  | { readonly _tag: "Waiting" | "Missing"; readonly sensitive: boolean }

/**
 * Reads the form's fields as a run started now gets them (`InputRead`),
 * the form checked once for every read: undefined for a field it does not
 * have.
 */
export function inputReader(
  form: Form,
  sources: FormSources,
): (path: readonly [string, ...Array<string>]) => InputRead | undefined {
  const checked = new Map(check(form, sources).map((entry) => [entry.field.name, entry]))
  return ([name, ...keys]) => {
    const found = checked.get(name)
    if (found === undefined) return undefined
    const given = givenOf(found)
    const { sensitive } = given
    const { asked, error, field, gives } = found
    if (gives._tag === "Waiting" || (asked && error !== undefined))
      return { _tag: "Waiting", sensitive }
    const value = valueAt(reveal(given), keys)
    if (asked && isEmptyInput(field, keys, value)) return { _tag: "Waiting", sensitive }
    return value === undefined
      ? { _tag: "Missing", sensitive }
      : { _tag: "Value", value, sensitive }
  }
}

/**
 * The fields a client is shown that nobody has set or confirmed. A locked
 * field has nothing to review, and nor has one the block's view sets: the
 * person gave it there, and an agent could not change it.
 */
export const unreviewedOf = (form: Form, sources: FormSources): ReadonlyArray<string> =>
  check(form, sources)
    .filter(
      (checked) =>
        isShown(checked) &&
        !checked.reviewed &&
        !needsNoReview(checked.field) &&
        !checked.inherited,
    )
    .map(({ field }) => field.name)

/**
 * The fields a client is shown, sensitive values hidden. An inherited one
 * shows the value of the form it comes from (`Checked.gives`), read-only,
 * and no default of its own.
 */
export const fieldViews = (form: Form, sources: FormSources): ReadonlyArray<FieldView> =>
  check(form, sources)
    .filter(isShown)
    .map((checked) => {
      const { field, description, reviewed, error, follows, gives, options, waits } = checked
      const { inherited } = checked
      const value = inherited ? (gives._tag === "Ready" ? gives.value : undefined) : checked.value
      const ownDefault = !inherited && field.default !== undefined && !field.sensitive
      return {
        name: field.name,
        type: field.type,
        description,
        required: field.required,
        sensitive: field.sensitive,
        ...(options.options === undefined ? {} : { options: options.options }),
        ...(options.optionLabels === undefined ? {} : { optionLabels: options.optionLabels }),
        ...(field.section === undefined ? {} : { section: field.section }),
        ...(field.schema === undefined ? {} : { schema: field.schema }),
        ...(field.schemaInstanceLabel === undefined
          ? {}
          : { schemaInstanceLabel: field.schemaInstanceLabel }),
        ...(field.multiline === undefined ? {} : { multiline: field.multiline }),
        ...(value === undefined ? {} : { value: visible(value) }),
        ...(ownDefault ? { default: field.default } : {}),
        linkedDefault: !inherited && !field.sensitive && isLinkedDefault(field),
        ...(inherited
          ? { readOnly: "inherited" as const }
          : isLocked(field)
            ? { readOnly: "locked" as const }
            : isSetByView(field)
              ? { readOnly: "view" as const }
              : field.setBy === "person"
                ? { setBy: "person" as const }
                : {}),
        ...(error === undefined ? {} : { error }),
        validations: field.validations,
        reviewed: inherited || reviewed || needsNoReview(field),
        ...(follows && gives._tag === "Ready" && gives.value !== undefined
          ? { resolvedValue: visible(gives.value) }
          : {}),
        unresolved: waits,
      }
    })

/**
 * What a block that reads the form gets of a field: what it holds, or what
 * its linked default comes to. A field its `showWhen` hides gives its
 * default, not what was entered before it was hidden. A field with an
 * error, or one that waits, gives what an empty one does, so the form
 * publishes only valid values: a reader's run waits for a readable form
 * anyway (`isReadable`), so only a reader's instruction ever meets one. It
 * is held sensitive when its field is, or a value its linked default read is.
 */
const givenOf = (checked: Checked): Held<FieldValue> =>
  heldBy(checked) ?? hold(checked.field.sensitive, emptyOf(checked.field))

/** What `givenOf` gives of a field that holds a value, or undefined for one a reader gets empty. */
const heldBy = ({ asked, error, gives }: Checked): Held<FieldValue> | undefined =>
  gives._tag !== "Ready" || (asked && error !== undefined) ? undefined : gives.value

/** The values a block that reads the form gets (`givenOf`), each redacted, a sensitive one or not. */
export const valuesOf = (form: Form, sources: FormSources): TaskValues =>
  new Map(
    check(form, sources).map((checked) => [
      checked.field.name,
      Redacted.make(reveal(givenOf(checked))),
    ]),
  )

/**
 * Each field as a linked default of another form reads it
 * (`FormSources.field`): as one of its own form reads it (`readBy`), or,
 * while the field has an error, that error, without its value. Its own
 * form's readers wait for that error, so one of its defaults may read the
 * field as they get it, empty; the other form's readers do not, so a
 * default there must.
 */
export const linkedFieldsOf = (
  form: Form,
  sources: FormSources,
): ReadonlyMap<string, Linked<Held<FieldValue>>> =>
  new Map(check(form, sources).map((checked) => [checked.field.name, readAcross(checked)]))

const readAcross = (checked: Checked): Linked<Held<FieldValue>> =>
  checked.error === undefined ? readBy(checked) : { _tag: "Failed", error: checked.error }

/** The values `valuesOf` gives, each held sensitive as `givenOf` holds it, for the engine's fill. */
export const heldValuesOf = (
  form: Form,
  sources: FormSources,
): ReadonlyMap<string, Held<FieldValue>> =>
  new Map(check(form, sources).map((checked) => [checked.field.name, givenOf(checked)]))

/**
 * What a view is sent of the form (`ShownView.values`): the value a reader
 * gets of each field that holds one, held as `givenOf` holds it. A field a
 * reader gets empty, as `givenOf` fills it, is left out.
 */
export const viewValuesOf = (
  form: Form,
  sources: FormSources,
): ReadonlyMap<string, Held<FieldValue>> =>
  new Map(
    check(form, sources).flatMap((checked): Array<[string, Held<FieldValue>]> => {
      const value = heldBy(checked)
      return value === undefined ? [] : [[checked.field.name, value]]
    }),
  )

/**
 * A submitted form's outputs: each declared output is the value of the field
 * it names, as text, as `valuesOf` gives it to a task, and held sensitive as
 * `givenOf` holds it. The session refuses a form whose output names a field
 * it does not have when it opens, so each declared output is here.
 */
export function outputsOf(
  form: Form,
  declared: FormOutputDecls,
  sources: FormSources,
): ReadonlyMap<string, Held<string>> {
  const values = heldValuesOf(form, sources)
  return new Map(
    Object.entries(declared).flatMap(([output, { field: name }]): Array<[string, Held<string>]> => {
      const value = values.get(name)
      if (value === undefined) return []
      return [[output, hold(value.sensitive, templateText(reveal(value)))]]
    }),
  )
}

/**
 * Whether the form's fields read other blocks: a linked default, or options
 * from an output. Their views can then change with no change to the form.
 */
export const readsOthers = (form: Form): boolean =>
  form.some(
    ({ field }) =>
      field.optionsFrom !== undefined || (field.default !== undefined && isLinked(field.default)),
  )
