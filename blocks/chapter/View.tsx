/**
 * Chapter's view: the chapter's content, the markdown and blocks written
 * inside it, as a region named by its title. It draws nothing of its own
 * around them, as today's chapter shows only its content: the frame draws
 * nothing around a display block (`drawsItself`) either.
 */
import type { ReactNode } from "react"
import type { ChapterProps } from "./block.ts"

export function ChapterView({
  props,
  children,
}: {
  readonly props: ChapterProps
  /** The markdown and blocks written inside it, rendered. */
  readonly children?: ReactNode
}) {
  return <section aria-label={props.title}>{children}</section>
}

/** This block's line in the view map (`blocks/views.ts`), under its tag. */
export const view = { Chapter: ChapterView }
