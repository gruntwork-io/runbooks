/**
 * A form as the session holds it: a form block's, or a task's own. It starts
 * from the runbook's defaults, and `enter` puts in what a person or agent
 * sends, as if typed. A value is checked when the form is read, not when it
 * is entered: an invalid one stays in the form, with its error, until someone
 * changes it, as it would in the window.
 *
 * A field that holds a template gives what it comes to when the form is
 * read: its linked default as written, or a value typed with `{{ }}` in it
 * (linked.ts). A field's options from an output are read then too, from
 * what the form reads beyond its own fields (`FormSources`).
 */
import { Array as Arr, Function, Redacted, Result, Schema } from "effect"
import type { BlockId, FormOutputDecls, TaskValues } from "@runbooks/blocks-core/contract"
import {
  type Field,
  FieldValue,
  type FormSpec,
  type ListedOptions,
  optionsOf,
  type Section,
  templateText,
  type Validation,
} from "@runbooks/blocks-core/form"
import type { TreeNode } from "../document/tree.ts"
import { markedOneLine } from "../document/invisible.ts"
import { drawsAsMarkdown, markdownTree, textTree } from "../document/markdown.ts"
import { MAX_NESTING } from "../document/mdx.ts"
import { nearest } from "../document/nearest.ts"
import { valueAt } from "../document/valueTemplate.ts"
import type { ShownOptions } from "../domain/boilerplate/options.ts"
import { said } from "../domain/boilerplate/said.ts"
import { showsOf } from "../domain/boilerplate/showWhen.ts"
import { validateVariableValue } from "../domain/boilerplate/validators.ts"
import { type Held, hold, reveal, visible } from "./held.ts"
import { fieldLabel } from "./label.ts"
import {
  isLinked,
  type Linked,
  type LinkLookup,
  linkedOptions,
  linkProblems,
  namesRead,
  outputsReadBy,
  toBlockId,
  linesOf,
  NONE_ENTERED,
  partsIn,
  readTemplate,
  shapeOf,
  type TemplateRead,
  tooManyParts,
  unread,
  waitMessages,
} from "./linked.ts"
import { type FieldView, LIMITS, type Origin, type ValidationView } from "./protocol.ts"
import type { SavedValues } from "./sessionStore.ts"

/** What a form reads beyond its own fields, for its templates and its options from outputs. */
export interface FormSources {
  /**
   * A field of the forms its block reads (`inputsId`), as a linked default
   * of another form reads it (`linkedFieldsOf`), the last form with it
   * winning; undefined when none has it.
   */
  readonly field: LinkLookup["field"]
  /** An output its block gave; `notRun` while the block is not done; undefined once it is done without it. */
  readonly output: LinkLookup["output"]
  /** What the boilerplate renderer made of a template the fill does not render, or undefined while it renders. */
  readonly render: LinkLookup["render"]
  /** Whether a field of the forms its block reads, or an output, is a secret (`LinkLookup.sensitive`). */
  readonly sensitive?: LinkLookup["sensitive"]
  /**
   * The form is a task's own that inherits (`TaskBlock.inheritsFields`):
   * each of its fields that a form its block reads has (`field`) is that
   * form's value, read-only (`FieldView.readOnly` `inherited`), and that
   * form shows its error. The runbook's author fixes such a variable in
   * the other form, where an operator can't overload it in a second place.
   */
  readonly inherits: boolean
  /**
   * Whether the outputs of the block are an earlier session's run's now
   * (`FieldView.fromEarlierRun`). Absent: none are.
   */
  readonly fromEarlierRun?: (block: BlockId) => boolean
}

interface Entry {
  readonly field: Field
  /** The field's description as the window walks it, parsed once, when the form is made. */
  readonly description: TreeNode
  /** The section it is in (`Field.section`), as the form's spec lists it. */
  readonly section: Section | undefined
  /** Absent while the field is empty. */
  readonly value: Held<FieldValue> | undefined
  /**
   * The values entered in place of parts of the template it holds, by the
   * part's `key` (`FieldView.parts`): each part with that key stands for
   * it while the field holds that template. A value for the field takes
   * them out.
   */
  readonly entered: ReadonlyMap<string, Held<string>>
  /** An agent set or confirmed it, and no person has changed it since. */
  readonly reviewed: boolean
}

/** One entry per field, in the order the window draws them (`FormSpec.sections`). */
export type Form = ReadonlyArray<Entry>

/** A field nobody may change: a locked one, or a hidden one, which is locked too. */
const isLocked = (field: Field): boolean => field.locked || field.hidden

