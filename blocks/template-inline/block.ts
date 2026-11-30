/**
 * TemplateInline: a Go template written in the runbook, the last code
 * fence in the block's children, shown rendered under the file name
 * `outputPath` gives it. With `generateFile`, Generate writes that file.
 *
 * - The template is the runbook's own text, so trusting the runbook covers
 *   it; the block reads no file.
 * - Its preview (`preview` in the block contract): once the session is
 *   trusted, the engine renders it with the values the block reads, each
 *   as data and a sensitive one `<redacted>`, and again as they change.
 * - `generateFile` absent, `false` or `"false"`: a display block, the
 *   preview and nothing else.
 * - `generateFile` `true` or `"true"`: a task whose run, Generate, renders
 *   the template with the values it reads, a sensitive one in clear, and
 *   writes it at `outputPath` in the session's generated folder or, with
 *   `target="worktree"`, in the repository `repository` names, as a `File`
 *   event. A path that leaves that folder, as written, once filled or
 *   through a symbolic link, or that goes into a folder git reads as
 *   `.git`, fails the run. Only a run writes: neither an open, a resume
 *   nor a change of a value does.
 */
import { Effect, Redacted, Schema, Stream } from "effect"
import {
  BlockId,
  defineChooser,
  defineDisplay,
  defineTask,
  inlineCode,
  type Instruction,
  type InstructionView,
  PathOutsideRoot,
  type Preview,
  type TaskError,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
  type TaskReads,
  writtenTrue,
} from "@runbooks/blocks-core/contract"
import { templateText } from "@runbooks/blocks-core/form"
import { templateVariables, withoutValues } from "@runbooks/blocks-core/template"
import { joinedPath } from "@runbooks/core/domain/boilerplate/formSpec"
import { gitFolderPart, gitFolderPartReal } from "@runbooks/core/domain/git/git-folder"
import { fill, type FillSources } from "@runbooks/core/document/fill"
import { valueAt } from "@runbooks/core/document/valueTemplate"
import { hasUpPart, isAbsoluteAnywhere } from "@runbooks/core/relative-path"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem } from "@runbooks/core/services/FileSystem"

/** The file's name when `outputPath` gives none, as today's app names it. */
export const DEFAULT_FILE = "template.txt"

/**
 * What a path must be that `written` is not, as the path of the file in
 * its folder, or undefined: relative, with `/` between its folders, inside
 * the folder, into no folder git reads as `.git`, and ending in a name.
 * The `.git` part it names goes through `shown`: in a filled path, a value
 * may fill it.
 */
export function filePathProblem(
  written: string,
  shown: (part: string) => string = (part) => part,
): string | undefined {
  if (written === "") return "a file's path, such as config/app.yaml, not an empty one"
  if (isAbsoluteAnywhere(written))
    return "a path relative to the output folder, such as config/app.yaml, not an absolute one"
  if (written.includes("\\")) return "a path with `/` between its folders, such as config/app.yaml"
  if (hasUpPart(written)) return "a path inside the output folder, with no `..` in it"
  const git = gitFolderPart(written)
  if (git !== undefined)
    return `a path into no folder named ${shown(git)}, which git reads as a repository's own`
  const name = written.split("/").at(-1)
  if (name === "" || name === ".") return "a file's path, which ends in the file's name"
  return undefined
}

/** Whether `written` leaves its folder as written: absolute, up out of it, or into `.git`. */
const leaves = (written: string): boolean =>
  isAbsoluteAnywhere(written) || hasUpPart(written) || gitFolderPart(written) !== undefined

/** A value for every reference, to read the path a prop holds around its references. */
const ANY_VALUE: FillSources = { input: () => "x", output: () => "x" }

/**
 * `outputPath`: the file's path, which may read values and outputs as any
 * text a block shows does (the contract's Filling), and no other part of a
 * template. With a value in place of each reference it must be a path
 * `filePathProblem` takes; a run checks it again, filled.
 */
const OutputPath = Schema.String.check(
  Schema.makeFilter((written: string) => {
    const filled = fill(written, ANY_VALUE).value
    if (filled.includes("{{"))
      return "a path that reads values and outputs, such as {{ .inputs.Dir }}/app.yaml, and no other part of a template: Runbooks fills it in, it doesn't render it"
    const problem = filePathProblem(filled)
    return problem === undefined ? undefined : `${problem}`
  }),
).annotate({
  description:
    "The file's path, relative to the folder it is written in, such as `config.yaml` or `docs/account.hcl`: the name the block shows above the file and, with `generateFile`, where Generate writes it, making any folders it needs. It may read values and outputs, as `{{ .inputs.Dir }}/app.yaml` does, and no other part of a template. It must be relative, with `/` between its folders, no `..` part and no folder named `.git`, and end in a file's name: one that isn't is a configuration error, and one a value fills to leave its folder fails Generate.",
  default: DEFAULT_FILE,
})

