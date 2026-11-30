/**
 * What the Files panel says of the generated files changed since the
 * person last reviewed them, as the engine marks them
 * (`GeneratedFile.review`), and what it tells the engine they reviewed
 * (`ReviewGeneratedFiles`), as today's (web/src/lib/fileReview.ts and the
 * components that draw it). The engine works out the marks: the window
 * only draws them.
 */
import type {
  GeneratedFile,
  GeneratedFiles,
  GeneratedReview,
  ReviewedFile,
} from "@runbooks/core/protocol"

/** What a tree item's description says of a changed file, as today's tree. */
export const markText = (review: GeneratedReview): string =>
  review._tag === "Added"
    ? "Added since you last reviewed it"
    : "Modified since you last reviewed it"

/** What a tree item's description says of a folder that holds a changed file, at any depth. */
export const HOLDS_CHANGES = "Holds files changed since you last reviewed them"

/** The files marked, by path. */
export const marked = (files: ReadonlyArray<GeneratedFile>): ReadonlyMap<string, GeneratedReview> =>
  new Map(files.flatMap(({ path, review }) => (review === undefined ? [] : [[path, review]])))

/** Each folder, by path, that holds a file in `paths` at any depth. */
export const foldersHolding = (paths: Iterable<string>): ReadonlySet<string> =>
  new Set(
    Array.from(paths, (path) =>
      path
        .split("/")
        .slice(0, -1)
        .map((_, i, parts) => parts.slice(0, i + 1).join("/")),
    ).flat(),
  )

/** What the tree's items say of the marks, by path: each changed file, and each folder holding one. */
export const descriptionsOf = (
  marks: ReadonlyMap<string, GeneratedReview>,
): ReadonlyMap<string, string> =>
  new Map([
    ...Array.from(foldersHolding(marks.keys()), (folder) => [folder, HOLDS_CHANGES] as const),
    ...Array.from(marks, ([path, review]) => [path, markText(review)] as const),
  ])

/** A file as the person reviews it: by the hash the engine gave, when it gave one. */
export const reviewedOf = ({ path, hash }: GeneratedFile): ReviewedFile =>
  hash === undefined ? { path } : { path, hash }

/**
 * `generated` without the marks of `files`, as the engine will give it
 * once it takes the review: each named with the hash the engine gave for
 * it. Another, changed since, keeps its mark.
 */
export const unmarked = (
  generated: GeneratedFiles,
  files: ReadonlyArray<ReviewedFile>,
): GeneratedFiles => {
  const named = new Map(files.map(({ path, hash }) => [path, hash]))
  return {
    ...generated,
    files: generated.files.map((file) => {
      if (file.review === undefined || !named.has(file.path) || named.get(file.path) !== file.hash)
        return file
      const { review: _review, ...rest } = file
      return rest
    }),
  }
}

/** What a card's header says of a change: "Added", or "Modified" with its counts when the engine knows them. */
export const summaryText = (review: GeneratedReview): string => {
  if (review._tag === "Added") return "Added"
  const { lines } = review
  return lines === undefined || (lines.additions === 0 && lines.deletions === 0)
    ? "Modified"
    : `Modified +${lines.additions} -${lines.deletions}`
}

/** The first line a modification touches: undefined when the engine doesn't know, or for an added file. */
export const firstChange = (review: GeneratedReview | undefined): number | undefined => {
  if (review?._tag !== "Modified" || review.lines === undefined) return undefined
  const { changed, removedBefore } = review.lines
  const lines = [...changed.map(({ from }) => from), ...removedBefore]
  return lines.length === 0 ? undefined : Math.min(...lines)
}

/**
 * The last line a modification touches, where scrolling past it reviews
 * the file: undefined for an added file, or when the engine doesn't know
 * the lines. Then the file's end is its card's.
 */
export const lastChange = (review: GeneratedReview | undefined): number | undefined => {
  if (review?._tag !== "Modified" || review.lines === undefined) return undefined
  const { changed, removedBefore } = review.lines
  const lines = [...changed.map(({ to }) => to), ...removedBefore]
  return lines.length === 0 ? undefined : Math.max(...lines)
}

/** A scroll of the panel the person made: where its top was, and is now. */
export interface Scroll {
  readonly from: number
  readonly to: number
}

/**
 * The files a scroll down went past, as today's (`scrolledPast`): each
 * whose end crossed the top of the panel. `ends` is where each changed
 * file ends, in the panel's scroll coordinates. A scroll up goes past
 * none.
 */
export const scrolledPast = (
  ends: ReadonlyMap<string, number>,
  { from, to }: Scroll,
): ReadonlyArray<string> =>
  Array.from(ends)
    .filter(([, end]) => end > from && end <= to)
    .map(([path]) => path)
