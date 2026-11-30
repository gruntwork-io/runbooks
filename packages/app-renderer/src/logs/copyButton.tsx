/**
 * A log's copy buttons, as today's (useCopyToClipboard): a click writes the
 * text to the clipboard, and the icon is a check mark for two seconds.
 */
import { Check, Copy, type LucideIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { IconButton } from "./searchBar.tsx"

/** How long the check mark shows after a copy, as today's. */
const COPIED_FOR_MS = 2000

/** A button that copies `text()`; `onFailed` hears why the clipboard took nothing. */
export function CopyButton({
  label,
  Icon = Copy,
  text,
  onFailed,
}: {
  readonly label: string
  readonly Icon?: LucideIcon
  readonly text: () => string
  readonly onFailed: (why: string) => void
}) {
  // The copies since the check mark last went, so a copy while it shows
  // shows it two seconds more: 0 while it doesn't.
  const [copies, setCopies] = useState(0)
  useEffect(() => {
    if (copies === 0) return
    const timer = setTimeout(() => setCopies(0), COPIED_FOR_MS)
    return () => clearTimeout(timer)
  }, [copies])
  const copied = copies > 0
  return (
    <IconButton
      label={label}
      title={copied ? "Copied!" : label}
      Icon={copied ? Check : Icon}
      onClick={() => {
        // The window's navigator: in tests, jsdom's (testDom.ts), as Bun has one of its own.
        window.navigator.clipboard.writeText(text()).then(
          () => setCopies((n) => n + 1),
          (error: unknown) =>
            onFailed(
              `The clipboard took nothing: ${error instanceof Error ? error.message : String(error)}`,
            ),
        )
      }}
    />
  )
}
