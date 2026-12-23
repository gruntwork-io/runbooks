import { Array as Arr, Effect, Result, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  type Instruction,
  PropError,
  type PropErrors,
  type RunbookFile,
  type RunbookFiles,
  RunbookPath,
  type RunbookTexts,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
  type TaskReads,
  type TaskValues,
  PermissionBits,
} from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { templateVariables, withoutSensitiveValues } from "@runbooks/blocks-core/template"
import { boilerplateOptionsConfig } from "@runbooks/core/domain/boilerplate/boilerplateOptions"
import {
  type FileProblem,
  nameOf,
  readConfigFile,
  typeOf,
} from "@runbooks/core/domain/boilerplate/config"
import {
  dependencyConfigs,
  dependencyFolders,
  dependencySources,
} from "@runbooks/core/domain/boilerplate/dependencies"
import { nameLookups } from "@runbooks/core/domain/boilerplate/nameLookups"
import {
  boilerplateFileIn,
  ignoredInFile,
  joinedPath,
  readBoilerplateFile,
  readConfigProblems,
} from "@runbooks/core/domain/boilerplate/formSpec"
import { shellQuote, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import {
  GENERATE_TIME_LIMIT_MILLIS,
  renderTookTooLong,
} from "@runbooks/core/domain/files/renderTimeLimit"
import { writeRendered } from "@runbooks/core/domain/files/writeRendered"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, temporaryFolder } from "@runbooks/core/services/FileSystem"

const DEFAULT_TARGET = "generated"

const TemplateProps = Schema.Struct({
  path: RunbookPath.annotate({
    description:
      "The template's folder, relative to the runbook's folder, such as `templates/vpc`. It must hold a `boilerplate.yml`, or a `boilerplate.yaml`, which the form's fields come from. A folder with neither, a config with an error in it, or a `path` that names a file is a configuration error.",
  }),
  target: Schema.optionalKey(
    Schema.Literals(["generated", "worktree"]).annotate({
      description:
        'Where the files go: `"generated"`, the session\'s generated folder, which the Files panel shows, or `"worktree"`, the repository `repository` names.',
      default: DEFAULT_TARGET,
    }),
  ),
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        'ID of a block that gives a repository, such as a GitClone, for `target="worktree"` to write into. Write it with `target="worktree"`, and only then: either without the other is a configuration error. The block can\'t run until that block is done, and if that block is done but made no repository, Generate fails and writes nothing.',
    }),
  ),
}).check(
  Schema.makeFilter((p) => {
    if (p.target === "worktree" && p.repository === undefined)
      return {
        path: ["repository"],
        issue:
          'name the block that clones or makes the repository in `repository`: `target="worktree"` writes into it',
      }
    if (p.target !== "worktree" && p.repository !== undefined)
      return {
        path: ["repository"],
        issue:
          'set `target="worktree"` to write into the repository `repository` names, or remove `repository`: the files go to the generated folder',
      }
    return undefined
  }),
)
export type TemplateProps = typeof TemplateProps.Type

const encoder = new TextEncoder()

/** The boilerplate CLI reads its config only from boilerplate.yml, never boilerplate.yaml. */
function templateFiles(
  p: TemplateProps,
  texts: RunbookTexts,
  files: RunbookFiles,
): ReadonlyMap<string, RunbookFile> {
  const all = new Map(files)
  const yml = joinedPath(p.path, "boilerplate.yml")
  const yamlAt = joinedPath(p.path, "boilerplate.yaml")
  const yaml = all.get(yamlAt)
  const renamed = yaml !== undefined && !all.has(yml)
  if (renamed) {
    all.delete(yamlAt)
    all.set(yml, yaml)
  }
  const config = texts.get(renamed ? yamlAt : yml)
  const taken = config === undefined ? undefined : boilerplateOptionsConfig(config)
  if (taken !== undefined) all.set(yml, { bytes: encoder.encode(taken), mode: DEFAULT_MODE })
  return all
}

const DEFAULT_MODE = PermissionBits.make(0o644)

interface Located extends FileProblem {
  readonly file: string
}

const located =
  (file: string) =>
  (problem: FileProblem): Located => ({ file, ...problem })

