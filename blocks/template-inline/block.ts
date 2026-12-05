/**
 * TemplateInline: a Go template written in the runbook, the last code
 * fence in the block's children, shown rendered under the file name
 * `outputPath` gives it. With `generateFile`, Generate writes that file.
 *
 * - The template is the runbook's own text, so trusting the runbook covers
 *   it; the block reads no file.
 * - The file rendered is its view data (`viewData` in the block contract):
 *   once the session is trusted, the engine reads it, which renders the
 *   template with the values the block reads, each as data and a sensitive
 *   one `<redacted>`, and again as they change. A template over
 *   `MAX_PREVIEW_CHARS` is not rendered, a text over it is cut where it
 *   says so, and a render that takes over the protocol's
 *   `previewTimeLimitMillis` is stopped.
 * - `generateFile` absent, `false` or `"false"`: a display block, the
 *   rendered file and nothing else.
 * - `generateFile` `true` or `"true"`: a task. It renders (`renderOutput`)
 *   the template with the values it reads, a sensitive one in clear, at
 *   `outputPath` in a folder the engine gives it. Its run, Generate the
 *   first time and Update after, writes that file into the session's
 *   generated folder or, with `target="worktree"`, the repository
 *   `repository` names, and removes the one its run before wrote when a
 *   value moved it, each as a `File` event (`writeRendered`). A path that
 *   leaves that folder, as written, once filled or through a symbolic
 *   link, or that goes into a folder git reads as `.git`, fails the run.
 * - Only a run writes: neither an open, a resume nor a change of a value
 *   does. Once it has run, the engine renders again as what it reads
 *   changes, and shows what Update would write, change and remove
 *   (`ShownView.nextFiles`); an Update the person clicks writes that.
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
  type TaskError,
  TaskFailed,
  type TaskInput,
  type TaskReads,
  type ViewInput,
  writtenTrue,
} from "@runbooks/blocks-core/contract"
import {
  templateVariables,
  viewTemplateVariables,
  withoutValues,
} from "@runbooks/blocks-core/template"
import { cutText } from "@runbooks/core/cut-text"
import {
  markedInvisible,
  markedOneLine,
  startMarkedWithin,
} from "@runbooks/core/document/invisible"
import { joinedPath } from "@runbooks/core/domain/boilerplate/formSpec"
import { renderTooLarge } from "@runbooks/core/domain/files/renderSize"
import {
  RENDER_TIME_LIMIT_MILLIS,
  renderTookTooLong,
} from "@runbooks/core/domain/files/renderTimeLimit"
import { writeRendered } from "@runbooks/core/domain/files/writeRendered"
import { gitFolderPart } from "@runbooks/core/domain/git/git-folder"
import { fill, type FillSources, viewFillSources } from "@runbooks/core/document/fill"
import { valueAt } from "@runbooks/core/document/valueTemplate"
import { LIMITS } from "@runbooks/core/protocol"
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
        'With `generateFile`: ID of a block that gives a repository, such as a GitClone, for `target="worktree"` to write into. Write it with `target="worktree"`, and only then: either without the other is a configuration error. The block can\'t run until that block is done, and if that block is done but made no repository, Generate fails and writes nothing.',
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

/**
 * The characters of the template it renders, and of the text it shows:
 * 256 KB, counted in characters as the protocol's bounds are. A longer
 * template is not rendered; a longer text is cut, saying so.
 */
export const MAX_PREVIEW_CHARS = 262_144

const PreviewText = Schema.String.check(Schema.isMaxLength(MAX_PREVIEW_CHARS))

/**
 * The file the block shows rendered (its view data), as the engine last
 * read it. `file` is its name, filled as the text a block shows is. A
 * sensitive value in either is `<redacted>`. Each invisible character in
 * the text, the name and a failure's message is marked (`[U+202E]`), as
 * a block's question is, for every client: none is drawn, so the file a
 * person reads is the file Generate writes, characters a reader doesn't
 * see among them. Only shown: Generate renders its own.
 */
