/**
 * What every reader of a `boilerplate.yml` takes from it, decoded once, as the
 * vendored Boilerplate CLI reads it (v0.17.1, probed). The config is a map, or
 * empty. `variables`, `dependencies` and `skip_files` are lists, or none.
 * Each variable, dependency and `skip_files` entry is a map, and a dependency's
 * own `variables` are variables.
 *
 * Boilerplate takes each setting it reads as one kind of value, and refuses
 * another, a number or true/false for text and null for any, at load. Each
 * is a problem at the setting, saying what to write:
 * - a variable's `name` and `description`: text; its `order`: a whole number;
 *   its `type`: one of the seven in lowercase, or none, which is `string`;
 *   its `options`: only on an `enum`; its `validations`, in a dependency's own
 *   config and in an entry of `dependencies`: a list, or none, which the form
 *   reads of a template's own. Where the variable is written (`VariableIn`)
 *   decides an enum's `options`:
 *   - a template's own config: a list, with `{ value, label }` entries if it
 *     likes, or a block's output that holds one, which Runbooks rewrites for
 *     Boilerplate (`boilerplateOptions.ts`);
 *   - a dependency's own config: a list of at least one value, none a
 *     `{ value, label }` entry;
 *   - an entry of `dependencies`: a list, `{ value, label }` entries and none
 *     at all too, as Boilerplate checks no value against it.
 * - a dependency's `name`, `template-url`, `output-folder`, `skip` and
 *   `for_each_reference`: text; its `for_each` and `var_files`: a list of text,
 *   or none; its `dont-inherit-variables`: true or false; no two share a `name`.
 * - a `skip_files` entry's `path`, `not_path` and `if`: text, with one of
 *   `path` and `not_path` set.
 *
 * Each reader takes from a decoded map what only it reads: the form its `x-`
 * settings, the render check its `skip_files` entries' own keys. Those stay
 * as written. A variable's `name` is text, empty or not: Boilerplate takes an
 * empty one, and a form's field needs one with a character in it, which only
 * the form checks (`nameOf`).
 *
 * `readShape` reads whether a config is a map whose `variables` are a list,
 * for the form, which reads each variable itself and goes on past one it
 * can't read (`readVariable`).
 *
 * `readDependencies` reads a config's `dependencies` alone, each entry as
 * written, for the reader that only names where they render from: a variable
 * with a `type` Boilerplate refuses, and an entry that is no map, don't
 * empty the list.
 *
 * Pure: it takes the data, or a file's text, and gives the config or each
 * problem at its place, a path in the data or a line and column in the text.
 */
import { Array as Arr, Effect, Option, Order, Predicate, Result, Schema, SchemaIssue } from "effect"
import { FieldType } from "@runbooks/blocks-core/form"
import { nearest } from "../../document/nearest.ts"
import { nodeAt, parseYaml, yamlData } from "../../document/yamlData.ts"
import { bugInRunbooksError } from "../../errors/bug.ts"
import { parseOptionsReference } from "./options.ts"
import { said, saidInCode } from "./said.ts"

/** What is wrong in a boilerplate config, and where in its data. */
export interface ConfigProblem {
  /** The path in the config's data of what is wrong: `["variables", 2, "order"]`. */
  readonly path: ReadonlyArray<PropertyKey>
  /** A clause, lowercase, with no closing period. */
  readonly message: string
}

/** A problem in a boilerplate file, at its 1-based line and column there. */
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

/** A variable's name when it has a character in it: what a form's field needs. Boilerplate takes an empty one. */
export function nameOf(raw: unknown): string | undefined {
  return Predicate.isString(raw) && raw !== "" ? raw : undefined
}

const isFieldType = Schema.is(FieldType)

/** The seven types, each in code: "`string`, `int`, ... or `enum`". */
const TYPES = ((types) => `${types.slice(0, -1).join(", ")} or ${types.at(-1)}`)(
  FieldType.literals.map((type) => `\`${type}\``),
)

/** A value where a setting needs another kind, as a message names it. */
function writtenType(value: unknown): string {
  if (value === null || value === undefined || value === "") return "empty"
  if (typeof value === "string") return `\`${saidInCode(value)}\``
  if (Array.isArray(value)) return "a list"
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return `\`${String(value)}\``
  return "a map"
}

