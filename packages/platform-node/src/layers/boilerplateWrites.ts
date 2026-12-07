/**
 * Where the boilerplate CLI writes, checked before it runs: a dependency's
 * `output-folder: ../x` escapes the output folder. The CLI
 * renders each dependency's `output-folder`, and each file's and folder's
 * path in a template, as a template, joins it to the output folder and
 * writes there, so a dependency, or a value that is a `../` path in a name,
 * could write anywhere the person can.
 *
 * Everything the CLI writes, for the template and each local dependency of
 * it (for each `for_each` item), must stay inside the output folder the
 * render was given, as written and through any symbolic link on the way.
 * The output folder must be empty or not there yet
 * (`OutputFolderNotEmptyError`): a link already in it, which no name in the
 * template says, could lead a plain name out (`link/f.txt` through `link`,
 * or `file.txt` onto the file a link of that name points to). In an empty
 * one, only a name that holds an action can leave it. A check cannot run
 * the CLI's templates, so each `output-folder` and `template-url`, and each
 * name that holds an action, is filled in exactly, with the values the CLI
 * renders that template with (`valuesOf`), from what it may use: a value by name
 * (`{{ .Name }}`, `{{ .inputs.Name }}`, `{{ .__each__ }}`), and in a config
 * `{{ outputFolder }}` and `{{ templateFolder }}`. A name in a folder the
 * template's `skip_files` skips is not written, so not checked. Anything
 * else is refused, with the reason, and so is a value the check cannot know,
 * a template-url the CLI may fetch, whose own dependencies cannot be read
 * before it is fetched, and one outside the template's folder, which
 * Runbooks did not read: the `<Template>` block renders from a copy of that
 * folder's files alone. A refusal quotes what the template says, never a
 * value, which may be sensitive, and a template-url with its userinfo and
 * each query value redacted (`redactedUrl`), where a credential may be.
 */
import path from "node:path"
import { Effect, Predicate, Result, Stream } from "effect"
import { readYamlData } from "@runbooks/core/document/yamlData"
import { OutputFolderNotEmptyError, RenderError } from "@runbooks/core/errors"
import type { FileSystemShape } from "@runbooks/core/services/FileSystem"

/** How deep dependencies of dependencies go before the check stops: a cycle, most likely. */
const MAX_DEPTH = 16

/** How many templates one check reads, a dependency once for each `for_each` item, before it stops. */
const MAX_TEMPLATES = 1_000

/** How many files and folders one check reads the names of, in all its templates, before it stops. */
const MAX_ENTRIES = 10_000

/** One template action, `{{ ... }}`, and its code. As in Go, it ends at the first `}}`. */
const ACTION = /\{\{([^{}]*?)\}\}/g

/** A value by name, or a map's entry in one: `.Name`, `.inputs.Name`. */
const LOOKUP = /^(?:\.[A-Za-z_]\w*)+$/

/**
 * A folder name in a template-url that no go-getter detector reads as
 * remote: `.`, `..`, or a name with no `.` or `:`. The CLI (v0.17.1,
 * go-getter v1.8.10) fetches more than `x::`, `scheme://` and `git@host:`:
 * `github.com/x/y`, `x.s3.amazonaws.com/y`, `../x.s3.amazonaws.com/y`, and a
 * path holding `www.googleapis.com/storage/` anywhere, absolute ones too.
 * Each detector needs a `.` or a `:` in a folder name.
 */
const LOCAL_PART = /^(?:\.\.?|[^.:]*)$/

/**
 * A `skip_files` path that skips a folder: its literal name, then `/**`, as
 * `parts/**` or `./parts/**`. Probed: the CLI writes no file under it, at any
 * depth, nor renders its name. The check reads no other form (`parts`,
 * `parts/*`, `parts/`, which the CLI does not skip by), and no entry with an
 * `if` or a `not_path`: their files are checked as if not skipped.
 */
const SKIPPED_FOLDER = /^(?:\.\/)?((?:[\w-]+\/)*[\w-]+)\/\*\*$/

/** The variable types whose text the CLI renders as given; it converts a text for any other. */
const TEXT_TYPES: ReadonlySet<string> = new Set(["string", "enum"])

/** A value the CLI renders a template with that the check cannot know before it runs. */
const UNKNOWN = Symbol("unknown")

/**
 * The values a template is rendered with, by name, or undefined when the
 * check can know none: a dependency's with var_files, which it does not
 * read, and those of what inherits them.
 */
type Values = Readonly<Record<string, unknown>> | undefined

/** A variable a template's config or a dependency entry declares, as far as the check reads it. */
interface Variable {
  readonly name: string
  /** Its `type`, `string` when it has none. */
  readonly type: string
  /** Its default, undefined when it has none. */
  readonly default: unknown
}

/** A template the CLI renders, and what it is given. */
interface Scope {
  readonly templateFolder: string
  readonly outputFolder: string
  /**
   * The values it is given before its variables' defaults: the render's at
   * the top, its parent's in a dependency that inherits them.
   */
  readonly given: Values
  /** The variables its dependency entry declares, which come before its own. */
  readonly declared: ReadonlyArray<Variable>
}

/**
 * `text` with each action filled in by `fills`, or undefined if any is
 * left: one `fills` cannot fill, or a value that holds an action, which
 * only the CLI can render. A trim marker, `{{- ` or ` -}}`, stays in the
 * code, so no fill reads it: it drops white space beside the action, which
 * can make `.. {{- .Name }}` a `..`.
 */
