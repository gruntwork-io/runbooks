import { Array as Arr, Effect, Option, Order, Predicate, Result, Schema, SchemaIssue } from "effect"
import type { Document } from "yaml"
import { FieldType } from "@runbooks/blocks-core/form"
import { nearest } from "../../document/nearest.ts"
import { codePointName, YAML_READ_OTHERWISE } from "../../document/invisible.ts"
import { nodeAt, yamlData } from "../../document/yamlData.ts"
import { bugInRunbooksError } from "../../errors/bug.ts"
import { parseForGoYaml, readAsGoYaml, Unquoted } from "./goYaml.ts"
import { parseOptionsReference } from "./options.ts"
import { said, saidInCode } from "./said.ts"

export interface ConfigProblem {
  readonly path: ReadonlyArray<PropertyKey>
  readonly message: string
}

export interface FileProblem {
  readonly line: number
  readonly column: number
  readonly message: string
}

const NOT_A_MAP = "a boilerplate config must be a map of its settings, such as `variables`"
const VARIABLES_NOT_A_LIST = "`variables` must be a list of variables, each with a `name`"
export const VARIABLE_NEEDS_A_NAME = "each variable in `variables` needs a `name`, its text"
const DEPENDENCIES_NOT_A_LIST =
  "`dependencies` must be a list of dependencies, each with a `name`, a `template-url` and an `output-folder`"
const DEPENDENCY_NEEDS_A_URL =
  "each dependency in `dependencies` needs a `name`, a `template-url` and an `output-folder`"
const SKIP_FILES_NOT_A_LIST =
  "`skip_files` must be a list of entries, each with a `path` or a `not_path`"
const SKIP_FILE_NEEDS_A_PATH = "each entry in `skip_files` needs a `path` or a `not_path`, its text"
const SKIP_FILE_TAKES_ONE_PATH =
  "each entry in `skip_files` takes a `path` or a `not_path`, not both: use two entries"

type Raw = { readonly [key: string]: unknown }

export function nameOf(raw: unknown): string | undefined {
  return Predicate.isString(raw) && raw !== "" ? raw : undefined
}

const isFieldType = Schema.is(FieldType)

const TYPES = ((types) => `${types.slice(0, -1).join(", ")} or ${types.at(-1)}`)(
  FieldType.literals.map((type) => `\`${type}\``),
)

function writtenType(value: unknown): string {
  if (value === null || value === undefined || value === "") return "empty"
  if (typeof value === "string") return `\`${saidInCode(value)}\``
  if (Array.isArray(value)) return "a list"
  if (value instanceof Unquoted) return `\`${saidInCode(value.source)}\``
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return `\`${String(value)}\``
  return "a map"
}

function quoteHint(value: unknown): string {
  if (value instanceof Unquoted) return `: write it in quotes, as "${said(value.source)}"`
  return typeof value === "number" || typeof value === "boolean" || typeof value === "bigint"
    ? `: write it in quotes, as "${String(value)}"`
    : ""
}

function notText(what: string, value: unknown): string {
  return `${what} must be text, not ${writtenType(value)}${quoteHint(value)}`
}

type Found = Array<{ readonly path: ReadonlyArray<PropertyKey>; readonly issue: string }>

export function nameProblem(raw: unknown): ConfigProblem | undefined {
  if (Predicate.isString(raw)) return undefined
  return raw instanceof Unquoted ||
    typeof raw === "number" ||
    typeof raw === "boolean" ||
    typeof raw === "bigint"
    ? { path: ["name"], message: notText("the `name` of a variable", raw) }
    : { path: [], message: VARIABLE_NEEDS_A_NAME }
}

export function typeOf(variable: Raw): FieldType | undefined {
  const written = Object.hasOwn(variable, "type") ? variable["type"] : "string"
  return isFieldType(written) ? written : undefined
}

function variableOf(variable: Raw): string {
  const name = nameOf(variable["name"])
  return name === undefined ? "a variable" : `the field "${said(name)}"`
}

