/**
 * The form a boilerplate config gives: the variables of a `boilerplate.yml`
 * as a `FormSpec`, read from the data its YAML holds. A form block reads its
 * fields through it, from a file its `path` names or from the YAML inside
 * it, and a Template's variables will be read through it too.
 *
 * Each setting is read here, once. Each way a setting can be malformed is a
 * problem at the path of what is wrong in the data, so that whoever holds
 * the YAML can give the line, and each problem names the field it is on. A
 * problem is a configuration error, and the form is not made: today's app
 * warned about some of these and ignored the setting, and passed others
 * through.
 *
 * What the docs say the form takes leniently, it still takes: a missing or
 * unknown type, in any case, is `string`, and an unknown validation is
 * `custom`, never checked. A config with no `variables` is a form with no
 * fields, as a template's may be.
 */
import { Array as Arr, Option, Result, Schema } from "effect"
import type { IgnoredSetting, RunbookTexts } from "@runbooks/blocks-core/contract"
import {
  ElementType,
  type ElementTypes,
  type Field,
  FieldType,
  FieldValue,
  type FormSpec,
  LengthRule,
  MAX_VALUE_DEPTH,
  type Options,
  type Validation,
  ValidationKind,
} from "@runbooks/blocks-core/form"
import { nearest } from "../../document/nearest.ts"
import { nodeAt, parseYaml, yamlData } from "../../document/yamlData.ts"
import { goRegexRule } from "./goRegex.ts"
import { listedOptions, optionItemsOf, parseOptionsReference } from "./options.ts"
import { parseRuleText } from "./ruleText.ts"
import { said, saidInCode } from "./said.ts"
import { parseShowWhen, showWhenProblems } from "./showWhen.ts"

/** What is wrong in a boilerplate config, and where in its data. */
export interface ConfigProblem {
  /** The path in the config's data of what is wrong: `["variables", 2, "order"]`. */
  readonly path: ReadonlyArray<PropertyKey>
  /** A clause, lowercase, with no closing period. */
  readonly message: string
}

/**
 * A config's form, each problem in it, and each setting it ignores. With a
 * problem, the form is not one to make.
 */
export interface ConfigRead {
  readonly spec: FormSpec
  readonly problems: ReadonlyArray<ConfigProblem>
  /** A setting that does nothing where it is written (`IGNORED_SETTING`), which the form is read without. */
  readonly warnings: ReadonlyArray<ConfigProblem>
}

/**
 * What a setting that does nothing where it is written is, such as an
 * `x-schema` on a string: a warning, and the form is read without it, as
 * earlier versions ignored it; or, as "problems", a configuration error.
 * This is the one place that says which.
 */
const IGNORED_SETTING: IgnoredAs = "warnings"

/** Which of a read's lists a setting that does nothing goes to (`IGNORED_SETTING`). */
type IgnoredAs = keyof Pick<ConfigRead, "problems" | "warnings">

type Path = ReadonlyArray<PropertyKey>
type Raw = { readonly [key: string]: unknown }

const isMap = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isAbsent = (value: unknown): value is null | undefined =>
  value === undefined || value === null

const FIELD_TYPES: ReadonlySet<string> = new Set(FieldType.literals)
const ELEMENT_TYPES: ReadonlySet<string> = new Set(ElementType.literals)
const VALIDATION_KINDS: ReadonlySet<string> = new Set(ValidationKind.literals)
const decodeValue = Schema.decodeUnknownResult(FieldValue)

/** Notes a problem at a path. */
type Report = (path: Path, message: string) => void

/** A type as boilerplate spells it, in any case. Missing or unknown, it is text, as the docs say. */
function typeOf(raw: unknown): FieldType {
  const lower = typeof raw === "string" ? raw.toLowerCase() : ""
  return FIELD_TYPES.has(lower) ? (lower as FieldType) : "string"
}

