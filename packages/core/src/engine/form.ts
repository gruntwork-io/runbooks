import { Array as Arr, Function, Predicate, Redacted, Result, Schema } from "effect"
import type { BlockId, FormOutputDecls } from "@runbooks/blocks-core/contract"
import {
  type ElementType,
  emptyValueOf,
  type Field,
  FieldValue,
  type FormSpec,
  type ListedOptions,
  mapElements,
  optionsOf,
  readElements,
  type Section,
  suggestOf,
  templateText,
  tooLargeToKeep,
  type Validation,
} from "@runbooks/blocks-core/form"
import type { TreeNode } from "../document/tree.ts"
import { filledRead, type FillSources, NOT_DONE } from "../document/fill.ts"
import { markedOneLine } from "../document/invisible.ts"
import { drawsAsMarkdown, markdownTree, textTree } from "../document/markdown.ts"
import { MAX_NESTING } from "../document/mdx.ts"
import { nearest } from "../document/nearest.ts"
import { namesRead, outputsReadBy } from "../document/valueReads.ts"
import { decidedRead, type Presence, valueAt } from "../document/valueTemplate.ts"
import type { ShownOptions } from "../domain/boilerplate/options.ts"
import { said } from "../domain/boilerplate/said.ts"
import { showsOf, UNDECIDED } from "../domain/boilerplate/showWhen.ts"
import { validateVariableValue } from "../domain/boilerplate/validators.ts"
import { type Held, hold, reveal, visible } from "./held.ts"
import { fieldLabel } from "./label.ts"
import {
  isLinked,
  type Linked,
  type LinkLookup,
  linkedOptions,
  linkProblems,
  toBlockId,
  linesOf,
  NONE_ENTERED,
  partsIn,
  readTemplate,
  shapeOf,
  type TemplateRead,
  tooManyParts,
  unread,
  type Waiting,
  waitingFor,
  waitMessages,
} from "./linked.ts"
import { type FieldView, LIMITS, type Origin, type ValidationView } from "./protocol.ts"
import type { SavedValues } from "./sessionStore.ts"

export interface FormSources {
  readonly field: LinkLookup["field"]
  readonly output: LinkLookup["output"]
  readonly render: LinkLookup["render"]
  readonly sensitive?: LinkLookup["sensitive"]
  readonly inherits: boolean
  readonly fromEarlierRun?: (block: BlockId) => boolean
  readonly suggestedBy?: (provider: string) => BlockId | undefined
}

interface Entry {
  readonly field: Field
  readonly description: TreeNode
  readonly section: Section | undefined
  readonly value: Held<FieldValue> | undefined
  readonly entered: ReadonlyMap<string, Held<string>>
  readonly reviewed: boolean
}

export type Form = ReadonlyArray<Entry>

const isLocked = (field: Field): boolean => field.locked || field.hidden

const needsNoReview = (field: Field): boolean => isLocked(field) || field.setBy !== undefined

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

const startOf = (field: Field): FieldValue | undefined =>
  field.default ??
  (field.type === "bool"
    ? false
    : field.type === "list" && field.items?._tag === "Tuple"
      ? Object.values(field.items.schema).map((type) => (type === "bool" ? false : ""))
      : undefined)

const startHeld = (field: Field): Held<FieldValue> | undefined => {
  const start = startOf(field)
  return start === undefined ? undefined : hold(field.sensitive, start)
}

const sameValue = Schema.toEquivalence(Schema.UndefinedOr(FieldValue))

function sectionsIn(spec: FormSpec): ReadonlyArray<Section> {
  const listed = new Map<string, Section>()
  for (const section of spec.sections)
    if (!listed.has(section.name)) listed.set(section.name, section)
  for (const { section: name } of spec.fields)
    if (name !== undefined && !listed.has(name)) listed.set(name, { name, collapsed: false })
  return [...listed.values()]
}

function problemsOf(field: Field, description: TreeNode | undefined): ReadonlyArray<string> {
  return description === undefined
    ? [
        `The description of the field "${said(field.name)}" is nested more than ${MAX_NESTING} levels deep. A description may nest its quotes and lists, and the parts inside them, at most ${MAX_NESTING} levels deep.`,
      ]
    : []
}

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
  const rank = ({ section }: Entry) => (section === undefined ? -1 : sections.indexOf(section))
  return Result.succeed([...entries].sort((a, b) => rank(a) - rank(b)))
}

export function sectionsOf(form: Form): ReadonlyArray<Section> {
  const found = new Map<string, Section>()
  for (const { section } of form)
    if (section !== undefined && !found.has(section.name)) found.set(section.name, section)
  return [...found.values()]
}

