import { CheckIcon, Copy, Folder } from "lucide-react"
import { markedOneLine } from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { CopyPath } from "@runbooks/ui/copy-path"
import { ScriptText } from "../scriptText.tsx"

const COPIED_FOR = { copiedForMs: 1500 }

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

export function NamedCopyPath({ path, name }: { readonly path: string; readonly name: string }) {
  const shown = markedOneLine(path)
  return (
    <CopyPath
      path={path}
      shown={shown}
      label={name}
      tooltip={`${name}: ${shown}`}
      className="files-copy"
    />
  )
}

export function FolderPath({
  folder,
  within = ".",
  text,
}: {
  readonly folder: string
  readonly within?: string
  readonly text?: string
}) {
  return (
    <div className="files-path" data-testid="files-path">
      <Folder aria-hidden />
      <span title={markedOneLine(folder)}>
        <ScriptText text={text ?? `${within}/${folder.split(/[\\/]/).at(-1) ?? ""}`} oneLine />
      </span>
      <NamedCopyPath path={folder} name="Copy folder path" />
    </div>
  )
}
