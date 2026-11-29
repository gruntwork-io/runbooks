/**
 * Markdown the author wrote as a block's children, such as an Admonition's
 * body or a Finish block's next steps, as today's MarkdownChildren
 * (web/src/components/mdx/_shared/components/MarkdownChildren.tsx) draws
 * it: its parts a little apart, none spaced past the box's edges, and its
 * lists with their bullets and numbers. The window's prose styles would
 * give its last part the runbook text's paragraph gap.
 */
import type { ReactNode } from "react"

import { cn } from "./cn.ts"

export function MarkdownChildren({
  children,
  className,
}: {
  readonly children: ReactNode
  readonly className?: string
}) {
  return (
    <div
      className={cn(
        "space-y-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6 [&>:first-child]:mt-0 [&>:last-child]:mb-0",
        className,
      )}
    >
      {children}
    </div>
  )
}
