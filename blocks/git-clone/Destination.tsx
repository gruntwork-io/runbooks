/**
 * Today's row under Local Path (LocalPathRow.tsx): where the clone will go,
 * as `session/<folder>` in the session's working folder, the whole path on
 * hover, and a button that copies the whole path. The label is drawn as the
 * frame draws one line (`ViewProps.oneLine`), and the tooltip says the path
 * with its invisible characters, tabs and line breaks marked
 * (`markedOneLineWithin`); the button copies the real path. The label and
 * the tooltips are cut at `MAX_PATH_SHOWN`.
 */
import { Check, Copy, Folder } from "lucide-react"
import type { ReactNode } from "react"
import { cutText } from "@runbooks/core/cut-text"
import { markedOneLineWithin } from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import type { Preview } from "./cloneFolder.ts"

/**
 * The most characters of the path the form draws, or says on hover: Linux's
 * PATH_MAX, so every path a system opens is there whole. Local Path may hold
 * a megabyte of names, and a cut is marked with `…`. The button copies the
 * whole path.
 */
export const MAX_PATH_SHOWN = 4_096

export function Destination({
  preview,
  oneLine,
}: {
  readonly preview: Preview
  /** The frame's drawing of one line of text (`ViewProps.oneLine`). */
  readonly oneLine: (text: string) => ReactNode
}) {
  const marked = markedOneLineWithin(preview.path, MAX_PATH_SHOWN)
  const label =
    preview.label.length <= MAX_PATH_SHOWN
      ? preview.label
      : `${cutText(preview.label, MAX_PATH_SHOWN - 1)}…`
  const { result, copy } = useCopyToClipboard()
  const copied = result?._tag === "Copied"
  const CopyIcon = copied ? Check : Copy
  return (
    <div className="mt-1.5 text-xs text-muted-foreground">
      <p className="m-0 flex items-center gap-1">
        <Folder aria-hidden="true" className="size-3.5 shrink-0" />
        <code title={marked} className="font-mono [overflow-wrap:anywhere]">
          {oneLine(label)}
        </code>
        <button
          type="button"
          aria-label="Copy full path"
          title={copied ? "Copied!" : `Copy full path: ${marked}`}
          onClick={() => copy(preview.path)}
          className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground hover:text-foreground"
        >
          <CopyIcon aria-hidden="true" className="size-3" />
        </button>
      </p>
      {result?._tag === "NotCopied" ? (
        <p className="m-0 mt-1 text-destructive">{`The clipboard took nothing: ${result.reason}`}</p>
      ) : null}
    </div>
  )
}
