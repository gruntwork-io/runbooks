import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { Effect } from "effect"
import { CheckIcon, type LucideIcon } from "lucide-react"
import { useState } from "react"
import { COPY_TOOLTIP_FEEDBACK, useCopyToClipboard } from "@runbooks/ui/clipboard"

export function CopyButton({
  what,
  icon: Icon,
  text,
}: {
  readonly what: string
  readonly icon: LucideIcon
  readonly text: Effect.Effect<string, string>
}) {
  const [hovered, setHovered] = useState(false)
  const { result: said, copy: copyText, notCopied } = useCopyToClipboard(COPY_TOOLTIP_FEEDBACK)

  const label = `Copy ${what}`
  const copy = () => {
    Effect.runFork(
      text.pipe(
        Effect.match({
          onSuccess: (value) => void copyText(value),
          onFailure: notCopied,
        }),
      ),
    )
  }

  return (
    <TooltipProvider delayDuration={400}>
      <Tooltip open={said !== undefined || hovered} onOpenChange={setHovered}>
        <TooltipTrigger asChild>
          <button type="button" className="session-copy" aria-label={label} onClick={copy}>
            {said?._tag === "Copied" ? (
              <CheckIcon aria-hidden className="session-copied" />
            ) : (
              <Icon aria-hidden />
            )}
          </button>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent side="bottom" className="session-tooltip" data-said={said?._tag}>
            {said === undefined
              ? label
              : said._tag === "Copied"
                ? `${what.charAt(0).toUpperCase()}${what.slice(1)} copied`
                : `The ${what} was not copied: ${said.reason}`}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  )
}
