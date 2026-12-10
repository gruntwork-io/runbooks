import type { ReactNode } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import type { ChapterProps } from "./block.ts"

export function ChapterView({
  props,
  children,
}: {
  readonly props: ChapterProps
  readonly children?: ReactNode
}) {
  return <section aria-label={markedOneLine(props.title)}>{children}</section>
}
