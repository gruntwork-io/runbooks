import { Schema } from "effect"
import { AbsolutePath } from "../../absolute-path.ts"
import { LIMITS } from "../../limits.ts"

export const NextFilesVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)).pipe(
  Schema.brand("NextFilesVersion"),
)
export type NextFilesVersion = typeof NextFilesVersion.Type

export const FileChange = Schema.Struct({
  path: AbsolutePath,
  change: Schema.Literals(["created", "modified", "deleted"]),
})
export type FileChange = typeof FileChange.Type

export const DiffLine = Schema.Struct({
  kind: Schema.Literals(["context", "deletion", "addition"]),
  text: Schema.String,
})
export type DiffLine = typeof DiffLine.Type

export const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const DiffHunk = Schema.Struct({
  heldLine: LineNumber,
  diskLine: LineNumber,
  lines: Schema.NonEmptyArray(DiffLine),
})
export type DiffHunk = typeof DiffHunk.Type

const PATH_PART = String.raw`(?!\.\.?(?:/|$))[^/]+`

export const GeneratedPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the generated folder, its parts joined with /",
  }),
)

export const GeneratedContent = Schema.Union([
  Schema.TaggedStruct("Text", {
    text: Schema.String.check(Schema.isMaxLength(LIMITS.maxGeneratedFileBytes)),
  }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Skipped", {}),
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type GeneratedContent = typeof GeneratedContent.Type

export const GeneratedHash = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/, { expected: "a SHA-256 hash in lowercase hex" }),
)
export type GeneratedHash = typeof GeneratedHash.Type

const lineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const lineCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const ReviewLines = Schema.Struct({
  additions: lineCount,
  deletions: lineCount,
  changed: Schema.Array(Schema.Struct({ from: lineNumber, to: lineNumber })),
  removedBefore: Schema.Array(lineNumber),
})
export type ReviewLines = typeof ReviewLines.Type

export const GeneratedReview = Schema.Union([
  Schema.TaggedStruct("Added", {}),
  Schema.TaggedStruct("Modified", { lines: Schema.optionalKey(ReviewLines) }),
])
export type GeneratedReview = typeof GeneratedReview.Type

export const GeneratedFile = Schema.Struct({
  path: GeneratedPath,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  content: GeneratedContent,
  hash: Schema.optionalKey(GeneratedHash),
  review: Schema.optionalKey(GeneratedReview),
})
export type GeneratedFile = typeof GeneratedFile.Type

const generatedChars = (files: ReadonlyArray<GeneratedFile>): number =>
  files.reduce(
    (total, { content }) => total + (content._tag === "Text" ? content.text.length : 0),
    0,
  )

export const GeneratedFiles = Schema.Struct({
  folder: AbsolutePath,
  files: Schema.Array(GeneratedFile).check(Schema.isMaxLength(LIMITS.maxGeneratedFiles)),
  truncated: Schema.optionalKey(Schema.Literal(true)),
}).check(
  Schema.makeFilter((generated: { readonly files: ReadonlyArray<GeneratedFile> }) =>
    generatedChars(generated.files) <= LIMITS.maxGeneratedChars
      ? undefined
      : `Expected at most ${LIMITS.maxGeneratedChars} characters of text.`,
  ),
)
export type GeneratedFiles = typeof GeneratedFiles.Type

export class GeneratedFolderUnreadable extends Schema.TaggedError<GeneratedFolderUnreadable>()(
  "GeneratedFolderUnreadable",
  { folder: Schema.String, message: Schema.String },
) {}

export const ReviewedFile = Schema.Struct({
  path: GeneratedPath,
  hash: Schema.optionalKey(GeneratedHash),
})
export type ReviewedFile = typeof ReviewedFile.Type

export const RepositoryPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the repository, its parts joined with /",
  }),
)

export const RepositoryDiff = Schema.Union([
  Schema.TaggedStruct("Lines", { lines: Schema.Array(DiffLine) }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Skipped", {}),
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type RepositoryDiff = typeof RepositoryDiff.Type

const LineCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const RepositoryChange = Schema.Struct({
  path: RepositoryPath,
  change: FileChange.fields.change,
  additions: LineCount,
  deletions: LineCount,
  diff: RepositoryDiff,
})
export type RepositoryChange = typeof RepositoryChange.Type

const repositoryDiffChars = (files: ReadonlyArray<RepositoryChange>): number =>
  files.reduce(
    (total, { diff }) =>
      diff._tag === "Lines"
        ? diff.lines.reduce((chars, line) => chars + line.text.length + 1, total)
        : total,
    0,
  )

export const RepositoryChanges = Schema.Struct({
  folder: AbsolutePath,
  files: Schema.Array(RepositoryChange).check(Schema.isMaxLength(LIMITS.maxRepositoryChanges)),
  total: LineCount,
}).check(
  Schema.makeFilter(
    (changes: { readonly files: ReadonlyArray<RepositoryChange>; readonly total: number }) =>
      changes.total < changes.files.length
        ? `Expected a total of at least the ${changes.files.length} files listed.`
        : repositoryDiffChars(changes.files) <= LIMITS.maxRepositoryDiffChars
          ? undefined
          : `Expected at most ${LIMITS.maxRepositoryDiffChars} characters of diff lines.`,
  ),
)
export type RepositoryChanges = typeof RepositoryChanges.Type

export class RepositoryUnreadable extends Schema.TaggedError<RepositoryUnreadable>()(
  "RepositoryUnreadable",
  { folder: Schema.String, message: Schema.String },
) {}

export const OutputPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the output folder, its parts joined with /",
  }),
)