const shownOf = (listed: ListedOptions): ShownOptions => ({
  options: listed.values,
  ...(listed.labels === undefined ? {} : { optionLabels: listed.labels }),
})

const optionsFromOutput = (field: Field): boolean => optionsOf(field)?._tag === "FromOutput"

interface Misfit {
  readonly says: string
  /** What stands between that and the element it is about. */
  readonly about: " for " | ": "
}

const expected = (what: string): Misfit => ({ says: `Expected ${what}`, about: " for " })

const TOO_LARGE: Misfit = {
  says: "This number is too large for Runbooks to keep exactly",
  about: ": ",
}

function misfitOf(
  type: ElementType,
  value: FieldValue,
  listed: ReadonlyArray<string> = [],
): Misfit | undefined {
  switch (type) {
    case "string":
      return typeof value === "string" ? undefined : expected("text")
    case "int":
      if (Number.isInteger(value)) return undefined
      return typeof value === "string" && tooLargeToKeep(value)
        ? TOO_LARGE
        : expected("a whole number")
    case "float":
    case "number":
      return typeof value === "number" ? undefined : expected("a number")
    case "bool":
      return typeof value === "boolean" ? undefined : expected("true or false")
    case "enum":
      if (listed.length === 0) return misfitOf("string", value)
      return typeof value === "string" && listed.includes(value)
        ? undefined
        : expected(`one of: ${listed.join(", ")}`)
    case "list":
      return Array.isArray(value) ? undefined : expected("a list")
    case "map":
      return Predicate.isObject(value) ? undefined : expected("a map of names to values")
    case "unknown":
      return undefined
  }
}

function typeError(
  field: Field,
  options: ShownOptions | undefined,
  held: Held<FieldValue>,
): string | undefined {
  const misfit = misfitOf(field.type, reveal(held), options?.options)
  return misfit === undefined ? elementError(field, held) : `${misfit.says}.`
}

function elementError(field: Field, held: Held<FieldValue>): string | undefined {
  const value = reveal(held)
  const label = `"${fieldLabel(field.name)}"`
  const error = ({ says, about }: Misfit, element: string) =>
    `${says}${about}${element} of ${label}.`
  const entryNamed = (entry: string) =>
    held.sensitive ? `entry ${Object.keys(value).indexOf(entry) + 1}` : `"${said(entry)}"`

  if (field.type === "list" && field.items?._tag === "Tuple" && Array.isArray(value)) {
    const count = Object.keys(field.items.schema).length
    const leftUnset = value.length === 0 && sameValue(field.default, [])
    if (value.length !== count && !leftUnset)
      return `Expected ${count} ${count === 1 ? "element" : "elements"} for ${label}, not ${value.length}.`
  }
  if (field.type === "map" && field.schema !== undefined && Predicate.isObject(value))
    for (const [entry, inside] of Object.entries(value)) {
      const misfit = misfitOf("map", inside)
      if (misfit !== undefined) return error(misfit, entryNamed(entry))
    }

  const errors: Array<string> = []
  mapElements(field, value, (type, element, path) => {
    const notFilledIn = element === "" && type !== "bool"
    const misfit = errors.length > 0 || notFilledIn ? undefined : misfitOf(type, element)
    if (misfit !== undefined)
      errors.push(
        error(
          misfit,
          path.length === 1
            ? `element ${path[0] + 1}`
            : `"${said(path[1])}" in ${entryNamed(path[0])}`,
        ),
      )
    return element
  })
  return errors[0]
}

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

/** No message quotes the value, so a sensitive one stays out of every field error. */
const fieldError = (
  field: Field,
  options: ShownOptions | undefined,
  held: Held<FieldValue> | undefined,
): string | undefined =>
  (held === undefined ? undefined : typeError(field, options, held)) ??
  (held === undefined || options === undefined || !optionsFromOutput(field)
    ? undefined
    : outsideOptions(field, options, reveal(held))) ??
  validateVariableValue(
    field,
    held === undefined ? undefined : reveal(held),
    fieldLabel(field.name),
  )

const ruleView = (rule: Validation): ValidationView =>
  rule.kind === "regex"
    ? {
        kind: rule.kind,
        pattern: rule.pattern,
        ...(rule.message === undefined ? {} : { message: rule.message }),
      }
    : rule

