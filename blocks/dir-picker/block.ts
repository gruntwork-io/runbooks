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

const PATH_FIELD = "path"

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

const isRunbookFolder = (written: string): boolean =>
  pathParts(written).every((part) => part === "" || part === ".")

const DirPickerProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Pick the environment folder"'),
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
  gitCloneId: Schema.optionalKey(
    BlockId.annotate({
      description:
        "The root: ID of the block whose repository the block lists, such as a GitClone. The block waits until that block has made its repository. Write `rootDir` or `gitCloneId`, not both.",
    }),
  ),
  dirLabels: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        'A label for each dropdown, in order, the root\'s first, such as `dirLabels={["Environment", "Region"]}`. A dropdown with no label is "Level 1", "Level 2" and so on. There is one dropdown per label, unless `dirLabelsExtra`.',
    }),
  ),
  dirLabelsExtra: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Whether more dropdowns follow the labelled ones, each "Level N", as deep as the folders go. Without labels, the dropdowns always go as deep as the folders go.',
      default: false,
    }),
  ),
  pathLabel: Schema.optionalKey(
    Schema.String.annotate({
      description: "A caption over the Path box, such as `Target Path`.",
    }),
  ),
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

const rootOf = (p: DirPickerProps): string =>
  p.gitCloneId !== undefined
    ? `the repository ${inlineCode(p.gitCloneId)} makes`
    : p.rootDir === undefined || isRunbookFolder(p.rootDir)
      ? "the runbook's folder"
      : `${inlineCode(p.rootDir)}, in the runbook's folder`

export const MAX_LEVELS = 32

export const MAX_FOLDERS_PER_LEVEL = 1_000

/** Stays well under LIMITS.maxViewDataChars: a listing past the engine's bound is lost whole. */
export const MAX_LISTED_CHARS = 262_144

const listedChars = (name: string): number =>
  Math.max(JSON.stringify(name).length, JSON.stringify(markedInvisible(name)).length)

const isWithin = (path: string, base: string): boolean =>
  path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)

/** macOS refuses a protected folder with EPERM, not EACCES. */
const isDenied = (error: unknown): boolean =>
  Predicate.hasProperty(error, "cause") &&
  Predicate.hasProperty(error.cause, "code") &&
  (error.cause.code === "EACCES" || error.cause.code === "EPERM")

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

export const depthOf = (p: DirPickerProps): number =>
  p.dirLabelsExtra === true || p.dirLabels === undefined || p.dirLabels.length === 0
    ? MAX_LEVELS
    : Math.max(1, Math.min(p.dirLabels.length, MAX_LEVELS))

const FolderLevel = Schema.Union([
  Schema.TaggedStruct("Listed", {
    folders: Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_FOLDERS_PER_LEVEL)),
    truncated: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("Unreadable", { message: Schema.String }),
  Schema.TaggedStruct("Outside", { message: Schema.String }),
])
export type FolderLevel = typeof FolderLevel.Type

export const DirPickerFolders = Schema.Union([
  Schema.TaggedStruct("Folders", {
    path: Schema.String,
    levels: Schema.NonEmptyArray(FolderLevel).check(Schema.isMaxLength(MAX_LEVELS)),
  }),
  Schema.TaggedStruct("NoRepository", {}),
])
export type DirPickerFolders = typeof DirPickerFolders.Type

interface LevelRead {
  readonly level: FolderLevel
  readonly chars: number
  readonly folders: ReadonlyArray<string>
}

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
