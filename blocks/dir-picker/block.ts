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
import { Effect, Option, Schema } from "effect"
import { BlockId, defineForm, inlineCode, requiredTitle } from "@runbooks/blocks-core/contract"
import { type FormSpec, regexRule } from "@runbooks/blocks-core/form"
import { RELATIVE_NO_UP_PATTERN, pathParts, staysInside } from "@runbooks/core/relative-path"

/** The field the person fills, and that `PATH` carries. */
const PATH_FIELD = "path"

/** The field's rule, a path inside the folder, and what it says of one that isn't. Its pattern compiles. */
const RELATIVE_PATH = Option.toArray(
  regexRule(
    RELATIVE_NO_UP_PATTERN,
    "Must be a path inside the folder: not absolute (no leading / or \\, and no drive letter such as C:), and with no .. part",
  ),
)

/** Whether `written` names the runbook's folder itself, as `.` or `./` do. */
const isRunbookFolder = (written: string): boolean =>
  pathParts(written).every((part) => part === "" || part === ".")

const DirPickerProps = Schema.Struct({
  /** Its heading, which it must have (`requiredTitle`): today's default, "Select Directory", is gone. */
  title: requiredTitle('name it, such as title="Pick the environment folder"'),
  /** The root: a folder relative to the runbook's folder, such as `.`. */
  rootDir: Schema.optionalKey(
    Schema.NonEmptyString.check(
      Schema.makeFilter((written) =>
        staysInside(written)
          ? undefined
          : "a folder in the runbook's folder, relative to it, such as `.` or `envs`: not an absolute path, and not above the runbook's folder",
      ),
    ).annotate({
      description:
        "The root: a folder relative to the runbook's folder, such as `.` for the runbook's folder itself, or `envs`. An absolute path, or one that leaves the runbook's folder, such as `../shared`, is a configuration error. Write `rootDir` or `gitCloneId`, not both.",
    }),
  ),
  /** The root: the repository this block makes (capability `repository`). */
  gitCloneId: Schema.optionalKey(
    BlockId.annotate({
      description:
        "The root: ID of the block whose repository the block lists, such as a GitClone. The block waits until that block has made its repository. Write `rootDir` or `gitCloneId`, not both.",
    }),
  ),
  /**
   * Each folder level's label, in order, the root's first: "Environment",
   * "Region". It bounds the levels too, unless `dirLabelsExtra`. A level
   * with no label is "Level N".
   */
  dirLabels: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        'A label for each dropdown, in order, the root\'s first, such as `dirLabels={["Environment", "Region"]}`. A dropdown with no label is "Level 1", "Level 2" and so on. There is one dropdown per label, unless `dirLabelsExtra`.',
    }),
  ),
  /** Levels below the labelled ones, each "Level N", as deep as the folders go. */
  dirLabelsExtra: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Whether more dropdowns follow the labelled ones, each "Level N", as deep as the folders go. Without labels, the dropdowns always go as deep as the folders go.',
      default: false,
    }),
  ),
  /** The caption over the path's box, as today's label of it: "Target Path". */
  pathLabel: Schema.optionalKey(
    Schema.String.annotate({
      description: "A caption over the Path box, such as `Target Path`.",
    }),
  ),
  /** Markdown under the caption. */
  pathLabelDescription: Schema.optionalKey(
    Schema.String.annotate({ description: "Text under the caption, in markdown." }),
  ),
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
    ? `the repository ${inlineCode(p.gitCloneId)} makes`
    : p.rootDir === undefined || isRunbookFolder(p.rootDir)
      ? "the runbook's folder"
      : `${inlineCode(p.rootDir)}, in the runbook's folder`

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
      validations: RELATIVE_PATH,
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
  shown: {
    props: ["dirLabels", "dirLabelsExtra", "pathLabel", "pathLabelDescription"],
    markdown: ["pathLabelDescription"],
  },
  cosmetic: ["title", "pathLabel", "pathLabelDescription"],
  folders: (p) => ({
    root:
      p.gitCloneId === undefined
        ? { root: "runbook", path: p.rootDir ?? "." }
        : { root: "repository", path: "." },
    field: PATH_FIELD,
    depth: depthOf(p),
  }),
})
