import path from "node:path"
import { Effect, Predicate, Result, Stream } from "effect"
import { readYamlData } from "@runbooks/core/document/yamlData"
import { OutputFolderNotEmptyError, RenderError } from "@runbooks/core/errors"
import type { FileSystemShape } from "@runbooks/core/services/FileSystem"

const MAX_DEPTH = 16

const MAX_TEMPLATES = 1_000

const MAX_ENTRIES = 10_000

const ACTION = /\{\{([^{}]*?)\}\}/g

const LOOKUP = /^(?:\.[A-Za-z_]\w*)+$/

/** go-getter v1.8.10 (boilerplate v0.17.1) may read a folder name with a . or : as remote. */
const LOCAL_PART = /^(?:\.\.?|[^.:]*)$/

/** boilerplate v0.17.1 skips a folder only for skip_files' name/**, not name, name/* or name/. */
const SKIPPED_FOLDER = /^(?:\.\/)?((?:[\w-]+\/)*[\w-]+)\/\*\*$/

const TEXT_TYPES: ReadonlySet<string> = new Set(["string", "enum"])

const UNKNOWN = Symbol("unknown")

type Values = Readonly<Record<string, unknown>> | undefined

interface Variable {
  readonly name: string
  readonly type: string
  readonly default: unknown
}

interface Scope {
  readonly templateFolder: string
  readonly outputFolder: string
  readonly given: Values
  readonly declared: ReadonlyArray<Variable>
}