/** What a `generateFile` that is neither true nor false is told, in either variant. */
const GENERATE_FILE_MESSAGE =
  "true or false, as generateFile={true} or generateFile=\"true\": whether the block writes a file is the author's to say, not a value's"

/** A prop of a block with no Generate: it says where Generate writes. */
const onlyWithGenerate = (prop: string) =>
  Schema.Unknown.check(
    Schema.makeFilter(
      () =>
        `\`${prop}\` says where Generate writes the file, and only a block with generateFile={true} has Generate`,
    ),
  )

/** Where Generate writes the file without `target`: the session's generated folder. */
const DEFAULT_TARGET = "generated"

const DisplayProps = Schema.Struct({
  /** The template: the text of the last code fence in its children. */
  template: Schema.String,
  outputPath: Schema.optionalKey(OutputPath),
  /** Absent, `false` or `"false"` makes the block this display (the chooser reads it as written). */
  generateFile: Schema.optionalKey(
    Schema.Literals([false, "false"]).annotate({
      message: GENERATE_FILE_MESSAGE,
      description:
        'Whether the block writes its file. Written as `generateFile`, `generateFile={true}` or `generateFile="true"`, the block is a step whose Generate writes it; absent, `{false}` or `"false"`, it only shows the file. Any other value, such as a `{{ }}` that reads one, is a configuration error: whether the block writes a file is the runbook\'s to say.',
      default: false,
    }),
  ),
  target: Schema.optionalKey(onlyWithGenerate("target")),
  repository: Schema.optionalKey(onlyWithGenerate("repository")),
})
export type DisplayProps = typeof DisplayProps.Type