function fill(text: string, fills: (code: string) => string | undefined): string | undefined {
  const filled = text.replace(
    ACTION,
    (written, code: string) => fills(code.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")) ?? written,
  )
  return filled.includes("{{") ? undefined : filled
}

/** The text `code`, a value by name or a map's entry, reads in `values`, if the check knows it. */
function textAt(values: Values, code: string): string | undefined {
  if (values === undefined || !LOOKUP.test(code)) return undefined
  let at: unknown = values
  for (const key of code.slice(1).split(".")) {
    if (!Predicate.isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return typeof at === "string" ? at : undefined
}

/**
 * The values the CLI renders a template with (v0.17.1, probed): those it is
 * given, then for each variable its dependency entry or its config declares
 * that it is not given, the entry's default, else its own. A variable with
 * no default, and a text the variable's type converts, is UNKNOWN.
 */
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

/**
 * What a dependency named `name` that inherits is given: its parent's
 * values, its `for_each` item, and UNKNOWN for each variable a value named
 * `<name>.<variable>` sets in it, which the CLI takes from the var file only.
 */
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

/**
 * Whether the CLI reads `url`, filled in, as a local folder. The template's
 * own folder, which Runbooks chose, may hold any name; each folder name the
 * config adds may not hold a `.` or a `:`.
 */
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

/** A forced getter (`git::`) and a scheme (`https://`), which a quoted url keeps. */
const URL_LEAD = /^(?:[A-Za-z0-9]+::)?(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/)?/

/** `query`'s parameters, each value `<redacted>`: a part with no `=` is all value. */
const redactedQuery = (query: string): string =>
  query
    .split("&")
    .map((part) =>
      part === "" ? part : part.includes("=") ? `${part.split("=")[0]}=<redacted>` : "<redacted>",
    )
    .join("&")

/**
 * `url`, a template-url as written, as a refusal quotes it: everything
 * before its last `@` is `<redacted>@`, and after its first `?` each
 * parameter's value is `<redacted>`. A token may be the userinfo
 * (`x-access-token:…@`), and go-getter reads credentials from the query
 * (`sshkey`, `aws_access_key_secret`, a signed URL's signature). Where a `?`
 * comes before that `@`, all after the `@` is the query.
 */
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

/** The variables `list`, a config's or a dependency entry's `variables`, declares, or why it cannot be read. */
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

/** The folders a template's `skip_files` skips, as far as the check reads them. */
function skippedFolders(list: unknown): ReadonlyArray<string> {
  if (!Array.isArray(list)) return []
  return (list as ReadonlyArray<unknown>).flatMap((entry) => {
    if (!Predicate.isObject(entry) || Object.keys(entry).some((key) => key !== "path")) return []
    const folder =
      typeof entry["path"] === "string" ? SKIPPED_FOLDER.exec(entry["path"])?.[1] : undefined
    return folder === undefined ? [] : [folder]
  })
}

/** The items a dependency's `for_each` or `for_each_reference` gives, or none for one without. */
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

/** Fails unless `outputDir` is not there yet or is an empty folder. */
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

/**
 * Fails, before anything is written, if `outputDir` holds anything, or if
 * the boilerplate CLI, rendering the template at `templateDir` with
 * `variables` into `outputDir`, would write outside `outputDir`, fetch a
 * template, or render a dependency outside `readRoot` (the template's own
 * folder, unless given) or not there.
 */
export const checkWrites = (
  fs: FileSystemShape,
  templateDir: string,
  outputDir: string,
  variables: Readonly<Record<string, unknown>>,
  readRoot?: string,
): Effect.Effect<void, RenderError | OutputFolderNotEmptyError> => {
  const root = path.resolve(outputDir)
  const template = path.resolve(templateDir)
  /** The folder Runbooks read: no dependency renders from outside it. */
  const top = path.resolve(readRoot ?? templateDir)
  let templates = 0
  let entries = 0

  /** The names in each template folder that hold an action, by the folder, each walked once. */
  const templated = new Map<string, ReadonlyArray<string>>()

  /** The names in `folder` that hold an action: each file's and folder's path in it. */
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

  /**
   * Fails if a file's or folder's name in the template, filled in with
   * `values`, leaves the output folder. A name under one of `skipped` is not
   * written.
   */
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
        // The CLI joins the name to the output folder, `..` and all.
        if (!(yield* fs.isContainedInReal(path.join(scope.outputFolder, name), root)))
          return yield* refused(
            `${of} is filled in to a path outside the output folder ${root}. A file's or folder's name must stay inside it.`,
          )
      }
    })

  const check = (scope: Scope, depth: number): Effect.Effect<void, RenderError> =>
    Effect.gen(function* () {
      const config = path.join(scope.templateFolder, "boilerplate.yml")
      // A template with no config: the CLI renders nothing, and says why.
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
          // Contained as written (`..` applied first) and through every link on the way.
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
          // Inside the folder Runbooks read, with `..` read as the CLI joins it and
          // as the kernel does, and through every link on the way.
          const at = path.isAbsolute(from) ? from : `${scope.templateFolder}/${from}`
          if (!(yield* fs.isContainedInReal(at, top)))
            return yield* refused(
              readRoot === undefined
                ? `${of} renders "${redactedUrl(url)}", a folder outside the template's folder, which Runbooks didn't read, so the template can't render it. Keep the dependency inside the template's folder, as "{{ templateFolder }}/shared" or "./shared".`
                : `${of} renders "${redactedUrl(url)}", a folder outside the runbook's folder, which Runbooks didn't read, so the template can't render it. Keep the dependency in the runbook's folder, as "../shared" or "{{ templateFolder }}/../shared".`,
            )
          // The <Template> block's copy holds only the folders it named.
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
