/**
 * Template: a form whose fields are a boilerplate template's variables, and
 * a Generate that renders the template's files with the form's values.
 *
 * - `path` names the template's folder. The engine reads and hashes every
 *   file in it when the runbook opens, and in each folder in the runbook's
 *   folder a dependency renders from (`dependencyFolders`), beside the
 *   template's too, refused as `path` is; the form is its `boilerplate.yml`,
 *   or else its `boilerplate.yaml`, read by the shared boilerplate reader
 *   (`formSpec.ts`), as an Inputs block's `path` is. A folder with neither,
 *   or a malformed config, is a configuration error at `path`. So is a
 *   setting Boilerplate refuses in its `dependencies` or `skip_files`, or
 *   in a dependency's `boilerplate.yml` the runbook holds, at its line there.
 * - Its form is its own (`TaskBlock.fields`), and it provides `values`, so
 *   another block's `inputsId` may name it and read its fields. A variable
 *   a form its `inputsId` names has too is that form's, read-only
 *   (`TaskBlock.inheritsFields`).
 * - It renders (`renderOutput`) those files, the bytes the person trusted
 *   with each one's permission bits (`TaskReads.fileBytes`), never the
 *   folder on disk, with the values it reads (each form its
 *   `inputsId` names, then its own) and the outputs its files read
 *   (`{{ .outputs.<id>.<key> }}`, which the engine waits for), into a
 *   folder the engine gives it, never its output folder.
 * - A run, Generate the first time and Update after, writes the files the
 *   engine rendered into its output folder, the session's generated folder
 *   or, with `target="worktree"`, the repository `repository` names, and
 *   removes each file its run before wrote there that the template no
 *   longer renders, each as a `File` event (`writeRendered`). A file that
 *   would leave the folder through a symbolic link, or go into `.git`,
 *   fails the run.
 * - A render that takes over the command preview's time limit
 *   (`RENDER_TIME_LIMIT_MILLIS`) is stopped, its CLI with it, and fails the
 *   run, or shows as the next files' failure.
 * - Only a run writes: neither an open, a resume nor a change of a value
 *   does. Once it has run, the engine renders again as what it reads
 *   changes, and shows what Update would write, change and remove
 *   (`ShownView.nextFiles`); an Update the person clicks writes that.
 */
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
} from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { templateVariables, withoutValues } from "@runbooks/blocks-core/template"
import { boilerplateOptionsConfig } from "@runbooks/core/domain/boilerplate/boilerplateOptions"
import type { FileProblem } from "@runbooks/core/domain/boilerplate/config"
import {
  dependencyConfigs,
  dependencyFolders,
} from "@runbooks/core/domain/boilerplate/dependencies"
import {
  boilerplateFileIn,
  ignoredInFile,
  joinedPath,
  readBoilerplateFile,
  readConfigProblems,
} from "@runbooks/core/domain/boilerplate/formSpec"
import { shellQuote, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import {
  RENDER_TIME_LIMIT_MILLIS,
  renderTookTooLong,
} from "@runbooks/core/domain/files/renderTimeLimit"
import { writeRendered } from "@runbooks/core/domain/files/writeRendered"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"

/** Where the files go without `target`: the session's generated folder. */
const DEFAULT_TARGET = "generated"

const TemplateProps = Schema.Struct({
  /** The template's folder, in the runbook's folder. */
  path: RunbookPath.annotate({
    description:
      "The template's folder, relative to the runbook's folder, such as `templates/vpc`. It must hold a `boilerplate.yml`, or a `boilerplate.yaml`, which the form's fields come from. A folder with neither, a config with an error in it, or a `path` that names a file is a configuration error.",
  }),
  /** Where its files go: the session's generated folder (the default), or a repository. */
  target: Schema.optionalKey(
    Schema.Literals(["generated", "worktree"]).annotate({
      description:
        'Where the files go: `"generated"`, the session\'s generated folder, which the Files panel shows, or `"worktree"`, the repository `repository` names.',
      default: DEFAULT_TARGET,
    }),
  ),
  /** The block that makes the repository `target="worktree"` writes into. */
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

/**
 * Each file of the template's folder and of each dependency's
 * (`dependencyFolders`), by its path in the runbook's folder, so a
 * dependency's template-url leads where it does there: its bytes as read,
 * a binary file's whole, with its permission bits (`TaskReads.fileBytes`).
 * The CLI reads only a boilerplate.yml, so a template whose config is a
 * boilerplate.yaml gives it under that name. The CLI takes only a list of
 * strings as an enum's options, and the form has checked each value
 * against the options already, so a config with options from an output or
 * with labels is given with options it takes (`boilerplateOptionsConfig`).
 */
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

/** The mode of a config the block writes itself: the umask decides the rest, as for any file a run makes. */
const DEFAULT_MODE = 0o644

/** A problem in a file of the template's or of a dependency's, where a `PropError` places it. */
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

/** Each of `found` that `listed` doesn't hold, and once: the same place and message is the same problem. */
function unlisted(listed: ReadonlyArray<Located>, found: ReadonlyArray<Located>): Array<Located> {
  const key = ({ file, line, column, message }: Located) => `${file}:${line}:${column}:${message}`
  const seen = new Set(listed.map(key))
  return found.filter((problem) => {
    if (seen.has(key(problem))) return false
    seen.add(key(problem))
    return true
  })
}

/**
 * The form the template's config gives, or why there is none: each problem
 * in the form's reading of it, then each in what Boilerplate reads of it and
 * of each dependency's config the runbook holds that the form doesn't
 * report. A dependency whose config the runbook doesn't hold, such as one a
 * value in its `template-url` leads to, fails when the template renders
 * (`checkWrites`).
 */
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
  // What Boilerplate reads of the config and of each dependency's: the form reports some alike.
  const reader = [
    ...readConfigProblems(found.file, found.text, "template").map(located(found.file)),
    ...dependencyConfigs(p.path, files).flatMap(({ file, text }) =>
      readConfigProblems(file, text, "dependency").map(located(file)),
    ),
  ]
  // Each problem is an error of its own, at its place in the file, as an
  // Inputs block's.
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

/** The folder `file`, an absolute path written with `/`, is in. */
const parentOf = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/"

/** A private folder of the run's own, removed when the run ends, however it ends. */
const runFolder = (fs: FileSystemShape, prefix: string) =>
  Effect.acquireRelease(
    Effect.mapError(fs.mkdtemp(prefix), () =>
      failed("Runbooks could not make a folder to render the template in."),
    ),
    (folder) => Effect.ignore(fs.rm(folder, { recursive: true, force: true })),
  )

/**
 * Renders the template's texts, as the engine read them, copied into a
 * folder of the render's own, into `into`, the folder the engine gives it.
 */
const renderTemplate = (
  p: TemplateProps,
  reads: TaskReads,
  into: string,
): Effect.Effect<void, TaskError, FileSystem | BoilerplateRenderer> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const renderer = yield* BoilerplateRenderer
      // The runbook's files the block named, each at its path there: its template's and its
      // dependencies', byte for byte with its permission bits.
      const copy = yield* runFolder(fs, "runbooks-template-")
      for (const [file, read] of templateFiles(p, reads.files, reads.fileBytes)) {
        const at = joinedPath(copy, file)
        yield* Effect.andThen(
          fs.mkdir(parentOf(at), { recursive: true }),
          // The file's own bits, as the CLI keeps them: the umask clears what it does for any file a run makes.
          fs.writeFile(at, Buffer.from(read.bytes), { mode: read.mode }),
        ).pipe(Effect.mapError(() => failed(`Runbooks could not copy the template's ${file}.`)))
      }
      yield* renderer
        .renderTemplate(
          joinedPath(copy, p.path),
          into,
          templateVariables(reads.values, reads.outputs),
          copy,
        )
        .pipe(
          Effect.mapError((error) =>
            failed(
              `The template could not be rendered: ${withoutValues(error.message, reads.values, reads.outputs)}`,
            ),
          ),
          // Stopping the render ends the CLI it runs.
          Effect.timeoutOrElse({
            duration: RENDER_TIME_LIMIT_MILLIS,
            orElse: () => Effect.fail(renderTookTooLong()),
          }),
        )
    }),
  )

