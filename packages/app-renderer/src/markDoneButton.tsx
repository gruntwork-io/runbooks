/**
 * The person's mark that they did a step by hand, as today's checkbox at an
 * instruction's top right (web/src/components/mdx/_shared/components/CompletionCheckbox.tsx):
 * "Mark as done" with an empty box, and "Done" with a ticked one once
 * marked. The frame draws it in the block's corner, in instruction mode,
 * on a progress step only, and asks the engine for the mark (`MarkDone`):
 * the engine holds it, not the window.
 *
 * Its name is "Mark as done: " and the step's title, or its id with no
 * title, so each step's is its own and holds the words the button shows
 * (WCAG 2.5.3, label in name): the pressed state says whether it is done,
 * not the name. The author's words in it are marked as one line, and cut.
 */
import { Square, SquareCheck } from "lucide-react"
import { markedOneLineWithin } from "@runbooks/core/protocol"

/** The most characters of the step's title or id its name holds. */
const MAX_NAME = 80

export function MarkDoneButton({
  marked,
  name,
  onToggle,
}: {
  /** Whether the engine has the block marked done (`BlockView.markedDone`). */
  readonly marked: boolean
  /** The step's title, or its id as written with no title: the author's own words. */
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