/** A field's type as its config writes it, for a message (`said`): its `type`'s text, or "string" with none. */
function typeAsWritten(raw: unknown): string {
  return typeof raw === "string" && raw !== "" ? said(raw) : "string"
}

/** A setting that is text: a number or true/false is taken as its text; a list or map is a problem. */
function textOf(raw: unknown, at: Path, what: string, report: Report): string | undefined {
  if (isAbsent(raw)) return undefined
  if (typeof raw === "string") return raw
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw)
  report(at, `${what} must be text`)
  return undefined
}

/** A yes/no setting: absent is no; anything but true or false is a problem. */
function flagOf(raw: unknown, at: Path, what: string, report: Report): boolean {
  if (isAbsent(raw) || raw === false) return false
  if (raw === true) return true
  report(at, `${what} must be true or false`)
  return false
}

/** A field's name: text, a number or true/false taken as its text. None for an empty one, or a list or map. */
function nameOf(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw === "" ? undefined : raw
  return typeof raw === "number" || typeof raw === "boolean" ? String(raw) : undefined
}

/**
 * The form a boilerplate config's data gives, and each problem in it. The
 * fields are in the form's order: by `order`, lowest first, the fields of
 * one order in the config's order. The sections are in the order of their
 * first field, each folded as `x-sections` says. A setting that does
 * nothing goes where `ignoredAs` says, which only a test sets.
 */
export function readBoilerplateForm(
  data: unknown,
  ignoredAs: IgnoredAs = IGNORED_SETTING,
): ConfigRead {
  const found: Record<IgnoredAs, ConfigProblem[]> = {
    problems: [],
    warnings: [],
  }
  const reportTo =
    (list: ConfigProblem[]): Report =>
    (at, message) =>
      list.push({ path: at, message })
  const report = reportTo(found.problems)
  const ignored = reportTo(found[ignoredAs])
  if (!isAbsent(data) && !isMap(data))
    report([], "a boilerplate config must be a map of its settings, such as `variables`")
  const listed = isMap(data) ? data["variables"] : undefined
  if (!isAbsent(listed) && !Array.isArray(listed))
    report(["variables"], "`variables` must be a list of variables, each with a `name`")
  const variables: ReadonlyArray<unknown> = Array.isArray(listed) ? listed : []
  const read: Array<{ readonly field: Field; readonly order: number }> = []
  const indexOf = new Map<string, number>()
  variables.forEach((raw, index) => {
    const name = isMap(raw) ? nameOf(raw["name"]) : undefined
    if (!isMap(raw) || name === undefined) {
      report(["variables", index], "each variable in `variables` needs a `name`, its text")
      return
    }
    if (indexOf.has(name))
      report(
        ["variables", index, "name"],
        `two fields are named "${said(name)}": each field needs a name of its own`,
      )
    else indexOf.set(name, index)
    read.push(fieldOf(raw, name, ["variables", index], report, ignored))
  })
  // A stable sort: the fields of one order keep the config's order.
  const fields = [...read].sort((a, b) => a.order - b.order).map(({ field }) => field)
  for (const { variable, condition, message } of showWhenProblems(fields))
    report(
      [
        "variables",
        indexOf.get(variable) ?? 0,
        "x-show-when",
        ...(condition === undefined ? [] : [condition]),
      ],
      message,
    )
  const folded = foldedOf(isMap(data) ? data["x-sections"] : undefined, fields, report)
  const sections = [...new Set(fields.flatMap((field) => field.section ?? []))].map((name) => ({
    name,
    collapsed: folded.get(name) ?? false,
  }))
  return { spec: { fields, sections }, ...found }
}

/**
 * One variable's field, and its `order`. Its settings are read in the order
 * below, so its problems are in that order too. A setting that does nothing
 * where it is written goes to `ignored`.
 */