function typeProblem(variable: Raw): string {
  const of = variableOf(variable)
  const written = variable["type"]
  const lower = typeof written === "string" ? written.toLowerCase() : undefined
  if (typeof written === "string" && isFieldType(lower))
    return `the \`type\` of ${of} is \`${saidInCode(written)}\`, which Boilerplate reads only in lowercase: write it as \`${lower}\``
  return `the \`type\` of ${of} must be ${TYPES}, in lowercase, or left out for \`string\`, not ${writtenType(written)}`
}

export const needsOptions = (field: string, outputs = true): string =>
  `${field} needs \`options\`: a list of at least one${outputs ? ", or a block's output that holds one" : ""}`

const outputInDependency = (field: string): string =>
  `the \`options\` of ${field} in a dependency must be a list: Runbooks fills in a block's output only in the template's own config`

const labelsInDependency = (field: string): string =>
  `the \`options\` of ${field} in a dependency's own config must be a list of values, with no \`{ value, label }\` entry: Runbooks rewrites those for Boilerplate only in the template's own config`

export const notAListOrOutput = (key: string, field: string): string =>
  `the \`${key}\` of ${field} must be a list, or a block's output that holds one, such as "{{ fromJson .outputs.<block_id>.<output_name> }}"`

function optionsProblem(variable: Raw, type: FieldType, place: VariableIn): string | undefined {
  const options = variable["options"]
  const name = nameOf(variable["name"])
  if (type !== "enum") {
    if (options === undefined) return undefined
    const quoted = name === undefined ? "a variable" : `"${said(name)}"`
    return `\`options\` is only for an enum field, and ${quoted} has the type ${type}${type === "list" ? ": a list's choices are its `x-options`" : ""}`
  }
  const outputs = place === "template"
  const enumField = name === undefined ? "an enum field" : `the enum field "${said(name)}"`
  if (options === undefined || options === null) return needsOptions(enumField, outputs)
  if (Array.isArray(options)) {
    if (place === "dependency" && options.some(Predicate.isObject))
      return labelsInDependency(variableOf(variable))
    return options.length === 0 && place === "dependency"
      ? needsOptions(enumField, outputs)
      : undefined
  }
  if (typeof options === "string" && parseOptionsReference(options) !== undefined)
    return outputs ? undefined : outputInDependency(variableOf(variable))
  return notAListOrOutput("options", variableOf(variable))
}

function variableProblems(variable: Raw, place: VariableIn): Found {
  const found: Found = []
  const name = nameProblem(variable["name"])
  if (name !== undefined) found.push({ path: name.path, issue: name.message })
  const type = typeOf(variable)
  if (type === undefined) found.push({ path: ["type"], issue: typeProblem(variable) })
  const of = variableOf(variable)
  const order = variable["order"]
  if (order !== undefined && !(typeof order === "number" && Number.isInteger(order)))
    found.push({
      path: ["order"],
      issue: `the \`order\` of ${of} must be a whole number, such as 2`,
    })
  const description = variable["description"]
  if (description !== undefined && !Predicate.isString(description))
    found.push({
      path: ["description"],
      issue: `the \`description\` of ${of} must be text${quoteHint(description)}`,
    })
  const options = type === undefined ? undefined : optionsProblem(variable, type, place)
  if (options !== undefined) found.push({ path: ["options"], issue: options })
  const validations = variable["validations"]
  if (
    place !== "template" &&
    validations !== undefined &&
    validations !== null &&
    !Array.isArray(validations)
  )
    found.push({ path: ["validations"], issue: `the \`validations\` of ${of} must be a list` })
  return found
}

const rest = Schema.Record(Schema.String, Schema.Unknown)

const isRaw = Schema.is(rest)

type VariableIn = ConfigOf | "entry"

const variableSchema = (place: VariableIn) =>
  Schema.StructWithRest(
    Schema.Struct({
      type: Schema.optionalKey(Schema.Unknown).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed("string")),
      ),
    }),
    [rest],
  )
    .annotate({ message: VARIABLE_NEEDS_A_NAME })
    .check(Schema.makeFilter((variable) => variableProblems(variable, place), undefined, true))
    .pipe(
      Schema.refine(
        (
          variable,
        ): variable is Raw & {
          readonly name: string
          readonly type: FieldType
          readonly order?: number
          readonly description?: string
        } => variableProblems(variable, place).length === 0,
      ),
    )

const Variable = variableSchema("template")

const EntryVariable = variableSchema("entry")

