/**
 * A Files panel card of one file, as today's (CodeFileCollection.tsx and
 * CollapsibleFileHeader.tsx): a header with a file icon, its path, a
 * button that copies the path and its line count, and under it its text,
 * each line numbered, or why it has none. The generated files' tree shows
 * one for each file, and a chevron in its header folds it; a repository's
 * All files tab, one for the file picked. A generated file changed since
 * the person reviewed it says how in its header, with a button that
 * reviews it, and shows the lines that changed. Its text is coloured by its
 * language, as today's (syntax.tsx).
 */
import { CheckIcon, ChevronRight, FileCode } from "lucide-react"
import {
  type GeneratedFile,
  type GeneratedReview,
  LIMITS,
  markedInvisible,
  markedOneLine,
  type RepositoryFile,
  type ReviewLines,
} from "@runbooks/core/protocol"
import { ScriptText } from "../scriptText.tsx"
import { CopyButton } from "./copy.tsx"
import { summaryText } from "./review.ts"
import { type Colour, SyntaxText } from "./syntax.tsx"
import { sizeText } from "./words.ts"

/** A text's lines, as a card counts them: a last newline ends a line, it starts none. */
export const lineCount = (text: string): number =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0)

/** How a card folds: whether it is folded, and what folds or opens it. */
export interface Fold {
  readonly folded: boolean
  readonly onFold: () => void
}

/** A file's card. `id` is what a tree item scrolls to. */
export function FileCard({
  id,
  file,
  review,
  onDismiss,
  fold,
  colour,
}: {
  readonly id: string
  readonly file: GeneratedFile | RepositoryFile
  /** How it changed since the person reviewed it, when it did. */
  readonly review?: GeneratedReview
  /** Reviews it: the card's Dismiss, shown while it has `review`. */
  readonly onDismiss?: () => void
  /** Folds it, by its header's chevron: a card without shows its text. */
  readonly fold?: Fold
  /** Whether it may colour its text, and for which page (syntax.tsx). */
  readonly colour: Colour
}) {
  const { content } = file
  return (
    <article
      className="files-card"
      id={id}
      data-testid={`code-file-${markedOneLine(file.path)}`}
      data-change={review?._tag}
    >
      <header>
        {/* The path and its copy button side by side, as today's. */}
        <span className="files-card-name">
          {fold === undefined ? (
            <span className="files-card-title">
              <FileCode aria-hidden />
              <span className="files-card-path">
                <ScriptText text={file.path} oneLine />
              </span>
            </span>
          ) : (
            <button
              type="button"
              className="files-card-title"
              aria-expanded={!fold.folded}
              onClick={fold.onFold}
            >
              <ChevronRight aria-hidden data-open={fold.folded ? undefined : ""} />
              <FileCode aria-hidden />
              <span className="files-card-path">
                <ScriptText text={file.path} oneLine />
              </span>
            </button>
          )}
          <CopyButton text={file.path} label="Copy file path" />
        </span>
        {review === undefined ? null : (
          <span className="files-card-change">
            <ChangeSummary review={review} />
            {onDismiss === undefined ? null : (
              <button
                type="button"
                // Each card's by its file, so a list of buttons tells them apart.
                aria-label={`Dismiss ${markedOneLine(file.path)}`}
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
      {fold?.folded === true ? null : (
        <FileText
          file={file}
          lines={review?._tag === "Modified" ? review.lines : undefined}
          cardId={id}
          colour={colour}
        />
      )}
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

/** The id of the mark at line `line` of the card `cardId`, where a change starts or ends. */
export const lineId = (cardId: string, line: number) => `${cardId}:${line}`

/** No line changed, for a text the engine gives no lines of. */
const UNCHANGED: ReviewLines = { additions: 0, deletions: 0, changed: [], removedBefore: [] }

/** Where a mark under the text is: from the top of line `line`, `lines` lines high. */
const markAt = (line: number, lines: number) => ({
  top: `calc(${line - 1} * 1lh)`,
  height: `calc(${lines} * 1lh)`,
})

/**
 * The text, its lines numbered by the stylesheet in a gutter beside it
 * (`data-numbers`), as today's: the numbers are no text, so find in page
 * and a copy leave them out. A line costs the page no element of its own:
 * plain, the text is one text node, and coloured, an element for each of
 * its tokens, which the colouring's limit bounds (syntax.tsx). When
 * `lines` says which changed, each run of changed lines is one mark under
 * the text, and so is each place removed lines stood: whatever the
 * file's length, there are no more of them than the edits the engine's
 * line diff finds, at most 1,000 (core's filesOnDisk.ts).
 * Each mark has the id of the line it starts at (`lineId`), and a run of
 * more than one line an empty mark of its last too, so a jump to a change,
 * or past one, finds either.
 */
function NumberedText({
  text,
  path,
  lines,
  cardId,
  colour,
}: {
  readonly text: string
  readonly path: string
  readonly lines: ReviewLines
  readonly cardId: string
  readonly colour: Colour
}) {
  const numbers = Array.from({ length: lineCount(text) }, (_, i) => i + 1).join("\n")
  return (
    <pre>
      <code data-numbers={numbers}>
        {lines.changed.map(({ from, to }) => (
          <span
            key={`changed-${from}`}
            id={lineId(cardId, from)}
            className="files-line-mark"
            data-changed={`${from}-${to}`}
            style={markAt(from, to - from + 1)}
          />
        ))}
        {lines.changed.flatMap(({ from, to }) =>
          to === from
            ? []
            : [
                <span
                  key={`last-${to}`}
                  id={lineId(cardId, to)}
                  className="files-line-mark"
                  style={markAt(to, 1)}
                />,
              ],
        )}
        {lines.removedBefore.map((line) => (
          <span
            key={`removed-${line}`}
            id={lineId(cardId, line)}
            className="files-line-mark"
            data-removed-before={line}
            style={markAt(line, 0)}
          />
        ))}
        <SyntaxText text={text} path={path} colour={colour} />
      </code>
    </pre>
  )
}

function FileText({
  file,
  lines,
  cardId,
  colour,
}: {
  readonly file: GeneratedFile | RepositoryFile
  readonly lines: ReviewLines | undefined
  readonly cardId: string
  readonly colour: Colour
}) {
  const { content } = file
  switch (content._tag) {
    case "Text":
      return (
        <NumberedText
          text={content.text}
          path={file.path}
          lines={lines ?? UNCHANGED}
          cardId={cardId}
          colour={colour}
        />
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
      return (
        <p className="files-note">{`Can't show this file: ${markedInvisible(content.reason)}`}</p>
      )
    default: {
      const unhandled: never = content
      throw new Error(`The panel has no view for ${JSON.stringify(unhandled)}.`)
    }
  }
}
