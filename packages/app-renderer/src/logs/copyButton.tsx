import { Check, Copy, type LucideIcon } from "lucide-react"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { IconButton } from "./searchBar.tsx"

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
  const { result, copy } = useCopyToClipboard()
  const copied = result?._tag === "Copied"
  return (
    <IconButton
      label={label}
      title={copied ? "Copied!" : label}
      Icon={copied ? Check : Icon}
      onClick={async () => {
        const copiedNow = await copy(text())
        if (copiedNow._tag === "NotCopied")
          onFailed(`The clipboard took nothing: ${copiedNow.reason}`)
      }}
    />
  )
}
