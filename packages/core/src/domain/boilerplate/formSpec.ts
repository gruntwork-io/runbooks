import { Array as Arr, Function, Option, Predicate, Result, Schema } from "effect"
import type {
  IgnoredSetting,
  IgnoredSettingCode,
  RunbookTexts,
  WrittenAt,
} from "@runbooks/blocks-core/contract"
import {
  AuthorElementType,
  type ElementType,
  type ElementTypes,
  type Field,
  type FieldType,
  FieldValue,
  type FormSpec,
  LengthRule,
  mapElements,
  MAX_VALUE_DEPTH,
  numberAsText,
  type Options,
  readElements,
  SUGGEST_PRINCIPAL,
  type Suggest,
  suggestOf,
  type Validation,
  ValidationKind,
} from "@runbooks/blocks-core/form"
import { ignoredSettingMessage } from "../../document/configError.ts"
import { nameTooLong } from "../../document/nameLimit.ts"
import { nearest } from "../../document/nearest.ts"
import { writtenIn } from "../../document/yamlData.ts"
import {
  ONE_BOILERPLATE_VALUE_POLICY,
  parseTemplate,
  type Reference,
} from "../../document/valueTemplate.ts"
import {
  type ConfigOf,
  type ConfigProblem,
  type FileProblem,
  nameOf,
  nameProblem,
  needsOptions,
  notAListOrOutput,
  parseConfigText,
  readConfigFile,
  readShape,
  readVariable,
  typeOf,
  VARIABLE_NEEDS_A_NAME,
} from "./config.ts"
import { goRegexRule } from "./goRegex.ts"
import { listedOptions, optionItemsOf, parseOptionsReference } from "./options.ts"
import { parseRuleText } from "./ruleText.ts"
import { said, saidInCode } from "./said.ts"
import { parseShowWhen, showWhenProblems } from "./showWhen.ts"

export interface ConfigRead {
  readonly spec: FormSpec
  readonly problems: ReadonlyArray<ConfigProblem>
  readonly warnings: ReadonlyArray<ConfigProblem & { readonly code?: IgnoredSettingCode }>
}

const IGNORED_SETTING: IgnoredAs = "warnings"

type IgnoredAs = keyof Pick<ConfigRead, "problems" | "warnings">

type Path = ReadonlyArray<PropertyKey>
type Raw = { readonly [key: string]: unknown }

const isAbsent = (value: unknown): value is null | undefined =>
  value === undefined || value === null

const ELEMENT_TYPES: ReadonlySet<string> = new Set(AuthorElementType.literals)
const LIKELY_ELEMENT_TYPES = new Map<string, typeof AuthorElementType.Type>([
  ["boolean", "bool"],
  ["integer", "int"],
  ["double", "float"],
  ["text", "string"],
  ["array", "list"],
  ["object", "map"],
])
const VALIDATION_KINDS: ReadonlySet<string> = new Set(ValidationKind.literals)
const decodeValue = Schema.decodeUnknownResult(FieldValue)

type Report = (path: Path, message: string) => void

const SUGGEST_KEYS = ["from", "parent", "value", "prefill"] as const

function textOf(raw: unknown, at: Path, what: string, report: Report): string | undefined {
  if (isAbsent(raw)) return undefined
  if (typeof raw === "string") return raw
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw)
  report(at, `${what} must be text`)
  return undefined
}

function flagOf(raw: unknown, at: Path, what: string, report: Report): boolean {
  if (isAbsent(raw) || raw === false) return false
  if (raw === true) return true
  report(at, `${what} must be true or false`)
  return false
}

const variablesOf = (data: unknown): ReadonlyArray<unknown> => {
  const listed = Predicate.isReadonlyObject(data) ? data["variables"] : undefined
  return Array.isArray(listed) ? listed : []
}

export function longFieldNames(data: unknown): ReadonlyArray<ConfigProblem> {
  return variablesOf(data).flatMap((raw, index) => {
    const name = Predicate.isReadonlyObject(raw) ? nameOf(raw["name"]) : undefined
    const tooLong = name === undefined ? undefined : nameTooLong(name)
    return name === undefined || tooLong === undefined
      ? []
      : [
          {
            path: ["variables", index, "name"],
            message: `the name of the field "${said(name)}" ${tooLong}`,
          },
        ]
  })
}

