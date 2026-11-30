/**
 * A Files panel card of one file: its path, its lines and its text, or why
 * it has none. The generated files' tree shows one for each file; a
 * repository's All files tab, one for the file picked. A generated file
 * changed since the person reviewed it says how in its header, with a
 * button that reviews it, and shows the lines that changed, as today's
 * (CodeFileCollection.tsx).
 */
import { CheckIcon } from "lucide-react"
import {
  type GeneratedFile,
  type GeneratedReview,
  LIMITS,
  type RepositoryFile,
  type ReviewLines,
} from "@runbooks/core/protocol"
import { summaryText } from "./review.ts"
import { sizeText } from "./words.ts"

/** A text's lines, as a card counts them: a last newline ends a line, it starts none. */
export const lineCount = (text: string): number =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0)

/** A file's card. `id` is what a tree item scrolls to. */
export function FileCard({
  id,
  file,
  review,
  onDismiss,
}: {
  readonly id: string
  readonly file: GeneratedFile | RepositoryFile
  /** How it changed since the person reviewed it, when it did. */
  readonly review?: GeneratedReview
  /** Reviews it: the card's Dismiss, shown while it has `review`. */
  readonly onDismiss?: () => void
}) {
  const { content } = file
  return (
    <article
      className="files-card"
      id={id}
      data-testid={`code-file-${file.path}`}
      data-change={review?._tag}
    >
      <header>
        <span className="files-card-path">{file.path}</span>
        {review === undefined ? null : (
          <span className="files-card-change">
            <ChangeSummary review={review} />
            {onDismiss === undefined ? null : (
              <button
                type="button"
                // Each card's by its file, so a list of buttons tells them apart.
                aria-label={`Dismiss ${file.path}`}
                title="Mark as reviewed: stop highlighting this file's changes"
                onClick={onDismiss}
              >
                <CheckIcon aria-hidden />
                Dismiss
              </button>
            )}
          </span>
        )}
        {content._tag === "Text" ? (
          <span className="files-card-lines">
            {`${lineCount(content.text)} ${lineCount(content.text) === 1 ? "line" : "lines"}`}
          </span>
        ) : null}
      </header>
      <FileText
        file={file}
        lines={review?._tag === "Modified" ? review.lines : undefined}
        cardId={id}
      />
    </article>
  )
}

/** "Added", or "Modified" with its lines added and removed. */
function ChangeSummary({ review }: { readonly review: GeneratedReview }) {
  const summary = summaryText(review)
  const [word, added, removed] = summary.split(" ")
  return (
    <span className="files-card-summary" data-change={review._tag}>
      {word}
      {added === undefined ? null : (
        <>
          {" "}
          <span data-count="added">{added}</span> <span data-count="removed">{removed}</span>
        </>
      )}
    </span>
  )
}

/** The id of line `line` of the card `cardId`, which a jump to a change scrolls to. */
export const lineId = (cardId: string, line: number) => `${cardId}:${line}`

/** A text's lines, without their newlines, as a card shows them one by one. A last newline ends a line, it starts none. */
export const linesOf = (text: string): ReadonlyArray<string> => {
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

/**
 * The text, each line its own element when `lines` says which changed:
 * those are marked, as is each line removed lines stood before.
 */
function ChangedText({
  text,
  lines,
  cardId,
}: {
  readonly text: string
  readonly lines: ReviewLines
  readonly cardId: string
}) {
  const changed = new Set(
    lines.changed.flatMap(({ from, to }) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i),
    ),
  )
  const removedBefore = new Set(lines.removedBefore)
  const shown = linesOf(text)
  return (
    <pre>
      <code>
        {shown.map((line, i) => (
          <span
            // A line's text may repeat: its number is what it is.
            key={i + 1}
            id={lineId(cardId, i + 1)}
            className="files-line"
            data-changed={changed.has(i + 1) ? "" : undefined}
            data-removed-before={removedBefore.has(i + 1) ? "" : undefined}
          >
            {line}
          </span>
        ))}
        {/* Removed lines that ended the file. */}
        {removedBefore.has(shown.length + 1) ? (
          <span
            className="files-line"
            data-removed-before=""
            id={lineId(cardId, shown.length + 1)}
          />
        ) : null}
      </code>
    </pre>
  )
}

function FileText({
  file,
  lines,
  cardId,
}: {
  readonly file: GeneratedFile | RepositoryFile
  readonly lines: ReviewLines | undefined
  readonly cardId: string
}) {
  const { content } = file
  switch (content._tag) {
    case "Text":
      return lines === undefined ? (
        <pre>
          <code>{content.text}</code>
        </pre>
      ) : (
        <ChangedText text={content.text} lines={lines} cardId={cardId} />
      )
    case "Binary":
      return <p className="files-note">{`Binary file (${sizeText(file.size)}), not shown.`}</p>
    case "TooLarge":
      return (
        <p className="files-note">{`File too large to display inline (${sizeText(file.size)}).`}</p>
      )
    case "Skipped":
      return (
        <p className="files-note">
          {`The panel shows at most ${sizeText(LIMITS.maxGeneratedChars)} of text at once, so this file's isn't shown.`}
        </p>
      )
    case "Unreadable":
      return <p className="files-note">{`Can't show this file: ${content.reason}`}</p>
    default: {
      const unhandled: never = content
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}