function fieldOf(
  raw: Raw,
  name: string,
  at: Path,
  report: Report,
  ignored: Report,
): { readonly field: Field; readonly order: number } {
  const of = (key: string) => [...at, key]
  // Each message, and each helper below, which uses it only in messages, quotes the name.
  const shown = said(name)
  const text = (key: string) =>
    textOf(raw[key], of(key), `the \`${key}\` of the field "${shown}"`, report)
  const flag = (key: string) =>
    flagOf(raw[key], of(key), `\`${key}\` on the field "${shown}"`, report)
  const type = typeOf(raw["type"])
  const order = orderOf(raw["order"], of("order"), shown, report)
  const description = text("description")
  const value = defaultOf(raw["default"], of("default"), shown, report)
  // An enum's `options`; a list's `x-options`, which makes it a multi-select.
  const options =
    type === "enum"
      ? optionsOf(raw["options"], of("options"), shown, true, report)
      : type === "list"
        ? optionsOf(raw["x-options"], of("x-options"), shown, false, report)
        : undefined
  optionsPlaced(raw, type, shown, of, report)
  const { validations, required } = validationsOf(
    raw["validations"],
    of("validations"),
    shown,
    report,
  )
  const sensitive = flag("sensitive")
  const schema =
    type === "list" || type === "map"
      ? schemaOf(raw["x-schema"], of("x-schema"), shown, report)
      : undefined
  const label = type === "map" ? text("x-schema-instance-label") : undefined
  schemaPlaced(raw, type, shown, options !== undefined, of, ignored)
  const section = text("x-section")
  const locked = flag("x-locked")
  const hidden = flag("x-hidden")
  const showWhen = parseShowWhen(raw["x-show-when"])
  if (showWhen.problem !== undefined)
    report(of("x-show-when"), `on the field "${shown}", ${showWhen.problem}`)
  const common = {
    name,
    description: description ?? "",
    ...value,
    required,
    validations,
    sensitive,
    ...(section === undefined || section === "" ? {} : { section }),
    locked,
    hidden,
    ...(showWhen.showWhen === undefined ? {} : { showWhen: showWhen.showWhen }),
  }
  const field = ((): Field => {
    switch (type) {
      case "string":
        return { ...common, type }
      case "int":
      case "float":
      case "bool":
        return { ...common, type }
      case "enum":
        // With no options, a problem is reported and the form is not made:
        // the field stands in as text.
        return options === undefined ? { ...common, type: "string" } : { ...common, type, options }
      case "list":
        return {
          ...common,
          type,
          ...(options !== undefined
            ? { items: { _tag: "Choices", options } }
            : schema !== undefined
              ? { items: { _tag: "Tuple", schema } }
              : {}),
        }
      case "map":
        return {
          ...common,
          type,
          ...(schema === undefined ? {} : { schema }),
          ...(label === undefined || label === "" ? {} : { schemaInstanceLabel: label }),
        }
    }
  })()
  return { field, order }
}

/**
 * Options only where the type takes them, as Boilerplate has it: `options`
 * on an enum, which needs some, and `x-options` on a list. Elsewhere they
 * would do nothing.
 */
function optionsPlaced(
  raw: Raw,
  type: FieldType,
  shown: string,
  of: (key: string) => Path,
  report: Report,
): void {
  if (type === "enum") {
    const written = raw["options"]
    if (isAbsent(written) || (Array.isArray(written) && written.length === 0))
      report(
        of("options"),
        `the enum field "${shown}" needs \`options\`: a list of at least one, or a block's output that holds one`,
      )
  } else if (!isAbsent(raw["options"]))
    report(
      of("options"),
      `\`options\` is only for an enum field, and "${shown}" has the type ${type}${type === "list" ? ": a list's choices are its `x-options`" : ""}`,
    )
  if (type !== "list" && !isAbsent(raw["x-options"]))
    report(
      of("x-options"),
      `\`x-options\` is only for a list field, and "${shown}" has the type ${type}`,
    )
}