interface Checked extends Entry {
  readonly asked: boolean
  readonly inherited: boolean
  /** What a field that reads this one gets. */
  readonly link: Linked<Held<FieldValue> | undefined>
  /** What everything else gets. */
  readonly gives: Linked<Held<FieldValue> | undefined>
  readonly template: Holds | undefined
  readonly read: TemplateRead | undefined
  readonly options: ShownOptions | undefined
  readonly waits: ReadonlyArray<string>
  readonly fromEarlierRun: ReadonlyArray<BlockId>
  readonly optionsWaitFor: ReadonlyArray<BlockId>
  readonly error: string | undefined
}

const revealed = (entry: Entry): FieldValue | undefined =>
  entry.value === undefined ? undefined : reveal(entry.value)

const followsLink = ({ field, value }: Entry): boolean =>
  field.default !== undefined &&
  isLinked(field.default) &&
  value !== undefined &&
  sameValue(reveal(value), field.default)

const isPrefilled = (field: Field): boolean => suggestOf(field)?.prefill !== undefined

export const hasPrefill = (form: Form): boolean => form.some(({ field }) => isPrefilled(field))

const forPrefill = (read: TemplateRead): TemplateRead =>
  read.value._tag === "Waiting" ? { ...read, value: { ...read.value, prefill: "only" } } : read

type Holds = "default" | "typed"

function holdsOf(entry: Entry): Holds | undefined {
  if (followsLink(entry)) return "default"
  const { field, value } = entry
  return value !== undefined && !field.sensitive && isLinked(reveal(value)) ? "typed" : undefined
}

type SelfReads = Map<string, ReadonlyArray<string>>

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
    sensitive: (source) => {
      if (source._tag === "Field") {
        const own = form.find((entry) => entry.field.name === source.name)
        if (own !== undefined) return own.field.sensitive
      }
      return sources.sensitive?.(source) ?? false
    },
  }
  /** A sign-in may have no current item, which leaves the field empty. */
  const currentLookup: LinkLookup = {
    ...lookup,
    output: (block, key) => sources.output(block, key) ?? hold(false, ""),
  }
  return (entry, holds, asked) => {
    const { field } = entry
    const key = `${holds}:${asked}:${field.name}`
    const entered = asked ? entry.entered : NONE_ENTERED
    const known = done.get(key)
    if (known !== undefined) return known
    const loop = holds === "typed" ? selfReads.get(field.name) : undefined
    if (loop !== undefined) {
      const path = loop.map((name, at) =>
        at === 0 ? `"${said(name)}"` : `which reads "${said(name)}"`,
      )
      return unread(reveal(entry.value!), {
        _tag: "Failed",
        error: `The value reads ${path.join(", ")}: a value can't read itself, or a field whose template reads it.`,
      })
    }
    linking.push({ name: field.name, holds })
    const read =
      holds === "typed"
        ? readTemplate(field, reveal(entry.value!), lookup, { entered, typed: true })
        : isPrefilled(field)
          ? forPrefill(readTemplate(field, field.default!, currentLookup, { entered }))
          : readTemplate(field, field.default!, lookup, { entered })
    linking.pop()
    done.set(key, read)
    return read
  }
}

