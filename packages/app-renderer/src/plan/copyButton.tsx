import { CheckIcon, Copy } from "lucide-react"
import { useState } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { COPY_TOOLTIP_FEEDBACK, useCopyToClipboard } from "@runbooks/ui/clipboard"
import { cn } from "@runbooks/ui/cn"
import { Tip, tipName } from "./tooltip.tsx"

export function CopyButton({
  value,
  what,
  className,
}: {
  readonly value: string
  readonly what: string
  readonly className?: string
}) {
  const [hovered, setHovered] = useState(false)
  const { result: said, copy } = useCopyToClipboard(COPY_TOOLTIP_FEEDBACK)
  const shown = tipName(value)
  const label = `Copy ${what} ${markedOneLine(value)}`
  return (
    <Tip
      text={
        said === undefined
          ? `Copy ${what} ${shown}`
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