/**
 * Each `x-schema` and label that does nothing where it is written, which
 * the field is read without: the schema does something on a map, or on a
 * list with no choices, when it names an element, which makes the list a
 * tuple; the label on a map, naming its entries. Each says which key to
 * remove, and names the type as the config writes it.
 */
function schemaPlaced(
  raw: Raw,
  type: FieldType,
  shown: string,
  choices: boolean,
  of: (key: string) => Path,
  ignored: Report,
): void {
  const written = typeAsWritten(raw["type"])
  const schema = raw["x-schema"]
  if (!isAbsent(schema)) {
    if (type === "list" && choices)
      ignored(
        of("x-schema"),
        `\`x-schema\` does nothing on the list "${shown}", which chooses its items from its \`x-options\`: remove \`x-schema\`, or remove \`x-options\` to make the list a tuple`,
      )
    else if (type === "list" && isMap(schema) && Object.keys(schema).length === 0)
      ignored(
        of("x-schema"),
        `\`x-schema\` on the list "${shown}" names no element, so the list takes any items: remove it, or give each element's type, such as { '0': string, '1': int }`,
      )
    else if (type !== "list" && type !== "map")
      ignored(
        of("x-schema"),
        `\`x-schema\` is only for a list or map field, and "${shown}" has the type ${written}: remove it`,
      )
  }
  if (type !== "map" && !isAbsent(raw["x-schema-instance-label"]))
    ignored(
      of("x-schema-instance-label"),
      `\`x-schema-instance-label\` is only for a map field, and "${shown}" has the type ${written}: remove it`,
    )
}

/** Boilerplate's key for the order it asks for variables in. Without one, a field's order is 0. */
function orderOf(raw: unknown, at: Path, shown: string, report: Report): number {
  if (isAbsent(raw)) return 0
  if (typeof raw === "number" && Number.isInteger(raw)) return raw
  report(at, `the \`order\` of the field "${shown}" must be a whole number, such as 2`)
  return 0
}

function defaultOf(
  raw: unknown,
  at: Path,
  shown: string,
  report: Report,
): { readonly default?: FieldValue } {
  if (isAbsent(raw)) return {}
  const value = decodeValue(raw)
  if (Result.isSuccess(value)) return { default: value.success }
  report(
    at,
    `the default of the field "${shown}" must be text, a number, true or false, or a list or map of them, nested at most ${MAX_VALUE_DEPTH} levels deep`,
  )
  return {}
}

/**
 * The options of an enum (`scalars`: a number or true/false is taken as its
 * text) or a list: written in the YAML, or a block's output that holds them.
 * A list of none is no options: an enum's is a problem (`optionsPlaced`),
 * and a list stays a list, not a multi-select.
 */
function optionsOf(
  raw: unknown,
  at: Path,
  shown: string,
  scalars: boolean,
  report: Report,
): Options | undefined {
  if (isAbsent(raw)) return undefined
  const key = String(at.at(-1))
  if (Array.isArray(raw)) {
    const { items, invalid } = optionItemsOf(raw, scalars)
    for (const index of invalid)
      report(
        [...at, index],
        `each of the \`${key}\` of the field "${shown}" must be text, or a map with a \`value\` and a \`label\``,
      )
    return Arr.isReadonlyArrayNonEmpty(items) ? listedOptions(items) : undefined
  }
  const reference = typeof raw === "string" ? parseOptionsReference(raw) : undefined
  if (reference !== undefined)
    return { _tag: "FromOutput", block: reference.blockId, output: reference.outputName }
  report(
    at,
    `the \`${key}\` of the field "${shown}" must be a list, or a block's output that holds one, such as "{{ fromJson .outputs.<block_id>.<output_name> }}"`,
  )
  return undefined
}

