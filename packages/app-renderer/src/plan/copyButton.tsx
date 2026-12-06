/**
 * View Plan's copy buttons, as today's (CopyIconButton.tsx, which View Plan
 * shares with the title bar): an icon, named by what it copies. Hovering or
 * focusing it says what it copies, and a click copies it and says so, with
 * a check mark, for a moment, whether or not the pointer is still on it.
 * Where today's says nothing when the clipboard refuses, this one says why,
 * as the window's other copy buttons do. What it copies is the plan's own
 * text, so it says it with each invisible character marked, as one line
 * (`markedOneLine`), and copies it as it is.
 */
import { CheckIcon, Copy } from "lucide-react"
import { useState } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { cn } from "@runbooks/ui/cn"
import { Tip } from "./tooltip.tsx"

/**
 * How long the button says what a click came to: as long as today's says it
 * copied, and long enough to read a sentence that says why it did not.
 */
const SAID_FOR = { copiedForMs: 1500, notCopiedForMs: 6000 }

export function CopyButton({
  value,
  what,
  className,
}: {
  /** What a click copies */
  readonly value: string
  /** What the value is, as "unit path": the button is named "Copy unit path live/app", which its tooltip says */
  readonly what: string
  /** Classes for where it sits, such as a hover that shows on the panel's surface */
  readonly className?: string
}) {
  const [hovered, setHovered] = useState(false)
  const { result: said, copy } = useCopyToClipboard(SAID_FOR)
  const shown = markedOneLine(value)
  const label = `Copy ${what} ${shown}`
  return (
    <Tip
      text={
        said === undefined
          ? label
          : said._tag === "Copied"
            ? `Copied ${shown}`
            : `${shown} was not copied: ${said.reason}`
      }
      side="bottom"
      delay={400}
      open={said !== undefined || hovered}
      onOpenChange={setHovered}
    >
      <button
        type="button"
        aria-label={label}
        className={cn(
          "shrink-0 cursor-pointer rounded p-1 text-muted-foreground transition-colors hover:text-foreground",
          className,
        )}
        onClick={() => void copy(value)}
      >
        {said?._tag === "Copied" ? (
          <CheckIcon aria-hidden className="size-3.5 text-success" />
        ) : (
          <Copy aria-hidden className="size-3.5" />
        )}
      </button>
    </Tip>
  )
}
