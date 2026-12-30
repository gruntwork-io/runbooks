import { Square, SquareCheck } from "lucide-react"
import { markedOneLineWithin } from "@runbooks/core/protocol"
import { StepButton } from "@runbooks/ui/step-button"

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
    <StepButton
      variant="plain"
      className="block-mark"
      aria-pressed={marked}
      aria-label={`Mark as done: ${markedOneLineWithin(name, MAX_NAME)}`}
      onPress={onToggle}
    >
      {marked ? <SquareCheck aria-hidden /> : <Square aria-hidden />}
      {marked ? "Done" : "Mark as done"}
    </StepButton>
  )
}