/**
 * What a message adds when a number or true/false is written where text is
 * needed: YAML reads `7` and `true` as those, and Boilerplate refuses them
 * as text. Nothing for another value.
 */
function quoteHint(value: unknown): string {
  return typeof value === "number" || typeof value === "boolean" || typeof value === "bigint"
    ? `: write it in quotes, as "${String(value)}"`
    : ""
}

/** A setting that must be text, written as `value` instead: why not, as a clause. */
function notText(what: string, value: unknown): string {
  return `${what} must be text, not ${writtenType(value)}${quoteHint(value)}`
}

/** The problems a check finds in one entry, each at a path in it. */
type Found = Array<{ readonly path: ReadonlyArray<PropertyKey>; readonly issue: string }>

/** A variable's `name` that is not text, and where in the variable. None for text, empty or not. */
export function nameProblem(raw: unknown): ConfigProblem | undefined {
  if (Predicate.isString(raw)) return undefined
  // A number or true/false is a setting of the name, which says what to write. Any other is no name.
  return typeof raw === "number" || typeof raw === "boolean" || typeof raw === "bigint"
    ? { path: ["name"], message: notText("the `name` of a variable", raw) }
    : { path: [], message: VARIABLE_NEEDS_A_NAME }
}

/**
 * A variable's `type`: one of the seven, in lowercase, or none, which is
 * `string`. None when the config's `type` is none of them.
 */
export function typeOf(variable: Raw): FieldType | undefined {
  const written = Object.hasOwn(variable, "type") ? variable["type"] : "string"
  return isFieldType(written) ? written : undefined
}

/** How a message names `variable`: `the field "X"`, or `a variable` with no name text. */
function variableOf(variable: Raw): string {
  const name = nameOf(variable["name"])
  return name === undefined ? "a variable" : `the field "${said(name)}"`
}

/**
 * Why the `type` of `variable` is none Boilerplate reads, as a clause. The
 * variable's own name is in it, so it is here, with the variable's other
 * settings in reach, and not on the `type`'s schema.
 */
function typeProblem(variable: Raw): string {
  const of = variableOf(variable)
  const written = variable["type"]
  const lower = typeof written === "string" ? written.toLowerCase() : undefined
  // Boilerplate reads no other case; lowercase only names the type to write.
  if (typeof written === "string" && isFieldType(lower))
    return `the \`type\` of ${of} is \`${saidInCode(written)}\`, which Boilerplate reads only in lowercase: write it as \`${lower}\``
  return `the \`type\` of ${of} must be ${TYPES}, in lowercase, or left out for \`string\`, not ${writtenType(written)}`
}

/** The problem with an enum that has no `options`, or none in its list; `field` names it, as `the enum field "X"`. `outputs`: whether a block's output may be its options. */
export const needsOptions = (field: string, outputs = true): string =>
  `${field} needs \`options\`: a list of at least one${outputs ? ", or a block's output that holds one" : ""}`

/** The problem with an enum's `options` that is a block's output in a dependency, where Runbooks fills none in; `field` names its variable, as `the field "X"`. */
const outputInDependency = (field: string): string =>
  `the \`options\` of ${field} in a dependency must be a list: Runbooks fills in a block's output only in the template's own config`

/** The problem with an enum's `options` that holds a `{ value, label }` entry in a dependency's own config, where nothing rewrites it for Boilerplate; `field` names its variable, as `the field "X"`. */
const labelsInDependency = (field: string): string =>
  `the \`options\` of ${field} in a dependency's own config must be a list of values, with no \`{ value, label }\` entry: Runbooks rewrites those for Boilerplate only in the template's own config`

/** The problem with an `options` or `x-options` that is no list or block's output; `field` names its variable, as `the field "X"`. */
export const notAListOrOutput = (key: string, field: string): string =>
  `the \`${key}\` of ${field} must be a list, or a block's output that holds one, such as "{{ fromJson .outputs.<block_id>.<output_name> }}"`

/**
 * Why the `options` of `variable`, of the type `type`, written in `place`,
 * are none Boilerplate reads, as a clause. Only an enum takes them, with a
 * list, or, in a template's own config, with text that is a block's output.
 * In a dependency's own config the list holds a value at least and no
 * `{ value, label }` entry: Boilerplate checks each value against it. In a
 * template's own config an empty list passes: Boilerplate takes it at load,
 * and the form refuses it (`formSpec.ts`). In an entry of `dependencies`
 * Boilerplate checks no value against its options, so any list passes.
 */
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

