import type { ReactNode } from "react"
import { holdsInvisibleCharacter, markedOneLine } from "@runbooks/core/protocol"

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value)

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