function check(form: Form, sources: FormSources): ReadonlyArray<Checked> {
  const selfReads: SelfReads = new Map()
  for (let pass = 0; ; pass++) {
    const found: SelfReads = new Map()
    const checked = checkOnce(form, sources, selfReads, found)
    if (found.size === 0 || pass === form.length) return checked
    for (const [name, loop] of found) selfReads.set(name, loop)
  }
}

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
  const inheritedBy = (entry: Entry): Linked<Held<FieldValue>> | undefined =>
    sources.inherits ? sources.field(entry.field.name) : undefined
  const linkedChoices = new Map<string, Linked<ShownOptions>>()
  const optionsAt = (entry: Entry): Linked<ShownOptions> | undefined => {
    const { name } = entry.field
    const source = optionsOf(entry.field)
    if (source === undefined) return undefined
    if (source._tag === "Listed") return { _tag: "Ready", value: shownOf(source) }
    if (inheritedBy(entry) !== undefined) return undefined
    const linked = linkedChoices.get(name) ?? linkedOptions(source, sources.output)
    linkedChoices.set(name, linked)
    return linked
  }
  const readWhen = (entry: Entry, asked: boolean): Pick<Checked, "link" | "template" | "read"> => {
    const inherited = inheritedBy(entry)
    if (inherited !== undefined) return { link: inherited, template: undefined, read: undefined }
    const template = asked
      ? holdsOf(entry)
      : isLinkedDefault(entry.field)
        ? ("default" as const)
        : undefined
    if (template === undefined)
      return {
        link: { _tag: "Ready", value: asked ? entry.value : startHeld(entry.field) },
        template,
        read: undefined,
      }
    const read = templates(entry, template, asked)
    return { link: read.value, template, read }
  }
  const givenWhen = (entry: Entry, shown: boolean | undefined) => {
    const given = readWhen(entry, shown === true)
    if (inheritedBy(entry) !== undefined) return given
    if (shown === undefined) return { ...given, link: undecided(entry.field) }
    return shown && optionsAt(entry)?._tag === "Rendering"
      ? { ...given, link: { _tag: "Rendering" as const } }
      : given
  }
  const undecidedLinks = new Map<string, Linked<never>>()
  const undecided = (field: Field): Linked<never> => {
    const known = undecidedLinks.get(field.name)
    if (known !== undefined) return known
    // What a condition that leads back to this field finds, so that it ends.
    undecidedLinks.set(field.name, { _tag: "Rendering" })
    const links = Object.keys(field.showWhen ?? {}).flatMap((name) => {
      const other = entries.get(name)
      return other === undefined ? [] : [givenWhen(other, shows(other.field)).link]
    })
    const waits = links.filter((link) => link._tag === "Waiting")
    const why: Linked<never> =
      links.some((link) => link._tag === "Rendering") || waits.length === 0
        ? { _tag: "Rendering" }
        : waitingFor(waits)
    undecidedLinks.set(field.name, why)
    return why
  }
  const shows = showsOf(
    form.map((entry) => entry.field),
    (field, shown) => {
      const entry = entries.get(field.name)!
      const { link } = givenWhen(entry, shown)
      if (link._tag === "Rendering") return UNDECIDED
      const notHere = !shown || inheritedBy(entry) !== undefined
      if (
        link._tag === "Waiting" &&
        (link.prefill === "only" ? notHere : shown || inheritedBy(entry) !== undefined)
      )
        return UNDECIDED
      return link._tag === "Ready" && link.value !== undefined ? reveal(link.value) : undefined
    },
  )
  const checkedOf = (entry: Entry): Checked => {
    const { field } = entry
    const known = checked.get(field.name)
    if (known !== undefined) return known
    const show = shows(field)
    const asked = show === true
    const inherited = inheritedBy(entry) !== undefined
    const given = givenWhen(entry, show)
    const gives = show === false || inherited ? unasked(given.link) : given.link
    const source = optionsOf(field)
    const options = optionsAt(entry)
    const optionsWaitFor =
      asked &&
      source?._tag === "FromOutput" &&
      (options?._tag === "Waiting" || options?._tag === "Rendering")
        ? [toBlockId(source.block)]
        : []
    const fromEarlierRun = asked ? earlierRunBlocks(source, given.read, sources) : []
    const waits = [
      ...(gives._tag === "Waiting" && !inherited
        ? waitMessages(gives.outputs, given.template === "typed" ? "value" : "default")
        : []),
      ...(asked && options?._tag === "Waiting" ? waitMessages(options.outputs, "options") : []),
    ]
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
              : fieldError(field, shown, gives.value)
    const error = wrong === undefined ? undefined : markedOneLine(wrong)
    const result = {
      ...entry,
      ...given,
      gives,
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

const isLinkedDefault = (field: Field): boolean =>
  field.default !== undefined && isLinked(field.default)

const unasked = <A>(link: Linked<A | undefined>): Linked<A | undefined> => {
  if (link._tag !== "Waiting" || link.prefill === undefined) return link
  return link.prefill === "only"
    ? { _tag: "Ready", value: undefined }
    : { _tag: "Waiting", outputs: link.outputs }
}

/** A field that is asked holds by itself, so what reads it doesn't wait for its prefill too. */
function readBy(checked: Checked): Linked<Held<FieldValue>> {
  const { asked, inherited, link } = checked
  if (link._tag === "Ready") return { _tag: "Ready", value: givenOf(checked) }
  return link._tag === "Waiting" && asked && !inherited
    ? { _tag: "Waiting", outputs: link.outputs }
    : link
}

const isShown = ({ asked, error, field }: Checked): boolean =>
  asked && (!field.hidden || error !== undefined)

export type PartValues = Readonly<
  Record<string, ReadonlyArray<{ readonly key: string; readonly value: string | null }>>
>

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
    return {
      ...entry,
      value: fill(entry.field, sentValue),
      entered: NONE_ENTERED,
      reviewed: reviewedAfter(origin),
    }
  })
  const withParts = enterParts(valued, parts, origin, settable, inherited)
  const refused = new Map(rejected)
  for (const [name, reason] of withParts.rejected)
    refused.set(name, refused.has(name) ? `${refused.get(name)} ${reason}` : reason)
  const saved = savedValuesOf(withParts.form)
  const chars = JSON.stringify({ ...saved, unedited: Object.keys(saved.values) }).length
  if (chars > LIMITS.maxValuesChars) {
    const tooMuch = `Not entered: the form's values would come to ${chars} characters as JSON, more than the ${LIMITS.maxValuesChars} a form's values may hold.`
    for (const name of [...sent.keys(), ...Object.keys(parts)])
      if (!refused.has(name)) refused.set(name, tooMuch)
    return { form, rejected: Object.fromEntries(refused) }
  }
  return { form: withParts.form, rejected: Object.fromEntries(refused) }
}