/**
 * Each setting of `variable` Boilerplate refuses, in the order they are
 * read: a `name`, a `type`, an `order` that is no whole number, a
 * `description` that is no text, `options` its type doesn't take or its
 * place doesn't, `validations` that are no list, where the form doesn't read
 * them. A key with no value (`order:`) is null, which Boilerplate refuses
 * too, but for `validations`.
 */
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

/** A variable's other settings, as written. */
const rest = Schema.Record(Schema.String, Schema.Unknown)

const isRaw = Schema.is(rest)

/** Where a variable is written: a config's own `variables`, or an entry of its `dependencies`. */
type VariableIn = ConfigOf | "entry"

/** A variable written in `place`. */
const variableSchema = (place: VariableIn) =>
  Schema.StructWithRest(
    Schema.Struct({
      // Whatever is written, checked next: a problem needs the variable's name.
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

/** A variable in a template's own config. */
const Variable = variableSchema("template")

/** A variable in an entry of `dependencies`, in any config. */
const EntryVariable = variableSchema("entry")

/** A variable in a dependency's own config. */
const DependencyVariable = variableSchema("dependency")

const listOfVariables = <S extends Schema.Top>(variable: S) =>
  Schema.NullOr(Schema.Array(variable)).annotate({
    message: VARIABLES_NOT_A_LIST,
  })

/** How a message names a dependency: `the dependency "X"`, or `a dependency` with no name text. */
function dependencyOf(dependency: Raw): string {
  const name = dependency["name"]
  return Predicate.isString(name) ? `the dependency "${said(name)}"` : "a dependency"
}

/** `value` of the setting `key` of `of`, if it is written and is no text. */
function textProblem(of: string, entry: Raw, key: string): Found {
  const value = entry[key]
  return value === undefined || Predicate.isString(value)
    ? []
    : [{ path: [key], issue: notText(`the \`${key}\` of ${of}`, value) }]
}

/** A setting that is none, or a list of text, such as `example`: each item that is no text is a problem. */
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

/** The settings every dependency needs, each with the article its name takes in a message. */
const REQUIRED_SETTINGS: ReadonlyArray<readonly [key: string, article: string]> = [
  ["name", "a"],
  ["template-url", "a"],
  ["output-folder", "an"],
]

/**
 * Each setting of the dependency `dependency` Boilerplate refuses: a `name`,
 * a `template-url` and an `output-folder` that are no text, or none; a `skip`
 * and a `for_each_reference` that are no text; a `for_each` and `var_files`
 * that are no list of text; a `dont-inherit-variables` that is neither true
 * nor false. Its `variables` are an entry's (`VariableIn`).
 */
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
    // The text "true" is no `true`: shown in code it would read as the setting it isn't.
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

/** The problem with each dependency named like an earlier one: Boilerplate refuses two of a name. */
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

/**
 * Each problem in a `skip_files` entry: its `path`, `not_path` and `if` are
 * text, and exactly one of `path` and `not_path` is set. Boilerplate counts
 * an empty one as not set.
 */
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

/** Each problem a filter reports only once the parts it holds decode, found in the data as written: a dependency's settings, and each name two share. */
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

/** A config's `dependencies`, each entry read as `entry` reads it. */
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

/** A template's own config. */
const TemplateConfig = configSchema(Variable)

/** A dependency's own config. */
const DependencyConfig = configSchema(DependencyVariable)

/** A config's shape alone: a map whose `variables`, if it has any, are a list. */
const ConfigShape = Schema.StructWithRest(
  Schema.Struct({ variables: Schema.optionalKey(listOfVariables(Schema.Unknown)) }),
  [rest],
).annotate({ message: NOT_A_MAP })

/** A dependency's settings as written, `{}` for an entry that is no map. Its `variables` stay unread. */
const DependencyAsWritten = rest.pipe(Schema.catchDecoding(() => Effect.succeed(Option.some({}))))

/**
 * A config's `dependencies` alone, each entry as written. What reads them
 * only names the folders they render from, so a problem in a variable, or
 * an entry that is no map, leaves the other entries.
 */
const ConfigDependencies = Schema.StructWithRest(
  Schema.Struct(dependenciesOf(DependencyAsWritten)),
  [rest],
).annotate({ message: NOT_A_MAP })

/** A variable, its settings Boilerplate reads decoded. */
export type BoilerplateVariable = typeof Variable.Type

/** A dependency, its settings Boilerplate reads decoded. */
export type BoilerplateDependency = typeof Dependency.Type

/** A config, as every reader of it reads it. */
export type BoilerplateConfig = typeof TemplateConfig.Type

const problemsOf = SchemaIssue.makeFormatterStandardSchemaV1()

/**
 * A reader of `schema`'s data: what it decodes, or each problem in it, in the
 * data's order. A config with no settings, as a file of only comments is, has
 * data `null`, and reads as `{}`.
 */
function readerOf<S extends Schema.Decoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownResult(schema)
  return (data: unknown): Result.Result<S["Type"], Arr.NonEmptyReadonlyArray<ConfigProblem>> =>
    Result.mapError(decode(data ?? {}, { errors: "all" }), ({ issue }) => {
      const problems = problemsOf(issue).issues.map(({ path = [], message }) => ({
        path: path.map((key) => (typeof key === "object" ? key.key : key)),
        message,
      }))
      if (!Arr.isReadonlyArrayNonEmpty(problems))
        throw bugInRunbooksError("a schema refused a boilerplate config and gave no problem")
      return problems
    })
}

/**
 * Whose config is read: a template's own, or a dependency's. Runbooks fills
 * in a block's output as an enum's `options` only in a template's own.
 */
export type ConfigOf = "template" | "dependency"

/** A problem's place in a config: its setting, in the schema's order, then its entry in the list. */
const inDataOrder = Arr.sortBy<Arr.NonEmptyReadonlyArray<ConfigProblem>>(
  Order.mapInput(Order.Number, ({ path }) =>
    ["variables", "dependencies", "skip_files"].indexOf(String(path[0])),
  ),
  Order.mapInput(Order.Number, ({ path }) => (typeof path[1] === "number" ? path[1] : 0)),
)

/** `read`, and each problem `gatedProblems` finds that it left out, each listed once. */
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

/** A config's variables and dependencies, or each problem in them: of a variable's `type`, and of the lists and maps around it. */
export const readBoilerplateConfig = (data: unknown, of: ConfigOf = "template") =>
  configReaders[of](data)

/** A config's `dependencies`, each entry as written, or what is wrong with the list: a problem in a variable is not read. */
export const readDependencies = readerOf(ConfigDependencies)

/** Whether a config is a map whose `variables` are a list, or what is wrong with its shape: no variable is read. */
export const readShape = readerOf(ConfigShape)

/**
 * One variable, a map as written, its `type` read, or the problem with it at
 * a path in the variable: a reader that goes on past a variable it can't
 * read, as the form does, reads each one so.
 */
export const readVariable = readerOf(Variable)

/** A config's text parsed: its data, and the line and column of a path in it. */
export interface ParsedConfig {
  readonly data: unknown
  readonly at: (path: ReadonlyArray<PropertyKey>) => {
    readonly line: number
    readonly column: number
  }
}

/**
 * `text` as one YAML document, or each problem in it, as a sentence at its
 * line and column. A problem says why and quotes none of the text
 * (`yamlData.ts`).
 */
export function parseConfigText(
  text: string,
): Result.Result<ParsedConfig, Arr.NonEmptyReadonlyArray<FileProblem>> {
  const { doc, lines, problems } = parseYaml(text)
  const unparsed = problems.map(({ line, column, reason }) => ({
    line,
    column,
    message: `${reason}.`,
  }))
  if (Arr.isReadonlyArrayNonEmpty(unparsed)) return Result.fail(unparsed)
  const inText = (offset: number) => {
    const { line, col } = lines.linePos(offset)
    return { line, column: col }
  }
  const data = yamlData(doc)
  if (Result.isFailure(data))
    return Result.fail([{ ...inText(data.failure.offset), message: data.failure.message }])
  return Result.succeed({
    data: data.success,
    at: (path) => inText(nodeAt(doc.contents, path)?.range?.[0] ?? 0),
  })
}

/** What `readBoilerplateConfig` gives for a file's text, or each problem in it, as a sentence at its line and column. */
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
