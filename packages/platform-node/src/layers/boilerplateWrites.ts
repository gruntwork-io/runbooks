import path from "node:path"
import { Effect, Predicate, Result, Stream } from "effect"
import type { FieldType } from "@runbooks/blocks-core/form"
import {
  type BoilerplateDependency,
  type BoilerplateVariable,
  readConfigFile,
} from "@runbooks/core/domain/boilerplate/config"
import { holdsAction } from "@runbooks/core/document/valueTemplate"
import { LOCAL_PART } from "@runbooks/core/domain/boilerplate/dependencies"
import {
  filledName,
  inheritsValues,
  LOOKUP,
  MAX_DEPTH,
  MAX_TEMPLATES,
  readsVarFiles,
  skippedFolders,
} from "@runbooks/core/domain/boilerplate/nameLookups"
import { redactedUrl } from "@runbooks/core/domain/boilerplate/redactedUrl"
import { OutputFolderNotEmptyError, RenderError } from "@runbooks/core/errors"
import { pathParts, windowsNameProblem } from "@runbooks/core/relative-path"
import type { FileSystemShape } from "@runbooks/core/services/FileSystem"

const MAX_ENTRIES = 10_000

const TEXT_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(["string", "enum"])

const UNKNOWN = Symbol("unknown")

const UNKNOWN_NUMBER = Number.NaN

type Values = Readonly<Record<string, unknown>> | undefined

interface Variable {
  readonly name: string
  readonly type: FieldType
  readonly default: unknown
}

interface Scope {
  readonly templateFolder: string
  readonly outputFolder: string
  readonly given: Values
  readonly declared: ReadonlyArray<Variable>
  readonly mayBeLeftOut: boolean
}

