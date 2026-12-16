import { Folder } from "lucide-react"
import type { ReactNode } from "react"
import { cutText } from "@runbooks/core/cut-text"
import { markedOneLineWithin } from "@runbooks/core/protocol"
import { CopyPath } from "@runbooks/ui/copy-path"
import type { Preview } from "./cloneFolder.ts"

/** Linux's PATH_MAX, which MAX_SHELL_WORD in core and prerequisites' MAX_PATH_SHOWN hold too. */
export const MAX_PATH_SHOWN = 4_096

export function Destination({
  preview,
  oneLine,
}: {
  readonly preview: Preview
  readonly oneLine: (text: string) => ReactNode
}) {
  const marked = markedOneLineWithin(preview.path, MAX_PATH_SHOWN)
  const label =
    preview.label.length <= MAX_PATH_SHOWN
      ? preview.label
      : `${cutText(preview.label, MAX_PATH_SHOWN - 1)}…`
  return (
    <div className="mt-1.5 text-xs text-muted-foreground">
      <p className="m-0 flex items-center gap-1">
        <Folder aria-hidden="true" className="size-3.5 shrink-0" />
        <code title={marked} className="font-mono [overflow-wrap:anywhere]">
          {oneLine(label)}
        </code>
        <CopyPath
          path={preview.path}
          shown={marked}
          label="Copy full path"
          className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground hover:text-foreground"
          iconClassName="size-3"
        />
      </p>
    </div>
  )
}