/**
 * Each validation: a name (`- required`) or a map with a `type`, in any
 * case, its message its `description` or `message`, its arguments its
 * `args`, or else its `regex`, `min` and `max`. A rule Boilerplate writes
 * with arguments, `length(1, 64)` or `regex("^[a-z]+$")`, is read as it
 * reads it, as a string or as the `type` (`parseRuleText`), its name in
 * lowercase. Any other name it doesn't know is `custom`: never checked.
 * A length takes two finite numbers, its least and greatest, each a number
 * or the text of one; a regex takes the text of a pattern, in Go's syntax
 * (`goRegexRule`). Arguments a rule can't be made from are a problem.
 */
function validationsOf(
  raw: unknown,
  at: Path,
  shown: string,
  report: Report,
): { readonly validations: ReadonlyArray<Validation>; readonly required: boolean } {
  if (isAbsent(raw)) return { validations: [], required: false }
  if (!Array.isArray(raw)) {
    report(at, `the \`validations\` of the field "${shown}" must be a list`)
    return { validations: [], required: false }
  }
  const validations = raw.flatMap((entry: unknown, index): Validation[] => {
    const written = typeof entry === "string" ? { type: entry } : isMap(entry) ? entry : undefined
    const typeText =
      written !== undefined && typeof written["type"] === "string" ? written["type"] : ""
    const type = typeText.toLowerCase()
    if (written === undefined || type === "") {
      report(
        [...at, index],
        `each validation of the field "${shown}" must be a name, such as required, or a map with a \`type\``,
      )
      return []
    }
    const called = parseRuleText(typeText)
    const kind: ValidationKind =
      called === undefined
        ? VALIDATION_KINDS.has(type)
          ? (type as ValidationKind)
          : "custom"
        : Result.isSuccess(called)
          ? called.success.kind
          : called.failure.kind
    const message = [written["description"], written["message"]].find(
      (text): text is string => typeof text === "string" && text !== "",
    )
    const withMessage = message === undefined ? {} : { message }
    const args: ReadonlyArray<unknown> =
      called !== undefined && Result.isSuccess(called)
        ? called.success.kind === "length"
          ? [called.success.min, called.success.max]
          : [called.success.pattern]
        : Array.isArray(written["args"])
          ? written["args"]
          : [written["regex"], written["min"], written["max"]].filter((arg) => arg !== undefined)
    const refuse = (fix: string): Validation[] => {
      report([...at, index], `the ${kind} validation of the field "${shown}" ${fix}`)
      return []
    }
    if (called !== undefined && Result.isFailure(called))
      return refuse(
        `has the rule \`${saidInCode(typeText.trim())}\`, which can't be read: ${called.failure.problem}`,
      )
    switch (kind) {
      case "length": {
        const [min, max] = args.slice(0, 2).map(Number)
        if (
          min === undefined ||
          max === undefined ||
          !Number.isFinite(min) ||
          !Number.isFinite(max)
        )
          return refuse(
            "needs two finite numbers, its least and greatest length, such as { type: length, min: 1, max: 20 }",
          )
        return Option.match(LengthRule.makeOption({ kind, min, max, ...withMessage }), {
          onNone: () =>
            refuse(`puts its least length, ${min}, above its greatest, ${max}, so no value fits`),
          onSome: (rule) => [rule],
        })
      }
      case "regex": {
        if (args.length === 0)
          return refuse("needs a pattern, such as { type: regex, regex: ^[a-z]+$ }")
        const pattern = String(args[0])
        const rule = goRegexRule(pattern, message)
        return Result.isFailure(rule)
          ? refuse(
              `has the pattern \`${saidInCode(pattern)}\`, which can't be checked: ${rule.failure}`,
            )
          : [rule.success]
      }
      case "required":
      case "url":
      case "email":
      case "alpha":
      case "digit":
      case "alphanumeric":
      case "countrycode2":
      case "semver":
      case "custom":
        return [{ kind, ...withMessage }]
    }
  })
  return { validations, required: validations.some(({ kind }) => kind === "required") }
}

