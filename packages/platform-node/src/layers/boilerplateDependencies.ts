/**
 * Where a template's dependencies write, checked before the boilerplate CLI
 * runs (audit 2026-11-19, "a dependency's `output-folder: ../x` escapes the
 * output folder"). The CLI joins each dependency's `output-folder` to its
 * parent's, or takes it whole when it is absolute, and writes there, so a
 * dependency could write anywhere the person can.
 *
 * Each dependency, and each of theirs, must write inside the output folder
 * the render was given, as written and through any symbolic link in it. A
 * check cannot run the CLI's templates, so an `output-folder` or
 * `template-url` may use only what it can fill in exactly:
 * `{{ outputFolder }}`, `{{ templateFolder }}`, a value by name
 * (`{{ .Name }}`, in the template's own config, from the values the render
 * was given) and a `for_each` item (`{{ .__each__ }}`). Anything else is
 * refused, with the reason, and so is a template-url the CLI may fetch,
 * whose own dependencies cannot be read before it is fetched, or one outside
 * the template's folder, which Runbooks did not read: the `<Template>` block
 * renders from a copy of that folder's files alone.
 */
import path from "node:path"
import { Effect } from "effect"
import { parse } from "yaml"
import { RenderError } from "@runbooks/core/errors"
import type { FileSystemShape } from "@runbooks/core/services/FileSystem"

/** How deep dependencies of dependencies go before the check stops: a cycle, most likely. */
const MAX_DEPTH = 16

/** One template action, `{{ ... }}`, with its trim markers. */
const ACTION = /\{\{-?\s*([^{}]*?)\s*-?\}\}/g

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

/** What one template's config is filled in with. */
interface Scope {
  readonly templateFolder: string
  readonly outputFolder: string
  /** The values a `{{ .Name }}` may use: the render's, in the top template only. */
  readonly values: Readonly<Record<string, unknown>>
  /** This dependency's `for_each` item, if it has one. */
  readonly each?: string
}

/**
 * `text` with each action it can fill in filled in, or undefined if any is
 * left: an action, or a value that holds one, which only the CLI can render.
 */
function fill(text: string, scope: Scope): string | undefined {
  const filled = text.replace(ACTION, (written, inner: string) => {
    if (inner === "outputFolder") return scope.outputFolder
    if (inner === "templateFolder") return scope.templateFolder
    const name = /^\.(\w+)$/.exec(inner)?.[1]
    const value =
      name === "__each__"
        ? scope.each
        : name !== undefined && Object.hasOwn(scope.values, name)
          ? scope.values[name]
          : undefined
    return typeof value === "string" ? value : written
  })
  return filled.includes("{{") ? undefined : filled
}

const refused = (message: string) => new RenderError({ message })

/** The items a dependency's `for_each` or `for_each_reference` gives, or none for one without. */
function itemsOf(
  dependency: Readonly<Record<string, unknown>>,
  scope: Scope,
): ReadonlyArray<string | undefined> | string {
  const list = dependency["for_each"]
  const reference = dependency["for_each_reference"]
  const items =
    list !== undefined
      ? list
      : typeof reference === "string" && Object.hasOwn(scope.values, reference)
        ? scope.values[reference]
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

/**
 * Fails, before anything is written, if a dependency of the template at
 * `templateDir`, or one of theirs, would write outside `outputDir`.
 */
export const checkDependencies = (
  fs: FileSystemShape,
  templateDir: string,
  outputDir: string,
  values: Readonly<Record<string, unknown>>,
): Effect.Effect<void, RenderError> => {
  const root = path.resolve(outputDir)
  const top = path.resolve(templateDir)
  const seen = new Set<string>()

  const check = (scope: Scope, depth: number): Effect.Effect<void, RenderError> =>
    Effect.gen(function* () {
      const config = path.join(scope.templateFolder, "boilerplate.yml")
      // A template with no config has no dependencies; the CLI says what else is wrong.
      if (seen.has(config) || !(yield* fs.exists(config))) return
      seen.add(config)
      if (depth > MAX_DEPTH)
        return yield* refused(
          `${config} is ${MAX_DEPTH} dependencies deep. Runbooks stops there: a dependency may name itself.`,
        )
      const text = yield* fs
        .readFile(config)
        .pipe(Effect.mapError(() => refused(`Runbooks could not read ${config}.`)))
      const parsed: unknown = yield* Effect.try({
        try: () => parse(text) as unknown,
        catch: () => refused(`${config} is not YAML Runbooks can read.`),
      })
      const dependencies =
        typeof parsed === "object" && parsed !== null && "dependencies" in parsed
          ? parsed.dependencies
          : undefined
      if (dependencies === undefined || dependencies === null) return
      if (!Array.isArray(dependencies))
        return yield* refused(`${config}: \`dependencies\` is not a list.`)

      for (const entry of dependencies as ReadonlyArray<unknown>) {
        const dependency = (typeof entry === "object" && entry !== null ? entry : {}) as Readonly<
          Record<string, unknown>
        >
        const name = typeof dependency["name"] === "string" ? dependency["name"] : "(unnamed)"
        const of = `The dependency "${name}" in ${config}`
        const url = dependency["template-url"]
        const folder = dependency["output-folder"]
        if (typeof url !== "string" || typeof folder !== "string")
          return yield* refused(`${of} needs a template-url and an output-folder.`)
        const items = itemsOf(dependency, scope)
        if (typeof items === "string") return yield* refused(`${of}: ${items}.`)

        for (const each of items) {
          const item: Scope = each === undefined ? scope : { ...scope, each }
          const into = fill(folder, item)
          if (into === undefined)
            return yield* refused(
              `${of} writes to "${folder}", which Runbooks cannot check before rendering. A dependency's output-folder may use only {{ outputFolder }}, {{ templateFolder }}, a value by name and {{ .__each__ }}.`,
            )
          // Contained as written (`..` applied first) and through every link on the way.
          const written = path.resolve(scope.outputFolder, into)
          if (!(yield* fs.isContainedInReal(written, root)))
            return yield* refused(
              `${of} writes to ${written}, outside the output folder ${root}. A dependency's output-folder must stay inside it.`,
            )

          const from = fill(url, item)
          if (from === undefined)
            return yield* refused(
              `${of} renders "${url}", which Runbooks cannot check before rendering.`,
            )
          if (!isLocal(from, scope.templateFolder))
            return yield* refused(
              `${of} renders "${url}", which the boilerplate CLI may fetch from elsewhere. Runbooks renders only local templates, whose dependencies it can check before rendering: write the template-url from {{ templateFolder }}, as "{{ templateFolder }}/shared", or as a relative path whose folder names hold no "." or ":", as "./shared".`,
            )
          // Inside the template's folder, with `..` read as the CLI joins it and
          // as the kernel does, and through every link on the way.
          if (
            !(yield* fs.isContainedInReal(
              path.isAbsolute(from) ? from : `${scope.templateFolder}/${from}`,
              top,
            ))
          )
            return yield* refused(
              `${of} renders "${url}", a folder outside the template's folder, which Runbooks didn't read, so the template can't render it. Keep the dependency inside the template's folder, as "{{ templateFolder }}/shared" or "./shared".`,
            )
          // A dependency's config is filled in with its own variables, which
          // the check does not resolve, so a value by name stops at the top.
          yield* check(
            {
              templateFolder: path.resolve(scope.templateFolder, from),
              outputFolder: written,
              values: {},
            },
            depth + 1,
          )
        }
      }
    })

  return check({ templateFolder: top, outputFolder: root, values }, 0)
}
