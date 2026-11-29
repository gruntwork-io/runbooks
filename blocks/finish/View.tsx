/**
 * Finish's view: the author's next steps, its markdown children, under the
 * success message, drawn only once the block is done with a pass, as
 * today's Finish shows them. Before that, and after a warning or a
 * failure, it draws nothing, and the frame's task view below it says how
 * the block stands. The message is `successMessage`, filled, or today's
 * "You finished this runbook!".
 *
 * The message is today's green success line, and the next steps today's
 * MarkdownChildren in the text colour.
 *
 * It celebrates (`celebrate.ts`) as the block goes from a status it had to
 * done with a pass, each time it does, and never for one it first draws
 * done: a block the window finds finished, or one it draws again, as an
 * `autoCollapse` block is opened.
 */
import { type ReactNode, useEffect, useRef } from "react"
import { MarkdownChildren } from "@runbooks/ui/markdown-children"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { ViewPropsOf } from "@runbooks/blocks-core/registry"
import type { finish } from "./block.ts"
import { celebrate } from "./celebrate.ts"

type Props = ViewPropsOf<typeof finish>

/** Today's success message. */
export const FINISHED = "You finished this runbook!"

/** Whether `status` is done with a pass: undefined until the window has the block's status. */
export const passedIn = (status: BlockStatus | undefined): boolean | undefined =>
  status === undefined ? undefined : status._tag === "Done" && status.outcome === "success"

/**
 * Whether the view celebrates as the block goes from `before`, the last
 * status it knew (`passedIn`), to `now`: only from one that did not pass
 * to one that does.
 */
export const celebrates = (before: boolean | undefined, now: boolean | undefined): boolean =>
  before === false && now === true

export function FinishView({
  props,
  markdown,
  status,
  children,
}: {
  readonly props: Props
  /** `successMessage` drawn as markdown, where the window has a tree of it. */
  readonly markdown: { readonly successMessage?: ReactNode }
  readonly status: BlockStatus | undefined
  /** The next steps, rendered. */
  readonly children?: ReactNode
}) {
  const passed = passedIn(status)
  const before = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (celebrates(before.current, passed)) celebrate()
    if (passed !== undefined) before.current = passed
  }, [passed])
  if (passed !== true) return null
  return (
    <div className="mb-3">
      <p className="mt-0 mb-3 text-sm font-semibold text-success">
        {markdown.successMessage ?? props.successMessage ?? FINISHED}
      </p>
      {children === undefined || children === null ? null : (
        <MarkdownChildren className="text-foreground">{children}</MarkdownChildren>
      )}
    </div>
  )
}

export const view = { Finish: FinishView }