/** A map's or a tuple's entry schema: each key's type, a type it doesn't know being text. */
function schemaOf(raw: unknown, at: Path, shown: string, report: Report): ElementTypes | undefined {
  if (isAbsent(raw)) return undefined
  if (!isMap(raw)) {
    report(
      at,
      `the \`x-schema\` of the field "${shown}" must map each key to its type, such as { email: string }`,
    )
    return undefined
  }
  const entries = Object.entries(raw)
  return entries.length === 0
    ? undefined
    : Object.fromEntries(entries.map(([key, type]) => [key, elementTypeOf(type)]))
}

/** An element's type as an `x-schema` spells it, in any case: a field's type or `number`, else text. */
function elementTypeOf(raw: unknown): ElementType {
  const lower = typeof raw === "string" ? raw.toLowerCase() : ""
  return ELEMENT_TYPES.has(lower) ? (lower as ElementType) : "string"
}

/**
 * Whether each section `x-sections` names starts folded. Naming a section
 * no field is in is a problem; a section named twice takes its last
 * settings, as today.
 */
function foldedOf(
  raw: unknown,
  fields: ReadonlyArray<Field>,
  report: Report,
): ReadonlyMap<string, boolean> {
  const folded = new Map<string, boolean>()
  if (isAbsent(raw)) return folded
  if (!Array.isArray(raw)) {
    report(["x-sections"], "`x-sections` must be a list of sections, each with a `name`")
    return folded
  }
  const named = new Set(fields.flatMap((field) => field.section ?? []))
  raw.forEach((entry: unknown, index) => {
    const name = isMap(entry) ? entry["name"] : undefined
    if (!isMap(entry) || typeof name !== "string" || name === "") {
      report(["x-sections", index], "each section in `x-sections` needs a `name`, its text")
      return
    }
    if (!named.has(name))
      report(
        ["x-sections", index, "name"],
        `\`x-sections\` names the section "${said(name)}", which no field is in`,
      )
    folded.set(
      name,
      flagOf(
        entry["collapsed"],
        ["x-sections", index, "collapsed"],
        `\`collapsed\` on the section "${said(name)}"`,
        report,
      ),
    )
  })
  return folded
}

/**
 * `spec` with each prefilled value as its field's default: what the field
 * starts with, what its Reset puts back, and the value of a locked or hidden
 * field.
 */
export function withPrefilled(
  spec: FormSpec,
  prefilled: Readonly<Record<string, FieldValue>> | undefined,
): FormSpec {
  if (prefilled === undefined) return spec
  return {
    ...spec,
    fields: spec.fields.map((field) =>
      Object.hasOwn(prefilled, field.name) ? { ...field, default: prefilled[field.name]! } : field,
    ),
  }
}

/** Each prefilled value for a field `spec` lacks, with the name it is nearest, if one is near. */
export function prefilledProblems(
  spec: FormSpec,
  prefilled: Readonly<Record<string, FieldValue>> | undefined,
): ReadonlyArray<ConfigProblem> {
  const names = spec.fields.map((field) => field.name)
  return Object.keys(prefilled ?? {}).flatMap((key) => {
    if (names.includes(key)) return []
    const near = nearest(key, names)
    return [
      {
        path: ["prefilledVariables", key],
        message: `"${said(key)}" is no field of the form${near === undefined ? "" : ` (did you mean "${said(near)}"?)`}`,
      },
    ]
  })
}

/**
 * `name` in the folder `folder`, as `path.posix.join` gives it, which keys
 * each file of a folder a block names (`RunbookTexts`). Written out, as
 * every client loads a block, and no client but the main process has
 * `node:path`.
 */
export function joinedPath(folder: string, name: string): string {
  const absolute = folder.startsWith("/")
  const parts: string[] = []
  for (const part of `${folder}/${name}`.split("/")) {
    if (part === "" || part === ".") continue
    if (part !== "..") parts.push(part)
    else if (parts.length > 0 && parts.at(-1) !== "..") parts.pop()
    // Above the root of an absolute path is the root.
    else if (!absolute) parts.push(part)
  }
  const joined = parts.join("/")
  return absolute ? `/${joined}` : joined === "" ? "." : joined
}