/**
 * Generate, and Update: writes the files the engine rendered
 * (`TaskInput.rendered`) into the output folder, and removes each its run
 * before wrote there that the template no longer renders.
 */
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
        shown: (path) => withoutValues(path, input.values, input.outputs),
      })

/**
 * Today's instruction: the boilerplate command that renders the same
 * files. A path or a variable's name that can't be pasted
 * (`unsafeShellWord`) gives way to a placeholder or is left out, and a
 * step says why.
 */
function instruction(p: TemplateProps, values: TaskValues): Instruction {
  const into = p.target === "worktree" ? "<repository folder>" : "./generated"
  const refused: Array<string> = []
  const pathWhy = unsafeShellWord(p.path)
  if (pathWhy !== undefined)
    refused.push(`The command leaves out path, as it can't be pasted: ${pathWhy}.`)
  const command = [
    `boilerplate --template-url ${shellQuote(pathWhy === undefined ? p.path : "<template path>")} --output-folder ${shellQuote(into)} --non-interactive --no-hooks --no-shell`,
    // Each value is redacted here, so the command names each one for the person to fill in.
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
  // A file at `path` is an error at session open (`templateForm`), so its settings are none.
  ignoredSettings: (p, texts) => (texts.has(p.path) ? [] : ignoredInFile(texts, p.path, "path")),
  // Today's app said "Template directory not found".
  runbookFileNoun: "template directory",
  provides: ["run", "values"],
  effects: ["files"],
  outputs: () => ({}),
  fields: templateForm,
  // A variable a form `inputsId` names has too is that form's, read-only.
  inheritsFields: true,
  paths: (p) => ({
    output:
      p.target === "worktree"
        ? { root: "repository" as const, path: "." }
        : { root: "generated" as const, path: "." },
  }),
  renderOutput: renderTemplate,
  run: write,
  instruction: (p, reads) => instruction(p, reads.values),
  // Today's Generate is a button of the kit's default size, where Clone and Create Pull Request are small.
  labels: {
    run: "Generate",
    running: "Generating",
    again: "Update",
    done: "Up to date",
    size: "default",
  },
})
