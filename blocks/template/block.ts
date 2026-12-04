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
 *   or a malformed config, is a configuration error at `path`.
 * - Its form is its own (`TaskBlock.fields`), and it provides `values`, so
 *   another block's `inputsId` may name it and read its fields.
 * - A run renders those texts, the ones the person trusted, never the
 *   folder on disk, with the values it reads (each form its `inputsId`
 *   names, then its own) and the outputs its files read
 *   (`{{ .outputs.<id>.<key> }}`, which the engine waits for). It writes
 *   each file into its output folder, the session's generated folder or,
 *   with `target="worktree"`, the repository `repository` names, and
 *   reports each as a `File` event. A file that would leave the folder,
 *   as written or through a symbolic link, fails the run.
 * - Nothing renders before a click on Generate: a run happens only when a
 *   person or an agent runs the block, so neither an open nor a resume
 *   writes a file.
 */
import { Array as Arr, Effect, Result, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  type Instruction,
  PathOutsideRoot,
  PropError,
  type PropErrors,
  RunbookPath,
  type RunbookTexts,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
  type TaskValues,
} from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { templateVariables, withoutValues } from "@runbooks/blocks-core/template"
import { boilerplateOptionsConfig } from "@runbooks/core/domain/boilerplate/boilerplateOptions"
import { dependencyFolders } from "@runbooks/core/domain/boilerplate/dependencies"
import {
  boilerplateFileIn,
  ignoredInFile,
  joinedPath,
  readBoilerplateFile,
} from "@runbooks/core/domain/boilerplate/formSpec"
import { shellQuote, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import { gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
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

/**
 * Each file of the template's folder and of each dependency's
 * (`dependencyFolders`), by its path in the runbook's folder, so a
 * dependency's template-url leads where it does there. The CLI reads only a
 * boilerplate.yml, so a template whose config is a boilerplate.yaml gives it
 * under that name. The CLI takes only a list of strings as an enum's
 * options, and the form has checked each value against the options already,
 * so a config with options from an output or with labels is given with
 * options it takes (`boilerplateOptionsConfig`).
 */
function templateFiles(p: TemplateProps, files: RunbookTexts): ReadonlyMap<string, string> {
  const all = new Map(files)
  const yml = joinedPath(p.path, "boilerplate.yml")
  const yaml = all.get(joinedPath(p.path, "boilerplate.yaml"))
  if (yaml !== undefined && !all.has(yml)) {
    all.delete(joinedPath(p.path, "boilerplate.yaml"))
    all.set(yml, yaml)
  }
  const config = all.get(yml)
  const taken = config === undefined ? undefined : boilerplateOptionsConfig(config)
  if (taken !== undefined) all.set(yml, taken)
  return all
}

/** The form the template's config gives, or why there is none. */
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
  // Each problem is an error of its own, at its place in the file, as an
  // Inputs block's.
  return Result.isFailure(read)
    ? Effect.fail(
        Arr.map(
          read.failure,
          ({ line, column, message }) =>
            new PropError({ prop: "path", message, at: { file: found.file, line, column } }),
        ),
      )
    : Effect.succeed(read.success.spec)
}

const failed = (message: string) => new TaskFailed({ message })

/**
 * Writes each file the template rendered in `folder` into `into`, as a
 * `File` event with its change. A message or refusal names a file's path
 * as `shown` gives it: a value the path's name was filled with shows
 * redacted.
 */
const copyRendered = (
  fs: FileSystemShape,
  folder: string,
  into: string,
  root: "generated" | "repository",
  shown: (path: string) => string,
): Stream.Stream<TaskEvent<never>, TaskError> =>
  fs.walk(folder).pipe(
    Stream.mapError(() => failed("Runbooks could not read the files the template rendered.")),
    Stream.filter((entry) => !entry.isDirectory),
    Stream.mapEffect(
      Effect.fnUntraced(function* (entry): Effect.fn.Return<TaskEvent<never>, TaskError> {
        const name = shown(entry.relativePath)
        if (!entry.isFile)
          return {
            _tag: "Log",
            stream: "stderr",
            line: `Runbooks did not write ${name}: the template rendered a symbolic link.`,
          }
        const to = joinedPath(into, entry.relativePath)
        if (!(yield* fs.isContainedInReal(to, into)))
          return yield* new PathOutsideRoot({
            root,
            path: name,
            message: `The template's file ${name} would be written outside the ${root} folder, through a symbolic link.`,
          })
        // A file named into `.git`, or a link a cloned repository holds into its own.
        const intoGit = yield* gitFolderPartReal(fs, to, into).pipe(
          Effect.catchTag("FileReadError", () =>
            Effect.fail(
              new PathOutsideRoot({
                root,
                path: name,
                message: `Runbooks could not follow the symbolic links in the place of the template's file ${name}.`,
              }),
            ),
          ),
        )
        if (intoGit !== undefined)
          return yield* new PathOutsideRoot({
            root,
            path: name,
            message: `The template's file ${name} would be written into ${shown(intoGit)}, which git reads as a repository's own folder.`,
          })
        const existed = yield* fs.exists(to)
        yield* Effect.andThen(
          fs.mkdir(parentOf(to), { recursive: true }),
          fs.copyFile(entry.path, to),
        ).pipe(Effect.mapError(() => failed(`Runbooks could not write ${name}.`)))
        return { _tag: "File", path: to, change: existed ? "modified" : "created" }
      }),
    ),
  )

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
 * Renders the template's texts, as the engine read them, into a folder of
 * the run's own, then writes each file it rendered into the output folder.
 */
const render = (
  p: TemplateProps,
  input: TaskInput<"output">,
): Stream.Stream<TaskEvent<never>, TaskError, FileSystem | BoilerplateRenderer> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const renderer = yield* BoilerplateRenderer
      // The runbook's files the block named, each at its path there: its template's and its dependencies'.
      const copy = yield* runFolder(fs, "runbooks-template-")
      const rendered = yield* runFolder(fs, "runbooks-rendered-")
      for (const [file, text] of templateFiles(p, input.files)) {
        const at = joinedPath(copy, file)
        yield* Effect.andThen(
          fs.mkdir(parentOf(at), { recursive: true }),
          fs.writeFile(at, text),
        ).pipe(Effect.mapError(() => failed(`Runbooks could not copy the template's ${file}.`)))
      }
      yield* renderer
        .renderTemplate(
          joinedPath(copy, p.path),
          rendered,
          templateVariables(input.values, input.outputs),
          copy,
        )
        .pipe(
          Effect.mapError((error) =>
            failed(
              `The template could not be rendered: ${withoutValues(error.message, input.values, input.outputs)}`,
            ),
          ),
        )
      return copyRendered(
        fs,
        rendered,
        input.paths.output,
        (p.target ?? DEFAULT_TARGET) === "worktree" ? "repository" : "generated",
        (path) => withoutValues(path, input.values, input.outputs),
      )
    }),
  )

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
  paths: (p) => ({
    output:
      p.target === "worktree"
        ? { root: "repository" as const, path: "." }
        : { root: "generated" as const, path: "." },
  }),
  run: render,
  instruction: (p, reads) => instruction(p, reads.values),
  labels: { run: "Generate", running: "Generating" },
})
