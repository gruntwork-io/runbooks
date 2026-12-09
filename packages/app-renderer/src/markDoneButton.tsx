/**
 * The person's mark that they did a step by hand, as today's checkbox at an
 * instruction's top right (web/src/components/mdx/_shared/components/CompletionCheckbox.tsx):
 * "Mark as done" with an empty box, and "Done" with a ticked one once
 * marked. The frame draws it in the block's corner, in instruction mode,
 * on a progress step only, and asks the engine for the mark (`MarkDone`):
 * the engine holds it, not the window.
 */
import { Square, SquareCheck } from "lucide-react"

export function MarkDoneButton({
  marked,
  onToggle,
}: {
  /** Whether the engine has the block marked done (`BlockView.markedDone`). */
  readonly marked: boolean
  readonly onToggle: () => void
}) {
  return (
    <button
      type="button"
      className="block-mark"
      aria-pressed={marked}
      // Today's names, which say what a press does, as a checkbox's would not.
      aria-label={marked ? "Mark step as not done" : "Mark step as done"}
      onClick={onToggle}
    >
      {marked ? <SquareCheck aria-hidden /> : <Square aria-hidden />}
      {marked ? "Done" : "Mark as done"}
    </button>
  )
}