function tooManyFor(field: Field, value: FieldValue): string | undefined {
  if (field.sensitive || !isLinked(value)) return undefined
  const many = tooManyParts(value)
  return many === undefined ? undefined : `"${said(field.name)}" ${many}`
}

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
    entries.set(name, { ...entry!, entered, reviewed: reviewedAfter(origin) })
  }
  return { form: form.map((entry) => entries.get(entry.field.name)!), rejected }
}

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

const isAtStart = (entry: Entry): boolean => sameValue(revealed(entry), startOf(entry.field))

const isUnedited = (entry: Entry): boolean => entry.entered.size === 0 && isAtStart(entry)

export const isUntouched = (form: Form): boolean => form.every(isUnedited)

const isEmptyAnswer = (field: Field, value: FieldValue | undefined): boolean =>
  value === undefined || sameValue(value, emptyValueOf(field.type))

const entriesAsShown = (value: FieldValue | undefined): FieldValue | undefined => {
  if (Array.isArray(value)) return value.map(templateText)
  if (!Predicate.isObject(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      Predicate.isObject(entry) ? entriesAsShown(entry)! : templateText(entry),
    ]),
  )
}

const showsAsAtStart = (entry: Entry): boolean =>
  sameValue(entriesAsShown(revealed(entry)), entriesAsShown(startOf(entry.field)))

export const isChanged = (form: Form, sources: FormSources): boolean => {
  const changed = form.filter(
    (entry) =>
      !(
        entry.entered.size === 0 &&
        (showsAsAtStart(entry) ||
          (isEmptyAnswer(entry.field, revealed(entry)) &&
            isEmptyAnswer(entry.field, startOf(entry.field))))
      ),
  )
  if (changed.length === 0) return false
  const asked = new Set(
    check(form, sources).flatMap((checked) => (checked.asked ? [checked.field.name] : [])),
  )
  return changed.some(({ field }) => asked.has(field.name))
}

export const namesReadElsewhere = (form: Form): ReadonlySet<string> => {
  const own = new Set(form.map(({ field }) => field.name))
  return new Set(
    form
      .flatMap((entry) => {
        switch (holdsOf(entry)) {
          case "default":
            return namesRead(entry.field.default!)
          case "typed":
            return namesRead(reveal(entry.value!))
          case undefined:
            return []
        }
      })
      .filter((name) => !own.has(name)),
  )
}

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
  const prefilled = kept
    .filter((entry) => isPrefilled(entry.field) && entry.entered.size > 0 && isAtStart(entry))
    .map(({ field }) => field.name)
  return {
    values: Object.fromEntries(kept.map((entry) => [entry.field.name, revealed(entry) ?? null])),
    ...(parts.length === 0 ? {} : { parts: Object.fromEntries(parts) }),
    ...(prefilled.length === 0 ? {} : { prefilled }),
    ...(unedited.length === 0 ? {} : { unedited }),
  }
}

/** A value with `{{ }}` in it is a template: each part of it holds its own text, so none is read. */
const holdingText = (entry: Entry, text: string): Entry => {
  const own = entry.field.sensitive ? [] : partsIn(shapeOf(text))
  return {
    ...entry,
    value: fill(entry.field, text),
    entered: new Map(own.map(({ key, written }) => [key, hold(false, written)])),
  }
}

/** A value the field starts with stays as it is, so that the field still holds its start. */
const restoredValue = (field: Field, saved: FieldValue): FieldValue =>
  sameValue(saved, startOf(field)) ? saved : readElements(field, saved)