export function readBoilerplateForm(
  data: unknown,
  ignoredAs: IgnoredAs = IGNORED_SETTING,
  written: WrittenAt = () => undefined,
): ConfigRead {
  const found: { [K in IgnoredAs]: Array<ConfigRead[K][number]> } = {
    problems: [],
    warnings: [],
  }
  const reportTo =
    (list: ConfigProblem[]): Report =>
    (at, message) =>
      list.push({ path: at, message })
  const report = reportTo(found.problems)
  const ignored = reportTo(found[ignoredAs])
  const shape = readShape(data)
  if (Result.isFailure(shape)) for (const { path, message } of shape.failure) report(path, message)
  const variables = variablesOf(data)
  const read: Array<{ readonly field: Field; readonly order: number }> = []
  const indexOf = new Map<string, number>()
  variables.forEach((raw, index) => {
    const name = Predicate.isReadonlyObject(raw) ? nameOf(raw["name"]) : undefined
    if (!Predicate.isReadonlyObject(raw) || name === undefined) {
      const problem = Predicate.isReadonlyObject(raw) ? nameProblem(raw["name"]) : undefined
      report(
        ["variables", index, ...(problem?.path ?? [])],
        problem?.message ?? VARIABLE_NEEDS_A_NAME,
      )
      return
    }
    if (indexOf.has(name))
      report(
        ["variables", index, "name"],
        `two fields are named "${said(name)}": each field needs a name of its own`,
      )
    else indexOf.set(name, index)
    const one = fieldOf(raw, name, ["variables", index], report, ignored)
    read.push(one)
    found.warnings.push(
      ...numberNotes(raw, one.field, ["variables", index], written),
      ...elementTypeNotes(raw["x-schema"], one.field, ["variables", index, "x-schema"]),
    )
  })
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
  for (const { name, message } of parentProblems(fields))
    report(["variables", indexOf.get(name) ?? 0, "x-suggest", "parent"], message)
  const folded = foldedOf(
    Predicate.isReadonlyObject(data) ? data["x-sections"] : undefined,
    fields,
    report,
  )
  const sections = [...new Set(fields.flatMap((field) => field.section ?? []))].map((name) => ({
    name,
    collapsed: folded.get(name) ?? false,
  }))
  return { spec: { fields, sections }, ...found }
}

const variableHoldsText = (raw: Raw): boolean => {
  const type = typeOf(raw)
  return type === "string" || type === "enum" || (type === "list" && !isAbsent(raw["x-options"]))
}

function numberNotes(raw: Raw, field: Field, at: Path, written: WrittenAt): ConfigRead["warnings"] {
  if (!isAbsent(raw["sensitive"]) && raw["sensitive"] !== false) return []
  const held = elementTypesOf(field) === undefined ? ownTexts(raw, field) : elementTexts(field)
  return held.flatMap(({ text, within, element }) => {
    const path = [...at, "default", ...within]
    const source = written(path)
    if (typeof text !== "string") return []
    if (source === undefined || source === text) return []
    const shown = saidInCode(source)
    const quoted = shown === source ? `"${source}"` : "it in quotes"
    const message = `the default of ${element}the field "${said(field.name)}" is written \`${shown}\`, which YAML reads as the number ${text}. Write ${quoted} to keep it as written`
    return [{ path, message, code: "numberDefault" as const }]
  })
}

interface HeldText {
  readonly text: FieldValue | undefined
  readonly within: Path
  readonly element: string
}

function ownTexts(raw: Raw, field: Field): ReadonlyArray<HeldText> {
  if (!variableHoldsText(raw)) return []
  const texts = [field.default].flat()
  return [raw["default"]].flat().map((_, index) => ({
    text: texts[index],
    within: Array.isArray(raw["default"]) ? [index] : [],
    element: "",
  }))
}

function elementTexts(field: Field): ReadonlyArray<HeldText> {
  const texts: HeldText[] = []
  if (field.default !== undefined)
    mapElements(field, field.default, (type, text, path) => {
      const element =
        path.length === 1
          ? `element ${path[0] + 1} of `
          : `"${said(path[1])}" in "${said(path[0])}" of `
      if (type === "string" || type === "enum") texts.push({ text, within: path, element })
      return text
    })
  return texts
}

function elementTypesOf(field: Field): ElementTypes | undefined {
  if (field.type === "map") return field.schema
  return field.type === "list" && field.items?._tag === "Tuple" ? field.items.schema : undefined
}

