import type { ReactNode } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { type ChapterProps, chapterShape } from "./shape.ts"

export function ChapterView({
  props,
  children,
}: {
  readonly props: ChapterProps
  readonly children?: ReactNode
}) {
  return <section aria-label={markedOneLine(props.title)}>{children}</section>
}

ChapterView.shapes = [chapterShape] as const
