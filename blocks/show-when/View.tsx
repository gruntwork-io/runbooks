/**
 * ShowWhen's view: what is written inside it, and nothing of its own. The
 * frame hides it while the engine says its condition doesn't hold
 * (`ShownView.hidden`), and says the condition in instruction mode, so the
 * view never reads it.
 */
import type { ReactNode } from "react"
import type { ShowWhenProps } from "./block.ts"

export function ShowWhenView({
  children,
}: {
  readonly props: ShowWhenProps
  /** The markdown and blocks written inside it, rendered. */
  readonly children?: ReactNode
}) {
  return <>{children}</>
}

/** This block's line in the view map (`blocks/views.ts`), under its tag. */
export const view = { ShowWhen: ShowWhenView }