export const restoreValues = (form: Form, saved: SavedValues): Form =>
  form.map((entry) => {
    const { field } = entry
    const value = Object.hasOwn(saved.values, field.name) ? saved.values[field.name] : undefined
    if (value === undefined || field.locked || field.hidden) return entry
    const restored: Entry = {
      ...entry,
      value: value === null ? undefined : fill(field, restoredValue(field, value)),
      entered: NONE_ENTERED,
      reviewed: false,
    }
    const parts = saved.parts?.[field.name]
    if (saved.prefilled?.includes(field.name) === true && !isAtStart(restored)) {
      const [text, ...more] = Object.values(parts ?? {})
      if (text !== undefined && more.length === 0) return holdingText(restored, text)
    }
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

export const resumeValues = (form: Form, saved: SavedValues): Form => {
  const unedited = new Set(saved.unedited)
  return restoreValues(form, {
    ...saved,
    values: Object.fromEntries(
      Object.entries(saved.values).filter(([name]) => !unedited.has(name)),
    ),
  })
}

export const resumeLast = (
  { start, now }: { readonly start: Form; readonly now: Form },
  saved: SavedValues | undefined,
): Form => (saved?.submitted === undefined ? now : resumeValues(start, saved.submitted))

const prefillDefaults = (
  form: Form,
  leftOut: ReadonlySet<string> = new Set(),
): ReadonlyArray<readonly [string, FieldValue | undefined]> =>
  form.flatMap(({ field }) =>
    isPrefilled(field) && !leftOut.has(field.name) ? [[field.name, field.default] as const] : [],
  )

const samePairs = Schema.toEquivalence(
  Schema.Array(Schema.Tuple([Schema.String, Schema.UndefinedOr(FieldValue)])),
)

export const samePrefills = (a: Form, b: Form): boolean =>
  samePairs(prefillDefaults(a), prefillDefaults(b))

/** Leaves out each field that holds what a person entered: it holds that whatever its start is. */
export const sameUneditedPrefills = (now: Form, fresh: Form): boolean => {
  const edited = new Set(now.flatMap((entry) => (isUnedited(entry) ? [] : [entry.field.name])))
  return samePairs(prefillDefaults(now, edited), prefillDefaults(fresh, edited))
}

export const reloadedValues = (fresh: Form, before: Form): Form => {
  const prefilled = new Set(
    [...fresh, ...before].flatMap(({ field }) => (isPrefilled(field) ? [field.name] : [])),
  )
  const saved = savedValuesOf(before)
  return resumeValues(fresh, {
    ...saved,
    unedited: (saved.unedited ?? []).filter((name) => prefilled.has(name)),
  })
}

/** For a form that a reload keeps while the start of a field in it changes. */
export const keptValues = (fresh: Form, before: Form): Form => {
  const reviewed = new Map(before.map((entry) => [entry.field.name, entry.reviewed]))
  return reloadedValues(fresh, before).map((entry) => ({
    ...entry,
    reviewed: reviewed.get(entry.field.name) ?? entry.reviewed,
  }))
}

function reviewedAfter(origin: Origin): boolean {
  switch (origin) {
    case "agent":
      return true
    case "person":
      return false
  }
}

export const confirm = (form: Form, sources: FormSources): Form =>
  check(form, sources).map((checked) => ({
    field: checked.field,
    description: checked.description,
    section: checked.section,
    value: checked.value,
    entered: checked.entered,
    reviewed: checked.reviewed || isShown(checked),
  }))

export const fieldErrors = (
  form: Form,
  sources: FormSources,
): ReadonlyArray<readonly [string, string]> =>
  check(form, sources).flatMap(({ field, error }) =>
    error === undefined ? [] : [[field.name, error]],
  )

export const namesSecret = (
  form: Form,
  sources: FormSources,
  names: ReadonlySet<string>,
): boolean =>
  check(form, sources).some(
    (checked) =>
      names.has(checked.field.name) && (checked.field.sensitive || givenOf(checked).sensitive),
  )

export const isReadable = (form: Form, sources: FormSources): boolean =>
  check(form, sources).every(
    ({ error, waits, gives }) =>
      error === undefined && waits.length === 0 && gives._tag !== "Rendering",
  )

export const renderingFieldsOf = (form: Form, sources: FormSources): ReadonlyArray<string> =>
  check(form, sources).flatMap(({ field, gives }) =>
    gives._tag === "Rendering" ? [field.name] : [],
  )

export function prefillWaits(
  form: Form,
  sources: FormSources,
): { readonly fields: ReadonlyArray<string>; readonly blocks: ReadonlyArray<BlockId> } {
  const fields: string[] = []
  const blocks = new Set<BlockId>()
  for (const { asked, field, gives } of check(form, sources)) {
    if (gives._tag !== "Waiting" || gives.prefill === undefined) continue
    if (asked && !isLocked(field)) fields.push(field.name)
    else for (const block of gives.outputs.keys()) blocks.add(block)
  }
  return { fields, blocks: [...blocks] }
}

export function typedWaits(form: Form, sources: FormSources): ReadonlyArray<BlockId> {
  if (!form.some((entry) => holdsOf(entry) === "typed")) return []
  const blocks = new Set<BlockId>()
  for (const { template, value, gives } of check(form, sources)) {
    if (template !== "typed" || gives._tag !== "Waiting") continue
    const namedBesidePrefill =
      gives.prefill === undefined ? undefined : outputsReadBy(reveal(value!))
    for (const block of gives.outputs.keys())
      if (namedBesidePrefill?.has(block) !== false) blocks.add(block)
  }
  return [...blocks]
}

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

export const optionsWaitFor = (form: Form, sources: FormSources): ReadonlySet<BlockId> =>
  new Set(check(form, sources).flatMap((checked) => checked.optionsWaitFor))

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

export const isTypedOver = (form: Form, block: BlockId): boolean =>
  form.every(
    (entry) =>
      entry.field.default === undefined ||
      !outputsReadBy(entry.field.default).has(block) ||
      !followsLink(entry),
  )

export function readByForm(form: Form): ReadonlyMap<BlockId, ReadonlySet<string>> {
  const read = new Map(fieldOutputsOf(form))
  for (const entry of form)
    if (holdsOf(entry) === "typed")
      for (const [block, keys] of outputsReadBy(reveal(entry.value!)))
        read.set(block, new Set([...(read.get(block) ?? []), ...keys]))
  return read
}

export const sameEntered = (a: Form, b: Form): boolean =>
  a.length === b.length &&
  a.every((entry, i) => {
    const other = b[i]!
    return (
      entry.field.name === other.field.name &&
      sameValue(revealed(entry) ?? entry.field.default, revealed(other) ?? other.field.default) &&
      entry.entered.size === other.entered.size &&
      Array.from(entry.entered).every(([key, held]) => {
        const part = other.entered.get(key)
        return part !== undefined && reveal(part) === reveal(held)
      })
    )
  })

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
    const value = valueAt(
      gives.value === undefined ? emptyValueOf(field.type) : reveal(gives.value),
      keys,
    )
    return isEmptyInput(field, keys, value) ? "empty" : "ready"
  }
}

