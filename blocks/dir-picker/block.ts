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
 * - A path that holds a mark, such as `[U+202E]`, is the field's error too:
 *   an agent is given a name with a character no one sees marked, and such
 *   a name can't be typed, so it is picked in the window. A folder whose
 *   own name holds such text can't be used: it is renamed.
 * - With `gitCloneId` it waits, as any reference does, for that block to
 *   make its repository.
 * - The root is checked when the runbook opens: `rootDir` stays inside the
 *   runbook's folder as written, and one of `rootDir` and `gitCloneId` is
 *   set, not both.
 * - Its view picks the path from the root's folders, one level at a time,
 *   as today's dropdowns do: one level per `dirLabels` label, unless
 *   `dirLabelsExtra` or no labels let it go deeper. They are its view data
 *   (`viewData`): the engine reads them, through the block's file system,
 *   once the session is trusted, and again as its path changes. A level
 *   whose real path leaves the root's folder, through a symbolic link, is
 *   refused, not listed; a folder whose name starts with `.` and a link
 *   are not listed; and each level, how many levels, and all the names
 *   together, are bounded.
 * - `dirLabels`, `dirLabelsExtra`, `pathLabel` and `pathLabelDescription`
 *   are props its view only shows (`shown`): what they read is filled in
 *   them, and nothing waits for it. Its path is the only input.
 */
import { Effect, Option, Predicate, Schema } from "effect"
import {
  BlockId,
  defineForm,
  inlineCode,
  requiredTitle,
  type ViewInput,
} from "@runbooks/blocks-core/contract"
import { type FormSpec, regexRule } from "@runbooks/blocks-core/form"
import { joinedPath } from "@runbooks/core/domain/boilerplate/formSpec"
import { RELATIVE_NO_UP_PATTERN, pathParts, staysInside } from "@runbooks/core/relative-path"
import { MARK_PATTERN, markedInvisible, markedOneLine } from "@runbooks/core/document/invisible"
import { FileSystem } from "@runbooks/core/services/FileSystem"

/** The field the person fills, and that `PATH` carries. */
const PATH_FIELD = "path"

/**
 * The field's rules, and what each says of a path it refuses (each pattern
 * compiles):
 *
 * - a path inside the folder;
 * - and one with no mark (`MARK_PATTERN`): an agent is given each folder
 *   name with a character no one sees marked, such as `prod[U+202E]fdp.txt`,
 *   so the name it sets back names no folder, and the real one can't be
 *   typed: it is picked in the window, which sets a picked name as it is.
 *   A folder whose own name holds such text is refused there too, and is
 *   renamed.
 */
const PATH_RULES = [
  ...Option.toArray(
    regexRule(
      RELATIVE_NO_UP_PATTERN,
      "Must be a path inside the folder: not absolute (no leading / or \\, and no drive letter such as C:), and with no .. part",
    ),
  ),
  ...Option.toArray(
    regexRule(
      `^(?![\\s\\S]*${MARK_PATTERN})`,
      "Must not hold a mark such as [U+202E]. An agent is given one in place of a character no one sees in a folder's name, and can't type that name: pick that folder in the window. A folder whose own name holds such text can't be used: rename it.",
    ),
  ),
]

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

/** The most levels the view lists, the root's the first: today's `maxLevels`. */
export const MAX_LEVELS = 32

/** The most folders one level lists, the first in order. */
export const MAX_FOLDERS_PER_LEVEL = 1_000

/**
 * The most characters of folder names one read lists, every level's
 * together, each name counted as `listedChars` counts it: well under the
 * engine's bound on view data, which a listing past it would lose whole.
 */
export const MAX_LISTED_CHARS = 262_144

/**
 * The characters `name` takes in the view data: as JSON writes it, quoted,
 * with a control character as six (`\u0001`), or as an agent's tools give
 * it, each invisible character marked (`[U+202E]`), whichever is longer.
 * The engine's bound is on the JSON, and the tools' on the marked JSON, so
 * a name that is short on disk may take many times its length.
 */
const listedChars = (name: string): number =>
  Math.max(JSON.stringify(name).length, JSON.stringify(markedInvisible(name)).length)

/** Whether `path` is `base` or in it, both spelled alike, by either separator. */
const isWithin = (path: string, base: string): boolean =>
  path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)