function elementTypeNotes(raw: unknown, field: Field, at: Path): ConfigRead["warnings"] {
  const schema = elementTypesOf(field)
  if (schema === undefined || !Predicate.isReadonlyObject(raw)) return []
  return Object.entries(raw).flatMap(([key, type]) => {
    if (schema[key] !== "unknown") return []
    const likely = typeof type === "string" ? likelyElementType(type) : undefined
    const instead = likely === undefined ? "" : `: write \`${likely}\``
    const types = [...ELEMENT_TYPES].map((known) => `\`${known}\``).join(", ")
    const message = `the element "${said(key)}" in the \`x-schema\` of the field "${said(field.name)}" has ${elementTypeWritten(type)}, which Runbooks doesn't know, so its values aren't checked${instead}. The types are ${types}`
    return [{ path: [...at, key], message, code: "unknownElementType" as const }]
  })
}

const likelyElementType = (written: string): string | undefined =>
  LIKELY_ELEMENT_TYPES.get(written.toLowerCase()) ?? nearest(written, ELEMENT_TYPES)

function elementTypeWritten(type: unknown): string {
  if (Array.isArray(type)) return "a list for its type"
  if (Predicate.isObject(type)) return "a map for its type"
  return `the type \`${saidInCode(String(type)) || '""'}\``
}