/** A field with nothing for an agent to review: one nobody may change, or one an agent may not set. */
const needsNoReview = (field: Field): boolean => isLocked(field) || field.setBy !== undefined

/**
 * Why `origin` may not put a value in `field`, or undefined when it may: an
 * `inherited` one takes the value of a form its block reads.
 */
function refusalOf(field: Field, origin: Origin, inherited: boolean): string | undefined {
  if (inherited)
    return `"${said(field.name)}" is read-only: its value comes from a form the block reads (\`inputsId\`).`
  if (isLocked(field)) return `"${said(field.name)}" is read-only.`
  if (origin !== "agent") return undefined
  switch (field.setBy) {
    case undefined:
      return undefined
    case "view":
      return `"${said(field.name)}" is set by the block's view in the window, not by an agent.`
    case "person":
      return `"${said(field.name)}" is set by the person, in the window, not by an agent.`
    default:
      return Function.absurd(field.setBy)
  }
}

/** Who may change a field, as the view shows it: nobody, the form it comes from, the block's view, the person, or anyone. */
function accessOf(
  field: Field,
  inherited: boolean,
): {
  readonly readOnly?: "locked" | "inherited" | "view"
  readonly setBy?: "person"
} {
  if (inherited) return { readOnly: "inherited" as const }
  if (isLocked(field)) return { readOnly: "locked" as const }
  switch (field.setBy) {
    case undefined:
      return {}
    case "view":
      return { readOnly: "view" as const }
    case "person":
      return { setBy: "person" as const }
    default:
      return Function.absurd(field.setBy)
  }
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

/**
 * What a field starts with: its default, else what its control shows
 * untouched, as today's form and `runbooks test` start it: an unticked
 * box, or a tuple's elements, false for a bool and "" for any other, in
 * position order (an object's whole-number keys come in that order).
 */
const startOf = (field: Field): FieldValue | undefined =>
  field.default ??
  (field.type === "bool"
    ? false
    : field.type === "list" && field.items?._tag === "Tuple"
      ? Object.values(field.items.schema).map((type) => (type === "bool" ? false : ""))
      : undefined)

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
 * Why the form cannot hold `field` as written: its description nested too
 * deep for the window to draw (one longer than `MAX_BLOCK_MARKDOWN_CHARS` is
 * drawn as its text, and nests no more). It doesn't quote the field's
 * default, which may be a secret. A field's form is a block's code, so this
 * is the block's bug, found when its form is made.
 */
function problemsOf(field: Field, description: TreeNode | undefined): ReadonlyArray<string> {
  return description === undefined
    ? [
        `The description of the field "${said(field.name)}" is nested more than ${MAX_NESTING} levels deep. A description may nest its quotes and lists, and the parts inside them, at most ${MAX_NESTING} levels deep.`,
      ]
    : []
}

/**
 * A form for `spec`, from its defaults, none of them reviewed, its fields
 * in the order the window draws them, or why it cannot be made: for each
 * field in `spec`'s order, a description nested too deep for the window to
 * draw (`markdownTree`), unless it is drawn as text; then each linked default that never renders as
 * written (a `{{` left open, control actions that don't pair, more parts
 * than a value may hold), or reads itself (`linkProblems`).
 */
export function makeForm(spec: FormSpec): Result.Result<Form, ReadonlyArray<string>> {
  const parsed = spec.fields.map((field) => ({
    field,
    description: drawsAsMarkdown(field.description)
      ? markdownTree(field.description)
      : textTree(field.description),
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
            entered: NONE_ENTERED,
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

/** Options a field lists, as its view shows them. */
const shownOf = (listed: ListedOptions): ShownOptions => ({
  options: listed.values,
  ...(listed.labels === undefined ? {} : { optionLabels: listed.labels }),
})

/** Whether a field's options come from another block's output. */
const optionsFromOutput = (field: Field): boolean => optionsOf(field)?._tag === "FromOutput"

/**
 * Why a value is not one the field's type holds, with `options` its
 * options, undefined while they are still to come.
 */
function typeError(
  field: Field,
  options: ShownOptions | undefined,
  value: FieldValue,
): string | undefined {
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
      const listed = options?.options ?? []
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
 * Why a value is not among options from an output: an enum's value, or
 * one of a list's items. Unlike options written in the runbook, they bound
 * a list's items, and an enum's value though there are none.
 */
function outsideOptions(
  field: Field,
  options: ShownOptions,
  value: FieldValue,
): string | undefined {
  if (field.type !== "enum" && field.type !== "list") return undefined
  const listed = options.options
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
  options: ShownOptions | undefined,
  value: FieldValue | undefined,
): string | undefined =>
  (value === undefined ? undefined : typeError(field, options, value)) ??
  (value === undefined || options === undefined || !optionsFromOutput(field)
    ? undefined
    : outsideOptions(field, options, value)) ??
  validateVariableValue(field, value, fieldLabel(field.name))

/** A validation rule as a client is shown it: a regex's pattern as its author wrote it, without its RegExp. */
const ruleView = (rule: Validation): ValidationView =>
  rule.kind === "regex"
    ? {
        kind: rule.kind,
        pattern: rule.pattern,
        ...(rule.message === undefined ? {} : { message: rule.message }),
      }
    : rule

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
  /**
   * The template it holds, which `gives` is what comes of: its linked
   * default as written, or a value typed with `{{ }}` in it; undefined
   * for one that holds none.
   */
  readonly template: Holds | undefined
  /** What its template, while it holds one, came to as `readTemplate` read it. */
  readonly read: TemplateRead | undefined
  /** Its options, as its view shows them: none while they wait, or when it has none. */
  readonly options: ShownOptions | undefined
  /** Why it is not read yet: each block its default or options wait for (`FieldView.unresolved`). */
  readonly waits: ReadonlyArray<string>
  /** Each block whose outputs its options or template read that is from an earlier run now (`FieldView.fromEarlierRun`). */
  readonly fromEarlierRun: ReadonlyArray<BlockId>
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

/** Which template a field holds: its linked default as written, or a value typed with `{{ }}` in it. */
type Holds = "default" | "typed"

/**
 * The template the entry holds while it is asked for: its linked default
 * as written (`followsLink`), or a value typed with `{{ }}` in it, as
 * today's app renders one (`resolveInputTemplates`). A sensitive field's
 * typed value is taken as typed: a secret is text, and nobody sees what
 * it would come to.
 */
function holdsOf(entry: Entry): Holds | undefined {
  if (followsLink(entry)) return "default"
  const { field, value } = entry
  return value !== undefined && !field.sensitive && isLinked(reveal(value)) ? "typed" : undefined
}

/**
 * The typed values that read themselves, each with the fields it reads on
 * the way back to itself, in order (`templatesOf`).
 */
type SelfReads = Map<string, ReadonlyArray<string>>

/**
 * What a field's template comes to in `form`, with `sources`
 * (`readTemplate`): its linked default, or the value typed in it. A field
 * it reads by name is the form's own, as `readOwn` reads it, else one of
 * the forms its block reads. `linkProblems` refused a default that reads
 * itself, so a field met again on the way closes a loop through a typed
 * value: each typed value on it is put in `found`, with the fields it
 * reads back to itself, and one in `selfReads` fails as reading itself
 * without reading a thing (`check`).
 */
function templatesOf(
  form: Form,
  sources: FormSources,
  readOwn: (entry: Entry) => Linked<Held<FieldValue>>,
  selfReads: SelfReads,
  found: SelfReads,
): (entry: Entry, holds: Holds, asked: boolean) => TemplateRead {
  const done = new Map<string, TemplateRead>()
  const linking: Array<{ readonly name: string; readonly holds: Holds }> = []
  const lookup: LinkLookup = {
    field: (name) => {
      const at = linking.findIndex((reading) => reading.name === name)
      if (at !== -1) {
        const loop = linking.slice(at)
        loop.forEach((reading, from) => {
          if (reading.holds !== "typed" || found.has(reading.name)) return
          found.set(
            reading.name,
            [...loop.slice(from + 1), ...loop.slice(0, from + 1)].map((next) => next.name),
          )
        })
        return { _tag: "Failed", error: "The value reads itself." }
      }
      const own = form.find((entry) => entry.field.name === name)
      if (own === undefined) return sources.field(name)
      return readOwn(own)
    },
    output: sources.output,
    render: sources.render,
    // The form's own field is the one a reference reads, as `field` has it.
    sensitive: (source) => {
      if (source._tag === "Field") {
        const own = form.find((entry) => entry.field.name === source.name)
        if (own !== undefined) return own.field.sensitive
      }
      return sources.sensitive?.(source) ?? false
    },
  }
  return (entry, holds, asked) => {
    const { field } = entry
    const key = `${holds}:${asked}:${field.name}`
    // A field its showWhen hides gives its default, not what was entered in it.
    const entered = asked ? entry.entered : NONE_ENTERED
    const known = done.get(key)
    if (known !== undefined) return known
    const loop = holds === "typed" ? selfReads.get(field.name) : undefined
    if (loop !== undefined) {
      const path = loop.map((name, at) => (at === 0 ? `"${name}"` : `which reads "${name}"`))
      return unread(reveal(entry.value!), {
        _tag: "Failed",
        error: `The value reads ${path.join(", ")}: a value can't read itself, or a field whose template reads it.`,
      })
    }
    linking.push({ name: field.name, holds })
    const read =
      holds === "default"
        ? readTemplate(field, field.default!, lookup, { entered })
        : readTemplate(field, reveal(entry.value!), lookup, { entered, typed: true })
    linking.pop()
    done.set(key, read)
    return read
  }
}

/**
 * Each field of `form`, checked: whether its `showWhen` asks for it, what
 * it gives, and its error. One function decides what a field gives
 * (`givenWhen`), for the `showWhen` of another field and for a linked
 * default that reads it (`readBy`) as for its readers. `linkProblems`
 * refused a loop through defaults and `showWhen`, so each field is
 * checked once, the first time it is read. A typed value can read a field
 * whose template reads it: each typed value on such a loop fails as
 * reading itself, and its readers as reading a field with an error,
 * whichever field is checked first, so the form is checked again with
 * each one found failing until none is (`templatesOf`).
 */
function check(form: Form, sources: FormSources): ReadonlyArray<Checked> {
  const selfReads: SelfReads = new Map()
  // Each pass but the last finds a typed value more: there are no more than the fields.
  for (let pass = 0; ; pass++) {
    const found: SelfReads = new Map()
    const checked = checkOnce(form, sources, selfReads, found)
    if (found.size === 0 || pass === form.length) return checked
    for (const [name, loop] of found) selfReads.set(name, loop)
  }
}

/**
 * The blocks, each once, whose outputs the field's options from an output
 * or the template it holds read, that are an earlier session's run's now.
 * A part with a value entered in its place reads nothing, so a block counts
 * while some part of the template that has none still reads it.
 */
function earlierRunBlocks(
  options: ReturnType<typeof optionsOf>,
  read: TemplateRead | undefined,
  sources: FormSources,
): ReadonlyArray<BlockId> {
  if (sources.fromEarlierRun === undefined) return []
  const blocks = [
    ...(options?._tag === "FromOutput" ? [toBlockId(options.block)] : []),
    ...(read?.parts ?? []).flatMap((part) =>
      part.entered === undefined ? [...outputsReadBy(part.written).keys()] : [],
    ),
  ]
  return [...new Set(blocks)].filter(sources.fromEarlierRun)
}

/** `check`, with the typed values known to read themselves failing (`selfReads`), and those it meets put in `found`. */
function checkOnce(
  form: Form,
  sources: FormSources,
  selfReads: SelfReads,
  found: SelfReads,
): ReadonlyArray<Checked> {
  const entries = new Map(form.map((entry) => [entry.field.name, entry]))
  const checked = new Map<string, Checked>()
  const templates = templatesOf(
    form,
    sources,
    (entry) => readBy(checkedOf(entry)),
    selfReads,
    found,
  )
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
   * What `entry` gives while it is asked for: what it holds, or what the
   * template it holds comes to (`holdsOf`); and while it is not: its
   * start, or what its linked default comes to. An inherited one gives what
   * the form it comes from gives, either way.
   */
  const givenWhen = (
    entry: Entry,
    asked: boolean,
  ): Pick<Checked, "gives" | "template" | "read"> => {
    const inherited = inheritedBy(entry)
    if (inherited !== undefined) return { gives: inherited, template: undefined, read: undefined }
    const template = asked
      ? holdsOf(entry)
      : isLinkedDefault(entry.field)
        ? ("default" as const)
        : undefined
    if (template === undefined)
      return {
        gives: { _tag: "Ready", value: asked ? entry.value : startHeld(entry.field) },
        template,
        read: undefined,
      }
    const read = templates(entry, template, asked)
    return { gives: read.value, template, read }
  }
  const shows = showsOf(
    form.map((entry) => entry.field),
    (field, shown) => {
      const { gives } = givenWhen(entries.get(field.name)!, shown)
      return gives._tag === "Ready" && gives.value !== undefined ? reveal(gives.value) : undefined
    },
  )
  const checkedOf = (entry: Entry): Checked => {
    const { field } = entry
    const known = checked.get(field.name)
    if (known !== undefined) return known
    const asked = shows(field)
    const inherited = inheritedBy(entry) !== undefined
    const given = givenWhen(entry, asked)
    const { gives } = given
    const source = optionsOf(field)
    // An inherited field's options, and what it waits for, are the form's it comes from.
    const options: Linked<ShownOptions> | undefined =
      source === undefined || (inherited && source._tag !== "Listed")
        ? undefined
        : source._tag === "Listed"
          ? { _tag: "Ready", value: shownOf(source) }
          : linkedOptions(source, sources.output)
    const optionsWaitFor = asked && options?._tag === "Waiting" ? [...options.outputs.keys()] : []
    const fromEarlierRun = asked ? earlierRunBlocks(source, given.read, sources) : []
    const waits = [
      ...(gives._tag === "Waiting" && !inherited
        ? waitMessages(gives.outputs, given.template === "typed" ? "value" : "default")
        : []),
      ...(asked && options?._tag === "Waiting" ? waitMessages(options.outputs, "options") : []),
    ]
    // Options still to come check nothing yet.
    const shown = options?._tag === "Ready" ? options.value : undefined
    const wrong =
      !asked || inherited
        ? undefined
        : gives._tag === "Failed"
          ? gives.error
          : options?._tag === "Failed"
            ? options.error
            : gives._tag === "Waiting" || gives._tag === "Rendering"
              ? undefined
              : fieldError(
                  field,
                  shown,
                  gives.value === undefined ? undefined : reveal(gives.value),
                )
    // It holds author text, a label, an option or an author's message: one line, each
    // invisible character, tab and line break marked, for the window and an agent alike.
    const error = wrong === undefined ? undefined : markedOneLine(wrong)
    const result = {
      ...entry,
      ...given,
      asked,
      inherited,
      options: shown,
      waits,
      fromEarlierRun,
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

/** Values entered in place of parts of fields' templates, by field name (`SetValues.parts`). */
export type PartValues = Readonly<
  Record<string, ReadonlyArray<{ readonly key: string; readonly value: string | null }>>
>

/**
 * Puts `values` in the fields they name. A value an agent enters is reviewed;
 * one a person changes is not, since the agent has not seen it. A field
 * nobody may change, an inherited one among them, one only the block's view
 * sets that an agent sends, or one the form lacks, keeps its value, and is
 * rejected with the reason.
 * A value that is a field's linked default as written puts the link back,
 * as a Reset does; any other is the value, `{{ }}` and all. Either takes
 * out each value entered in place of one of its parts. Then `parts` puts
 * each in place of its part (`enterParts`). What a person or agent
 * entered, values and parts, comes to at most `LIMITS.maxValuesChars`
 * characters as a saved session keeps it (`savedValuesOf`), so one always
 * fits there: an entry past it is refused whole, naming the limit.
 */
export function enter(
  form: Form,
  values: Readonly<Record<string, FieldValue>>,
  origin: Origin,
  sources: FormSources,
  parts: PartValues = {},
): { readonly form: Form; readonly rejected: Record<string, string> } {
  const sent = new Map(Object.entries(values))
  const checked = check(form, sources)
  const shown = new Set(checked.filter(isShown).map(({ field }) => field.name))
  const inherited = new Set(
    checked.filter((entry) => entry.inherited).map(({ field }) => field.name),
  )
  const refusalFor = (field: Field) => refusalOf(field, origin, inherited.has(field.name))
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
      const hint = near === undefined ? "" : ` Did you mean "${said(near)}"?`
      return [[name, `The form has no field "${said(name)}".${hint}`]]
    }
    const refusal = refusalFor(field) ?? tooManyFor(field, sent.get(name)!)
    return refusal === undefined ? [] : [[name, refusal]]
  })
  const valued = form.map((entry) => {
    const sentValue = sent.get(entry.field.name)
    if (
      sentValue === undefined ||
      (refusalFor(entry.field) ?? tooManyFor(entry.field, sentValue)) !== undefined
    )
      return entry
    const value = fill(entry.field, sentValue)
    const changed =
      !sameValue(revealed(entry), value === undefined ? undefined : reveal(value)) ||
      entry.entered.size > 0
    return {
      ...entry,
      value,
      entered: NONE_ENTERED,
      reviewed: reviewedAfter(entry, origin, changed),
    }
  })
  const withParts = enterParts(valued, parts, origin, settable, inherited)
  const refused = new Map(rejected)
  for (const [name, reason] of withParts.rejected)
    refused.set(name, refused.has(name) ? `${refused.get(name)} ${reason}` : reason)
  const chars = JSON.stringify(savedValuesOf(withParts.form)).length
  if (chars > LIMITS.maxValuesChars) {
    const tooMuch = `Not entered: the form's values would come to ${chars} characters as JSON, more than the ${LIMITS.maxValuesChars} a form's values may hold.`
    for (const name of [...sent.keys(), ...Object.keys(parts)])
      if (!refused.has(name)) refused.set(name, tooMuch)
    return { form, rejected: Object.fromEntries(refused) }
  }
  return { form: withParts.form, rejected: Object.fromEntries(refused) }
}

/** Why `field` may not hold `value`, a template with more parts than a value may hold (`tooManyParts`), if it is one. */
function tooManyFor(field: Field, value: FieldValue): string | undefined {
  if (field.sensitive || !isLinked(value)) return undefined
  const many = tooManyParts(value)
  return many === undefined ? undefined : `"${said(field.name)}" ${many}`
}

/**
 * Puts each of `parts` in place of its part of the template its field
 * holds (`holdsOf`), or takes the value entered there out (`null`), as a
 * value is entered: reviewed for an agent, not for a person who changes
 * it. A field `enter` would reject, a sensitive one, whose parts no view
 * shows, one that holds no template, and a part its template does not
 * have, are rejected with the reason, and nothing of the field's parts is
 * entered. A part's value is text, never rendered, and a secret wherever
 * the part may read one (`readTemplate`).
 */
function enterParts(
  form: Form,
  parts: PartValues,
  origin: Origin,
  settable: ReadonlyArray<Field>,
  inherited: ReadonlySet<string>,
): { readonly form: Form; readonly rejected: ReadonlyMap<string, string> } {
  const rejected = new Map<string, string>()
  const entries = new Map(form.map((entry) => [entry.field.name, entry]))
  for (const [name, sent] of Object.entries(parts)) {
    const entry = entries.get(name)
    const why = partRefusal(name, entry, sent, origin, settable, inherited)
    if (why !== undefined) {
      rejected.set(name, why)
      continue
    }
    const entered = new Map(entry!.entered)
    for (const { key, value } of sent)
      if (value === null) entered.delete(key)
      else entered.set(key, hold(false, value))
    const changed =
      entered.size !== entry!.entered.size ||
      Array.from(entered).some(([key, held]) => {
        const before = entry!.entered.get(key)
        return before === undefined || reveal(before) !== reveal(held)
      })
    entries.set(name, { ...entry!, entered, reviewed: reviewedAfter(entry!, origin, changed) })
  }
  return { form: form.map((entry) => entries.get(entry.field.name)!), rejected }
}

/** Why `sent`'s parts may not be entered in `entry`'s field (`enterParts`), or undefined when they may. */
function partRefusal(
  name: string,
  entry: Entry | undefined,
  sent: PartValues[string],
  origin: Origin,
  settable: ReadonlyArray<Field>,
  inherited: ReadonlySet<string>,
): string | undefined {
  if (entry === undefined || !settable.includes(entry.field)) {
    const near = nearest(
      name,
      settable.map((candidate) => candidate.name),
    )
    return `The form has no field "${said(name)}".${near === undefined ? "" : ` Did you mean "${said(near)}"?`}`
  }
  const { field } = entry
  const refusal = refusalOf(field, origin, inherited.has(field.name))
  if (refusal !== undefined) return refusal
  if (field.sensitive)
    return `"${said(field.name)}" is sensitive: its parts are not shown, nor entered.`
  const holds = holdsOf(entry)
  if (holds === undefined) return `"${said(field.name)}" holds no template to enter a part of.`
  const template = holds === "default" ? field.default! : reveal(entry.value!)
  const keys = new Set(partsIn(shapeOf(template)).map((part) => part.key))
  const missing = sent.find(({ key }) => !keys.has(key))
  return missing === undefined
    ? undefined
    : `The template "${said(field.name)}" holds has no part "${said(missing.key)}": it has ${keys.size === 0 ? "none" : Array.from(keys, (key) => `"${said(key)}"`).join(", ")}.`
}

/**
 * Whether nobody has edited the field: it holds the value it started with
 * (`startOf`), compared by content, and none of its template's parts has a
 * value entered. A person who sets a field back to its default has left it
 * unedited, as today's app counts it. A text box with no default emptied
 * holds `""`, which is an edit there too; a number box emptied holds
 * nothing, as it started.
 */
const isUnedited = (entry: Entry): boolean =>
  entry.entered.size === 0 && sameValue(revealed(entry), startOf(entry.field))

/**
 * The values a person or agent may change, by field name, as a saved
 * session keeps them: null for a field left empty; the values entered in
 * place of parts, by field and part; and the names of the fields no one has
 * edited (`isUnedited`). A locked or hidden field holds the runbook's own,
 * so it is not kept.
 */
export function savedValuesOf(form: Form): SavedValues {
  const kept = form.filter(({ field }) => !field.locked && !field.hidden)
  const unedited = kept.filter(isUnedited).map(({ field }) => field.name)
  const parts = kept.flatMap(({ field, entered }) =>
    entered.size === 0
      ? []
      : [
          [
            field.name,
            Object.fromEntries(Array.from(entered, ([key, held]) => [key, reveal(held)])),
          ] as const,
        ],
  )
  return {
    values: Object.fromEntries(kept.map((entry) => [entry.field.name, revealed(entry) ?? null])),
    ...(parts.length === 0 ? {} : { parts: Object.fromEntries(parts) }),
    ...(unedited.length === 0 ? {} : { unedited }),
  }
}

/**
 * The form with a resumed session's values put back in the fields a person
 * or agent may change, none of them reviewed: an agent of the session
 * before has not seen them in this one. A value for a field the form no
 * longer has is dropped; one the field no longer takes stays, with its
 * error, as one typed would. A value entered in place of a part comes back
 * while the field holds a template that has that part, and is dropped
 * otherwise.
 */
export const restoreValues = (form: Form, saved: SavedValues): Form =>
  form.map((entry) => {
    const { field } = entry
    const value = Object.hasOwn(saved.values, field.name) ? saved.values[field.name] : undefined
    if (value === undefined || field.locked || field.hidden) return entry
    const restored: Entry = {
      ...entry,
      value: value === null ? undefined : fill(field, value),
      entered: NONE_ENTERED,
      reviewed: false,
    }
    const parts = saved.parts?.[field.name]
    const holds = parts === undefined || field.sensitive ? undefined : holdsOf(restored)
    if (holds === undefined) return restored
    const template = holds === "default" ? field.default! : reveal(restored.value!)
    const keys = new Set(partsIn(shapeOf(template)).map((part) => part.key))
    const entered = new Map(
      Object.entries(parts!).flatMap(([key, text]): Array<[string, Held<string>]> =>
        keys.has(key) ? [[key, hold(false, text)]] : [],
      ),
    )
    return { ...restored, entered }
  })

/**
 * The form of a resumed session: `restoreValues`, except that a field no one
 * had edited when the values were saved (`SavedValues.unedited`) starts from
 * the runbook's default now, as the form was made, not the one it had then.
 * A reload keeps the values it holds as they are (`restoreValues`).
 */
export const resumeValues = (form: Form, saved: SavedValues): Form => {
  const unedited = new Set(saved.unedited)
  return restoreValues(form, {
    ...saved,
    values: Object.fromEntries(
      Object.entries(saved.values).filter(([name]) => !unedited.has(name)),
    ),
  })
}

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
    entered: checked.entered,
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
 * error, none waits for a block to run (`FieldView.unresolved`), and none
 * waits for the boilerplate renderer, so each gives what it will.
 */
export const isReadable = (form: Form, sources: FormSources): boolean =>
  check(form, sources).every(
    ({ error, waits, gives }) =>
      error === undefined && waits.length === 0 && gives._tag !== "Rendering",
  )

/** The fields that wait for the boilerplate renderer (`isReadable`), by name, in the form's order. */
export const renderingFieldsOf = (form: Form, sources: FormSources): ReadonlyArray<string> =>
  check(form, sources).flatMap(({ field, gives }) =>
    gives._tag === "Rendering" ? [field.name] : [],
  )

/**
 * The fields of `form` a change to `names` makes it read again: `names`,
 * and each field that reads one, directly or through another, by its
 * linked default, a value typed with `{{ }}` in it, or its `showWhen`
 * (`namesRead`), whichever it gives now.
 */
export function fieldsReading(form: Form, names: ReadonlySet<string>): ReadonlySet<string> {
  const reads = form.map(
    (entry) =>
      [
        entry.field.name,
        [
          ...(isLinkedDefault(entry.field) ? namesRead(entry.field.default!) : []),
          ...(holdsOf(entry) === "typed" ? namesRead(reveal(entry.value!)) : []),
          ...Object.keys(entry.field.showWhen ?? {}),
        ],
      ] as const,
  )
  const found = new Set(names)
  for (let grew = true; grew;) {
    grew = false
    for (const [name, read] of reads)
      if (!found.has(name) && read.some((to) => found.has(to))) {
        found.add(name)
        grew = true
      }
  }
  return found
}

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
    const source = optionsOf(field)
    if (source?._tag === "FromOutput") add(toBlockId(source.block), source.output)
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
 *
 * The form is checked once for every input asked of the function it
 * returns, as `inputReader` does: a check costs about what the form holds,
 * and a block may read as many inputs as the form has fields.
 */
export function inputsIn(
  form: Form,
  sources: FormSources,
): (input: string) => "absent" | "empty" | "ready" {
  const checked = checkedByName(form, sources)
  return (input) => {
    const [name, ...keys] = input.split(".")
    const found = checked.get(name ?? "")
    if (found === undefined) return "absent"
    const { asked, error, field, gives } = found
    if (!asked || error !== undefined || gives._tag !== "Ready") return "ready"
    const value = valueAt(gives.value === undefined ? emptyOf(field) : reveal(gives.value), keys)
    return isEmptyInput(field, keys, value) ? "empty" : "ready"
  }
}

/** Each field of `form`, checked, by its name. */
const checkedByName = (form: Form, sources: FormSources): ReadonlyMap<string, Checked> =>
  new Map(check(form, sources).map((entry) => [entry.field.name, entry]))

/**
 * Whether `value`, what a field asked for with no error gives at `keys`,
 * leaves a block that reads it waiting (`inputsIn`): nothing, or `""`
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
 *   nothing a block may read (`inputsIn`'s `empty`).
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
  const checked = checkedByName(form, sources)
  return ([name, ...keys]) => {
    const found = checked.get(name)
    if (found === undefined) return undefined
    const given = givenOf(found)
    const { sensitive } = given
    const { asked, error, field, gives } = found
    if (gives._tag === "Waiting" || gives._tag === "Rendering" || (asked && error !== undefined))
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
      const { field, description, reviewed, error, template, read, gives, waits, inherited } =
        checked
      const value = inherited ? (gives._tag === "Ready" ? gives.value : undefined) : checked.value
      const common = {
        name: field.name,
        description,
        ...(field.descriptionAsTip && { descriptionAsTip: field.descriptionAsTip }),
        required: field.required,
        sensitive: field.sensitive,
        ...(field.section === undefined ? {} : { section: field.section }),
        ...(value === undefined ? {} : { value: visible(value) }),
        ...(inherited || field.default === undefined || field.sensitive
          ? {}
          : { default: field.default }),
        linkedDefault: !inherited && !field.sensitive && isLinkedDefault(field),
        ...accessOf(field, inherited),
        ...(error === undefined ? {} : { error }),
        validations: field.validations.map(ruleView),
        reviewed: inherited || reviewed || needsNoReview(field),
        ...(template !== undefined &&
        read !== undefined &&
        read.rendered &&
        gives._tag === "Ready" &&
        gives.value !== undefined
          ? { resolvedValue: visible(gives.value) }
          : {}),
        unresolved: waits,
        ...(Arr.isReadonlyArrayNonEmpty(checked.fromEarlierRun)
          ? { fromEarlierRun: checked.fromEarlierRun }
          : {}),
        ...(Arr.isReadonlyArrayNonEmpty(checked.optionsWaitFor)
          ? { optionsWaitFor: checked.optionsWaitFor }
          : {}),
        ...(template !== undefined && read !== undefined && read.rendered && !field.sensitive
          ? { parts: linesOf(read) }
          : {}),
      }
      return typedView(field, checked.options, common)
    })

/** What a field's view has of its type: its options as shown (`options`), and what else the type uses. */
function typedView<Common extends Omit<FieldView, "type">>(
  field: Field,
  options: ShownOptions | undefined,
  common: Common,
): FieldView {
  switch (field.type) {
    case "string":
      return {
        ...common,
        type: field.type,
        ...(field.multiline && { multiline: field.multiline }),
        ...(field.markdown && { markdown: field.markdown }),
        ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
        ...(field.browse === undefined ? {} : { browse: field.browse }),
      }
    case "int":
    case "float":
    case "bool":
      return { ...common, type: field.type }
    case "enum":
      return {
        ...common,
        type: field.type,
        ...options,
        ...(field.tabs === undefined ? {} : { tabs: field.tabs }),
      }
    case "list":
      return {
        ...common,
        type: field.type,
        ...(field.items === undefined
          ? {}
          : {
              items: field.items._tag === "Choices" ? { _tag: "Choices", ...options } : field.items,
            }),
      }
    case "map":
      return {
        ...common,
        type: field.type,
        ...(field.schema === undefined ? {} : { schema: field.schema }),
        ...(field.schemaInstanceLabel === undefined
          ? {}
          : { schemaInstanceLabel: field.schemaInstanceLabel }),
      }
  }
}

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
 * Whether the form's fields read other blocks, or the boilerplate
 * renderer: a linked default, a template typed in a field, options from an
 * output, or a field it inherits from a form its block reads
 * (`FormSources.inherits`). Their views can then change with no change to
 * the form.
 */
export const readsOthers = (form: Form, sources: FormSources): boolean =>
  form.some(
    (entry) =>
      optionsFromOutput(entry.field) ||
      isLinkedDefault(entry.field) ||
      holdsOf(entry) === "typed" ||
      (sources.inherits && sources.field(entry.field.name) !== undefined),
  )