/** The names a folder's boilerplate config may have, in the order they are looked for. */
export const BOILERPLATE_FILES = ["boilerplate.yml", "boilerplate.yaml"] as const

/**
 * The boilerplate config a block's `path` names, among the files the block
 * read when the runbook opened: the file itself, or else the folder's
 * `boilerplate.yml`, then its `boilerplate.yaml`. None when it has neither.
 */
export function boilerplateFileIn(
  files: RunbookTexts,
  named: string,
): { readonly file: string; readonly text: string } | undefined {
  const own = files.get(named)
  if (own !== undefined) return { file: named, text: own }
  for (const name of BOILERPLATE_FILES) {
    const file = joinedPath(named, name)
    const text = files.get(file)
    if (text !== undefined) return { file, text }
  }
  return undefined
}

/** A problem in a boilerplate file, at its 1-based line and column there. */
export interface FileProblem {
  readonly line: number
  readonly column: number
  readonly message: string
}

/** The form a boilerplate file gives, and each setting in it the form is read without. */
export interface FileRead {
  readonly spec: FormSpec
  readonly warnings: ReadonlyArray<FileProblem>
}

/**
 * The form a boilerplate file gives and each setting it ignores, or every
 * problem in it, each at its place in the file and saying which file,
 * quoting no value or default: a sensitive field's default may be beside
 * the mistake. A setting that does nothing goes where `ignoredAs` says,
 * as in `readBoilerplateForm`.
 */
export function readBoilerplateFile(
  file: string,
  text: string,
  ignoredAs: IgnoredAs = IGNORED_SETTING,
): Result.Result<FileRead, Arr.NonEmptyReadonlyArray<FileProblem>> {
  const invalid = (why: string) => `The YAML in ${file} isn't valid: ${why}`
  const ignored = (setting: string) =>
    `The YAML in ${file} has a setting that does nothing: ${setting}`
  const { doc, lines, problems } = parseYaml(text)
  const at = (offset: number, message: string): FileProblem => {
    const { line, col } = lines.linePos(offset)
    return { line, column: col, message }
  }
  const unparsed = problems.map(({ line, column, reason }) => ({
    line,
    column,
    message: invalid(`${reason}.`),
  }))
  if (Arr.isReadonlyArrayNonEmpty(unparsed)) return Result.fail(unparsed)
  const data = yamlData(doc)
  if (Result.isFailure(data))
    return Result.fail([at(data.failure.offset, invalid(data.failure.message))])
  const read = readBoilerplateForm(data.success, ignoredAs)
  const placed = (found: ReadonlyArray<ConfigProblem>, worded: (why: string) => string) =>
    found.map(({ path, message }) =>
      at(nodeAt(doc.contents, path)?.range?.[0] ?? 0, worded(`${message}.`)),
    )
  const unread = placed(read.problems, invalid)
  return Arr.isReadonlyArrayNonEmpty(unread)
    ? Result.fail(unread)
    : Result.succeed({ spec: read.spec, warnings: placed(read.warnings, ignored) })
}

/**
 * Each setting the boilerplate config of `named`, in `files`, ignores, at
 * its place there (`readBoilerplateFile`), as a block whose `prop` names it
 * gives them (`ignoredSettings`). None when there is no config, or it has
 * a problem: its block then has an error, at session open.
 */
export function ignoredInFile(
  files: RunbookTexts,
  named: string,
  prop: string,
): ReadonlyArray<IgnoredSetting> {
  const found = boilerplateFileIn(files, named)
  if (found === undefined) return []
  const read = readBoilerplateFile(found.file, found.text)
  return Result.isFailure(read)
    ? []
    : read.success.warnings.map(({ line, column, message }) => ({
        _tag: "InFile",
        prop,
        at: { file: found.file, line, column },
        message,
      }))
}