const DependencyVariable = variableSchema("dependency")

const listOfVariables = <S extends Schema.Top>(variable: S) =>
  Schema.NullOr(Schema.Array(variable)).annotate({
    message: VARIABLES_NOT_A_LIST,
  })

function dependencyOf(dependency: Raw): string {
  const name = dependency["name"]
  return Predicate.isString(name) ? `the dependency "${said(name)}"` : "a dependency"
}

function textProblem(of: string, entry: Raw, key: string): Found {
  const value = entry[key]
  return value === undefined || Predicate.isString(value)
    ? []
    : [{ path: [key], issue: notText(`the \`${key}\` of ${of}`, value) }]
}

function textListProblems(of: string, entry: Raw, key: string, example: string): Found {
  const list = entry[key]
  if (list === undefined || list === null) return []
  if (!Array.isArray(list))
    return [
      {
        path: [key],
        issue: `the \`${key}\` of ${of} must be a list of text, such as ${example}, not ${writtenType(list)}`,
      },
    ]
  return list.flatMap((item: unknown, index): Found =>
    Predicate.isString(item)
      ? []
      : [{ path: [key, index], issue: notText(`each item of the \`${key}\` of ${of}`, item) }],
  )
}

const REQUIRED_SETTINGS: ReadonlyArray<readonly [key: string, article: string]> = [
  ["name", "a"],
  ["template-url", "a"],
  ["output-folder", "an"],
]

function dependencyProblems(dependency: Raw): Found {
  const of = dependencyOf(dependency)
  const found: Found = []
  for (const [key, article] of REQUIRED_SETTINGS)
    if (dependency[key] === undefined) {
      // Boilerplate ignores a key it doesn't know, such as `template_url`.
      const written = nearest(key, Object.keys(dependency))
      const hint =
        written === undefined
          ? ""
          : ` (Boilerplate ignores \`${saidInCode(written)}\`: did you mean \`${key}\`?)`
      found.push({ path: [], issue: `${of} needs ${article} \`${key}\`, its text${hint}` })
    } else found.push(...textProblem(of, dependency, key))
  found.push(...textProblem(of, dependency, "skip"))
  found.push(...textProblem(of, dependency, "for_each_reference"))
  found.push(...textListProblems(of, dependency, "for_each", "[prod, dev]"))
  found.push(...textListProblems(of, dependency, "var_files", "[vars.yml]"))
  const inherits = dependency["dont-inherit-variables"]
  if (inherits !== undefined && typeof inherits !== "boolean") {
    const written =
      typeof inherits === "string" && inherits !== ""
        ? `the text "${said(inherits)}"`
        : writtenType(inherits)
    found.push({
      path: ["dont-inherit-variables"],
      issue: `the \`dont-inherit-variables\` of ${of} must be true or false, without quotes, not ${written}`,
    })
  }
  return found
}

const Dependency = Schema.StructWithRest(
  Schema.Struct({ variables: Schema.optionalKey(listOfVariables(EntryVariable)) }),
  [rest],
)
  .annotate({ message: DEPENDENCY_NEEDS_A_URL })
  .check(Schema.makeFilter((dependency) => dependencyProblems(dependency), undefined, true))
  .pipe(
    Schema.refine(
      (
        dependency,
      ): dependency is typeof dependency & {
        readonly name: string
        readonly "template-url": string
        readonly "output-folder": string
        readonly skip?: string
        readonly for_each?: ReadonlyArray<string> | null
        readonly for_each_reference?: string
        readonly "dont-inherit-variables"?: boolean
        readonly var_files?: ReadonlyArray<string> | null
      } => dependencyProblems(dependency).length === 0,
    ),
  )

function duplicateNames(dependencies: ReadonlyArray<unknown>): Found {
  const seen = new Set<string>()
  return dependencies.flatMap((entry, index): Found => {
    const name = isRaw(entry) ? entry["name"] : undefined
    if (!Predicate.isString(name)) return []
    const again = seen.has(name)
    seen.add(name)
    return again
      ? [
          {
            path: ["dependencies", index, "name"],
            issue: `two dependencies are named "${said(name)}": each dependency needs a name of its own`,
          },
        ]
      : []
  })
}