function fieldOf(
  raw: Raw,
  name: string,
  at: Path,
  report: Report,
  ignored: Report,
): { readonly field: Field; readonly order: number } {
  const of = (key: string) => [...at, key]
  const shown = said(name)
  const text = (key: string) =>
    textOf(raw[key], of(key), `the \`${key}\` of the field "${shown}"`, report)
  const flag = (key: string) =>
    flagOf(raw[key], of(key), `\`${key}\` on the field "${shown}"`, report)
  const typed = readVariable(raw)
  if (Result.isFailure(typed))
    for (const { path, message } of typed.failure) report([...at, ...path], message)
  const type = typeOf(raw)
  const order = Result.isSuccess(typed) ? (typed.success.order ?? 0) : 0
  const description = Result.isSuccess(typed) ? typed.success.description : undefined
  const value = defaultOf(raw["default"], of("default"), shown, variableHoldsText(raw), report)
  const options =
    type === "enum"
      ? optionsOf(raw["options"], of("options"), shown, true, report)
      : type === "list"
        ? optionsOf(raw["x-options"], of("x-options"), shown, false, report)
        : undefined
  if (type !== undefined) optionsPlaced(raw, type, shown, of, report)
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
  if (type !== undefined) schemaPlaced(raw, type, shown, options !== undefined, of, ignored)
  const section = text("x-section")
  const locked = flag("x-locked")
  const hidden = flag("x-hidden")
  const showWhen = parseShowWhen(raw["x-show-when"])
  if (showWhen.problem !== undefined)
    report(of("x-show-when"), `on the field "${shown}", ${showWhen.problem}`)
  const suggest = readSuggest(
    raw,
    of("x-suggest"),
    {
      shown,
      type,
      sensitive: !isAbsent(raw["sensitive"]) && raw["sensitive"] !== false,
      defaulted: value.default !== undefined,
      fixes: [
        ...(options === undefined ? [] : ["x-options"]),
        ...(schema === undefined ? [] : ["x-schema"]),
      ],
    },
    report,
  )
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
  const suggested = suggest === undefined ? {} : { suggest }
  const field = ((): Field => {
    switch (type) {
      case undefined:
      case "string":
        return { ...common, type: "string", ...suggested }
      case "int":
      case "float":
      case "bool":
        return { ...common, type }
      case "enum":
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
          ...suggested,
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
  if (field.default === undefined) return { field, order }
  return { field: { ...field, default: readElements(field, field.default) }, order }
}

interface SuggestSite {
  readonly shown: string
  readonly type: FieldType | undefined
  readonly sensitive: boolean
  readonly defaulted: boolean
  readonly fixes: ReadonlyArray<string>
}

function readSuggest(raw: Raw, at: Path, site: SuggestSite, report: Report): Suggest | undefined {
  const written = raw["x-suggest"]
  if (isAbsent(written)) return undefined
  const { shown, type } = site
  if (site.sensitive) {
    report(
      at,
      `\`x-suggest\` can't go on the sensitive field "${shown}", whose value is never offered back: remove \`x-suggest\`, or \`sensitive\``,
    )
    return undefined
  }
  const of = `\`x-suggest\` of the field "${shown}"`
  if (!Predicate.isReadonlyObject(written)) {
    report(at, `the ${of} must be a map with a \`from\`, such as { from: aws/region }`)
    return undefined
  }
  for (const key of Object.keys(written)) {
    if (SUGGEST_KEYS.some((known) => known === key)) continue
    const near = nearest(key, SUGGEST_KEYS)
    report(
      [...at, key],
      `the ${of} has no \`${saidInCode(key)}\` setting${near === undefined ? "" : ` (did you mean "${near}"?)`}: it takes ${SUGGEST_KEYS.join(", ")}`,
    )
  }
  const named = fromOf(written["from"], at, of, report)
  const allowed = type === undefined || type === "string" || type === "list"
  if (!allowed)
    report(
      at,
      `\`x-suggest\` is only for a string or list field, and "${shown}" has the type ${type}`,
    )
  if (type === "list" && site.fixes.length > 0)
    report(
      at,
      `\`x-suggest\` can't go on the list "${shown}", which fixes its items with its \`${site.fixes.join("` and `")}\`: remove \`x-suggest\`, or the \`${site.fixes.join("` and `")}\``,
    )
  const value = settingOf(
    written["value"],
    [...at, "value"],
    `the \`value\` of the ${of} must be`,
    ["id", "name"],
    report,
  )
  const prefill = settingOf(
    written["prefill"],
    [...at, "prefill"],
    `the \`prefill\` of the ${of} must be`,
    ["current"],
    report,
  )
  const parent = written["parent"]
  if (!isAbsent(parent) && typeof parent !== "string")
    report(
      [...at, "parent"],
      `the \`parent\` of the ${of} must be text, one value alone, such as "{{ .Region }}"`,
    )
  if (prefill !== undefined && site.defaulted)
    report(
      [...at, "prefill"],
      `the field "${shown}" has a \`default\` and a \`prefill\`: \`prefill\` is the field's default, so write one of them`,
    )
  if (prefill !== undefined && type === "list")
    report(
      [...at, "prefill"],
      `\`prefill\` is only for a string field, and "${shown}" is a list, which starts empty`,
    )
  if (named?.list === SUGGEST_PRINCIPAL)
    for (const key of ["value", "parent"])
      if (!isAbsent(written[key]))
        report(
          [...at, key],
          `\`${key}\` does nothing on "${said(`${named.provider}/${named.list}`)}": it names who signed in, one value`,
        )
  if (named === undefined || !allowed) return undefined
  return {
    ...named,
    ...(typeof parent === "string" ? { parent } : {}),
    value: value ?? "id",
    ...(prefill === undefined ? {} : { prefill }),
  }
}

function fromOf(
  raw: unknown,
  at: Path,
  of: string,
  report: Report,
): { readonly provider: string; readonly list: string } | undefined {
  const hint = "written <provider>/<list>, such as aws/region"
  if (isAbsent(raw)) {
    report(at, `the ${of} needs a \`from\`, ${hint}`)
    return undefined
  }
  const [provider, list, ...more] = typeof raw === "string" ? raw.split("/") : []
  if (
    provider !== undefined &&
    provider !== "" &&
    list !== undefined &&
    list !== "" &&
    more.length === 0
  )
    return { provider, list }
  report(
    [...at, "from"],
    `the \`from\` of the ${of} must be ${hint}${typeof raw === "string" ? `, not "${said(raw)}"` : ""}`,
  )
  return undefined
}

function settingOf<T extends string>(
  raw: unknown,
  at: Path,
  what: string,
  allowed: ReadonlyArray<T>,
  report: Report,
): T | undefined {
  if (isAbsent(raw)) return undefined
  const found = allowed.find((name) => name === raw)
  if (found !== undefined) return found
  report(
    at,
    `${what} ${allowed.map((name) => `\`${name}\``).join(" or ")}${typeof raw === "string" ? `, not \`${saidInCode(raw)}\`` : ""}`,
  )
  return undefined
}

export function oneValueOf(text: string): Reference | undefined {
  const parsed = parseTemplate(text, ONE_BOILERPLATE_VALUE_POLICY)
  if (Result.isFailure(parsed)) return undefined
  const nodes = parsed.success.nodes.filter((node) => node._tag !== "Text" || node.text !== "")
  const [only] = nodes
  return nodes.length === 1 && only?._tag === "Ref" ? only.source : undefined
}

function parentProblems(
  fields: ReadonlyArray<Field>,
): ReadonlyArray<{ readonly name: string; readonly message: string }> {
  return fields.flatMap((field) => {
    const parent = suggestOf(field)?.parent
    if (parent === undefined) return []
    const of = `the \`parent\` of the \`x-suggest\` of the field "${said(field.name)}"`
    const read = oneValueOf(parent)
    if (read === undefined)
      return [
        {
          name: field.name,
          message: `${of} is \`${saidInCode(parent)}\`, which is not one value alone: write one \`{{ .Field }}\` or \`{{ .outputs.<block>.<key> }}\`, with no condition, function or other text`,
        },
      ]
    const named =
      read._tag === "Input" ? fields.find(({ name }) => name === read.path[0]) : undefined
    if (named === field)
      return [
        {
          name: field.name,
          message: `${of} reads the field itself: write what holds the id of the item to list under`,
        },
      ]
    return named?.sensitive === true
      ? [
          {
            name: field.name,
            message: `${of} reads the sensitive field "${said(named.name)}": a sensitive value can't pick what a list suggests`,
          },
        ]
      : []
  })
}