/** A trim marker drops the white space beside its action: `.. {{- .Name }}` can render as `..`. */
function fill(text: string, fills: (code: string) => string | undefined): string | undefined {
  const filled = text.replace(
    ACTION,
    (written, code: string) => fills(code.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")) ?? written,
  )
  return filled.includes("{{") ? undefined : filled
}

function textAt(values: Values, code: string): string | undefined {
  if (values === undefined || !LOOKUP.test(code)) return undefined
  let at: unknown = values
  for (const key of code.slice(1).split(".")) {
    if (!Predicate.isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return typeof at === "string" ? at : undefined
}

/** boilerplate v0.17.1 takes a value given, else the dependency's default, else the config's. */
function valuesOf(given: Readonly<Record<string, unknown>>, declared: ReadonlyArray<Variable>) {
  const values: Record<string, unknown> = { ...given }
  for (const variable of declared)
    if (!Object.hasOwn(values, variable.name))
      values[variable.name] = variable.default === undefined ? UNKNOWN : variable.default
  for (const variable of declared)
    if (typeof values[variable.name] === "string" && !TEXT_TYPES.has(variable.type))
      values[variable.name] = UNKNOWN
  return values
}

function inherited(
  values: Readonly<Record<string, unknown>>,
  name: string | undefined,
  each: string | undefined,
): Readonly<Record<string, unknown>> {
  const given: Record<string, unknown> = { ...values }
  if (each !== undefined) given["__each__"] = each
  const prefix = `${name}.`
  if (name !== undefined)
    for (const key of Object.keys(values))
      if (key.startsWith(prefix)) given[key.slice(prefix.length)] = UNKNOWN
  return given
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

const URL_LEAD = /^(?:[A-Za-z0-9]+::)?(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/)?/

const redactedQuery = (query: string): string =>
  query
    .split("&")
    .map((part) =>
      part === "" ? part : part.includes("=") ? `${part.split("=")[0]}=<redacted>` : "<redacted>",
    )
    .join("&")

/** go-getter reads credentials in a URL's userinfo and query: sshkey, aws_access_key_secret. */
function redactedUrl(url: string): string {
  const lead = URL_LEAD.exec(url)?.[0] ?? ""
  const rest = url.slice(lead.length)
  const at = rest.lastIndexOf("@")
  const after = rest.slice(at + 1)
  const queryAt = rest.slice(0, Math.max(at, 0)).includes("?")
    ? 0
    : after.includes("?")
      ? after.indexOf("?") + 1
      : after.length
  return `${lead}${at < 0 ? "" : "<redacted>@"}${after.slice(0, queryAt)}${redactedQuery(after.slice(queryAt))}`
}

function variablesOf(list: unknown): ReadonlyArray<Variable> | string {
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) return "`variables` is not a list"
  const variables: Variable[] = []
  for (const item of list as ReadonlyArray<unknown>) {
    if (!Predicate.isObject(item) || typeof item["name"] !== "string")
      return "a variable in `variables` has no name"
    const type = item["type"]
    variables.push({
      name: item["name"],
      type: type === undefined ? "string" : typeof type === "string" ? type : "unknown",
      default: item["default"] ?? undefined,
    })
  }
  return variables
}

function skippedFolders(list: unknown): ReadonlyArray<string> {
  if (!Array.isArray(list)) return []
  return (list as ReadonlyArray<unknown>).flatMap((entry) => {
    if (!Predicate.isObject(entry) || Object.keys(entry).some((key) => key !== "path")) return []
    const folder =
      typeof entry["path"] === "string" ? SKIPPED_FOLDER.exec(entry["path"])?.[1] : undefined
    return folder === undefined ? [] : [folder]
  })
}

function itemsOf(
  dependency: Readonly<Record<string, unknown>>,
  values: Values,
): ReadonlyArray<string | undefined> | string {
  const list = dependency["for_each"]
  const reference = dependency["for_each_reference"]
  const items =
    list !== undefined
      ? list
      : typeof reference === "string" && values !== undefined && Object.hasOwn(values, reference)
        ? values[reference]
        : reference === undefined
          ? [undefined]
          : undefined
  if (
    !Array.isArray(items) ||
    !items.every((item) => item === undefined || typeof item === "string")
  )
    return "its for_each items are not a list of text Runbooks can read before rendering"
  return items as ReadonlyArray<string | undefined>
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

  const templated = new Map<string, ReadonlyArray<string>>()

  const namesIn = (folder: string): Effect.Effect<ReadonlyArray<string>, RenderError> =>
    Effect.gen(function* () {
      const known = templated.get(folder)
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
                if (entry.relativePath.includes("{{")) names.push(entry.relativePath)
              }),
        ),
      )
      templated.set(folder, names)
      return names
    })

  const checkNames = (
    scope: Scope,
    values: Values,
    skipped: ReadonlyArray<string>,
  ): Effect.Effect<void, RenderError> =>
    Effect.gen(function* () {
      for (const written of yield* namesIn(scope.templateFolder)) {
        if (skipped.some((folder) => written.startsWith(`${folder}/`))) continue
        const of = `The name "${written}" in ${scope.templateFolder}`
        const name = fill(written, (code) => textAt(values, code))
        if (name === undefined)
          return yield* refused(
            `${of} is one Runbooks cannot check before rendering. A file's or folder's name may use only a value by name whose text Runbooks knows before rendering, such as {{ .Name }}, {{ .inputs.Name }} or {{ .__each__ }}, with no trim marker: not one with no default, one a dependency's var_files may set, or one its type converts from text.`,
          )
        if (path.isAbsolute(name))
          return yield* refused(
            `${of} is filled in to an absolute path. A file's or folder's name must stay inside the output folder.`,
          )
        if (!(yield* fs.isContainedInReal(path.join(scope.outputFolder, name), root)))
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
      const parsed = readYamlData(text)
      if (Result.isFailure(parsed))
        return yield* refused(`${config} is not YAML Runbooks can read. ${parsed.failure}`)
      const fields = Predicate.isObject(parsed.success) ? parsed.success : {}
      const own = variablesOf(fields["variables"])
      if (typeof own === "string") return yield* refused(`${config}: ${own}.`)
      const values =
        scope.given === undefined ? undefined : valuesOf(scope.given, [...scope.declared, ...own])
      yield* checkNames(scope, values, skippedFolders(fields["skip_files"]))

      const dependencies = fields["dependencies"]
      if (dependencies === undefined || dependencies === null) return
      if (!Array.isArray(dependencies))
        return yield* refused(`${config}: \`dependencies\` is not a list.`)
      for (const entry of dependencies as ReadonlyArray<unknown>) {
        const dependency = Predicate.isObject(entry) ? entry : {}
        const name = typeof dependency["name"] === "string" ? dependency["name"] : undefined
        const of = `The dependency "${name ?? "(unnamed)"}" in ${config}`
        const url = dependency["template-url"]
        const folder = dependency["output-folder"]
        if (typeof url !== "string" || typeof folder !== "string")
          return yield* refused(`${of} needs a template-url and an output-folder.`)
        const declared = variablesOf(dependency["variables"])
        if (typeof declared === "string") return yield* refused(`${of}: ${declared}.`)
        const items = itemsOf(dependency, values)
        if (typeof items === "string") return yield* refused(`${of}: ${items}.`)
        const varFiles = dependency["var_files"]
        const readsVarFiles = !(
          varFiles === undefined ||
          varFiles === null ||
          (Array.isArray(varFiles) && varFiles.length === 0)
        )

        for (const each of items) {
          const fills = (code: string) =>
            code === "outputFolder"
              ? scope.outputFolder
              : code === "templateFolder"
                ? scope.templateFolder
                : code === ".__each__" && each !== undefined
                  ? each
                  : textAt(values, code)
          const into = fill(folder, fills)
          if (into === undefined)
            return yield* refused(
              `${of} writes to "${folder}", which Runbooks cannot check before rendering. A dependency's output-folder may use only {{ outputFolder }}, {{ templateFolder }}, a value by name and {{ .__each__ }}.`,
            )
          const written = path.resolve(scope.outputFolder, into)
          if (!(yield* fs.isContainedInReal(written, root)))
            return yield* refused(
              `${of} writes to "${folder}", outside the output folder ${root}. A dependency's output-folder must stay inside it.`,
            )

          const from = fill(url, fills)
          if (from === undefined)
            return yield* refused(
              `${of} renders "${redactedUrl(url)}", which Runbooks cannot check before rendering.`,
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
              given: readsVarFiles
                ? undefined
                : dependency["dont-inherit-variables"] === true
                  ? {}
                  : values === undefined
                    ? undefined
                    : inherited(values, name, each),
              declared,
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
      },
      0,
    ),
  )
}