/** The reasons a next file's diff is `Unreadable`, each a fixed phrase the window words itself. */
export const NEXT_FILE_UNREADABLE = {
  permissionDenied: "Permission denied.",
  notAFile: "It is not a file.",
  outsideItsFolder: "It leads outside its folder.",
  notRead: "It could not be read.",
} as const

export const NextFileDiff = Schema.Union([
  Schema.TaggedStruct("Lines", {
    lines: Schema.Array(DiffLine).check(Schema.isMaxLength(LIMITS.maxNextFileLines)),
    more: Schema.optionalKey(LineCount),
  }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Skipped", {}),
  Schema.TaggedStruct("Unreadable", {
    reason: Schema.Literals(Object.values(NEXT_FILE_UNREADABLE)),
  }),
])
export type NextFileDiff = typeof NextFileDiff.Type

export const NextFile = Schema.Struct({
  path: OutputPath,
  change: FileChange.fields.change,
  additions: LineCount,
  deletions: LineCount,
  diff: NextFileDiff,
  edited: Schema.optionalKey(Schema.Literals(["changed", "wasThere", "untracked", "deleted"])),
  state: Schema.optionalKey(Schema.Literals(["held", "kept"])),
})
export type NextFile = typeof NextFile.Type

const nextFilesChars = (files: ReadonlyArray<NextFile>): number =>
  files.reduce(
    (total, { diff }) =>
      diff._tag === "Lines"
        ? diff.lines.reduce((chars, line) => chars + line.text.length + 1, total)
        : total,
    0,
  )

const nextFilesLines = (files: ReadonlyArray<NextFile>): number =>
  files.reduce((total, { diff }) => (diff._tag === "Lines" ? total + diff.lines.length : total), 0)

interface NextFilesCounts {
  readonly files: ReadonlyArray<NextFile>
  readonly total: number
  readonly edited?: number
  readonly held?: number
  readonly kept?: number
}

const COUNTED = [
  { name: "edited", listed: (file: NextFile) => file.edited !== undefined },
  { name: "held", listed: (file: NextFile) => file.state === "held" },
  { name: "kept", listed: (file: NextFile) => file.state === "kept" },
] as const

const nextFilesCountProblem = (next: NextFilesCounts): string | undefined => {
  for (const { name, listed } of COUNTED) {
    const count = next[name] ?? 0
    if (count > next.total)
      return `Expected at most the ${next.total} files it would change ${name}.`
    if (count < next.files.filter(listed).length)
      return `Expected a count of ${name} files of at least those listed ${name}.`
  }
  return (next.held ?? 0) + (next.kept ?? 0) > (next.edited ?? 0)
    ? "Expected the held and kept files to be among the edited."
    : undefined
}

export const NextFiles = Schema.Struct({
  version: NextFilesVersion,
  folder: AbsolutePath,
  files: Schema.Array(NextFile).check(Schema.isMaxLength(LIMITS.maxNextFiles)),
  total: LineCount,
  edited: Schema.optionalKey(LineCount),
  held: Schema.optionalKey(LineCount),
  kept: Schema.optionalKey(LineCount),
  waits: Schema.optionalKey(
    Schema.Literals([
      "instructionMode",
      "agentChange",
      "blockReset",
      "autoAcceptOff",
      "noPersonChange",
      "lastRunFailed",
    ]),
  ),
  wroteNothing: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Present when a person's change since the block's last run wrote nothing, each file it would write being held or kept: the held and kept counts are then not the last run's.",
    }),
  ),
}).check(
  Schema.makeFilter((next: NextFilesCounts) =>
    next.total < next.files.length
      ? `Expected a total of at least the ${next.files.length} files listed.`
      : (nextFilesCountProblem(next) ??
        (nextFilesLines(next.files) > LIMITS.maxNextFilesLines
          ? `Expected at most ${LIMITS.maxNextFilesLines} diff lines.`
          : nextFilesChars(next.files) > LIMITS.maxNextFilesChars
            ? `Expected at most ${LIMITS.maxNextFilesChars} characters of diff lines.`
            : undefined)),
  ),
)
export type NextFiles = typeof NextFiles.Type

export const RepositoryInfo = Schema.Struct({
  folder: AbsolutePath,
  ref: Schema.String,
  refType: Schema.Literals(["branch", "tag", "detached"]),
  commit: Schema.optionalKey(Schema.String),
  remoteUrl: Schema.optionalKey(Schema.String),
})
export type RepositoryInfo = typeof RepositoryInfo.Type

const RepositoryName = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}$`), { expected: "a name, with no / in it" }),
)

export const RepositoryEntry = Schema.Struct({
  name: RepositoryName,
  kind: Schema.Literals(["file", "folder"]),
  ignored: Schema.optionalKey(Schema.Literal(true)),
})
export type RepositoryEntry = typeof RepositoryEntry.Type

export const RepositoryFolder = Schema.Struct({
  folder: AbsolutePath,
  path: Schema.optionalKey(RepositoryPath),
  entries: Schema.Array(RepositoryEntry).check(Schema.isMaxLength(LIMITS.maxRepositoryEntries)),
  truncated: Schema.optionalKey(Schema.Literal(true)),
})
export type RepositoryFolder = typeof RepositoryFolder.Type

export const RepositoryFileContent = Schema.Union([
  Schema.TaggedStruct("Text", {
    text: Schema.String.check(Schema.isMaxLength(LIMITS.maxRepositoryFileBytes)),
  }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type RepositoryFileContent = typeof RepositoryFileContent.Type

export const RepositoryFile = Schema.Struct({
  path: RepositoryPath,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  content: RepositoryFileContent,
})
export type RepositoryFile = typeof RepositoryFile.Type