const propErrors = (problems: Arr.NonEmptyReadonlyArray<Located>): PropErrors =>
  Arr.map(
    problems,
    ({ file, line, column, message }) =>
      new PropError({ prop: "path", message, at: { file, line, column } }),
  )

function unlisted(listed: ReadonlyArray<Located>, found: ReadonlyArray<Located>): Array<Located> {
  const key = ({ file, line, column, message }: Located) => `${file}:${line}:${column}:${message}`
  const seen = new Set(listed.map(key))
  return found.filter((problem) => {
    if (seen.has(key(problem))) return false
    seen.add(key(problem))
    return true
  })
}

function templateForm(p: TemplateProps, files: RunbookTexts): Effect.Effect<FormSpec, PropErrors> {
  if (files.has(p.path))
    return Effect.fail([
      new PropError({
        prop: "path",
        message: `${p.path} is a file. \`path\` names the template's folder, which holds its boilerplate.yml and the files it renders.`,
      }),
    ])
  const found = boilerplateFileIn(files, p.path)
  if (found === undefined)
    return Effect.fail([
      new PropError({
        prop: "path",
        message: `There is no boilerplate.yml or boilerplate.yaml in ${p.path}.`,
      }),
    ])
  const read = readBoilerplateFile(found.file, found.text)
  const reader = [
    ...readConfigProblems(found.file, found.text, "template").map(located(found.file)),
    ...dependencyConfigs(p.path, files).flatMap(({ file, text }) =>
      readConfigProblems(file, text, "dependency").map(located(file)),
    ),
  ]
  return Result.match(read, {
    onFailure: (failure) => {
      const form = Arr.map(failure, located(found.file))
      return Effect.fail(propErrors(Arr.appendAll(form, unlisted(form, reader))))
    },
    onSuccess: ({ spec }) => {
      const more = unlisted([], reader)
      return Arr.isReadonlyArrayNonEmpty(more)
        ? Effect.fail(propErrors(more))
        : Effect.succeed(spec)
    },
  })
}

const failed = (message: string) => new TaskFailed({ message })

const parentOf = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/"

const DIGITS_ONLY = /^-?\d+$/

/** Boilerplate refuses a `float` variable's whole number as a JSON number, and parses it from text. */
function withFloatsAsText(
  variables: Record<string, unknown>,
  template: string,
  texts: RunbookTexts,
): Record<string, unknown> {
  const own = boilerplateFileIn(texts, template)
  const reads = [
    ...(own === undefined ? [] : [readConfigFile(own.text)]),
    ...dependencyConfigs(template, texts).map(({ text }) => readConfigFile(text, "dependency")),
  ]
  const floats = new Set(
    reads.flatMap((read) =>
      Result.isFailure(read)
        ? []
        : (read.success.variables ?? [])
            .filter((variable) => typeOf(variable) === "float")
            .map((variable) => nameOf(variable.name)),
    ),
  )
  return Object.fromEntries(
    Object.entries(variables).map(([name, value]) => [
      name,
      floats.has(name) && typeof value === "number" && DIGITS_ONLY.test(String(value))
        ? String(value)
        : value,
    ]),
  )
}

