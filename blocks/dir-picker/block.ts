/**
 * DirPicker: a form that gives the runbook one folder, as a path relative to
 * a root: `rootDir`, a folder in the runbook's folder, or the repository the
 * block `gitCloneId` names makes.
 *
 * - Its one field, `path`, is required, and its output `PATH` is that field
 *   (`FormOutputDecl`): published while the form is done, so a reader of
 *   `{{ .outputs.<id>.PATH }}` waits until a path is submitted, and again
 *   once it is cleared.
 * - The path is relative, with no `..` part, by either separator, nor a
 *   part Windows reads as one: a typed path, or one an agent sets, that
 *   would leave the root is the field's error, and never reaches a reader.
 * - With `gitCloneId` it waits, as any reference does, for that block to
 *   make its repository.
 * - The root is checked when the runbook opens: `rootDir` stays inside the
 *   runbook's folder as written, and one of `rootDir` and `gitCloneId` is
 *   set, not both.
 * - Its view picks the path from the root's folders, one level at a time,
 *   as today's dropdowns do (`folders`): one level per `dirLabels` label,
 *   unless `dirLabelsExtra` or no labels let it go deeper. The engine
 *   lists them once the session is trusted.
 * - `dirLabels`, `dirLabelsExtra`, `pathLabel` and `pathLabelDescription`
 *   are props its view only shows (`shown`): what they read is filled in
 *   them, and nothing waits for it. Its path is the only input.
 */
import { Effect, Schema } from "effect"
import { BlockId, defineForm, requiredTitle } from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"

/** The field the person fills, and that `PATH` carries. */
const PATH_FIELD = "path"

/** The parts of a path as written, with either separator, so a check holds on Windows too. */
const partsOf = (written: string): ReadonlyArray<string> => written.split(/[/\\]/)

/**
 * Whether a part goes up a folder: `..`, or two dots with only dots and
 * spaces around them, as `.. `, which Windows reads as `..` since it drops
 * a part's trailing dots and spaces.
 */
const goesUp = (part: string): boolean => /^[. ]*\.\.[. ]*$/.test(part)

/**
 * Whether `written`, a folder the runbook names, stays inside the runbook's
 * folder as written: relative, and never above it, part by part.
 */
const staysInRunbookFolder = (written: string): boolean => {
  if (/^[/\\]/.test(written) || /^[A-Za-z]:/.test(written)) return false
  let depth = 0
  for (const part of partsOf(written)) {
    if (goesUp(part)) depth -= 1
    else if (part !== "" && part !== ".") depth += 1
    if (depth < 0) return false
  }
  return true
}

/**
 * The pattern a path matches, as the engine tests a `regex` validation
 * (`RegExp.test`, no flags): not absolute (no leading `/` or `\`, no drive
 * letter such as `C:`), and no part that goes up (`goesUp`), between
 * either separator, as `staysInRunbookFolder` reads a path, but refusing
 * any.
 */
const RELATIVE_PATH = String.raw`^(?![\\/]|[A-Za-z]:)(?![\s\S]*(?:^|[\\/])[. ]*\.\.[. ]*(?:[\\/]|$))`

/** What the field says of a path that doesn't match `RELATIVE_PATH`. */
const RELATIVE_PATH_MESSAGE =
  "Must be a path inside the folder: not absolute (no leading / or \\, and no drive letter such as C:), and with no .. part"

/** Whether `written` names the runbook's folder itself, as `.` or `./` do. */
const isRunbookFolder = (written: string): boolean =>
  partsOf(written).every((part) => part === "" || part === ".")

const DirPickerProps = Schema.Struct({
  /** Its heading, which it must have (`requiredTitle`): today's default, "Select Directory", is gone. */
  title: requiredTitle('name it, such as title="Pick the environment folder"'),
  /** The root: a folder relative to the runbook's folder, such as `.`. */
  rootDir: Schema.optionalKey(
    Schema.NonEmptyString.check(
      Schema.makeFilter((written) =>
        staysInRunbookFolder(written)
          ? undefined
          : "a folder in the runbook's folder, relative to it, such as `.` or `envs`: not an absolute path, and not above the runbook's folder",
      ),
    ),
  ),
  /** The root: the repository this block makes (capability `repository`). */
  gitCloneId: Schema.optionalKey(BlockId),
  /**
   * Each folder level's label, in order, the root's first: "Environment",
   * "Region". It bounds the levels too, unless `dirLabelsExtra`. A level
   * with no label is "Level N".
   */
  dirLabels: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Levels below the labelled ones, each "Level N", as deep as the folders go. */
  dirLabelsExtra: Schema.optionalKey(Schema.Boolean),
  /** The caption over the path's box, as today's label of it: "Target Path". */
  pathLabel: Schema.optionalKey(Schema.String),
  /** Markdown under the caption. */
  pathLabelDescription: Schema.optionalKey(Schema.String),
}).check(
  Schema.makeFilter((p) =>
    p.rootDir !== undefined && p.gitCloneId !== undefined
      ? {
          path: ["gitCloneId"],
          issue:
            "set `rootDir` or `gitCloneId`, not both: `gitCloneId` makes the block wait for that block's repository",
        }
      : p.rootDir === undefined && p.gitCloneId === undefined
        ? {
            path: ["rootDir"],
            issue:
              "set the root to pick a folder in: `rootDir`, a folder in the runbook's folder, or `gitCloneId`, the block that makes the repository",
          }
        : undefined,
  ),
)
type DirPickerProps = typeof DirPickerProps.Type

/** What the path is relative to, as the field's description says it. */
const rootOf = (p: DirPickerProps): string =>
  p.gitCloneId !== undefined
    ? `the repository \`${p.gitCloneId}\` makes`
    : p.rootDir === undefined || isRunbookFolder(p.rootDir)
      ? "the runbook's folder"
      : `\`${p.rootDir}\`, in the runbook's folder`

/**
 * How many levels the view lists: one per label, unless `dirLabelsExtra`
 * or no labels leave it to the engine's bound, as today's `maxLevels`.
 */
const depthOf = (p: DirPickerProps): number | undefined =>
  p.dirLabelsExtra === true || p.dirLabels === undefined || p.dirLabels.length === 0
    ? undefined
    : p.dirLabels.length

const formOf = (p: DirPickerProps): FormSpec => ({
  fields: [
    {
      name: PATH_FIELD,
      type: "string",
      description: `The folder, relative to ${rootOf(p)}, such as \`production/us-east-1\`.`,
      required: true,
      validations: [{ kind: "regex", message: RELATIVE_PATH_MESSAGE, args: [RELATIVE_PATH] }],
      sensitive: false,
      locked: false,
      hidden: false,
    },
  ],
  sections: [],
})

export const dirPicker = defineForm({
  name: "DirPicker",
  since: "0.6.0",
  class: "form",
  props: DirPickerProps,
  children: { kind: "none" },
  references: { gitCloneId: "repository" },
  runbookFiles: () => [],
  provides: ["values"],
  effects: [],
  outputs: () => ({ PATH: { field: PATH_FIELD } }),
  fields: (p) => Effect.succeed(formOf(p)),
  plugins: [],
  shown: {
    props: ["dirLabels", "dirLabelsExtra", "pathLabel", "pathLabelDescription"],
    markdown: ["pathLabelDescription"],
  },
  folders: (p) => ({
    root:
      p.gitCloneId === undefined
        ? { root: "runbook", path: p.rootDir ?? "." }
        : { root: "repository", path: "." },
    field: PATH_FIELD,
    depth: depthOf(p),
  }),
})
