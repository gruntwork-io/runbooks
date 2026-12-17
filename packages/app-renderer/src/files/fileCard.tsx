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
import { CopyPath } from "@runbooks/ui/copy-path"
import { ScriptText } from "../scriptText.tsx"
import { summaryText } from "./review.ts"
import { type Colour, SyntaxText } from "./syntax.tsx"
import { sizeText } from "./words.ts"

export const lineCount = (text: string): number =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0)

export interface Fold {
  readonly folded: boolean
  readonly onFold: () => void
}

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
  readonly review?: GeneratedReview
  readonly onDismiss?: () => void
  readonly fold?: Fold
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
          <CopyPath
            path={file.path}
            shown={markedOneLine(file.path)}
            label="Copy file path"
            className="files-copy"
          />
        </span>
        {review === undefined ? null : (
          <span className="files-card-change">
            <ChangeSummary review={review} />
            {onDismiss === undefined ? null : (
              <button
                type="button"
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

export const lineId = (cardId: string, line: number) => `${cardId}:${line}`

const UNCHANGED: ReviewLines = { additions: 0, deletions: 0, changed: [], removedBefore: [] }

const markAt = (line: number, lines: number) => ({
  top: `calc(${line - 1} * 1lh)`,
  height: `calc(${lines} * 1lh)`,
})

/** Its marks are at most the edits core's line diff finds, bounded by MAX_EDIT_LENGTH in packages/core/src/domain/files/lineDiff.ts. */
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
