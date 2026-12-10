/**
 * Chapter's view: the chapter's content, the markdown and blocks written
 * inside it, as a region named by its title. It draws nothing of its own
 * around its content, as today's chapter shows only its content: the frame
 * draws nothing around a display block (`drawsItself`) either.
 */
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
