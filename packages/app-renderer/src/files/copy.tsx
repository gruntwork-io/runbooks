/**
 * A button that copies text, and says whether it did: the Files panel's, and
 * the AI Agent Access dialog's. And a folder shown with one.
 */
import { CheckIcon, Copy, Folder } from "lucide-react"
import { markedOneLine } from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { ScriptText } from "../scriptText.tsx"

/** How long the check mark shows, as today's Files panel (LocalPathRow.tsx, CollapsibleFileHeader.tsx). */
const COPIED_FOR = { copiedForMs: 1500 }

/**
 * As today's: a copy shows a green check mark for a moment, said to a
 * screen reader too. Where today's says nothing when the clipboard refuses,
 * this says why beside it, until the next copy.
 */
export function CopyButton({ text, label }: { readonly text: string; readonly label: string }) {
  const { result, copy } = useCopyToClipboard(COPIED_FOR)
  return (
    <>
      <button
        type="button"
        className="files-copy"
        title={label}
        aria-label={label}
        onClick={() => copy(text)}
      >
        {result?._tag === "Copied" ? (
          <CheckIcon aria-hidden data-copied="" />
        ) : (
          <Copy aria-hidden />
        )}
      </button>
      {result === undefined ? null : result._tag === "Copied" ? (
        <span className="sr-only" role="status">
          Copied
        </span>
      ) : (
        <span className="files-not-copied" role="status">
          {`Not copied: ${result.reason}`}
        </span>
      )}
    </>
  )
}

/**
 * The folder, as today's panel shows it (LocalPathRow.tsx), beside a folder
 * icon: its name in the folder `within` names (`session/generated`), or
 * `./` when the caller names none (`./infra`); and a button that copies
 * its full path, as it is. A clone's folder is the runbook author's text,
 * so each character in it that a reader doesn't see, a line break too, is
 * drawn as a mark: in its name (`ScriptText`), and in its hover and the
 * button's name as one line (`markedOneLine`).
 */
export function FolderPath({
  folder,
  within = ".",
}: {
  readonly folder: string
  readonly within?: string
}) {
  return (
    <div className="files-path">
      <Folder aria-hidden />
      <span title={markedOneLine(folder)}>
        <ScriptText text={`${within}/${folder.split(/[\\/]/).at(-1) ?? ""}`} oneLine />
      </span>
      <CopyButton text={folder} label={`Copy full path: ${markedOneLine(folder)}`} />
    </div>
  )
}
