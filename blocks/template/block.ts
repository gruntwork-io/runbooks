/**
 * Template: a form whose fields are a boilerplate template's variables, and
 * a Generate that renders the template's files with the form's values.
 *
 * - `path` names the template's folder. The engine reads and hashes every
 *   file in it when the runbook opens; the form is its `boilerplate.yml`,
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
import { Effect, Predicate, Redacted, Result, Schema, Stream } from "effect"
import {
  BlockId,
  defineTask,
  type Instruction,
  PathOutsideRoot,
  PropError,
  RunbookPath,
  type RunbookTexts,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
  type TaskValues,
  type BlockOutputs,
} from "@runbooks/blocks-core/contract"
import type { FieldValue, FormSpec } from "@runbooks/blocks-core/form"
import {
  boilerplateFileIn,
  joinedPath,
  readBoilerplateFile,
} from "@runbooks/core/domain/boilerplate/formSpec"
import { shellQuote } from "@runbooks/core/domain/exec/blockEnv"
import { gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"

const TemplateProps = Schema.Struct({
  /** The template's folder, in the runbook's folder. */
  path: RunbookPath,
  /** Where its files go: the session's generated folder (the default), or a repository. */
  target: Schema.optionalKey(Schema.Literals(["generated", "worktree"])),
  /** The block that makes the repository `target="worktree"` writes into. */
  repository: Schema.optionalKey(BlockId),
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
 * Each file of the template's folder, by its path in the folder. The CLI
 * reads only a boilerplate.yml, so a folder whose config is a
 * boilerplate.yaml gives it under that name.
 */
function templateFiles(p: TemplateProps, files: RunbookTexts): ReadonlyMap<string, string> {
  const prefix = `${p.path}/`
  const inFolder = new Map(
    Array.from(files)
      .filter(([file]) => file.startsWith(prefix))
      .map(([file, text]) => [file.slice(prefix.length), text]),
  )
  const yaml = inFolder.get("boilerplate.yaml")
  if (yaml !== undefined && !inFolder.has("boilerplate.yml")) {
    inFolder.delete("boilerplate.yaml")
    inFolder.set("boilerplate.yml", yaml)
  }
  return inFolder
}

/** The form the template's config gives, or why there is none. */
function templateForm(p: TemplateProps, files: RunbookTexts): Effect.Effect<FormSpec, PropError> {
  if (files.has(p.path))
    return Effect.fail(
      new PropError({
        prop: "path",
        message: `${p.path} is a file. \`path\` names the template's folder, which holds its boilerplate.yml and the files it renders.`,
      }),
    )
  const found = boilerplateFileIn(files, p.path)
  if (found === undefined)
    return Effect.fail(
      new PropError({
        prop: "path",
        message: `There is no boilerplate.yml or boilerplate.yaml in ${p.path}.`,
      }),
    )
  const read = readBoilerplateFile(found.file, found.text)
  // One error, each problem a sentence of it with its line, as an Inputs block's.
  return Result.isFailure(read)
    ? Effect.fail(new PropError({ prop: "path", message: read.failure.join(" ") }))
    : Effect.succeed(read.success)
}

/**
 * What the template reads: each value at the top level and under `inputs`,
 * and each output under `outputs`, by block and key, as today's app gives
 * them. A value named `inputs` or `outputs` is only under `inputs`, so it
 * cannot hide either. A template writes files, so it gets every value,
 * a sensitive one too; the renderer gives each to the CLI as text, never as
 * a template.
 */
export function templateVariables(
  values: TaskValues,
  outputs: BlockOutputs,
): Record<string, unknown> {
  const inputs: Record<string, FieldValue> = {}
  for (const [name, value] of values) inputs[name] = Redacted.value(value)
  const read: Record<string, Record<string, string>> = {}
  for (const [block, keys] of outputs)
    read[block] = Object.fromEntries(
      Array.from(keys, ([key, value]) => [key, Redacted.value(value)]),
    )
  // `inputs` and `outputs` last, so a value of either name is only under `inputs`.
  return { ...inputs, inputs, outputs: read }
}

const failed = (message: string) => new TaskFailed({ message })

/** Each text in `value` as the CLI prints it: a map's keys too, a number's and a bool's. */
const textsOf = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : typeof value === "number" || typeof value === "boolean"
      ? [String(value)]
      : Array.isArray(value)
        ? value.flatMap(textsOf)
        : Predicate.isObject(value)
          ? Object.entries(value).flatMap(([key, item]) => [key, ...textsOf(item)])
          : []

/** Go's escape for each rune strconv.Quote writes as one. */
const GO_ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\u0007": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
}

/** A rune Go's strconv.IsPrint says is not printable: other than a letter, mark, number, punctuation, symbol or ASCII space. */
const UNPRINTABLE = /^(?! )[\p{C}\p{Z}]$/u