function optionsPlaced(
  raw: Raw,
  type: FieldType,
  shown: string,
  of: (key: string) => Path,
  report: Report,
): void {
  const written = raw["options"]
  if (type === "enum" && Array.isArray(written) && written.length === 0)
    report(of("options"), needsOptions(`the enum field "${shown}"`))
  if (type !== "list" && !isAbsent(raw["x-options"]))
    report(
      of("x-options"),
      `\`x-options\` is only for a list field, and "${shown}" has the type ${type}`,
    )
}

function schemaPlaced(
  raw: Raw,
  type: FieldType,
  shown: string,
  choices: boolean,
  of: (key: string) => Path,
  ignored: Report,
): void {
  const schema = raw["x-schema"]
  if (!isAbsent(schema)) {
    if (type === "list" && choices)
      ignored(
        of("x-schema"),
        `\`x-schema\` does nothing on the list "${shown}", which chooses its items from its \`x-options\`: remove \`x-schema\`, or remove \`x-options\` to make the list a tuple`,
      )
    else if (
      type === "list" &&
      Predicate.isReadonlyObject(schema) &&
      Object.keys(schema).length === 0
    )
      ignored(
        of("x-schema"),
        `\`x-schema\` on the list "${shown}" names no element, so the list takes any items: remove it, or give each element's type, such as { '0': string, '1': int }`,
      )
    else if (type !== "list" && type !== "map")
      ignored(
        of("x-schema"),
        `\`x-schema\` is only for a list or map field, and "${shown}" has the type ${type}: remove it`,
      )
  }
  if (type !== "map" && !isAbsent(raw["x-schema-instance-label"]))
    ignored(
      of("x-schema-instance-label"),
      `\`x-schema-instance-label\` is only for a map field, and "${shown}" has the type ${type}: remove it`,
    )
}

function defaultOf(
  raw: unknown,
  at: Path,
  shown: string,
  holdsText: boolean,
  report: Report,
): { readonly default?: FieldValue } {
  if (isAbsent(raw)) return {}
  const value = decodeValue(raw)
  if (Result.isSuccess(value)) {
    const read = value.success
    if (!holdsText) return { default: read }
    return { default: Array.isArray(read) ? read.map(numberAsText) : numberAsText(read) }
  }
  report(
    at,
    `the default of the field "${shown}" must be text, a finite number, true or false, or a list or map of them, nested at most ${MAX_VALUE_DEPTH} levels deep`,
  )
  return {}
}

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
  if (!scalars) report(at, notAListOrOutput(key, `the field "${shown}"`))
  return undefined
}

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
    const written =
      typeof entry === "string"
        ? { type: entry }
        : Predicate.isReadonlyObject(entry)
          ? entry
          : undefined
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