function skipFileProblems(entry: Raw): Found {
  const found: Found = []
  for (const key of ["path", "not_path", "if"]) {
    const value = entry[key]
    if (value !== undefined && !Predicate.isString(value))
      found.push({ path: [key], issue: notText(`the \`${key}\` of a \`skip_files\` entry`, value) })
  }
  const set = ["path", "not_path"].filter((key) => entry[key] !== undefined && entry[key] !== "")
  if (set.length !== 1)
    found.push({
      path: [],
      issue: set.length === 0 ? SKIP_FILE_NEEDS_A_PATH : SKIP_FILE_TAKES_ONE_PATH,
    })
  return found
}

const SkipFile = rest
  .annotate({ message: SKIP_FILE_NEEDS_A_PATH })
  .check(Schema.makeFilter((entry) => skipFileProblems(entry), undefined, true))
  .pipe(
    Schema.refine(
      (
        entry,
      ): entry is Raw & {
        readonly path?: string
        readonly not_path?: string
        readonly if?: string
      } => skipFileProblems(entry).length === 0,
    ),
  )

function gatedProblems(data: unknown): Found {
  const listed = isRaw(data) ? data["dependencies"] : undefined
  const entries: ReadonlyArray<unknown> = Array.isArray(listed) ? listed : []
  return [
    ...entries.flatMap((entry, index): Found =>
      isRaw(entry)
        ? dependencyProblems(entry).map(({ path, issue }) => ({
            path: ["dependencies", index, ...path],
            issue,
          }))
        : [],
    ),
    ...duplicateNames(entries),
  ]
}

const dependenciesOf = <S extends Schema.Top>(entry: S) => ({
  dependencies: Schema.optionalKey(
    Schema.NullOr(Schema.Array(entry)).annotate({ message: DEPENDENCIES_NOT_A_LIST }),
  ),
})

const configSchema = <V extends Schema.Top>(variable: V) =>
  Schema.StructWithRest(
    Schema.Struct({
      variables: Schema.optionalKey(listOfVariables(variable)),
      ...dependenciesOf(Dependency),
      skip_files: Schema.optionalKey(
        Schema.NullOr(Schema.Array(SkipFile)).annotate({ message: SKIP_FILES_NOT_A_LIST }),
      ),
    }),
    [rest],
  ).annotate({ message: NOT_A_MAP })

const TemplateConfig = configSchema(Variable)

const DependencyConfig = configSchema(DependencyVariable)

const ConfigShape = Schema.StructWithRest(
  Schema.Struct({ variables: Schema.optionalKey(listOfVariables(Schema.Unknown)) }),
  [rest],
).annotate({ message: NOT_A_MAP })

const DependencyAsWritten = rest.pipe(Schema.catchDecoding(() => Effect.succeed(Option.some({}))))

const ConfigDependencies = Schema.StructWithRest(
  Schema.Struct(dependenciesOf(DependencyAsWritten)),
  [rest],
).annotate({ message: NOT_A_MAP })

export type BoilerplateVariable = typeof Variable.Type

export type BoilerplateDependency = typeof Dependency.Type

export type BoilerplateConfig = typeof TemplateConfig.Type

const problemsOf = SchemaIssue.makeFormatterStandardSchemaV1()

function readerOf<S extends Schema.Decoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownResult(schema)
  return (data: unknown): Result.Result<S["Type"], Arr.NonEmptyReadonlyArray<ConfigProblem>> =>
    Result.mapError(decode(data ?? {}, { errors: "all" }), ({ issue }) => {
      const problems = problemsOf(issue).issues.map(({ path = [], message }) => ({
        path: path.map((key) => (Predicate.hasProperty(key, "key") ? key.key : key)),
        message,
      }))
      if (!Arr.isReadonlyArrayNonEmpty(problems))
        throw bugInRunbooksError("a schema refused a boilerplate config and gave no problem")
      return problems
    })
}

export type ConfigOf = "template" | "dependency"

const inDataOrder = Arr.sortBy<Arr.NonEmptyReadonlyArray<ConfigProblem>>(
  Order.mapInput(Order.Number, ({ path }) =>
    ["variables", "dependencies", "skip_files"].indexOf(String(path[0])),
  ),
  Order.mapInput(Order.Number, ({ path }) => (typeof path[1] === "number" ? path[1] : 0)),
)

