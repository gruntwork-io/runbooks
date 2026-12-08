/**
 * The note under a field whose value holds a character a reader doesn't
 * see. A box draws no mark: its value is the text a person edits and a run
 * reads, so a value with a right-to-left override or a zero-width space in
 * it looks like another. The note says what it holds, each such character
 * as its code point (`markedOneLine`), and is what a screen reader reads
 * of it. A value that holds none has no note.
 */
import type { ReactNode } from "react"
import { holdsInvisibleCharacter, markedOneLine } from "@runbooks/core/protocol"

/** What a value is as text: a list or a map as the JSON a person would write for it. */
const textOf = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value)

/**
 * The note for `value`, or nothing. It has `data-value-note`, so a test can
 * find it. `className` places it, a span, where a paragraph can't go, as
 * in a chip's line.
 */
export function ValueNote({
  value,
  className,
}: {
  readonly value: unknown
  readonly className?: string
}): ReactNode {
  const text = textOf(value)
  if (!holdsInvisibleCharacter(text)) return null
  const said = `This value holds characters no one can see: ${markedOneLine(text)}`
  return className === undefined ? (
    <p className="form-value-note" role="note" data-value-note="">
      {said}
    </p>
  ) : (
    <span className={`form-value-note ${className}`} role="note" data-value-note="">
      {said}
    </span>
  )
}
