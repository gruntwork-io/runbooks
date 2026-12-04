/** A Files panel button that copies a path, and says whether it did, and a folder shown with one. */
import { Copy, Folder } from "lucide-react"
import { useState } from "react"

export function CopyButton({ text, label }: { readonly text: string; readonly label: string }) {
  const [copied, setCopied] = useState<"Copied" | "Not copied" | undefined>(undefined)
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => setCopied("Copied"),
      () => setCopied("Not copied"),
    )
  }
  return (
    <>
      <button type="button" className="files-copy" title={label} aria-label={label} onClick={copy}>
        <Copy aria-hidden />
      </button>
      {copied === undefined ? null : (
        <span className="files-copied" role="status">
          {copied}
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