function valueAt(values: Values, code: string): unknown {
  if (values === undefined || !LOOKUP.test(code)) return undefined
  let at: unknown = values
  for (const key of code.slice(1).split(".")) {
    if (!Predicate.isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return at
}

function textAt(values: Values, code: string): string | undefined {
  const at = valueAt(values, code)
  if (typeof at === "string") return at
  return typeof at === "boolean" || Number.isSafeInteger(at) ? String(at) : undefined
}

function unknownNumberIn(text: string, values: Values): string | undefined {
  let read: string | undefined
  filledName(text, (code) => {
    if (typeof valueAt(values, code) === "number" && textAt(values, code) === undefined)
      read ??= code
    return ""
  })
  return read === undefined
    ? undefined
    : `It reads {{ ${read} }}, a number Boilerplate may write another way than Runbooks reads it: one with a fraction or of type \`float\`, one too large to keep exactly, or a default in quotes or of a variable that isn't an \`int\`. Use text instead: a \`string\` variable, with quotes around a number in its default.`
}

/** YAML's 1500000.0 reads as 1500000 here, and boilerplate writes it as 1.5e+06. */
function withoutNumbers(written: unknown): unknown {
  if (typeof written === "number") return UNKNOWN_NUMBER
  return Predicate.isObject(written)
    ? Object.fromEntries(Object.entries(written).map(([key, at]) => [key, withoutNumbers(at)]))
    : written
}

/** boilerplate v0.17.1 takes a value given, else the dependency's default, else the config's. */
function valuesOf(given: Readonly<Record<string, unknown>>, declared: ReadonlyArray<Variable>) {
  const values = new Map(Object.entries(given))
  for (const { name, type, default: written = UNKNOWN } of declared)
    if (!values.has(name)) values.set(name, type === "int" ? written : withoutNumbers(written))
  for (const { name, type } of declared)
    if (typeof values.get(name) === "string" && !TEXT_TYPES.has(type))
      values.set(name, type === "int" || type === "float" ? UNKNOWN_NUMBER : UNKNOWN)
  return Object.fromEntries(values)
}

function inherited(
  values: Readonly<Record<string, unknown>>,
  name: string | undefined,
  each: string | undefined,
): Readonly<Record<string, unknown>> {
  const given = new Map(Object.entries(values))
  if (each !== undefined) given.set("__each__", each)
  const prefix = `${name}.`
  if (name !== undefined)
    for (const key of Object.keys(values))
      if (key.startsWith(prefix)) given.set(key.slice(prefix.length), UNKNOWN)
  return Object.fromEntries(given)
}

function isLocal(url: string, templateFolder: string): boolean {
  const added =
    url === templateFolder
      ? ""
      : url.startsWith(`${templateFolder}/`)
        ? url.slice(templateFolder.length + 1)
        : url
  return added.split("/").every((part) => LOCAL_PART.test(part))
}

const refused = (message: string) => new RenderError({ message })

const problemIn = (place: string): string | undefined =>
  pathParts(place)
    .map((part) => windowsNameProblem(part))
    .find((found) => found !== undefined)

function variablesOf(
  list: ReadonlyArray<BoilerplateVariable> | null | undefined,
): ReadonlyArray<Variable> {
  return (list ?? []).map(({ name, type, ...item }) => ({
    name,
    type,
    default: item["default"] ?? undefined,
  }))
}

function itemsOf(
  dependency: BoilerplateDependency,
  values: Values,
): ReadonlyArray<string | undefined> | string {
  const reference = dependency.for_each_reference ?? ""
  const items =
    reference === ""
      ? (dependency.for_each ?? [])
      : values !== undefined && Object.hasOwn(values, reference)
        ? values[reference]
        : undefined
  if (!Array.isArray(items) || !items.every((item) => typeof item === "string"))
    return "its for_each items are not a list of text Runbooks can read before rendering"
  return items.length === 0 ? [undefined] : items
}

const checkEmpty = (
  fs: FileSystemShape,
  outputDir: string,
): Effect.Effect<void, RenderError | OutputFolderNotEmptyError> =>
  Effect.gen(function* () {
    if (!(yield* fs.exists(outputDir))) return
    const names = yield* fs
      .readdir(outputDir)
      .pipe(
        Effect.mapError(() => refused(`Runbooks could not read the output folder ${outputDir}.`)),
      )
    if (names.length > 0)
      return yield* new OutputFolderNotEmptyError({
        path: outputDir,
        message: `The output folder ${outputDir} is not empty. Runbooks renders a template only into a folder that is empty or not there yet: a symbolic link already in one could lead a file the template writes out of it.`,
      })
  })

export const checkWrites = (
  fs: FileSystemShape,
  templateDir: string,
  outputDir: string,
  variables: Readonly<Record<string, unknown>>,
  readRoot?: string,
): Effect.Effect<void, RenderError | OutputFolderNotEmptyError> => {
  const root = path.resolve(outputDir)
  const template = path.resolve(templateDir)
  const top = path.resolve(readRoot ?? templateDir)
  let templates = 0
  let entries = 0

  const listed = new Map<string, ReadonlyArray<string>>()

  const namesIn = (folder: string): Effect.Effect<ReadonlyArray<string>, RenderError> =>
    Effect.gen(function* () {
      const known = listed.get(folder)
      if (known !== undefined) return known
      const names: string[] = []
      yield* fs.walk(folder).pipe(
        Stream.mapError(() => refused(`Runbooks could not read the files in ${folder}.`)),
        Stream.runForEach((entry) =>
          ++entries > MAX_ENTRIES
            ? Effect.fail(
                refused(
                  `The template and its dependencies hold more than ${MAX_ENTRIES} files and folders. Runbooks checks no more than that before rendering.`,
                ),
              )
            : Effect.sync(() => {
                names.push(entry.relativePath)
              }),
        ),
      )
      listed.set(folder, names)
      return names
    })

  const checkNames = (
    scope: Scope,
    values: Values,
    skipped: ReadonlyArray<string>,
    mayBeLeftOut: boolean,
  ): Effect.Effect<void, RenderError> =>
    Effect.gen(function* () {
      for (const written of yield* namesIn(scope.templateFolder)) {
        if (skipped.some((folder) => written.startsWith(`${folder}/`))) continue
        const of = `The name "${written}" in ${scope.templateFolder}`
        const name = filledName(written, (code) => textAt(values, code))
        if (name === undefined) {
          const examples =
            textAt(values, ".__each__") === undefined
              ? "{{ .Name }} or {{ .inputs.Name }}"
              : "{{ .Name }}, {{ .inputs.Name }} or {{ .__each__ }}"
          return yield* refused(
            `${of} is one Runbooks cannot check before rendering. ${
              unknownNumberIn(written, values) ??
              `A file's or folder's name may use only a value by name whose text Runbooks knows before rendering, such as ${examples}, with no trim marker: not one with no default, one a dependency's var_files may set, or one its type converts from text.`
            }`,
          )
        }
        const filled = holdsAction(written)
        if (filled && path.isAbsolute(name))
          return yield* refused(
            `${of} is filled in to an absolute path. A file's or folder's name must stay inside the output folder.`,
          )
        const problem = problemIn(name)
        if (problem !== undefined && !mayBeLeftOut)
          return yield* refused(
            `${of} gives a file or folder a name that ${problem}, so Windows reads it as something else.`,
          )
        if (filled && !(yield* fs.isContainedInReal(path.join(scope.outputFolder, name), root)))
          return yield* refused(
            `${of} is filled in to a path outside the output folder ${root}. A file's or folder's name must stay inside it.`,
          )
      }
    })

  const check = (scope: Scope, depth: number): Effect.Effect<void, RenderError> =>
    Effect.gen(function* () {
      const config = path.join(scope.templateFolder, "boilerplate.yml")
      if (!(yield* fs.exists(config))) return
      if (depth > MAX_DEPTH)
        return yield* refused(
          `${config} is ${MAX_DEPTH} dependencies deep. Runbooks stops there: a dependency may name itself.`,
        )
      if (++templates > MAX_TEMPLATES)
        return yield* refused(
          `The template renders more than ${MAX_TEMPLATES} templates, a dependency once for each for_each item. Runbooks checks no more than that before rendering.`,
        )
      const text = yield* fs
        .readFile(config)
        .pipe(Effect.mapError(() => refused(`Runbooks could not read ${config}.`)))
      const read = readConfigFile(text, depth === 0 ? "template" : "dependency")
      if (Result.isFailure(read)) {
        const [{ line, message }] = read.failure
        return yield* refused(`The YAML in ${config} isn't valid at line ${line}: ${message}`)
      }
      const fields = read.success
      const own = variablesOf(fields.variables)
      const values =
        scope.given === undefined ? undefined : valuesOf(scope.given, [...scope.declared, ...own])
      const skips = (fields.skip_files ?? []).length > 0
      yield* checkNames(
        scope,
        values,
        skippedFolders(fields.skip_files),
        scope.mayBeLeftOut || skips,
      )

      for (const dependency of fields.dependencies ?? []) {
        const of = `The dependency "${dependency.name}" in ${config}`
        const url = dependency["template-url"]
        const folder = dependency["output-folder"]
        const declared = variablesOf(dependency.variables)
        const mayBeLeftOut = scope.mayBeLeftOut || (dependency.skip ?? "") !== ""
        const items = itemsOf(dependency, values)
        if (typeof items === "string") return yield* refused(`${of}: ${items}.`)

        for (const each of items) {
          const fills = (code: string) =>
            code === "outputFolder"
              ? scope.outputFolder
              : code === "templateFolder"
                ? scope.templateFolder
                : code === ".__each__" && each !== undefined
                  ? each
                  : textAt(values, code)
          const into = filledName(folder, fills)
          if (into === undefined) {
            const byName = "a value by name whose text Runbooks knows before rendering"
            const may =
              fills(".__each__") === undefined
                ? `{{ outputFolder }}, {{ templateFolder }} and ${byName}, as {{ outputFolder }}/envs does`
                : `{{ outputFolder }}, {{ templateFolder }}, ${byName} and {{ .__each__ }}`
            return yield* refused(
              `${of} writes to "${folder}", which Runbooks cannot check before rendering. ${unknownNumberIn(folder, values) ?? `A dependency's output-folder may use only ${may}.`}`,
            )
          }
          const written = path.resolve(scope.outputFolder, into)
          if (!(yield* fs.isContainedInReal(written, root)))
            return yield* refused(
              `${of} writes to "${folder}", outside the output folder ${root}. A dependency's output-folder must stay inside it.`,
            )
          const problem = problemIn(path.relative(root, written))
          if (problem !== undefined && !mayBeLeftOut)
            return yield* refused(
              `${of} writes to "${folder}", where a folder's name ${problem}, so Windows reads it as something else.`,
            )

          const from = filledName(url, fills)
          if (from === undefined)
            return yield* refused(
              `${of} renders "${redactedUrl(url)}", which Runbooks cannot check before rendering. Keep the dependency in the runbook's folder, and name it by its path, as "../shared" or "{{ templateFolder }}/../shared".`,
            )
          if (!isLocal(from, scope.templateFolder))
            return yield* refused(
              `${of} renders "${redactedUrl(url)}", which the boilerplate CLI may fetch from elsewhere. Runbooks renders only local templates, whose dependencies it can check before rendering: write the template-url from {{ templateFolder }}, as "{{ templateFolder }}/shared", or as a relative path whose folder names hold no "." or ":", as "./shared".`,
            )
          const at = path.isAbsolute(from) ? from : `${scope.templateFolder}/${from}`
          if (!(yield* fs.isContainedInReal(at, top)))
            return yield* refused(
              readRoot === undefined
                ? `${of} renders "${redactedUrl(url)}", a folder outside the template's folder, which Runbooks didn't read, so the template can't render it. Keep the dependency inside the template's folder, as "{{ templateFolder }}/shared" or "./shared".`
                : `${of} renders "${redactedUrl(url)}", a folder outside the runbook's folder, which Runbooks didn't read, so the template can't render it. Keep the dependency in the runbook's folder, as "../shared" or "{{ templateFolder }}/../shared".`,
            )
          if (readRoot !== undefined && !(yield* fs.exists(at)))
            return yield* refused(
              `${of} renders "${redactedUrl(url)}", a folder Runbooks didn't read, so the template can't render it. Runbooks reads a dependency's folder when its template-url is a relative path, or one from {{ templateFolder }}, with no other value in it, as "../shared" or "{{ templateFolder }}/../shared".`,
            )
          yield* check(
            {
              templateFolder: path.resolve(scope.templateFolder, from),
              outputFolder: written,
              given: readsVarFiles(dependency)
                ? undefined
                : !inheritsValues(dependency)
                  ? {}
                  : values === undefined
                    ? undefined
                    : inherited(values, dependency.name, each),
              declared,
              mayBeLeftOut,
            },
            depth + 1,
          )
        }
      }
    })

  return Effect.andThen(
    checkEmpty(fs, outputDir),
    check(
      {
        templateFolder: template,
        outputFolder: root,
        given: variables,
        declared: [],
        mayBeLeftOut: false,
      },
      0,
    ),
  )
}