export const RenderedFile = Schema.Union([
  /**
   * The text. One over `MAX_PREVIEW_CHARS` is cut there, and `cut` says how
   * many characters it left out.
   */
  Schema.TaggedStruct("Rendered", {
    file: Schema.String,
    text: PreviewText,
    cut: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    /**
     * The file's own text, for the window's Copy raw file, when it differs
     * from `text`: the file holds an invisible character, which `text`
     * marks. It is never drawn, and an agent is given it marked, as it is
     * every string of a block's view data. Absent for a text `cut` shows
     * part of, which has no Copy raw file, and for one with no invisible
     * character, which `text` is.
     */
    raw: Schema.optionalKey(PreviewText),
  }),
  /** The template could not be rendered: boilerplate's message, which holds no sensitive value. */
  Schema.TaggedStruct("Failed", { file: Schema.String, message: PreviewText }),
  /** The render took over `LIMITS.previewTimeLimitMillis`, and was stopped. */
  Schema.TaggedStruct("TookTooLong", { file: Schema.String }),
  /** The template is over `MAX_PREVIEW_CHARS`, so it is not rendered. */
  Schema.TaggedStruct("TooLarge", { file: Schema.String }),
])
export type RenderedFile = typeof RenderedFile.Type

/**
 * `text` as the block shows it: each invisible character marked
 * (`markedInvisible`), then cut to `MAX_PREVIEW_CHARS` with its marks,
 * never inside a character a surrogate pair makes or inside a mark, with
 * how many characters of a whole text of `length` it left out. A renderer
 * gives a text already cut to the bound, and its whole length. A text kept
 * whole that holds an invisible character gives its own text too (`raw`),
 * which Copy raw file copies.
 */
export function shownPreview(
  text: string,
  length: number = text.length,
): { readonly text: string; readonly cut?: number; readonly raw?: string } {
  const kept = startMarkedWithin(
    length <= MAX_PREVIEW_CHARS ? text : cutText(text, MAX_PREVIEW_CHARS),
    MAX_PREVIEW_CHARS,
    markedInvisible,
  )
  const shown = markedInvisible(kept)
  if (kept.length < length) return { text: shown, cut: length - kept.length }
  return shown === kept ? { text: shown } : { text: shown, raw: kept }
}

/**
 * Renders the block's file (its view data): its template, with what the
 * read gets, each value as data, under `outputPath`'s name filled. A
 * template over `MAX_PREVIEW_CHARS` is not rendered; the renderer cuts a
 * text over it and stops a render past `LIMITS.previewTimeLimitMillis`,
 * which shows as one that took too long. A failure is the renderer's
 * message, marked and cut as a text is (`shownPreview`), and the name is
 * marked as one line (`markedOneLine`).
 */
export const renderFile = (
  p: DisplayProps | TaskProps,
  input: ViewInput,
): Effect.Effect<RenderedFile, never, BoilerplateRenderer> =>
  Effect.gen(function* () {
    const file = markedOneLine(fill(p.outputPath ?? DEFAULT_FILE, viewFillSources(input)).value)
    const template = templateOf(p)
    if (template.length > MAX_PREVIEW_CHARS) return { _tag: "TooLarge", file } as const
    const renderer = yield* BoilerplateRenderer
    return yield* renderer
      .renderPreview(template, viewTemplateVariables(input), {
        timeLimitMillis: LIMITS.previewTimeLimitMillis,
        maxChars: MAX_PREVIEW_CHARS,
      })
      .pipe(
        Effect.map(({ text, length }): RenderedFile => ({
          _tag: "Rendered",
          file,
          ...shownPreview(text, length),
        })),
        Effect.catch((error) =>
          Effect.succeed<RenderedFile>(
            error.tookTooLong === true
              ? { _tag: "TookTooLong", file }
              : { _tag: "Failed", file, message: shownPreview(error.message).text },
          ),
        ),
      )
  })

/** What the block reads for its view: the file, rendered (`renderFile`). */
const viewData = {
  schema: RenderedFile,
  does: "render the file its template shows",
  templates: (p: DisplayProps | TaskProps) => [p.outputPath ?? DEFAULT_FILE, templateOf(p)],
  read: renderFile,
}

/** `generateFile` absent or false: the rendered file alone. */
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
  viewData,
})

const failed = (message: string) => new TaskFailed({ message })

/** What the file's path reads in a run: the values and outputs the run reads, each in clear. */
const runSources = (reads: TaskReads): FillSources => ({
  input: ([name, ...keys]) => {
    const held = name === undefined ? undefined : reads.values.get(name)
    return held === undefined ? undefined : valueAt(Redacted.value(held), keys)
  },
  output: (block, key) => {
    const value = reads.outputs.get(block)?.get(key)
    return value === undefined ? undefined : Redacted.value(value)
  },
})

