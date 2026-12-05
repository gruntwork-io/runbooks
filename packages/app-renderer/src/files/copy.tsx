/** A Files panel button that copies a path, and says whether it did, and a folder shown with one. */
import { CheckIcon, Copy, Folder } from "lucide-react"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"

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
 * its full path.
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
      <span title={folder}>{`${within}/${folder.split(/[\\/]/).at(-1) ?? ""}`}</span>
      <CopyButton text={folder} label={`Copy full path: ${folder}`} />
    </div>
  )
}
