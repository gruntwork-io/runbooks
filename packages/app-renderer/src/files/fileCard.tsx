/**
 * A Files panel card of one file: its path, its lines and its text, or why
 * it has none. The generated files' tree shows one for each file; a
 * repository's All files tab, one for the file picked.
 */
import { type GeneratedFile, LIMITS, type RepositoryFile } from "@runbooks/core/protocol"
import { sizeText } from "./words.ts"

/** A text's lines, as a card counts them: a last newline ends a line, it starts none. */
export const lineCount = (text: string): number =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0)

/** A file's card. `id` is what a tree item scrolls to. */
export function FileCard({
  id,
  file,
}: {
  readonly id: string
  readonly file: GeneratedFile | RepositoryFile
}) {
  const { content } = file
  return (
    <article className="files-card" id={id} data-testid={`code-file-${file.path}`}>
      <header>
        <span className="files-card-path">{file.path}</span>
        {content._tag === "Text" ? (
          <span className="files-card-lines">
            {`${lineCount(content.text)} ${lineCount(content.text) === 1 ? "line" : "lines"}`}
          </span>
        ) : null}
      </header>
      <FileText file={file} />
    </article>
  )
}

function FileText({ file }: { readonly file: GeneratedFile | RepositoryFile }) {
  const { content } = file
  switch (content._tag) {
    case "Text":
      return (
        <pre>
          <code>{content.text}</code>
        </pre>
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
