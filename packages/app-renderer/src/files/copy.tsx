/** A Files panel button that copies a path, and says whether it did, and a folder shown with one. */
import { Copy } from "lucide-react"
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

/** The folder, as today's panel shows it (`./generated`, `./infra`), and a button that copies its full path. */
export function FolderPath({ folder }: { readonly folder: string }) {
  return (
    <div className="files-path">
      <span title={folder}>{`./${folder.split(/[\\/]/).at(-1) ?? ""}`}</span>
      <CopyButton text={folder} label={`Copy full path: ${folder}`} />
    </div>
  )
}
