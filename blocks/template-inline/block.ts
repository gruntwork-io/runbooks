import { Effect, Redacted, Result, Schema, Stream } from "effect"
import {
  BlockId,
  defineChooser,
  defineDisplay,
  defineTask,
  inlineCode,
  type Instruction,
  type InstructionView,
  type NameRead,
  PathOutsideRoot,
  type TaskError,
  TaskFailed,
  type TaskInput,
  type TaskReads,
  type ViewInput,
  type WrittenName,
  writtenTrue,
} from "@runbooks/blocks-core/contract"
import {
  templateVariables,
  viewTemplateVariables,
  withoutSensitiveValues,
} from "@runbooks/blocks-core/template"
import { cutText } from "@runbooks/core/cut-text"
import {
  markedInvisible,
  markedOneLineWithin,
  startMarkedWithin,
} from "@runbooks/core/document/invisible"
import { joinedPath } from "@runbooks/core/domain/boilerplate/formSpec"
import { renderTooLarge } from "@runbooks/core/domain/files/renderSize"
import { renderTookTooLong } from "@runbooks/core/domain/files/renderTimeLimit"
import { writeRendered } from "@runbooks/core/domain/files/writeRendered"
import { gitFolderPart } from "@runbooks/core/domain/git/git-folder"
import {
  fill,
  filledRead,
  fillText,
  type FilledText,
  type FillSources,
  NOT_DONE,
  viewFillSources,
} from "@runbooks/core/document/fill"
import {
  decidedRead,
  fillable,
  references,
  type Reference,
  SHOWN_POLICY,
  templateOf as filledTemplateOf,
  valueAt,
  writtenOf,
} from "@runbooks/core/document/valueTemplate"
import { LIMITS } from "@runbooks/core/protocol"
import { hasUpPart, isAbsoluteAnywhere } from "@runbooks/core/relative-path"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem } from "@runbooks/core/services/FileSystem"

export const DEFAULT_FILE = "template.txt"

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

const leaves = (written: string): boolean =>
  isAbsoluteAnywhere(written) || hasUpPart(written) || gitFolderPart(written) !== undefined

const ANY_VALUE: FillSources = { input: () => "x", output: () => "x" }

const OutputPath = Schema.String.check(
  Schema.makeFilter((written: string) => {
    if (!fillable(filledTemplateOf(written, SHOWN_POLICY)))
      return "a path that reads values and outputs, such as {{ .inputs.Dir }}/app.yaml, and no other part of a template: Runbooks fills it in, it doesn't render it"
    const problem = filePathProblem(fill(written, ANY_VALUE).value)
    return problem === undefined ? undefined : `${problem}`
  }),
).annotate({
  description:
    "The file's path, relative to the folder it is written in, such as `config.yaml` or `docs/account.hcl`: the name the block shows above the file and, with `generateFile`, where Generate writes it, making any folders it needs. It may read values and outputs, as `{{ .inputs.Dir }}/app.yaml` does, and no other part of a template. It must be relative, with `/` between its folders, no `..` part and no folder named `.git`, and end in a file's name: one that isn't is a configuration error, and one a value fills to leave its folder fails Generate.",
  default: DEFAULT_FILE,
})

const GENERATE_FILE_MESSAGE =
  "true or false, as generateFile={true} or generateFile=\"true\": whether the block writes a file is the author's to say, not a value's"

const onlyWithGenerate = (prop: string) =>
  Schema.Unknown.check(
    Schema.makeFilter(
      () =>
        `\`${prop}\` says where Generate writes the file, and only a block with generateFile={true} has Generate`,
    ),
  )

const DEFAULT_TARGET = "generated"

