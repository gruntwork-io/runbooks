import { Square, SquareCheck } from "lucide-react"
import { markedOneLineWithin } from "@runbooks/core/protocol"

const MAX_NAME = 80

export function MarkDoneButton({
  marked,
  name,
  onToggle,
}: {
  readonly marked: boolean
  readonly name: string
  readonly onToggle: () => void
}) {
  return (
    <button
      type="button"
      className="block-mark"
      aria-pressed={marked}
      aria-label={`Mark as done: ${markedOneLineWithin(name, MAX_NAME)}`}
      onClick={onToggle}
    >
      {marked ? <SquareCheck aria-hidden /> : <Square aria-hidden />}
      {marked ? "Done" : "Mark as done"}
    </button>
  )
}