const checkedByName = (form: Form, sources: FormSources): ReadonlyMap<string, Checked> =>
  new Map(check(form, sources).map((entry) => [entry.field.name, entry]))

const isEmptyInput = (
  field: Field,
  keys: ReadonlyArray<string>,
  value: FieldValue | undefined,
): boolean =>
  value === undefined || (value === "" && !(keys.length === 0 && field.default !== undefined))

export type InputRead =
  | { readonly _tag: "Value"; readonly value: FieldValue; readonly sensitive: boolean }
  | { readonly _tag: "Waiting" | "Missing"; readonly sensitive: boolean }

const notDone = ({ asked, error, gives }: Checked): boolean =>
  gives._tag === "Waiting" || gives._tag === "Rendering" || (asked && error !== undefined)

export function inputReader(
  form: Form,
  sources: FormSources,
): (path: readonly [string, ...Array<string>], decides?: boolean) => InputRead | undefined {
  const checked = checkedByName(form, sources)
  return ([name, ...keys], decides = false) => {
    const found = checked.get(name)
    if (found === undefined) return undefined
    const given = givenOf(found)
    const { sensitive } = given
    const { asked, field } = found
    if (notDone(found)) return { _tag: "Waiting", sensitive }
    const value = valueAt(reveal(given), keys)
    const empty = asked && isEmptyInput(field, keys, value)
    const read = decidedRead(empty ? undefined : value, "done", decides)
    switch (read._tag) {
      case "Value":
        return { _tag: "Value", value: read.value, sensitive }
      case "Empty":
        return { _tag: "Value", value: "", sensitive }
      case "Waiting":
        return { _tag: "Waiting", sensitive }
      case "Missing":
        return { _tag: empty ? "Waiting" : "Missing", sensitive }
    }
  }
}