function schemaOf(raw: unknown, at: Path, shown: string, report: Report): ElementTypes | undefined {
  if (isAbsent(raw)) return undefined
  if (!Predicate.isReadonlyObject(raw)) {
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

function elementTypeOf(raw: unknown): ElementType {
  if (isAbsent(raw)) return "string"
  const lower = typeof raw === "string" ? raw.toLowerCase() : ""
  return ELEMENT_TYPES.has(lower) ? (lower as ElementType) : "unknown"
}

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
    const name = Predicate.isReadonlyObject(entry) ? entry["name"] : undefined
    if (!Predicate.isReadonlyObject(entry) || typeof name !== "string" || name === "") {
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

function startingWith(field: Field, value: FieldValue): Field {
  switch (field.type) {
    case "string":
    case "list": {
      if (field.suggest === undefined) return { ...field, default: value }
      const { prefill: _, ...suggest } = field.suggest
      return { ...field, default: value, suggest }
    }
    case "int":
    case "float":
    case "bool":
    case "enum":
    case "map":
      return { ...field, default: value }
    default:
      return Function.absurd(field)
  }
}

export function withPrefilled(
  spec: FormSpec,
  prefilled: Readonly<Record<string, FieldValue>> | undefined,
): FormSpec {
  if (prefilled === undefined) return spec
  return {
    ...spec,
    fields: spec.fields.map((field) =>
      Object.hasOwn(prefilled, field.name) ? startingWith(field, prefilled[field.name]!) : field,
    ),
  }
}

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

export function joinedPath(folder: string, name: string): string {
  const absolute = folder.startsWith("/")
  const parts: string[] = []
  for (const part of `${folder}/${name}`.split("/")) {
    if (part === "" || part === ".") continue
    if (part !== "..") parts.push(part)
    else if (parts.length > 0 && parts.at(-1) !== "..") parts.pop()
    else if (!absolute) parts.push(part)
  }
  const joined = parts.join("/")
  return absolute ? `/${joined}` : joined === "" ? "." : joined
}

const BOILERPLATE_FILES = ["boilerplate.yml", "boilerplate.yaml"] as const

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

export interface FileRead {
  readonly spec: FormSpec
  readonly warnings: ReadonlyArray<FileProblem & { readonly code?: IgnoredSettingCode }>
}

const invalidIn = (file: string, why: string) => `The YAML in ${file} isn't valid: ${why}`

export function readBoilerplateFile(
  file: string,
  text: string,
  ignoredAs: IgnoredAs = IGNORED_SETTING,
): Result.Result<FileRead, Arr.NonEmptyReadonlyArray<FileProblem>> {
  const invalid = (why: string) => invalidIn(file, why)
  const ignored = (setting: string, code?: IgnoredSettingCode) =>
    ignoredSettingMessage(file, setting, code)
  const parsed = parseConfigText(text)
  if (Result.isFailure(parsed))
    return Result.fail(
      Arr.map(parsed.failure, (problem) => ({ ...problem, message: invalid(problem.message) })),
    )
  const { doc, data, at } = parsed.success
  const read = readBoilerplateForm(data, ignoredAs, writtenIn(doc))
  const placed = (found: ConfigRead["warnings"], worded: typeof ignored) =>
    found.map(({ path, message, code }) => ({
      ...at(path),
      message: worded(`${message}.`, code),
      ...(code && { code }),
    }))
  const unread = placed(read.problems, invalid)
  return Arr.isReadonlyArrayNonEmpty(unread)
    ? Result.fail(unread)
    : Result.succeed({ spec: read.spec, warnings: placed(read.warnings, ignored) })
}

export function longFieldNamesInFile(file: string, text: string): ReadonlyArray<FileProblem> {
  const parsed = parseConfigText(text)
  if (Result.isFailure(parsed)) return []
  const { data, at } = parsed.success
  return longFieldNames(data).map(({ path, message }) => ({
    ...at(path),
    message: invalidIn(file, `${message}.`),
  }))
}

export function readConfigProblems(
  file: string,
  text: string,
  of: ConfigOf,
): ReadonlyArray<FileProblem> {
  const read = readConfigFile(text, of)
  return Result.isFailure(read)
    ? read.failure.map(({ message, ...place }) => ({ ...place, message: invalidIn(file, message) }))
    : []
}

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
    : read.success.warnings.map(({ line, column, message, code }) => ({
        ...(code && { code }),
        _tag: "InFile",
        prop,
        at: { file: found.file, line, column },
        message,
      }))
}
