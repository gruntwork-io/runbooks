import { Square, SquareCheck } from "lucide-react"
import { StepButton } from "@runbooks/ui/step-button"
import { heardName } from "./stepName.ts"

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
      aria-label={`Mark as done: ${heardName(name)}`}
      onPress={onToggle}
    >
      {marked ? <SquareCheck aria-hidden /> : <Square aria-hidden />}
      {marked ? "Done" : "Mark as done"}
    </StepButton>
  )
}
