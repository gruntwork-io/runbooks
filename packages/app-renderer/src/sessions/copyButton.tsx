/**
 * The session bar's copy buttons, as today's title bar has them
 * (web/src/components/layout/CopyIconButton.tsx): hovering or focusing one
 * says what it copies, and a click copies it and says so for a moment,
 * whether or not the pointer is still on it. Where today's says nothing
 * when the copy fails, this one says why.
 */
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { Effect } from "effect"
import { CheckIcon, type LucideIcon } from "lucide-react"
import { useEffect, useState } from "react"

/** What a click came to: copied, or not, and why. */
type Said = { readonly _tag: "Copied" } | { readonly _tag: "NotCopied"; readonly why: string }

/**
 * How long the button says what a click came to: as long as today's says it
 * copied, and long enough to read a sentence that says why it did not.
 */
const SAID_FOR_MS: Record<Said["_tag"], number> = { Copied: 1500, NotCopied: 6000 }

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function CopyButton({
  what,
  icon: Icon,
  text,
}: {
  /** What it copies, as "session name": the button is "Copy session name". */
  readonly what: string
  readonly icon: LucideIcon
  /** What a click copies, or the sentence that says why there is none to. */
  readonly text: Effect.Effect<string, string>
}) {
  const [hovered, setHovered] = useState(false)
  const [said, setSaid] = useState<Said | undefined>(undefined)
  useEffect(() => {
    if (said === undefined) return
    const timer = setTimeout(() => setSaid(undefined), SAID_FOR_MS[said._tag])
    return () => clearTimeout(timer)
  }, [said])

  const label = `Copy ${what}`
  const copy = () => {
    Effect.runFork(
      text.pipe(
        Effect.flatMap((value) =>
          Effect.tryPromise({
            try: () => navigator.clipboard.writeText(value),
            catch: (error) => `The ${what} was not copied: ${reasonOf(error)}`,
          }),
        ),
        Effect.match({
          onSuccess: (): Said => ({ _tag: "Copied" }),
          onFailure: (why): Said => ({ _tag: "NotCopied", why }),
        }),
        Effect.flatMap((next) => Effect.sync(() => setSaid(next))),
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
                : said.why}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  )
}
