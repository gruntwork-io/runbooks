import type {
  GeneratedFile,
  GeneratedFiles,
  GeneratedReview,
  ReviewedFile,
} from "@runbooks/core/protocol"

export const markText = (review: GeneratedReview): string =>
  review._tag === "Added"
    ? "Added since you last reviewed it"
    : "Modified since you last reviewed it"

export const HOLDS_CHANGES = "Holds files changed since you last reviewed them"

export const marked = (files: ReadonlyArray<GeneratedFile>): ReadonlyMap<string, GeneratedReview> =>
  new Map(files.flatMap(({ path, review }) => (review === undefined ? [] : [[path, review]])))

export const foldersHolding = (paths: Iterable<string>): ReadonlySet<string> =>
  new Set(
    Array.from(paths, (path) =>
      path
        .split("/")
        .slice(0, -1)
        .map((_, i, parts) => parts.slice(0, i + 1).join("/")),
    ).flat(),
  )

export const descriptionsOf = (
  marks: ReadonlyMap<string, GeneratedReview>,
): ReadonlyMap<string, string> =>
  new Map([
    ...Array.from(foldersHolding(marks.keys()), (folder) => [folder, HOLDS_CHANGES] as const),
    ...Array.from(marks, ([path, review]) => [path, markText(review)] as const),
  ])

export const reviewedOf = ({ path, hash }: GeneratedFile): ReviewedFile =>
  hash === undefined ? { path } : { path, hash }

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

export const summaryText = (review: GeneratedReview): string => {
  if (review._tag === "Added") return "Added"
  const { lines } = review
  return lines === undefined || (lines.additions === 0 && lines.deletions === 0)
    ? "Modified"
    : `Modified +${lines.additions} -${lines.deletions}`
}

export const firstChange = (review: GeneratedReview | undefined): number | undefined => {
  if (review?._tag !== "Modified" || review.lines === undefined) return undefined
  const { changed, removedBefore } = review.lines
  const lines = [...changed.map(({ from }) => from), ...removedBefore]
  return lines.length === 0 ? undefined : Math.min(...lines)
}

export const lastChange = (review: GeneratedReview | undefined): number | undefined => {
  if (review?._tag !== "Modified" || review.lines === undefined) return undefined
  const { changed, removedBefore } = review.lines
  const lines = [...changed.map(({ to }) => to), ...removedBefore]
  return lines.length === 0 ? undefined : Math.max(...lines)
}

export interface Scroll {
  readonly from: number
  readonly to: number
}

export const scrolledPast = (
  ends: ReadonlyMap<string, number>,
  { from, to }: Scroll,
): ReadonlyArray<string> =>
  Array.from(ends)
    .filter(([, end]) => end > from && end <= to)
    .map(([path]) => path)