/** Whether `error` is the OS refusing to open a path: EACCES, or EPERM, as macOS refuses a protected folder. */
const isDenied = (error: unknown): boolean =>
  Predicate.hasProperty(error, "cause") &&
  Predicate.hasProperty(error.cause, "code") &&
  (error.cause.code === "EACCES" || error.cause.code === "EPERM")

/**
 * Whether the folder `at`, whose real path could not be shown to stay in
 * `base`, is one the OS refuses to open, in `base`: its real path fails as
 * denied, it is no link itself, which `lstat` still answers, and `base` or
 * the folder it is in has a real path in `base`'s. Anything else, such as
 * a link that leads out, a loop of links, or a link the OS refuses to
 * follow, leads outside.
 */
const isRefused = Effect.fnUntraced(function* (base: string, at: string) {
  const fs = yield* FileSystem
  const real = yield* Effect.result(fs.realpath(at))
  if (real._tag === "Success" || !isDenied(real.failure)) return false
  const link = yield* Effect.result(fs.isSymbolicLink(at))
  if (link._tag === "Failure" || link.success) return false
  if (at === base) return true
  const parent = at.slice(0, Math.max(at.lastIndexOf("/"), at.lastIndexOf("\\")))
  const followed = yield* Effect.result(
    Effect.all([fs.canonicalPath(parent), fs.canonicalPath(base)]),
  )
  return followed._tag === "Success" && isWithin(followed.success[0], followed.success[1])
})

/**
 * How many levels the view lists: one per label, unless `dirLabelsExtra`
 * or no labels leave it to `MAX_LEVELS`, as today's `maxLevels`; at
 * least one, at most `MAX_LEVELS`.
 */
export const depthOf = (p: DirPickerProps): number =>
  p.dirLabelsExtra === true || p.dirLabels === undefined || p.dirLabels.length === 0
    ? MAX_LEVELS
    : Math.max(1, Math.min(p.dirLabels.length, MAX_LEVELS))

/**
 * One level of the folders the view picks from: the folders in the root,
 * or in the folder the path names below the level before.
 */
const FolderLevel = Schema.Union([
  Schema.TaggedStruct("Listed", {
    /**
     * Each folder's name, sorted by UTF-16 code unit as today's app sorts
     * them, none whose name starts with `.`, and no symbolic link. At most
     * `MAX_FOLDERS_PER_LEVEL`, the first in that order, and fewer when the
     * names before, counted by `listedChars`, reach `MAX_LISTED_CHARS`.
     * Each as it is on disk, since the person's path names the folder by
     * it: a view marks each invisible character in one it draws
     * (`markedOneLine`), and an agent's tools mark each in one they give,
     * so an agent can't name such a folder.
     */
    folders: Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_FOLDERS_PER_LEVEL)),
    /** Present when the folder held more than `folders` lists. */
    truncated: Schema.optionalKey(Schema.Literal(true)),
  }),
  /**
   * The folder could not be listed: it is not there, not a folder, or the
   * OS refuses to open it. Each message is one line, its invisible
   * characters marked (`markedOneLine`), as only a person or an agent
   * reads it.
   */
  Schema.TaggedStruct("Unreadable", { message: Schema.String }),
  /**
   * The folder's real path leaves the root's folder, through a symbolic
   * link, or can't be shown to stay in it, as through a loop of links: it
   * is not listed.
   */
  Schema.TaggedStruct("Outside", { message: Schema.String }),
])
export type FolderLevel = typeof FolderLevel.Type

/**
 * DirPicker's view data: the folders listed for the path its field held
 * (`path`), the root's level, then one for each folder the path names that
 * the level before lists, as far as `depthOf` allows; a folder with no
 * folders in it adds no level below the root, and a level not `Listed` is
 * the last. Or that the root is a repository not made yet.
 */
export const DirPickerFolders = Schema.Union([
  Schema.TaggedStruct("Folders", {
    path: Schema.String,
    levels: Schema.NonEmptyArray(FolderLevel).check(Schema.isMaxLength(MAX_LEVELS)),
  }),
  Schema.TaggedStruct("NoRepository", {}),
])
export type DirPickerFolders = typeof DirPickerFolders.Type