const DisplayProps = Schema.Struct({
  template: Schema.String,
  outputPath: Schema.optionalKey(OutputPath),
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
  generateFile: Schema.Literals([true, "true"]).annotate({ message: GENERATE_FILE_MESSAGE }),
  target: Schema.optionalKey(
    Schema.Literals(["generated", "worktree"]).annotate({
      description:
        'With `generateFile`, where Generate writes the file: `"generated"`, the session\'s generated folder, which the Files panel shows, or `"worktree"`, the repository `repository` names.',
      default: DEFAULT_TARGET,
    }),
  ),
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

const templateOf = (p: DisplayProps | TaskProps): string => `${p.template}\n`

export const MAX_PREVIEW_CHARS = 262_144
const MAX_FILE_CHARS = 4_096

const PreviewText = Schema.String.check(Schema.isMaxLength(MAX_PREVIEW_CHARS))

export const RenderedFile = Schema.Union([
  Schema.TaggedStruct("Rendered", {
    file: Schema.String,
    text: PreviewText,
    cut: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    raw: Schema.optionalKey(PreviewText),
  }),
  Schema.TaggedStruct("Failed", { file: Schema.String, message: PreviewText }),
  Schema.TaggedStruct("TookTooLong", { file: Schema.String }),
  Schema.TaggedStruct("TooLarge", { file: Schema.String }),
])
export type RenderedFile = typeof RenderedFile.Type

type Shown = { readonly text: string; readonly cut?: number; readonly raw?: string }

export function shownPreview<A>(text: string, length: number, dataOf: (shown: Shown) => A): A {
  const shownOf = (kept: string): Shown => {
    const shown = markedInvisible(kept)
    if (kept.length < length) return { text: shown, cut: length - kept.length }
    return shown === kept ? { text: shown } : { text: shown, raw: kept }
  }
  const start = startMarkedWithin(
    length <= MAX_PREVIEW_CHARS ? text : cutText(text, MAX_PREVIEW_CHARS),
    MAX_PREVIEW_CHARS,
    markedInvisible,
  )
  const asJson = (kept: string) => JSON.stringify(dataOf(shownOf(kept)))
  return dataOf(shownOf(startMarkedWithin(start, LIMITS.maxViewDataChars, asJson)))
}

export const renderFile = (
  p: DisplayProps | TaskProps,
  input: ViewInput,
): Effect.Effect<RenderedFile, never, BoilerplateRenderer> =>
  Effect.gen(function* () {
    const file = markedOneLineWithin(
      fill(p.outputPath ?? DEFAULT_FILE, viewFillSources(input)).value,
      MAX_FILE_CHARS,
    )
    const template = templateOf(p)
    if (template.length > MAX_PREVIEW_CHARS) return { _tag: "TooLarge", file } as const
    const renderer = yield* BoilerplateRenderer
    return yield* renderer
      .renderPreview(template, viewTemplateVariables(input), {
        timeLimitMillis: LIMITS.previewTimeLimitMillis,
        maxChars: MAX_PREVIEW_CHARS,
      })
      .pipe(
        Effect.map(({ text, length }) =>
          shownPreview<RenderedFile>(text, length, (shown) => ({
            _tag: "Rendered",
            file,
            ...shown,
          })),
        ),
        Effect.catch((error) =>
          Effect.succeed<RenderedFile>(
            error.tookTooLong === true
              ? { _tag: "TookTooLong", file }
              : shownPreview(error.message, error.message.length, ({ text }) => ({
                  _tag: "Failed",
                  file,
                  message: text,
                })),
          ),
        ),
      )
  })

const viewData = {
  schema: RenderedFile,
  does: "fill in a template from the runbook and show the result",
  filledTemplates: (p: DisplayProps | TaskProps) => [p.outputPath ?? DEFAULT_FILE],
  templates: (p: DisplayProps | TaskProps) => [templateOf(p)],
  read: renderFile,
}

export const templateInlinePreview = defineDisplay({
  name: "TemplateInline",
  since: "0.1.0",
  class: "display",
  props: DisplayProps,
  children: { kind: "fence", prop: "template" },
  asWritten: ["template"],
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  viewData,
})

const failed = (message: string) => new TaskFailed({ message })

const runSources = (reads: TaskReads): FillSources => ({
  input: ([name, ...keys], decides) => {
    if (name === undefined) return undefined
    const held = reads.values.get(name)
    const notDone = reads.notDone?.has(name) === true
    if (held === undefined) return notDone ? NOT_DONE : undefined
    return filledRead(
      decidedRead(valueAt(Redacted.value(held), keys), notDone ? "notDone" : "done", decides),
      "",
    )
  },
  output: (block, key, decides) => {
    const published = reads.outputs.get(block)
    const value = published?.get(key)
    return filledRead(
      decidedRead(
        value === undefined ? undefined : Redacted.value(value),
        published === undefined ? "notDone" : "done",
        decides,
      ),
      "",
    )
  },
})

const unreadMessage = (
  { absent, waited }: FilledText,
  redacted: (text: string) => string,
): string => {
  const named = (reads: ReadonlyArray<Reference>) =>
    reads.map((reference) => inlineCode(redacted(writtenOf(reference)))).join(", ")
  const parts = [
    ...(absent.length === 0 ? [] : [`${named(absent)}, which has no value`]),
    ...(waited.length === 0 ? [] : [`${named(waited)}, which is not done`]),
  ]
  return `The file's path reads ${parts.join(" and ")}.`
}

const writtenNames = (
  p: TaskProps,
): Result.Result<ReadonlyArray<WrittenName<TaskProps>>, never> => {
  const text = p.outputPath ?? DEFAULT_FILE
  const reads = references(filledTemplateOf(text, SHOWN_POLICY)).flatMap(
    ({ reference, asWritten }): NameRead[] => {
      if (asWritten) return []
      const written = writtenOf(reference)
      if (reference._tag === "Output") return [{ written, source: reference }]
      const [name] = reference.path
      return name === undefined ? [] : [{ written, source: { _tag: "Input", name } }]
    },
  )
  return Result.succeed(reads.length === 0 ? [] : [{ text, prop: "outputPath", reads }])
}

const parentOf = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/"

const rootOf = (p: TaskProps) =>
  (p.target ?? DEFAULT_TARGET) === "worktree" ? ("repository" as const) : ("generated" as const)

const RENDER_BOUNDS = {
  timeLimitMillis: LIMITS.previewTimeLimitMillis,
  maxChars: LIMITS.maxRenderedBytes,
}

const renderGenerated = Effect.fnUntraced(function* (
  p: TaskProps,
  reads: TaskReads,
  into: string,
): Effect.fn.Return<void, TaskError, FileSystem | BoilerplateRenderer> {
  const fs = yield* FileSystem
  const renderer = yield* BoilerplateRenderer
  const filled = fillText(p.outputPath ?? DEFAULT_FILE, runSources(reads), "inputs", "use")
  const redacted = (text: string) => withoutSensitiveValues(text, reads)
  if (filled.missing.length > 0) return yield* failed(unreadMessage(filled, redacted))
  const name = filled.value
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
          ? renderTookTooLong(RENDER_BOUNDS.timeLimitMillis)
          : failed(`The template could not be rendered: ${redacted(error.message)}`),
      ),
    )
  if (length > RENDER_BOUNDS.maxChars) return yield* renderTooLarge(length)
  const to = joinedPath(into, name)
  yield* Effect.andThen(fs.mkdir(parentOf(to), { recursive: true }), fs.writeFile(to, text)).pipe(
    Effect.mapError(() => failed(`Runbooks could not render ${shown}.`)),
  )
})

const write = (p: TaskProps, input: TaskInput<"output">) =>
  input.rendered === undefined
    ? Stream.fail(failed("Runbooks did not render the file before the run."))
    : writeRendered(input.rendered, input.paths.output, {
        root: rootOf(p),
        noun: "file",
        renderer: "the template",
        shown: (path) => withoutSensitiveValues(path, input),
      })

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
  filledByRunbooks: ["outputPath"],
  outputs: () => ({}),
  paths: (p) => ({
    output:
      p.target === "worktree"
        ? { root: "repository" as const, path: "." }
        : { root: "generated" as const, path: "." },
  }),
  writtenNames,
  renderOutput: renderGenerated,
  run: write,
  instruction,
  labels: { run: "Generate", running: "Generating", again: "Update" },
  viewData,
})

export const templateInline = defineChooser({
  name: "TemplateInline",
  since: "0.1.0",
  variants: [templateInlinePreview, templateInlineFile],
  choose: (written) =>
    writtenTrue(written["generateFile"]) ? templateInlineFile : templateInlinePreview,
})
