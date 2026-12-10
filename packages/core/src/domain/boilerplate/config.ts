/**
 * What every reader of a `boilerplate.yml` takes from it, decoded once, as the
 * vendored Boilerplate CLI reads it (v0.17.1, probed): the config is a map, or
 * empty; `variables` and `dependencies` are lists, or none; each variable and
 * each dependency is a map, and a dependency's own `variables` are variables;
 * a variable's `type` is one of the seven in lowercase, or none, which is
 * `string`. Any other `type`, in another case too, is a problem at the `type`:
 * the CLI refuses it when it renders.
 *
 * Each reader takes from a decoded map what only it reads: the form its `x-`
 * settings, the render check its `for_each`, `var_files` and `skip_files`.
 * Those stay as written, and so does a variable's `name`, which the form takes
 * as the text of a number and the render check needs as text.
 *
 * `readDependencies` reads a config's `dependencies` alone, each entry as
 * written, for the reader that only names where they render from: a variable
 * with a `type` Boilerplate refuses, and an entry that is no map, don't
 * empty the list.
 *
 * Pure: it takes the data, or a file's text, and gives the config or each
 * problem at its place, a path in the data or a line and column in the text.
 */
import { Array as Arr, Effect, Option, Result, Schema, SchemaIssue } from "effect"
import { FieldType } from "@runbooks/blocks-core/form"
import { nodeAt, parseYaml, yamlData } from "../../document/yamlData.ts"
import { bugInRunbooksError } from "../../errors/bug.ts"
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

export const NOT_A_MAP = "a boilerplate config must be a map of its settings, such as `variables`"
export const VARIABLES_NOT_A_LIST = "`variables` must be a list of variables, each with a `name`"
export const VARIABLE_NEEDS_A_NAME = "each variable in `variables` needs a `name`, its text"
const DEPENDENCIES_NOT_A_LIST =
  "`dependencies` must be a list of dependencies, each with a `template-url` and an `output-folder`"
const DEPENDENCY_NEEDS_A_URL =
  "each dependency in `dependencies` needs a `template-url` and an `output-folder`"

type Raw = { readonly [key: string]: unknown }

/** A variable's name: text, a number or true/false taken as its text. None for an empty one, or a list or map. */
export function nameOf(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw === "" ? undefined : raw
  return typeof raw === "number" || typeof raw === "boolean" ? String(raw) : undefined
}

const isFieldType = Schema.is(FieldType)

/** The seven types, each in code: "`string`, `int`, ... or `enum`". */
const TYPES = ((types) => `${types.slice(0, -1).join(", ")} or ${types.at(-1)}`)(
  FieldType.literals.map((type) => `\`${type}\``),
)

/** A `type` as a message names what is wrong with it. */
function writtenType(value: unknown): string {
  if (value === null || value === undefined || value === "") return "empty"
  if (typeof value === "string") return `\`${saidInCode(value)}\``
  if (Array.isArray(value)) return "a list"
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return `\`${String(value)}\``
  return "a map"
}

/**
 * Why the `type` of `variable` is none Boilerplate reads, as a clause. The
 * variable's own name is in it, so it is here, with the variable's other
 * settings in reach, and not on the `type`'s schema.
 */
function typeProblem(variable: Raw): string {
  const name = nameOf(variable["name"])
  const of = name === undefined ? "a variable" : `the field "${said(name)}"`
  const written = variable["type"]
  const lower = typeof written === "string" ? written.toLowerCase() : undefined
  // Boilerplate reads no other case; lowercase only names the type to write.
  if (typeof written === "string" && isFieldType(lower))
    return `the \`type\` of ${of} is \`${saidInCode(written)}\`, which Boilerplate reads only in lowercase: write it as \`${lower}\``
  return `the \`type\` of ${of} must be ${TYPES}, in lowercase, or left out for \`string\`, not ${writtenType(written)}`
}

/** A variable's other settings, as written. */
const rest = Schema.Record(Schema.String, Schema.Unknown)

const Variable = Schema.StructWithRest(
  Schema.Struct({
    // Whatever is written, checked next: the problem needs the variable's name.
    type: Schema.optionalKey(Schema.Unknown).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("string")),
    ),
  }),
  [rest],
)
  .annotate({ message: VARIABLE_NEEDS_A_NAME })
  .check(
    Schema.makeFilter(
      (variable) =>
        isFieldType(variable.type) ? undefined : { path: ["type"], issue: typeProblem(variable) },
      undefined,
      true,
    ),
  )
  .pipe(
    Schema.refine((variable): variable is Raw & { readonly type: FieldType } =>
      isFieldType(variable.type),
    ),
  )

const Variables = Schema.NullOr(Schema.Array(Variable)).annotate({
  message: VARIABLES_NOT_A_LIST,
})

const Dependency = Schema.StructWithRest(
  Schema.Struct({ variables: Schema.optionalKey(Variables) }),
  [rest],
).annotate({ message: DEPENDENCY_NEEDS_A_URL })

/** A config's `dependencies`, each entry read as `entry` reads it. */
const dependenciesOf = <S extends Schema.Top>(entry: S) => ({
  dependencies: Schema.optionalKey(
    Schema.NullOr(Schema.Array(entry)).annotate({ message: DEPENDENCIES_NOT_A_LIST }),
  ),
})

const BoilerplateConfig = Schema.StructWithRest(
  Schema.Struct({ variables: Schema.optionalKey(Variables), ...dependenciesOf(Dependency) }),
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

/** A variable, its `type` read. */
export type BoilerplateVariable = typeof Variable.Type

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

/** A config's variables and dependencies, or each problem in them: of a variable's `type`, and of the lists and maps around it. */
export const readBoilerplateConfig = readerOf(BoilerplateConfig)

/** A config's `dependencies`, each entry as written, or what is wrong with the list: a problem in a variable is not read. */
export const readDependencies = readerOf(ConfigDependencies)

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
): Result.Result<typeof BoilerplateConfig.Type, Arr.NonEmptyReadonlyArray<FileProblem>> {
  const parsed = parseConfigText(text)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const { data, at } = parsed.success
  return Result.mapError(readBoilerplateConfig(data), (found) =>
    Arr.map(found, ({ path, message }) => ({ ...at(path), message: `${message}.` })),
  )
}