/**
 * A level as one read gives it, the characters of the names it lists, and
 * every folder it holds, listed or past the cut: a path may name any.
 */
interface LevelRead {
  readonly level: FolderLevel
  readonly chars: number
  readonly folders: ReadonlyArray<string>
}

/**
 * The level of the folder `at`, inside `base`, listing at most `left`
 * characters of names: checked to stay in `base`, after following any
 * link, before it is read.
 */
const levelOf = Effect.fnUntraced(function* (base: string, at: string, left: number) {
  const fs = yield* FileSystem
  const shown = at === base ? "." : at.startsWith(`${base}/`) ? at.slice(base.length + 1) : at
  const unreadable = {
    level: { _tag: "Unreadable", message: markedOneLine(`${shown} could not be read.`) },
    chars: 0,
    folders: [],
  } satisfies LevelRead
  if (!(yield* fs.isContainedInReal(at, base)))
    return (yield* isRefused(base, at))
      ? unreadable
      : ({
          level: { _tag: "Outside", message: markedOneLine(`${shown} leads outside ${base}.`) },
          chars: 0,
          folders: [],
        } satisfies LevelRead)
  const listed = yield* Effect.result(fs.readdirWithTypes(at))
  if (listed._tag === "Failure") return unreadable
  // A folder that is a symbolic link is not a folder in a listing, as today's.
  const folders = listed.success
    .filter((entry) => entry.isDirectory && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort()
  const sent: string[] = []
  let chars = 0
  for (const name of folders.slice(0, MAX_FOLDERS_PER_LEVEL)) {
    const taken = listedChars(name)
    if (chars + taken > left) break
    chars += taken
    sent.push(name)
  }
  return {
    level: {
      _tag: "Listed",
      folders: sent,
      ...(sent.length < folders.length ? { truncated: true as const } : {}),
    },
    chars,
    folders,
  } satisfies LevelRead
})

/**
 * The levels for `path`, in the folder `start` inside `base`, at most
 * `depth` of them: the root's, then one for each folder the path names
 * that the level above lists. A folder with no folders in it adds no
 * level, and a level not listed is the last.
 */
const listLevels = Effect.fnUntraced(function* (
  base: string,
  start: string,
  path: string,
  depth: number,
) {
  const names = path.split("/").filter((name) => name !== "")
  const root = yield* levelOf(base, start, MAX_LISTED_CHARS)
  const levels: [FolderLevel, ...FolderLevel[]] = [root.level]
  let left = MAX_LISTED_CHARS - root.chars
  let above: LevelRead = root
  let at = start
  for (const name of names.slice(0, depth - 1)) {
    if (above.level._tag !== "Listed" || !above.folders.includes(name)) break
    at = joinedPath(at, name)
    const below = yield* levelOf(base, at, left)
    const empty =
      below.level._tag === "Listed" &&
      below.level.folders.length === 0 &&
      below.level.truncated === undefined
    if (empty) break
    levels.push(below.level)
    left -= below.chars
    above = below
  }
  return levels
})

/**
 * Reads DirPicker's view data (`DirPickerFolders`): the levels for the
 * path its own field holds, in `rootDir` in the runbook's folder, or in
 * the repository `gitCloneId` names once that block made it.
 */
const readFolders = (p: DirPickerProps, input: ViewInput) =>
  Effect.gen(function* () {
    const value = input.values.get(PATH_FIELD)
    const path = typeof value === "string" ? value : ""
    const base =
      p.gitCloneId === undefined
        ? Option.some(input.roots.runbook)
        : Option.map(input.repository, (ref) => ref.path)
    if (Option.isNone(base)) return { _tag: "NoRepository" } as const
    const start = p.gitCloneId === undefined ? joinedPath(base.value, p.rootDir ?? ".") : base.value
    const levels = yield* listLevels(base.value, start, path, depthOf(p))
    return { _tag: "Folders", path, levels } as const
  })

const formOf = (p: DirPickerProps): FormSpec => ({
  fields: [
    {
      name: PATH_FIELD,
      type: "string",
      description: `The folder, relative to ${rootOf(p)}, such as \`production/us-east-1\`.`,
      required: true,
      validations: PATH_RULES,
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
  viewData: {
    schema: DirPickerFolders,
    does: "list the folders under its root folder",
    read: readFolders,
  },
})