export const outputReadOf = (
  held: Held<string> | undefined,
  sensitive: boolean,
  decides: boolean,
): InputRead => {
  const read = decidedRead(held === undefined ? undefined : reveal(held), "done", decides)
  switch (read._tag) {
    case "Value":
      return { _tag: "Value", value: read.value, sensitive }
    case "Empty":
      return { _tag: "Value", value: "", sensitive }
    case "Waiting":
      return { _tag: "Waiting", sensitive }
    case "Missing":
      return { _tag: "Missing", sensitive }
  }
}

export const enteredRead = (entered: Held<string>, sensitive: boolean) =>
  ({
    _tag: "Entered",
    value: reveal(entered),
    sensitive: entered.sensitive || sensitive,
  }) as const

export const heldFill = (
  held: Held<FieldValue>,
  keys: ReadonlyArray<string>,
  at: Presence,
  decides: boolean,
): ReturnType<FillSources["input"]> => {
  const value = filledRead(decidedRead(valueAt(reveal(held), keys), at, decides), "")
  if (value === undefined || value === NOT_DONE) return value
  return held.sensitive ? Redacted.make(value) : value
}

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
      return typedView(field, checked.options, common, suggestViewOf(field, sources))
    })

export const isReadOnly = (form: Form, sources: FormSources, name: string): boolean =>
  check(form, sources).some(
    ({ field, inherited }) =>
      field.name === name && accessOf(field, inherited).readOnly !== undefined,
  )

type SuggestView = NonNullable<Extract<FieldView, { readonly type: "string" }>["suggest"]>

function suggestViewOf(field: Field, sources: FormSources): SuggestView | undefined {
  const suggest = suggestOf(field)
  const block = suggest === undefined ? undefined : sources.suggestedBy?.(suggest.provider)
  return suggest === undefined || block === undefined
    ? undefined
    : {
        block,
        list: suggest.list,
        value: suggest.value,
        ...(suggest.prefill === undefined ? {} : { prefill: suggest.prefill }),
      }
}

function typedView<Common extends Omit<FieldView, "type">>(
  field: Field,
  options: ShownOptions | undefined,
  common: Common,
  suggest: SuggestView | undefined,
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
        ...(suggest === undefined ? {} : { suggest }),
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
        ...(suggest === undefined ? {} : { suggest }),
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

const givenOf = (checked: Checked): Held<FieldValue> =>
  heldBy(checked) ?? hold(checked.field.sensitive, emptyValueOf(checked.field.type))

const heldBy = ({ asked, error, gives }: Checked): Held<FieldValue> | undefined =>
  gives._tag !== "Ready" || (asked && error !== undefined) ? undefined : gives.value

export const linkedFieldsOf = (
  form: Form,
  sources: FormSources,
): ReadonlyMap<string, Linked<Held<FieldValue>>> =>
  new Map(check(form, sources).map((checked) => [checked.field.name, readAcross(checked)]))

const readAcross = (checked: Checked): Linked<Held<FieldValue>> =>
  checked.error === undefined ? readBy(checked) : { _tag: "Failed", error: checked.error }

export function readValuesOf(
  form: Form,
  sources: FormSources,
): {
  readonly held: ReadonlyMap<string, Held<FieldValue>>
  readonly pending: ReadonlySet<string>
} {
  const checked = check(form, sources)
  return {
    held: new Map(checked.map((entry) => [entry.field.name, givenOf(entry)])),
    pending: new Set(checked.filter(notDone).map(({ field }) => field.name)),
  }
}

export const heldValuesOf = (
  form: Form,
  sources: FormSources,
): ReadonlyMap<string, Held<FieldValue>> => readValuesOf(form, sources).held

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

type FormOutput = Held<string> | Waiting | "rendering"

export type FormOutputs = ReadonlyMap<string, FormOutput>

export function outputsOf(
  form: Form,
  declared: FormOutputDecls,
  sources: FormSources,
): FormOutputs {
  const checked = checkedByName(form, sources)
  return new Map(
    Object.entries(declared).flatMap(([output, { field: name }]): Array<[string, FormOutput]> => {
      const found = checked.get(name)
      if (found === undefined) return []
      if (found.gives._tag === "Rendering") return [[output, "rendering"]]
      if (found.gives._tag === "Waiting")
        return [[output, { _tag: "Waiting", outputs: found.gives.outputs }]]
      const value = givenOf(found)
      return [[output, hold(value.sensitive, templateText(reveal(value)))]]
    }),
  )
}

export const readsOthers = (form: Form, sources: FormSources): boolean =>
  form.some(
    (entry) =>
      optionsFromOutput(entry.field) ||
      isLinkedDefault(entry.field) ||
      holdsOf(entry) === "typed" ||
      (sources.inherits && sources.field(entry.field.name) !== undefined),
  )
