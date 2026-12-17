import { lineDiff } from "./lineDiff.ts"
import {
  type GeneratedFile,
  type GeneratedFiles,
  type GeneratedHash,
  type GeneratedReview,
  LIMITS,
  type ReviewedFile,
  type ReviewLines,
} from "../../engine/protocol.ts"

export interface Seen {
  readonly hash?: GeneratedHash
  readonly text?: string
}

export interface ReviewState {
  readonly reviewed: ReadonlyMap<string, Seen>
  readonly given: ReadonlyMap<string, Seen>
}

export const emptyReview: ReviewState = { reviewed: new Map(), given: new Map() }

export const MAX_REVIEWED_CHARS = LIMITS.maxGeneratedChars

export const reviewLines = (before: string, after: string): ReviewLines => {
  const changed: Array<{ from: number; to: number }> = []
  const removedBefore: number[] = []
  let additions = 0
  let deletions = 0
  let removing = false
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

const reviewOf = (file: GeneratedFile, reviewed: Seen | undefined): GeneratedReview | undefined => {
  if (reviewed === undefined) return { _tag: "Added" }
  if (file.hash === undefined || reviewed.hash === file.hash) return undefined
  if (reviewed.text === undefined || file.content._tag !== "Text") return { _tag: "Modified" }
  const lines = reviewLines(reviewed.text, file.content.text)
  return lines.additions === 0 && lines.deletions === 0 ? undefined : { _tag: "Modified", lines }
}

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