const renderTemplate = (
  p: TemplateProps,
  reads: TaskReads,
  into: string,
): Effect.Effect<void, TaskError, FileSystem | BoilerplateRenderer> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const renderer = yield* BoilerplateRenderer
      const copy = yield* temporaryFolder("runbooks-template-").pipe(
        Effect.mapError(() =>
          failed("Runbooks could not make a folder to render the template in."),
        ),
      )
      const inCopy = (file: string): Effect.Effect<string, TaskFailed> => {
        const place = reads.runbookFolder?.placeOf(file)
        return place === undefined
          ? Effect.fail(
              failed(
                `Runbooks could not copy the template's ${file}: it isn't in the runbook's folder.`,
              ),
            )
          : Effect.succeed(joinedPath(copy, place))
      }
      for (const [file, read] of templateFiles(p, reads.files, reads.fileBytes)) {
        const at = yield* inCopy(file)
        yield* Effect.andThen(
          fs.mkdir(parentOf(at), { recursive: true }),
          fs.writeFile(at, Buffer.from(read.bytes), { mode: read.mode }),
        ).pipe(Effect.mapError(() => failed(`Runbooks could not copy the template's ${file}.`)))
      }
      const config = yield* inCopy(joinedPath(p.path, "boilerplate.yml"))
      yield* renderer
        .renderTemplate(
          parentOf(config),
          into,
          withFloatsAsText(templateVariables(reads.values, reads.outputs), p.path, reads.files),
          copy,
        )
        .pipe(
          Effect.mapError((error) =>
            failed(
              `The template could not be rendered: ${withoutSensitiveValues(error.message, reads)}`,
            ),
          ),
          Effect.timeoutOrElse({
            duration: GENERATE_TIME_LIMIT_MILLIS,
            orElse: () => Effect.fail(renderTookTooLong(GENERATE_TIME_LIMIT_MILLIS)),
          }),
        )
    }),
  )

const write = (
  p: TemplateProps,
  input: TaskInput<"output">,
): Stream.Stream<TaskEvent<never>, TaskError, FileSystem> =>
  input.rendered === undefined
    ? Stream.fail(failed("Runbooks did not render the template before the run."))
    : writeRendered(input.rendered, input.paths.output, {
        root: (p.target ?? DEFAULT_TARGET) === "worktree" ? "repository" : "generated",
        noun: "template's file",
        renderer: "the template",
        shown: (path) => withoutSensitiveValues(path, input),
      })

function instruction(p: TemplateProps, values: TaskValues): Instruction {
  const into = p.target === "worktree" ? "<repository folder>" : "./generated"
  const refused: Array<string> = []
  const pathWhy = unsafeShellWord(p.path)
  if (pathWhy !== undefined)
    refused.push(`The command leaves out path, as it can't be pasted: ${pathWhy}.`)
  const command = [
    `boilerplate --template-url ${shellQuote(pathWhy === undefined ? p.path : "<template path>")} --output-folder ${shellQuote(into)} --non-interactive --no-hooks --no-shell`,
    ...Array.from(values.keys()).flatMap((name) => {
      const why = unsafeShellWord(name)
      if (why !== undefined)
        refused.push(`The command leaves out a variable, as its name can't be pasted: ${why}.`)
      return why === undefined ? [`--var ${shellQuote(`${name}=<${name}>`)}`] : []
    }),
  ].join(" \\\n  ")
  return [
    {
      kind: "text",
      markdown:
        "Fill in the variables, then run this command in your terminal, with each `<name>` replaced by that variable's value:",
    },
    { kind: "code", language: "bash", code: command },
    ...(refused.length === 0 ? [] : [{ kind: "text" as const, markdown: refused.join(" ") }]),
  ]
}

export const template = defineTask({
  name: "Template",
  since: "0.1.0",
  class: "task",
  props: TemplateProps,
  children: { kind: "none" },
  references: { repository: "repository" },
  runbookFiles: (p) => [p.path],
  runbookFilesFrom: (p, texts) => dependencyFolders(p.path, texts),
  sourceFolders: (p, texts) => dependencySources(p.path, texts),
  ignoredSettings: (p, texts) => (texts.has(p.path) ? [] : ignoredInFile(texts, p.path, "path")),
  runbookFileNoun: "template directory",
  provides: ["values"],
  effects: ["files"],
  outputs: () => ({}),
  fields: templateForm,
  inheritsFields: true,
  paths: (p) => ({
    output:
      p.target === "worktree"
        ? { root: "repository" as const, path: "." }
        : { root: "generated" as const, path: "." },
  }),
  writtenNames: (p, texts) =>
    nameLookups(p.path, texts).pipe(
      Result.map((names) => names.map((name) => ({ ...name, prop: "path" as const }))),
      Result.mapError((message) => new PropError({ prop: "path", message })),
    ),
  renderOutput: renderTemplate,
  run: write,
  instruction: (p, reads) => instruction(p, reads.values),
  labels: () => ({
    run: "Generate",
    running: "Generating",
    again: "Update",
    done: "Up to date",
    size: "default",
  }),
})
