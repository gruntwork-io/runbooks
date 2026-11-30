/**
 * Which generated files changed since the person last reviewed them
 * (`GeneratedFile.review`), and what a review records
 * (`ReviewGeneratedFiles`), as today's Files panel marks them
 * (web/src/lib/fileReview.ts). The engine keeps the state of each session;
 * these are pure, so they are tested without one.
 *
 * - A file the person has not reviewed since it appeared is `Added`.
 * - A file whose hash is not the one they reviewed is `Modified`, with the
 *   lines that changed when the engine has both texts. A change of line
 *   endings alone, or of the final newline, has no lines, and no mark.
 * - A file the engine gave no hash, too large or unreadable, is reviewed by
 *   its path, and goes unmarked while it has none. Once the engine gives it
 *   one it is `Modified`, with no lines: what it was is not known. Today's
 *   app reviews it as empty text, so every line shows as added.
 * - A file that is gone is new again if it comes back.
 */
import { lineDiff } from "../../engine/filesOnDisk.ts"
import {
  type GeneratedFile,
  type GeneratedFiles,
  type GeneratedHash,
  type GeneratedReview,
  LIMITS,
  type ReviewedFile,
  type ReviewLines,
} from "../../engine/protocol.ts"

/** A file as the engine gave it, or as the person reviewed it: its hash, and its text when it was given whole. */
export interface Seen {
  readonly hash?: GeneratedHash
  readonly text?: string
}

export interface ReviewState {
  /** What the person last reviewed of each file, by path. */
  readonly reviewed: ReadonlyMap<string, Seen>
  /** What the engine last gave of each file, by path: what a review names. */
  readonly given: ReadonlyMap<string, Seen>
}

export const emptyReview: ReviewState = { reviewed: new Map(), given: new Map() }

/**
 * The texts of the files reviewed the engine keeps, together, so it can
 * say which lines changed: as many as one answer gives. A file reviewed
 * past it is kept by its hash, and a later change to it shows no lines.
 */
export const MAX_REVIEWED_CHARS = LIMITS.maxGeneratedChars

/** The lines of `after` that changed from `before`, as today's `lineChanges`. */
export const reviewLines = (before: string, after: string): ReviewLines => {
  const changed: Array<{ from: number; to: number }> = []
  const removedBefore: number[] = []
  let additions = 0
  let deletions = 0
  let removing = false
  // The line of `after` the next context or addition is.
  let line = 1
  for (const { kind } of lineDiff(before, after)) {
    if (kind === "deletion") {
      deletions++
      removing = true
      continue
    }
    if (kind === "addition") {
      additions++
      const run = changed.at(-1)
      if (run !== undefined && run.to === line - 1) run.to = line
      else changed.push({ from: line, to: line })
    } else if (removing) removedBefore.push(line)
    removing = false
    line++
  }
  if (removing) removedBefore.push(line)
  return { additions, deletions, changed, removedBefore }
}

/** How `file` changed since `reviewed`, what the person last reviewed of it: undefined when it didn't. */
const reviewOf = (file: GeneratedFile, reviewed: Seen | undefined): GeneratedReview | undefined => {
  if (reviewed === undefined) return { _tag: "Added" }
  if (file.hash === undefined || reviewed.hash === file.hash) return undefined
  // One reviewed with no hash was given no text either: modified, with no lines.
  if (reviewed.text === undefined || file.content._tag !== "Text") return { _tag: "Modified" }
  const lines = reviewLines(reviewed.text, file.content.text)
  return lines.additions === 0 && lines.deletions === 0 ? undefined : { _tag: "Modified", lines }
}

/**
 * `generated`, each file marked as it changed since the person reviewed
 * it, and the state with what the engine gives now. A file gone from a
 * listing that holds every file is forgotten as reviewed.
 */
export const markGenerated = (
  state: ReviewState,
  generated: GeneratedFiles,
): { readonly generated: GeneratedFiles; readonly state: ReviewState } => {
  const files = generated.files.map((file): GeneratedFile => {
    const review = reviewOf(file, state.reviewed.get(file.path))
    return review === undefined ? file : { ...file, review }
  })
  const given = new Map(
    generated.files.map(({ path, hash, content }): [string, Seen] => [
      path,
      {
        ...(hash === undefined ? {} : { hash }),
        ...(content._tag === "Text" ? { text: content.text } : {}),
      },
    ]),
  )
  const reviewed =
    generated.truncated === true
      ? state.reviewed
      : new Map(Array.from(state.reviewed).filter(([path]) => given.has(path)))
  return { generated: { ...generated, files }, state: { reviewed, given } }
}

const textOf = (seen: Seen | undefined) => seen?.text?.length ?? 0

/**
 * The state once the person reviewed `files` as the window showed them:
 * each one the engine last gave with the hash named, or with none when it
 * gave none. Another changed since, and keeps its mark.
 */
export const reviewFiles = (
  state: ReviewState,
  files: ReadonlyArray<ReviewedFile>,
): ReviewState => {
  const reviewed = new Map(state.reviewed)
  let chars = Array.from(reviewed.values()).reduce((sum, seen) => sum + textOf(seen), 0)
  for (const { path, hash } of files) {
    const given = state.given.get(path)
    if (given === undefined || given.hash !== hash) continue
    chars -= textOf(reviewed.get(path))
    const kept: Seen =
      chars + textOf(given) > MAX_REVIEWED_CHARS
        ? given.hash === undefined
          ? {}
          : { hash: given.hash }
        : given
    reviewed.set(path, kept)
    chars += textOf(kept)
  }
  return { ...state, reviewed }
}