/** The folder `file`, an absolute path written with `/`, is in. */
const parentOf = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/"

/** Where the file goes: the session's generated folder, or the repository. */
const rootOf = (p: TaskProps) =>
  (p.target ?? DEFAULT_TARGET) === "worktree" ? ("repository" as const) : ("generated" as const)

/**
 * A run's render: strict, as a preview's, stopped at the command preview's
 * time limit, timed once it has the renderer, and its text kept whole up to
 * the most a render gives (`LIMITS.maxRenderedBytes`): a longer one is
 * refused (`renderTooLarge`), by the whole length the renderer reports.
 */
const RENDER_BOUNDS = {
  timeLimitMillis: RENDER_TIME_LIMIT_MILLIS,
  maxChars: LIMITS.maxRenderedBytes,
}

/**
 * The file's render: its path, filled and checked as written, then the
 * template rendered strictly with the values it reads, within
 * `RENDER_BOUNDS`, written at that path in `into`, the folder the engine
 * gives it.
 */
const renderGenerated = Effect.fnUntraced(function* (
  p: TaskProps,
  reads: TaskReads,
  into: string,
): Effect.fn.Return<void, TaskError, FileSystem | BoilerplateRenderer> {
  const fs = yield* FileSystem
  const renderer = yield* BoilerplateRenderer
  const name = fill(p.outputPath ?? DEFAULT_FILE, runSources(reads)).value
  // What a refusal says of the path: a value that fills it is the value,
  // shown redacted, as the run's values don't say which one is sensitive.
  const redacted = (text: string) => withoutValues(text, reads.values, reads.outputs)
  const shown = redacted(name)
  const problem = filePathProblem(name, redacted)
  if (problem !== undefined) {
    const message = `The file's path ${inlineCode(shown)} is not one Runbooks writes: it must be ${problem}.`
    return yield* leaves(name)
      ? new PathOutsideRoot({ root: rootOf(p), path: shown, message })
      : failed(message)
  }
  const { text, length } = yield* renderer
    .renderPreview(templateOf(p), templateVariables(reads.values, reads.outputs), RENDER_BOUNDS)
    .pipe(
      Effect.mapError((error) =>
        error.tookTooLong === true
          ? renderTookTooLong()
          : failed(`The template could not be rendered: ${redacted(error.message)}`),
      ),
    )
  if (length > RENDER_BOUNDS.maxChars) return yield* renderTooLarge(length)
  const to = joinedPath(into, name)
  yield* Effect.andThen(fs.mkdir(parentOf(to), { recursive: true }), fs.writeFile(to, text)).pipe(
    Effect.mapError(() => failed(`Runbooks could not render ${shown}.`)),
  )
})

/**
 * Generate, and Update: writes the file the engine rendered
 * (`TaskInput.rendered`) into the output folder, once its place there is
 * checked as the write follows it, and removes the one its run before
 * wrote when a value moved it.
 */
const write = (p: TaskProps, input: TaskInput<"output">) =>
  input.rendered === undefined
    ? Stream.fail(failed("Runbooks did not render the file before the run."))
    : writeRendered(input.rendered, input.paths.output, {
        root: rootOf(p),
        noun: "file",
        renderer: "the template",
        shown: (path) => withoutValues(path, input.values, input.outputs),
      })

/**
 * What instruction mode shows in place of Generate: where to save the
 * file. When the session reads its view data, the frame draws the file
 * rendered above the instruction (the task's own view of it), as today's
 * app shows it there. When it doesn't, as before trust, the instruction
 * gives the template itself, to fill in, and the path as written.
 */
function instruction(p: TaskProps, _reads: TaskReads, view?: InstructionView): Instruction {
  const where = p.target === "worktree" ? "the repository" : "your generated files folder"
  return view?.viewDrawn === true
    ? [{ kind: "text", markdown: `Save the file above in ${where}, at the path its bar shows.` }]
    : [
        {
          kind: "text",
          markdown: `Save the template's file, filled in, in ${where} at ${inlineCode(p.outputPath ?? DEFAULT_FILE)}:`,
        },
        { kind: "code", language: "text", code: p.template },
      ]
}

/** `generateFile` true: the rendered file, and Generate, which writes its file. */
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
  renderOutput: renderGenerated,
  run: write,
  instruction,
  labels: { run: "Generate", running: "Generating", again: "Update" },
  viewData,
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