/** `text` as Go's strconv.Quote writes it, inside the quotes: as strconv's errors quote a value (`parsing "…"`). */
const goQuoted = (text: string): string =>
  Array.from(text, (rune) => {
    const escape = GO_ESCAPES[rune]
    if (escape !== undefined) return escape
    if (!UNPRINTABLE.test(rune)) return rune
    const code = rune.codePointAt(0) ?? 0
    const [mark, width] = code < 0x80 ? ["x", 2] : code <= 0xffff ? ["u", 4] : ["U", 8]
    return `\\${mark}${code.toString(16).padStart(width, "0")}`
  }).join("")

/**
 * `message` with each text of each value and output the run gave the
 * renderer replaced by `<redacted>`, as written and as Go quotes it. Every
 * one, a sensitive one or not: the run's values don't say which is which.
 * Where two overlap, or one holds another, all of both is replaced.
 */
function withoutValues(message: string, values: TaskValues, outputs: BlockOutputs): string {
  const given = [
    ...Array.from(values.values(), (value) => textsOf(Redacted.value(value))),
    ...Array.from(outputs.values(), (keys) => Array.from(keys.values(), Redacted.value)),
  ].flat()
  const covered = Array.from({ length: message.length }, () => false)
  for (const text of new Set(given.flatMap((value) => [value, goQuoted(value)])))
    if (text.length > 0)
      for (let at = message.indexOf(text); at >= 0; at = message.indexOf(text, at + 1))
        covered.fill(true, at, at + text.length)
  let redacted = ""
  for (let at = 0; at < message.length; at++)
    if (covered[at] !== true) redacted += message[at]
    else if (covered[at - 1] !== true) redacted += "<redacted>"
  return redacted
}

/** Writes each file the template rendered in `folder` into `into`, as a `File` event with its change. */
const copyRendered = (
  fs: FileSystemShape,
  folder: string,
  into: string,
  root: "generated" | "repository",
): Stream.Stream<TaskEvent<never>, TaskError> =>
  fs.walk(folder).pipe(
    Stream.mapError(() => failed("Runbooks could not read the files the template rendered.")),
    Stream.filter((entry) => !entry.isDirectory),
    Stream.mapEffect(
      Effect.fnUntraced(function* (entry): Effect.fn.Return<TaskEvent<never>, TaskError> {
        if (!entry.isFile)
          return {
            _tag: "Log",
            stream: "stderr",
            line: `Runbooks did not write ${entry.relativePath}: the template rendered a symbolic link.`,
          }
        const to = joinedPath(into, entry.relativePath)
        if (!(yield* fs.isContainedInReal(to, into)))
          return yield* new PathOutsideRoot({
            root,
            path: entry.relativePath,
            message: `The template's file ${entry.relativePath} would be written outside the ${root} folder, through a symbolic link.`,
          })
        // A file named into `.git`, or a link a cloned repository holds into its own.
        const intoGit = yield* gitFolderPartReal(fs, to, into).pipe(
          Effect.catchTag("FileReadError", () =>
            Effect.fail(
              new PathOutsideRoot({
                root,
                path: entry.relativePath,
                message: `Runbooks could not follow the symbolic links in the place of the template's file ${entry.relativePath}.`,
              }),
            ),
          ),
        )
        if (intoGit !== undefined)
          return yield* new PathOutsideRoot({
            root,
            path: entry.relativePath,
            message: `The template's file ${entry.relativePath} would be written into ${intoGit}, which git reads as a repository's own folder.`,
          })
        const existed = yield* fs.exists(to)
        yield* Effect.andThen(
          fs.mkdir(parentOf(to), { recursive: true }),
          fs.copyFile(entry.path, to),
        ).pipe(Effect.mapError(() => failed(`Runbooks could not write ${entry.relativePath}.`)))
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
      const template = yield* runFolder(fs, "runbooks-template-")
      const rendered = yield* runFolder(fs, "runbooks-rendered-")
      for (const [file, text] of templateFiles(p, input.files)) {
        const at = joinedPath(template, file)
        yield* Effect.andThen(
          fs.mkdir(parentOf(at), { recursive: true }),
          fs.writeFile(at, text),
        ).pipe(Effect.mapError(() => failed(`Runbooks could not copy the template's ${file}.`)))
      }
      yield* renderer
        .renderTemplate(template, rendered, templateVariables(input.values, input.outputs))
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
        p.target === "worktree" ? "repository" : "generated",
      )
    }),
  )

/** Today's instruction: the boilerplate command that renders the same files. */
function instruction(p: TemplateProps, values: TaskValues): Instruction {
  const into = p.target === "worktree" ? "<repository folder>" : "./generated"
  const command = [
    `boilerplate --template-url ${shellQuote(p.path)} --output-folder ${shellQuote(into)} --non-interactive --no-hooks --no-shell`,
    // Each value is redacted here, so the command names each one for the person to fill in.
    ...Array.from(values.keys(), (name) => `--var ${shellQuote(`${name}=<${name}>`)}`),
  ].join(" \\\n  ")
  return [
    {
      kind: "text",
      markdown:
        "Fill in the variables, then run this command in your terminal, with each `<name>` replaced by that variable's value:",
    },
    { kind: "code", language: "bash", code: command },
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
  plugins: [],
})