const withGatedProblems =
  <T>(read: (data: unknown) => Result.Result<T, Arr.NonEmptyReadonlyArray<ConfigProblem>>) =>
  (data: unknown): Result.Result<T, Arr.NonEmptyReadonlyArray<ConfigProblem>> => {
    const strict = read(data)
    const seen = new Set<string>()
    const problems = [
      ...(Result.isFailure(strict) ? strict.failure : []),
      ...gatedProblems(data ?? {}).map(({ path, issue }): ConfigProblem => ({
        path,
        message: issue,
      })),
    ].filter(({ path, message }) => {
      const key = JSON.stringify([path, message])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return Arr.isReadonlyArrayNonEmpty(problems) ? Result.fail(inDataOrder(problems)) : strict
  }

const configReaders = {
  template: withGatedProblems(readerOf(TemplateConfig)),
  dependency: withGatedProblems(readerOf(DependencyConfig)),
}

export const readBoilerplateConfig = (data: unknown, of: ConfigOf = "template") =>
  configReaders[of](data)

export const readDependencies = readerOf(ConfigDependencies)

export const readShape = readerOf(ConfigShape)

export const readVariable = readerOf(Variable)

export interface ParsedConfig {
  readonly doc: Document
  readonly data: unknown
  readonly at: (path: ReadonlyArray<PropertyKey>) => {
    readonly line: number
    readonly column: number
  }
}

const DIRECTIVE = /^(?:\s|#[^\n]*\n)*%/

function readOtherwise(character: string): string {
  const held = `It holds the character ${codePointName(character.charCodeAt(0))}`
  if (character === "\0") return `${held}, which text doesn't hold: save the file as UTF-8.`
  if (character === "\r")
    return `${held} with no U+000A after it, which ends a line for Boilerplate and not for Runbooks: end each line with a line feed.`
  const escape = `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
  if (character === "\uFEFF")
    return `${held}, a byte order mark, past the start of the file: take it out.`
  return `${held}, which ends a line for Boilerplate and not for Runbooks: take it out, or write it as \`${escape}\` in double quotes.`
}

export function parseConfigText(
  text: string,
): Result.Result<ParsedConfig, Arr.NonEmptyReadonlyArray<FileProblem>> {
  const { doc, lines, problems, text: parsed } = parseForGoYaml(text)
  const inText = (offset: number) => {
    const { line, col } = lines.linePos(offset)
    return { line, column: col }
  }
  const inFile = (offset: number) => {
    const before = text.slice(0, offset).split("\n")
    return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 }
  }
  const other = YAML_READ_OTHERWISE.exec(text)
  if (other !== null)
    return Result.fail([{ ...inFile(other.index), message: readOtherwise(other[0]) }])
  const directive = DIRECTIVE.exec(text)
  if (directive !== null)
    return Result.fail([
      {
        ...inFile(directive[0].length - 1),
        message: "It starts with a `%` directive, and Runbooks reads none: take it out.",
      },
    ])
  const unparsed = problems.map(({ line, column, reason }) => ({
    line,
    column,
    message: `${reason}.`,
  }))
  if (Arr.isReadonlyArrayNonEmpty(unparsed)) return Result.fail(unparsed)
  const unread = readAsGoYaml(doc, parsed)
  if (Arr.isReadonlyArrayNonEmpty(unread))
    return Result.fail(Arr.map(unread, ({ offset, message }) => ({ ...inText(offset), message })))
  const data = yamlData(doc)
  if (Result.isFailure(data))
    return Result.fail([{ ...inText(data.failure.offset), message: data.failure.message }])
  return Result.succeed({
    doc,
    data: data.success,
    at: (path) => inText(nodeAt(doc.contents, path)?.range?.[0] ?? 0),
  })
}

export function readConfigFile(
  text: string,
  of: ConfigOf = "template",
): Result.Result<BoilerplateConfig, Arr.NonEmptyReadonlyArray<FileProblem>> {
  const parsed = parseConfigText(text)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const { data, at } = parsed.success
  return Result.mapError(readBoilerplateConfig(data, of), (found) =>
    Arr.map(found, ({ path, message }) => ({ ...at(path), message: `${message}.` })),
  )
}