const TaskProps = Schema.Struct({
  template: Schema.String,
  outputPath: Schema.optionalKey(OutputPath),
  /** `true` or `"true"`, which made the block this task. */
  generateFile: Schema.Literals([true, "true"]).annotate({ message: GENERATE_FILE_MESSAGE }),
  /** Where the file goes: the session's generated folder (the default), or a repository. */
  target: Schema.optionalKey(
    Schema.Literals(["generated", "worktree"]).annotate({
      description:
        'With `generateFile`, where Generate writes the file: `"generated"`, the session\'s generated folder, which the Files panel shows, or `"worktree"`, the repository `repository` names.',
      default: DEFAULT_TARGET,
    }),
  ),
  /** The block that makes the repository `target="worktree"` writes into. */
  repository: Schema.optionalKey(
    BlockId.annotate({
      description:
        'With `generateFile`: ID of a block that gives a repository, such as a GitClone, for `target="worktree"` to write into. Write it with `target="worktree"`, and only then: either without the other is a configuration error. The block can\'t run until that block is done.',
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
          'set `target="worktree"` to write into the repository `repository` names, or remove `repository`: the file goes to the generated folder',
      }
    return undefined
  }),
)
export type TaskProps = typeof TaskProps.Type

/**
 * The template the block renders: its code fence's text, and a line break
 * after it, as today's app took it from the code element MDX drew, so the
 * file ends in one, as a text file does.
 */
const templateOf = (p: DisplayProps | TaskProps): string => `${p.template}\n`

/** The file the block shows: its template, under `outputPath`'s name. */
const previewOf = (p: DisplayProps | TaskProps): Preview => ({
  file: p.outputPath ?? DEFAULT_FILE,
  template: templateOf(p),
})

/** `generateFile` absent or false: the preview alone. */
export const templateInlinePreview = defineDisplay({
  name: "TemplateInline",
  since: "0.1.0",
  class: "display",
  props: DisplayProps,
  children: { kind: "fence", prop: "template" },
  // In instruction mode, before trust, its view draws the template as written.
  asWritten: ["template"],
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  preview: previewOf,
})

const failed = (message: string) => new TaskFailed({ message })

/** What the file's path reads in a run: the values and outputs the run reads, each in clear. */
const runSources = (reads: TaskReads): FillSources => ({
  input: ([name, ...keys]) => {
    const held = name === undefined ? undefined : reads.values.get(name)
    const value = held === undefined ? undefined : valueAt(Redacted.value(held), keys)
    return value === undefined ? undefined : templateText(value)
  },
  output: (block, key) => {
    const value = reads.outputs.get(block)?.get(key)
    return value === undefined ? undefined : Redacted.value(value)
  },
})

/** The folder `file`, an absolute path written with `/`, is in. */
const parentOf = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/"

/**
 * Generate: the file's path, filled and checked as written, then the
 * template rendered strictly with the values the run reads, then the file
 * written once the path is checked as the write follows it.
 */
const generate = Effect.fnUntraced(function* (
  p: TaskProps,
  input: TaskInput<"output">,
): Effect.fn.Return<TaskEvent<never>, TaskError, FileSystem | BoilerplateRenderer> {
  const fs = yield* FileSystem
  const renderer = yield* BoilerplateRenderer
  const root = (p.target ?? DEFAULT_TARGET) === "worktree" ? "repository" : "generated"
  const into = input.paths.output
  const name = fill(p.outputPath ?? DEFAULT_FILE, runSources(input)).value
  // What a refusal says of the path: a value that fills it is the value,
  // shown redacted, as the run's values don't say which one is sensitive.
  const redacted = (text: string) => withoutValues(text, input.values, input.outputs)
  const shown = redacted(name)
  const problem = filePathProblem(name, redacted)
  if (problem !== undefined) {
    const message = `The file's path ${inlineCode(shown)} is not one Runbooks writes: it must be ${problem}.`
    return yield* leaves(name)
      ? new PathOutsideRoot({ root, path: shown, message })
      : failed(message)
  }
  const text = yield* renderer
    .renderFileStrict(templateOf(p), templateVariables(input.values, input.outputs))
    .pipe(
      Effect.mapError((error) =>
        failed(`The template could not be rendered: ${redacted(error.message)}`),
      ),
    )
  const to = joinedPath(into, name)
  if (!(yield* fs.isContainedInReal(to, into)))
    return yield* new PathOutsideRoot({
      root,
      path: shown,
      message: `The file ${shown} would be written outside the ${root} folder, through a symbolic link.`,
    })
  // A link a cloned repository holds into its own `.git`.
  const intoGit = yield* gitFolderPartReal(fs, to, into).pipe(
    Effect.catchTag("FileReadError", () =>
      Effect.fail(
        new PathOutsideRoot({
          root,
          path: shown,
          message: `Runbooks could not follow the symbolic links in the place of the file ${shown}.`,
        }),
      ),
    ),
  )
  // `intoGit` is the part the repository's own links lead to: a `.git` a
  // value fills is refused as written, above.
  if (intoGit !== undefined)
    return yield* new PathOutsideRoot({
      root,
      path: shown,
      message: `The file ${shown} would be written into ${intoGit}, which git reads as a repository's own folder.`,
    })
  const existed = yield* fs.exists(to)
  yield* Effect.andThen(fs.mkdir(parentOf(to), { recursive: true }), fs.writeFile(to, text)).pipe(
    Effect.mapError(() => failed(`Runbooks could not write ${shown}.`)),
  )
  return { _tag: "File", path: to, change: existed ? "modified" : "created" }
})

/**
 * What instruction mode shows in place of Generate: where to save the
 * file. When the session renders the preview, the frame draws the file
 * rendered above the instruction (the task's own view of it), as today's
 * app shows it there. When it doesn't, as before trust, the instruction
 * gives the template itself, to fill in, and the path as written.
 */
function instruction(p: TaskProps, _reads: TaskReads, view?: InstructionView): Instruction {
  const where = p.target === "worktree" ? "the repository" : "your generated files folder"
  return view?.previewed === true
    ? [{ kind: "text", markdown: `Save the file above in ${where}, at the path its bar shows.` }]
    : [
        {
          kind: "text",
          markdown: `Save the template's file, filled in, in ${where} at ${inlineCode(p.outputPath ?? DEFAULT_FILE)}:`,
        },
        { kind: "code", language: "text", code: p.template },
      ]
}

/** `generateFile` true: the preview, and Generate, which writes its file. */
export const templateInlineFile = defineTask({
  name: "TemplateInline",
  since: "0.1.0",
  class: "task",
  props: TaskProps,
  children: { kind: "fence", prop: "template" },
  references: { repository: "repository" },
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["files"],
  outputs: () => ({}),
  paths: (p) => ({
    output:
      p.target === "worktree"
        ? { root: "repository" as const, path: "." }
        : { root: "generated" as const, path: "." },
  }),
  run: (p, input) => Stream.fromEffect(generate(p, input)),
  instruction,
  labels: { run: "Generate", running: "Generating" },
  plugins: [],
  preview: previewOf,
})

/**
 * The tag: the task when `generateFile` is written true, as a bare prop,
 * `{true}` or `"true"`, and the display otherwise, whose props refuse a
 * `generateFile` that is not false, such as a template, at its line.
 */
export const templateInline = defineChooser({
  name: "TemplateInline",
  since: "0.1.0",
  variants: [templateInlinePreview, templateInlineFile],
  choose: (written) =>
    writtenTrue(written["generateFile"]) ? templateInlineFile : templateInlinePreview,
})
